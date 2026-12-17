/** Tracks cumulative Web Speech API result lists without repeating old slots. */
export class SpeechResultAccumulator {
  private readonly segments = new Map<number, string>();
  private consumedThrough = 0;
  private resultCount = 0;

  update(resultIndex: number, results: ArrayLike<{ 0: { transcript: string } }>): string {
    this.resultCount = Math.max(this.resultCount, results.length);
    for (let index = Math.max(this.consumedThrough, resultIndex); index < results.length; index++) {
      this.segments.set(index, results[index][0].transcript);
    }
    return this.pendingText();
  }

  pendingText(): string {
    return [...this.segments.entries()]
      .filter(([index]) => index >= this.consumedThrough)
      .sort(([a], [b]) => a - b)
      .map(([, text]) => text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** Return and consume the current phrase exactly once. */
  consume(): string {
    const phrase = this.pendingText();
    this.consumedThrough = this.resultCount;
    for (const index of this.segments.keys()) {
      if (index < this.consumedThrough) this.segments.delete(index);
    }
    return phrase;
  }

  clear(): void {
    this.segments.clear();
    this.consumedThrough = this.resultCount;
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
