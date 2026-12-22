import { describe, expect, it } from 'vitest';
import { parseCommandIntent, parseUtteranceControl } from './ultronControl';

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

describe('parseCommandIntent', () => {
  it('distinguishes soft stop (keep mic live) from hard stop (release mic)', () => {
    expect(parseCommandIntent('stop')).toEqual({ kind: 'stop', releaseMic: false });
    expect(parseCommandIntent('/stop')).toEqual({ kind: 'stop', releaseMic: false });
    expect(parseCommandIntent('stop listening')).toEqual({ kind: 'stop', releaseMic: true });
    expect(parseCommandIntent('Ultron, turn off the mic')).toEqual({ kind: 'stop', releaseMic: true });
    expect(parseCommandIntent('let me do it')).toEqual({ kind: 'stop', releaseMic: true });
  });

  it('parses navigation, visual look, research, clear, and redirect intents', () => {
    expect(parseCommandIntent('/voice')).toEqual({ kind: 'navigate', path: '/ultron', label: 'Voice Mode' });
    expect(parseCommandIntent('Ultron, open the dashboard')).toEqual({ kind: 'navigate', path: '/dashboard', label: 'Dashboard' });
    expect(parseCommandIntent('switch to humanoid mode')).toEqual({ kind: 'look', look: 'humanoid' });
    expect(parseCommandIntent('/orb')).toEqual({ kind: 'look', look: 'orb' });
    expect(parseCommandIntent('/research quantum error correction')).toEqual({ kind: 'research', query: 'quantum error correction' });
    expect(parseCommandIntent('actually, summarize the last three logs')).toEqual({ kind: 'redirect', instruction: 'summarize the last three logs' });
    expect(parseCommandIntent('/clear')).toEqual({ kind: 'clear' });
    expect(parseCommandIntent('/new')).toEqual({ kind: 'new_chat' });
    expect(parseCommandIntent('What time is it?')).toEqual({ kind: 'query', text: 'What time is it?' });
  });

  it('parses natural EN/Tamil/Tanglish stop and speaking-speed commands', () => {
    expect(parseCommandIntent("Stop what you're doing")).toEqual({ kind: 'stop', releaseMic: false });
    expect(parseCommandIntent('Illa, adha panna vendam')).toEqual({ kind: 'stop', releaseMic: false });
    expect(parseCommandIntent('Konjam slow ah pesu')).toEqual({ kind: 'speed', delta: 'slower' });
    expect(parseCommandIntent('speak slower')).toEqual({ kind: 'speed', delta: 'slower' });
    expect(parseCommandIntent('Konjam fast ah pesu')).toEqual({ kind: 'speed', delta: 'faster' });
  });
});
