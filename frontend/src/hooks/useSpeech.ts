import { useState, useCallback, useRef, useEffect } from 'react';
import { transcribeAudio, fetchSpeechHealth } from '../lib/api';
import { RecentUtteranceGate, SpeechResultAccumulator, splitSpeechResults } from '../lib/speech-results';
import { RestartBackoff } from '../lib/commandPipeline';

export type SpeechState = 'idle' | 'recording' | 'transcribing';
export type SpeechMode = 'server' | 'browser' | 'unavailable';

export interface UseSpeechOptions {
  /** Keep listening continuously and emit finalized utterances on pause. */
  continuous?: boolean;
  /** Pause duration (ms) before emitting an utterance in continuous browser mode. */
  pauseMs?: number;
  /** BCP-47 language tag for browser SpeechRecognition. */
  lang?: string;
  /** When true, suppress STT commits unless fresh speech triggers barge-in. */
  isSpeaking?: boolean;
  /** Fired when user speech barges in while TTS is playing. */
  onBargeIn?: () => void;
  /** Fired whenever an utterance completes in continuous mode. */
  onUtterance?: (text: string) => void;
}

function getBrowserSpeechRecognition(): (new () => any) | null {
  if (typeof window === 'undefined') return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = window as any;
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

export function useSpeech(options: UseSpeechOptions = {}) {
  const {
    continuous = false,
    pauseMs = 1100,
    lang = 'en-US',
    isSpeaking = false,
    onBargeIn,
    onUtterance,
  } = options;

  const [state, setState] = useState<SpeechState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<SpeechMode>(() =>
    getBrowserSpeechRecognition() ? 'browser' : 'unavailable',
  );
  const [liveTranscript, setLiveTranscript] = useState('');

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);

  // Browser continuous SpeechRecognition refs
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recogRef = useRef<any>(null);
  const activeBrowserRef = useRef(false);
  const accumulatorRef = useRef(new SpeechResultAccumulator());
  const duplicateGateRef = useRef(new RecentUtteranceGate(1500));
  const backoffRef = useRef(new RestartBackoff(140, 2000));
  const restartTimerRef = useRef<number | undefined>(undefined);
  const pauseTimerRef = useRef<number | undefined>(undefined);

  const continuousRef = useRef(continuous);
  continuousRef.current = continuous;
  const pauseMsRef = useRef(pauseMs);
  pauseMsRef.current = pauseMs;
  const langRef = useRef(lang);
  langRef.current = lang;
  const isSpeakingRef = useRef(isSpeaking);
  isSpeakingRef.current = isSpeaking;
  const onBargeInRef = useRef(onBargeIn);
  onBargeInRef.current = onBargeIn;
  const onUtteranceRef = useRef(onUtterance);
  onUtteranceRef.current = onUtterance;

  // Probe speech backend on mount; fall back smoothly to native browser SpeechRecognition
  useEffect(() => {
    let cancelled = false;
    fetchSpeechHealth()
      .then((health) => {
        if (cancelled) return;
        if (health.available && health.backend !== 'browser') {
          setMode('server');
        } else if (getBrowserSpeechRecognition()) {
          setMode('browser');
        } else {
          setMode('unavailable');
        }
      })
      .catch(() => {
        if (cancelled) return;
        setMode(getBrowserSpeechRecognition() ? 'browser' : 'unavailable');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const stopBrowserRecognition = useCallback((): string => {
    activeBrowserRef.current = false;
    window.clearTimeout(restartTimerRef.current);
    restartTimerRef.current = undefined;
    window.clearTimeout(pauseTimerRef.current);
    pauseTimerRef.current = undefined;
    const active = recogRef.current;
    recogRef.current = null;
    try {
      active?.abort();
    } catch {
      /* already stopped */
    }
    const finalText = accumulatorRef.current.consume();
    accumulatorRef.current.resetSession(false);
    backoffRef.current.reset();
    setLiveTranscript('');
    setState('idle');
    return finalText;
  }, []);

  const startBrowserRecognition = useCallback(() => {
    const SR = getBrowserSpeechRecognition();
    if (!SR) {
      setError('Speech recognition is not supported in this browser');
      setState('idle');
      return;
    }
    if (recogRef.current) return;

    window.clearTimeout(restartTimerRef.current);
    restartTimerRef.current = undefined;

    const r = new SR();
    r.lang = langRef.current;
    r.interimResults = true;
    r.continuous = true;

    let fatal = false;
    let hadError = false;

    const flushContinuous = () => {
      pauseTimerRef.current = undefined;
      if (!activeBrowserRef.current || !continuousRef.current) return;
      const text = accumulatorRef.current.consume();
      setLiveTranscript('');
      if (!text) return;
      if (!duplicateGateRef.current.accept(text)) return;
      onUtteranceRef.current?.(text);
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    r.onresult = (e: any) => {
      const { finalTranscript, interimTranscript } = splitSpeechResults(e.resultIndex, e.results);
      if (isSpeakingRef.current) {
        if (!finalTranscript && !interimTranscript) return;
        // Gate STT submission while TTS plays unless caller wired barge-in handling
        if (!onBargeInRef.current) return;
        onBargeInRef.current();
      }
      accumulatorRef.current.update(e.resultIndex, e.results);
      backoffRef.current.reset();
      if (continuousRef.current && finalTranscript) {
        window.clearTimeout(pauseTimerRef.current);
        pauseTimerRef.current = undefined;
        flushContinuous();
        return;
      }
      const live = interimTranscript || finalTranscript;
      setLiveTranscript(live);
      if (continuousRef.current && live) {
        window.clearTimeout(pauseTimerRef.current);
        pauseTimerRef.current = window.setTimeout(flushContinuous, pauseMsRef.current);
      }
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    r.onerror = (e: any) => {
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      hadError = true;
      if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(e.error)) {
        fatal = true;
        activeBrowserRef.current = false;
        setError(
          e.error === 'not-allowed'
            ? 'Microphone access denied'
            : `Speech recognition error: ${e.error}`,
        );
        setState('idle');
      }
    };

    r.onend = () => {
      const wasCurrent = recogRef.current === r;
      if (wasCurrent) recogRef.current = null;
      if (!activeBrowserRef.current || fatal || !wasCurrent) return;

      // Preserve pending speech seamlessly across automatic browser session restarts.
      accumulatorRef.current.resetSession(true);
      const delay = backoffRef.current.nextDelay(hadError);
      hadError = false;
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = window.setTimeout(() => {
        restartTimerRef.current = undefined;
        if (activeBrowserRef.current) {
          startBrowserRecognitionRef.current();
        }
      }, delay);
    };

    try {
      r.start();
      recogRef.current = r;
      setState('recording');
    } catch {
      if (activeBrowserRef.current) {
        const delay = backoffRef.current.nextDelay(true);
        restartTimerRef.current = window.setTimeout(() => {
          restartTimerRef.current = undefined;
          if (activeBrowserRef.current) startBrowserRecognitionRef.current();
        }, delay);
      } else {
        setState('idle');
      }
    }
  }, []);

  const startBrowserRecognitionRef = useRef(startBrowserRecognition);
  startBrowserRecognitionRef.current = startBrowserRecognition;

  const startRecording = useCallback(async (): Promise<void> => {
    setError(null);

    // Prefer native browser SpeechRecognition when continuous mode is requested
    // or when no server Whisper backend is active.
    if (mode === 'browser' || (continuousRef.current && getBrowserSpeechRecognition())) {
      accumulatorRef.current.resetSession(false);
      backoffRef.current.reset();
      activeBrowserRef.current = true;
      setLiveTranscript('');
      startBrowserRecognition();
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Microphone not supported in this browser');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const recorder = new MediaRecorder(stream);
      chunksRef.current = [];

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };

      recorder.start();
      mediaRecorderRef.current = recorder;
      setState('recording');
    } catch {
      setError('Microphone access denied');
      setState('idle');
    }
  }, [mode, startBrowserRecognition]);

  const stopRecording = useCallback(async (): Promise<string> => {
    if (activeBrowserRef.current || recogRef.current) {
      return stopBrowserRecognition();
    }

    return new Promise((resolve, reject) => {
      const recorder = mediaRecorderRef.current;
      if (!recorder || recorder.state !== 'recording') {
        reject(new Error('Not recording'));
        return;
      }

      recorder.onstop = async () => {
        setState('transcribing');

        // Stop all audio tracks
        streamRef.current?.getTracks().forEach((track) => track.stop());
        streamRef.current = null;

        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        chunksRef.current = [];

        try {
          const result = await transcribeAudio(blob);
          setState('idle');
          resolve(result.text);
        } catch (err) {
          setState('idle');
          const msg = err instanceof Error ? err.message : 'Transcription failed';
          setError(msg);
          reject(err);
        }
      };

      recorder.stop();
    });
  }, [stopBrowserRecognition]);

  // Clean up recognition, recorder, and microphone tracks on unmount
  useEffect(() => {
    return () => {
      activeBrowserRef.current = false;
      window.clearTimeout(restartTimerRef.current);
      window.clearTimeout(pauseTimerRef.current);
      try {
        recogRef.current?.abort();
      } catch {
        /* ignore */
      }
      recogRef.current = null;
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          /* ignore */
        }
      }
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    };
  }, []);

  const available = mode !== 'unavailable';

  return {
    state,
    mode,
    error,
    available,
    liveTranscript,
    startRecording,
    stopRecording,
    isRecording: state === 'recording',
    isTranscribing: state === 'transcribing',
  };
}
