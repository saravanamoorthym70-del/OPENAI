import { describe, expect, it } from 'vitest';
import { canFallbackToDefaultMicrophone, microphoneConstraints, microphoneErrorMessage } from './microphone';

describe('microphone helpers', () => {
  it('requests browser processing and pins a selected device exactly', () => {
    expect(microphoneConstraints('mic-123')).toEqual({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        deviceId: { exact: 'mic-123' },
      },
    });
  });

  it('uses the default device only for a missing or unsupported selection', () => {
    expect(canFallbackToDefaultMicrophone(new DOMException('missing', 'NotFoundError'))).toBe(true);
    expect(canFallbackToDefaultMicrophone(new DOMException('unsupported', 'OverconstrainedError'))).toBe(true);
    expect(canFallbackToDefaultMicrophone(new DOMException('permission', 'NotAllowedError'))).toBe(false);
  });

  it('gives actionable permission and busy-device errors', () => {
    expect(microphoneErrorMessage(new DOMException('', 'NotAllowedError'))).toContain('Allow microphone access');
    expect(microphoneErrorMessage(new DOMException('', 'NotReadableError'))).toContain('busy in another app');
  });
});
