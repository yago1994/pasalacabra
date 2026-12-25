import { useEffect, useRef, useState } from "react";
import { gameOutput, getVolume, setVolume } from "../platform/volume";

/**
 * Staging only (?volumelab): plays one real question with the mic set up in
 * different ways, to find which one an iPhone plays loud. On iOS 16 an iPhone X
 * is still faint with the game's slider at the top.
 *
 * Why these: in iOS 16's WebKit, echo cancellation runs capture *and* playback
 * through the voice-call audio unit, and the audio session stays in call mode
 * for as long as the page captures (or keeps playing after capturing, unless
 * navigator.audioSession says otherwise). Each test avoids one of those.
 */
type Mode = "none" | "current" | "raw" | "stream" | "release";
const TESTS: Array<{ mode: Mode; what: string }> = [
  { mode: "none", what: "no mic: the loudest this phone gets" },
  { mode: "current", what: "mic as the game has it today" },
  { mode: "raw", what: "mic without echo cancellation" },
  { mode: "stream", what: "played as a media stream" },
  { mode: "release", what: "mic off while the question plays" },
];
const RATINGS = ["Loud enough", "Too quiet", "Something's wrong"] as const;

type Result = {
  rating?: (typeof RATINGS)[number];
  /** Loudest the mic heard while we asked for a word, dBFS. */
  peakDb?: number;
  /** From the end of the question to the mic delivering sound. */
  micReadyMs?: number | null;
  sampleRate?: number;
  error?: string;
};

// Any published set works; the clip only has to be a real question.
const SET_URL = "/audio/es-2026-12-21/";
const VOICE_GAIN = 1.5; // as in playTts
const LISTEN_MS = 3500;
// iOS 16 leaves call mode 2 s after the last sound, so tests don't mix.
const SETTLE_MS = 2500;

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

function setSession(type: "auto" | "playback") {
  const session = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
  if (session) session.type = type;
}

function openMic(processing: boolean) {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: processing, noiseSuppression: processing, autoGainControl: processing },
    video: false,
  });
}

/** The question as the game plays it with the slider at the top, so every test plays identical audio. */
async function renderClip(): Promise<AudioBuffer> {
  const manifest = (await fetch(`${SET_URL}manifest.json`).then((r) => {
    if (!r.ok) throw new Error(`manifest ${r.status}`);
    return r.json();
  })) as { files: Record<string, string> };
  const line = Object.keys(manifest.files).find((t) => t.length > 60 && t.length < 90);
  if (!line) throw new Error("no clip of the right length");
  const bytes = await fetch(SET_URL + manifest.files[line]).then((r) => {
    if (!r.ok) throw new Error(`clip ${r.status}`);
    return r.arrayBuffer();
  });
  const decoded = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(bytes);
  const ctx = new OfflineAudioContext(1, decoded.length, 48000);
  const src = ctx.createBufferSource();
  src.buffer = decoded;
  const gain = ctx.createGain();
  gain.gain.value = VOICE_GAIN;
  const before = getVolume();
  setVolume(1);
  src.connect(gain).connect(gameOutput(ctx as unknown as AudioContext));
  src.start();
  // Restored only once rendered: setVolume also moves the gain of live outputs.
  return ctx.startRendering().finally(() => setVolume(before));
}

/** Mic level, polled: enough to tell that it works and when it starts. */
function meter(ctx: AudioContext, stream: MediaStream) {
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  const mute = ctx.createGain();
  mute.gain.value = 0;
  ctx.createMediaStreamSource(stream).connect(analyser).connect(mute).connect(ctx.destination);
  const buf = new Float32Array(analyser.fftSize);
  return () => {
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    return 10 * Math.log10(Math.max(sum / buf.length, 1e-12));
  };
}

