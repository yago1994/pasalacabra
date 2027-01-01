import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import * as sdk from "microsoft-cognitiveservices-speech-sdk";
import LetterRing from "./components/LetterRing";
import CabraIcon from "./cabra/CabraIcon";
import { stillDataUrl } from "./cabra/still";
import GameDetails, { type SetupPlayer } from "./components/GameDetails";
import HomePage from "./components/HomePage";
import {
  SPANISH_LETTERS,
  type Letter,
  type QA,
  buildQuestionMap as buildSetQuestionMap,
  getSet,
  listSets,
  loadDailySet,
  localDayKey,
} from "./data/sets";
import { generatePlayerBanks } from "./questions/index";
import type { QA as TopicQA } from "./questions/types";
import sfxCorrectUrl from "./assets/sfx-correct.wav";
import sfxWrongUrl from "./assets/sfx-wrong.wav";
import sfxPasalacabraUrl from "./assets/sfx-pasalacabra.wav";
import cabraImage from "./assets/cabra.png";
import type { GameSession, Player, LetterStatus, DifficultyMode } from "./game/engine";
import { preflightAzureAuth, setPhraseHints } from "./speech/speechazure";
import { createAzureRecognizer } from "./speech/createAzureRecognizer";
import type { Topic } from "./questions/types";
import {
  captureSnapshotWithRing,
  grabVideoFrame,
  type StatusByLetter as SnapshotStatusByLetter,
  type LetterStatus as SnapshotLetterStatus,
} from "./snapshotComposer";
import type { CanvasRecording } from "./game/canvasRecorder";
import { createCanvasRecorder, downloadRecording, shareOrDownloadRecording } from "./game/canvasRecorder";
import { initializePendo, setPendoLocation, trackPendoEvent } from "./lib/pendo";
import { isStagingMode } from "./env/getSpeechTokenUrl";
import { formatDateLongES, getDailyGameNo } from "./lib/dailyIssue";
import { wholeRingMessage } from "./lib/shareMessage";
import PermissionNotice, { type PermissionNoticeMode } from "./components/PermissionNotice";
import { getMediaPermissionState, isAndroid } from "./platform/androidPermissions";
import { useAccount } from "./account/context";
import { setPendingCustomGame, takePendingCustomGame } from "./account/pendingCustomGame";
import { computeStats } from "./stats/aggregate";
import { DAILY_STORAGE_KEY } from "./stats/localResults";
import StatsSheet from "./components/StatsSheet";
import ProfilePage from "./components/ProfilePage";
import ArchivePage from "./components/ArchivePage";
import SignInSheet from "./components/SignInSheet";
import MicStatus from "./components/MicStatus";
import VolumeControl from "./components/VolumeControl";
import FakeSttPanel from "./components/FakeSttPanel";
import Celebration from "./celebration/Celebration";
import { downloadCelebrationSounds } from "./celebration/sounds";
import { FAKE_STT } from "./speech/fakeRecognizer";
import { getStagingSeconds } from "./env/stagingTime";
import { SINGLE_AUDIO } from "./platform/audioMode";
import { MIC_CONSTRAINTS, RAW_MIC, ROOM_GATE } from "./platform/micMode";
import { createRoomGate } from "./speech/roomGate";
import { deviceVoiceVolume, gameOutput } from "./platform/volume";
import { isAnswerCorrect, normalizeForCompare, removeDiacritics } from "./lib/answerMatch";
import {
  getPauseMs,
  getPregenProgress,
  getSpeechRate,
  hasPregenerated,
  loadPregeneratedAudio,
  onPregenProgress,
  playTts,
  prefetchPregeneratedAudio,
  type PregenProgress,
} from "./speech/azureTts";
import type { MicHealth } from "./speech/PushAudioStreamManager";
import {
  classifyMicError,
  describeBrowser,
  devPreviewFailure,
  reportMicFailure,
  type MicFailure,
} from "./platform/micDiagnostics";

// Player snapshot captured when timer runs out
export type PlayerSnapshot = {
  playerId: string;
  playerName: string;
  blob: Blob;
  blobUrl: string;
  statusByLetter: Record<Letter, LetterStatus>;
  correctCount: number;
  wrongCount: number;
};

type GamePhase = "idle" | "playing" | "ended";
type Screen = "home" | "setup" | "game" | "profile" | "archive";

// Wrong-answer faces: grab the camera a beat after the buzzer (to catch the
// reaction), keep a random sample per player, and use one for the end photo.
const WRONG_FACE_DELAY_MS = 700;
const WRONG_FACES_PER_PLAYER = 6;

type WrongFaces = { seen: number; frames: Array<{ letter: Letter; frame: HTMLCanvasElement }> };

// iOS Safari caps total canvas memory per page and only reclaims a dropped
// canvas on GC; zeroing its size frees the backing store right away.
function releaseFrame(frame: HTMLCanvasElement) {
  frame.width = 0;
  frame.height = 0;
}

/** For the goat under the celebration, which has its own. */
const noAudio = () => null;

function releaseWrongFaces(all: Map<string, WrongFaces>) {
  for (const faces of all.values()) faces.frames.forEach((f) => releaseFrame(f.frame));
  all.clear();
}

const TURN_SECONDS =180; // Default fallback (will be replaced by difficulty-based time)

function getTimeFromDifficulty(difficulty: DifficultyMode): number {
  const isStaging = isStagingMode();
  // Staging/dev only: the turn length picked on the home screen (or ?secs=N).
  const stagingSecs = getStagingSeconds();
  if (stagingSecs) return stagingSecs;
  switch (difficulty) {
    case "dificil": return isStaging ? 2 : 180; // 2 seconds in staging, 3 minutes in prod
    case "medio": return isStaging ? 15 : 240; // 15 seconds in staging, 4 minutes in prod
    case "facil": return isStaging ? 30 : 300; // 5 minutes
  }
}

/** Tally a finished game for the history: aciertos, fallos, pasadas, sin llegar. */
function countLetterStatuses(
  statusByLetter: Record<Letter, LetterStatus>,
  letters: readonly Letter[]
) {
  let correct = 0;
  let wrong = 0;
  let passed = 0;
  let unanswered = 0;
  for (const letter of letters) {
    switch (statusByLetter[letter]) {
      case "correct": correct++; break;
      case "wrong": wrong++; break;
      case "passed": passed++; break;
      default: unanswered++; break;
    }
  }
  return { correct, wrong, passed, unanswered };
}

function computeWinnerIds(snaps: PlayerSnapshot[]): Set<string> {
  if (!snaps.length) return new Set();
  const maxCorrect = Math.max(...snaps.map((s) => s.correctCount));
  const topPlayers = snaps.filter((s) => s.correctCount === maxCorrect);
  const minWrong = Math.min(...topPlayers.map((s) => s.wrongCount));
  return new Set(topPlayers.filter((s) => s.wrongCount === minWrong).map((s) => s.playerId));
}

// Still downloading the day's audio after this long: warn about the connection.
const AUDIO_SLOW_MS = 8000;
// The speech connection can be too weak to play live even when the questions
// are already on the phone: Azure then hears the player late or not at all.
type SpeechSlowKind = "connect" | "lag" | "no-response";
// Getting the speech token plus connecting to Azure took longer than this
// (measured on an iPhone: ~1.5 s on WiFi, ~3 s on 3G, ~6.3 s on "Very Bad Network").
const SPEECH_CONNECT_SLOW_MS = 4500;
// Azure's results are this far behind the audio we've sent it.
const SPEECH_LAG_SLOW_MS = 3000;
// The player spoke and Azure sent nothing back for this long.
const SPEECH_NO_RESPONSE_MS = 5000;
// A game left waiting (on "Empezar", or paused by a dropped connection) kept the
// mic open and Azure listening for as long as the page stayed open. After this
// long without a touch, stop. Dev/staging: ?idlestop=<seconds>.
const IDLE_STOP_MS = (() => {
  const secs = import.meta.env.DEV || isStagingMode() ? Number(new URLSearchParams(location.search).get("idlestop")) : 0;
  return secs > 0 ? secs * 1000 : 3 * 60 * 1000;
})();

type DailyStoredResult = {
  gameNo: number;
  completedAt: string;
  statusByLetter: Record<Letter, LetterStatus>;
  correctCount: number;
  wrongCount: number;
  snapshotBase64: string;
};

