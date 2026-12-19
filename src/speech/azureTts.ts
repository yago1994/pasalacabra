/**
 * Azure text-to-speech, played through an AudioContext we choose (the mic's,
 * in ?audio=single mode) instead of the browser's speechSynthesis.
 * Same Speech resource and token as recognition.
 */
import * as sdk from "microsoft-cognitiveservices-speech-sdk";
import { getAzureAuth } from "./speechazure";
import { isStagingMode } from "../env/getSpeechTokenUrl";

const DEFAULT_VOICE = "es-ES-XimenaNeural";
const VOICE_KEY = "pasalacabra_tts_voice";
const RATE_KEY = "pasalacabra_tts_rate";
const DEFAULT_RATE = 1.05;

// Voice, speed and pauses are picked in the staging panel. Staging and prod
// share an origin (and localStorage), so prod ignores what was picked there.
const TUNABLE = import.meta.env.DEV || isStagingMode();

/** How fast the game reads (1 = the voice's normal speed). Staging can change it. */
export function getSpeechRate(): number {
  if (!TUNABLE) return DEFAULT_RATE;
  try {
    const v = Number(localStorage.getItem(RATE_KEY));
    return v >= 0.5 && v <= 2 ? v : DEFAULT_RATE;
  } catch {
    return DEFAULT_RATE;
  }
}

export function setSpeechRate(rate: number | null) {
  try {
    if (rate) localStorage.setItem(RATE_KEY, String(rate));
    else localStorage.removeItem(RATE_KEY);
  } catch {
    // the choice just won't stick
  }
}

/** Voice picked in the staging voice picker, else the default. */
export function getVoice(): string {
  if (!TUNABLE) return DEFAULT_VOICE;
  try {
    return localStorage.getItem(VOICE_KEY) || DEFAULT_VOICE;
  } catch {
    return DEFAULT_VOICE;
  }
}

export function setVoice(name: string | null) {
  try {
    if (name) localStorage.setItem(VOICE_KEY, name);
    else localStorage.removeItem(VOICE_KEY);
  } catch {
    // the choice just won't stick
  }
}

export type VoiceInfo = { name: string; label: string; gender: string; locale: string; kind: string };

/** Azure voices that speak Spain Spanish (es-ES natives first, then multilingual ones). */
export async function listSpanishVoices(): Promise<VoiceInfo[]> {
  const { token, region } = await getAzureAuth(false);
  const res = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/voices/list`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`voices list ${res.status}`);
  const all = (await res.json()) as Array<{
    ShortName: string;
    DisplayName?: string;
    LocalName?: string;
    Gender?: string;
    Locale: string;
    VoiceType?: string;
    SecondaryLocaleList?: string[];
  }>;
  const native = all.filter((v) => v.Locale === "es-ES");
  const multi = all.filter((v) => v.Locale !== "es-ES" && v.SecondaryLocaleList?.includes("es-ES"));
  return [...native, ...multi].map((v) => ({
    name: v.ShortName,
    label: v.LocalName || v.DisplayName || v.ShortName,
    gender: v.Gender ?? "",
    locale: v.Locale,
    kind: v.ShortName.includes("DragonHD") ? "HD" : v.Locale === "es-ES" ? "neural" : "multilingüe",
  }));
}

// Same text at the same rate is synthesized once (repeats, re-reads after a pause).
const cache = new Map<string, Promise<ArrayBuffer>>();

function escapeXml(s: string) {
  return s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);
}

// How to say the letter in "Contiene la X.": read bare, Azure takes the
// Roman-numeral letters for numbers ("la décima"). Only those: the rest read
// fine bare, and some read worse spelled out ("cu" came out as "CEO").
// Same as scripts/generate_audio.mjs.
const LETTER_NAMES: Record<string, string> = { I: "i", V: "uve", X: "equis", L: "ele", C: "ce", D: "de", M: "eme" };
const INTRO_LINE_RE = /^(Con la|Empieza por|Contiene la) ([A-ZÑ])\.$/;

/** The line as SSML, with the intro's letter spelled out. */
function ssmlText(text: string) {
  const m = text.match(INTRO_LINE_RE);
  const name = m && LETTER_NAMES[m[2]];
  return name ? `${m[1]} <sub alias="${name}">${m[2]}</sub>.` : escapeXml(text);
}

/** Pause marks used by the voice lab (and the generator): "/" short, "//" long. */
export const SHORT_PAUSE_MS = 300;
export const LONG_PAUSE_MS = 700;

function withPauses(escaped: string) {
  // Mark first, then expand: the <break …/> tags contain "/" themselves.
  return escaped
    .replace(/\s*\/\/\s*/g, "\uE001")
    .replace(/\s*\/\s*/g, "\uE002")
    .replace(/\uE001/g, ` <break time="${LONG_PAUSE_MS}ms"/> `)
    .replace(/\uE002/g, ` <break time="${SHORT_PAUSE_MS}ms"/> `);
}

// Azure bills every character inside <voice>, markup included, so the SSML
// stays lean: trimSilence() below removes the silence at the ends, and the
// short stop between sentences ("No. La respuesta…" pauses a full second
// otherwise) goes only on lines with more than one. Same as
// scripts/generate_audio.mjs.
const SENTENCE_GAP = `<mstts:silence type="Sentenceboundary-exact" value="100ms"/>`;
const MULTI_SENTENCE_RE = /[.!?…:;]\s+\S/;

function ssml(text: string, rate: number, voice: string, pauseMarks: boolean) {
  const pct = Math.round((rate - 1) * 100);
  const body = pauseMarks ? withPauses(escapeXml(text)) : ssmlText(text.trim());
  const gap = MULTI_SENTENCE_RE.test(text) ? SENTENCE_GAP : "";
  const spoken = pct === 0 ? body : `<prosody rate="${pct > 0 ? "+" : ""}${pct}%">${body}</prosody>`;
  return (
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="es-ES">` +
    `<voice name="${voice}">${gap}${spoken}</voice></speak>`
  );
}

