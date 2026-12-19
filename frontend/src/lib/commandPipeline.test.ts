import { describe, expect, it, vi } from 'vitest';
import {
  ContinuousCommandQueue,
  RestartBackoff,
  SentenceBuffer,
} from './commandPipeline';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('ContinuousCommandQueue', () => {
  it('executes commands in FIFO order without dropping follow-ups while busy', async () => {
    const first = deferred();
    const executed: string[] = [];
    const queueCounts: number[] = [];

    const queue = new ContinuousCommandQueue({
      onExecute: async (cmd) => {
        executed.push(cmd.text);
        if (cmd.text === 'first command') {
          await first.promise;
        }
      },
      onQueueChange: (count) => queueCounts.push(count),
    });

    queue.enqueue('first command', 'voice');
    queue.enqueue('second command', 'voice');
    queue.enqueue('third command', 'voice');

    expect(queue.isBusy).toBe(true);
    expect(queue.length).toBe(2);
    expect(executed).toEqual(['first command']);

    first.resolve();
    await new Promise((r) => setTimeout(r, 10));

    expect(executed).toEqual(['first command', 'second command', 'third command']);
    expect(queue.isBusy).toBe(false);
    expect(queue.length).toBe(0);
    expect(queueCounts[queueCounts.length - 1]).toBe(0);
  });

  it('preempts waiting commands on barge-in redirect', async () => {
    const first = deferred();
    const executed: string[] = [];

    const queue = new ContinuousCommandQueue({
      onExecute: async (cmd) => {
        executed.push(cmd.text);
        if (cmd.text === 'first') await first.promise;
      },
    });

    queue.enqueue('first', 'voice');
    queue.enqueue('stale queued', 'voice');
    queue.markPreempted();
    queue.enqueue('urgent override', 'voice', { preempt: true });

    await new Promise((r) => setTimeout(r, 10));
    expect(executed).toEqual(['first', 'urgent override']);
    first.resolve();
  });

  it('recovers from command errors without stalling subsequent commands', async () => {
    const executed: string[] = [];
    const queue = new ContinuousCommandQueue({
      onExecute: async (cmd) => {
        executed.push(cmd.text);
        if (cmd.text === 'boom') throw new Error('simulated failure');
      },
    });

    queue.enqueue('boom', 'voice');
    queue.enqueue('after error', 'voice');

    await new Promise((r) => setTimeout(r, 10));
    expect(executed).toEqual(['boom', 'after error']);
    expect(queue.isBusy).toBe(false);
  });

  it('clears pending commands cleanly on stop', () => {
    const first = deferred();
    const onQueueChange = vi.fn();
    const queue = new ContinuousCommandQueue({
      onExecute: async () => first.promise,
      onQueueChange,
    });

    queue.enqueue('active', 'voice');
    queue.enqueue('pending 1', 'voice');
    queue.enqueue('pending 2', 'voice');
    expect(queue.length).toBe(2);

    queue.clear();
    expect(queue.length).toBe(0);
    first.resolve();
  });
});

describe('SentenceBuffer', () => {
  it('emits complete sentences as streaming tokens arrive and flushes remainder', () => {
    const buf = new SentenceBuffer();
    expect(buf.push('Hello there')).toEqual([]);
    expect(buf.push('. How are you? ')).toEqual(['Hello there.', 'How are you?']);
    expect(buf.push('Still talking')).toEqual([]);
    expect(buf.flush()).toBe('Still talking');
    expect(buf.flush()).toBeNull();
  });

  it('splits paragraph breaks and long clauses for low-latency speech', () => {
    const buf = new SentenceBuffer(60);
    expect(buf.push('First paragraph\n\nSecond')).toEqual(['First paragraph']);
    const longClause = ' clause that keeps running for quite a while before pausing, and then continues on';
    const emitted = buf.push(longClause);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toContain(',');
    expect(buf.flush()).toBe('and then continues on');
  });
});

describe('RestartBackoff', () => {
  it('returns base delay on normal restarts, backs off exponentially on errors, and resets', () => {
    const backoff = new RestartBackoff(100, 500);
    expect(backoff.nextDelay(false)).toBe(100);
    expect(backoff.nextDelay(true)).toBe(100);
    expect(backoff.nextDelay(true)).toBe(200);
    expect(backoff.nextDelay(true)).toBe(400);
    expect(backoff.nextDelay(true)).toBe(500);
    backoff.reset();
    expect(backoff.nextDelay(true)).toBe(100);
  });
});
