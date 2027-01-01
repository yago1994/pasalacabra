/**
 * How the mic is opened.
 *
 * With echo cancellation on, iOS plays the page's sounds through the voice-call
 * unit, at call volume. On iOS 16 that is faint and the page can't raise it: on
 * an iPhone X the game was too quiet even with its own slider at the top, and
 * loud enough with echo cancellation off (measured with ?volumelab, 16.7.16).
 *
 * Only iOS 16: on newer versions turning it off is reported to send the sound
 * to the earpiece (https://bugs.webkit.org/show_bug.cgi?id=326286).
 *
 * The price is a raw mic: ~25 dB quieter (see speech/micBoost.ts) and it hears
 * the phone's own speaker, so nothing is sent to Azure while the game plays.
 */
import { isStagingMode } from "../env/getSpeechTokenUrl";

const TESTING = import.meta.env.DEV || isStagingMode();
const testParam = (name: string) => (TESTING ? new URLSearchParams(location.search).get(name) : null);

function wantsRawMic(): boolean {
  // Staging/dev: ?mic=raw or ?mic=call tries either one on any phone.
  if (TESTING) {
    const forced = testParam("mic");
    if (forced === "raw") return true;
    if (forced === "call") return false;
  }
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua)) return /\bOS 16_/.test(ua);
  // iPadOS reports itself as a Mac; touch support gives it away.
  return /Macintosh/.test(ua) && navigator.maxTouchPoints > 1 && /\bVersion\/16\./.test(ua);
}

export const RAW_MIC: boolean = wantsRawMic();
if (RAW_MIC) console.log("[mic] raw mode (no echo cancellation)");

/**
 * Tell the player from a TV or other people by how loud the room is
 * (speech/roomGate.ts), instead of sending everything above a fixed level.
 * Staging/dev only for now; ?gate=fixed goes back to the fixed level to compare.
 * Raw mode has its own room-noise gate (speech/micBoost.ts).
 */
export const ROOM_GATE: boolean = TESTING && !RAW_MIC && testParam("gate") !== "fixed";

export const MIC_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: !RAW_MIC,
  noiseSuppression: !RAW_MIC,
  // Staging/dev: ?agc=off stops the browser turning up a distant TV while nobody
  // talks. It makes quiet players quieter too, and Safari ignores it.
  autoGainControl: !RAW_MIC && testParam("agc") !== "off",
};
