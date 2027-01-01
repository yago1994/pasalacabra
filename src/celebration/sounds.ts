// The celebration's sounds. They come from the ~/GitHub/confetti app: the explosions, crowd
// and drum roll are its code-made ones (sfx/synth.py there), not the ElevenLabs set.
//
// Everything is a buffer played through one gain: the iPhone app stands in for Web Audio
// with only that much of it, so no oscillators and no scheduled starts.

import beep from "../assets/celebration/beep.m4a";
import boom1 from "../assets/celebration/boom1.m4a";
import boom2 from "../assets/celebration/boom2.m4a";
import cannon from "../assets/celebration/cannon.m4a";
import cheer from "../assets/celebration/cheer.m4a";
import crackle from "../assets/celebration/crackle.m4a";
import crash from "../assets/celebration/crash.m4a";
import drumroll from "../assets/celebration/drumroll.m4a";
import fanfare from "../assets/celebration/fanfare.m4a";
import { gameOutput } from "../platform/volume";

const FILES = { beep, boom1, boom2, cannon, cheer, crackle, crash, drumroll, fanfare };
type FileName = keyof typeof FILES;
const LEVELS: Record<FileName, number> = {
  beep: 0.6, boom1: 0.35, boom2: 0.35, cannon: 0.5, cheer: 0.28, crackle: 0.3, crash: 0.4, drumroll: 0.35, fanfare: 0.55,
};

const bytes = new Map<FileName, Promise<ArrayBuffer>>();
function download(name: FileName) {
  let p = bytes.get(name);
  if (!p) {
    p = fetch(FILES[name]).then((r) => {
      // The iPhone app serves its own audio files without a status, which reads as 0.
      if (!r.ok && r.status !== 0) throw new Error(`${name}: ${r.status}`);
      return r.arrayBuffer();
    });
    p.catch(() => bytes.delete(name)); // try again when it's needed
    bytes.set(name, p);
  }
  return p;
}

/** Downloads the sounds ahead of time, so the celebration can start on its cue. */
export function downloadCelebrationSounds() {
  for (const name of Object.keys(FILES) as FileName[]) void download(name).catch(() => {});
}

/** A major scale climbing from G3, one note per letter. */
const SCALE = [0, 2, 4, 5, 7, 9, 11];
function bell(ctx: AudioContext, i: number) {
  const freq = 196 * 2 ** ((SCALE[i % 7] + 12 * Math.floor(i / 7)) / 12);
  const rate = ctx.sampleRate, buf = ctx.createBuffer(1, Math.round(rate * 0.5), rate), d = buf.getChannelData(0);
  for (let k = 0; k < d.length; k++) {
    const t = k / rate, phase = (t * freq) % 1;
    d[k] = (4 * Math.abs(phase - 0.5) - 1) * Math.exp(-t * 10) * Math.min(1, t * 500) * Math.min(1, (d.length - k) / 400);
  }
  return buf;
}

/** Two short clicks. */
function shutter(ctx: AudioContext) {
  const rate = ctx.sampleRate, click = Math.round(rate * 0.05), buf = ctx.createBuffer(1, Math.round(rate * 0.15), rate);
  const d = buf.getChannelData(0);
  for (const from of [0, Math.round(rate * 0.09)])
    for (let k = 0; k < click; k++) d[from + k] = (Math.random() * 2 - 1) * (1 - k / click) ** 6;
  return buf;
}

export class CelebrationSounds {
  private ctx: AudioContext | null;
  private buffers = new Map<string, AudioBuffer>();
  private playing = new Set<AudioBufferSourceNode>();
  private closed = false;

  /** ctx: the game's own context; without one (or while it's suspended) the show is silent. */
  constructor(ctx: AudioContext | null) {
    this.ctx = ctx;
    if (!ctx) return;
    for (const name of Object.keys(FILES) as FileName[])
      void download(name)
        .then((b) => ctx.decodeAudioData(b.slice(0)))
        .then((b) => this.buffers.set(name, b))
        .catch((err) => console.warn("[celebration] no sound:", name, String(err)));
  }

  play(name: FileName) {
    const buf = this.buffers.get(name);
    if (buf) this.start(buf, LEVELS[name]);
  }

  bell(i: number) {
    if (this.ctx) this.start(bell(this.ctx, i), 0.16);
  }

  shutter() {
    if (this.ctx) this.start(shutter(this.ctx), 0.6);
  }

  stop() {
    this.closed = true;
    for (const src of this.playing) src.stop();
    this.playing.clear();
  }

  private start(buf: AudioBuffer, level: number) {
    const ctx = this.ctx;
    if (!ctx || this.closed || ctx.state !== "running") return;
    const src = ctx.createBufferSource(), gain = ctx.createGain();
    src.buffer = buf;
    gain.gain.value = level;
    src.connect(gain);
    gain.connect(gameOutput(ctx));
    src.onended = () => this.playing.delete(src);
    this.playing.add(src);
    src.start();
  }
}
