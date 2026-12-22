export type WakeWordState = 'off' | 'listening_wake' | 'awake' | 'unavailable';

export const WAKE_WORD_FUZZY_RE =
  /\b(?:(?:hey|ok|okay)\s+)?(ultron|ultrons|ultran|altron|alltron|all\s+tron|ul\s+tron|ultra\s+on)\b/i;

export function matchesWakePhrase(text: string): boolean {
  if (typeof text !== 'string' || !text.trim()) return false;
  return WAKE_WORD_FUZZY_RE.test(text);
}

export function stripWakePhrase(text: string): string {
  if (typeof text !== 'string') return '';
  return text
    .trim()
    .replace(new RegExp(`^.*?${WAKE_WORD_FUZZY_RE.source}[\\s,.!?]*`, 'i'), '')
    .trim();
}

export function resolveWakeWordState(input: {
  enabled: boolean;
  awakeUntil: number;
  now?: number;
  phase?: 'idle' | 'listening' | 'thinking' | 'speaking';
  browserSpeechSupported: boolean;
  agentEngineAvailable?: boolean;
}): WakeWordState {
  if (!input.enabled) return 'off';
  const now = input.now ?? Date.now();
  if (now < input.awakeUntil) return 'awake';
  if (input.agentEngineAvailable || input.browserSpeechSupported) {
    return 'listening_wake';
  }
  return 'unavailable';
}

export function playWakeChime(): void {
  if (typeof window === 'undefined') return;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = [587.33, 880]; // D5 -> A5 quick crisp confirmation ping
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.085);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.085);
      gain.gain.exponentialRampToValueAtTime(0.09, now + idx * 0.085 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.085 + 0.14);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.085);
      osc.stop(now + idx * 0.085 + 0.15);
    });
    window.setTimeout(() => {
      void ctx.close().catch(() => undefined);
    }, 500);
  } catch {
    // Ignore autoplay/headless AudioContext restrictions
  }
}
