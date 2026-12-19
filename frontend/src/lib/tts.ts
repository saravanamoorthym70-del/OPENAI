import { create } from 'zustand';
import { synthesizeSpeech, fetchTtsHealth } from './api';
import { toSpeakableText } from './message-text';
import { startSpeechSynthesisKeepAlive } from './commandPipeline';

export type TtsState = 'idle' | 'loading' | 'speaking';

/**
 * Voice output is a single shared resource: one utterance at a time, for the
 * whole app. The state lives in one store rather than per component, because a
 * per-component hook would give every message its own audio element -- two
 * replies would then talk over each other, and autoplay would make that the
 * normal case rather than the exception.
 */
interface TtsStore {
  state: TtsState;
  /** id of the message currently loading or speaking, if any. */
  speakingId: string | null;
  error: string | null;
  /** Message whose read-aloud attempt failed, if any. */
  errorId: string | null;
  /** null until the health probe has answered. */
  available: boolean | null;
  /** Last message spoken by autoplay, so a re-render never repeats it. */
  autoSpokenId: string | null;
  speak: (id: string, text: string) => Promise<void>;
  stop: () => void;
  ensureHealth: () => Promise<void>;
  markAutoSpoken: (id: string) => void;
}

// Playback handles are not render state -- keeping them out of the store avoids
// re-rendering every subscriber when an audio element is swapped.
let audio: HTMLAudioElement | null = null;
let objectUrl: string | null = null;
let controller: AbortController | null = null;
let stopKeepAlive: (() => void) | null = null;
let backendMode: 'server' | 'browser' = 'server';
let token = 0;
let healthProbe: Promise<void> | null = null;

function hasBrowserSpeechSynthesis(): boolean {
  return (
    typeof window !== 'undefined'
    && typeof window.speechSynthesis !== 'undefined'
    && typeof SpeechSynthesisUtterance !== 'undefined'
  );
}

/** Linux Speech Dispatcher / eSpeak voices run far faster than natural speech at rate >= 1.0. */
export function isFastSynthVoice(voice: Pick<SpeechSynthesisVoice, 'name' | 'voiceURI'> | null | undefined): boolean {
  if (!voice) return false;
  return /espeak|speech[-_\s]?dispatcher|festival|flite/i.test(`${voice.name || ''} ${voice.voiceURI || ''}`);
}

/** Clamp requested speaking rate and gently slow down robotic Linux synths for intelligibility. */
export function computeSafeSpeechRate(
  requestedRate: number,
  voice?: Pick<SpeechSynthesisVoice, 'name' | 'voiceURI'> | null,
): number {
  const base = Number.isFinite(requestedRate) ? requestedRate : 0.88;
  const scaled = isFastSynthVoice(voice) ? base * 0.72 : base;
  return Math.max(0.5, Math.min(1.5, Math.round(scaled * 100) / 100));
}

/** Only a stream ending in the active conversation may trigger autoplay. */
export function shouldAutoplayFinishedReply(
  previousStreamingConversationId: string | null,
  activeId: string | null,
  streamIsActive: boolean,
  lastMessage: { id: string; role: string } | undefined,
  autoSpokenId: string | null,
): boolean {
  return previousStreamingConversationId !== null
    && previousStreamingConversationId === activeId
    && !streamIsActive
    && lastMessage !== undefined
    && lastMessage.role === 'assistant'
    && lastMessage.id !== autoSpokenId;
}

function teardown(): void {
  if (stopKeepAlive) {
    stopKeepAlive();
    stopKeepAlive = null;
  }
  if (hasBrowserSpeechSynthesis()) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      /* ignore */
    }
  }
  if (audio) {
    // Detach first: clearing src re-runs the media load algorithm, which fails
    // on an empty source and dispatches an `error` event. With the handler
    // still attached that surfaces as a bogus "Playback failed" after every
    // successful utterance.
    audio.onended = null;
    audio.onerror = null;
    audio.pause();
    audio.src = '';
    audio = null;
  }
  if (objectUrl) {
    URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  }
  if (controller) {
    controller.abort();
    controller = null;
  }
}

