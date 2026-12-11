#!/usr/bin/env node
/**
 * Pre-generates everything the game says for a daily set (Azure TTS, MP3), so
 * players don't need speechSynthesis or a live Azure call during the game.
 *
 *   SPEECH_KEY=… SPEECH_REGION=westeurope node scripts/generate_audio.mjs 2026-10-26 [more days…]
 *
 * Reads daily/es/<day>.json and writes audio-out/<set id>/: one MP3 per line,
 * named by a hash of its text and of this script (so a regenerated clip gets a
 * new URL and no cache serves the old one), plus manifest.json ({ voice, files: { text: file } }).
 * The game looks lines up by exact text (src/speech/azureTts.ts), so the lines
 * here must match what src/App.tsx says, character for character.
 *
 * Audio is generated at normal speed; the game sets the playback speed.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const VOICE = process.env.TTS_VOICE || "es-ES-XimenaNeural";
const OUT_DIR = process.env.AUDIO_OUT_DIR || "audio-out";
const SETS_DIR = process.env.SETS_DIR || "daily/es";
const KEY = process.env.SPEECH_KEY;
const REGION = process.env.SPEECH_REGION || "westeurope";
// Hash of this script: the workflow regenerates a day when it changes.
const SCRIPT = await readFile(new URL(import.meta.url));
const GENERATOR = createHash("sha1").update(SCRIPT).digest("hex").slice(0, 12);

// Same split as speakQuestion() in src/App.tsx: the "Empieza por X." intro and
// the clue are read as two lines.
const INTRO_RE = /^(Con\s+la|Empieza\s+por|Contiene\s+la)\s+([A-ZÑ])\s*:\s*(.+)$/i;

/** Every line the game can say during this set. */
function linesForSet(set) {
  const lines = new Set(["Sí", "Tiempoo!"]);
  for (const qa of set.questions) {
    const t = qa.question.trim();
    const m = t.match(INTRO_RE);
    if (m) lines.add(`${m[1]} ${m[2].toUpperCase()}.`);
    lines.add((m ? m[3] : t).trim());
    lines.add(`No. La respuesta correcta es: ${qa.answer}`.trim());
  }
  return [...lines].filter(Boolean);
}

function escapeXml(s) {
  return s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]);
}

// How to say the letter in "Contiene la X.": read bare, Azure takes the
// Roman-numeral letters for numbers ("la décima"). Only those: the rest read
// fine bare, and some read worse spelled out ("cu" came out as "CEO").
// Same as src/speech/azureTts.ts.
const LETTER_NAMES = { I: "i", V: "uve", X: "equis", L: "ele", C: "ce", D: "de", M: "eme" };
const INTRO_LINE_RE = /^(Con la|Empieza por|Contiene la) ([A-ZÑ])\.$/;

/** The line as SSML, with the intro's letter spelled out. */
function ssmlText(text) {
  const m = text.match(INTRO_LINE_RE);
  const name = m && LETTER_NAMES[m[2]];
  return name ? `${m[1]} <sub alias="${name}">${m[2]}</sub>.` : escapeXml(text);
}

// Azure bills every character inside <voice>, markup included (only <speak>
// and <voice> are free): a 188-char wrapper of silence tags cost ~5x the
// questions themselves. So: no silence tags at the ends (the game trims the
// silence off each clip, src/speech/azureTts.ts), and the short stop between
// sentences only on lines that have more than one ("No. La respuesta…" would
// pause a full second otherwise). Same as src/speech/azureTts.ts.
const SENTENCE_GAP = `<mstts:silence type="Sentenceboundary-exact" value="100ms"/>`;
const MULTI_SENTENCE_RE = /[.!?…:;]\s+\S/;

async function synthesize(text, attempt = 1) {
  const gap = MULTI_SENTENCE_RE.test(text) ? SENTENCE_GAP : "";
  const ssml =
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="es-ES">` +
    `<voice name="${VOICE}">${gap}${ssmlText(text)}</voice></speak>`;
  const res = await fetch(`https://${REGION}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: "POST",
    headers: {
      "Ocp-Apim-Subscription-Key": KEY,
      "Content-Type": "application/ssml+xml",
      "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3",
      "User-Agent": "pasalacabra-audio",
    },
    body: ssml,
  });
  if (res.ok) return Buffer.from(await res.arrayBuffer());
  // 429 (throttled) and 5xx are worth a retry.
  if ((res.status === 429 || res.status >= 500) && attempt < 4) {
    await new Promise((r) => setTimeout(r, 1500 * attempt));
    return synthesize(text, attempt + 1);
  }
  throw new Error(`TTS ${res.status} for "${text.slice(0, 40)}": ${await res.text().catch(() => "")}`);
}

async function generateDay(day) {
  const raw = await readFile(path.join(SETS_DIR, `${day}.json`)).catch(() => null);
  if (!raw) return console.warn(`${day}: no set in ${SETS_DIR}, skipped`);
  const set = JSON.parse(raw.toString("utf8"));
  // This script + this day's questions. The workflow skips a day whose
  // published manifest has the same key (sha1 of the two files, concatenated).
  const key = createHash("sha1").update(SCRIPT).update(raw).digest("hex").slice(0, 12);
  const dir = path.join(OUT_DIR, set.id);
  await mkdir(dir, { recursive: true });
  const files = {};
  let bytes = 0;
  let chars = 0;
  for (const text of linesForSet(set)) {
    const name = createHash("sha1").update(`${GENERATOR}|${VOICE}|${text}`).digest("hex").slice(0, 16) + ".mp3";
    const audio = await synthesize(text);
    await writeFile(path.join(dir, name), audio);
    files[text] = name;
    bytes += audio.length;
    chars += text.length;
  }
  const manifest = { set: set.id, voice: VOICE, generator: GENERATOR, key, generatedAt: new Date().toISOString(), files };
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 1));
  console.log(`${set.id}: ${Object.keys(files).length} lines, ${chars} chars, ${(bytes / 1024).toFixed(0)} KB`);
}

if (!KEY) {
  console.error("SPEECH_KEY is not set (GitHub: Settings → Secrets and variables → Actions → SPEECH_KEY).");
  process.exit(1);
}
const days = process.argv.slice(2);
if (!days.length) {
  console.error("usage: generate_audio.mjs YYYY-MM-DD [YYYY-MM-DD…]");
  process.exit(1);
}
for (const day of days) await generateDay(day);
