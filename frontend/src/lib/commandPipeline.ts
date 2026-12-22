/**
 * Continuous Voice & Command Pipeline utilities.
 *
 * Ensures zero-interruption voice flow across:
 * 1. ContinuousCommandQueue — queues follow-up commands while Ultron is busy
 *    (or preempts cleanly on barge-in) so spoken commands are never silently dropped.
 * 2. SentenceBuffer — incremental streaming sentence/clause chunker for minimal
 *    time-to-first-audio in TTS playback.
 * 3. BackoffScheduler — prevents `InvalidStateError` storms when browsers end
 *    continuous `SpeechRecognition` sessions after ~60s or transient blips.
 * 4. SpeechSynthesisKeepAlive — works around Chromium's ~15s speechSynthesis pause bug.
 */

export type CommandSource = 'voice' | 'whisper' | 'text' | 'event';

export interface QueuedCommand {
  id: string;
  text: string;
  source: CommandSource;
  enqueuedAt: number;
}

export interface ContinuousQueueCallbacks {
  onExecute: (cmd: QueuedCommand) => Promise<void>;
  onQueueChange?: (pendingCount: number, items: readonly QueuedCommand[]) => void;
}

/**
 * Serializes command execution with optional barge-in preemption.
 * When `preempt` is false (continuous uninterrupted mode), commands spoken
 * while an assistant turn is in flight wait in FIFO order and fire immediately
 * when the current turn finishes.
 */
export class ContinuousCommandQueue {
  private readonly queue: QueuedCommand[] = [];
  private active = false;
  private drainGen = 0;
  private seq = 0;
  private readonly maxQueued: number;

  constructor(
    private readonly callbacks: ContinuousQueueCallbacks,
    maxQueued = 8,
  ) {
    this.maxQueued = maxQueued;
  }

  get isBusy(): boolean {
    return this.active;
  }

  get length(): number {
    return this.queue.length;
  }

  peekAll(): readonly QueuedCommand[] {
    return [...this.queue];
  }

  enqueue(text: string, source: CommandSource, opts: { preempt?: boolean } = {}): QueuedCommand | null {
    const trimmed = text.trim();
    if (!trimmed) return null;

    if (opts.preempt) {
      this.drainGen += 1;
      this.queue.length = 0;
      this.active = false;
    }

    if (this.queue.length >= this.maxQueued) {
      this.queue.shift();
    }

    const item: QueuedCommand = {
      id: `cmd_${++this.seq}`,
      text: trimmed,
      source,
      enqueuedAt: Date.now(),
    };
    this.queue.push(item);
    this.notify();

    if (!this.active) {
      void this.drain();
    }
    return item;
  }

  /** Drop all waiting commands (e.g. on explicit stop/shutdown). */
  clear(): void {
    this.drainGen += 1;
    this.active = false;
    if (this.queue.length === 0) {
      this.notify();
      return;
    }
    this.queue.length = 0;
    this.notify();
  }

  /**
   * Release the active lock early when a caller intentionally preempted
   * the currently running turn so a replacement starts immediately.
   */
  markPreempted(): void {
    this.drainGen += 1;
    this.active = false;
  }

  private notify(): void {
    this.callbacks.onQueueChange?.(this.queue.length, this.peekAll());
  }

  private async drain(): Promise<void> {
    if (this.active) return;
    const myGen = ++this.drainGen;
    this.active = true;
    try {
      while (this.queue.length > 0 && myGen === this.drainGen) {
        const next = this.queue.shift()!;
        this.notify();
        try {
          await this.callbacks.onExecute(next);
        } catch {
          // Individual command errors are handled inside onExecute; never stall the queue.
        }
      }
    } finally {
      if (myGen === this.drainGen) {
        this.active = false;
        this.notify();
        // If something was enqueued during the final microtask, keep draining.
        if (this.queue.length > 0) {
          void this.drain();
        }
      }
    }
  }
}

/**
 * Splits a streaming text reply into natural speakable chunks so TTS starts
 * on the first finished sentence (or long clause) with minimal latency.
 */
export class SentenceBuffer {
  private pending = '';

  constructor(private readonly softClauseLimit = 140) {}

  push(delta: string): string[] {
    if (!delta) return [];
    this.pending += delta;
    const ready: string[] = [];

    // 1. Standard sentence boundary followed by whitespace (avoid splitting decimals/abbreviations)
    let match: RegExpMatchArray | null;
    while ((match = this.pending.match(/^([\s\S]*?[.!?…।])(\s+)/))) {
      const candidate = match[1].trim();
      const isAbbrev = /\b(?:e\.g|i\.e|mr|mrs|ms|dr|prof|vs|etc|st|no)\.$/i.test(candidate);
      if (isAbbrev && this.pending.length < this.softClauseLimit) {
        break;
      }
      if (candidate) ready.push(candidate);
      this.pending = this.pending.slice(match[0].length);
    }

    // 2. Paragraph break
    while ((match = this.pending.match(/^([\s\S]+?)\n{2,}/))) {
      const para = match[1].trim();
      if (para) ready.push(para);
      this.pending = this.pending.slice(match[0].length);
    }

    // 3. Long clause fallback: prevent awkward 5+ second silences on run-on sentences
    if (this.pending.length >= this.softClauseLimit) {
      const clause = this.pending.match(/^([\s\S]{48,}?[,;:\u2014-])(\s+)/);
      if (clause) {
        const part = clause[1].trim();
        if (part) ready.push(part);
        this.pending = this.pending.slice(clause[0].length);
      }
    }

    return ready;
  }

  flush(): string | null {
    const rest = this.pending.trim();
    this.pending = '';
    return rest || null;
  }

  reset(): void {
    this.pending = '';
  }
}

/**
 * Exponential backoff helper for restarting continuous SpeechRecognition
 * without triggering browser InvalidStateError or tight CPU spin loops.
 */
export class RestartBackoff {
  private failures = 0;

  constructor(
    private readonly baseMs = 140,
    private readonly maxMs = 2000,
  ) {}

  nextDelay(isError = false): number {
    if (!isError) {
      this.failures = 0;
      return this.baseMs;
    }
    const delay = Math.min(this.maxMs, this.baseMs * 2 ** Math.min(this.failures, 5));
    this.failures += 1;
    return delay;
  }

  reset(): void {
    this.failures = 0;
  }
}

/**
 * Workaround for Chromium's ~15-second SpeechSynthesis stall bug:
 * gently nudges `speechSynthesis.resume()` while speech is active so long
 * spoken replies never freeze mid-sentence.
 */
export function startSpeechSynthesisKeepAlive(): () => void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return () => {};
  }
  const timer = window.setInterval(() => {
    try {
      if (window.speechSynthesis.speaking && !window.speechSynthesis.paused) {
        window.speechSynthesis.pause();
        window.speechSynthesis.resume();
      }
    } catch {
      // Ignore browser-specific speechSynthesis quirks.
    }
  }, 10_000);
  return () => window.clearInterval(timer);
}