/**
 * The same audio without the silence at either end (Azure still leaves almost
 * a second after a lone letter, as in "Empieza por A."), keeping a few ms so
 * words don't start or end abruptly.
 */
function trimSilence(ctx: BaseAudioContext, audio: AudioBuffer): AudioBuffer {
  const d = audio.getChannelData(0);
  let peak = 0;
  for (let i = 0; i < d.length; i++) peak = Math.max(peak, Math.abs(d[i]));
  const threshold = Math.max(0.004, peak * 0.02);
  let start = 0;
  while (start < d.length && Math.abs(d[start]) < threshold) start++;
  let end = d.length - 1;
  while (end > start && Math.abs(d[end]) < threshold) end--;
  start = Math.max(0, start - Math.round(audio.sampleRate * 0.03));
  end = Math.min(d.length, end + Math.round(audio.sampleRate * 0.08));
  if (end - start < audio.sampleRate * 0.1 || end - start >= d.length) return audio;
  const out = ctx.createBuffer(audio.numberOfChannels, end - start, audio.sampleRate);
  for (let c = 0; c < audio.numberOfChannels; c++) out.copyToChannel(audio.getChannelData(c).subarray(start, end), c);
  return out;
}

/** WAV bytes for `text` (cached). */
export function synthesize(text: string, rate = 1, voice = getVoice(), pauseMarks = false): Promise<ArrayBuffer> {
  const key = `${voice}|${rate}|${pauseMarks ? 1 : 0}|${text}`;
  let p = cache.get(key);
  if (!p) {
    p = (async () => {
      const { token, region } = await getAzureAuth(false);
      const config = sdk.SpeechConfig.fromAuthorizationToken(token, region);
      config.speechSynthesisOutputFormat = sdk.SpeechSynthesisOutputFormat.Riff24Khz16BitMonoPcm;
      // null audio config: hand us the bytes, don't play them through the SDK's own player.
      const synth = new sdk.SpeechSynthesizer(config, null as unknown as sdk.AudioConfig);
      try {
        return await new Promise<ArrayBuffer>((resolve, reject) => {
          synth.speakSsmlAsync(
            ssml(text, rate, voice, pauseMarks),
            (r) =>
              r.reason === sdk.ResultReason.SynthesizingAudioCompleted
                ? resolve(r.audioData)
                : reject(new Error(r.errorDetails || `tts ${r.reason}`)),
            (e) => reject(new Error(String(e)))
          );
        });
      } finally {
        synth.close();
      }
    })();
    p.catch(() => cache.delete(key));
    cache.set(key, p);
  }
  return p;
}

