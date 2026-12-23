import { describe, expect, it } from 'vitest';
import { RecentUtteranceGate, SpeechResultAccumulator, splitSpeechResults } from './speech-results';

const result = (transcript: string) => ({ 0: { transcript } });

describe('SpeechResultAccumulator', () => {
  it('does not append cumulative final results more than once', () => {
    const accumulator = new SpeechResultAccumulator();
    expect(accumulator.update(0, [result('open settings')])).toBe('open settings');
    expect(accumulator.consume()).toBe('open settings');
    expect(accumulator.consume()).toBe('');
    expect(accumulator.update(0, [result('open settings'), result('display')])).toBe('display');
    expect(accumulator.consume()).toBe('display');
  });

  it('replaces an interim segment when the engine finalizes it', () => {
    const accumulator = new SpeechResultAccumulator();
    expect(accumulator.update(0, [result('open setting')])).toBe('open setting');
    expect(accumulator.update(0, [result('open settings')])).toBe('open settings');
    expect(accumulator.consume()).toBe('open settings');
  });

  it('keeps multiple slots in order and consumes them as one turn', () => {
    const accumulator = new SpeechResultAccumulator();
    accumulator.update(0, [result('open'), result('the'), result('browser')]);
    expect(accumulator.pendingText()).toBe('open the browser');
    expect(accumulator.consume()).toBe('open the browser');
    expect(accumulator.pendingText()).toBe('');
  });

  it('carries uncommitted speech seamlessly across browser recognition restarts', () => {
    const accumulator = new SpeechResultAccumulator();
    expect(accumulator.update(0, [{ 0: { transcript: 'remember to check' }, isFinal: true }])).toBe('remember to check');
    accumulator.resetSession(true);
    expect(accumulator.pendingText()).toBe('remember to check');
    expect(accumulator.update(0, [{ 0: { transcript: 'the deployment logs' }, isFinal: true }])).toBe('remember to check the deployment logs');
    expect(accumulator.consume()).toBe('remember to check the deployment logs');
    expect(accumulator.pendingText()).toBe('');
  });

  it('does not permanently skip an interim slot after transient echo clear', () => {
    const accumulator = new SpeechResultAccumulator();
    accumulator.update(0, [{ 0: { transcript: 'echoed reply' }, isFinal: false }]);
    accumulator.clear();
    expect(accumulator.update(0, [{ 0: { transcript: 'real user command' }, isFinal: true }])).toBe('real user command');
    expect(accumulator.consume()).toBe('real user command');
  });

  it('blocks an exact recognizer replay briefly, then allows an intentional repeat', () => {
    const gate = new RecentUtteranceGate(900);
    expect(gate.accept('Open the browser', 1000)).toBe(true);
    expect(gate.accept(' open   the browser! ', 1500)).toBe(false);
    expect(gate.accept('Open the browser', 2000)).toBe(true);
    expect(gate.accept('close the browser', 2050)).toBe(true);
  });

  it('separates final and interim transcripts strictly from resultIndex without double-appending', () => {
    const list = [
      { 0: { transcript: 'old finalized phrase' }, isFinal: true },
      { 0: { transcript: 'refresh page' }, isFinal: true },
      { 0: { transcript: 'please' }, isFinal: false },
    ];
    expect(splitSpeechResults(1, list)).toEqual({
      finalTranscript: 'refresh page',
      interimTranscript: 'please',
    });
  });

  it('suppresses exact duplicates and overlapping suffix repeats inside 1500ms window', () => {
    const gate = new RecentUtteranceGate();
    expect(gate.accept('refresh page', 1000)).toBe(true);
    expect(gate.accept('refresh page', 2000)).toBe(false);
    expect(gate.accept('page', 2200)).toBe(false);
    expect(gate.accept('refresh page', 2600)).toBe(true);
  });
});
