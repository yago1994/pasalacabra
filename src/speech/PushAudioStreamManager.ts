/**
 * PushAudioStreamManager - Manages audio capture and gating for Azure STT.
 * 
 * Key features:
 * - Uses PushAudioInputStream for gated audio delivery to Azure
 * - Captures mic via AudioWorklet (with ScriptProcessorNode fallback)
 * - Gates audio during TTS playback (sends silence)
 * - Optional volume threshold filtering
 * - Mobile hardening (AudioContext resume on visibility change)
 */

import * as sdk from "microsoft-cognitiveservices-speech-sdk";
import { MIC_CONSTRAINTS, RAW_MIC } from "../platform/micMode";
import { createMicBoost } from "./micBoost";
import type { RoomGate } from "./roomGate";

// Azure Speech SDK expects 16kHz mono 16-bit PCM
const AZURE_SAMPLE_RATE = 16000;
const AZURE_CHANNELS = 1;
const AZURE_BITS_PER_SAMPLE = 16;

// Volume gating defaults
const DEFAULT_VOLUME_THRESHOLD_DB = -45;
const DEFAULT_HANGOVER_MS = 300;

// Without echo cancellation the mic still hears the end of the question (output
// delay, plus the room) when the gate opens: skip that much.
const RAW_MIC_ECHO_TAIL_MS = 150;

// The room gate opens a moment into a word, and words often start softly: it
// then sends this much of what came just before.
const PRE_ROLL_MS = 300;

export interface PushAudioStreamManagerOptions {
  /** Volume threshold in dBFS. Audio below this is treated as silence. Default: -45 */
  volumeThresholdDb?: number;
  /** Time in ms to keep sending audio after volume drops below threshold. Default: 300 */
  hangoverMs?: number;
  /** Enable debug logging */
  debug?: boolean;
  /** Existing MediaStream to reuse (avoids repeated getUserMedia calls).
   * The stream will NOT be stopped when this manager closes. */
  existingStream?: MediaStream;
  /**
   * Capture in this context instead of a new one, and leave it open on close().
   * Single-audio mode keeps one context for the whole game: a recognizer restart
   * must not cut off the question playing through it.
   */
  audioContext?: AudioContext;
  /**
   * Decides what is the player and what is the room, instead of volumeThresholdDb
   * and hangoverMs. Owned by the caller: it outlives this manager.
   */
  roomGate?: RoomGate;
}

/** What the capture pipeline is actually doing, for spotting a mic that "listens" but hears nothing. */
export interface MicHealth {
  /** ms since this capture was set up (a fresh mic needs a moment). */
  msSinceStart: number;
  /** "running" when audio flows; iOS can leave it "suspended" or "interrupted". */
  contextState: string;
  sampleRate: number;
  /** ms since the last audio frame reached us (Infinity before the first). */
  msSinceFrame: number;
  /** ms since a frame that wasn't pure digital silence (Infinity before the first). */
  msSinceSound: number;
  /** The mic track: "live" / "ended", and whether the OS muted it. */
  trackState: string;
  trackMuted: boolean;
  /** ms of audio written to Azure so far: the clock Azure's result offsets count in. */
  pushedMs: number;
  /** When the current (or last) stretch of the player's voice began going to Azure (epoch ms, 0 if none yet). */
  voiceSince: number;
  /** Last frame of the player's voice sent to Azure (epoch ms, 0 if none yet). */
  lastVoiceAt: number;
}

// Real microphones always pick up some noise (around -70 dBFS in a quiet room);
// below this the samples are zeros, i.e. the OS is feeding us silence.
const DIGITAL_SILENCE_DB = -110;

export interface PushAudioStreamBundle {
  /** The PushAudioInputStream to pass to Azure AudioConfig */
  pushStream: sdk.PushAudioInputStream;
  /** The AudioConfig configured with the push stream */
  audioConfig: sdk.AudioConfig;
  /** Open the gate - start sending real audio to Azure */
  openGate: () => void;
  /** Close the gate - send silence to Azure (during TTS) */
  closeGate: () => void;
  /** Check if gate is currently open */
  isGateOpen: () => boolean;
  /** Get current mic volume in dBFS */
  getDb: () => number;
  /** Resume AudioContext (call on user gesture or visibility change) */
  resume: () => Promise<void>;
  /** The context the mic is captured in (?audio=single plays everything through it) */
  audioContext: AudioContext;
  /** Snapshot of the capture pipeline's health */
  health: () => MicHealth;
  /** Clean up all resources */
  close: () => void;
  /** The MediaStream from getUserMedia */
  stream: MediaStream;
}

/**
 * Linear interpolation resampler.
 * Converts audio from one sample rate to another.
 */
