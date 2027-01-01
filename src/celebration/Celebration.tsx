import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import CabraIcon from "../cabra/CabraIcon";
import { RING, letterCenter } from "../cabra/engine";
import { snapshotGoat } from "../cabra/still";
import { useCabra } from "../cabra/useCabra";
import { PHOTO_RING_SCALE, composeWinnerPhoto, grabVideoFrame } from "../snapshotComposer";
import { ConfettiShow } from "./confettiShow";
import { CelebrationSounds } from "./sounds";
import "./celebration.css";

// Somebody got every letter right: the lights go off, the letters light up in gold one by
// one, then a camera, 3-2-1, confetti, and a picture of the winner.
// Designed on the canvas https://claude.ai/artifact/UTpS1hr173iLSphD12FTk8 ("Finishing the whole ring").

type Step = "dark" | "camera" | "count" | "confetti" | "photo";

type Props = {
  letters: readonly string[];
  /** Where the goat stands: the letter answered last. */
  index: number;
  /** The game's own camera view; its stream is shown here too. */
  cameraRef: RefObject<HTMLVideoElement | null>;
  getAudioCtx: () => AudioContext | null;
  footer?: { dateText: string; numberText: string };
  /** The picture, as soon as it's taken. */
  onPhoto: (photo: Blob) => void;
  onShare: () => void;
  onClose: () => void;
};

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
const PHOTO_SIZE = 800;

