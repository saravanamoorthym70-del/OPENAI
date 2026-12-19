/** Tracks cumulative Web Speech API result lists without repeating old slots. */
export class SpeechResultAccumulator {
  private readonly segments = new Map<number, { text: string; isFinal: boolean }>();
  private consumedThrough = 0;
  private resultCount = 0;
  /** Text carried across a browser SpeechRecognition session restart so mid-sentence cutoffs stay continuous. */
  private carryOver = '';

  update(
    resultIndex: number,
    results: ArrayLike<{ 0: { transcript: string }; isFinal?: boolean }>,
  ): string {
    // If a fresh browser session started, results.length resets below resultCount.
    if (results.length < this.resultCount) {
      this.resetSession(true);
    }
    this.resultCount = Math.max(this.resultCount, results.length);
    for (let index = Math.max(this.consumedThrough, resultIndex); index < results.length; index++) {
      const slot = results[index];
      if (!slot?.[0]) continue;
      this.segments.set(index, {
        text: slot[0].transcript,
        isFinal: Boolean(slot.isFinal),
      });
    }
    return this.pendingText();
  }

  /** True when at least one unconsumed segment has been finalized by the recognizer. */
  hasFinalSegment(): boolean {
    for (const [index, seg] of this.segments.entries()) {
      if (index >= this.consumedThrough && seg.isFinal && seg.text.trim()) return true;
    }
    return false;
  }

  pendingText(): string {
    const active = [...this.segments.entries()]
      .filter(([index]) => index >= this.consumedThrough)
      .sort(([a], [b]) => a - b)
      .map(([, seg]) => seg.text)
      .join(' ');
    return `${this.carryOver} ${active}`.replace(/\s+/g, ' ').trim();
  }

  /** Preserve uncommitted speech before a browser SpeechRecognition session restarts. */
  resetSession(preservePending = true): void {
    const pending = preservePending ? this.pendingText() : '';
    this.segments.clear();
    this.consumedThrough = 0;
    this.resultCount = 0;
    this.carryOver = pending;
  }

  /** Return and consume the current phrase exactly once. */
  consume(): string {
    const phrase = this.pendingText();
    this.carryOver = '';
    this.consumedThrough = this.resultCount;
    for (const index of this.segments.keys()) {
      if (index < this.consumedThrough) this.segments.delete(index);
    }
    return phrase;
  }

  /**
   * Discard currently buffered text (for example when echo is detected).
   * Only advances past finalized slots so an in-progress interim slot can still
   * receive real user speech without being permanently skipped.
   */
  clear(): void {
    this.carryOver = '';
    let nextConsumed = this.consumedThrough;
    for (const [index, seg] of this.segments.entries()) {
      if (seg.isFinal && index >= nextConsumed) {
        nextConsumed = index + 1;
      }
    }
    this.segments.clear();
    this.consumedThrough = nextConsumed;
  }
}

/** Filters exact recognizer replays across a short browser-session restart. */
export class RecentUtteranceGate {
  private lastText = '';
  private lastAt = -Infinity;

  constructor(private readonly windowMs = 900) {}

  accept(text: string, now = Date.now()): boolean {
    const normalized = text.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (!normalized) return false;
    if (normalized === this.lastText && now - this.lastAt >= 0 && now - this.lastAt < this.windowMs) return false;
    this.lastText = normalized;
    this.lastAt = now;
    return true;
  }
}