function resample(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) {
    return samples;
  }

  const ratio = fromRate / toRate;
  const newLength = Math.round(samples.length / ratio);
  const result = new Float32Array(newLength);

  for (let i = 0; i < newLength; i++) {
    const srcIndex = i * ratio;
    const srcIndexFloor = Math.floor(srcIndex);
    const srcIndexCeil = Math.min(srcIndexFloor + 1, samples.length - 1);
    const t = srcIndex - srcIndexFloor;

    result[i] = samples[srcIndexFloor] * (1 - t) + samples[srcIndexCeil] * t;
  }

  return result;
}

/**
 * Convert float32 samples (-1 to 1) to 16-bit PCM ArrayBuffer.
 */
function floatTo16BitPCM(samples: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);

  for (let i = 0; i < samples.length; i++) {
    // Clamp to [-1, 1]
    const s = Math.max(-1, Math.min(1, samples[i]));
    // Convert to 16-bit signed integer
    const val = s < 0 ? s * 0x8000 : s * 0x7FFF;
    view.setInt16(i * 2, val, true); // little-endian
  }

  return buffer;
}

// Contexts that already loaded the capture worklet.
const workletContexts = new WeakSet<BaseAudioContext>();

/**
 * Creates a PushAudioStreamManager that captures mic audio and gates it for Azure STT.
 * 
 * @param options Configuration options
 * @returns Promise resolving to the manager bundle
 */