/** Pauses around the Azure voice, in ms. Staging can change them (🔊 panel). */
export const PAUSE_DEFAULTS = {
  /** "Empieza por A." → the clue. */
  intro: 250,
  /** After "Sí" / "No. La respuesta correcta es: …" → the next question. */
  afterFeedback: 150,
};
export type PauseName = keyof typeof PAUSE_DEFAULTS;
const PAUSE_KEY = "pasalacabra_tts_pause_";

export function getPauseMs(name: PauseName): number {
  if (!TUNABLE) return PAUSE_DEFAULTS[name];
  try {
    const v = localStorage.getItem(PAUSE_KEY + name);
    const n = v === null ? NaN : Number(v);
    return n >= 0 && n <= 3000 ? n : PAUSE_DEFAULTS[name];
  } catch {
    return PAUSE_DEFAULTS[name];
  }
}

export function setPauseMs(name: PauseName, ms: number | null) {
  try {
    if (ms === null) localStorage.removeItem(PAUSE_KEY + name);
    else localStorage.setItem(PAUSE_KEY + name, String(ms));
  } catch {
    // the choice just won't stick
  }
}

// Pre-generated lines (scripts/generate_audio.mjs, published to /audio/<set id>/),
// one manifest per set. Generated at normal speed: playback speeds them up.
type Manifest = { base: string; voice: string; files: Record<string, string> };
const manifests = new Map<string, Promise<Manifest | null>>();
const loadedManifests = new Map<string, Manifest | null>();
// The set being played: only its lines count as pre-generated.
let currentSet: string | null = null;
const pregenBytes = new Map<string, Promise<ArrayBuffer>>();

// A connection that hangs (Spanish ISPs blocking Cloudflare on LaLiga days)
// never fails a fetch by itself: give each request a deadline so it can be retried.
const FETCH_TIMEOUT_MS = 12_000;

async function fetchWithDeadline(url: string, init?: RequestInit): Promise<Response> {
  const ctrl = new AbortController();
  const t = window.setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    if (ctrl.signal.aborted) throw new Error(`timed out after ${FETCH_TIMEOUT_MS / 1000}s`);
    throw err;
  } finally {
    window.clearTimeout(t);
  }
}

function fetchPregen(url: string) {
  let p = pregenBytes.get(url);
  if (!p) {
    p = fetchWithDeadline(url).then((r) =>
      r.ok ? r.arrayBuffer() : Promise.reject(new Error(`audio ${r.status}`))
    );
    p.catch(() => pregenBytes.delete(url));
    pregenBytes.set(url, p);
  }
  return p;
}

// Sets whose manifest couldn't be fetched (timeout, no connection), as opposed
// to sets that simply have no audio (custom games answer 404).
const manifestUnreachable = new Set<string>();

async function fetchManifest(setId: string): Promise<Manifest | null> {
  // Staging's own generator runs publish to /audio-staging/, so experiments
  // there never change what prod players hear; prod's audio is the fallback.
  const roots = isStagingMode() ? ["/audio-staging/", "/audio/"] : ["/audio/"];
  let unreachable = false;
  for (const root of roots) {
    const base = `${root}${setId}/`;
    try {
      const res = await fetchWithDeadline(`${base}manifest.json`, { cache: "no-cache" });
      if (!res.ok) throw Object.assign(new Error(`manifest ${res.status}`), { status: res.status });
      const m = (await res.json()) as { voice: string; files: Record<string, string> };
      console.log("[tts] pre-generated audio", { base, voice: m.voice, lines: Object.keys(m.files).length });
      manifestUnreachable.delete(setId);
      return { base, voice: m.voice, files: m.files };
    } catch (err) {
      // An HTTP answer (404) means "no audio here"; anything else is the network.
      // GitHub Pages answers a missing path with its HTML 404 page, which fails
      // res.ok above, so a JSON error here only comes from a broken download.
      if ((err as { status?: number }).status === undefined) unreachable = true;
      console.log("[tts] no pre-generated audio here", { base, err: String(err) });
    }
  }
  if (unreachable) manifestUnreachable.add(setId);
  return null;
}

