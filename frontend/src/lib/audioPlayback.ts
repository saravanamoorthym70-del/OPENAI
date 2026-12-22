/**
 * Serialized TTS Playback Controller & Audio Validation Utilities.
 *
 * Enforces a single playback owner across the entire voice HUD so audio chunks:
 * - Always play strictly in order (never overlapping).
 * - Never drop Tamil/Hindi/Unicode sentences (uses Unicode letter/digit checks).
 * - Validate MIME types, byte lengths, and container magic bytes before decoding.
 * - Fence off stale async TTS/audio promises with generation tokens on interrupt.
 * - Apply bounded buffering and dynamic utterance timeouts for long replies.
 */

export type PlaybackState =
  | 'IDLE'
  | 'GENERATING'
  | 'BUFFERING'
  | 'PLAYING'
  | 'PAUSED'
  | 'DRAINING'
  | 'COMPLETED'
  | 'INTERRUPTED'
  | 'FAILED';

export interface AudioValidationResult {
  valid: boolean;
  reason?: string;
  format?: 'wav' | 'mp3' | 'ogg' | 'flac' | 'webm' | 'unknown';
}

export interface SpeechChunkOptions {
  minChars?: number;
  maxChars?: number;
  softClauseChars?: number;
}

/**
 * Unicode-aware check for speakable content.
 * Previously UltronPage used `/[a-z0-9]/i`, which silently dropped pure Tamil
 * (`\u0B80-\u0BFF`) and Hindi (`\u0900-\u097F`) sentences from TTS playback.
 */
export function containsSpeakableText(text: string): boolean {
  if (!text) return false;
  return /[\p{L}\p{N}]/u.test(text);
}

/**
 * Detect whether a blob contains valid audio data before passing it to
 * `AudioContext.decodeAudioData()`, preventing silent crashes on HTML/JSON
 * error responses or truncated payloads.
 */
export async function validateAudioBlob(blob: Blob | null | undefined): Promise<AudioValidationResult> {
  if (!blob) return { valid: false, reason: 'Audio blob is null or undefined.' };
  if (blob.size < 44) {
    return { valid: false, reason: `Audio payload too small (${blob.size} bytes).` };
  }
  const mime = (blob.type || '').toLowerCase();
  if (mime.startsWith('text/') || mime.includes('json') || mime.includes('html') || mime.includes('xml')) {
    return { valid: false, reason: `Unexpected non-audio MIME type: ${mime}` };
  }

  let head: Uint8Array;
  try {
    const slice = blob.slice(0, 16);
    head = new Uint8Array(await slice.arrayBuffer());
  } catch {
    return { valid: false, reason: 'Unable to read audio blob header.' };
  }
  if (head.length < 4) {
    return { valid: false, reason: 'Audio header truncated.' };
  }

  const ascii4 = String.fromCharCode(head[0], head[1], head[2], head[3]);
  if (ascii4 === 'RIFF') return { valid: true, format: 'wav' };
  if (ascii4 === 'OggS') return { valid: true, format: 'ogg' };
  if (ascii4 === 'fLaC') return { valid: true, format: 'flac' };
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    return { valid: true, format: 'webm' };
  }
  if (ascii4.startsWith('ID3') || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) {
    return { valid: true, format: 'mp3' };
  }
  // Trust explicit audio/* MIME types when container magic is valid (e.g. MP4/AAC/M4A).
  if (mime.startsWith('audio/')) {
    return { valid: true, format: 'unknown' };
  }
  return { valid: false, reason: 'Unrecognized audio container signature.' };
}

/**
 * Scales the browser `speechSynthesis` watchdog timeout to the text length and
 * speaking rate so long explanations never get forcibly cut off at 45 seconds.
 */
export function estimateSpeechTimeoutMs(text: string, rate = 0.88): number {
  const safeRate = Math.max(0.5, Math.min(2.0, Number.isFinite(rate) ? rate : 0.88));
  const perCharMs = Math.round(115 / safeRate);
  return Math.max(20_000, Math.min(180_000, text.length * perCharMs + 8_000));
}

/**
 * On Linux Chrome/Chromium + Speech Dispatcher (eSpeak), calling
 * `speechSynthesis.pause(); speechSynthesis.resume();` mid-utterance causes
 * stuttering, skipped words, and premature `onend` events. Only enable the
 * keep-alive nudge when it is actually safe.
 */
export function shouldUseSpeechKeepAlive(
  voice?: Pick<SpeechSynthesisVoice, 'name' | 'voiceURI'> | null,
  platform = typeof navigator !== 'undefined' ? navigator.platform || navigator.userAgent : '',
): boolean {
  const voiceId = `${voice?.name || ''} ${voice?.voiceURI || ''}`;
  if (/espeak|speech[-_\s]?dispatcher|festival|flite/i.test(voiceId)) {
    return false;
  }
  if (/linux/i.test(platform)) {
    return false;
  }
  return true;
}

/**
 * Sentence-aware chunker for non-streaming text replies (announcements,
 * long responses, fallbacks). Preserves Unicode scripts (Tamil, Hindi, English),
 * never splits mid-word, and merges tiny fragments.
 */
