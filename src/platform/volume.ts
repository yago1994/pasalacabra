/**
 * The game's own volume, and the one output every game sound goes through.
 *
 * Why: while a page has the mic open, iOS plays its audio at "call" volume
 * instead of media volume (https://bugs.webkit.org/show_bug.cgi?id=236219).
 * How loud that is depends on the phone, a page can't change it, and the
 * phone's volume buttons never take it down to silence. So the player gets a
 * control that goes above and below the normal level.
 */
import { RAW_MIC } from "./micMode";

// Not "pasalacabra_volume": positions saved there meant other levels.
const KEY = "pasalacabra_volume_v2";

/** Slider position, 0..1. The middle is the normal level for this device. */
export const DEFAULT_VOLUME = 0.5;

/**
 * Recent iPhones are loud at call volume: on a 15 Pro with the phone's volume
 * at minimum, the player still had to take the game down 21 to 27 dB. Starting
 * there makes the phone's minimum about right, and its buttons go up from it.
 *
 * Pages can't see the model, so this goes by screen size: everything bigger
 * than 390 pt except the older Plus/Max/XR sizes. An iPhone with a smaller or
 * older screen keeps the full level, since call volume can be faint there (X).
 */
function isLoudInCalls(): boolean {
  if (RAW_MIC || !/iPhone/.test(navigator.userAgent)) return false;
  const w = Math.min(screen.width, screen.height);
  return w > 390 && w !== 414 && w !== 428;
}

// Levels in dB; 0 is the level the sounds are mixed at. 0 on the slider is silence.
const NORMAL_DB = isLoudInCalls() ? -21 : 0;
const QUIETEST_DB = NORMAL_DB - 30;
// Past +12 dB the limiter eats the difference: the voice, measured on real
// clips, comes out ~5.5 dB louder there without clipping.
const LOUDEST_DB = 12;

const dbToGain = (db: number) => 10 ** (db / 20);

function readVolume(): number {
  try {
    const raw = localStorage.getItem(KEY);
    const v = raw === null ? NaN : Number(raw);
    return v >= 0 && v <= 1 ? v : DEFAULT_VOLUME;
  } catch {
    return DEFAULT_VOLUME;
  }
}

let volume = readVolume();

export function getVolume(): number {
  return volume;
}

function volumeDb(): number {
  if (volume <= 0) return -Infinity;
  if (volume >= DEFAULT_VOLUME) {
    return NORMAL_DB + ((volume - DEFAULT_VOLUME) / (1 - DEFAULT_VOLUME)) * (LOUDEST_DB - NORMAL_DB);
  }
  return QUIETEST_DB + (volume / DEFAULT_VOLUME) * (NORMAL_DB - QUIETEST_DB);
}

const volumeGain = () => dbToGain(volumeDb());

/** How much of the boost above 0 dB is in use, 0..1. */
const boost = () => Math.max(0, volumeDb() / LOUDEST_DB);

/** For speechSynthesis (custom games), which can be turned down but not boosted. */
export function deviceVoiceVolume(): number {
  return Math.min(1, volumeGain());
}

type Output = { gain: GainNode; limiter: DynamicsCompressorNode; trim: GainNode };
// One per context; a page only ever makes a few (the mic's, the staging voice tools').
const outputs = new Map<AudioContext, Output>();

// The harder the limiter works, the more its peaks overshoot: when boosting,
// it starts earlier and the result comes down a little, so nothing clips.
const settings = () => ({
  gain: volumeGain(),
  threshold: -1 - 2 * boost(),
  trim: dbToGain(-1.5 * boost()),
});

export function setVolume(v: number) {
  volume = Math.min(1, Math.max(0, v));
  try {
    localStorage.setItem(KEY, String(volume));
  } catch {
    // the choice just won't stick
  }
  const s = settings();
  for (const [ctx, out] of outputs) {
    if (ctx.state === "closed") {
      outputs.delete(ctx);
      continue;
    }
    // A short glide: jumping the gain mid-word clicks.
    out.gain.gain.setTargetAtTime(s.gain, ctx.currentTime, 0.02);
    out.limiter.threshold.setTargetAtTime(s.threshold, ctx.currentTime, 0.02);
    out.trim.gain.setTargetAtTime(s.trim, ctx.currentTime, 0.02);
  }
}

/** Connect game sounds here instead of to ctx.destination. */
export function gameOutput(ctx: AudioContext): AudioNode {
  let out = outputs.get(ctx);
  if (!out) {
    const s = settings();
    const gain = ctx.createGain();
    gain.gain.value = s.gain;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = s.threshold;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.1;
    const trim = ctx.createGain();
    trim.gain.value = s.trim;
    gain.connect(limiter).connect(trim).connect(ctx.destination);
    outputs.set(ctx, (out = { gain, limiter, trim }));
  }
  return out.gain;
}
