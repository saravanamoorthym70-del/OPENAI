export function microphoneConstraints(deviceId = ''): MediaStreamConstraints {
  const audio: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  };
  if (deviceId) audio.deviceId = { exact: deviceId };
  return { audio };
}

export function canFallbackToDefaultMicrophone(error: unknown): boolean {
  return error instanceof DOMException && ['NotFoundError', 'OverconstrainedError'].includes(error.name);
}

export function microphoneErrorMessage(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
      return 'Microphone permission was denied. Allow microphone access for this site in the browser.';
    }
    if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') {
      return 'The selected microphone is unavailable. Choose another device or use System default.';
    }
    if (error.name === 'NotReadableError') {
      return 'The microphone is busy in another app. Close that app and try again.';
    }
  }
  return error instanceof Error ? error.message : 'Could not start the microphone.';
}