export default function VolumeLab() {
  const [clip, setClip] = useState<AudioBuffer | null>(null);
  const [clipError, setClipError] = useState("");
  const [busy, setBusy] = useState<{ mode: Mode; step: string } | null>(null);
  const [results, setResults] = useState<Partial<Record<Mode, Result>>>({});
  const elRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    renderClip().then(setClip, (e) => setClipError(String(e)));
  }, []);

  const save = (mode: Mode, patch: Result) => setResults((r) => ({ ...r, [mode]: { ...r[mode], ...patch } }));

  const run = async (mode: Mode) => {
    if (!clip || busy) return;
    const step = (s: string) => setBusy({ mode, step: s });
    step("Starting…");
    setResults((r) => ({ ...r, [mode]: {} }));
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    const el = elRef.current;
    const stopMic = () => stream?.getTracks().forEach((t) => t.stop());
    try {
      // Same order as the game: the mic first, then the context.
      setSession(mode === "none" ? "playback" : "auto");
      if (mode !== "none") stream = await openMic(mode !== "raw");
      ctx = new AudioContext();
      await ctx.resume();
      let level = stream && mode !== "release" ? meter(ctx, stream) : null;
      if (mode === "release") {
        meter(ctx, stream!); // the mic was in use, as it is after an answer
        await sleep(500);
        stopMic();
        setSession("playback");
      }

      let out: AudioNode = ctx.destination;
      if (mode === "stream" && el) {
        const dest = ctx.createMediaStreamDestination();
        el.srcObject = dest.stream;
        await el.play();
        out = dest;
      }
      step("🔊 Listen to the question");
      const src = ctx.createBufferSource();
      src.buffer = clip;
      src.connect(out);
      const ended = new Promise((r) => (src.onended = r));
      src.start();
      await Promise.race([
        ended,
        sleep(clip.duration * 1000 + 3000).then(() => Promise.reject(new Error(`sound never played (${ctx?.state})`))),
      ]);
      save(mode, { sampleRate: ctx.sampleRate });
      if (mode === "none") return;

      const endedAt = performance.now();
      step("🎤 Now say a word");
      if (mode === "release") {
        setSession("auto");
        stream = await openMic(true);
        await ctx.resume();
        level = meter(ctx, stream);
      }
      let peakDb = -120;
      let micReadyMs: number | null = null;
      while (performance.now() - endedAt < LISTEN_MS) {
        const db = level!();
        if (db > -110 && micReadyMs === null) micReadyMs = Math.round(performance.now() - endedAt);
        peakDb = Math.max(peakDb, db);
        await sleep(30);
      }
      save(mode, { peakDb: Math.round(peakDb), micReadyMs });
    } catch (e) {
      save(mode, { error: String(e) });
    } finally {
      stopMic();
      if (el) {
        el.pause();
        el.srcObject = null;
      }
      await ctx?.close().catch(() => {});
      setSession("auto");
      step("Wait a moment…");
      await sleep(SETTLE_MS);
      setBusy(null);
    }
  };

  const ios = navigator.userAgent.match(/OS (\d+[_\d]*) like Mac/)?.[1].replace(/_/g, ".");
  const report = [
    `iOS ${ios ?? "?"} · session API ${"audioSession" in navigator ? "yes" : "no"}`,
    ...TESTS.map(({ mode }, i) => {
      const r = results[mode];
      if (!r) return `${i + 1} ${mode}: -`;
      const mic = r.peakDb === undefined ? "" : ` · mic ${r.peakDb} dB, ready ${r.micReadyMs ?? "never"} ms`;
      return `${i + 1} ${mode}: ${r.rating ?? "not rated"}${mic}${r.sampleRate ? ` · ${r.sampleRate} Hz` : ""}${r.error ? ` · ${r.error}` : ""}`;
    }),
  ].join("\n");
  useEffect(() => console.log("[volumelab]", report), [report]);

  const btn = (on: boolean): React.CSSProperties => ({
    padding: "10px 14px",
    borderRadius: 9999,
    border: "1px solid rgba(255,255,255,0.7)",
    background: on ? "white" : "transparent",
    color: on ? "#123" : "white",
    fontSize: 15,
  });

  return (
    <div style={{ minHeight: "100vh", padding: "24px 16px 48px", color: "white", maxWidth: 640, margin: "0 auto" }}>
      <h2 style={{ margin: "0 0 8px" }}>🔊 Volume test</h2>
      <p style={{ margin: "0 0 16px", lineHeight: 1.4 }}>
        Turn the phone volume all the way up. Play each sound, say a word when asked, then rate how loud the question
        was. When all 5 are done, send a screenshot of the results.
      </p>
      {!clip && <p>{clipError ? `Couldn't load the question: ${clipError}` : "Loading the question…"}</p>}
      <audio ref={elRef} playsInline />
      <div style={{ display: "grid", gap: 12 }}>
        {TESTS.map(({ mode, what }, i) => (
          <div key={mode} style={{ padding: 12, borderRadius: 12, background: "rgba(0,0,0,0.25)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <button type="button" style={btn(false)} disabled={!clip || !!busy} onClick={() => void run(mode)}>
                ▶ Sound {i + 1}
              </button>
              <span style={{ fontSize: 14 }}>{busy?.mode === mode ? busy.step : what}</span>
            </div>
            {results[mode] && busy?.mode !== mode && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10 }}>
                {RATINGS.map((rating) => (
                  <button key={rating} type="button" style={btn(results[mode]?.rating === rating)} onClick={() => save(mode, { rating })}>
                    {rating}
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
      <pre style={{ marginTop: 16, padding: 12, borderRadius: 12, background: "rgba(0,0,0,0.4)", fontSize: 12, whiteSpace: "pre-wrap" }}>
        {report}
      </pre>
    </div>
  );
}
