import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  GripHorizontal,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Monitor,
  Pause,
  Play,
  Send,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import {
  fetchSkydiveStatus,
  sendSkydiveCommand,
  toggleSkydiveMode,
  type SkydiveActionTaken,
  type SkydivePendingApproval,
} from '../lib/skydiveApi';
import { startSkydiveWindowDrag, syncSkydiveWindow } from '../lib/skydiveWindow';
import { ScreenOverlay } from './ScreenOverlay';
import type { OverlayAnnotation } from '../lib/overlayAnnotations';

export type SkydivePhase =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'acting'
  | 'speaking'
  | 'awaiting_confirmation';

export interface SkydiveTurn {
  id: string;
  role: 'user' | 'ultron' | 'system';
  text: string;
  targetApp?: string;
  actions?: SkydiveActionTaken[];
  ts: number;
}

export interface SkydiveOverlayProps {
  isSkydiveActive: boolean;
  onExit: () => void;
  standaloneWindow?: boolean;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechCtor = new () => SpeechRecognitionLike;

const EXIT_PHRASE_RE =
  /^\s*(?:ultron[, ]+)?(?:exit|close|hide|quit|stop|deactivate)\s+skydive(?:\s+mode)?[.!\s]*$/i;

const INITIAL_BARS = [0.22, 0.35, 0.5, 0.38, 0.25, 0.44, 0.3];

export function SkydiveOverlay({
  isSkydiveActive,
  onExit,
  standaloneWindow = false,
}: SkydiveOverlayProps) {
  const [phase, setPhase] = useState<SkydivePhase>('idle');
  const [expanded, setExpanded] = useState(false);
  const [paused, setPaused] = useState(false);
  const [includeScreen, setIncludeScreen] = useState(true);
  const [targetApp, setTargetApp] = useState('Active Desktop App');
  const [liveTranscript, setLiveTranscript] = useState('');
  const [draftInput, setDraftInput] = useState('');
  const [turns, setTurns] = useState<SkydiveTurn[]>([]);
  const [pendingApproval, setPendingApproval] = useState<SkydivePendingApproval | null>(null);
  const [annotations, setAnnotations] = useState<OverlayAnnotation[]>([]);
  const [overlayClearToken, setOverlayClearToken] = useState(0);
  const [micSupported, setMicSupported] = useState(true);
  const [errorNote, setErrorNote] = useState<string | null>(null);
  const [bars, setBars] = useState<number[]>(INITIAL_BARS);

  const conversationIdRef = useRef(`skydive-${Date.now().toString(36)}`);
  const abortRef = useRef<AbortController | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const phaseRef = useRef<SkydivePhase>(phase);
  const pausedRef = useRef(paused);
  const activeRef = useRef(isSkydiveActive);
  const targetAppRef = useRef(targetApp);
  const includeScreenRef = useRef(includeScreen);
  const pendingRef = useRef(pendingApproval);
  const audioStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const meterTimerRef = useRef<number | null>(null);
  const restartTimerRef = useRef<number | null>(null);

  phaseRef.current = phase;
  pausedRef.current = paused;
  activeRef.current = isSkydiveActive;
  targetAppRef.current = targetApp;
  includeScreenRef.current = includeScreen;
  pendingRef.current = pendingApproval;

  const appendTurn = useCallback((turn: Omit<SkydiveTurn, 'id' | 'ts'>) => {
    setTurns((prev) => [
      ...prev.slice(-24),
      { ...turn, id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, ts: Date.now() },
    ]);
  }, []);

  const stopSpeechOutput = useCallback(() => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore browser speech synthesis edge errors
      }
    }
  }, []);

  const stopInFlight = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    stopSpeechOutput();
  }, [stopSpeechOutput]);

  const speakReply = useCallback(
    (text: string) => {
      const clean = text.trim();
      if (!clean || typeof window === 'undefined' || !('speechSynthesis' in window)) {
        setPhase(pausedRef.current ? 'idle' : 'listening');
        return;
      }
      stopSpeechOutput();
      setPhase('speaking');
      try {
        const utter = new SpeechSynthesisUtterance(clean);
        utter.rate = 0.95;
        utter.onend = () => {
          if (!activeRef.current) return;
          setPhase(pausedRef.current ? 'idle' : 'listening');
        };
        utter.onerror = () => {
          if (!activeRef.current) return;
          setPhase(pausedRef.current ? 'idle' : 'listening');
        };
        window.speechSynthesis.speak(utter);
      } catch {
        setPhase(pausedRef.current ? 'idle' : 'listening');
      }
    },
    [stopSpeechOutput],
  );

  const handleExit = useCallback(() => {
    stopInFlight();
    setPaused(true);
    setPhase('idle');
    setLiveTranscript('');
    setOverlayClearToken((t) => t + 1);
    void toggleSkydiveMode({ active: false }).catch(() => {});
    onExit();
  }, [onExit, stopInFlight]);

  const submitTranscript = useCallback(
    async (
      rawText: string,
      opts?: { confirmed?: boolean; pendingActionId?: string; actionHash?: string },
    ) => {
      const text = rawText.trim();
      if (!text || !activeRef.current) return;

      if (EXIT_PHRASE_RE.test(text)) {
        handleExit();
        return;
      }

      // Voice barge-in: cancel previous speech or streaming call immediately
      stopInFlight();
      setErrorNote(null);
      setLiveTranscript('');
      if (!opts?.pendingActionId) {
        appendTurn({ role: 'user', text });
      }

      const controller = new AbortController();
      abortRef.current = controller;
      setPhase('thinking');

      try {
        const response = await sendSkydiveCommand(
          {
            transcript: text,
            active_window: targetAppRef.current,
            include_screen: includeScreenRef.current,
            conversation_id: conversationIdRef.current,
            confirmed: opts?.confirmed,
            pending_action_id: opts?.pendingActionId,
            action_hash: opts?.actionHash,
          },
          controller.signal,
        );

        if (abortRef.current !== controller) return;
        abortRef.current = null;

        if (response.exit_skydive) {
          handleExit();
          return;
        }

        if (response.target_app) {
          setTargetApp(response.target_app);
        }

        if (Array.isArray(response.annotations) && response.annotations.length > 0) {
          setAnnotations(response.annotations);
        }

        if (response.actions_taken.some((a) => a.status === 'executed')) {
          setPhase('acting');
        }

        if (response.needs_confirmation) {
          setPendingApproval(response.pending_approval ?? null);
          setPhase('awaiting_confirmation');
        } else {
          setPendingApproval(null);
        }

        appendTurn({
          role: 'ultron',
          text: response.reply_text,
          targetApp: response.target_app,
          actions: response.actions_taken,
        });

        speakReply(response.reply_text);
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return;
        const msg = err instanceof Error ? err.message : 'Skydive request failed';
        setErrorNote(msg);
        appendTurn({ role: 'system', text: msg });
        setPhase(pausedRef.current ? 'idle' : 'listening');
      }
    },
    [appendTurn, handleExit, speakReply, stopInFlight],
  );

  // Sync Tauri / standalone Chrome window bounds & alwaysOnTop state
  useEffect(() => {
    void syncSkydiveWindow({
      active: isSkydiveActive,
      expanded,
      standaloneWindow,
    });
  }, [isSkydiveActive, expanded, standaloneWindow]);

  // Sync server dormant/active state + active target window title
  useEffect(() => {
    if (!isSkydiveActive) return;
    let cancelled = false;
    void toggleSkydiveMode({ active: true })
      .then((res) => {
        if (cancelled) return;
        if (res.active_window) setTargetApp(res.active_window);
        if (res.conversation_id) conversationIdRef.current = res.conversation_id;
      })
      .catch(() => {});

    const poll = window.setInterval(() => {
      void fetchSkydiveStatus()
        .then((st) => {
          if (cancelled) return;
          if (st.active_window) setTargetApp(st.active_window);
          if (st.pending_confirmation) setPendingApproval(st.pending_confirmation);
        })
        .catch(() => {});
    }, 3500);

    return () => {
      cancelled = true;
      window.clearInterval(poll);
    };
  }, [isSkydiveActive]);

  // Audio level meter for waveform visualization when listening
  useEffect(() => {
    if (!isSkydiveActive || paused) {
      if (meterTimerRef.current) {
        window.clearInterval(meterTimerRef.current);
        meterTimerRef.current = null;
      }
      if (audioStreamRef.current) {
        audioStreamRef.current.getTracks().forEach((t) => t.stop());
        audioStreamRef.current = null;
      }
      if (audioCtxRef.current) {
        void audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
      setBars(INITIAL_BARS);
      return;
    }

    let cancelled = false;
    const startMeter = async () => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        audioStreamRef.current = stream;
        const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!Ctx) return;
        const ctx = new Ctx();
        audioCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 32;
        source.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);

        meterTimerRef.current = window.setInterval(() => {
          analyser.getByteFrequencyData(data);
          const next = Array.from({ length: 7 }, (_, i) => {
            const raw = (data[i % data.length] ?? 0) / 255;
            return Math.max(0.16, Math.min(1, raw * 1.45));
          });
          setBars(next);
        }, 75);
      } catch {
        // Keep clean idle bars when mic audio permission isn't granted
      }
    };

    void startMeter();
    return () => {
      cancelled = true;
      if (meterTimerRef.current) {
        window.clearInterval(meterTimerRef.current);
        meterTimerRef.current = null;
      }
      if (audioStreamRef.current) {
        audioStreamRef.current.getTracks().forEach((t) => t.stop());
        audioStreamRef.current = null;
      }
      if (audioCtxRef.current) {
        void audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
    };
  }, [isSkydiveActive, paused]);

  // Continuous voice recognition loop with barge-in support
  useEffect(() => {
    if (!isSkydiveActive || paused) {
      if (restartTimerRef.current) {
        window.clearTimeout(restartTimerRef.current);
        restartTimerRef.current = null;
      }
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {
          // Ignore already stopped instances
        }
        recognitionRef.current = null;
      }
      if (!isSkydiveActive) {
        setPaused(false);
        setPhase('idle');
      }
      return;
    }

    const win = window as unknown as {
      SpeechRecognition?: SpeechCtor;
      webkitSpeechRecognition?: SpeechCtor;
    };
    const Recognition = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!Recognition) {
      setMicSupported(false);
      setPhase('idle');
      return;
    }

    setMicSupported(true);
    let stopped = false;

    const bootRecognition = () => {
      if (stopped || !activeRef.current || pausedRef.current) return;
      const rec = new Recognition();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = 'en-IN';
      recognitionRef.current = rec;
      if (phaseRef.current === 'idle') setPhase('listening');

      rec.onresult = (ev) => {
        let interim = '';
        let finalText = '';
        for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
          const item = ev.results[i];
          const piece = item?.[0]?.transcript || '';
          if (item.isFinal) finalText += piece;
          else interim += piece;
        }

        if (interim.trim()) {
          // Instant voice barge-in while Ultron is speaking or thinking
          if (phaseRef.current === 'speaking' || phaseRef.current === 'thinking') {
            stopInFlight();
            setPhase('listening');
          }
          setLiveTranscript(interim.trim());
        }

        if (finalText.trim()) {
          void submitTranscript(finalText.trim());
        }
      };

      rec.onerror = (ev) => {
        if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
          setMicSupported(false);
          setPaused(true);
          setPhase('idle');
          setErrorNote('Microphone access denied; use the text bar below.');
        }
      };

      rec.onend = () => {
        if (stopped || !activeRef.current || pausedRef.current) return;
        restartTimerRef.current = window.setTimeout(bootRecognition, 250);
      };

      try {
        rec.start();
        setPhase('listening');
      } catch {
        // Ignore rapid restart contention
      }
    };

    bootRecognition();
    return () => {
      stopped = true;
      if (restartTimerRef.current) {
        window.clearTimeout(restartTimerRef.current);
        restartTimerRef.current = null;
      }
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {
          // Ignore
        }
        recognitionRef.current = null;
      }
    };
  }, [isSkydiveActive, paused, stopInFlight, submitTranscript]);

  if (!isSkydiveActive) return null;

  const statusLabel =
    phase === 'acting'
      ? `Acting in ${targetApp}`
      : phase === 'awaiting_confirmation'
        ? 'Awaiting Confirmation'
        : phase === 'listening'
          ? 'Listening'
          : phase === 'thinking'
            ? 'Thinking'
            : phase === 'speaking'
              ? 'Speaking'
              : 'Idle';

  const statusTone =
    phase === 'awaiting_confirmation'
      ? '#f59e0b'
      : phase === 'acting'
        ? '#3ddc97'
        : phase === 'listening' || phase === 'speaking'
          ? '#22d3ee'
          : phase === 'thinking'
            ? '#a78bfa'
            : '#94a3b8';

  const wrapperClass = standaloneWindow
    ? 'fixed inset-0 flex flex-col bg-[#0b1018]/96 text-slate-100 select-none'
    : `fixed bottom-5 right-5 z-50 flex flex-col rounded-2xl border border-white/15 bg-[#0b1018]/95 text-slate-100 shadow-2xl backdrop-blur-xl transition-transform duration-150 ${
        expanded ? 'w-[420px] h-[640px] max-h-[88vh]' : 'w-[420px] min-h-[180px]'
      } max-w-[calc(100vw-24px)]`;

  return (
    <>
      <ScreenOverlay annotations={annotations} clearToken={overlayClearToken} />
      <aside
        role="dialog"
        aria-label="Ultron Skydive Mode floating voice overlay"
        data-testid="skydive-overlay"
        className={wrapperClass}
      >
        {/* Top bar — draggable in Tauri desktop shell */}
        <div
          onMouseDown={(e) => {
            if ((e.target as HTMLElement).closest('button, input')) return;
            void startSkydiveWindowDrag();
          }}
          className="flex items-center justify-between gap-2 px-4 py-3 border-b border-white/10 cursor-grab active:cursor-grabbing"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <GripHorizontal size={14} className="text-slate-500 shrink-0" aria-hidden="true" />
            <span className="text-sm font-semibold tracking-tight text-white whitespace-nowrap shrink-0">
              Skydive
            </span>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <span
              className="text-xs font-medium truncate"
              style={{ color: statusTone }}
              data-testid="skydive-status-label"
            >
              {statusLabel}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setIncludeScreen((s) => !s)}
              aria-pressed={includeScreen}
              title={includeScreen ? 'Screen context enabled' : 'Screen context disabled'}
              className={`px-2 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                includeScreen
                  ? 'bg-cyan-500/15 text-cyan-300 border border-cyan-400/30'
                  : 'bg-white/5 text-slate-400 border border-white/10 hover:text-slate-200'
              }`}
            >
              <Monitor size={13} aria-hidden="true" />
              <span>Screen</span>
            </button>

            <button
              type="button"
              onClick={() => setExpanded((e) => !e)}
              title={expanded ? 'Collapse bar (420×180)' : 'Expand panel (420×640)'}
              aria-label={expanded ? 'Collapse Skydive overlay' : 'Expand Skydive overlay'}
              className="p-1.5 rounded-lg bg-white/5 border border-white/10 text-slate-300 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
            >
              {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>

            <button
              type="button"
              onClick={handleExit}
              title="Exit Skydive Mode (Ctrl+Shift+U)"
              className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white/5 border border-white/10 text-slate-300 hover:text-white hover:bg-white/10 transition-colors cursor-pointer flex items-center gap-1 whitespace-nowrap shrink-0"
            >
              <X size={13} aria-hidden="true" />
              <span>Exit Skydive</span>
            </button>
          </div>
        </div>

        {/* Compact Voice Bar Body */}
        <div className="px-4 py-3 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            {/* Waveform & Target App Metadata */}
            <div className="flex items-center gap-3 min-w-0 flex-1">
              <div
                className="flex items-end gap-0.5 h-6 px-2 py-1 rounded-md bg-white/[0.04] border border-white/10 shrink-0"
                aria-hidden="true"
              >
                {bars.map((val, idx) => (
                  <span
                    key={idx}
                    className="w-1 rounded-full transition-transform duration-100 origin-bottom"
                    style={{
                      height: '16px',
                      transform: `scaleY(${paused ? 0.2 : val})`,
                      backgroundColor: statusTone,
                    }}
                  />
                ))}
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-xs text-slate-400 truncate">
                  <span>Target</span>
                  <span aria-hidden="true">·</span>
                  <span className="text-slate-200 font-medium truncate" title={targetApp}>
                    {targetApp}
                  </span>
                </div>
                <p
                  className="text-sm text-slate-100 truncate mt-0.5"
                  data-testid="skydive-live-transcript"
                >
                  {liveTranscript
                    ? liveTranscript
                    : paused
                      ? 'Voice paused — resume or type below.'
                      : !micSupported
                        ? 'Browser SpeechRecognition unavailable — type a command below.'
                        : turns.length > 0
                          ? turns[turns.length - 1].text
                          : 'Listening for voice command...'}
                </p>
              </div>
            </div>

            {/* Pause / Resume & Stop Controls */}
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => {
                  const next = !paused;
                  setPaused(next);
                  setPhase(next ? 'idle' : 'listening');
                }}
                title={paused ? 'Resume listening' : 'Pause listening'}
                aria-label={paused ? 'Resume listening' : 'Pause listening'}
                className="p-2 rounded-lg bg-white/5 border border-white/10 text-slate-200 hover:bg-white/10 transition-colors cursor-pointer shrink-0"
              >
                {paused ? <Play size={14} /> : <Pause size={14} />}
              </button>

              <button
                type="button"
                onClick={() => {
                  stopInFlight();
                  setLiveTranscript('');
                  setPhase(paused ? 'idle' : 'listening');
                }}
                title="Stop current speech or action"
                aria-label="Stop active action"
                className="p-2 rounded-lg bg-rose-500/15 border border-rose-400/30 text-rose-300 hover:bg-rose-500/25 transition-colors cursor-pointer shrink-0"
              >
                <Square size={14} />
              </button>
            </div>
          </div>

          {/* Pending Voice/Button Confirmation Gate */}
          {pendingApproval && (
            <div
              className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-amber-400/35 bg-amber-500/10"
              data-testid="skydive-confirmation-bar"
            >
              <div className="flex items-center gap-2 min-w-0">
                <ShieldAlert size={15} className="text-amber-300 shrink-0" aria-hidden="true" />
                <span className="text-xs text-amber-100 truncate">
                  {pendingApproval.summary}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    void submitTranscript('confirm', {
                      confirmed: true,
                      pendingActionId: pendingApproval.id,
                      actionHash: pendingApproval.actionHash,
                    })
                  }
                  className="px-2.5 py-1 rounded-md text-xs font-medium bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/30 cursor-pointer whitespace-nowrap shrink-0 flex items-center gap-1"
                >
                  <Check size={12} aria-hidden="true" />
                  <span>Confirm</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void submitTranscript('cancel', {
                      confirmed: false,
                      pendingActionId: pendingApproval.id,
                      actionHash: pendingApproval.actionHash,
                    })
                  }
                  className="px-2.5 py-1 rounded-md text-xs font-medium bg-white/5 border border-white/15 text-slate-300 hover:bg-white/10 cursor-pointer whitespace-nowrap shrink-0"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {errorNote && (
            <p className="text-xs text-rose-300 truncate" role="status">
              {errorNote}
            </p>
          )}
        </div>

        {/* Expanded Panel (420×640): Conversation Thread, Target App Override & Command Input */}
        {expanded && (
          <div className="flex-1 min-h-0 flex flex-col border-t border-white/10">
            <div className="px-4 py-2 flex items-center gap-2 border-b border-white/10 text-xs">
              <label htmlFor="skydive-target-app" className="text-slate-400 whitespace-nowrap shrink-0">
                Target window
              </label>
              <input
                id="skydive-target-app"
                type="text"
                value={targetApp}
                onChange={(e) => setTargetApp(e.target.value)}
                placeholder="VS Code, Chrome, Terminal..."
                className="flex-1 bg-white/5 border border-white/10 rounded-md px-2.5 py-1 text-xs text-slate-100 outline-none focus:border-cyan-400/60"
              />
            </div>

            <div className="flex-1 overflow-y-auto px-4 py-3 flex flex-col gap-3">
              {turns.length === 0 ? (
                <div className="text-xs text-slate-400 py-6 text-center leading-relaxed">
                  Speak any continuation command (for example, “type console.log ready”, “save this file”, or “what is this error on screen”). Say “exit skydive” anytime to collapse.
                </div>
              ) : (
                turns.map((turn) => (
                  <div
                    key={turn.id}
                    className={`flex flex-col gap-1 text-xs ${
                      turn.role === 'user' ? 'items-end' : 'items-start'
                    }`}
                  >
                    <span className="text-[11px] text-slate-500">
                      {turn.role === 'user'
                        ? 'You'
                        : turn.role === 'ultron'
                          ? `Ultron${turn.targetApp ? ` · ${turn.targetApp}` : ''}`
                          : 'Notice'}
                    </span>
                    <div
                      className={`px-3 py-2 rounded-xl max-w-[92%] leading-relaxed ${
                        turn.role === 'user'
                          ? 'bg-cyan-500/15 border border-cyan-400/25 text-slate-100'
                          : turn.role === 'system'
                            ? 'bg-rose-500/10 border border-rose-400/25 text-rose-200'
                            : 'bg-white/[0.04] border border-white/10 text-slate-200'
                      }`}
                    >
                      {turn.text}
                    </div>
                    {turn.actions && turn.actions.length > 0 && (
                      <div className="flex flex-col gap-1 text-[11px] text-slate-400 pl-1">
                        {turn.actions.map((act, idx) => (
                          <div key={idx} className="font-mono tabular-nums">
                            {act.tool} · {act.status} · {act.detail}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!draftInput.trim()) return;
                const val = draftInput;
                setDraftInput('');
                void submitTranscript(val);
              }}
              className="px-3 py-2.5 border-t border-white/10 flex items-center gap-2"
            >
              <span className="text-slate-400 shrink-0" aria-hidden="true">
                {paused || !micSupported ? <MicOff size={15} /> : <Mic size={15} className="text-cyan-400" />}
              </span>
              <input
                type="text"
                value={draftInput}
                onChange={(e) => setDraftInput(e.target.value)}
                placeholder={`Command ${targetApp}...`}
                className="flex-1 bg-white/5 border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 outline-none focus:border-cyan-400/60"
              />
              <button
                type="submit"
                disabled={!draftInput.trim()}
                aria-label="Send Skydive command"
                className="px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500/20 border border-cyan-400/35 text-cyan-200 hover:bg-cyan-500/30 disabled:opacity-40 cursor-pointer whitespace-nowrap shrink-0 flex items-center gap-1"
              >
                <Send size={13} aria-hidden="true" />
                <span>Send</span>
              </button>
            </form>
          </div>
        )}
      </aside>
    </>
  );
}
