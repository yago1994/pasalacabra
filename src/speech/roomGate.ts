/**
 * Decides which sound is the player and which is the room (a TV, people further
 * away). A TV says real words, so Azure would transcribe them and the game would
 * take them as an answer; what gives it away is that it's quieter than someone
 * holding the phone. Same idea as ConvoCraft's noise-gate.js, minus its
 * "one quiet moment" screen: here the room is measured as the game goes along.
 *
 * What it learned lasts the whole game, across speech reconnects.
 */
const FRAME_S = 0.04;

// Sound has to stand this far above the room to count as the player.
const OVER_ROOM_DB = 8;
const MIN_THRESHOLD_DB = -45; // the fixed cutoff used without this gate
const MAX_THRESHOLD_DB = -28; // however loud the room, a normal voice gets through

// Once a player's level is known the threshold stays within this range below it:
// never so high that it shuts them out, never so low that anything gets in.
const VOICE_MARGIN_MIN_DB = 7;
const VOICE_MARGIN_MAX_DB = 15;

// A player no louder than the TV would never be heard, which is worse than
// letting the TV in: every few seconds of blocked sound lowers the threshold a
// step, until something they say is confirmed.
const RELIEF_AFTER_FRAMES = 100; // 4 s
const RELIEF_STEP_DB = 4;

/** Loud frames in a row needed to open, so a click or a knock doesn't. */
const OPEN_FRAMES = 2;
/** Stay open through the gaps inside and between words. */
const HOLD_MS = 500;

// The room is measured in short windows and the quieter ones win: a TV is there
// in all of them, but people chatting before "Empezar" leave gaps.
const WINDOW_FRAMES = 25; // 1 s
const WINDOWS_KEPT = 10;
const QUIET_SHARE = 0.2;

/** How much of the latest loud sound tells the player's level (2.5 s). */
const VOICE_FRAMES = 62;

// Zeros from a mic that is still starting say nothing about the room.
const DIGITAL_SILENCE_DB = -110;

const percentile = (values: number[], share: number) =>
  [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * share)];

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export type RoomGate = ReturnType<typeof createRoomGate>;

export function createRoomGate() {
  // Off while the game itself is making sound: that's neither the room nor the player.
  let measuring = true;
  let listening = false;
  let blockedFrames = 0;
  let frames: number[] = [];
  let windows: number[] = [];

  let player = "";
  const voices = new Map<string, number>();
  let loudFrames: number[] = [];

  let loudInARow = 0;
  let quietMs = Infinity;
  let open = false;
  let loudestBlockedDb = -Infinity;

  const roomDb = () => (windows.length ? percentile(windows, QUIET_SHARE) : null);

  function thresholdDb(): number {
    const room = roomDb();
    const relief = Math.floor(blockedFrames / RELIEF_AFTER_FRAMES) * RELIEF_STEP_DB;
    // A loud room is capped before the relief, or the relief would do nothing there.
    const threshold = room === null ? MIN_THRESHOLD_DB : Math.min(room + OVER_ROOM_DB, MAX_THRESHOLD_DB) - relief;
    const voice = voices.get(player);
    const forPlayer =
      voice === undefined ? threshold : clamp(threshold, voice - VOICE_MARGIN_MAX_DB, voice - VOICE_MARGIN_MIN_DB);
    return clamp(forPlayer, MIN_THRESHOLD_DB, MAX_THRESHOLD_DB);
  }

  function measureRoom(db: number) {
    frames.push(db);
    if (frames.length < WINDOW_FRAMES) return;
    windows = [...windows, percentile(frames, 0.9)].slice(-WINDOWS_KEPT);
    frames = [];
  }

  const round = (db: number | null | undefined) =>
    db === null || db === undefined || !Number.isFinite(db) ? null : Math.round(db);

  return {
    /** A new game: the room may have changed, and the voices too. */
    reset() {
      measuring = true;
      listening = false;
      blockedFrames = 0;
      frames = [];
      windows = [];
      voices.clear();
      loudFrames = [];
    },

    /** Whose turn it is: people sharing a phone don't speak equally loud. */
    setPlayer(id: string) {
      if (id !== player) blockedFrames = 0;
      player = id;
    },

    /** The question has been read: from here on, sound is the player or the room. */
    listen() {
      measuring = true;
      listening = true;
      loudFrames = [];
      loudInARow = 0;
      quietMs = Infinity;
      open = false;
      loudestBlockedDb = -Infinity;
    },

    /** The game is about to make sound. */
    rest() {
      measuring = false;
      listening = false;
      frames = []; // half a window from before and half from after says little
    },

    /** One block of mic audio: its level, whether to send it, and whether someone is talking in it. */
    process(samples: Float32Array, sampleRate: number): { db: number; send: boolean; voice: boolean } {
      const count = Math.max(1, Math.round(samples.length / (sampleRate * FRAME_S)));
      const size = samples.length / count;
      const frameMs = (size / sampleRate) * 1000;
      const threshold = thresholdDb();
      let total = 0;
      let send = false;
      let voice = false;
      for (let f = 0; f < count; f++) {
        const from = Math.floor(f * size);
        const to = Math.floor((f + 1) * size);
        let sum = 0;
        for (let i = from; i < to; i++) sum += samples[i] * samples[i];
        total += sum;
        const db = 10 * Math.log10(Math.max(sum / (to - from), 1e-20));

        const loud = db >= threshold;
        loudInARow = loud ? loudInARow + 1 : 0;
        quietMs = loud && (open || loudInARow >= OPEN_FRAMES) ? 0 : quietMs + frameMs;
        open = quietMs < HOLD_MS;
        if (open) send = true;
        else loudestBlockedDb = Math.max(loudestBlockedDb, db);
        if (open && loud) voice = true;
        if (!measuring) continue;
        if (listening && !open && db >= MIN_THRESHOLD_DB) blockedFrames++;
        if (open && loud) loudFrames = [...loudFrames, db].slice(-VOICE_FRAMES);
        if (db > DIGITAL_SILENCE_DB) measureRoom(db);
      }
      return { db: 10 * Math.log10(Math.max(total / samples.length, 1e-20)), send, voice };
    },

    /** What was just heard was the player for sure (a right answer, "pasalacabra"): learn their level. */
    confirmVoice() {
      if (!loudFrames.length) return;
      // The loudest of it: with a TV getting through, most of it can be the TV.
      const level = percentile(loudFrames, 0.9);
      const known = voices.get(player);
      voices.set(player, known === undefined ? level : known * 0.7 + level * 0.3);
      loudFrames = [];
      blockedFrames = 0;
      frames = []; // the player isn't the room
    },

    /** For the log: levels in dBFS. */
    describe() {
      return {
        room: round(roomDb()),
        voice: round(voices.get(player)),
        threshold: round(thresholdDb()),
        loudestBlocked: round(loudestBlockedDb),
      };
    },
  };
}
