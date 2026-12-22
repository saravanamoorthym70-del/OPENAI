import { describe, expect, it } from 'vitest';
import {
  SerializedPlaybackController,
  chunkTextForSpeech,
  containsSpeakableText,
  estimateSpeechTimeoutMs,
  shouldUseSpeechKeepAlive,
  validateAudioBlob,
  type PlaybackState,
} from './audioPlayback';

describe('containsSpeakableText', () => {
  it('accepts English, Tamil, Hindi, and mixed-language text', () => {
    expect(containsSpeakableText('Hello Ultron')).toBe(true);
    expect(containsSpeakableText('வணக்கம் அல்ட்ரான்')).toBe(true);
    expect(containsSpeakableText('नमस्ते अल्ट्रॉन')).toBe(true);
    expect(containsSpeakableText('Chrome open pannu')).toBe(true);
    expect(containsSpeakableText('... --- !')).toBe(false);
    expect(containsSpeakableText('   ')).toBe(false);
  });
});

describe('validateAudioBlob', () => {
  it('accepts valid WAV, OGG, MP3, and WebM headers', async () => {
    const wav = new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46, ...new Array(44).fill(0)])], { type: 'audio/wav' });
    expect((await validateAudioBlob(wav)).valid).toBe(true);
    expect((await validateAudioBlob(wav)).format).toBe('wav');

    const ogg = new Blob([new Uint8Array([0x4f, 0x67, 0x67, 0x53, ...new Array(44).fill(0)])], { type: 'audio/ogg' });
    expect((await validateAudioBlob(ogg)).valid).toBe(true);

    const mp3 = new Blob([new Uint8Array([0x49, 0x44, 0x33, 0x03, ...new Array(44).fill(0)])], { type: 'audio/mpeg' });
    expect((await validateAudioBlob(mp3)).valid).toBe(true);

    const webm = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...new Array(44).fill(0)])], { type: 'audio/webm' });
    expect((await validateAudioBlob(webm)).valid).toBe(true);
  });

  it('rejects empty, tiny, HTML, and JSON error payloads', async () => {
    expect((await validateAudioBlob(null)).valid).toBe(false);
    expect((await validateAudioBlob(new Blob([new Uint8Array(10)], { type: 'audio/wav' }))).valid).toBe(false);
    expect((await validateAudioBlob(new Blob(['<html>502 Bad Gateway</html>'.repeat(3)], { type: 'text/html' }))).valid).toBe(false);
    expect((await validateAudioBlob(new Blob(['{"error":"tts unavailable"}'.repeat(3)], { type: 'application/json' }))).valid).toBe(false);
  });
});

describe('chunkTextForSpeech', () => {
  it('preserves Tamil/Hindi/English sentences without dropping or splitting words', () => {
    const chunks = chunkTextForSpeech('வணக்கம்! இன்று வானிலை நன்றாக உள்ளது. What would you like to do next?');
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.join(' ')).toContain('வணக்கம்');
    expect(chunks.join(' ')).toContain('What would you like to do next?');
  });

  it('splits long paragraphs at clause/word boundaries under maxChars', () => {
    const long = Array.from({ length: 12 }, () => 'This is a long spoken explanation with technical details,').join(' ');
    const chunks = chunkTextForSpeech(long, { maxChars: 180 });
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(185);
    }
  });
});

describe('estimateSpeechTimeoutMs & shouldUseSpeechKeepAlive', () => {
  it('scales timeout proportionally for long replies', () => {
    expect(estimateSpeechTimeoutMs('Hi', 1.0)).toBe(20_000);
    expect(estimateSpeechTimeoutMs('a'.repeat(800), 0.7)).toBeGreaterThan(90_000);
    expect(estimateSpeechTimeoutMs('a'.repeat(5000), 0.5)).toBe(180_000);
  });

  it('disables destructive pause/resume keep-alive on Linux Speech Dispatcher / eSpeak', () => {
    expect(shouldUseSpeechKeepAlive({ name: 'espeak-ng English', voiceURI: 'espeak' }, 'Win32')).toBe(false);
    expect(shouldUseSpeechKeepAlive({ name: 'Google US English', voiceURI: 'Google US English' }, 'Linux x86_64')).toBe(false);
    expect(shouldUseSpeechKeepAlive({ name: 'Microsoft Aria', voiceURI: 'Aria' }, 'Win32')).toBe(true);
  });
});

describe('SerializedPlaybackController', () => {
  it('plays chunks strictly in order without overlap and ignores duplicates', async () => {
    const states: PlaybackState[] = [];
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const ctrl = new SerializedPlaybackController({
      onStateChange: (s) => states.push(s),
    });

    const gen = ctrl.beginTurn();
    expect(ctrl.enqueue(gen, {
      id: 'c1',
      text: 'First sentence.',
      run: async ({ transition }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        transition('PLAYING');
        await new Promise((r) => setTimeout(r, 15));
        order.push('c1');
        active -= 1;
      },
    })).toBe(true);

    // Duplicate id must be ignored
    expect(ctrl.enqueue(gen, {
      id: 'c1',
      text: 'First sentence.',
      run: async () => { order.push('c1-dup'); },
    })).toBe(false);

    expect(ctrl.enqueue(gen, {
      id: 'c2',
      text: 'Second sentence.',
      run: async ({ transition }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        transition('PLAYING');
        await new Promise((r) => setTimeout(r, 5));
        order.push('c2');
        active -= 1;
      },
    })).toBe(true);

    await new Promise((r) => setTimeout(r, 60));
    expect(order).toEqual(['c1', 'c2']);
    expect(maxActive).toBe(1);
    expect(states).toContain('GENERATING');
    expect(states).toContain('BUFFERING');
    expect(states).toContain('PLAYING');
    expect(states[states.length - 1]).toBe('COMPLETED');
  });

  it('fences off stale chunks after interrupt() and new beginTurn()', async () => {
    const played: string[] = [];
    const ctrl = new SerializedPlaybackController();

    const gen1 = ctrl.beginTurn();
    ctrl.enqueue(gen1, {
      id: 'old1',
      text: 'Old reply.',
      run: async ({ isCancelled }) => {
        await new Promise((r) => setTimeout(r, 20));
        if (!isCancelled()) played.push('old1');
      },
    });
    ctrl.interrupt();
    expect(ctrl.currentState).toBe('INTERRUPTED');
    expect(ctrl.enqueue(gen1, {
      id: 'old2',
      text: 'Stale chunk.',
      run: async () => { played.push('old2'); },
    })).toBe(false);

    const gen2 = ctrl.beginTurn();
    ctrl.enqueue(gen2, {
      id: 'new1',
      text: 'New reply.',
      run: async ({ isCancelled }) => {
        if (!isCancelled()) played.push('new1');
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(played).toEqual(['new1']);
  });
});
