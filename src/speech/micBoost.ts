/**
 * Stands in for the gain control iOS applies with echo cancellation on: a raw
 * iPhone X mic delivers a spoken word at about -40 dBFS instead of -13
 * (measured with ?volumelab), too close to the gate's -45 to be heard reliably.
 */
const dbToGain = (db: number) => 10 ** (db / 20);

const MAX_BOOST_DB = 24;
/** Boosted peaks stay under this, so a loud voice isn't distorted. */
const PEAK = 0.8;
/** How fast the boost comes back after something loud. */
const RECOVERY_DB_PER_S = 40;

// Sound is worth sending when it stands this far above the room's own noise.
// The threshold is capped so a noisy room can't shut out a normal voice.
const VOICE_OVER_NOISE_DB = 8;
const MIN_THRESHOLD_DB = -69; // the usual -45, before the boost
const MAX_THRESHOLD_DB = -52;
/** The noise estimate drops at once and climbs slowly, so speech doesn't raise it much. */
const NOISE_RISE_DB_PER_S = 2;
// Zeros from a mic that is still starting say nothing about the room.
const DIGITAL_SILENCE_DB = -110;

export function createMicBoost() {
  let boostDb = MAX_BOOST_DB;
  let noiseDb = Infinity;

  return {
    /**
     * Level of a raw block (dBFS), whether to send it to Azure, and whether it
     * is clearly someone talking. The last one is stricter: it feeds the
     * slow-connection notice, which a fan or a noisy room mustn't trigger.
     */
    listen(samples: Float32Array, sampleRate: number): { db: number; send: boolean; voice: boolean } {
      let sum = 0;
      for (const v of samples) sum += v * v;
      const db = 10 * Math.log10(Math.max(sum / samples.length, 1e-20));
      if (db <= DIGITAL_SILENCE_DB) return { db, send: false, voice: false };
      noiseDb = Math.min(db, noiseDb + (NOISE_RISE_DB_PER_S * samples.length) / sampleRate);
      const overNoise = noiseDb + VOICE_OVER_NOISE_DB;
      return {
        db,
        send: db >= Math.min(MAX_THRESHOLD_DB, Math.max(MIN_THRESHOLD_DB, overNoise)),
        voice: db >= Math.max(MAX_THRESHOLD_DB, overNoise),
      };
    },

    /** The block, louder. */
    apply(samples: Float32Array, sampleRate: number): Float32Array {
      let peak = 1e-9;
      for (const v of samples) peak = Math.max(peak, Math.abs(v));
      const from = dbToGain(boostDb);
      const recovered = boostDb + (RECOVERY_DB_PER_S * samples.length) / sampleRate;
      boostDb = Math.max(0, Math.min(MAX_BOOST_DB, recovered, 20 * Math.log10(PEAK / peak)));
      const to = dbToGain(boostDb);
      // A short ramp between blocks: a jump in gain clicks.
      const ramp = Math.min(64, samples.length);
      return samples.map((v, i) => v * (i < ramp ? from + ((to - from) * i) / ramp : to));
    },

    /** Forget how loud the last thing was (the game's own sound, usually). */
    reset() {
      boostDb = MAX_BOOST_DB;
    },
  };
}
