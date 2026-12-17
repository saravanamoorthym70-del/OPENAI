import { describe, expect, it } from 'vitest';
import { parseUtteranceControl } from './ultronControl';

describe('parseUtteranceControl', () => {
  it.each(['Stop', 'wait', 'Cancel', "don't click", 'let me do it', 'Ultron, pause'])('%s stops active work', (phrase) => {
    expect(parseUtteranceControl(phrase)).toEqual({ kind: 'stop' });
  });

  it('returns a replacement instruction for a direction change', () => {
    expect(parseUtteranceControl('change direction, use Firefox instead')).toEqual({
      kind: 'redirect', instruction: 'use Firefox instead',
    });
  });

  it('leaves task language alone', () => {
    expect(parseUtteranceControl('Open VS Code and create a component')).toEqual({ kind: 'none' });
  });
});