export default function Celebration({ letters, index, cameraRef, getAudioCtx, footer, onPhoto, onShare, onClose }: Props) {
  const [step, setStep] = useState<Step>("dark");
  const [lit, setLit] = useState(0);
  const [digit, setDigit] = useState(0);
  const [flash, setFlash] = useState(false);
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [calm] = useState(reducedMotion);
  const [stream] = useState(() => {
    const s = cameraRef.current?.srcObject;
    return s instanceof MediaStream && s.getVideoTracks().some((t) => t.readyState === "live") ? s : null;
  });

  const paperRef = useRef<HTMLCanvasElement>(null);
  const ringRef = useRef<HTMLDivElement>(null);
  const wordsRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const shareRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<SVGGElement>(null);
  const frontRef = useRef<SVGGElement>(null);
  const onPhotoRef = useRef(onPhoto);
  useEffect(() => {
    onPhotoRef.current = onPhoto;
  });

  const n = letters.length;
  const party = step === "confetti" || step === "photo";
  useCabra({
    backRef,
    frontRef,
    getAudioCtx,
    inputs: { n, index, statuses: letters.map(() => "correct"), phase: party ? "ended" : "playing", gameOver: party },
  });

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !stream) return;
    video.srcObject = stream;
    void video.play().catch(() => {}); // the picture then comes from the game's own view
  }, [stream]);

  useEffect(() => {
    const sounds = new CelebrationSounds(getAudioCtx());
    const show = new ConfettiShow(paperRef.current!, (name) => sounds.play(name));
    const resize = () => show.resize();
    window.addEventListener("resize", resize);
    snapshotGoat("king"); // ready by the time the picture is taken

    let over = false;
    let url = "";
    const timers: number[] = [];
    const at = (seconds: number, run: () => void) => timers.push(window.setTimeout(run, seconds * 1000));
    const ringBox = () => {
      const r = ringRef.current!.getBoundingClientRect();
      return { left: r.left, top: r.top, size: r.width, unit: r.width / RING.size };
    };

    const takePhoto = async () => {
      const r = ringBox();
      const own = videoRef.current, game = cameraRef.current;
      const face = stream ? ((own && grabVideoFrame(own)) ?? (game && grabVideoFrame(game))) : null;
      const confetti = calm
        ? null
        : show.shoot(r.left + r.size / 2, r.top + r.size / 2, r.size / PHOTO_RING_SCALE, PHOTO_SIZE);
      sounds.shutter();
      setFlash(true);
      try {
        const photo = await composeWinnerPhoto({ letters, goatIndex: index, face: face ?? null, confetti, footer });
        if (over) return;
        url = URL.createObjectURL(photo);
        setPhotoUrl(url);
        onPhotoRef.current(photo);
      } catch (err) {
        console.error("[celebration] no photo:", err);
      }
      if (over) return;
      setStep("photo");
      setFlash(false);
    };

    let t = 0;
    if (calm) setLit(n);
    else {
      sounds.play("boom1");
      t = 1;
      for (let i = 0; i < n; i++) {
        at(t, () => {
          const r = ringBox(), c = letterCenter(i, n);
          setLit(i + 1);
          sounds.bell(i);
          show.sparkle(r.left + c.x * r.unit, r.top + c.y * r.unit);
        });
        t += 0.25 - i * 0.0025;
      }
      t += 0.6;
      // the drum roll builds up to the camera
      at(Math.max(0, t - 2.95), () => sounds.play("drumroll"));
    }
    if (stream) {
      at(t, () => setStep("camera"));
      t += 1.5;
    }
    for (const d of [3, 2, 1]) {
      at(t, () => {
        setStep("count");
        setDigit(d);
        if (calm) sounds.play("beep");
        else show.count(d, window.innerHeight * 0.764, Math.min(190, window.innerHeight * 0.218));
      });
      t += 1;
    }
    at(t, () => {
      setStep("confetti");
      if (calm) sounds.play("fanfare");
      else show.burst();
    });
    at(t + (calm ? 0.1 : 2), () => void takePhoto());

    return () => {
      over = true;
      timers.forEach(clearTimeout);
      window.removeEventListener("resize", resize);
      show.stop();
      sounds.stop();
      if (url) URL.revokeObjectURL(url);
    };
    // One run from start to finish: nothing that changes meanwhile restarts it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // On the last screen the confetti is fainter behind the words, so they read.
  useLayoutEffect(() => {
    const paper = paperRef.current, words = wordsRef.current;
    if (step !== "photo" || !paper || !words) return;
    const fade = () => {
      const { top, bottom } = words.getBoundingClientRect();
      const mask = `linear-gradient(#000 ${top - 30}px, rgb(0 0 0 / 25%) ${top}px, rgb(0 0 0 / 25%) ${bottom}px, #000 ${bottom + 40}px)`;
      paper.style.setProperty("-webkit-mask-image", mask);
      paper.style.setProperty("mask-image", mask);
    };
    fade();
    shareRef.current?.focus({ preventScroll: true });
    window.addEventListener("resize", fade);
    return () => window.removeEventListener("resize", fade);
  }, [step]);

  const night = !party;
  const faceHidden = step === "dark" || step === "camera";
  return (
    <div className="celebration" role="dialog" aria-modal="true" aria-label={`Has acertado las ${n} letras`}>
      <div className="celebrationNight" style={{ opacity: night ? 1 : 0 }} />
      {step !== "photo" ? (
        <div className="celebrationScene">
          <div className="celebrationRing" ref={ringRef}>
            {stream ? (
              <video ref={videoRef} className="cameraInRing" muted playsInline autoPlay />
            ) : (
              <div className="celebrationKing"><CabraIcon pose="king" size="50%" /></div>
            )}
            <svg viewBox={`0 0 ${RING.size} ${RING.size}`} aria-hidden="true">
              <defs>
                <radialGradient id="celebrationHalo">
                  <stop offset="0.35" stopColor="#ffd94a" stopOpacity="0.75" />
                  <stop offset="1" stopColor="#ffd94a" stopOpacity="0" />
                </radialGradient>
              </defs>
              <circle className="celebrationVeil" cx={RING.cx} cy={RING.cy} r={RING.ringR + 3} style={{ opacity: faceHidden ? 0.93 : 0 }} />
              <g className="celebrationGoat" style={{ opacity: lit < n ? 0.3 : 1 }}><g ref={backRef} /></g>
              {letters.map((letter, i) => {
                const { x, y } = letterCenter(i, n), on = i < lit;
                return (
                  <g key={letter} className={on ? "celebrationLetter on" : "celebrationLetter"}>
                    {on ? <circle cx={x} cy={y} r={36} fill="url(#celebrationHalo)" /> : null}
                    <circle className="bulb" cx={x} cy={y} r={on ? 19 : 18} />
                    <text x={x} y={y + 6} textAnchor="middle">{letter}</text>
                  </g>
                );
              })}
              <g className="celebrationGoat" style={{ opacity: lit < n ? 0.3 : 1 }}><g ref={frontRef} /></g>
            </svg>
            {step === "camera" ? (
              <div className="celebrationCamera">
                <svg viewBox="0 0 48 48" aria-hidden="true">
                  <path d="M6 15H14L18 8H30L34 15H42V39H6Z" />
                  <circle cx="24" cy="26" r="7.5" />
                </svg>
              </div>
            ) : null}
            {stream && (step === "count" || step === "confetti") ? (
              <svg className="celebrationFrame" viewBox="0 0 400 400" aria-hidden="true">
                <path d="M92 122V92H122M278 92H308V122M308 278V308H278M122 308H92V278" />
              </svg>
            ) : null}
          </div>
        </div>
      ) : null}

      <canvas ref={paperRef} className="celebrationPaper" aria-hidden="true" />

      {step !== "photo" ? (
        <div className="celebrationWords" aria-live="polite">
          {step === "camera" ? <h1>Mira a la cámara</h1> : null}
          {step === "count" && stream ? <h1>¡Sonríe!</h1> : null}
          {step === "count" && calm ? <div className="celebrationDigit">{digit}</div> : null}
          {step === "confetti" ? <h1 className="pop">¡Enhorabuena!</h1> : null}
        </div>
      ) : (
        <div className="celebrationFinal">
          {photoUrl ? (
            <img
              className="celebrationPhoto"
              src={photoUrl}
              alt={stream ? `Tu foto dentro de las ${n} letras` : `La cabra dentro de las ${n} letras`}
            />
          ) : null}
          <div ref={wordsRef} className="celebrationResult">
            <h1>¡Has acertado<br />las {n} letras!</h1>
            <p>La cabra está muy impresionada</p>
          </div>
          <button ref={shareRef} type="button" className="celebrationShare" onClick={onShare}>
            Compartir
          </button>
          <button type="button" className="slideshowCloseBtn celebrationClose" onClick={onClose} aria-label="Cerrar">
            ✕
          </button>
        </div>
      )}
      <div className={flash ? "celebrationFlash on" : "celebrationFlash"} />
    </div>
  );
}