/** Fetch a set's manifest ahead of time (e.g. today's set when the app opens). */
export function prefetchPregeneratedAudio(setId: string): Promise<Manifest | null> {
  let p = manifests.get(setId);
  if (!p) {
    p = fetchManifest(setId).then((m) => {
      loadedManifests.set(setId, m);
      if (!m) manifests.delete(setId); // try again next time
      return m;
    });
    manifests.set(setId, p);
  }
  return p;
}

/** The set now being played: use its audio, and start downloading the clips. */
export function loadPregeneratedAudio(setId: string): Promise<PregenProgress> {
  currentSet = setId;
  let p = preloads.get(setId);
  if (!p) {
    p = preload(setId);
    preloads.set(setId, p);
    // A preload that didn't get everything can be run again (Reintentar).
    void p.then((r) => {
      if (r.status !== "ready" && r.status !== "none") preloads.delete(setId);
    });
  }
  return p;
}

/**
 * Where downloading a set's audio stands. The game waits for it before
 * Empezar: a clue that arrives late was read as silence (the device-voice
 * fallback is muted while the mic is open on iOS), so the player heard
 * "Empieza por A." and nothing else.
 *  - loading: still downloading
 *  - ready: every clip is here
 *  - partial: finished, but some clips failed after retries
 *  - unreachable: the manifest itself couldn't be fetched (network)
 *  - none: this set has no pre-generated audio (custom games)
 */
export type PregenStatus = "loading" | "ready" | "partial" | "unreachable" | "none";
export type PregenProgress = {
  setId: string;
  status: PregenStatus;
  done: number;
  failed: number;
  total: number;
  bytes: number;
  /** ms since the download started */
  ms: number;
};

const preloads = new Map<string, Promise<PregenProgress>>();
const progressBySet = new Map<string, PregenProgress>();
const progressListeners = new Set<(p: PregenProgress) => void>();

export function getPregenProgress(setId: string): PregenProgress | null {
  return progressBySet.get(setId) ?? null;
}