export async function createPushAudioStreamManager(
  options: PushAudioStreamManagerOptions = {}
): Promise<PushAudioStreamBundle> {
  const {
    volumeThresholdDb = DEFAULT_VOLUME_THRESHOLD_DB,
    hangoverMs = DEFAULT_HANGOVER_MS,
    debug = false,
    existingStream,
    audioContext: sharedContext,
    roomGate,
  } = options;

  const log = (...args: unknown[]) => {
    if (debug) console.log("[PushAudioStreamManager]", ...args);
  };

  // State
  let gateOpen = false;
  let gateOpenedAt = 0;
  const boost = RAW_MIC ? createMicBoost() : null;
  let preRoll: Float32Array[] = []; // held back by the room gate, at Azure's rate
  let currentDb = -100;
  let lastAboveThresholdAt = 0;
  let closed = false;
  const startedAt = Date.now();
  let lastFrameAt = 0;
  let lastSoundAt = 0;
  let pushedSamples = 0;
  let voiceSince = 0;
  let lastVoiceAt = 0;
  let streamOwned = false; // Track if we created this stream or it was passed in

  // Create Azure PushAudioInputStream
  const format = sdk.AudioStreamFormat.getWaveFormatPCM(
    AZURE_SAMPLE_RATE,
    AZURE_BITS_PER_SAMPLE,
    AZURE_CHANNELS
  );
  const pushStream = sdk.AudioInputStream.createPushStream(format);
  const audioConfig = sdk.AudioConfig.fromStreamInput(pushStream);

  // Get microphone stream - reuse existing if provided and valid
  let stream: MediaStream;
  
  if (existingStream) {
    // Validate that the existing stream is still usable
    const tracks = existingStream.getTracks();
    const hasActiveTrack = tracks.some(track => track.readyState === "live");
    
    if (!hasActiveTrack) {
      log("Existing stream has no active tracks, requesting new stream");
      stream = await navigator.mediaDevices.getUserMedia({
        audio: MIC_CONSTRAINTS,
        video: false,
      });
      streamOwned = true;
      log("Got new microphone stream (existing was inactive)");
    } else {
      stream = existingStream;
      streamOwned = false;
      log("Reusing existing microphone stream");
    }
  } else {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: MIC_CONSTRAINTS,
      video: false,
    });
    streamOwned = true;
    log("Got microphone stream");
  }

  // Create AudioContext (or capture in the caller's)
  const ownsContext = !sharedContext || sharedContext.state === "closed";
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const audioContext = ownsContext ? new AudioCtx() : sharedContext!;
  
  // Resume on user gesture (needed for Safari/mobile)
  const resume = async () => {
    // iOS can also report "interrupted" (after a call, Siri, other audio).
    if (audioContext.state !== "running" && audioContext.state !== "closed") {
      log("Resuming AudioContext");
      await audioContext.resume();
    }
  };

  // iOS "interrupts" the context whenever the page plays a sound or speaks,
  // and resumes it by itself ~1.5 s later. Forcing a resume here fought iOS
  // for the audio session and cut the question off, so only log it; resume()
  // is still called from taps (Empezar/Reanudar) and on returning to the page.
  const onContextState = () => {
    console.log("[mic] audio context:", audioContext.state);
    // ...but once the interruption is over iOS leaves it "suspended", and
    // nothing reaches Azure until something resumes it. That's safe now.
    if (!closed && audioContext.state === "suspended") {
      console.log("[mic] interruption over, resuming");
      void audioContext.resume().catch(() => {});
    }
  };
  audioContext.addEventListener("statechange", onContextState);

  // What iOS does to the mic track is the first thing to look at when audio stops.
  // (Removed on close: the same track is reused by the next recognizer.)
  const micTrack = stream.getAudioTracks()[0];
  const onTrackMute = () => console.log("[mic] track muted by the system");
  const onTrackUnmute = () => {
    console.log("[mic] track unmuted");
    if (!closed && audioContext.state === "suspended") void audioContext.resume().catch(() => {});
  };
  const onTrackEnded = () => console.log("[mic] track ended");
  micTrack?.addEventListener("mute", onTrackMute);
  micTrack?.addEventListener("unmute", onTrackUnmute);
  micTrack?.addEventListener("ended", onTrackEnded);
  console.log("[mic] capture ready", { sampleRate: audioContext.sampleRate, context: audioContext.state, reused: !streamOwned });

  // Get the native sample rate
  const nativeSampleRate = audioContext.sampleRate;
  log("Native sample rate:", nativeSampleRate, "Azure sample rate:", AZURE_SAMPLE_RATE);

  // Create source from mic stream
  const source = audioContext.createMediaStreamSource(stream);

  // Track the processor node for cleanup
  let workletNode: AudioWorkletNode | null = null;
  let scriptNode: ScriptProcessorNode | null = null;

  /**
   * Process audio samples: resample, convert to PCM, gate, and push to Azure.
   */
  const processAudio = (samples: Float32Array, sampleRate: number, frameDb: number) => {
    if (closed) return;

    const frameAt = Date.now();
    const hearing = gateOpen && (!boost || frameAt - gateOpenedAt >= RAW_MIC_ECHO_TAIL_MS);
    let loudEnough = frameDb >= volumeThresholdDb;
    let isVoice = loudEnough;
    if (boost) {
      const heard = boost.listen(samples, sampleRate);
      frameDb = heard.db;
      loudEnough = heard.send;
      isVoice = heard.voice;
      if (hearing) samples = boost.apply(samples, sampleRate);
    } else if (roomGate) {
      const heard = roomGate.process(samples, sampleRate);
      frameDb = heard.db;
      loudEnough = heard.send;
      isVoice = heard.voice;
    }
    lastFrameAt = frameAt;
    if (frameDb > DIGITAL_SILENCE_DB) lastSoundAt = frameAt;

    // Update current dB (smoothed a bit)
    currentDb = currentDb * 0.3 + frameDb * 0.7;

    // Resample to Azure's expected rate
    const resampled = resample(samples, sampleRate, AZURE_SAMPLE_RATE);

    // Apply gating logic
    let shouldSendRealAudio = false;

    if (hearing) {
      // Check volume threshold
      const now = Date.now();
      if (isVoice) {
        // A new stretch of voice once the previous one has been quiet past the hangover.
        if (!voiceSince || now - lastVoiceAt > hangoverMs) voiceSince = now;
        lastVoiceAt = now;
      }
      if (loudEnough) {
        lastAboveThresholdAt = now;
        shouldSendRealAudio = true;
      } else {
        // Hangover: keep sending audio for a bit after volume drops
        // (the room gate has its own, already counted in loudEnough)
        if (!roomGate && now - lastAboveThresholdAt < hangoverMs) {
          shouldSendRealAudio = true;
        }
      }
    }

    if (roomGate && hearing) {
      if (shouldSendRealAudio) {
        for (const block of preRoll) {
          pushedSamples += block.length;
          pushStream.write(floatTo16BitPCM(block));
        }
        preRoll = [];
      } else {
        preRoll.push(resampled);
        let held = preRoll.reduce((sum, block) => sum + block.length, 0);
        while (held > (PRE_ROLL_MS / 1000) * AZURE_SAMPLE_RATE && preRoll.length > 1) held -= preRoll.shift()!.length;
      }
    }

    pushedSamples += resampled.length;

    // Convert to PCM and push
    if (shouldSendRealAudio) {
      const pcm = floatTo16BitPCM(resampled);
      pushStream.write(pcm);
    } else {
      // Send silence (zeros)
      const silenceBuffer = new ArrayBuffer(resampled.length * 2);
      pushStream.write(silenceBuffer);
    }
  };

  // Try AudioWorklet first (modern browsers, lower latency)
  let usingWorklet = false;
  try {
    // Once per context: a reused one already has the processor registered.
    if (!workletContexts.has(audioContext)) {
      await audioContext.audioWorklet.addModule("/audio-worklet-processor.js");
      workletContexts.add(audioContext);
    }
    workletNode = new AudioWorkletNode(audioContext, "audio-capture-processor");
    
    workletNode.port.onmessage = (event) => {
      if (event.data.type === "audio") {
        processAudio(event.data.samples, event.data.sampleRate, event.data.db);
      }
    };

    source.connect(workletNode);
    // Don't connect to destination - we don't want playback
    usingWorklet = true;
    log("Using AudioWorklet for audio capture");
  } catch (err) {
    log("AudioWorklet not available, falling back to ScriptProcessorNode:", err);
  }

  // Fallback to ScriptProcessorNode (deprecated but wider support)
  if (!usingWorklet) {
    const bufferSize = 4096;
    scriptNode = audioContext.createScriptProcessor(bufferSize, 1, 1);

    scriptNode.onaudioprocess = (event) => {
      const inputBuffer = event.inputBuffer;
      const samples = inputBuffer.getChannelData(0);
      
      // Calculate RMS
      let sumSquares = 0;
      for (let i = 0; i < samples.length; i++) {
        sumSquares += samples[i] * samples[i];
      }
      const rms = Math.sqrt(sumSquares / samples.length);
      const db = 20 * Math.log10(Math.max(rms, 1e-10));

      processAudio(new Float32Array(samples), inputBuffer.sampleRate, db);
    };

    source.connect(scriptNode);
    // Must connect to destination for ScriptProcessorNode to fire (Safari quirk)
    // We'll use a gain node set to 0 to mute output
    const muteGain = audioContext.createGain();
    muteGain.gain.value = 0;
    scriptNode.connect(muteGain);
    muteGain.connect(audioContext.destination);
    
    log("Using ScriptProcessorNode for audio capture (fallback)");
  }

  // Mobile hardening: handle visibility changes
  const handleVisibilityChange = () => {
    if (document.visibilityState === "visible" && !closed) {
      log("Page became visible, resuming AudioContext");
      void resume();
    }
  };
  document.addEventListener("visibilitychange", handleVisibilityChange);

  // Also handle page show (back-forward cache)
  const handlePageShow = (event: PageTransitionEvent) => {
    if (event.persisted && !closed) {
      log("Page restored from bfcache, resuming AudioContext");
      void resume();
    }
  };
  window.addEventListener("pageshow", handlePageShow);

  // Cleanup function
  const close = () => {
    if (closed) return;
    closed = true;
    log("Closing PushAudioStreamManager", { streamOwned });

    document.removeEventListener("visibilitychange", handleVisibilityChange);
    window.removeEventListener("pageshow", handlePageShow);
    audioContext.removeEventListener("statechange", onContextState);
    micTrack?.removeEventListener("mute", onTrackMute);
    micTrack?.removeEventListener("unmute", onTrackUnmute);
    micTrack?.removeEventListener("ended", onTrackEnded);

    try {
      source.disconnect();
    } catch { /* ignore */ }

    if (workletNode) {
      try {
        workletNode.disconnect();
        workletNode.port.close();
      } catch { /* ignore */ }
    }

    if (scriptNode) {
      try {
        scriptNode.disconnect();
        scriptNode.onaudioprocess = null;
      } catch { /* ignore */ }
    }

    if (ownsContext) {
      audioContext.close().catch(() => {});
    }

    // Only stop stream tracks if we created the stream (not if it was passed in)
    if (streamOwned) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch { /* ignore */ }
      }
    }

    try {
      pushStream.close();
    } catch { /* ignore */ }
  };

  // Start with gate closed (silence)
  log("PushAudioStreamManager ready, gate is closed");

  return {
    pushStream,
    audioConfig,
    openGate: () => {
      if (!gateOpen) {
        log("Opening gate");
        gateOpen = true;
        gateOpenedAt = Date.now();
        boost?.reset();
        preRoll = [];
        roomGate?.listen();
        lastAboveThresholdAt = Date.now(); // Prevent immediate silence due to hangover
      }
    },
    closeGate: () => {
      if (gateOpen) {
        log("Closing gate");
        gateOpen = false;
      }
    },
    isGateOpen: () => gateOpen,
    getDb: () => currentDb,
    audioContext,
    health: () => {
      const now = Date.now();
      const track = stream.getAudioTracks()[0];
      return {
        msSinceStart: now - startedAt,
        contextState: audioContext.state,
        sampleRate: audioContext.sampleRate,
        msSinceFrame: lastFrameAt ? now - lastFrameAt : Infinity,
        msSinceSound: lastSoundAt ? now - lastSoundAt : Infinity,
        trackState: track?.readyState ?? "none",
        trackMuted: track?.muted ?? false,
        pushedMs: (pushedSamples / AZURE_SAMPLE_RATE) * 1000,
        voiceSince,
        lastVoiceAt,
      };
    },
    resume,
    close,
    stream,
  };
}