function dataURLtoBlob(dataURL: string): Blob {
  const [header, base64] = dataURL.split(",");
  const mime = header.match(/:(.*?);/)?.[1] ?? "image/webp";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function uniqueNonEmpty(list: string[]) {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of list) {
    const t = v.trim();
    if (!t) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

function buildPhraseHintsForAnswer(answer: string) {
  // Phrase hints for recognition bias (answer + common variants/confusions).
  // Keep this list small; big lists can hurt latency/quality.
  const a = answer.trim();
  const aNoDiacritics = removeDiacritics(a);
  const aNtildeToN = a.replace(/[ñÑ]/g, (m) => (m === "Ñ" ? "N" : "n"));
  const aNoDiacriticsNtildeToN = removeDiacritics(aNtildeToN);

  const lower = a.toLowerCase();
  const pluralS = lower.endsWith("s") ? a.slice(0, -1) : `${a}s`;
  const pluralEs = lower.endsWith("s") ? a : `${a}es`;

  return uniqueNonEmpty([
    a,
    aNoDiacritics,
    aNtildeToN,
    aNoDiacriticsNtildeToN,
    pluralS,
    removeDiacritics(pluralS),
    pluralEs,
    removeDiacritics(pluralEs),
    `el ${a}`,
    `la ${a}`,
  ]).slice(0, 10);
}

function formatTime(totalSeconds: number) {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return `${mm}:${ss}`;
}

function nextUnresolvedIndex(
  letters: readonly Letter[],
  statusByLetter: Record<Letter, LetterStatus>,
  startFrom: number
) {
  for (let offset = 1; offset <= letters.length; offset++) {
    const idx = (startFrom + offset) % letters.length;
    const l = letters[idx];
    const st = statusByLetter[l];
    if (st === "pending" || st === "passed" || st === "current") return idx;
  }
  return -1;
}

function anyUnresolved(statusByLetter: Record<Letter, LetterStatus>, letters: readonly Letter[]) {
  return letters.some((l) => {
    const st = statusByLetter[l];
    return st === "pending" || st === "passed" || st === "current";
  });
}

export default function App() {
  const DEBUG_STT = true;
  
  // Test mode: check URL parameter for single letter testing (e.g., ?testLetter=A)
  const testLetter = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    const letter = params.get("testLetter");
    if (letter && SPANISH_LETTERS.includes(letter as Letter)) {
      console.log(`🧪 TEST MODE: Testing with single letter "${letter}"`);
      return letter as Letter;
    }
    return null;
  }, []);
  
  const letters = testLetter ? [testLetter] : SPANISH_LETTERS;
  const availableSets = useMemo(() => listSets(), []);

  const [screen, setScreen] = useState<Screen>("home");
  const [setupPlayerCount, setSetupPlayerCount] = useState<number>(2);
  const [difficultyMode, setDifficultyMode] = useState<DifficultyMode>("medio");
  
  // Topic selection state
  const [selectedTopics, setSelectedTopics] = useState<Set<Topic>>(new Set());
  const [topicSelectionError, setTopicSelectionError] = useState<string>("");
  const [testMode, setTestMode] = useState<boolean>(isStagingMode());
  // Generated question banks for each player (indexed by player id)
  const [generatedBanks, setGeneratedBanks] = useState<Record<string, Map<Letter, TopicQA>>>({});
  
  const [setupPlayers, setSetupPlayers] = useState<SetupPlayer[]>(() => {
    const def = "set_04"; // Set all to set 4 as requested
    return [
      { name: "", setId: def },
      { name: "", setId: def },
    ];
  });
  const [session, setSession] = useState<GameSession | null>(null);

  const [phase, setPhase] = useState<GamePhase>("idle");
  const [timeLeft, setTimeLeft] = useState<number>(TURN_SECONDS); // active player's time
  const [gameOver, setGameOver] = useState<boolean>(false);
  const [gameOverMessage, setGameOverMessage] = useState<string>("");
  const [isDailyGame, setIsDailyGame] = useState<boolean>(false);
  const [confettiGoats, setConfettiGoats] = useState<Array<{ id: number; left: number; delay: number; pose: string }>>([]);

  // Account + stats. Works signed out too: results then live on the device.
  const account = useAccount();
  const { recordResult } = account;
  // Game numbers already written to the history this session, so restoring a
  // finished game (or a re-render) never stores the same game twice.
  const recordedGamesRef = useRef<Set<number>>(new Set());
  // Stats surfaces: the post-game sheet and the sign-in sheet are overlays,
  // the profile and the archive are screens of their own.
  const [statsOpen, setStatsOpen] = useState<boolean>(false);
  const [signInOpen, setSignInOpen] = useState<boolean>(false);
  // Why the sign-in sheet is open: custom games need an account.
  const [signInPurpose, setSignInPurpose] = useState<"stats" | "custom">("stats");

  // State, not a one-off memo: a tab or home-screen app left open overnight
  // must move on to the new day's game (see the day-change effect below).
  const [todayGameNo, setTodayGameNo] = useState<number>(() => getDailyGameNo(new Date()));
  const stats = useMemo(() => computeStats(account.results), [account.results]);
  const todayResult = useMemo(
    () => account.results.find((r) => r.gameNo === todayGameNo && r.attempt === 1) ?? null,
    [account.results, todayGameNo]
  );
  // Every day's set now ships (daily/es/), but starting a past game isn't
  // wired yet, so the archive still only offers today's.
  const playableGames = useMemo(() => [todayGameNo], [todayGameNo]);

  // Today's set, fetched as soon as the app opens so tapping "Juego de hoy"
  // doesn't wait on the network: startDailyGame stays await-free, which iOS
  // needs to treat the audio/mic warm-up as part of the tap. "set_01" only
  // if the build has no dated sets at all.
  // Both caches are keyed by the local day they were loaded for: the home
  // screen's "No. N · fecha" is worked out from the clock every time it's
  // shown, so a set cached on an earlier day would be played under today's
  // number.
  const dailySetIdRef = useRef<{ day: string; id: string } | null>(null);
  const dailySetLoadRef = useRef<{ day: string; promise: Promise<string> } | null>(null);
  const loadTodaysSet = useCallback((): Promise<string> => {
    const day = localDayKey(new Date());
    if (dailySetLoadRef.current?.day !== day) {
      const load = {
        day,
        promise: loadDailySet(new Date()).then(
          (set) => {
            const id = set?.id ?? "set_01";
            dailySetIdRef.current = { day, id };
            // Its audio manifest too, so the first question can use it.
            void prefetchPregeneratedAudio(id);
            return id;
          },
          (err) => {
            console.warn("Failed to load today's set:", err);
            // Try again on the next tap.
            if (dailySetLoadRef.current === load) dailySetLoadRef.current = null;
            return "set_01";
          }
        ),
      };
      dailySetLoadRef.current = load;
    }
    return dailySetLoadRef.current.promise;
  }, []);
  // Today's set id if it's already loaded, so starting the game needs no await.
  const loadedTodaysSetId = (): string | null => {
    const loaded = dailySetIdRef.current;
    return loaded && loaded.day === localDayKey(new Date()) ? loaded.id : null;
  };
  useEffect(() => {
    void loadTodaysSet();
  }, [loadTodaysSet]);
  // The day can change while the app stays open (most often a phone resuming
  // a backgrounded tab or home-screen app the next morning): move to the new
  // day's number and fetch its set before "Juego de hoy" is tapped.
  useEffect(() => {
    const refreshDay = () => {
      if (document.visibilityState !== "visible") return;
      setTodayGameNo(getDailyGameNo(new Date()));
      void loadTodaysSet();
    };
    document.addEventListener("visibilitychange", refreshDay);
    window.addEventListener("focus", refreshDay);
    return () => {
      document.removeEventListener("visibilitychange", refreshDay);
      window.removeEventListener("focus", refreshDay);
    };
  }, [loadTodaysSet]);
  const [subscribeNotice, setSubscribeNotice] = useState<string | null>(null);

  const openStats = useCallback(() => {
    setSignInOpen(false);
    setStatsOpen(true);
  }, []);

  // Custom games are for signed-in players only. Signing in leaves the page
  // (OAuth redirect, email link), so the wish to go there is kept on the
  // device and honoured once the account is back. Builds without accounts
  // (local dev with no Supabase) keep custom games open.
  const customNeedsAccount = account.accountsEnabled && !account.signedIn;
  function openCustomGame() {
    if (!customNeedsAccount) {
      setScreen("setup");
      return;
    }
    setPendingCustomGame(true);
    setSignInPurpose("custom");
    setSignInOpen(true);
  }
  useEffect(() => {
    if (!account.signedIn || !takePendingCustomGame()) return;
    setSignInOpen(false);
    setSignInPurpose("stats");
    setScreen("setup");
  }, [account.signedIn]);
  // Signed out (or never signed in) on the setup screen: back home.
  useEffect(() => {
    if (screen === "setup" && customNeedsAccount && !account.loading) setScreen("home");
  }, [screen, customNeedsAccount, account.loading]);

  // Only today's game can be started for now. The archive keeps the older
  // rows visible (and locked) so the shape of the feature is already there.
  // Not memoised on purpose: startDailyGame is redefined every render, and a
  // memoised copy would keep calling a stale one.
  function handlePlayGame(gameNo: number) {
    if (gameNo !== todayGameNo) return;
    setStatsOpen(false);
    setScreen("home");
    void startDailyGame();
  }

  const handleSubscribe = useCallback(async () => {
    if (account.canStubSubscription) {
      await account.grantStubSubscription(true);
      setSubscribeNotice(null);
      return;
    }
    setSubscribeNotice("El pago todavía no está enchufado — llega con Stripe en la siguiente entrega.");
  }, [account]);

  // Player snapshots for end-of-game slideshow
  const [playerSnapshots, setPlayerSnapshots] = useState<PlayerSnapshot[]>([]);
  /** The show for a player who got every letter right, while it's on screen. */
  const [celebration, setCelebration] = useState<{ playerId: string; playerName: string; index: number } | null>(null);
  const wrongFacesRef = useRef<Map<string, WrongFaces>>(new Map());
  const [slideshowIndex, setSlideshowIndex] = useState<number>(0);
  const [slideshowActive, setSlideshowActive] = useState<boolean>(false);
  const [showAnswers, setShowAnswers] = useState<boolean>(false);

  // Per-player saved progress
  type PlayerState = {
    statusByLetter: Record<Letter, LetterStatus>;
    currentIndex: number;
    timeLeft: number;
    revealed: boolean;
  };
  const [playerStates, setPlayerStates] = useState<Record<string, PlayerState>>({});

  const [statusByLetter, setStatusByLetter] = useState<Record<Letter, LetterStatus>>(() => {
    const initial = {} as Record<Letter, LetterStatus>;
    for (const l of letters) initial[l] = "pending";
    return initial;
  });

  const [currentIndex, setCurrentIndex] = useState<number>(0);
  const [revealed, setRevealed] = useState<boolean>(false);
  const [turnMessage, setTurnMessage] = useState<string>("");
  const [feedback, setFeedback] = useState<null | "correct" | "wrong">(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const [recentlyCorrectLetter, setRecentlyCorrectLetter] = useState<Letter | null>(null);
  const [lastWrongLetter, setLastWrongLetter] = useState<Letter | null>(null); // For override button

  // Camera
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [hasCameraStream, setHasCameraStream] = useState<boolean>(false);
  // Why the mic didn't start (shown next to "Empezar" and reported to Pendo).
  const [micFailure, setMicFailure] = useState<MicFailure | null>(null);
  const failMic = useCallback((failure: MicFailure) => {
    setMicFailure(failure);
    void reportMicFailure(failure);
  }, []);
  const shownMicFailure = devPreviewFailure() ?? micFailure;
  const cameraFacingMode: "user" | "environment" = "user";

  // Android-only permission coaching (see src/platform/androidPermissions.ts).
  const [permissionNotice, setPermissionNotice] = useState<PermissionNoticeMode | null>(null);
  const [micErrorName, setMicErrorName] = useState<string>("");
  // Show the "why we need the mic" primer at most once per session.
  const permissionPrimerShownRef = useRef<boolean>(false);
  // The start flow to re-enter once the user acknowledges the notice.
  const pendingStartRef = useRef<null | (() => void)>(null);

  // Video recording for sharing
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const recorderRef = useRef<ReturnType<typeof createCanvasRecorder> | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [recording, setRecording] = useState<CanvasRecording | null>(null);
  const SLIDE_MS = 1500;
  // Keep a ref mirror so timeouts/raf can read the latest value
  const isRecordingRef = useRef(false);
  useEffect(() => {
    isRecordingRef.current = isRecording;
  }, [isRecording]);
  // Safari can produce 0-byte/unplayable blobs if we start recording before the canvas paints.
  const recordingHasPaintedRef = useRef(false);
  const recordingImageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());

  // Speech (Text-to-speech)
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const lastSpokenKeyRef = useRef<string | null>(null);

  // Speech-to-text (browser)
  const recognitionRef = useRef<sdk.SpeechRecognizer | null>(null);
  const phraseListRef = useRef<sdk.PhraseListGrammar | null>(null);
  const sttStartPromiseRef = useRef<Promise<void> | null>(null);
  const sttGenRef = useRef<number>(0);
  const sttAutoSubmitTimerRef = useRef<number | null>(null);
  const sttAutoSubmitSeqRef = useRef<number>(0);
  // Interim-based auto-submit: faster response when user stops speaking
  const sttInterimAutoSubmitTimerRef = useRef<number | null>(null);
  const sttLastInterimTextRef = useRef<string>("");
  const sttLastInterimAtRef = useRef<number>(0);
  const sttLastFinalTextRef = useRef<string>("");
  const sttLastFinalAtRef = useRef<number>(0);
  const micWarmRef = useRef<boolean>(false);
  const ttsWarmRef = useRef<boolean>(false);
  const ttsPrimeAtRef = useRef<number>(0);
  const ttsPrimingRef = useRef<boolean>(false);
  const ttsPrimeWaiterRef = useRef<null | (() => void)>(null);
  const ttsSeqRef = useRef<number>(0);
  const sttMicReadyChimeKeyRef = useRef<string | null>(null);
  const sttPreStartTimerRef = useRef<number | null>(null);
  const [isListening, setIsListening] = useState<boolean>(false);
  const [sttSupported, setSttSupported] = useState<boolean>(true);
  const sttSupportedRef = useRef(true);
  sttSupportedRef.current = sttSupported;
  const [sttError, setSttError] = useState<string>("");
  const [answerText, setAnswerText] = useState<string>("");
  const userEditedAnswerRef = useRef<boolean>(false);
  const [questionRead, setQuestionRead] = useState<boolean>(false);
  const [earlySkipAllowed, setEarlySkipAllowed] = useState<boolean>(false);
  const earlySkipTimerRef = useRef<number | null>(null);
  const [sttPreflightChecking, setSttPreflightChecking] = useState<boolean>(false);
  const sttCommandKeyRef = useRef<string | null>(null);
  const sttDesiredRef = useRef<boolean>(false);
  const sttLastHintsRef = useRef<string[]>([]);
  const sttRestartTimerRef = useRef<number | null>(null);
  const sttRestartCountRef = useRef<number>(0);
  const sttLastErrorRef = useRef<string | null>(null);
  // Speech dropped mid-turn: the clock and the questions wait until the
  // recognizer is back and the player taps "Seguir".
  const [micPaused, setMicPaused] = useState<boolean>(false);
  // Nobody touched a waiting game for IDLE_STOP_MS: the mic is off until they tap.
  const [micAsleep, setMicAsleep] = useState<boolean>(false);
  // Download of the active set's audio clips (see audioGate).
  const [audioPreload, setAudioPreload] = useState<PregenProgress | null>(null);
  const [audioSlowFor, setAudioSlowFor] = useState<string | null>(null);
  const [audioBypassFor, setAudioBypassFor] = useState<string | null>(null);
  // Dev builds: ?speechslow=no-response previews the in-turn notice.
  const [speechSlow, setSpeechSlow] = useState<SpeechSlowKind | null>(() =>
    import.meta.env.DEV ? (new URLSearchParams(location.search).get("speechslow") as SpeechSlowKind | null) : null
  );
  const lastRecogEventAtRef = useRef<number>(0);
  const speechSlowReportedRef = useRef<Set<string>>(new Set());
  const audioPreloadReportedRef = useRef<Set<string>>(new Set());
  const micPausedRef = useRef<boolean>(false);
  const sttArmedRef = useRef<boolean>(false);
  const sttArmedAtRef = useRef<number>(0); // Timestamp when mic was armed - used to ignore stale results
  const sttPostFlushRef = useRef<boolean>(false); // True when arming after a barrier restart/flush
  const sttBellPendingRef = useRef<boolean>(false); // True when we should play chime on first non-empty partial
  const phaseRef = useRef<GamePhase>("idle");
  const activePlayerIdRef = useRef<string | null>(null);
  const activeSetIdRef = useRef<string>("");
  const currentLetterRef = useRef<Letter>(letters[0]);
  const currentIndexRef = useRef<number>(0);
  const currentQARef = useRef<{ question: string; answer: string }>({ question: "", answer: "" });
  const statusByLetterRef = useRef<Record<Letter, LetterStatus>>({} as Record<Letter, LetterStatus>);
  const sessionRef = useRef<GameSession | null>(null);
  const playerStatesRef = useRef<Record<string, PlayerState>>({});
  // Ref to always call the latest submitAnswer (avoids stale closures in persistent recognizer)
  const submitAnswerRef = useRef<(spokenOverride?: string) => void>(() => {});
  // Track player switches to avoid persisting stale values when loading a new player's state
  const lastLoadedPlayerIdRef = useRef<string | null>(null);

  // Speech-to-text (Azure)// Holds a cleanup function for the Azure mic stream + meter
  const azureMicCloseRef = useRef<null | (() => void)>(null);
  // Store the MediaStream to reuse across recognizer restarts (prevents Chrome permission prompts)
  const azureMicStreamRef = useRef<MediaStream | null>(null);

  // Optional: expose current mic volume in dB for gating/debug
  const micDbRef = useRef<null | (() => number)>(null);
  // Is audio really flowing from the mic? (see the mic watchdog)
  const micHealthRef = useRef<null | (() => MicHealth)>(null);
  // The mic's AudioContext: in ?audio=single mode every sound plays through it.
  const micCtxRef = useRef<AudioContext | null>(null);
  // Stops the Azure TTS playback in progress (?audio=single).
  const ttsStopRef = useRef<null | (() => void)>(null);
  const micSilentReportsRef = useRef<number>(0);

  // Push-stream gating: control what audio reaches Azure during TTS
  const openGateRef = useRef<null | (() => void)>(null);
  const closeGateRef = useRef<null | (() => void)>(null);
  // Tells the players from the room (a TV); reset for each game, kept across reconnects.
  const [roomGate] = useState(() => (ROOM_GATE ? createRoomGate() : null));
  const resumeAudioContextRef = useRef<null | (() => Promise<void>)>(null);
  function sttLog(...args: unknown[]) {
    if (!DEBUG_STT) return;
    console.log("[stt]", ...args);
  }

  /**
   * Android-only: coach the user through the microphone permission before we
   * touch getUserMedia.
   *
   * On Chrome for Android a denial is permanent — the prompt never comes back,
   * `getUserMedia` rejects instantly, the recognizer never starts and "Empezar"
   * stays disabled forever. So we explain up front why the mic is needed, and if
   * it is already blocked we show recovery steps instead of walking into a dead
   * game. iOS Safari re-asks on the next load and has no Permissions API, so
   * `isAndroid()` plus a "unknown" state both keep that platform on its existing
   * path.
   *
   * @param retry the start flow to re-enter once the user acknowledges.
   * @returns true if the caller should stop and let the notice drive the flow.
   */
  async function coachAndroidMicPermission(retry: () => void): Promise<boolean> {
    if (!isAndroid()) return false;

    const state = await getMediaPermissionState("microphone");

    if (state === "denied") {
      pendingStartRef.current = retry;
      failMic({ reason: "denied", stage: "mic", errorName: "NotAllowedError", errorMessage: "permission state: denied" });
      setPermissionNotice("blocked");
      sttLog("android mic permission blocked");
      return true;
    }

    // Already granted, or the browser won't tell us: behave exactly as before.
    if (state === "granted" || state === "unknown") return false;

    // state === "prompt": explain before the browser's own dialog appears.
    if (permissionPrimerShownRef.current) return false;
    permissionPrimerShownRef.current = true;
    pendingStartRef.current = retry;
    setPermissionNotice("explain");
    sttLog("android mic primer shown");
    return true;
  }

  function flagSpeechSlow(kind: SpeechSlowKind, details: Record<string, number>) {
    setSpeechSlow(kind);
    sttLog("speech slow", { kind, ...details });
    if (speechSlowReportedRef.current.has(kind)) return;
    speechSlowReportedRef.current.add(kind);
    trackPendoEvent("Speech Slow", {
      kind,
      ...details,
      phase: phaseRef.current,
      online: navigator.onLine,
      ...describeBrowser(),
      userAgent: navigator.userAgent.slice(0, 300),
    });
  }

  /**
   * How far behind the player Azure is: a result says where in the audio it
   * stands, and we know how much audio we've sent. On a weak uplink the gap
   * grows (the SDK keeps queueing audio it can't upload), so the answer is
   * heard seconds late or after the question has moved on.
   */
  function noteRecognizerHeard(result: sdk.SpeechRecognitionResult) {
    lastRecogEventAtRef.current = Date.now();
    const h = micHealthRef.current?.();
    if (!h?.pushedMs || !result.duration) return;
    const lagMs = Math.round(h.pushedMs - (result.offset + result.duration) / 10_000);
    sttLog("heard", { lagMs });
    if (lagMs > SPEECH_LAG_SLOW_MS) flagSpeechSlow("lag", { lagMs });
    else if (lagMs < SPEECH_LAG_SLOW_MS / 2) setSpeechSlow((s) => (s === "lag" || s === "no-response" ? null : s));
  }

  async function warmupMicrophoneOnce() {
    if (micWarmRef.current) return;
    micWarmRef.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: RAW_MIC ? MIC_CONSTRAINTS : true, video: false });
      for (const t of stream.getTracks()) t.stop();
      sttLog("mic warmup ok");
    } catch (err) {
      // If permission is denied, we still mark warmed to avoid repeated prompts.
      sttLog("mic warmup failed", String(err));
    }
  }

  // Single-audio mode only reads with the device's voice when the set has no
  // pre-generated audio (custom games); "Sí" is in every manifest.
  function usesDeviceVoice() {
    return !SINGLE_AUDIO || !hasPregenerated("Sí");
  }

  function warmupSpeechSynthesisOnce() {
    // iOS only lets speechSynthesis talk after a first use inside a tap.
    if (!usesDeviceVoice()) return;
    if (ttsWarmRef.current) return;
    if (!("speechSynthesis" in window)) return;
    ttsWarmRef.current = true;
    try {
      // Some browsers "warm up" the TTS pipeline on first utterance (volume ducking / ramp).
      // Speak a near-instant, muted utterance once so the first real question sounds consistent.
      const u = new SpeechSynthesisUtterance(".");
      const v = getSpanishVoice(voices);
      if (v) u.voice = v;
      u.lang = (v?.lang || "es-ES") as string;
      u.volume = 0;
      u.rate = 10;
      u.pitch = 1;
      window.speechSynthesis.speak(u);
    } catch {
      // ignore
    }
  }

  function primeSpeechSynthesisIfNeeded(onReady: () => void) {
    if (!usesDeviceVoice() || !("speechSynthesis" in window)) {
      onReady();
      return;
    }
    const now = Date.now();
    // iOS/Safari can "duck/ramp" TTS volume on the first utterance after inactivity or audio-session changes.
    // Prime with a near-silent, very short utterance so the *real* question starts at full volume.
    // Already priming: the newest caller takes over (it used to be dropped,
    // leaving the question unread).
    ttsPrimeWaiterRef.current = onReady;
    if (ttsPrimingRef.current) return;
    if (ttsPrimeAtRef.current && now - ttsPrimeAtRef.current < 60_000) {
      ttsPrimeWaiterRef.current = null;
      onReady();
      return;
    }

    ttsPrimingRef.current = true;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      ttsPrimingRef.current = false;
      ttsPrimeAtRef.current = Date.now();
      const next = ttsPrimeWaiterRef.current;
      ttsPrimeWaiterRef.current = null;
      next?.();
    };

    try {
      const u = new SpeechSynthesisUtterance("a");
      const v = getSpanishVoice(voices);
      if (v) u.voice = v;
      u.lang = (v?.lang || "es-ES") as string;
      u.volume = 0.02; // low but non-zero so the audio path engages
      u.rate = 4;
      u.pitch = 1;
      u.onend = finish;
      u.onerror = finish;
      // Cancel any pending speech before priming.
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(u);
      // Fallback in case onend doesn't fire (some mobile edge cases)
      window.setTimeout(finish, 250);
    } catch {
      finish();
    }
  }

  function shouldTriggerPasalacabra(text: string) {
    const normalizedWords = normalizeForCompare(text);
    const normalizedJoined = normalizedWords.replace(/\s+/g, "");
    if (!normalizedJoined) return { ok: false as const, normalizedJoined };
    const hasExact =
      normalizedJoined.includes("pasalacabra") || normalizedJoined.includes("pasapalabra");
    const tokens = normalizedWords.split(/\s+/g).filter(Boolean);
    // Match whole words to avoid false positives like "pasado" matching "pasa".
    const hasPasaWord = tokens.includes("pasa");
    const hasCabraWord = tokens.includes("cabra");
    // Treat "pasa" as a valid command by itself (user intent: "pasa la cabra").
    return { ok: hasExact || hasPasaWord || hasCabraWord, normalizedJoined };
  }

  // Initialize Pendo analytics
  useEffect(() => {
    // TODO: Replace with actual visitor and account IDs when user authentication is implemented
    // For now, Pendo will use anonymous IDs generated from localStorage
    
    // Determine environment (staging or production) from build-time variable
    const env = (import.meta.env.VITE_DEFAULT_ENV as string | undefined) || 'prod';
    const isStaging = env === 'staging';
    
    initializePendo(
      undefined, // visitorId - using anonymous
      isStaging ? 'Staging' : 'Production', // accountId - environment-based
      undefined, // visitorData
      {
        name: isStaging ? 'Staging' : 'Production',
        environment: env,
      }
    );
    // Set initial location
    setPendoLocation('/home');
  }, []);

  // Track Pendo location when screen, game state, or game mode changes
  useEffect(() => {
    // Set Pendo location when screen, game state, or game mode changes
    if (screen === "home") {
      setPendoLocation("/home");
    } else if (screen === "setup") {
      setPendoLocation("/setup");
    } else if (screen === "game") {
      if (!session) {
        // Session not yet initialized
        setPendoLocation("/game/single"); // Default fallback
        return;
      }
      
      const isSinglePlayer = session.players.length === 1;
      const gameMode = isSinglePlayer ? "single" : "multi";
      
      if (gameOver) {
        // Game ended - track end state
        setPendoLocation(`/game/${gameMode}/ended`);
      } else {
        // Active gameplay - single or multi-player
        setPendoLocation(`/game/${gameMode}`);
      }
    }
  }, [screen, gameOver, session]);

  // Track game ended event when gameOver becomes true
  useEffect(() => {
    // Track game ended event when gameOver becomes true
    if (gameOver && session) {
      const mode = session.players.length === 1 ? "single" : "multi";
      trackPendoEvent("Game Ended", {
        mode: mode,
        playerCount: session.players.length,
      });
    }
  }, [gameOver, session]);

  // Keep latest values for async STT callbacks (avoid stale closures).
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);
  const screenRef = useRef<Screen>(screen);
  useEffect(() => {
    screenRef.current = screen;
  }, [screen]);
  useEffect(() => {
    micPausedRef.current = micPaused;
  }, [micPaused]);

  // Sound effects (Web Audio, preloaded + pre-decoded for low latency)
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sfxBuffersRef = useRef<Partial<Record<"correct" | "wrong" | "pasalacabra", AudioBuffer>>>({});
  const sfxRawRef = useRef<Partial<Record<"correct" | "wrong" | "pasalacabra", ArrayBuffer>>>({});
  const sfxLoadPromiseRef = useRef<Promise<void> | null>(null);
  // Set by a pass: the next question waits for the pasalacabra sound to end, so
  // the two don't overlap (playing over the voice made it sound much quieter).
  const afterPasalacabraRef = useRef<Promise<void> | null>(null);
  /** Goes up to read the same question again: Pasalacabra with only one letter left. */
  const [rereads, setRereads] = useState(0);
  const audioUnlockedRef = useRef<boolean>(false);

  function getAudioCtx() {
    // ?audio=single: no second context, everything plays where the mic captures.
    // The mic creates it (after the permission prompt, the order tested on
    // iOS 27) and it lives for the whole page. Without a mic there's no capture
    // to disturb, so the game gets one of its own.
    if (SINGLE_AUDIO) {
      const mic = micCtxRef.current;
      if (mic && mic.state !== "closed") return mic;
      if (sttSupportedRef.current) return null;
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      micCtxRef.current = Ctx ? new Ctx({ latencyHint: "interactive" }) : null;
      return micCtxRef.current;
    }
    if (audioCtxRef.current) return audioCtxRef.current;
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    // "interactive" prioritizes low latency (best for game-show SFX).
    audioCtxRef.current = new Ctx({ latencyHint: "interactive" });
    return audioCtxRef.current;
  }

  // For the goat: its sounds only play once Empezar has unlocked audio, so it
  // must never be the one to create the context. Creating it on the game
  // screen's first frame (outside a tap, while the mic is starting) changed
  // the order iOS sets up its audio session in.
  function peekAudioCtx() {
    if (SINGLE_AUDIO) return getAudioCtx();
    return audioCtxRef.current;
  }

  function unlockAudioOnce() {
    const ctx = getAudioCtx();
    if (!ctx) return;

    // IMPORTANT: do not await here; we want this to run in the same user-gesture call stack.
    try {
      void ctx.resume();
    } catch {
      // ignore
    }

    // iOS Safari sometimes needs an actual (silent) start() call to fully unlock audio output.
    // We do this every time on mobile to ensure audio stays unlocked.
    try {
      const b = ctx.createBuffer(1, 1, ctx.sampleRate);
      const s = ctx.createBufferSource();
      const g = ctx.createGain();
      g.gain.value = 0;
      s.buffer = b;
      s.connect(g);
      g.connect(ctx.destination);
      s.start();
    } catch {
      // ignore
    }

    // Kick off decoding in the background (may complete before first SFX is needed).
    if (!audioUnlockedRef.current) {
      audioUnlockedRef.current = true;
      void ensureSfxReady();
    }
  }

  // Prefetch audio bytes early (doesn't require user gesture).
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    async function prefetch() {
      const entries: Array<["correct" | "wrong" | "pasalacabra", string]> = [
        ["correct", sfxCorrectUrl],
        ["wrong", sfxWrongUrl],
        ["pasalacabra", sfxPasalacabraUrl],
      ];

      await Promise.all(
        entries.map(async ([key, url]) => {
          try {
            const res = await fetch(url, { signal });
            if (!res.ok) return;
            const buf = await res.arrayBuffer();
            sfxRawRef.current[key] = buf;
          } catch {
            // Ignore; we'll retry on-demand.
          }
        })
      );
    }

    void prefetch();
    return () => controller.abort();
  }, []);

  // Mobile browsers often require a user gesture to enable audio output.
  // On mobile, the AudioContext can get suspended again (e.g., after backgrounding),
  // so we re-unlock on every tap to ensure audio keeps working.
  useEffect(() => {
    const handler = () => unlockAudioOnce();
    // Use capture phase to ensure we run before any other handlers
    window.addEventListener("pointerdown", handler, { capture: true });
    window.addEventListener("touchstart", handler, { capture: true, passive: true });
    return () => {
      window.removeEventListener("pointerdown", handler, { capture: true });
      window.removeEventListener("touchstart", handler, { capture: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function ensureSfxReady() {
    const ctx = getAudioCtx();
    if (!ctx) return;

    // On mobile, ALWAYS try to resume the audio context before playing,
    // even if buffers are already loaded. Context can get suspended unexpectedly.
    try {
      if (ctx.state !== "running") {
        await ctx.resume();
      }
    } catch {
      // If resume fails, we keep going; playback may no-op until a later gesture.
    }

    if (sfxLoadPromiseRef.current) return sfxLoadPromiseRef.current;

    sfxLoadPromiseRef.current = (async () => {
      // "Unlock" audio output path (helps on some mobile Safari versions).
      try {
        const b = ctx.createBuffer(1, 1, ctx.sampleRate);
        const s = ctx.createBufferSource();
        const g = ctx.createGain();
        g.gain.value = 0;
        s.buffer = b;
        s.connect(g);
        g.connect(ctx.destination);
        s.start();
      } catch {
        // ignore
      }

      const entries: Array<["correct" | "wrong" | "pasalacabra", string]> = [
        ["correct", sfxCorrectUrl],
        ["wrong", sfxWrongUrl],
        ["pasalacabra", sfxPasalacabraUrl],
      ];

      await Promise.all(
        entries.map(async ([key, url]) => {
          if (sfxBuffersRef.current[key]) return;
          try {
            const raw =
              sfxRawRef.current[key] ??
              (await (await fetch(url)).arrayBuffer());
            sfxRawRef.current[key] = raw;
            const decoded = await ctx.decodeAudioData(raw.slice(0));
            sfxBuffersRef.current[key] = decoded;
          } catch {
            // Ignore; missing buffer means no sound for that key.
          }
        })
      );
    })();

    return sfxLoadPromiseRef.current;
  }

  /** Plays an SFX; resolves when it has finished (or right away if it can't play). */
  function playSfx(key: "correct" | "wrong" | "pasalacabra"): Promise<void> {
    const ctx = getAudioCtx();
    const buf = sfxBuffersRef.current[key];
    console.log("[sfx]", key, { context: ctx?.state, ready: Boolean(buf) });
    if (!ctx || !buf) return Promise.resolve();

    return new Promise<void>((resolve) => {
      const start = () => {
        try {
          const src = ctx.createBufferSource();
          src.buffer = buf;

          const gain = ctx.createGain();
          // Per-SFX tuning. The pasalacabra file is mastered hot (~-7 LUFS);
          // 0.27 put it at the read-aloud's level (~-18 LUFS, after its 1.5x
          // VOICE_GAIN in speech/azureTts.ts), and playtesters wanted it 30%
          // louder than that: 0.35 (~-16 LUFS).
          const volume = key === "pasalacabra" ? 0.35 : 0.95;
          gain.gain.value = volume;

          src.connect(gain);
          gain.connect(gameOutput(ctx));
          src.onended = () => resolve();
          src.start();
        } catch (err) {
          console.warn("Failed to play SFX:", key, err);
          resolve();
        }
      };

      // Always try to resume first on mobile (context can get suspended unexpectedly).
      // Then play the sound.
      if (ctx.state !== "running") {
        void ctx
          .resume()
          .then(() => start())
          .catch(() => {
            // Try to play anyway - some browsers report wrong state
            start();
          });
        return;
      }

      start();
    });
  }

  function playMicReadyChime() {
    // It sounds while the player is talking, and a raw mic would hear both.
    if (RAW_MIC) return;
    const ctx = getAudioCtx();
    if (!ctx) return;

    const t0 = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";

    // Short upward chirp.
    osc.frequency.setValueAtTime(660, t0);
    osc.frequency.exponentialRampToValueAtTime(990, t0 + 0.08);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.28, t0 + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.12);

    osc.connect(gain);
    gain.connect(gameOutput(ctx));
    osc.start(t0);
    osc.stop(t0 + 0.13);
  }

  // Let the player hear the level they just picked. Not mid-turn: it would talk
  // over the question (or into the mic), and the next sound shows it anyway.
  function previewVolume() {
    if (phaseRef.current === "playing") return;
    const ctx = getAudioCtx();
    if (SINGLE_AUDIO && ctx && hasPregenerated("Sí")) {
      ttsStopRef.current?.();
      ttsStopRef.current = playTts(ctx, "Sí", getSpeechRate(), () => {});
    } else {
      void playSfx("correct");
    }
  }

  const activePlayer = session?.players[session.currentPlayerIndex];
  const activePlayerId = activePlayer?.id ?? null;
  const activeSetId = activePlayer?.setId ?? (availableSets[0]?.id ?? "set_01");
  const activeSet = getSet(activeSetId) ?? (availableSets[0]?.id ? getSet(availableSets[0].id) : undefined);
  
  // Use generated bank if available (dynamic mode), otherwise use set-based questions (test mode)
  const qaMap = useMemo(() => {
    // Check if we have a generated bank for this player
    if (activePlayerId && generatedBanks[activePlayerId]) {
      // Convert TopicQA to QA format
      const bank = generatedBanks[activePlayerId];
      const converted = new Map<Letter, QA>();
      for (const [letter, q] of bank.entries()) {
        converted.set(letter, {
          letter: q.letter,
          question: q.question,
          answer: q.answer,
        });
      }
      return converted;
    }
    // Fallback to set-based questions (test mode)
    return activeSet ? buildSetQuestionMap(activeSet) : new Map<Letter, QA>();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSetId, activePlayerId, generatedBanks]);

  const currentLetter: Letter = letters[currentIndex];
  const currentQA = qaMap.get(currentLetter) ?? {
    letter: currentLetter,
    question: `Con la ${currentLetter}: (añade tu pregunta en src/data/sets/*.json)`,
    answer: "(sin respuesta)",
  };

  // Keep latest values for async STT callbacks (avoid stale closures).
  useEffect(() => {
    activePlayerIdRef.current = activePlayerId;
    roomGate?.setPlayer(activePlayerId ?? "");
    activeSetIdRef.current = activeSetId;
    currentLetterRef.current = currentLetter;
    currentIndexRef.current = currentIndex;
    currentQARef.current = currentQA;
    statusByLetterRef.current = statusByLetter;
    sessionRef.current = session;
    playerStatesRef.current = playerStates;
  }, [activePlayerId, activeSetId, currentLetter, currentIndex, currentQA, statusByLetter, session, playerStates, roomGate]);

  // The set's pre-generated audio (scripts/generate_audio.mjs), when there is some.
  // All of it downloads before Empezar (see audioGate below).
  useEffect(() => {
    if (!SINGLE_AUDIO || !activeSetId) return;
    setAudioPreload(getPregenProgress(activeSetId));
    const off = onPregenProgress((p) => {
      if (p.setId === activeSetIdRef.current) setAudioPreload(p);
    });
    void loadPregeneratedAudio(activeSetId);
    return off;
  }, [activeSetId]);

  // A download that hangs sends no progress at all: flag it as slow on a timer.
  const audioLoading =
    SINGLE_AUDIO && !!activeSetId && (audioPreload?.setId !== activeSetId || audioPreload.status === "loading");
  useEffect(() => {
    if (!audioLoading || !activeSetId) return;
    const t = window.setTimeout(() => setAudioSlowFor(activeSetId), AUDIO_SLOW_MS);
    return () => window.clearTimeout(t);
  }, [audioLoading, activeSetId]);

  // One Pendo event per set: how long the download took on this connection.
  useEffect(() => {
    const p = audioPreload;
    if (!p || p.status === "loading" || p.status === "none") return;
    reportAudioPreload(p, p.status);
  }, [audioPreload]);

  function reportAudioPreload(p: PregenProgress, outcome: string) {
    const key = `${p.setId}:${outcome}`;
    if (audioPreloadReportedRef.current.has(key)) return;
    audioPreloadReportedRef.current.add(key);
    trackPendoEvent("Audio Preload", {
      outcome,
      setId: p.setId,
      done: p.done,
      failed: p.failed,
      total: p.total,
      kb: Math.round(p.bytes / 1024),
      ms: p.ms,
      kbps: p.ms > 0 ? Math.round((p.bytes * 8) / p.ms) : -1,
      online: navigator.onLine,
      ...describeBrowser(),
      userAgent: navigator.userAgent.slice(0, 300),
    });
  }

  /**
   * Empezar waits for the day's audio. When a clue's clip arrived late the
   * player heard "Empieza por A." and then silence (the device-voice fallback
   * is muted on iOS while the mic is open), on slow connections and on LaLiga
   * days when Cloudflare is blocked. "Empezar igualmente" lets them go anyway.
   */
  const audioGate: "ok" | "loading" | "slow" | "failed" = (() => {
    if (!SINGLE_AUDIO || !activeSetId || audioBypassFor === activeSetId) return "ok";
    if (audioLoading) return audioSlowFor === activeSetId ? "slow" : "loading";
    const status = audioPreload?.status;
    return status === "partial" || status === "unreachable" ? "failed" : "ok";
  })();
  const audioPct =
    audioPreload && audioPreload.setId === activeSetId && audioPreload.total > 0
      ? Math.floor((audioPreload.done / audioPreload.total) * 100)
      : 0;

  function startWithoutAllAudio() {
    if (!activeSetId) return;
    const p = getPregenProgress(activeSetId);
    if (p) reportAudioPreload(p, "played-anyway");
    setAudioBypassFor(activeSetId);
  }

  function retryAudioPreload() {
    if (!activeSetId) return;
    setAudioSlowFor(null);
    void loadPregeneratedAudio(activeSetId);
  }

  const currentPlayerLabel = useMemo(() => {
    if (!session) return "";
    const idx = session.currentPlayerIndex;
    const p = session.players[idx];
    if (!p) return "";
    const n = idx + 1;
    const name = p.name?.trim();
    return name || `Jugador ${n}`;
  }, [session]);

  const nextPlayerButtonLabel = useMemo(() => {
    if (!session || session.players.length === 0) return "Siguiente";
    // Find the next player who still has time left
    const nextIdx = findNextPlayerIndexWithTimeLeft(session, playerStates);
    if (nextIdx === -1) return "Siguiente";
    const p = session.players[nextIdx];
    const n = nextIdx + 1;
    const name = p?.name?.trim();
    return `Siguiente: ${name || `Jugador ${n}`}`;
  }, [session, playerStates]);

  // Check if the current player has completed the first round (reached Z at least once)
  // The first round ends when the Z letter has been answered/passed
  // TODO: Remove `true ||` after testing - this enables early skip from the start for testing
  const hasCompletedFirstRound = useMemo(() => {
    const zStatus = statusByLetter["Z" as Letter];
    return false || zStatus === "correct" || zStatus === "wrong" || zStatus === "passed";
  }, [statusByLetter]);

  function findNextPlayerIndexWithTimeLeft(sess: GameSession, states: Record<string, PlayerState>) {
    const n = sess.players.length;
    if (n <= 1) return -1;
    const from = sess.currentPlayerIndex;
    const defaultTime = getTimeFromDifficulty(sess.difficulty);
    for (let offset = 1; offset < n; offset++) {
      const idx = (from + offset) % n;
      const p = sess.players[idx];
      const t = states[p.id]?.timeLeft ?? defaultTime;
      if (t > 0) return idx;
    }
    return -1;
  }

  function countPlayersWithTimeLeft(sess: GameSession, states: Record<string, PlayerState>) {
    let count = 0;
    const defaultTime = getTimeFromDifficulty(sess.difficulty);
    for (const p of sess.players) {
      const t = states[p.id]?.timeLeft ?? defaultTime;
      if (t > 0) count++;
    }
    return count;
  }

  function calculatePlayerScore(states: Record<string, PlayerState>, playerId: string) {
    const state = states[playerId];
    if (!state) return { correct: 0, wrong: 0 };
    let correct = 0;
    let wrong = 0;
    for (const status of Object.values(state.statusByLetter)) {
      if (status === "correct") correct++;
      else if (status === "wrong") wrong++;
    }
    return { correct, wrong };
  }

  // Convert game LetterStatus to snapshot LetterStatus
  function toSnapshotStatus(status: LetterStatus): SnapshotLetterStatus {
    switch (status) {
      case "correct": return "correct";
      case "wrong": return "wrong";
      case "passed": return "passed";
      case "current":
      case "pending":
      default: return "idle";
    }
  }

  // Capture a snapshot for a player when their timer runs out
  const capturePlayerSnapshot = useCallback(async (
    playerId: string,
    playerName: string,
    currentStatusByLetter: Record<Letter, LetterStatus>,
    playerCurrentIndex: number
  ) => {
    // Prefer a random face from one of the player's wrong answers; fall back
    // to the live camera when they never missed (or the camera was off).
    const faces = wrongFacesRef.current.get(playerId)?.frames ?? [];
    const wrongFace = faces.length ? faces[Math.floor(Math.random() * faces.length)].frame : null;
    const video = videoRef.current;
    const source = wrongFace ?? (video && video.videoWidth > 0 ? video : null);
    if (!source) {
      console.warn("Cannot capture snapshot: video not ready");
      return;
    }

    try {
      // Convert status map for snapshot composer
      const snapshotStatus: SnapshotStatusByLetter = {};
      for (const l of letters) {
        snapshotStatus[l] = toSnapshotStatus(currentStatusByLetter[l]);
      }

      // Calculate scores
      let correctCount = 0;
      let wrongCount = 0;
      for (const status of Object.values(currentStatusByLetter)) {
        if (status === "correct") correctCount++;
        else if (status === "wrong") wrongCount++;
      }

      // Capture the snapshot with full game UI
      // Uses same proportions as LetterRing.tsx (800px canvas = 2x the 400px SVG)
      const canvasSize = 800;
      const today = new Date();
      const blob = await captureSnapshotWithRing(source, {
        outWidth: canvasSize,
        outHeight: canvasSize,
        fit: "cover",
        mimeType: "image/webp",
        quality: 0.92,
        footer: {
          dateText: formatDateLongES(today),
          numberText: `No. ${getDailyGameNo(today)}`,
        },
        ring: {
          letters: [...letters],
          statusByLetter: snapshotStatus,
          currentIndex: playerCurrentIndex,
          // Let the composer calculate dimensions using the game's ratios
          style: {
            // Scale font to match: 16px in 400px SVG = 32px in 800px canvas
            letterFont: "800 32px system-ui, -apple-system, Segoe UI, Roboto",
            letterColor: "rgba(255,255,255,0.98)",
            dotStrokeWidth: 4, // Scale: 2px * 2
            dotStroke: "rgba(255,255,255,0.35)",
            backgroundColor: "#4f8dff", // --letter-default (blue background)
            // Use exact game colors from CSS variables
            statusFill: {
              correct: "#2bb673", // --letter-correct (green)
              wrong: "#ff4d4d",   // --letter-wrong (red)
              passed: "#4f8dff",  // --letter-passed (blue, same as default)
              idle: "#4f8dff",    // --letter-default (blue)
            },
            idleFill: "#4f8dff",
          },
        },
      });

      const blobUrl = URL.createObjectURL(blob);

      // The photo is baked; the player's other faces are no longer needed.
      const done = wrongFacesRef.current.get(playerId);
      if (done) {
        done.frames.forEach((f) => releaseFrame(f.frame));
        wrongFacesRef.current.delete(playerId);
      }

      const snapshot: PlayerSnapshot = {
        playerId,
        playerName,
        blob,
        blobUrl,
        statusByLetter: { ...currentStatusByLetter },
        correctCount,
        wrongCount,
      };

      setPlayerSnapshots((prev) => {
        // The celebration's photo got here first: keep that one.
        if (prev.some((s) => s.playerId === playerId)) return prev;
        console.log(`Adding snapshot for ${playerName}, total will be:`, prev.length + 1);
        return [...prev, snapshot];
      });
      console.log(`Snapshot captured for ${playerName}, blobUrl:`, blobUrl.substring(0, 50));
    } catch (err) {
      console.error("Failed to capture snapshot:", err);
    }
  }, [letters]);

  function determineWinners(sess: GameSession, states: Record<string, PlayerState>) {
    const scores = sess.players.map((p) => {
      const { correct, wrong } = calculatePlayerScore(states, p.id);
      return { player: p, correct, wrong };
    });

    // Sort by correct (desc), then by wrong (asc)
    scores.sort((a, b) => {
      if (b.correct !== a.correct) return b.correct - a.correct;
      return a.wrong - b.wrong;
    });

    // Find all players with the same best score
    const best = scores[0];
    const winners = scores.filter(
      (s) => s.correct === best.correct && s.wrong === best.wrong
    );

    return { winners, allScores: scores };
  }

  function getSpanishVoice(vs: SpeechSynthesisVoice[]) {
    if (vs.length === 0) return null;
    
    const userAgent = navigator.userAgent.toLowerCase();
    const defaultVoice = (() => {
      // Prefer Spanish voices; fall back gracefully.
      const es = vs.filter((v) => v.lang?.toLowerCase().startsWith("es"));
      const esES = es.find((v) => v.lang?.toLowerCase() === "es-es");
      return esES ?? es[0] ?? vs[0] ?? null;
    })();
    
    // Helper function to find Monica voice using multiple strategies
    const findMonicaVoice = () => {
      // Strategy 1: Exact voiceURI match for macOS Safari
      const macosVoice = vs.find(
        (v) => v.voiceURI === "com.apple.voice.super-compact.es-ES.Monica"
      );
      if (macosVoice) return macosVoice;
      
      // Strategy 2: Search for "monica" or "mónica" in voiceURI (case-insensitive)
      const uriMatch = vs.find((v) => 
        v.voiceURI.toLowerCase().includes("monica") || 
        v.voiceURI.toLowerCase().includes("mónica")
      );
      if (uriMatch) return uriMatch;
      
      // Strategy 3: Search for "monica" or "mónica" in name (case-insensitive)
      const nameMatch = vs.find((v) => 
        v.name.toLowerCase().includes("monica") || 
        v.name.toLowerCase().includes("mónica")
      );
      if (nameMatch) return nameMatch;
      
      return null;
    };
    
    // Firefox detection - use Monica voice
    if (userAgent.includes("firefox")) {
      const firefoxVoice = vs.find(
        (v) => v.voiceURI === "urn:moz-tts:osx:com.apple.voice.compact.es-ES.Monica"
      );
      if (firefoxVoice) return firefoxVoice;
      // Fallback to default if specific voice not found
      return defaultVoice;
    }
    
    // Chrome detection - use Mónica voice
    if (userAgent.includes("chrome") && !userAgent.includes("edg")) {
      const chromeVoice = vs.find((v) => v.voiceURI === "Mónica");
      if (chromeVoice) return chromeVoice;
      // Fallback to default if specific voice not found
      return defaultVoice;
    }
    
    // Safari detection (macOS and iOS) - use Monica voice
    if (userAgent.includes("safari") && !userAgent.includes("chrome")) {
      const monicaVoice = findMonicaVoice();
      if (monicaVoice) return monicaVoice;
      // Fallback to default if Monica not found
      return defaultVoice;
    }
    
    // Other browsers - use default Spanish voice
    return defaultVoice;
  }


  function stopSpeaking() {
    ttsStopRef.current?.();
    ttsStopRef.current = null;
    if (!("speechSynthesis" in window)) return;
    // Only touch speechSynthesis when it's in use: on iOS even a cancel can
    // wake the audio session (?audio=single never uses it).
    if (window.speechSynthesis.speaking || window.speechSynthesis.pending) window.speechSynthesis.cancel();
  }

  function stopListening(reason: "replace" | "user" = "user") {
    sttGenRef.current += 1; // invalidate any in-flight recognizer/events
    // Allow re-starting immediately even if a prior start promise is still pending.
    sttStartPromiseRef.current = null;
    azureMicCloseRef.current?.();
    azureMicCloseRef.current = null;
    micDbRef.current = null;
    micHealthRef.current = null;
    // Single-audio mode keeps the context (and whatever it's playing) for the
    // next recognizer; otherwise the recognizer closed its own.
    if (!SINGLE_AUDIO) micCtxRef.current = null;
    // Clear gate refs when stopping
    openGateRef.current = null;
    closeGateRef.current = null;
    resumeAudioContextRef.current = null;
    
    // Only clear the stream ref if we're fully stopping (not just replacing)
    // When replacing, we want to keep the stream alive for reuse
    if (reason === "user") {
      if (azureMicStreamRef.current) {
        for (const track of azureMicStreamRef.current.getTracks()) {
          try {
            track.stop();
          } catch { /* ignore */ }
        }
        azureMicStreamRef.current = null;
      }
    }
    
    if (sttAutoSubmitTimerRef.current) window.clearTimeout(sttAutoSubmitTimerRef.current);
    sttAutoSubmitTimerRef.current = null;
    if (sttInterimAutoSubmitTimerRef.current) window.clearTimeout(sttInterimAutoSubmitTimerRef.current);
    sttInterimAutoSubmitTimerRef.current = null;
    const r = recognitionRef.current;
    recognitionRef.current = null;
    phraseListRef.current = null;
    setIsListening(false);
    if (reason === "user") sttDesiredRef.current = false;
    sttLog("stopListening", { reason, hadRecognizer: Boolean(r), desired: sttDesiredRef.current });
    if (!r) return;
    try {
      // Detach callbacks first (avoid state updates after stop).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (r as any).recognizing = undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (r as any).recognized = undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (r as any).canceled = undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (r as any).sessionStopped = undefined;

      r.stopContinuousRecognitionAsync(
        () => {
          try {
            r.close();
          } catch {
            // ignore
          }
        },
        () => {
          try {
            r.close();
          } catch {
            // ignore
          }
        }
      );
    } catch {
      try {
        r.close();
      } catch {
        // ignore
      }
    }
  }

  /** Forget the mic stream so the next start asks for a fresh one (a dead track would come back otherwise). */
  function dropMicStream() {
    for (const track of azureMicStreamRef.current?.getTracks() ?? []) {
      try {
        track.stop();
      } catch { /* ignore */ }
    }
    azureMicStreamRef.current = null;
  }

  /**
   * Bring speech back after the session dropped or failed to connect. Quick at
   * first, then backing off (250 ms … 8 s) so a flaky connection isn't hammered.
   * Keeps trying for as long as we're on the game screen and still want STT.
   */
  function scheduleSttRetry(why: string) {
    // The screen is checked when the retry fires: a fast failure can land
    // before React has committed the switch to the game screen.
    if (!sttDesiredRef.current || phaseRef.current === "ended") return;
    if (sttRestartTimerRef.current) window.clearTimeout(sttRestartTimerRef.current);
    const delay = Math.min(8000, 250 * 2 ** sttRestartCountRef.current);
    sttRestartCountRef.current += 1;
    sttLog("retry-scheduled", { why, delay, count: sttRestartCountRef.current });
    sttRestartTimerRef.current = window.setTimeout(() => {
      sttRestartTimerRef.current = null;
      if (!sttDesiredRef.current || screenRef.current !== "game" || phaseRef.current === "ended") return;
      if (sttStartPromiseRef.current) return; // a start is already underway; it retries on failure
      sttStartPromiseRef.current = startListeningWithHints(sttLastHintsRef.current).finally(() => {
        sttStartPromiseRef.current = null;
      });
    }, delay);
  }

  async function startListeningWithHints(hints: string[]): Promise<void> {
    setSttError("");

    // Replace any existing recognizer without disabling STT desire.
    stopListening("replace");
    sttDesiredRef.current = true;
    sttLastHintsRef.current = hints;
    sttLog("startListeningWithHints", { hintsCount: hints.length, desired: sttDesiredRef.current });

    const gen = sttGenRef.current;

    let r: sdk.SpeechRecognizer | null = null;
    let tokenMs = 0;
    try {
      // Reuse existing stream if available (prevents repeated getUserMedia calls)
      const bundle = await createAzureRecognizer({
        existingStream: azureMicStreamRef.current ?? undefined,
        audioContext: SINGLE_AUDIO ? micCtxRef.current ?? undefined : undefined,
        roomGate: roomGate ?? undefined,
      });
      r = bundle.recognizer;

      // Store the stream for future reuse
      azureMicStreamRef.current = bundle.stream;

      // store these so your recognizing/recognized handlers can gate
      azureMicCloseRef.current?.();      // close any previous stream if it exists  
      azureMicCloseRef.current = bundle.close;   // so you can cleanup on replace/stop
      micDbRef.current = bundle.getDb;           // store function
      micHealthRef.current = bundle.health;
      micCtxRef.current = bundle.audioContext;
      // Store gate control functions for TTS integration
      openGateRef.current = bundle.openGate;
      closeGateRef.current = bundle.closeGate;
      resumeAudioContextRef.current = bundle.resume;
      tokenMs = bundle.tokenMs;
      lastRecogEventAtRef.current = 0;
    } catch (err) {
      setIsListening(false);
      setSttError(String(err));
      // Check if it's a permission denied error
      const error = err as DOMException;
      // Keep the raw name around: on Android it distinguishes a permanent block
      // (NotAllowedError) from device contention (NotReadableError/AbortError).
      setMicErrorName(error?.name ?? "");
      const failure = classifyMicError(err, "mic");
      failMic(failure);
      sttLog("createAzureRecognizer failed", String(err));
      if (failure.reason === "network") {
        // No connection right now; the mic itself is fine, so keep trying.
        scheduleSttRetry("token");
      } else {
        setSttSupported(false);
        sttDesiredRef.current = false;
      }
      return;
    }

    // If something changed while we were awaiting token/mic, discard this recognizer.
    if (gen !== sttGenRef.current || !sttDesiredRef.current) {
      try {
        r.close();
      } catch {
        // ignore
      }
      // Nobody wants to listen any more: let go of the mic we just opened too.
      if (!sttDesiredRef.current) stopListening("user");
      return;
    }

    setSttSupported(true);
    recognitionRef.current = r;
    // A new recognizer starts with its gate closed, and only the end of a question
    // opens it. Reconnected while already waiting for the answer: open it now, or
    // the game stays deaf until the next question.
    if (sttArmedRef.current && phaseRef.current === "playing") {
      openGateRef.current?.();
      sttLog("reconnected while listening: gate open");
    }

    // Phrase hints: take effect at the start of the NEXT recognition, so set them before start.
    try {
      const pl = sdk.PhraseListGrammar.fromRecognizer(r);
      phraseListRef.current = pl;
      if (Array.isArray(hints) && hints.length > 0) setPhraseHints(pl, hints);
    } catch {
      // ignore; hints are best-effort
    }

    r.recognizing = (_s, e) => {
      if (gen !== sttGenRef.current) return;
      noteRecognizerHeard(e.result);
      const t = (e.result.text ?? "").trim();
      if (DEBUG_STT && t) sttLog("interim", t);
      // NOTE: don't cancel a pending auto-submit on empty/no-op partial events.
      // Azure can emit a trailing recognizing event with empty text right after a final,
      // which would otherwise cancel the first auto-submit.
      if (t) {
        // Also: after a final, Azure may emit additional partials that repeat the final text.
        // Don't cancel the pending submit unless the user is clearly still speaking (text changed).
        if (sttAutoSubmitTimerRef.current) {
          const lastFinal = sttLastFinalTextRef.current.trim();
          const lastFinalComparable = lastFinal.replace(/[.?!]+$/g, "").trim().toLowerCase();
          const tComparable = t.replace(/[.?!]+$/g, "").trim().toLowerCase();
          const repeatsFinal =
            Boolean(lastFinalComparable) &&
            (tComparable === lastFinalComparable || tComparable.startsWith(lastFinalComparable));
          if (!repeatsFinal) {
            window.clearTimeout(sttAutoSubmitTimerRef.current);
            sttAutoSubmitTimerRef.current = null;
          }
        }
      }
      if (!sttArmedRef.current) return;

      // Ignore stale partials that were captured during TTS but arrive right after arming.
      // After a barrier restart/flush, use a shorter guard (20ms) since there shouldn't be stale audio.
      const msSinceArmed = Date.now() - sttArmedAtRef.current;
      const guardMs = sttPostFlushRef.current ? 20 : 150;
      if (msSinceArmed < guardMs) return;

      // Once we accept any event post-flush, clear the flag
      if (sttPostFlushRef.current) sttPostFlushRef.current = false;

      // Play the mic ready chime on the first non-empty partial after arming
      if (sttArmedRef.current && sttBellPendingRef.current && t) {
        sttBellPendingRef.current = false;
        if (phaseRef.current === "playing") {
          const key = `${activePlayerIdRef.current ?? "noplayer"}:${activeSetIdRef.current}:${currentLetterRef.current}:${currentIndexRef.current}`;
          if (sttMicReadyChimeKeyRef.current !== key) {
            sttMicReadyChimeKeyRef.current = key;
            playMicReadyChime();
          }
        }
      }

      if (!userEditedAnswerRef.current) setAnswerText(t);

      // Voice command should be responsive; Azure sometimes never emits a final RecognizedSpeech.
      if (!t) return;
      if (phaseRef.current !== "playing") return;
      const key = `${activePlayerIdRef.current ?? "noplayer"}:${activeSetIdRef.current}:${currentLetterRef.current}:${currentIndexRef.current}`;
      if (sttCommandKeyRef.current === key) return;
      const { ok, normalizedJoined } = shouldTriggerPasalacabra(t);
      if (ok) {
        sttLog("command-check(interim)", { normalizedJoined });
        sttCommandKeyRef.current = key;
        // Don't stop listening yet - let handlePasalacabra decide based on single/multiplayer
        // This preserves the stream in single-player mode (handlePasalacabra will just disarm)
        userEditedAnswerRef.current = false;
        setAnswerText("");
        sttLog("-> triggering PASALACABRA (interim)");
        roomGate?.confirmVoice();
        handlePasalacabra();
        return;
      }

      // Interim-based auto-submit: if no new speech arrives within 500ms, submit the interim text.
      // This is faster than waiting for Azure's final (which waits for silence + post-processing).
      // Only for regular answers (not commands like pasalacabra which are handled above).
      if (userEditedAnswerRef.current) return;
      sttLastInterimTextRef.current = t;
      sttLastInterimAtRef.current = Date.now();
      if (sttInterimAutoSubmitTimerRef.current) window.clearTimeout(sttInterimAutoSubmitTimerRef.current);
      const interimSeq = (sttAutoSubmitSeqRef.current += 1);
      sttInterimAutoSubmitTimerRef.current = window.setTimeout(() => {
        // Don't submit if a final already handled it or if state changed
        if (interimSeq !== sttAutoSubmitSeqRef.current) return;
        if (phaseRef.current !== "playing") return;
        if (!sttArmedRef.current) return;
        // Don't submit if user edited the answer manually
        if (userEditedAnswerRef.current) return;
        // Submit using the last interim text
        const textToSubmit = sttLastInterimTextRef.current.trim();
        if (!textToSubmit) return;
        sttLog("interim-auto-submit", { textToSubmit });
        submitAnswerRef.current(textToSubmit);
      }, 500);
    };

    r.recognized = (_s, e) => {
      if (gen !== sttGenRef.current) return;
      noteRecognizerHeard(e.result);
      if (e.result.reason !== sdk.ResultReason.RecognizedSpeech) return;
      const finalText = (e.result.text ?? "").trim();
      if (DEBUG_STT && finalText) sttLog("final", finalText);

      // Clear any pending interim auto-submit since final is more authoritative
      if (sttInterimAutoSubmitTimerRef.current) {
        window.clearTimeout(sttInterimAutoSubmitTimerRef.current);
        sttInterimAutoSubmitTimerRef.current = null;
      }

      // Only accept transcriptions after the question has finished reading.
      if (!sttArmedRef.current) return;

      // Ignore stale results that were captured during TTS but arrive right after arming.
      // After a barrier restart/flush, use a shorter guard (20ms) since there shouldn't be stale audio.
      const msSinceArmed = Date.now() - sttArmedAtRef.current;
      const guardMs = sttPostFlushRef.current ? 20 : 150;
      if (msSinceArmed < guardMs) {
        if (DEBUG_STT) sttLog("ignoring-stale-result", { finalText, msSinceArmed, guardMs });
        return;
      }

      // Once we accept any event post-flush, clear the flag
      if (sttPostFlushRef.current) sttPostFlushRef.current = false;

      sttLastFinalTextRef.current = finalText;
      sttLastFinalAtRef.current = Date.now();
      if (finalText && !userEditedAnswerRef.current) setAnswerText(finalText);

      // Voice command: "pasalacabra" / "pasapalabra" triggers the button action.
      // Trigger only on *final* results.
      if (!finalText) return;
      if (phaseRef.current !== "playing") return;
      const key = `${activePlayerIdRef.current ?? "noplayer"}:${activeSetIdRef.current}:${currentLetterRef.current}:${currentIndexRef.current}`;
      if (sttCommandKeyRef.current === key) return;
      const normalizedWords = normalizeForCompare(finalText);
      const normalizedJoined = normalizedWords.replace(/\s+/g, "");
      const { ok } = shouldTriggerPasalacabra(finalText);
      sttLog("command-check(final)", { normalizedJoined, ok });
      if (ok) {
        sttCommandKeyRef.current = key;
        // Don't stop listening yet - let handlePasalacabra decide based on single/multiplayer
        // This preserves the stream in single-player mode (handlePasalacabra will just disarm)
        // Don't keep the command text in the input.
        userEditedAnswerRef.current = false;
        setAnswerText("");
        sttLog("-> triggering PASALACABRA");
        roomGate?.confirmVoice();
        handlePasalacabra();
        return;
      }

      // Auto-submit shortly after the user finishes an utterance.
      // Debounced: any new partial/final cancels the pending submit.
      if (userEditedAnswerRef.current) return;
      if (!finalText) return;
      if (sttAutoSubmitTimerRef.current) window.clearTimeout(sttAutoSubmitTimerRef.current);
      const seq = (sttAutoSubmitSeqRef.current += 1);
      sttAutoSubmitTimerRef.current = window.setTimeout(() => {
        if (seq !== sttAutoSubmitSeqRef.current) return;
        if (phaseRef.current !== "playing") return;
        if (!sttArmedRef.current) return;
        // Use ref to call the LATEST submitAnswer (avoids stale closure)
        submitAnswerRef.current(finalText);
      }, 300);
    };

    // Also while waiting on "Empezar": a session that drops there (screen lock,
    // app switch, network blip) used to stay dead and leave the button disabled.
    const scheduleRestart = (why: string) => {
      setIsListening(false);
      sttLog("restart-check", { why, desired: sttDesiredRef.current, phase: phaseRef.current });
      scheduleSttRetry(why);
    };

    r.canceled = (_s, e) => {
      if (gen !== sttGenRef.current) return;
      sttLog("canceled", {
        reason: e.reason,
        errorCode: e.errorCode,
        errorDetails: e.errorDetails,
      });
      sttLastErrorRef.current = String(e.reason ?? "canceled");
      if (e.reason === sdk.CancellationReason.Error) {
        setSttError(e.errorDetails || "Speech recognition canceled");
      }
      scheduleRestart("canceled");
    };

    r.sessionStopped = () => {
      if (gen !== sttGenRef.current) return;
      scheduleRestart("sessionStopped");
    };

    const connectStartedAt = performance.now();
    try {
      await new Promise<void>((resolve, reject) => {
        r!.startContinuousRecognitionAsync(
          () => resolve(),
          (err) => reject(err)
        );
      });
      if (gen !== sttGenRef.current) return;
      // A capture can fail right after getUserMedia resolves: the track just
      // ends and Azure happily listens to nothing (reproduced in the iOS
      // simulator). Never light up "Empezar" on a dead mic.
      const health = micHealthRef.current?.();
      if (health && health.trackState !== "live") {
        sttLog("mic track not live after start", health);
        failMic({ reason: "unknown", stage: "mic", errorName: "TrackEnded", errorMessage: `mic track ${health.trackState} right after start` });
        dropMicStream();
        stopListening("replace");
        scheduleSttRetry("track-ended");
        return;
      }
      setIsListening(true);
      setMicFailure(null);
      // A retry scheduled by an earlier failure would tear this one down.
      if (sttRestartTimerRef.current) window.clearTimeout(sttRestartTimerRef.current);
      sttRestartTimerRef.current = null;
      sttRestartCountRef.current = 0;
      sttLog("started");
      const connectMs = Math.round(performance.now() - connectStartedAt);
      sttLog("speech connect", { tokenMs, connectMs });
      if (tokenMs + connectMs > SPEECH_CONNECT_SLOW_MS) {
        flagSpeechSlow("connect", { tokenMs, connectMs });
      } else {
        setSpeechSlow((s) => (s === "connect" ? null : s));
      }

      // Signal to the user that they can respond (once per question).
      if (sttArmedRef.current && phaseRef.current === "playing") {
        const key = `${activePlayerIdRef.current ?? "noplayer"}:${activeSetIdRef.current}:${currentLetterRef.current}:${currentIndexRef.current}`;
        if (sttMicReadyChimeKeyRef.current !== key) {
          sttMicReadyChimeKeyRef.current = key;
          playMicReadyChime();
        }
      }
    } catch (err) {
      if (gen !== sttGenRef.current) return;
      setIsListening(false);
      setSttError(String(err));
      recognitionRef.current = null;
      failMic(classifyMicError(err, "azure"));
      sttLog("startContinuousRecognitionAsync failed", String(err));
      try {
        r.close();
      } catch {
        // ignore
      }
      // Couldn't reach Azure: try again with backoff rather than giving up.
      scheduleSttRetry("azure-start");
    }
  }

  function disarmListening() {
    // Just disarm the mic (ignore results) without stopping it.
    // This avoids audio ducking from re-initializing the mic.
    sttArmedRef.current = false;
    // A raw mic hears the feedback the game is about to play. Listening again
    // always goes through openGate.
    if (RAW_MIC || ROOM_GATE) closeGateRef.current?.();
    // On the first "Empezar" screen there's only the room to hear: keep measuring it.
    if (phaseRef.current === "playing") restRoomGate();
    sttPostFlushRef.current = false;
    sttBellPendingRef.current = false;
    if (sttAutoSubmitTimerRef.current) window.clearTimeout(sttAutoSubmitTimerRef.current);
    sttAutoSubmitTimerRef.current = null;
    if (sttInterimAutoSubmitTimerRef.current) window.clearTimeout(sttInterimAutoSubmitTimerRef.current);
    sttInterimAutoSubmitTimerRef.current = null;
  }

  /** The game is about to make sound, which the room gate mustn't take for the room. */
  function restRoomGate() {
    if (!roomGate) return;
    sttLog("room gate", roomGate.describe());
    roomGate.rest();
  }

  // "Reintentar" next to Empezar: start the mic again without reloading.
  function retryMic() {
    setMicFailure(null);
    setSttError("");
    // Skip whatever backoff is pending: the player is asking for it now.
    if (sttRestartTimerRef.current) window.clearTimeout(sttRestartTimerRef.current);
    sttRestartTimerRef.current = null;
    sttRestartCountRef.current = 0;
    sttDesiredRef.current = true;
    if (sttStartPromiseRef.current) return;
    sttStartPromiseRef.current = startListeningWithHints(sttLastHintsRef.current).finally(() => {
      sttStartPromiseRef.current = null;
    });
  }

  // If the mic still isn't ready after a while, either the permission prompt
  // was ignored/hidden (getUserMedia never settles) or, with permission already
  // granted, the speech service is unreachable.
  useEffect(() => {
    if (screen !== "game" || phase !== "idle" || gameOver) return;
    if (isListening || micFailure || permissionNotice || micAsleep) return;
    const t = window.setTimeout(() => {
      void getMediaPermissionState("microphone").then((permission) => {
        failMic(
          permission === "granted"
            ? { reason: "network", stage: "timeout", errorName: "Timeout", errorMessage: "speech not ready after 10s (mic granted)" }
            : { reason: "waiting", stage: "timeout", errorName: "Timeout", errorMessage: "mic not ready after 10s" }
        );
      });
    }, 10_000);
    return () => window.clearTimeout(t);
  }, [screen, phase, gameOver, isListening, micFailure, permissionNotice, micAsleep, failMic]);

  // Left waiting: let go of the mic and Azure (see IDLE_STOP_MS). While a turn is
  // being played the clock ends it, so only the waiting states need this.
  const gameWaiting = screen === "game" && !gameOver && sttSupported && (phase === "idle" || micPaused);
  useEffect(() => {
    if (!gameWaiting) {
      setMicAsleep(false);
      return;
    }
    if (micAsleep) return;
    let t = 0;
    const sleep = () => {
      sttLog("left waiting: mic off", { afterMs: IDLE_STOP_MS });
      // A pending retry would turn it back on.
      if (sttRestartTimerRef.current) window.clearTimeout(sttRestartTimerRef.current);
      sttRestartTimerRef.current = null;
      stopListening("user");
      setMicAsleep(true);
    };
    const restart = () => {
      window.clearTimeout(t);
      t = window.setTimeout(sleep, IDLE_STOP_MS);
    };
    restart();
    window.addEventListener("pointerdown", restart);
    window.addEventListener("keydown", restart);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("pointerdown", restart);
      window.removeEventListener("keydown", restart);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameWaiting, micAsleep]);

  // From a tap, so iOS lets the mic and its audio context start again.
  function wakeMic() {
    unlockAudioOnce();
    setMicAsleep(false);
    retryMic();
  }

  // Speech dropped mid-turn (network, phone call, screen lock): stop the clock
  // and the questions instead of letting the player's time run out while
  // nothing can hear them. A short grace covers the normal quick restarts.
  useEffect(() => {
    if (phase !== "playing" || !sttSupported || isListening || micPaused) return;
    const t = window.setTimeout(() => {
      setMicPaused(true);
      micPausedRef.current = true;
      ttsSeqRef.current += 1; // drop the rest of the question being read
      stopSpeaking();
      disarmListening();
      sttLog("turn paused: speech dropped");
      trackPendoEvent("Turn Paused", {
        cause: sttLastErrorRef.current ?? "unknown",
        online: navigator.onLine,
        retries: sttRestartCountRef.current,
        ...describeBrowser(),
        userAgent: navigator.userAgent.slice(0, 300),
      });
    }, 2000);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, sttSupported, isListening, micPaused]);

  // Mic watchdog. iOS 27 mutes the mic (and the camera) for ~1.5 s every time
  // the page plays a sound or reads a question aloud, and a fresh mic takes a
  // moment to deliver audio: both are normal and recover on their own.
  // Treating them as a dead mic (stop it, ask for a new one) cancelled the
  // question mid-word, re-paused the game and looped. So only a track iOS has
  // actually *ended* gets a fresh mic; long mutes and gaps are just reported.
  useEffect(() => {
    if (screen !== "game" || (phase !== "playing" && phase !== "idle")) return;
    if (!isListening || micPaused) return;
    const reported = new Set<string>();
    const report = (kind: string, h: MicHealth) => {
      if (reported.has(kind)) return;
      reported.add(kind);
      sttLog("mic watchdog:", kind, h);
      if (micSilentReportsRef.current++ >= 5) return;
      trackPendoEvent("Mic Silent", {
        kind,
        contextState: h.contextState,
        sampleRate: h.sampleRate,
        msSinceFrame: Number.isFinite(h.msSinceFrame) ? h.msSinceFrame : -1,
        msSinceSound: Number.isFinite(h.msSinceSound) ? h.msSinceSound : -1,
        trackState: h.trackState,
        trackMuted: h.trackMuted,
        ...describeBrowser(),
        userAgent: navigator.userAgent.slice(0, 300),
      });
    };
    let mutedChecks = 0;
    const id = window.setInterval(() => {
      const h = micHealthRef.current?.();
      if (!h) return;
      mutedChecks = h.trackMuted ? mutedChecks + 1 : 0;
      // Report-only: these come and go with iOS's audio session.
      if (mutedChecks >= 10) report("track-muted-10s", h);
      if (h.msSinceStart > 10_000 && h.msSinceFrame > 10_000) report(`no-frames-10s:${h.contextState}`, h);
      if (h.msSinceSound > 10_000 && h.msSinceFrame < 1000) report("digital-silence", h);

      if (h.trackState !== "ended") return;
      window.clearInterval(id);
      report("track-ended", h);
      if (phaseRef.current === "idle") {
        failMic({ reason: "unknown", stage: "mic", errorName: "MicSilent", errorMessage: "track-ended" });
      }
      dropMicStream();
      sttLastErrorRef.current = "mic-silent:track-ended";
      stopListening("replace");
      scheduleSttRetry("mic-silent");
    }, 1000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, phase, isListening, micPaused]);

  // The player spoke and Azure said nothing back: their voice is stuck in the
  // upload (the questions still play: they come from the phone, not the network).
  useEffect(() => {
    if (phase !== "playing" || !isListening || micPaused) return;
    let flaggedVoice = 0;
    let loggedVoice = 0;
    const id = window.setInterval(() => {
      const h = micHealthRef.current?.();
      if (!h?.voiceSince || h.voiceSince === flaggedVoice) return;
      const spokeMs = h.lastVoiceAt - h.voiceSince;
      const heard = lastRecogEventAtRef.current >= h.voiceSince;
      if (h.voiceSince !== loggedVoice && Date.now() - h.lastVoiceAt > 400) {
        loggedVoice = h.voiceSince;
        sttLog("voice sent", { spokeMs, heard });
      }
      // A single word ("sí", "pasa") is a few hundred ms over the threshold.
      if (spokeMs < 250 || heard) return;
      const waitedMs = Date.now() - h.voiceSince;
      if (waitedMs < SPEECH_NO_RESPONSE_MS) return;
      flaggedVoice = h.voiceSince;
      flagSpeechSlow("no-response", { waitedMs, spokeMs });
    }, 500);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, isListening, micPaused]);

  // Leaving the turn any other way (time up, game exit) clears the pause.
  useEffect(() => {
    if (phase !== "playing" && micPaused) setMicPaused(false);
  }, [phase, micPaused]);

  // "Seguir": speech is back, re-read the question and restart the clock.
  function resumeAfterMicDrop() {
    unlockAudioOnce();
    void resumeAudioContextRef.current?.();
    micPausedRef.current = false;
    setMicPaused(false);
    speakCurrentQuestionThenListen();
  }

  // The browser knows before Azure does: drop the dead session as soon as we go
  // offline, and reconnect right away when the network comes back.
  const networkChangeRef = useRef<(online: boolean) => void>(() => {});
  networkChangeRef.current = (online: boolean) => {
    if (!sttDesiredRef.current) return;
    sttLog(online ? "online" : "offline");
    if (online) {
      if (recognitionRef.current) return;
      sttRestartCountRef.current = 0;
      scheduleSttRetry("online");
    } else {
      sttLastErrorRef.current = "offline";
      stopListening("replace");
      scheduleSttRetry("offline");
    }
  };
  useEffect(() => {
    const onOffline = () => networkChangeRef.current(false);
    const onOnline = () => networkChangeRef.current(true);
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  function ensureListeningForQuestion(hints: string[]) {
    // Start recognition once from a user gesture (Start button). After that, keep it running.
    // This avoids WebKit/Safari immediately aborting starts that are not gesture-initiated.
    sttDesiredRef.current = true;
    sttLastHintsRef.current = hints;

    // If recognizer is already running, just update the phrase hints
    if (recognitionRef.current) {
      if (phraseListRef.current) {
        try {
          setPhraseHints(phraseListRef.current, hints);
          sttLog("updated hints on running recognizer", { hintsCount: hints.length });
        } catch {
          // ignore; hints are best-effort
        }
      }
      return;
    }

    if (sttStartPromiseRef.current) return;
    sttStartPromiseRef.current = startListeningWithHints(hints).finally(() => {
      sttStartPromiseRef.current = null;
    });
  }

  function speakWithCallback(text: string, onDone: () => void, opts?: { rate?: number }) {
    const t = text.trim();
    const micCtx = micCtxRef.current;
    if (SINGLE_AUDIO && t && micCtx && micCtx.state !== "closed" && hasPregenerated(t)) {
      // Feedback ("Sí", "No… era X") through the mic's context too.
      stopSpeaking();
      let done = false;
      const fin = () => {
        if (done) return;
        done = true;
        window.clearTimeout(maxTimer);
        onDone();
      };
      const maxTimer = window.setTimeout(() => {
        ttsStopRef.current?.();
        fin();
      }, 15_000);
      ttsStopRef.current = playTts(micCtx, t, opts?.rate ?? getSpeechRate(), (why) => {
        sttLog("tts: feedback done (azure)", { why, text: t.slice(0, 24) });
        fin();
      });
      return;
    }
    if (!("speechSynthesis" in window)) {
      onDone();
      return;
    }
    if (!t) {
      onDone();
      return;
    }

    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(t);
    const v = getSpanishVoice(voices);
    if (v) utterance.voice = v;
    utterance.lang = (v?.lang || "es-ES") as string;
    const rate = opts?.rate ?? 1.0;
    utterance.rate = rate;
    utterance.pitch = 1;
    utterance.volume = deviceVoiceVolume();

    let done = false;
    let minDurationTimer: number | null = null;
    let maxTimer: number | null = null;
    let speechEndDetected = false;

    const startedAt = Date.now();
    const words = t.split(/\s+/).filter(Boolean).length;
    
    // Calculate minimum duration based on word count
    // Spanish TTS is typically ~3-4 words per second at normal rate
    // Use 350ms per word as a conservative estimate, adjusted for rate
    const minDurationMs = Math.max(800, words * (350 / rate));
    // Max timeout as a safety valve (generous to handle long answers)
    const maxMs = Math.min(45000, Math.max(3000, words * (500 / rate)));

    const finish = () => {
      if (done) return;
      done = true;
      if (minDurationTimer) window.clearTimeout(minDurationTimer);
      if (maxTimer) window.clearTimeout(maxTimer);
      onDone();
    };

    // Only finish when BOTH conditions are met:
    // 1. Speech end was detected (onend fired or speechSynthesis.speaking is false)
    // 2. Minimum duration has passed (to ensure audio buffer is flushed)
    const tryFinish = () => {
      if (done) return;
      const elapsed = Date.now() - startedAt;
      if (speechEndDetected && elapsed >= minDurationMs) {
        finish();
      }
    };

    // Mark speech as ended when onend fires
    utterance.onend = () => {
      speechEndDetected = true;
      tryFinish();
    };
    utterance.onerror = () => {
      speechEndDetected = true;
      tryFinish();
    };

    window.speechSynthesis.speak(utterance);

    // Set a timer to check after minimum duration
    // This handles cases where onend already fired before minDuration
    minDurationTimer = window.setTimeout(() => {
      // If speech end was already detected, finish now
      if (speechEndDetected) {
        finish();
        return;
      }
      // Otherwise, poll for speech end
      const pollId = window.setInterval(() => {
        if (done) {
          window.clearInterval(pollId);
          return;
        }
        if (!window.speechSynthesis.speaking) {
          speechEndDetected = true;
          window.clearInterval(pollId);
          // Add a small buffer after detecting speech stopped
          window.setTimeout(finish, 200);
        }
      }, 100);
    }, minDurationMs);

    // Max timeout as a safety valve
    maxTimer = window.setTimeout(finish, maxMs);
  }

  function speakCurrentQuestionThenListen() {
    // Paused for a speech drop: "Seguir" reads the current question instead.
    if (micPausedRef.current) {
      sttLog("tts: skipped, turn paused");
      return;
    }
    const ttsSeq = ++ttsSeqRef.current;
    sttLog("tts: question", { seq: ttsSeq, letter: currentLetterRef.current });
    // Disarm mic during TTS - don't stop it to avoid audio ducking.
    // The mic stays running continuously; we just ignore its output during TTS.
    disarmListening();
    // Close the audio gate to send silence to Azure during TTS (prevents leakage).
    closeGateRef.current?.();
    sttMicReadyChimeKeyRef.current = null;
    if (sttPreStartTimerRef.current) window.clearTimeout(sttPreStartTimerRef.current);
    sttPreStartTimerRef.current = null;
    userEditedAnswerRef.current = false;
    setAnswerText("");
    setSttError("");
    sttRestartCountRef.current = 0;
    setQuestionRead(false);
    // Reset early skip state and start 1s timer for early skip after first round
    setEarlySkipAllowed(false);
    if (earlySkipTimerRef.current) window.clearTimeout(earlySkipTimerRef.current);
    earlySkipTimerRef.current = window.setTimeout(() => {
      setEarlySkipAllowed(true);
    }, 1000);
    // Reset last final text to avoid stale data affecting the new question
    sttLastFinalTextRef.current = "";
    sttLastFinalAtRef.current = 0;

    // Use ref to get current QA (avoids stale closures when called from setTimeout)
    const qa = currentQARef.current;
    const hints = [...buildPhraseHintsForAnswer(qa.answer), "pasalacabra", "pasapalabra", "pasa", "cabra"];

    // Ensure mic is running BEFORE TTS starts.
    // If already running, this just updates the phrase hints.
    // Starting before TTS avoids mid-question audio ducking.
    ensureListeningForQuestion(hints);

    if (!SINGLE_AUDIO && !("speechSynthesis" in window)) {
      // No TTS; arm mic and open gate immediately.
      sttCommandKeyRef.current = null;
      openGateRef.current?.();
      sttArmedRef.current = true;
      sttArmedAtRef.current = Date.now();
      setQuestionRead(true);
      return;
    }

    const t = qa.question.trim();
    if (!t) {
      sttCommandKeyRef.current = null;
      openGateRef.current?.();
      sttArmedRef.current = true;
      sttArmedAtRef.current = Date.now();
      setQuestionRead(true);
      return;
    }

    const speakQuestion = () => {
      const QUESTION_RATE = 0.9;
      // Shorter with the Azure voice: its clips are trimmed, Safari's aren't.
      const INTRO_TO_BODY_PAUSE_MS = SINGLE_AUDIO ? getPauseMs("intro") : 500;

      // Split "Con la X:" / "Empieza por X:" / "Contiene la X:" so the prefix is read at normal speed,
      // and the actual clue is read at the configured question speed.
      const m = t.match(/^(Con\s+la|Empieza\s+por|Contiene\s+la)\s+([A-ZÑ])\s*:\s*(.+)$/i);
      const intro = m ? `${m[1]} ${m[2].toUpperCase()}.` : "";
      const body = (m ? m[3] : t).trim();

      const finishAll = () => {
        sttLog("tts: finished", { seq: ttsSeq, current: ttsSeqRef.current });
        if (ttsSeq !== ttsSeqRef.current) return;
        if (sttPreStartTimerRef.current) window.clearTimeout(sttPreStartTimerRef.current);
        sttPreStartTimerRef.current = null;
        sttCommandKeyRef.current = null;
        // Mic is already running (started at the beginning of TTS).
        // Open the gate to start sending real audio to Azure, then arm to accept results.
        // No barrier restart needed: the gate was sending silence during TTS, so no stale audio.
        openGateRef.current?.();
        setAnswerText("");
        sttLastFinalTextRef.current = "";
        sttLastFinalAtRef.current = 0;
        sttPostFlushRef.current = true; // Still use short guard since gate was closed
        sttBellPendingRef.current = true;
        sttArmedRef.current = true;
        sttArmedAtRef.current = Date.now();
        setQuestionRead(true);
      };

      // ?audio=single: the pre-generated Azure voice through the mic's context.
      // Lines without a clip (custom games) and failures use the device's voice:
      // reading them live with Azure would cost money.
      const speakChunk = (text: string, rate: number, onDone: () => void) => {
        const ctx = micCtxRef.current;
        if (!SINGLE_AUDIO || !ctx || ctx.state === "closed" || !hasPregenerated(text)) {
          speakChunkBrowser(text, rate, onDone);
          return;
        }
        const chunk = text.trim();
        if (!chunk) {
          onDone();
          return;
        }
        const startedAt = Date.now();
        let done = false;
        const fin = (why: string) => {
          if (done) return;
          done = true;
          window.clearTimeout(maxTimer);
          sttLog("tts: chunk done (azure)", { why, ms: Date.now() - startedAt, chunk: chunk.slice(0, 24) });
          // Like a cancelled utterance, a stopped one still reports done; the
          // sequence checks ttsSeq before going on.
          if (why === "error") speakChunkBrowser(text, rate, onDone);
          else onDone();
        };
        const maxTimer = window.setTimeout(() => {
          ttsStopRef.current?.();
          fin("max-timeout");
        }, 30_000);
        sttLog("tts: speak (azure)", { chunk: chunk.slice(0, 24), context: ctx.state });
        // The Azure voice reads everything at one speed (the staging setting).
        ttsStopRef.current = playTts(ctx, chunk, getSpeechRate(), fin);
      };

      const speakChunkBrowser = (text: string, rate: number, onDone: () => void) => {
        const chunk = text.trim();
        if (!chunk || !("speechSynthesis" in window)) {
          onDone();
          return;
        }

        const utterance = new SpeechSynthesisUtterance(chunk);
        const v = getSpanishVoice(voices);
        if (v) utterance.voice = v;
        utterance.lang = (v?.lang || "es-ES") as string;
        utterance.rate = rate;
        utterance.pitch = 1;
        utterance.volume = deviceVoiceVolume();

        let done = false;
        let pollId: number | null = null;
        let maxTimer: number | null = null;
        const startedAt = Date.now();

        const finish = (why = "end") => {
          if (done) return;
          done = true;
          sttLog("tts: chunk done", { why, ms: Date.now() - startedAt, chunk: chunk.slice(0, 24) });
          if (pollId) window.clearInterval(pollId);
          if (maxTimer) window.clearTimeout(maxTimer);
          onDone();
        };
        utterance.onend = () => finish("onend");
        utterance.onerror = (e) => finish(`onerror:${e.error}`);

        sttLog("tts: speak", { chunk: chunk.slice(0, 24), voice: v?.name ?? "default", voices: voices.length });
        window.speechSynthesis.speak(utterance);

        // Dynamic TTS end detection:
        // - Safari can have unreliable `onend` timing; also, we never want to "end early".
        // - We poll `speechSynthesis.speaking` and only finish when it truly stops.
        // We still include a generous max timeout as a safety valve.
        const words = chunk.split(/\s+/).filter(Boolean).length;
        // Adjust for speech rate: at rate 0.9, TTS is ~10% slower
        const maxMs = Math.min(45000, Math.max(8000, words * (1000 / rate)));

        pollId = window.setInterval(() => {
          if (done) return;
          const now = Date.now();
          if (now - startedAt < 400) return; // avoid false negatives right after speak()
          if (!window.speechSynthesis.speaking) finish("not-speaking");
        }, 120);

        maxTimer = window.setTimeout(() => finish("max-timeout"), maxMs);
      };

      // Cancel any ongoing speech before starting the (intro + question) sequence.
      stopSpeaking();

      if (intro) {
        speakChunk(intro, 1.0, () => {
          if (ttsSeq !== ttsSeqRef.current) return;
          window.setTimeout(() => {
            if (ttsSeq !== ttsSeqRef.current) return;
            speakChunk(body, QUESTION_RATE, finishAll);
          }, INTRO_TO_BODY_PAUSE_MS);
        });
      } else {
        speakChunk(body, QUESTION_RATE, finishAll);
      }
    };

    // Prime immediately before the first real question to avoid "first word volume dip".
    primeSpeechSynthesisIfNeeded(speakQuestion);
  }

  // Ensure only one "current"
  useEffect(() => {
    setStatusByLetter((prev) => {
      const next = { ...prev };
      for (const l of letters) {
        if (next[l] === "current") next[l] = "pending";
      }
      next[currentLetter] =
        next[currentLetter] === "correct" || next[currentLetter] === "wrong"
          ? next[currentLetter]
          : "current";
      return next;
    });
    setRevealed(false);
    setFeedback(null);
    userEditedAnswerRef.current = false;
    setAnswerText("");
    setSttError("");
  }, [currentIndex, currentLetter, letters]);

  // Timer
  useEffect(() => {
    if (phase !== "playing") return;
    if (screen !== "game") return;
    if (!activePlayerId) return;
    // Pause countdown while feedback ("Sí" / "No...") is being read aloud.
    if (feedback !== null) return;
    // ...and while speech recognition is down (see the "Turn Paused" effect).
    if (micPaused) return;

    const id = window.setInterval(() => {
      setTimeLeft((t) => {
        if (t <= 1) return 0;
        return t - 1;
      });
    }, 1000);

    return () => window.clearInterval(id);
  }, [phase, screen, activePlayerId, feedback, micPaused]);

  // Load available voices (async in many browsers)
  useEffect(() => {
    if (!("speechSynthesis" in window)) return;

    const load = () => {
      setVoices(window.speechSynthesis.getVoices());
    };

    load();
    window.speechSynthesis.addEventListener("voiceschanged", load);
    return () => window.speechSynthesis.removeEventListener("voiceschanged", load);
  }, []);

  // Mobile hardening: resume AudioContext when page becomes visible
  // This handles iOS/Safari suspending audio when the page is backgrounded
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        sttLog("Page visible, resuming AudioContext");
        resumeAudioContextRef.current?.();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, []);

  // Auto-read the question when the current letter changes during play
  useEffect(() => {
    if (phase !== "playing") return;
    if (!activePlayerId) return;

    const key = `${activePlayerId}:${activeSetId}:${currentLetter}`;
    if (lastSpokenKeyRef.current === key) return;

    lastSpokenKeyRef.current = key;
    const afterPasalacabra = afterPasalacabraRef.current;
    afterPasalacabraRef.current = null;
    if (!afterPasalacabra) {
      speakCurrentQuestionThenListen();
      return;
    }
    let stale = false;
    void afterPasalacabra.then(() => {
      // Another pass, a timeout or a handoff meanwhile?
      if (!stale) speakCurrentQuestionThenListen();
    });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, currentLetter, activePlayerId, activeSetId, rereads]);

  // Track when lastWrongLetter was set (to know when "next question" has started)
  const lastWrongLetterSetAtRef = useRef<number>(0);
  
  // Update timestamp when lastWrongLetter changes
  useEffect(() => {
    if (lastWrongLetter) {
      lastWrongLetterSetAtRef.current = Date.now();
    }
  }, [lastWrongLetter]);

  // Clear the override button once the next question has finished speaking
  // This gives single-player mode a window to override a wrong answer
  useEffect(() => {
    if (!questionRead || !lastWrongLetter) return;
    
    // Only clear if this questionRead event happened AFTER lastWrongLetter was set
    // AND enough time has passed (meaning this is the NEXT question finishing, not the current one)
    // We add 2000ms because: ~200ms buffer + min speech duration of next question
    const timeSinceWrongAnswer = Date.now() - lastWrongLetterSetAtRef.current;
    if (timeSinceWrongAnswer < 2000) {
      // This is still the same question that was answered wrong, ignore
      return;
    }
    
    // Next question has finished speaking, give the player 1.5s more to click the button
    const timer = window.setTimeout(() => {
      setLastWrongLetter(null);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [questionRead, lastWrongLetter]);

  // Ensure mic stops when game ends, but keep it running during idle (player handoff)
  useEffect(() => {
    if (phase === "playing") return;
    if (phase === "idle") {
      // During handoff, just disarm but keep mic running for quick start
      disarmListening();
      setQuestionRead(false);
      return;
    }
    // Phase is "ended" - stop the mic fully
    stopListening();
    setQuestionRead(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  // Preflight Azure auth on setup screen (avoid network during gameplay/TTS).
  useEffect(() => {
    if (screen !== "setup") return;
    let alive = true;
    setSttPreflightChecking(true);
    void preflightAzureAuth().then((r) => {
      if (!alive) return;
      setSttPreflightChecking(false);
      if (r.ok) {
        setSttSupported(true);
        setSttError("");
      } else {
        // Fail gracefully: allow manual typing.
        setSttSupported(false);
        setSttError(`Voz no disponible: ${r.error}`);
      }
    });
    return () => {
      alive = false;
    };
  }, [screen]);

  // End on timer
  useEffect(() => {
    if (phase === "playing" && timeLeft === 0) {
      // Move index so the next player starts on the next unresolved letter.
      const nextIdx = nextUnresolvedIndex(letters, statusByLetter, currentIndex);
      if (nextIdx !== -1) setCurrentIndex(nextIdx);
      unlockAudioOnce();
      stopSpeaking();
      disarmListening();
      
      // Capture snapshot for the current player (with a small delay to ensure video frame is stable)
      const currentSession = sessionRef.current;
      const currentPlayerId = activePlayerIdRef.current;
      const snapshotCurrentIndex = currentIndexRef.current;
      if (currentSession && currentPlayerId) {
        const player = currentSession.players.find(p => p.id === currentPlayerId);
        if (player) {
          // Small delay to ensure video frame is rendered and stable
          window.setTimeout(() => {
            void capturePlayerSnapshot(
              currentPlayerId,
              player.name || `Jugador ${currentSession.currentPlayerIndex + 1}`,
              statusByLetterRef.current,
              snapshotCurrentIndex
            );
          }, 200);
        }
      }
      
      // Stop the turn immediately by changing phase, then speak "Tiempoooo!"
      setPhase("idle");
      
      // Small delay to ensure speech cancellation completes before speaking "Tiempoooo!"
      window.setTimeout(() => {
        speakWithCallback("Tiempoo!", () => {
          // Use refs to get current values (avoids stale closures)
          const sess = sessionRef.current;
          const states = playerStatesRef.current;
          
          // Check if there are other players with time left
          if (sess && sess.players.length > 1) {
            const idxWithTime = findNextPlayerIndexWithTimeLeft(sess, states);
            if (idxWithTime === -1) {
              // No players left with time - game ends
              setGameOver(true);
              setGameOverMessage("⏱️ Tiempo. Fin del juego.");
              endTurn("");
              return;
            }
            // End turn and wait for manual "Siguiente" click
            // The game continues as long as other players have time
            endTurn("");
            return;
          }

          // Single player: game ends when their time is over.
          setGameOver(true);
          setGameOverMessage("⏱️ Tiempo. Fin del juego.");
          endTurn("");
        });
      }, 50);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeLeft, phase, capturePlayerSnapshot]);

  // A whole ring is within reach: have the celebration's sounds ready.
  const nearWholeRing = letters.filter((l) => statusByLetter[l] === "correct").length >= letters.length - 3;
  useEffect(() => {
    if (nearWholeRing) downloadCelebrationSounds();
  }, [nearWholeRing]);

  // Confetti goats when game ends
  useEffect(() => {
    if (!gameOver) {
      setConfettiGoats([]);
      return;
    }

    // Create 100 confetti goats with random positions, poses and delays spread over 10 seconds
    const poses = ["happy", "jump", "flip", "rear", "headbutt", "cool"];
    const goats = Array.from({ length: 100 }, (_, i) => ({
      id: Date.now() + i,
      left: Math.random() * 100, // Random horizontal position (0-100%)
      delay: Math.random() * 10, // Random delay spread over 10 seconds
      pose: poses[i % poses.length],
    }));
    setConfettiGoats(goats);

    // Clean up after animation completes (10s max delay + 3s animation)
    const cleanup = setTimeout(() => {
      setConfettiGoats([]);
    }, 14000);

    return () => clearTimeout(cleanup);
  }, [gameOver]);

  // The daily game has one player, so the end of their turn is the end of the
  // game. A completed wheel waits on "Siguiente" before gameOver: save from here,
  // or closing the page on that screen loses the game. Not while "Oye! La
  // respuesta era correcta" can still change the score: a saved row is final.
  const dailyFinished = isDailyGame && (gameOver || (phase === "ended" && !lastWrongLetter));

  // Capture snapshots for all players when game ends (if not already captured)
  useEffect(() => {
    if (!gameOver && !dailyFinished) return;
    
    const currentSession = sessionRef.current;
    const states = playerStatesRef.current;
    const latestStatusByLetter = statusByLetterRef.current;
    const latestCurrentIndex = currentIndexRef.current;
    if (!currentSession) return;

    // Get list of player IDs that already have snapshots
    const existingSnapshotIds = new Set(playerSnapshots.map(s => s.playerId));
    
    // Capture snapshots for all players who don't have one yet
    for (const player of currentSession.players) {
      if (existingSnapshotIds.has(player.id)) {
        continue; // Already has snapshot
      }
      
      const playerState = states[player.id];
      if (!playerState) continue;
      
      // For single player mode, use the latest ref values to ensure we have the most up-to-date state
      // (especially important when game ends early before state fully syncs)
      const isSinglePlayer = currentSession.players.length === 1;
      const finalStatusByLetter = isSinglePlayer && latestStatusByLetter 
        ? latestStatusByLetter 
        : playerState.statusByLetter;
      const finalCurrentIndex = isSinglePlayer && latestCurrentIndex !== undefined
        ? latestCurrentIndex
        : playerState.currentIndex;
      
      // Small delay to stagger captures and ensure video frame stability
      const delay = existingSnapshotIds.size * 200;
      window.setTimeout(() => {
        void capturePlayerSnapshot(
          player.id,
          player.name || `Jugador ${currentSession.players.indexOf(player) + 1}`,
          finalStatusByLetter,
          finalCurrentIndex
        );
      }, delay);
    }
  }, [gameOver, dailyFinished, capturePlayerSnapshot, playerSnapshots]);

  // Persist daily game result to localStorage once the snapshot is ready
  useEffect(() => {
    if (!dailyFinished || playerSnapshots.length === 0) return;
    const snapshot = playerSnapshots[0];
    const gameNo = getDailyGameNo(new Date());
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const stored: DailyStoredResult = {
          gameNo,
          completedAt: new Date().toISOString(),
          statusByLetter: snapshot.statusByLetter,
          correctCount: snapshot.correctCount,
          wrongCount: snapshot.wrongCount,
          snapshotBase64: reader.result as string,
        };
        localStorage.setItem(DAILY_STORAGE_KEY, JSON.stringify(stored));
      } catch (err) {
        console.warn("Failed to save daily result to localStorage:", err);
      }
    };
    reader.readAsDataURL(snapshot.blob);
  }, [dailyFinished, playerSnapshots]);

  // Write the finished game to the history (the account when signed in, this
  // device otherwise). Independent of the snapshot above: the stats should not
  // depend on the camera having produced a photo.
  useEffect(() => {
    if (!dailyFinished) return;
    const gameNo = getDailyGameNo(new Date());
    if (recordedGamesRef.current.has(gameNo)) return;
    recordedGamesRef.current.add(gameNo);

    const difficulty = session?.difficulty ?? "medio";
    const timeBank = getTimeFromDifficulty(difficulty);
    const counts = countLetterStatuses(statusByLetter, letters);

    void recordResult({
      gameNo,
      playedAt: new Date().toISOString(),
      setId: session?.players[0]?.setId ?? "set_01",
      difficulty,
      correctCount: counts.correct,
      wrongCount: counts.wrong,
      passedCount: counts.passed,
      unansweredCount: counts.unanswered,
      secondsUsed: Math.max(0, Math.round(timeBank - timeLeft)),
      letters: statusByLetter,
    });
  }, [dailyFinished, session, statusByLetter, letters, timeLeft, recordResult]);

  // Slideshow effect when game ends with snapshots
  useEffect(() => {
    if (!gameOver || playerSnapshots.length === 0) {
      setSlideshowActive(false);
      setSlideshowIndex(0);
      return;
    }

    // Start slideshow after a brief delay
    const startTimer = setTimeout(() => {
      setSlideshowActive(true);
      setSlideshowIndex(0);
    }, 500);

    return () => clearTimeout(startTimer);
  }, [gameOver, playerSnapshots.length]);

  // Auto-advance slideshow (loops continuously until closed)
  useEffect(() => {
    if (!slideshowActive || playerSnapshots.length === 0) return;

    // Show each snapshot for 1.5 seconds, then loop
    const advanceTimer = setInterval(() => {
      setSlideshowIndex((prev) => {
        const next = prev + 1;
        // Loop back to start when reaching the end
        return next >= playerSnapshots.length ? 0 : next;
      });
    }, 1500);

    return () => clearInterval(advanceTimer);
  }, [slideshowActive, playerSnapshots.length]);

  // Function to close the slideshow
  function closeSlideshow() {
    if (isRecording) void stopRecording();
    setSlideshowActive(false);
    setShowAnswers(false);
  }

  // Function to replay the slideshow
  function replaySlideshow() {
    setSlideshowIndex(0);
    setSlideshowActive(true);
  }

  // Clean up blob URLs only when component unmounts (not on every change)
  // We use a ref to track URLs that need cleanup
  const snapshotUrlsRef = useRef<string[]>([]);
  
  useEffect(() => {
    // Track new blob URLs for cleanup
    const currentUrls = playerSnapshots.map(s => s.blobUrl);
    snapshotUrlsRef.current = currentUrls;
  }, [playerSnapshots]);

  useEffect(() => {
    // Only cleanup on unmount
    return () => {
      for (const url of snapshotUrlsRef.current) {
        URL.revokeObjectURL(url);
      }
    };
  }, []);

  async function startCamera(facingMode: "user" | "environment" = cameraFacingMode) {
    try {
      // Stop any existing stream before requesting a new one (important for camera flipping)
      stopCamera();
      const stream = await navigator.mediaDevices.getUserMedia({
        // Use `ideal` to avoid "OverconstrainedError" on devices/browsers that can't satisfy `exact`.
        video: { facingMode: { ideal: facingMode } },
        audio: false,
      });
      streamRef.current = stream;
      const camTrack = stream.getVideoTracks()[0];
      console.log("[camera] started", camTrack?.label ?? "");
      camTrack?.addEventListener("mute", () => console.log("[camera] track muted by the system"));
      camTrack?.addEventListener("unmute", () => console.log("[camera] track unmuted"));
      camTrack?.addEventListener("ended", () => console.log("[camera] track ended"));
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
        setHasCameraStream(true);
      } else {
        // Video ref not ready yet, but stream is available
        setHasCameraStream(true);
      }
    } catch (err) {
      // Camera permission denied or error - just set stream to false
      console.log("[camera] failed", String(err));
      setHasCameraStream(false);
    }
  }

  function stopCamera() {
    const stream = streamRef.current;
    if (stream) {
      console.log("[camera] stopped");
      for (const track of stream.getTracks()) track.stop();
    }
    streamRef.current = null;
    setHasCameraStream(false);
  }

  // Video recording functions
  async function startRecording() {
    const canvas = canvasRef.current;
    if (!canvas) return;

    // Guard against async races (e.g. double-tap)
    if (isRecordingRef.current) return;

    // cleanup old url
    if (recording?.url) URL.revokeObjectURL(recording.url);
    setRecording(null);

    const r = createCanvasRecorder(canvas, 30);
    recorderRef.current = r;

    await r.start(); // <- now async
    setIsRecording(true);
    isRecordingRef.current = true;
  }
  
  async function stopRecording(): Promise<CanvasRecording | null> {
    const r = recorderRef.current;
    if (!r) return null;

    const result = await r.stop();
    recorderRef.current = null;

    setRecording(result);
    setIsRecording(false);
    isRecordingRef.current = false;
    return result;
  }
  
  async function shareRecording() {
    if (!recording) return;
  
    await shareOrDownloadRecording(
      recording,
      `pasalacabra-${crypto.randomUUID()}`
    );
  }

  function downloadVideo() {
    if (!recording) return;
    downloadRecording(
      recording,
      `pasalacabra-${crypto.randomUUID()}`
    );
  }

  /** What goes with a shared photo; getting every letter right has its own message. */
  function shareTextFor(snapshot: PlayerSnapshot) {
    if (snapshot.correctCount === letters.length) {
      const today = new Date();
      const timeBank = session ? getTimeFromDifficulty(session.difficulty) : 0;
      return wholeRingMessage({
        letterCount: letters.length,
        secondsUsed: Math.max(0, Math.round(timeBank - timeLeft)),
        daily: isDailyGame ? { gameNo: getDailyGameNo(today), date: today } : undefined,
      });
    }
    let missingCount = 0;
    for (const letter of letters) {
      const status = snapshot.statusByLetter[letter];
      if (status !== "correct" && status !== "wrong") missingCount++;
    }
    return `Mira mi puntuación!\n🟢 ${snapshot.correctCount} · 🔴 ${snapshot.wrongCount} · 🔵 ${missingCount}\nJuega y comparte la tuya en https://pasalacabra.com`;
  }

  // Share one player's photo directly, without video recording
  async function shareSnapshot(snapshot: PlayerSnapshot | undefined) {
    if (!snapshot) return;
    const filename = snapshotFilename(snapshot);
    const file = new File([snapshot.blob], filename, { type: snapshot.blob.type });

    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({
          title: "Pasalacabra",
          text: shareTextFor(snapshot),
          files: [file],
        });
        return;
      } catch (e) {
        if ((e as Error).name === "AbortError") return; // User cancelled
        console.log("Share failed, falling back to download:", e);
      }
    }

    // Fallback: download the image
    downloadSnapshot(snapshot);
  }

  function snapshotFilename(snapshot: PlayerSnapshot) {
    const ext = snapshot.blob.type === "image/jpeg" ? "jpg" : snapshot.blob.type === "image/png" ? "png" : "webp";
    return `pasalacabra-${crypto.randomUUID()}.${ext}`;
  }

  function downloadSnapshot(snapshot: PlayerSnapshot) {
    const a = document.createElement("a");
    a.href = snapshot.blobUrl;
    a.download = snapshotFilename(snapshot);
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  async function grabarYCompartir() {
    if (!canvasRef.current) return;
    if (!playerSnapshots.length) return;
    if (isRecordingRef.current) return;
  
    // limpia anterior
    if (recording?.url) URL.revokeObjectURL(recording.url);
    setRecording(null);
    recordingHasPaintedRef.current = false;
  
    // reinicia slideshow para que el video empiece “bonito”
    setSlideshowIndex(0);
    setSlideshowActive(true);

    // Wait until the recording canvas has actually painted at least one frame.
    // (On Safari, starting MediaRecorder before the first paint often yields an unplayable blob.)
    const startWait = performance.now();
    while (!recordingHasPaintedRef.current && performance.now() - startWait < 2000) {
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    }
  
    await startRecording();
  
    const durationMs = playerSnapshots.length * SLIDE_MS + 300;
    await new Promise((r) => setTimeout(r, durationMs));
  
    const result = await stopRecording();
    if (!result) return;
  
      // intenta compartir (si el navegador lo bloquea, el botón "Compartir video" seguirá funcionando)
      try {
        await shareOrDownloadRecording(
          result,
          `pasalacabra-${crypto.randomUUID()}`
        );
    } catch (e) {
      console.log("Share blocked/cancelled:", e);
    }
  }

  // Request camera only after entering the game screen.
  // This avoids prompting for camera on the setup screen and ensures mic warmup can happen first.
  useEffect(() => {
    if (screen !== "game") {
      stopCamera();
      return;
    }
    void startCamera(cameraFacingMode);
    return () => stopCamera();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameraFacingMode, screen]);

  // Record slideshow animation when it starts
  useEffect(() => {
    if (!slideshowActive || !playerSnapshots.length || !canvasRef.current) return;
  
    const canvas = canvasRef.current;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const drawCtx = ctx;
    
    canvas.width = 800;
    canvas.height = 800;
  
    let animationFrameId: number;
    let lastFrameTime = 0;
    const targetFPS = 30;
    const frameInterval = 1000 / targetFPS;
    const slideshowDuration = playerSnapshots.length * SLIDE_MS;
    const startTime = Date.now();
  
    function drawFrame() {
      const now = Date.now();
      if (now - lastFrameTime < frameInterval) {
        animationFrameId = requestAnimationFrame(drawFrame);
        return;
      }
      lastFrameTime = now;
  
      const elapsed = now - startTime;
  
      try {
        const slideIndex = Math.floor((elapsed % slideshowDuration) / SLIDE_MS);
        const currentSlide = playerSnapshots[slideIndex];
        if (!currentSlide) {
          animationFrameId = requestAnimationFrame(drawFrame);
          return;
        }
  
        // Always paint a background so the canvas has pixels.
        drawCtx.fillStyle = "rgba(0,0,0,0.85)";
        drawCtx.fillRect(0, 0, canvas.width, canvas.height);

        // Load/cache the image so we don't create a new Image every frame.
        const cache = recordingImageCacheRef.current;
        let img = cache.get(currentSlide.blobUrl);
        if (!img) {
          img = new Image();
          img.src = currentSlide.blobUrl;
          cache.set(currentSlide.blobUrl, img);
        }

        if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
          const imgAspect = img.naturalWidth / img.naturalHeight;

          // Fit image with a bit of padding
          const pad = 40;
          const maxW = canvas.width - pad * 2;
          const maxH = canvas.height - pad * 2;

          let drawW = maxW;
          let drawH = drawW / imgAspect;
          if (drawH > maxH) {
            drawH = maxH;
            drawW = drawH * imgAspect;
          }
          const drawX = (canvas.width - drawW) / 2;
          const drawY = (canvas.height - drawH) / 2;

          // Rounded rect clip
          const r = 24;
          drawCtx.save();
          drawCtx.beginPath();
          drawCtx.moveTo(drawX + r, drawY);
          drawCtx.lineTo(drawX + drawW - r, drawY);
          drawCtx.quadraticCurveTo(drawX + drawW, drawY, drawX + drawW, drawY + r);
          drawCtx.lineTo(drawX + drawW, drawY + drawH - r);
          drawCtx.quadraticCurveTo(drawX + drawW, drawY + drawH, drawX + drawW - r, drawY + drawH);
          drawCtx.lineTo(drawX + r, drawY + drawH);
          drawCtx.quadraticCurveTo(drawX, drawY + drawH, drawX, drawY + drawH - r);
          drawCtx.lineTo(drawX, drawY + r);
          drawCtx.quadraticCurveTo(drawX, drawY, drawX + r, drawY);
          drawCtx.closePath();
          drawCtx.clip();
          drawCtx.drawImage(img, drawX, drawY, drawW, drawH);
          drawCtx.restore();

          // Caption overlay (winner + name + score)
          const winnerIds = computeWinnerIds(playerSnapshots);
          const isWinner = winnerIds.has(currentSlide.playerId);

          // Bottom overlay
          const overlayH = 150;
          const overlayY = canvas.height - overlayH - 24;
          drawCtx.save();
          drawCtx.fillStyle = "rgba(0,0,0,0.55)";
          drawCtx.beginPath();
          const ox = 40;
          const ow = canvas.width - 80;
          const r2 = 18;
          drawCtx.moveTo(ox + r2, overlayY);
          drawCtx.lineTo(ox + ow - r2, overlayY);
          drawCtx.quadraticCurveTo(ox + ow, overlayY, ox + ow, overlayY + r2);
          drawCtx.lineTo(ox + ow, overlayY + overlayH - r2);
          drawCtx.quadraticCurveTo(ox + ow, overlayY + overlayH, ox + ow - r2, overlayY + overlayH);
          drawCtx.lineTo(ox + r2, overlayY + overlayH);
          drawCtx.quadraticCurveTo(ox, overlayY + overlayH, ox, overlayY + overlayH - r2);
          drawCtx.lineTo(ox, overlayY + r2);
          drawCtx.quadraticCurveTo(ox, overlayY, ox + r2, overlayY);
          drawCtx.closePath();
          drawCtx.fill();
          drawCtx.restore();

          // Text
          const centerX = canvas.width / 2;
          let y = overlayY + 48;
          drawCtx.textAlign = "center";
          drawCtx.textBaseline = "middle";

          if (isWinner) {
            drawCtx.font = "900 34px system-ui, -apple-system, Segoe UI, Roboto";
            drawCtx.fillStyle = "#FFD700";
            drawCtx.shadowColor = "rgba(255,215,0,0.55)";
            drawCtx.shadowBlur = 16;
            drawCtx.fillText(`🏆 Ganador: ${currentSlide.playerName}!`, centerX, y);
            drawCtx.shadowBlur = 0;
            y += 44;
          } else {
            drawCtx.font = "900 36px system-ui, -apple-system, Segoe UI, Roboto";
            drawCtx.fillStyle = "#ffffff";
            drawCtx.shadowColor = "rgba(0,0,0,0.5)";
            drawCtx.shadowBlur = 14;
            drawCtx.fillText(currentSlide.playerName, centerX, y);
            drawCtx.shadowBlur = 0;
            y += 44;
          }

          // Score line
          drawCtx.font = "800 28px system-ui, -apple-system, Segoe UI, Roboto";
          drawCtx.fillStyle = "#2bb673";
          drawCtx.fillText(`✓ ${currentSlide.correctCount}`, centerX - 90, y);
          drawCtx.fillStyle = "#ff4d4d";
          drawCtx.fillText(`✗ ${currentSlide.wrongCount}`, centerX + 90, y);

          // Mark that we have painted a real frame (Safari recording gate).
          recordingHasPaintedRef.current = true;
        }
  
      } catch (err) {
        console.error("Error drawing slideshow frame:", err);
      }
  
      animationFrameId = requestAnimationFrame(drawFrame);
    }
  
    drawFrame();
  
    return () => {
      if (animationFrameId) cancelAnimationFrame(animationFrameId);
    };
  }, [slideshowActive, playerSnapshots.length]);

  // Keep setup players array sized to player count.
  useEffect(() => {
    const def = "set_04"; // Set all to set 4 as requested
    setSetupPlayers((prev) => {
      const next = prev.slice(0, setupPlayerCount);
      while (next.length < setupPlayerCount) next.push({ name: "", setId: def });
      return next;
    });
  }, [setupPlayerCount, availableSets]);

  // Load active player's saved state when switching players.
  useEffect(() => {
    if (!activePlayerId) return;
    // Only load if this is a DIFFERENT player than before
    if (activePlayerId === lastLoadedPlayerIdRef.current) return;
    
    const st = playerStates[activePlayerId];
    if (!st) return;
    
    // Mark that we're loading this player's state
    lastLoadedPlayerIdRef.current = activePlayerId;
    
    setStatusByLetter(st.statusByLetter);
    setCurrentIndex(st.currentIndex);
    setTimeLeft(st.timeLeft);
    setRevealed(st.revealed);
    setFeedback(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePlayerId]);

  // Persist active player's state on changes.
  useEffect(() => {
    if (!activePlayerId || screen !== "game") return;
    // Only persist if this player's state has been loaded
    // (prevents persisting stale values during player switch)
    if (activePlayerId !== lastLoadedPlayerIdRef.current) return;
    
    setPlayerStates((prev) => ({
      ...prev,
      [activePlayerId]: { statusByLetter, currentIndex, timeLeft, revealed },
    }));
  }, [activePlayerId, screen, statusByLetter, currentIndex, timeLeft, revealed]);

  async function startDailyGame() {
    // Already loaded on open, so this normally doesn't await (see loadTodaysSet).
    // After midnight in a tab that stayed open it's yesterday's, so fetch today's.
    const dailySetId = loadedTodaysSetId() ?? (await loadTodaysSet());
    // Its pre-generated audio is the voice from here on: no device-voice
    // warm-up below (on iOS 27 any speechSynthesis use upsets the mic).
    if (SINGLE_AUDIO) void loadPregeneratedAudio(dailySetId);
    // Check if today's daily game has already been played. Staging (and
    // localhost) can replay it as often as needed for testing.
    const gameNo = getDailyGameNo(new Date());
    try {
      const raw = isStagingMode() ? null : localStorage.getItem(DAILY_STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as DailyStoredResult;
        if (saved.gameNo === gameNo) {
          // Today's game was already played — restore the end state.
          // It is already in the history, so don't let the recorder fire again.
          recordedGamesRef.current.add(gameNo);
          const players: Player[] = [{ id: "p1", name: "Jugador 1", setId: dailySetId }];
          const dailyDifficulty: DifficultyMode = "medio";
          const timePerPlayer = getTimeFromDifficulty(dailyDifficulty);
          const restoredPlayerState: PlayerState = {
            statusByLetter: saved.statusByLetter,
            currentIndex: 0,
            timeLeft: timePerPlayer,
            revealed: false,
          };

          let restoredSnapshot: PlayerSnapshot | null = null;
          try {
            const blob = dataURLtoBlob(saved.snapshotBase64);
            const blobUrl = URL.createObjectURL(blob);
            restoredSnapshot = {
              playerId: "p1",
              playerName: "Jugador 1",
              blob,
              blobUrl,
              statusByLetter: saved.statusByLetter,
              correctCount: saved.correctCount,
              wrongCount: saved.wrongCount,
            };
          } catch (err) {
            console.warn("Failed to restore daily snapshot:", err);
          }

          setSession({ players, currentPlayerIndex: 0, difficulty: dailyDifficulty });
          setPlayerStates({ p1: restoredPlayerState });
          setStatusByLetter(saved.statusByLetter);
          setCurrentIndex(0);
          setTimeLeft(timePerPlayer);
          setRevealed(false);
          setPhase("ended");
          setGameOver(true);
          setGameOverMessage("");
          setIsDailyGame(true);
          setSlideshowActive(false);
          setSlideshowIndex(0);
          if (restoredSnapshot) setPlayerSnapshots([restoredSnapshot]);
          setScreen("game");
          return;
        }
      }
    } catch (err) {
      console.warn("Failed to read daily result from localStorage:", err);
    }

    unlockAudioOnce();

    // Android only: explain the mic permission (or how to unblock it) before we
    // ask. Returns true when a notice is showing; "Continuar" re-enters here.
    // `isAndroid()` short-circuits first so non-Android keeps a byte-identical,
    // await-free path from here into warmupMicrophoneOnce().
    if (isAndroid() && (await coachAndroidMicPermission(() => void startDailyGame()))) return;

    // Warm up microphone permission first. On some browsers, requesting mic can temporarily
    // affect the audio session, so it before the first meaningful TTS utterance.
    await warmupMicrophoneOnce();

    warmupSpeechSynthesisOnce();
    setGameOver(false);
    setGameOverMessage("");
    setIsDailyGame(true);
    // Clear previous snapshots when starting a new game
    for (const snapshot of playerSnapshots) {
      URL.revokeObjectURL(snapshot.blobUrl);
    }
    setPlayerSnapshots([]);
    releaseWrongFaces(wrongFacesRef.current);
    setSlideshowActive(false);
    setSlideshowIndex(0);
    
    // Create a single player using today's set
    const players: Player[] = [{ 
      id: "p1", 
      name: "Jugador 1", 
      setId: dailySetId 
    }];

    // Don't set generatedBanks - the game will use the set file directly via setId
    setGeneratedBanks({});

    const dailyDifficulty: DifficultyMode = "medio"; // Default difficulty for daily game
    const timePerPlayer = getTimeFromDifficulty(dailyDifficulty);
    const initialStates: Record<string, PlayerState> = {};
    for (const p of players) {
      const s = {} as Record<Letter, LetterStatus>;
      for (const l of letters) s[l] = "pending";
      s[letters[0]] = "current";
      initialStates[p.id] = { statusByLetter: s, currentIndex: 0, timeLeft: timePerPlayer, revealed: false };
    }

    const proceedToGame = () => {
      setPlayerStates(initialStates);
      setSession({ players, currentPlayerIndex: 0, difficulty: dailyDifficulty });
      setScreen("game"); // triggers camera permission request (see effect above)
      setPhase("idle");
      setTurnMessage("");
      setFeedback(null);

      const first = players[0];
      if (first) {
        const st = initialStates[first.id];
        setStatusByLetter(st.statusByLetter);
        setCurrentIndex(st.currentIndex);
        setTimeLeft(st.timeLeft);
        setRevealed(st.revealed);
        // Mark this player as loaded so the persist effect works correctly
        lastLoadedPlayerIdRef.current = first.id;
      }

      // Start the recognizer early (before first TTS) to avoid audio ducking.
      // Use generic hints; they'll be updated when the first question starts.
      const genericHints = ["pasalacabra", "pasapalabra", "pasa", "cabra"];
      sttArmedRef.current = false; // Don't process results yet
      roomGate?.reset();
      ensureListeningForQuestion(genericHints);
    };

    proceedToGame();
  }

  async function startFromSetup() {
    // Validate that at least one topic is selected (unless in test mode)
    if (!testMode && selectedTopics.size === 0) {
      setTopicSelectionError("Selecciona al menos un tema para jugar.");
      return;
    }
    setTopicSelectionError("");
    
    unlockAudioOnce();

    // Android only: explain the mic permission (or how to unblock it) before we
    // ask. Returns true when a notice is showing; "Continuar" re-enters here.
    // `isAndroid()` short-circuits first so non-Android keeps a byte-identical,
    // await-free path from here into warmupMicrophoneOnce().
    if (isAndroid() && (await coachAndroidMicPermission(() => void startFromSetup()))) return;

    // Warm up microphone permission first. On some browsers, requesting mic can temporarily
    // affect the audio session, so we do it before the first meaningful TTS utterance.
    await warmupMicrophoneOnce();

    warmupSpeechSynthesisOnce();
    setGameOver(false);
    setGameOverMessage("");
    setIsDailyGame(false);
    // Clear previous snapshots when starting a new game
    for (const snapshot of playerSnapshots) {
      URL.revokeObjectURL(snapshot.blobUrl);
    }
    setPlayerSnapshots([]);
    releaseWrongFaces(wrongFacesRef.current);
    setSlideshowActive(false);
    setSlideshowIndex(0);
    const players: Player[] = Array.from({ length: setupPlayerCount }, (_, i) => {
      const raw = setupPlayers[i]?.name ?? "";
      const name = raw.trim() || `Jugador ${i + 1}`;
      const setId = setupPlayers[i]?.setId ?? "set_04";
      return { id: `p${i + 1}`, name, setId };
    });

    // Generate question banks for each player if not in test mode
    let banks: Record<string, Map<Letter, TopicQA>> = {};
    if (!testMode && selectedTopics.size > 0) {
      try {
        const topicsArray = Array.from(selectedTopics);
        const generatedBanksList = generatePlayerBanks(topicsArray, setupPlayerCount);
        for (let i = 0; i < players.length; i++) {
          banks[players[i].id] = generatedBanksList[i];
        }
        setGeneratedBanks(banks);
      } catch (err) {
        console.error("Error generating question banks:", err);
        setTopicSelectionError("Error al generar preguntas. Intenta seleccionar más temas.");
        return;
      }
    }

    const timePerPlayer = getTimeFromDifficulty(difficultyMode);
    const initialStates: Record<string, PlayerState> = {};
    for (const p of players) {
      const s = {} as Record<Letter, LetterStatus>;
      for (const l of letters) s[l] = "pending";
      s[letters[0]] = "current";
      initialStates[p.id] = { statusByLetter: s, currentIndex: 0, timeLeft: timePerPlayer, revealed: false };
    }

    const proceedToGame = () => {
      setPlayerStates(initialStates);
      setSession({ players, currentPlayerIndex: 0, difficulty: difficultyMode });
      setScreen("game"); // triggers camera permission request (see effect above)
      setPhase("idle");
      setTurnMessage("");
      setFeedback(null);

      const first = players[0];
      if (first) {
        const st = initialStates[first.id];
        setStatusByLetter(st.statusByLetter);
        setCurrentIndex(st.currentIndex);
        setTimeLeft(st.timeLeft);
        setRevealed(st.revealed);
        // Mark this player as loaded so the persist effect works correctly
        lastLoadedPlayerIdRef.current = first.id;
      }

      // Start the recognizer early (before first TTS) to avoid audio ducking.
      // Use generic hints; they'll be updated when the first question starts.
      const genericHints = ["pasalacabra", "pasapalabra", "pasa", "cabra"];
      sttArmedRef.current = false; // Don't process results yet
      roomGate?.reset();
      ensureListeningForQuestion(genericHints);
    };

    proceedToGame();
  }

  async function startTurn() {
    // Track turn started event
    if (session) {
      trackPendoEvent("Turn Started", {
        currentPlayerIndex: session.currentPlayerIndex,
        playerCount: session.players.length,
      });
    }
    
    unlockAudioOnce();
    // The mic's own context is created outside a tap; if iOS left it suspended,
    // this tap is our chance to start it (nothing reached Azure otherwise).
    void resumeAudioContextRef.current?.();
    warmupSpeechSynthesisOnce();
    setTurnMessage("");
    setLastWrongLetter(null); // Clear any pending override from previous turn
    
    // Use refs to get current values (avoids stale closures when called from setTimeout)
    const playerId = activePlayerIdRef.current;
    const states = playerStatesRef.current;
    
    // Do NOT reset the clock here: each player has a single time bank for the whole game.
    // `timeLeft` is already loaded from the active player's saved state.
    if (playerId) {
      const currentSession = sessionRef.current;
      const defaultTime = currentSession ? getTimeFromDifficulty(currentSession.difficulty) : TURN_SECONDS;
      const remaining = states[playerId]?.timeLeft ?? defaultTime;
      if (remaining <= 0) return;
      setTimeLeft(remaining);
    }
    // Claim the question *before* anything can yield: the auto-read effect fires
    // as soon as phase flips to "playing", and if we then awaited a pending mic
    // start below, both would read it and cancel each other (no question read,
    // Pasalacabra stuck disabled).
    lastSpokenKeyRef.current = playerId
      ? `${playerId}:${activeSetIdRef.current}:${currentLetterRef.current}`
      : null;
    setPhase("playing");
    setFeedback(null);

    // If mic is still initializing (from handoff), wait for it to complete.
    // This prevents audio ducking when the next player presses Start quickly.
    if (sttStartPromiseRef.current) {
      await sttStartPromiseRef.current;
    }

    // Speak the question directly in the user gesture (mobile Safari often blocks TTS from effects).
    speakCurrentQuestionThenListen();

    // Preload/prepare SFX in the background; don't await (keeps this handler "gesture-synchronous").
    void ensureSfxReady();

    // Don't reset player time here; only clear per-turn UI flags if needed.
    if (playerId) {
      setPlayerStates((prev) => {
        const existing = prev[playerId];
        if (!existing) return prev;
        return { ...prev, [playerId]: { ...existing, revealed: false } };
      });
    }
  }

  function endTurn(message: string) {
    setPhase("ended");
    setTurnMessage(message);
  }

  /** Every letter has been answered: with all of them right, the celebration goes first. */
  function finishRing(status: Record<Letter, LetterStatus>, lastIndex: number) {
    const players = sessionRef.current?.players ?? [];
    const at = players.findIndex((p) => p.id === activePlayerIdRef.current);
    if (at !== -1 && letters.every((l) => status[l] === "correct")) {
      setCelebration({
        playerId: players[at].id,
        playerName: players[at].name || `Jugador ${at + 1}`,
        index: lastIndex,
      });
    }
    endTurn("🎉 ¡Increíble! Has acabado toda la rueda, la cabra está muy impresionada 🐐.");
  }

  /** The winner's photo takes the place of the one from the game: it's the one to share and to save. */
  function keepWinnerPhoto(blob: Blob) {
    if (!celebration) return;
    const { playerId, playerName } = celebration;
    const photo: PlayerSnapshot = {
      playerId,
      playerName,
      blob,
      blobUrl: URL.createObjectURL(blob),
      statusByLetter: { ...statusByLetterRef.current },
      correctCount: letters.length,
      wrongCount: 0,
    };
    setPlayerSnapshots((prev) =>
      prev.some((s) => s.playerId === playerId) ? prev.map((s) => (s.playerId === playerId ? photo : s)) : [...prev, photo]
    );
  }

  /** Goes on as "Siguiente" does: the next player, or the results. */
  function closeCelebration() {
    setCelebration(null);
    startNextPlayerTurn();
  }

  function startNextPlayerTurn() {
    // Handoff: advance to next player and automatically start their turn.
    setTurnMessage("");
    setFeedback(null);
    setRevealed(false);
    lastSpokenKeyRef.current = null;

    // Use refs to get current values (avoids stale closures)
    const currentSession = sessionRef.current;
    const states = playerStatesRef.current;

    // Check if there's a next player with time
    const idxWithTime = currentSession ? findNextPlayerIndexWithTimeLeft(currentSession, states) : -1;
    if (idxWithTime === -1) {
      setGameOver(true);
      setGameOverMessage("Fin del juego.");
      endTurn("");
      return;
    }

    // Advance to next player (they'll be in idle state, waiting for Empezar button)
    setSession((prev) => {
      if (!prev || prev.players.length === 0) return prev;
      return { ...prev, currentPlayerIndex: idxWithTime };
    });
    
    // Go to idle state so the next player can click "Empezar"
    setPhase("idle");
    
    // Ensure mic stays running during idle for quick start
    const genericHints = ["pasalacabra", "pasapalabra", "pasa", "cabra"];
    ensureListeningForQuestion(genericHints);
  }

  function handlePasalacabra() {
    if (phaseRef.current !== "playing") return;

    // Use refs to get current values (avoids stale closures from persistent recognizer)
    const letter = currentLetterRef.current;
    const idx = currentIndexRef.current;
    const status = statusByLetterRef.current;
    const currentSession = sessionRef.current;
    const states = playerStatesRef.current;

    unlockAudioOnce();
    
    // Check if this is effectively single-player mode:
    // - Actually single player, OR
    // - Only one player left with time remaining
    const isSinglePlayer = !currentSession || currentSession.players.length <= 1;
    const playersWithTime = currentSession ? countPlayersWithTimeLeft(currentSession, states) : 1;
    const isLastPlayerStanding = playersWithTime <= 1;
    const shouldContinuePlaying = isSinglePlayer || isLastPlayerStanding;
    
    if (shouldContinuePlaying) {
      disarmListening();
    } else {
      restRoomGate();
      stopListening("user");
    }
    stopSpeaking();
    // Goat SFX + end turn (timer stops because phase changes away from "playing")
    // On mobile, always try to resume audio context before playing
    const ctx = getAudioCtx();
    if (ctx && ctx.state !== "running") {
      void ctx.resume().catch(() => {});
    }
    const pasalacabraDone = ensureSfxReady().then(() => playSfx("pasalacabra"));
    // The next question (same player) starts once the sound ends; never wait
    // more than 2 s in case it doesn't play or report its end.
    afterPasalacabraRef.current = shouldContinuePlaying
      ? Promise.race([pasalacabraDone, new Promise<void>((r) => window.setTimeout(r, 2000))])
      : null;

    // Move to next unresolved so the next turn starts there.
    const nextIdx = nextUnresolvedIndex(letters, { ...status, [letter]: "passed" }, idx);
    if (nextIdx !== -1) setCurrentIndex(nextIdx);

    if (shouldContinuePlaying && nextIdx === idx) {
      // The only one left: it stays current, and since the letter doesn't
      // change, the auto-read effect has to be told to read it again.
      lastSpokenKeyRef.current = null;
      setRereads((n) => n + 1);
    } else {
      setStatusByLetter((prev) => {
        const next = { ...prev };
        const st = next[letter];
        if (st === "current" || st === "pending") next[letter] = "passed";
        // passed stays passed
        return next;
      });
    }
    
    // Single player or last player standing: just skip to next question
    if (shouldContinuePlaying) {
      setRevealed(false);
      setFeedback(null);
      return;
    }

    // Multiplayer with multiple players remaining: end the turn and require handoff.
    endTurn("");
  }

  function markCorrect() {
    if (phaseRef.current !== "playing") return;

    // Use refs to get current values (avoids stale closures from persistent recognizer)
    const letter = currentLetterRef.current;
    const idx = currentIndexRef.current;
    const status = statusByLetterRef.current;

    unlockAudioOnce();
    // Just disarm - keep mic running for next question
    disarmListening();
    stopSpeaking();
    if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
    setFeedback("correct");
    
    // Update status to correct
    const statusAfter = { ...status, [letter]: "correct" as LetterStatus };
    setStatusByLetter((prev) => {
      const next = { ...prev };
      next[letter] = "correct";
      return next;
    });

    // Trigger particle animation
    setRecentlyCorrectLetter(letter);
    setTimeout(() => setRecentlyCorrectLetter(null), 1200);

    // Play SFX first, then speak. When speech finishes, move to next question.
    void ensureSfxReady().then(() => {
      playSfx("correct");
      window.setTimeout(() => {
        // On mobile, always try to resume audio context before speaking (required for TTS on iOS/mobile)
        const ctx = getAudioCtx();
        if (ctx && ctx.state !== "running") {
          void ctx.resume().catch(() => {});
        }
        speakWithCallback("Sí", () => {
          // Speech has finished according to polling, but add a small buffer
          // to ensure audio buffer is fully done before moving to next question
          if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
          feedbackTimerRef.current = window.setTimeout(() => {
            if (!anyUnresolved(statusAfter, letters)) {
              finishRing(statusAfter, idx);
              return;
            }
            const nextIdx = nextUnresolvedIndex(letters, statusAfter, idx);
            if (nextIdx === -1) {
              finishRing(statusAfter, idx);
              return;
            }
            setCurrentIndex(nextIdx);
          }, SINGLE_AUDIO ? getPauseMs("afterFeedback") : 200); // Small buffer after speakWithCallback's minimum duration
        });
      }, 120);
    });
  }

  /** Grab the player's reaction to a wrong answer, kept as a reservoir sample. */
  function scheduleWrongFaceGrab(letter: Letter) {
    const playerId = activePlayerIdRef.current;
    if (!playerId) return;
    window.setTimeout(() => {
      if (activePlayerIdRef.current !== playerId) return;
      const video = videoRef.current;
      if (!video) return;
      const frame = grabVideoFrame(video);
      if (!frame) return;

      const faces = wrongFacesRef.current.get(playerId) ?? { seen: 0, frames: [] };
      wrongFacesRef.current.set(playerId, faces);
      faces.seen++;
      if (faces.frames.length < WRONG_FACES_PER_PLAYER) {
        faces.frames.push({ letter, frame });
      } else {
        // Reservoir sampling: every wrong answer has an equal shot at the photo.
        const slot = Math.floor(Math.random() * faces.seen);
        if (slot < WRONG_FACES_PER_PLAYER) {
          releaseFrame(faces.frames[slot].frame);
          faces.frames[slot] = { letter, frame };
        } else {
          releaseFrame(frame);
        }
      }
    }, WRONG_FACE_DELAY_MS);
  }

  function markWrong() {
    if (phaseRef.current !== "playing") return;

    // Use refs to get current values (avoids stale closures from persistent recognizer)
    const letter = currentLetterRef.current;
    const idx = currentIndexRef.current;
    const status = statusByLetterRef.current;
    const currentSession = sessionRef.current;
    const states = playerStatesRef.current;

    // Get the correct answer before any state changes
    const correctAnswer = currentQARef.current.answer;

    unlockAudioOnce();
    
    // Check if this is effectively single-player mode:
    // - Actually single player, OR
    // - Only one player left with time remaining
    const isSinglePlayer = !currentSession || currentSession.players.length <= 1;
    const playersWithTime = currentSession ? countPlayersWithTimeLeft(currentSession, states) : 1;
    const isLastPlayerStanding = playersWithTime <= 1;
    const shouldContinuePlaying = isSinglePlayer || isLastPlayerStanding;
    
    // Disarm to prevent picking up stray audio during feedback
    disarmListening();
    if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
    setFeedback("wrong");
    setRevealed(true);

    setStatusByLetter((prev) => {
      const next = { ...prev };
      next[letter] = "wrong";
      return next;
    });

    // Track which letter was marked wrong (for override button)
    setLastWrongLetter(letter);

    scheduleWrongFaceGrab(letter);

    // Calculate next index
    const statusAfter = { ...status, [letter]: "wrong" as LetterStatus };
    const nextIdx = nextUnresolvedIndex(letters, statusAfter, idx);

    // Play SFX first, then speak the correct answer.
    void ensureSfxReady().then(() => {
      playSfx("wrong");
      window.setTimeout(() => {
        // On mobile, always try to resume audio context before speaking (required for TTS on iOS/mobile)
        const ctx = getAudioCtx();
        if (ctx && ctx.state !== "running") {
          void ctx.resume().catch(() => {});
        }
        speakWithCallback(`No. La respuesta correcta es: ${correctAnswer}`, () => {
          // Speech has finished according to polling, but add a small buffer
          // to ensure audio buffer is fully done before moving to next question
          if (shouldContinuePlaying) {
            // Single player or last player standing: continue to next question
            if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
            feedbackTimerRef.current = window.setTimeout(() => {
              if (nextIdx === -1 || !anyUnresolved(statusAfter, letters)) {
                // No more questions - game ends
                setGameOver(true);
                setGameOverMessage("🎮 Fin del juego.");
                endTurn("");
              } else {
                // Continue to next question - audio buffer is fully finished now
                // The effect at line 1610 will automatically read the question when currentIndex changes
                setCurrentIndex(nextIdx);
                setRevealed(false);
                setFeedback(null);
                // In single-player mode, keep lastWrongLetter visible until next question finishes speaking
                // This gives the player a chance to override if they realize their answer was correct
                // The lastWrongLetter will be cleared when questionRead becomes true (via effect)
              }
            }, SINGLE_AUDIO ? getPauseMs("afterFeedback") : 200); // Small buffer after speakWithCallback's minimum duration
          } else {
            // Multiplayer with multiple players remaining: end the turn
            if (nextIdx !== -1) setCurrentIndex(nextIdx);
            endTurn("");
          }
        });
      }, 120);
    });
  }

  // Override a wrong answer to correct (when speech recognizer made a mistake)
  function overrideToCorrect() {
    if (!lastWrongLetter) return;
    
    const letter = lastWrongLetter;
    
    // Use refs to get current values (avoids stale closures)
    const status = statusByLetterRef.current;
    const currentSession = sessionRef.current;
    const isSinglePlayer = !currentSession || currentSession.players.length <= 1;
    
    // Get the index of the letter that was marked wrong (not the current index,
    // which may have already been moved forward in markWrong for multiplayer)
    const wrongLetterIdx = letters.indexOf(letter);
    if (wrongLetterIdx === -1) return; // Safety check
    
    // Update status to correct
    const statusAfter = { ...status, [letter]: "correct" as LetterStatus };
    setStatusByLetter((prev) => {
      const next = { ...prev };
      next[letter] = "correct";
      return next;
    });
    
    // Trigger particle animation
    setRecentlyCorrectLetter(letter);
    setTimeout(() => setRecentlyCorrectLetter(null), 1200);
    
    // Clear the override state
    setLastWrongLetter(null);

    // It wasn't really a miss, so don't let that face end up in the photo.
    const faces = activePlayerIdRef.current ? wrongFacesRef.current.get(activePlayerIdRef.current) : undefined;
    if (faces) {
      faces.frames.filter((f) => f.letter === letter).forEach((f) => releaseFrame(f.frame));
      faces.frames = faces.frames.filter((f) => f.letter !== letter);
    }
    
    // Clear feedback and revealed states
    setFeedback(null);
    setRevealed(false);
    setTurnMessage("");
    
    // In single-player mode during gameplay, the next question is already being read
    // Don't play sounds or speak to avoid interfering with the current question
    if (isSinglePlayer && phaseRef.current === "playing") {
      // Just update the status silently - the game continues with the current question
      return;
    }
    
    // In multiplayer mode (during "ended" phase), we need to resume the turn
    // Stop any current speaking and clear feedback timer
    stopSpeaking();
    if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
    
    // Play the correct sound, then speak "Sí"
    void ensureSfxReady().then(() => {
      playSfx("correct");
      window.setTimeout(() => {
        speakWithCallback("Sí", () => {
          // no-op
        });
      }, 120);
    });
    
    // Pause so "Sí" + sound are fully perceivable before next question starts.
    feedbackTimerRef.current = window.setTimeout(() => {
      // Check if there are more questions to answer
      if (!anyUnresolved(statusAfter, letters)) {
        // No more questions - end the turn
        finishRing(statusAfter, wrongLetterIdx);
        return;
      }
      
      // Find the next unresolved question starting from the letter that was just corrected
      const nextIdx = nextUnresolvedIndex(letters, statusAfter, wrongLetterIdx);
      if (nextIdx === -1) {
        // No next question found - end the turn
        finishRing(statusAfter, wrongLetterIdx);
        return;
      }
      
      // Resume the turn: continue playing with the next question
      setPhase("playing");
      setCurrentIndex(nextIdx);
    }, 650);
  }

  function submitAnswer(spokenOverride?: string) {
    if (phaseRef.current !== "playing") return;
    const spoken = (spokenOverride ?? answerText).trim();
    if (!spoken) return;

    // Use ref to get the CURRENT answer (avoids stale closure when recognizer persists across questions)
    const expectedAnswer = currentQARef.current.answer;
    
    // markCorrect/markWrong will handle disarming the mic
    if (isAnswerCorrect(spoken, expectedAnswer)) {
      // Heard, not typed: a TV doesn't know the answer, so that was the player.
      if (spokenOverride !== undefined) roomGate?.confirmVoice();
      markCorrect();
    } else {
      markWrong();
    }
  }

  // Keep submitAnswerRef updated so callbacks always use the latest version
  submitAnswerRef.current = submitAnswer;

  // Note: We don't auto-cancel speech on phase changes because mobile browsers can
  // cancel "No" immediately when ending a turn. We explicitly cancel in the handlers
  // that need it (e.g. Pasalacabra, timeout).

  return (
    <div className="app">
      <div className="backgroundDecoration" aria-hidden="true">
        <span className="goat goat1"><CabraIcon pose="happy" /></span>
        <span className="goat goat2"><CabraIcon pose="jump" /></span>
        <span className="goat goat3"><CabraIcon pose="graze" /></span>
        <span className="goat goat4"><CabraIcon pose="rear" /></span>
        <span className="goat goat5"><CabraIcon pose="flip" /></span>
        <span className="goat goat6"><CabraIcon pose="scratch" /></span>
        <span className="goat goat7"><CabraIcon pose="headbutt" /></span>
        <span className="goat goat8"><CabraIcon pose="stretch" /></span>
      </div>
      {FAKE_STT && screen === "game" ? <FakeSttPanel answer={currentQA.answer} /> : null}
      {/* Confetti goats when game ends */}
      {confettiGoats.map((goat) => (
        <img
          key={goat.id}
          className="goatConfetti"
          src={stillDataUrl(goat.pose)}
          alt=""
          style={{
            left: `${goat.left}%`,
            animationDelay: `${goat.delay}s`,
          }}
          aria-hidden="true"
        />
      ))}

      {celebration ? (
        <Celebration
          letters={letters}
          index={celebration.index}
          cameraRef={videoRef}
          getAudioCtx={peekAudioCtx}
          footer={{ dateText: formatDateLongES(new Date()), numberText: `No. ${getDailyGameNo(new Date())}` }}
          onPhoto={keepWinnerPhoto}
          onShare={() => void shareSnapshot(playerSnapshots.find((s) => s.playerId === celebration.playerId))}
          onClose={closeCelebration}
        />
      ) : null}

      {/* Snapshot slideshow overlay when game ends */}
      {slideshowActive && playerSnapshots.length > 0 && (() => {
        // Calculate winner(s) from snapshots
        const maxCorrect = Math.max(...playerSnapshots.map(s => s.correctCount));
        const topPlayers = playerSnapshots.filter(s => s.correctCount === maxCorrect);
        const minWrong = Math.min(...topPlayers.map(s => s.wrongCount));
        const winnerIds = new Set(
          topPlayers.filter(s => s.wrongCount === minWrong).map(s => s.playerId)
        );
        
        return (
          <div className="slideshowOverlay">
            <button 
              className="slideshowCloseBtn" 
              onClick={closeSlideshow}
              aria-label="Cerrar presentación"
              style={{ position: "absolute", top: 20, right: 20, zIndex: 10 }}
            >
              ✕
            </button>
            <div className="slideshowContent">
              {playerSnapshots.map((snapshot, idx) => {
                const isWinner = winnerIds.has(snapshot.playerId);
                return (
                  <div
                    key={snapshot.playerId}
                    data-slide-id={snapshot.playerId}
                    className={`slideshowSlide ${idx === slideshowIndex ? "slideshowSlideActive" : ""}`}
                  >
                    <img
                      src={snapshot.blobUrl}
                      alt={`Snapshot de ${snapshot.playerName}`}
                      className="slideshowImage"
                      onError={(e) => {
                        console.error("Failed to load snapshot image:", snapshot.playerName, snapshot.blobUrl);
                        (e.target as HTMLImageElement).style.display = "none";
                      }}
                      onLoad={() => {
                        console.log("Snapshot image loaded:", snapshot.playerName);
                      }}
                    />
                    <div className="slideshowCaption">
                      {playerSnapshots.length > 1 && isWinner && (
                        <div className="slideshowWinnerBadge">🏆 ¡Ganador!</div>
                      )}
                      {playerSnapshots.length > 1 ? (
                        <div className="slideshowPlayerName">{snapshot.playerName}</div>
                      ) : null}
                      <div className="slideshowScore">
                        <span className="slideshowCorrect">✓ {snapshot.correctCount}</span>
                        <span className="slideshowWrong">✗ {snapshot.wrongCount}</span>
                      </div>
                    </div>
                  </div>
                );
              })}
              {playerSnapshots.length > 1 ? (
                <div className="slideshowProgress">
                  {playerSnapshots.map((_, idx) => (
                    <div
                      key={idx}
                      className={`slideshowDot ${idx === slideshowIndex ? "slideshowDotActive" : ""} ${idx < slideshowIndex ? "slideshowDotPast" : ""}`}
                    />
                  ))}
                </div>
              ) : null}
            </div>
            
            {/* Share and Download buttons - below slideshow content */}
            <div style={{ 
              marginTop: 120,
              display: "flex",
              justifyContent: "center",
              gap: 16,
              width: "100%",
              flexWrap: "wrap"
            }}>
              {/* Single player: share/download snapshot image directly (no video recording) */}
              {session && session.players.length === 1 ? (
                <>
                  <button className="slideshowShareBtn" onClick={() => void shareSnapshot(playerSnapshots[0])}>
                    📤 Compartir
                  </button>
                  <button
                    className="slideshowShareBtn"
                    onClick={() => setShowAnswers(prev => !prev)}
                    style={{
                      background: showAnswers
                        ? "linear-gradient(135deg, #f59e0b 0%, #d97706 100%)"
                        : "linear-gradient(135deg, #22c55e 0%, #16a34a 100%)",
                      boxShadow: showAnswers
                        ? "0 6px 25px rgba(245, 158, 11, 0.5)"
                        : "0 6px 25px rgba(34, 197, 94, 0.5)",
                    }}
                  >
                    {showAnswers ? "🔼 Ocultar Respuestas" : "📋 Mostrar Respuestas"}
                  </button>
                  <button
                    className="slideshowShareBtn"
                    onClick={() => {
                      closeSlideshow();
                      openStats();
                    }}
                    style={{
                      background: "linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)",
                      boxShadow: "0 6px 25px rgba(99, 102, 241, 0.5)",
                    }}
                  >
                    Tus Estadísticas
                  </button>
                </>
              ) : (
                /* Multiplayer: video recording flow */
                isRecording ? (
                  <div style={{ color: "white", padding: "14px 28px" }}>🔴 Grabando...</div>
                ) : recording ? (
                  <>
                    <button className="slideshowShareBtn" onClick={shareRecording}>
                      📤 Compartir fotos
                    </button>
                    <button
                      className="slideshowShareBtn"
                      onClick={downloadVideo}
                      style={{
                        background: "linear-gradient(135deg, #22c55e 0%, #16a34a 100%)",
                        boxShadow: "0 6px 25px rgba(34, 197, 94, 0.5)",
                      }}
                    >
                      💾 Descargar fotos
                    </button>
                    <div
                      style={{
                        width: "100%",
                        textAlign: "center",
                        marginTop: 8,
                        fontSize: 13,
                        color: "rgba(255,255,255,0.75)",
                        lineHeight: 1.35,
                      }}
                    >
                      Formato: <strong>{recording.ext.toUpperCase()}</strong>
                      {" "}· {Math.round(recording.blob.size / 1024)} KB
                      <br />
                      En Mac, normalmente funciona mejor <strong>descargando</strong> y adjuntando el archivo (no copiar/pegar).
                    </div>
                  </>
                ) : (
                  <button className="slideshowShareBtn" onClick={grabarYCompartir}>
                    🎥 Grabar y compartir fotos
                  </button>
                )
              )}
            </div>

            {/* Answers panel - shown when "Mostrar Respuestas" is toggled */}
            {showAnswers && session && session.players.length === 1 && playerSnapshots.length > 0 && (
              <div style={{ marginTop: 24, textAlign: "left", width: "100%", maxWidth: 500 }}>
                <div style={{ 
                  maxHeight: "400px", 
                  overflowY: "auto",
                  padding: "12px",
                  background: "#4f8dff",
                  borderRadius: "12px"
                }}>
                  {letters.map((letter, index) => {
                    const qa = qaMap.get(letter);
                    if (!qa) return null;
                    let cleanQuestion = qa.question;
                    const empiezaPattern = new RegExp(`^Empieza por ${qa.letter}:\\s*`, "i");
                    const contienePattern = new RegExp(`^Contiene ${qa.letter}:\\s*`, "i");
                    cleanQuestion = cleanQuestion.replace(empiezaPattern, "").replace(contienePattern, "");
                    const isLast = index === letters.length - 1;
                    return (
                      <div 
                        key={letter}
                        style={{ 
                          marginBottom: isLast ? 0 : 12,
                          paddingBottom: isLast ? 0 : 12,
                          borderBottom: isLast ? "none" : "1px solid rgba(255, 255, 255, 0.2)",
                          fontSize: "14px",
                          color: "var(--text)",
                          lineHeight: "1.5"
                        }}
                      >
                        <strong>{letter}:</strong> {cleanQuestion} → <strong>{qa.answer}</strong>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {/* Android-only microphone permission coaching */}
      {permissionNotice ? (
        <PermissionNotice
          mode={permissionNotice}
          errorName={micErrorName}
          onContinue={() => {
            const retry = pendingStartRef.current;
            pendingStartRef.current = null;
            setPermissionNotice(null);
            // Re-enter the start flow from this tap, so the browser's own prompt
            // still happens inside a user gesture.
            retry?.();
          }}
          onCancel={() => {
            pendingStartRef.current = null;
            setPermissionNotice(null);
          }}
        />
      ) : null}

      {signInOpen ? (
        <div className="center" style={{ position: "absolute", inset: 0, zIndex: 50, background: "var(--letter-default)", paddingTop: 16 }}>
          <div className="backgroundDecoration" aria-hidden="true">
            <span className="goat goat1"><CabraIcon pose="happy" /></span>
            <span className="goat goat3"><CabraIcon pose="graze" /></span>
            <span className="goat goat5"><CabraIcon pose="flip" /></span>
            <span className="goat goat7"><CabraIcon pose="headbutt" /></span>
          </div>
          <SignInSheet
            localGameCount={account.signedIn ? 0 : account.results.length}
            onSignInWithGoogle={account.signInWithGoogle}
            onSignInWithApple={account.signInWithApple}
            onSignInWithEmail={account.signInWithEmail}
            purpose={signInPurpose}
            onSkip={() => {
              setSignInOpen(false);
              setSignInPurpose("stats");
              setPendingCustomGame(false);
            }}
          />
        </div>
      ) : null}

      {statsOpen ? (
        <div className="center" style={{ position: "absolute", inset: 0, zIndex: 45, background: "var(--letter-default)", paddingTop: 16 }}>
          <div className="backgroundDecoration" aria-hidden="true">
            <span className="goat goat1"><CabraIcon pose="happy" /></span>
            <span className="goat goat3"><CabraIcon pose="graze" /></span>
            <span className="goat goat5"><CabraIcon pose="flip" /></span>
            <span className="goat goat7"><CabraIcon pose="headbutt" /></span>
          </div>
          <StatsSheet
            result={todayResult}
            stats={stats}
            gameNo={todayGameNo}
            dateLabel={formatDateLongES(new Date())}
            signedIn={account.signedIn}
            accountsEnabled={account.accountsEnabled}
            justSignedOut={account.justSignedOut}
            onClose={() => setStatsOpen(false)}
            onOpenProfile={() => {
              setStatsOpen(false);
              setScreen("profile");
            }}
            onOpenArchive={() => {
              setStatsOpen(false);
              setScreen("archive");
            }}
            onSignIn={() => {
              setStatsOpen(false);
              setSignInOpen(true);
            }}
          />
        </div>
      ) : null}

      {screen === "home" ? (
        <HomePage
          // Remount on a new day so its "No. N · fecha" follows the clock.
          key={todayGameNo}
          onPlayGroup={openCustomGame}
          customNeedsAccount={customNeedsAccount}
          onPlay={startDailyGame}
          onOpenStats={openStats}
          onHowToPlay={() => {
            // TODO: Show how to play modal/drawer
            console.log("Como Jugar");
          }}
          onAbout={() => {
            // TODO: Show about modal/drawer
            console.log("About");
          }}
        />
      ) : screen === "profile" ? (
        <div className="center">
          <ProfilePage
            displayName={account.displayName}
            email={account.email}
            memberSince={
              account.profile?.createdAt
                ? new Intl.DateTimeFormat("es-ES", { month: "long", year: "numeric" }).format(new Date(account.profile.createdAt))
                : null
            }
            stats={stats}
            loading={account.resultsLoading}
            isSubscriber={account.isSubscriber}
            signedIn={account.signedIn}
            accountsEnabled={account.accountsEnabled}
            migratedCount={account.justMigrated}
            justSignedOut={account.justSignedOut}
            onBack={() => setScreen("home")}
            onOpenArchive={() => setScreen("archive")}
            onSignIn={() => setSignInOpen(true)}
            onSignOut={async () => {
              await account.signOut();
              setScreen("home");
            }}
          />
        </div>
      ) : screen === "archive" ? (
        <div className="center">
          <ArchivePage
            todayGameNo={todayGameNo}
            results={account.results}
            signedIn={account.signedIn}
            accountsEnabled={account.accountsEnabled}
            isSubscriber={account.isSubscriber}
            playableGames={playableGames}
            notice={subscribeNotice}
            onBack={() => setScreen(account.signedIn ? "profile" : "home")}
            onPlayGame={handlePlayGame}
            onSubscribe={() => void handleSubscribe()}
            onSignIn={() => setSignInOpen(true)}
          />
        </div>
      ) : (
        <div className="overlay">
          <div className="topBar">
            {screen === "game" ? (
              <>
                {session && session.players.length > 1 ? (
                  <div className="playerTag">{currentPlayerLabel}</div>
                ) : (
                  <div />
                )}
                <div className="timerBig">{formatTime(timeLeft)}</div>
                <VolumeControl onPreview={previewVolume} />
                {/* Pinned under the clock: the controls below the ring can sit off-screen. */}
                {speechSlow &&
                sttSupported &&
                !micPaused &&
                ((phase === "idle" && isListening && !shownMicFailure && audioGate === "ok") || phase === "playing") ? (
                  <div className="speechSlowBanner" role="status">
                    🐢 <strong>Tu conexión va lenta:</strong>{" "}
                    {phase === "playing" ? "la cabra te oye con retraso." : "puede que la cabra tarde en oírte."} Prueba
                    con otra WiFi o con datos móviles.
                  </div>
                ) : null}
              </>
            ) : (
              <div className="setupTopTitle"></div>
            )}
          </div>

          {screen === "setup" && !customNeedsAccount ? (
            <GameDetails
              setupPlayerCount={setupPlayerCount}
              setSetupPlayerCount={setSetupPlayerCount}
              difficultyMode={difficultyMode}
              setDifficultyMode={setDifficultyMode}
              setupPlayers={setupPlayers}
              setSetupPlayers={setSetupPlayers}
              selectedTopics={selectedTopics}
              setSelectedTopics={setSelectedTopics}
              topicSelectionError={topicSelectionError}
              setTopicSelectionError={setTopicSelectionError}
              testMode={testMode}
              setTestMode={setTestMode}
              sttPreflightChecking={sttPreflightChecking}
              sttError={sttError}
              onStart={startFromSetup}
              onBack={() => setScreen("home")}
            />
          ) : (
<div className="center">
          {/* Hidden canvas for video recording */}
          <canvas
            ref={canvasRef}
            width={800}
            height={800}
            style={{
              position: "fixed",
              left: "-99999px",
              top: 0,
              width: 800,
              height: 800,
              opacity: 0,
              pointerEvents: "none",
            }}
          />
          
          <div className="ringAndControls">
            <div className="ringWrap">
              <video
                ref={videoRef}
                className="cameraInRing"
                muted
                playsInline
                autoPlay
                style={{ display: hasCameraStream ? "block" : "none" }}
              />
              {!hasCameraStream && (
                <img
                  src={cabraImage}
                  alt="Cabra"
                  className="cameraInRing"
                  style={{ 
                    objectFit: "contain", 
                    width: "25%", 
                    height: "25%",
                    clipPath: "none",
                    borderRadius: "0",
                    transform: "translate(-50%, -50%)",
                    position: "absolute",
                    zIndex: 1
                  }}
                />
              )}
              <LetterRing 
                letters={letters} 
                statusByLetter={statusByLetter}
                recentlyCorrect={recentlyCorrectLetter}
                currentIndex={currentIndex}
                phase={phase}
                gameOver={gameOver}
                timeLeft={timeLeft}
                getAudioCtx={celebration ? noAudio : peekAudioCtx}
              />
            </div>

              <div className="controls">
              {micAsleep && gameWaiting ? (
                  <div className="micStatus micPause" role="status">
                    <div className="micStatusTitle">😴 La cabra se ha dormido</div>
                    <div className="micStatusBody">
                      Llevas un rato sin jugar y hemos apagado el micrófono. Tu partida sigue aquí.
                    </div>
                    <button className="btnPrimary micStatusAction" onClick={wakeMic}>
                      Despertar a la cabra
                    </button>
                  </div>
              ) : phase === "idle" ? (
                  <>
                    <button
                      className="btnPrimary"
                      onClick={startTurn}
                      disabled={timeLeft <= 0 || !isListening || audioGate !== "ok"}
                    >
                      {audioGate === "loading" || audioGate === "slow"
                        ? `Cargando preguntas… ${audioPct}%`
                        : !isListening && !shownMicFailure && timeLeft > 0
                          ? "Conectando…"
                          : "Empezar"}
                    </button>
                    {shownMicFailure && !isListening ? (
                      <MicStatus
                        failure={shownMicFailure}
                        onRetry={retryMic}
                        onShowAndroidHelp={() => setPermissionNotice("blocked")}
                      />
                    ) : audioGate === "slow" || audioGate === "failed" ? (
                      <div className="micStatus" role="status">
                        <div className="micStatusTitle">
                          {audioGate === "slow" ? "🐢 Tu conexión va lenta" : "⚠️ No pudimos descargar las preguntas"}
                        </div>
                        <div className="micStatusBody">
                          {audioGate === "slow"
                            ? "Las preguntas están tardando en descargarse. Con esta señal puede que no oigas las pistas o que el juego tarde en oírte. Prueba con otra WiFi o con datos móviles."
                            : "Tu conexión no es lo bastante buena ahora mismo y algunas pistas no se oirían. Prueba con otra WiFi o con datos móviles."}
                        </div>
                        {audioGate === "failed" && (
                          <button className="btnPrimary micStatusAction" onClick={retryAudioPreload}>
                            Reintentar
                          </button>
                        )}
                        <button className="btnGhost micStatusAction" onClick={startWithoutAllAudio}>
                          Empezar igualmente
                        </button>
                      </div>
                    ) : null}
                  </>
              ) : phase === "playing" && micPaused ? (
                  <div className="micStatus micPause" role="status">
                    {isListening ? (
                      <>
                        <div className="micStatusTitle">✅ Ya funciona el micrófono!</div>
                        <div className="micStatusBody">El contador esta en pausa. Pulsa Reanudar para continuar la partida.</div>
                        <button className="btnPrimary micStatusAction" onClick={resumeAfterMicDrop}>
                          Reanudar
                        </button>
                      </>
                    ) : (
                      <>
                        <div className="micStatusTitle">⏸️ Juego en pausa</div>
                        <div className="micStatusBody">
                          {typeof navigator !== "undefined" && !navigator.onLine
                            ? "Te has quedado sin conexión. "
                            : "Hemos perdido el reconocimiento de voz. "}
                          El contador está en pausa mientras reconectamos la señal…
                        </div>
                        <button className="btnGhost micStatusAction" onClick={retryMic}>
                          Reintentar ahora
                        </button>
                      </>
                    )}
                  </div>
              ) : phase === "playing" ? (
                  <>
                    {/* Override button for single-player mode - stays visible until next question finishes */}
                    {lastWrongLetter && session && session.players.length === 1 && (
                      <button 
                        className="btnOutline" 
                        type="button" 
                        onClick={overrideToCorrect}
                        style={{ marginBottom: 12 }}
                      >
                        Oye! La respuesta era correcta
                      </button>
                    )}
                    <button 
                      className="btnPrimary" 
                      onClick={handlePasalacabra} 
                      disabled={!(hasCompletedFirstRound && earlySkipAllowed) && !questionRead}
                    >
                      Pasalacabra
                    </button>
                  </>
              ) : null}

                <div className="revealSlot">
                  {phase === "playing" ? (
                    <>
                      <input
                        className="answerInput"
                        value={answerText}
                        placeholder={
                          sttSupported
                            ? isListening && questionRead
                              ? "Escuchando…"
                              : ""
                            : "Tu navegador no soporta reconocimiento de voz: prueba a usar otro buscador"
                        }
                        readOnly={sttSupported}
                        onChange={
                          sttSupported
                            ? undefined
                            : (e) => {
                                userEditedAnswerRef.current = true;
                                setAnswerText(e.target.value);
                              }
                        }
                        onKeyDown={(e) => {
                          if (e.key !== "Enter") return;
                          e.preventDefault();
                          submitAnswer();
                        }}
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        inputMode="text"
                      />
                      {sttError ? (
                        <div className="answerReveal" style={{ marginTop: 6 }}>
                          Aviso: {sttError}
                        </div>
                      ) : null}
                      {!sttError ? (
                        <div className="answerReveal" style={{ marginTop: 6 }}>
                          {sttSupported ? (isListening && questionRead ? "Escuchando…" : "Micrófono listo") : "Intenta jugar con otro navegador"}
                        </div>
                      ) : null}
                      {feedback === "wrong" || revealed ? (
                        <div className="answerReveal answerRevealBig" style={{ marginTop: 8 }}>
                          Respuesta: <strong>{currentQA.answer}</strong>
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>

                {phase === "ended" && (
                  <>
                    {turnMessage ? (
                      <div className="answerReveal" style={{ marginTop: 2 }}>
                        <strong>
                          {turnMessage.split("🐐").map((part, i) => (
                            <span key={i}>
                              {i > 0 && <CabraIcon pose="king" size="1.4em" />}
                              {part}
                            </span>
                          ))}
                        </strong>
                      </div>
                    ) : null}
                  {gameOver && session ? (
                    (() => {
                      const { winners, allScores } = determineWinners(session, playerStates);
                      const isTie = winners.length > 1;
                      const isSinglePlayer = session.players.length === 1;
                      
                      return (
                        <div className="gameOverResults" style={{ marginTop: 8 }}>
                          {!isSinglePlayer ? (
                            <>
                              <div className="answerReveal answerRevealBig" style={{ marginBottom: 12 }}>
                                <strong>🎮 Fin del juego!</strong>
                              </div>

                              <div className="winnerAnnouncement" style={{ marginBottom: 16 }}>
                                {isTie ? (
                                  <div className="answerReveal answerRevealBig">
                                    🏆 ¡Empate! Ganadores: {winners.map(w => w.player.name).join(" y ")}
                                  </div>
                                ) : (
                                  <div className="answerReveal answerRevealBig">
                                    🏆 ¡Ganador: {winners[0].player.name}!
                                  </div>
                                )}
                              </div>

                              <div className="scoresTable" style={{ textAlign: "left" }}>
                                {allScores.map((s, i) => (
                                  <div
                                    key={s.player.id}
                                    className="answerReveal"
                                    style={{
                                      marginBottom: 4,
                                      fontWeight: winners.some(w => w.player.id === s.player.id) ? "bold" : "normal"
                                    }}
                                  >
                                    {i + 1}. {s.player.name}: {s.correct} ✓ / {s.wrong} ✗
                                  </div>
                                ))}
                              </div>
                            </>
                          ) : null}

                          {playerSnapshots.length > 0 && (
                            <button
                              className="btnOutline"
                              type="button"
                              onClick={replaySlideshow}
                              style={{ marginTop: isSinglePlayer ? 8 : 20, width: "100%" }}
                            >
                              📸 Resultados
                            </button>
                          )}

                          {isDailyGame && (
                            <button
                              className="btnPrimary"
                              type="button"
                              onClick={openStats}
                              style={{ marginTop: 12, width: "100%", borderRadius: 9999, padding: 14, fontWeight: 600, border: "none", cursor: "pointer" }}
                            >
                              Tus estadísticas
                            </button>
                          )}

                        </div>
                      );
                    })()
                  ) : gameOver ? (
                    <div className="answerReveal answerRevealBig" style={{ marginTop: 2 }}>
                      <strong>{gameOverMessage || "Fin del juego."}</strong>
                    </div>
                  ) : (
                    <>
                      <button className="btnPrimary" type="button" onClick={startNextPlayerTurn}>
                        {nextPlayerButtonLabel}
                      </button>
                      {lastWrongLetter && (
                        <button 
                          className="btnOutline" 
                          type="button" 
                          onClick={overrideToCorrect}
                          style={{ marginTop: 12 }}
                        >
                          Oye! La respuesta era correcta
                        </button>
                      )}
                    </>
                  )}
                  </>
                )}
              </div>
            </div>
          </div>
          )}
        </div>
      )}
    </div>
  );
}