/** Called on every change in any set's download. Returns the unsubscribe. */
export function onPregenProgress(listener: (p: PregenProgress) => void): () => void {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

// A few at a time: fast on a good connection, and on a bad one the first
// questions (the manifest lists lines in game order) still come first.
const PRELOAD_CONCURRENCY = 3;
const PRELOAD_ATTEMPTS = 3;

async function preload(setId: string): Promise<PregenProgress> {
  const startedAt = Date.now();
  let cur: PregenProgress = { setId, status: "loading", done: 0, failed: 0, total: 0, bytes: 0, ms: 0 };
  const update = (patch: Partial<PregenProgress>) => {
    cur = { ...cur, ...patch, ms: Date.now() - startedAt };
    progressBySet.set(setId, cur);
    for (const l of progressListeners) l(cur);
  };
  update({});

  const m = await prefetchPregeneratedAudio(setId);
  if (!m) {
    update({ status: manifestUnreachable.has(setId) ? "unreachable" : "none" });
    return cur;
  }
  const urls = [...new Set(Object.values(m.files))].map((f) => m.base + f);
  update({ total: urls.length });

  let next = 0;
  const worker = async () => {
    while (next < urls.length) {
      const url = urls[next++];
      let ok = false;
      for (let attempt = 1; attempt <= PRELOAD_ATTEMPTS && !ok; attempt++) {
        try {
          const bytes = await fetchPregen(url);
          ok = true;
          update({ done: cur.done + 1, bytes: cur.bytes + bytes.byteLength });
        } catch (err) {
          console.log("[tts] clip download failed", { url, attempt, err: String(err) });
          if (attempt < PRELOAD_ATTEMPTS) await new Promise((r) => window.setTimeout(r, 500 * attempt));
        }
      }
      if (!ok) update({ failed: cur.failed + 1 });
    }
  };
  await Promise.all(Array.from({ length: Math.min(PRELOAD_CONCURRENCY, urls.length) }, worker));
  update({ status: cur.failed ? "partial" : "ready" });
  console.log("[tts] clips downloaded", cur);
  return cur;
}

function pregenUrl(text: string, voice: string) {
  const m = currentSet ? loadedManifests.get(currentSet) : null;
  const file = m && m.voice === voice ? m.files[text] : undefined;
  return file ? m!.base + file : null;
}

/**
 * Whether `text` has a pre-generated clip in the set being played. Lines that
 * don't (custom games) are read by the device's voice: live Azure costs money.
 */
export function hasPregenerated(text: string, voice = getVoice()): boolean {
  return pregenUrl(text.trim(), voice) !== null;
}

const SYNTH_TIMEOUT_MS = 10_000;
/** Question read-aloud volume: 1.5 = 50% louder than the files as generated. */
const VOICE_GAIN = 1.5;

/**
 * Speak `text` through `ctx`. `onDone` is called exactly once: "onend",
 * "stopped" or "error". Returns a function that stops playback.
 */
export function playTts(
  ctx: AudioContext,
  text: string,
  rate: number,
  onDone: (why: string) => void,
  voice = getVoice(),
  pauseMarks = false,
  /**
   * Synthesize with Azure when there's no clip. Only the staging voice tools
   * pass true: in a game, every live line is billed per player, so a missing
   * or failed clip reports "error" and the caller moves on without it.
   */
  allowLive = false
): () => void {
  let stopped = false;
  let done = false;
  let src: AudioBufferSourceNode | null = null;
  const finish = (why: string) => {
    if (done) return;
    done = true;
    onDone(why);
  };
  // A pre-generated file plays faster (playbackRate, which raises the pitch a
  // little); a live one is synthesized at `rate`.
  const url = pauseMarks ? null : pregenUrl(text.trim(), voice);
  let speedUp = !!url;
  const bytes = url
    ? fetchPregen(url).catch((err) => {
        if (!allowLive) throw err;
        console.log("[tts] pre-generated failed, reading live", String(err));
        speedUp = false;
        return synthesize(text, rate, voice, pauseMarks);
      })
    : allowLive
      ? synthesize(text, rate, voice, pauseMarks)
      : Promise.reject(new Error("no pre-generated clip (live Azure is off in games)"));
  // A token fetch that's stuck (a blocked worker) shouldn't leave the question
  // unread: give up and let the caller read it another way.
  const deadline = new Promise<never>((_, reject) =>
    window.setTimeout(() => reject(new Error("tts timed out")), SYNTH_TIMEOUT_MS)
  );
  Promise.race([bytes, deadline])
    // decodeAudioData detaches its input; keep the cached bytes intact.
    .then((bytes) => ctx.decodeAudioData(bytes.slice(0)))
    .then((audio) => {
      if (stopped) return finish("stopped");
      src = ctx.createBufferSource();
      src.buffer = trimSilence(ctx, audio);
      if (speedUp) src.playbackRate.value = rate;
      // Players found the voice too quiet: play it 50% louder (~+3.5 dB). The
      // clips peak around -4 dBFS, so a limiter catches any that would clip.
      const gain = ctx.createGain();
      gain.gain.value = VOICE_GAIN;
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -1;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.1;
      src.connect(gain).connect(limiter).connect(ctx.destination);
      src.onended = () => finish(stopped ? "stopped" : "onend");
      if (ctx.state !== "running") void ctx.resume().catch(() => {});
      src.start();
    })
    .catch((err) => {
      console.log("[tts] azure failed", String(err));
      finish("error");
    });
  return () => {
    stopped = true;
    try {
      src?.stop();
    } catch {
      // not started yet
    }
    finish("stopped");
  };
}

// Staging/dev: lets a console (or Claude, through the log relay) check that
// synthesis works end to end without playing a game.
if (import.meta.env.DEV || isStagingMode()) {
  (
    window as unknown as {
      __pasalacabraTts?: (text: string, voice?: string, pauseMarks?: boolean, rate?: number) => Promise<number>;
    }
  ).__pasalacabraTts = (text, voice = getVoice(), pauseMarks = false, rate = 1) =>
    synthesize(text, rate, voice, pauseMarks).then((bytes) => bytes.byteLength);
}