export const useTtsStore = create<TtsStore>((set) => ({
  state: 'idle',
  speakingId: null,
  error: null,
  errorId: null,
  available: null,
  autoSpokenId: null,

  ensureHealth: () => {
    if (healthProbe) return healthProbe;
    healthProbe = fetchTtsHealth()
      .then((health) => {
        if (health.backend === 'browser') {
          backendMode = 'browser';
          const canSpeak = health.available && hasBrowserSpeechSynthesis();
          set({ available: canSpeak });
          if (!canSpeak) healthProbe = null;
          return;
        }
        backendMode = 'server';
        set({ available: health.available });
        if (!health.available) healthProbe = null;
      })
      .catch(() => {
        backendMode = 'server';
        set({ available: false });
        healthProbe = null;
      });
    return healthProbe;
  },

  markAutoSpoken: (id: string) => set({ autoSpokenId: id }),

  speak: async (id: string, text: string) => {
    const trimmed = toSpeakableText(text);
    if (!trimmed) return;

    // Bump before teardown so a synthesis still in flight is both aborted and
    // fenced off by the token, even if the abort loses the race.
    token += 1;
    const mine = token;
    teardown();
    set({ state: 'loading', speakingId: id, error: null, errorId: null });

    if (backendMode === 'browser' && hasBrowserSpeechSynthesis()) {
      try {
        const utterance = new SpeechSynthesisUtterance(trimmed);
        const voices = window.speechSynthesis.getVoices?.() ?? [];
        const chosen = voices.find((v) => /^en/i.test(v.lang) && !isFastSynthVoice(v)) || voices.find((v) => /^en/i.test(v.lang));
        if (chosen) utterance.voice = chosen;
        utterance.rate = computeSafeSpeechRate(0.88, chosen);
        stopKeepAlive = startSpeechSynthesisKeepAlive();
        utterance.onend = () => {
          if (mine !== token) return;
          if (stopKeepAlive) {
            stopKeepAlive();
            stopKeepAlive = null;
          }
          set({ state: 'idle', speakingId: null });
        };
        utterance.onerror = () => {
          if (mine !== token) return;
          if (stopKeepAlive) {
            stopKeepAlive();
            stopKeepAlive = null;
          }
          set({ state: 'idle', speakingId: null });
        };
        window.speechSynthesis.speak(utterance);
        if (mine === token) set({ state: 'speaking', speakingId: id });
      } catch (err) {
        if (mine !== token) return;
        teardown();
        set({
          state: 'idle',
          speakingId: null,
          error: err instanceof Error ? err.message : 'Browser speech synthesis failed',
          errorId: id,
        });
      }
      return;
    }

    const ac = new AbortController();
    controller = ac;

    try {
      const blob = await synthesizeSpeech(trimmed, { signal: ac.signal });
      if (mine !== token) return;

      const url = URL.createObjectURL(blob);
      objectUrl = url;
      const el = new Audio(url);
      audio = el;

      el.onended = () => {
        if (mine !== token) return;
        teardown();
        set({ state: 'idle', speakingId: null });
      };
      el.onerror = () => {
        if (mine !== token) return;
        teardown();
        set({ state: 'idle', speakingId: null, error: 'Playback failed', errorId: id });
      };

      await el.play();
      if (mine === token) set({ state: 'speaking', speakingId: id });
    } catch (err) {
      if (mine !== token) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      teardown();
      set({
        state: 'idle',
        speakingId: null,
        error: err instanceof Error ? err.message : 'Speech synthesis failed',
        errorId: id,
      });
    }
  },

  stop: () => {
    token += 1;
    teardown();
    set({ state: 'idle', speakingId: null, error: null, errorId: null });
  },
}));

/** Test seam: reset module-level playback handles between cases. */
export function __resetTtsForTests(): void {
  teardown();
  token = 0;
  backendMode = 'server';
  healthProbe = null;
  useTtsStore.setState({
    state: 'idle',
    speakingId: null,
    error: null,
    errorId: null,
    available: null,
    autoSpokenId: null,
  });
}