export function chunkTextForSpeech(text: string, opts: SpeechChunkOptions = {}): string[] {
  const minChars = opts.minChars ?? 16;
  const maxChars = opts.maxChars ?? 280;
  const softClauseChars = opts.softClauseChars ?? 160;
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];

  const rawSentences = normalized.match(/[^.!?…।]+(?:[.!?…।]+|$)/g) ?? [normalized];
  const merged: string[] = [];

  for (const part of rawSentences) {
    const clean = part.trim();
    if (!clean) continue;

    // Split overly long sentences at natural clause boundaries without cutting words.
    if (clean.length > maxChars) {
      let rest = clean;
      while (rest.length > maxChars) {
        const window = rest.slice(0, maxChars);
        const clauseIdx = Math.max(
          window.lastIndexOf(', '),
          window.lastIndexOf('; '),
          window.lastIndexOf(': '),
          window.lastIndexOf(' — '),
          window.lastIndexOf(' - '),
        );
        const splitAt = clauseIdx >= softClauseChars / 2 ? clauseIdx + 1 : window.lastIndexOf(' ');
        if (splitAt <= 0) break;
        merged.push(rest.slice(0, splitAt).trim());
        rest = rest.slice(splitAt).trim();
      }
      if (rest) merged.push(rest);
      continue;
    }

    if (merged.length > 0 && merged[merged.length - 1].length < minChars && merged[merged.length - 1].length + 1 + clean.length <= maxChars) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${clean}`;
    } else {
      merged.push(clean);
    }
  }

  return merged.filter(containsSpeakableText);
}

export interface SerializedPlaybackItem {
  id: string;
  text: string;
  run: (ctx: { isCancelled: () => boolean; transition: (state: PlaybackState) => void }) => Promise<void>;
}

/**
 * Single-owner serialized playback queue with strict generation fencing,
 * bounded buffering (backpressure), and explicit lifecycle state transitions.
 */
export class SerializedPlaybackController {
  private state: PlaybackState = 'IDLE';
  private generation = 0;
  private queue: SerializedPlaybackItem[] = [];
  private draining = false;
  private lastError: string | null = null;
  private playedIds = new Set<string>();
  private readonly maxQueueSize: number;
  private readonly onStateChange?: (state: PlaybackState, error: string | null) => void;

  constructor(opts: {
    maxQueueSize?: number;
    onStateChange?: (state: PlaybackState, error: string | null) => void;
  } = {}) {
    this.maxQueueSize = opts.maxQueueSize ?? 24;
    this.onStateChange = opts.onStateChange;
  }

  get currentState(): PlaybackState {
    return this.state;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get queueLength(): number {
    return this.queue.length;
  }

  get error(): string | null {
    return this.lastError;
  }

  private setState(next: PlaybackState, error: string | null = null): void {
    this.state = next;
    this.lastError = error;
    this.onStateChange?.(next, error);
  }

  /** Start a fresh utterance group, fencing off any stale chunks from prior turns. */
  beginTurn(): number {
    this.generation += 1;
    this.queue = [];
    this.playedIds.clear();
    this.draining = false;
    this.setState('GENERATING');
    return this.generation;
  }

  /** Enqueue a chunk for the specified generation. Returns false if stale, duplicate, or dropped. */
  enqueue(gen: number, item: SerializedPlaybackItem): boolean {
    if (gen !== this.generation) return false;
    if (!containsSpeakableText(item.text)) return false;
    if (this.playedIds.has(item.id)) return false;
    this.playedIds.add(item.id);

    // Bounded buffer backpressure: drop oldest unplayed item if queue overflows.
    if (this.queue.length >= this.maxQueueSize) {
      this.queue.shift();
    }
    this.queue.push(item);

    if (!this.draining) {
      void this.drain(gen);
    }
    return true;
  }

  private async drain(gen: number): Promise<void> {
    this.draining = true;
    try {
      while (this.queue.length > 0 && gen === this.generation) {
        const next = this.queue.shift()!;
        this.setState('BUFFERING');
        try {
          await next.run({
            isCancelled: () => gen !== this.generation,
            transition: (s) => {
              if (gen === this.generation) this.setState(s);
            },
          });
        } catch (err) {
          if (gen !== this.generation) return;
          const msg = err instanceof Error ? err.message : String(err || 'Playback error');
          this.setState('FAILED', msg);
        }
        if (gen !== this.generation) return;
        if (this.queue.length > 0) {
          this.setState('DRAINING');
        }
      }
      if (gen === this.generation && this.state !== 'FAILED') {
        this.setState('COMPLETED');
      }
    } finally {
      if (gen === this.generation) {
        this.draining = false;
      }
    }
  }

  /** Immediately cancel all queued and active playback for the current turn. */
  interrupt(): void {
    this.generation += 1;
    this.queue = [];
    this.playedIds.clear();
    this.draining = false;
    this.setState('INTERRUPTED');
  }

  reset(): void {
    this.generation += 1;
    this.queue = [];
    this.playedIds.clear();
    this.draining = false;
    this.setState('IDLE');
  }
}
