import { useEffect, useRef, useState } from "react";
import { getVolume, setVolume } from "../platform/volume";

type Props = {
  /** The player let go of the slider: play something so they hear the new level. */
  onPreview: () => void;
};

/** Speaker button in the game's top bar; opens a slider for the game's own volume. */
export default function VolumeControl({ onPreview }: Props) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(getVolume());
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className="volumeControl" ref={rootRef}>
      <button
        type="button"
        className="volumeBtn"
        aria-label="Volumen del juego"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {value <= 0 ? "🔇" : value < 0.5 ? "🔉" : "🔊"}
      </button>
      {open ? (
        <div className="volumePanel">
          <label className="volumeRow">
            <span aria-hidden="true">🔈</span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={value}
              aria-label="Volumen del juego"
              aria-valuetext={`${Math.round(value * 100)} %`}
              onChange={(e) => {
                const v = Number(e.target.value);
                setValue(v);
                setVolume(v);
              }}
              onPointerUp={onPreview}
              onKeyUp={(e) => {
                if (e.key.startsWith("Arrow")) onPreview();
              }}
            />
            <span aria-hidden="true">🔊</span>
          </label>
          <div className="volumeHint">¿Aún se oye bajo? Sube también el volumen del móvil desde esta pantalla.</div>
        </div>
      ) : null}
    </div>
  );
}
