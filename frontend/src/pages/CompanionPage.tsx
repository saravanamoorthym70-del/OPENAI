import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  Hand,
  ListChecks,
  Mic,
  MicOff,
  OctagonX,
  Radio,
  Send,
  Sparkles,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  analyzeCompanionScreen,
  cancelLiveTask,
  clearCompanionHistory,
  connectLocalAgent,
  decideCompanionApproval,
  decideUaeVoiceApproval,
  disconnectLocalAgent,
  emergencyStopUnifiedVoice,
  executeCompanionTool,
  executeCompanionVoiceCommand,
  fetchCapabilityMatrix,
  fetchCompanionApprovals,
  fetchCompanionHistory,
  fetchCompanionStatus,
  findSemanticElement,
  ingestVisualFrame,
  interruptUnifiedVoice,
  planCompanionGoal,
  releaseVisualFrame,
  runLiveTask,
  streamCompanionChat,
  synthesizeCompanionTts,
  triggerCompanionStop,
  updateDesktopSession,
  type ApprovalRecord,
  type CapabilityMatrixRow,
  type CompanionActivityEntry,
  type CompanionLanguage,
  type CompanionStatus,
  type CompanionTaskPlan,
  type DesktopSessionSnapshot,
  type ExecutionStage,
  type LiveTaskSnapshot,
  type PlannedStep,
  type ScreenAnalysisResult,
  type ScreenControlHighlight,
  type UnifiedVoiceResponse,
  type VoiceCommandStageEvent,
} from '../lib/companionApi';
import {
  applyAccessibilityClasses,
  loadAccessibilitySettings,
  saveAccessibilitySettings,
  type AccessibilitySettings,
} from '../lib/accessibility';
import { parseCommandIntent } from '../lib/ultronControl';
import { startSpeechSynthesisKeepAlive } from '../lib/commandPipeline';
import { computeSafeSpeechRate, isFastSynthVoice } from '../lib/tts';
import { DesktopSessionBar } from '../components/Companion/DesktopSessionBar';
import { VisualOverlayPreview } from '../components/Companion/VisualOverlayPreview';
import { UrdieRealtimePanel } from '../components/Companion/UrdieRealtimePanel';
import { TaskExecutionPanel } from '../components/Companion/TaskExecutionPanel';
import { SmartScreenReaderBar } from '../components/Companion/SmartScreenReaderBar';
import { DesktopBridgePanel } from '../components/Companion/DesktopBridgePanel';
import { WorkspaceSuitePanel } from '../components/Companion/WorkspaceSuitePanel';

interface ChatTurn {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  provider?: string;
  stages?: VoiceCommandStageEvent[];
  finalStage?: ExecutionStage;
  ts: number;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: {
    resultIndex: number;
    results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
  }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

const STARTER_PROMPTS = [
  "Explain what's on my screen",
  'Summarize any errors visible here',
  'Screen-la enna irukku sollunga',
  'Increase display brightness to 80%',
];

export function CompanionPage() {
  const navigate = useNavigate();

  // Server & bridge state
  const [status, setStatus] = useState<CompanionStatus | null>(null);
  const [matrix, setMatrix] = useState<CapabilityMatrixRow[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [history, setHistory] = useState<CompanionActivityEntry[]>([]);
  const [bridgeMessage, setBridgeMessage] = useState<string | null>(null);
  const [connectingAgent, setConnectingAgent] = useState(false);

  // Conversation & planner state
  const [messages, setMessages] = useState<ChatTurn[]>([
    {
      id: 'welcome',
      role: 'system',
      content:
        'Ultron Desktop Companion is ready. Speak naturally or type in English, Tamil (தமிழ்), or Tanglish. Share a screen/window to ask visual questions, or pair the Local Linux Agent for allowlisted desktop control.',
      ts: Date.now(),
    },
  ]);
  const [draft, setDraft] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [taskPlan, setTaskPlan] = useState<CompanionTaskPlan | null>(null);
  const [activeStepLabel, setActiveStepLabel] = useState<string | null>(null);
  const [progressPercent, setProgressPercent] = useState<number | null>(null);

  // Voice & language controls
  const [language, setLanguage] = useState<CompanionLanguage>('en-IN');
  const [provider, setProvider] = useState<'auto' | 'gemini' | 'ollama'>('auto');
  const [speakReplies, setSpeakReplies] = useState(true);
  const [speechRate, setSpeechRate] = useState(0.88);
  const [browserVoice, setBrowserVoice] = useState('');
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [micActive, setMicActive] = useState(false);
  const [continuousMode, setContinuousMode] = useState(false);
  const [continuousPermissionPrompt, setContinuousPermissionPrompt] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [micNotice, setMicNotice] = useState<string | null>(null);
  const [unifiedTurn, setUnifiedTurn] = useState<UnifiedVoiceResponse | null>(null);
  const [voiceConversationId] = useState(() => `conv_${Date.now()}`);

  // Screen awareness & Phase 2 live session state (strictly ephemeral in memory)
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const [streamActive, setStreamActive] = useState(false);
  const [captureMode, setCaptureMode] = useState<'full' | 'window'>('full');
  const [sessionState, setSessionState] = useState<DesktopSessionSnapshot | null>(null);
  const [liveTask, setLiveTask] = useState<LiveTaskSnapshot | null>(null);
  const [taskBusy, setTaskBusy] = useState(false);
  const [capturedFrame, setCapturedFrame] = useState<string | null>(null);
  const [lastFrameSignature, setLastFrameSignature] = useState<string>('');
  const [frameChanged, setFrameChanged] = useState(true);
  const [ocrText, setOcrText] = useState<string>('');
  const [accessibilitySummary, setAccessibilitySummary] = useState<string>('');
  const [analyzingScreen, setAnalyzingScreen] = useState(false);
  const [screenAnalysis, setScreenAnalysis] = useState<ScreenAnalysisResult | null>(null);

  // Collaboration & accessibility state
  const [collaborationMode, setCollaborationMode] = useState(true);
  const [a11y, setA11y] = useState<AccessibilitySettings>(loadAccessibilitySettings);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [stopSignalGeneration, setStopSignalGeneration] = useState(0);

  // Runtime refs
  const abortRef = useRef<AbortController | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const replyAudioRef = useRef<HTMLAudioElement | null>(null);
  const keepAliveCleanupRef = useRef<(() => void) | null>(null);
  const continuousRef = useRef(false);
  continuousRef.current = continuousMode;
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const announce = useCallback(
    (msg: string) => {
      if (a11y.screenReaderAnnouncements) {
        setLiveAnnouncement(msg);
      }
    },
    [a11y.screenReaderAnnouncements],
  );

  // Apply accessibility settings to document root
  useEffect(() => {
    applyAccessibilityClasses(a11y);
    saveAccessibilitySettings(a11y);
  }, [a11y]);

  const handleUpdateA11y = useCallback((patch: Partial<AccessibilitySettings>) => {
    setA11y((prev) => ({ ...prev, ...patch }));
  }, []);

  // Load browser speech voices
  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const loadVoices = () => setVoices(window.speechSynthesis.getVoices());
    loadVoices();
    window.speechSynthesis.onvoiceschanged = loadVoices;
    return () => {
      window.speechSynthesis.onvoiceschanged = null;
    };
  }, []);

  // Refresh server status, capability matrix, approvals, history
  const refreshAll = useCallback(async () => {
    try {
      const [st, cap, apr, hist] = await Promise.all([
        fetchCompanionStatus(),
        fetchCapabilityMatrix(),
        fetchCompanionApprovals(),
        fetchCompanionHistory(),
      ]);
      setStatus(st);
      if (st.session) setSessionState(st.session);
      if (st.task) setLiveTask(st.task);
      setMatrix(cap.matrix);
      setApprovals(apr.approvals);
      setHistory(hist.history);
    } catch {
      // Keep previous snapshot cleanly if offline
    }
  }, []);

  useEffect(() => {
    void refreshAll();
    const timer = window.setInterval(() => void refreshAll(), 12000);
    return () => window.clearInterval(timer);
  }, [refreshAll]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: a11y.reducedMotion ? 'auto' : 'smooth' });
  }, [messages, a11y.reducedMotion]);

  // Stop speech output cleanly
  const stopAudioOutput = useCallback(() => {
    keepAliveCleanupRef.current?.();
    keepAliveCleanupRef.current = null;
    if (replyAudioRef.current) {
      replyAudioRef.current.pause();
      replyAudioRef.current.src = '';
      replyAudioRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore
      }
    }
  }, []);

  // Stop microphone cleanly
  const stopListening = useCallback(() => {
    continuousRef.current = false;
    setContinuousMode(false);
    setMicActive(false);
    setInterimTranscript('');
    if (recognitionRef.current) {
      try {
        recognitionRef.current.onend = null;
        recognitionRef.current.stop();
      } catch {
        // Ignore
      }
      recognitionRef.current = null;
    }
  }, []);

  // Priority Global Stop (highest-priority action everywhere)
  const handlePriorityStop = useCallback(
    async (reason = 'User triggered Stop', releaseMic = false) => {
      abortRef.current?.abort();
      abortRef.current = null;
      setStreaming(false);
      setActiveStepLabel(null);
      setProgressPercent(null);
      stopAudioOutput();
      setStopSignalGeneration((g) => g + 1);
      if (releaseMic) {
        stopListening();
      }

      try {
        const [res] = await Promise.all([
          triggerCompanionStop(reason),
          emergencyStopUnifiedVoice(reason).catch(() => null),
        ]);
        if (res.session) setSessionState(res.session);
        if (res.task) setLiveTask(res.task);
        setUnifiedTurn((prev) =>
          prev
            ? {
                ...prev,
                execution_status: 'cancelled',
                pendingApprovals: [],
                spoken_response: 'Emergency stop triggered.',
              }
            : prev,
        );
        setMessages((prev) => [
          ...prev,
          {
            id: `sys_${Date.now()}`,
            role: 'system',
            content: `Stopped immediately (gen #${res.generation}). Cancelled ${res.cancelledApprovals} pending confirmation(s) and aborted ${res.abortedStreams} active stream(s).`,
            ts: Date.now(),
          },
        ]);
        announce('Ultron stopped immediately.');
      } catch {
        announce('Stopped local playback and streams.');
      }
      void refreshAll();
    },
    [announce, refreshAll, stopAudioOutput, stopListening],
  );

  // Global Esc & Ctrl+Shift+X priority Stop shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (streaming || activeStepLabel || micActive || liveTask?.state === 'EXECUTING')) {
        e.preventDefault();
        void handlePriorityStop('Escape key Stop', false);
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'x') {
        e.preventDefault();
        void handlePriorityStop('Ctrl+Shift+X Stop', true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeStepLabel, handlePriorityStop, liveTask?.state, micActive, streaming]);

  // Collaboration mode: detect manual mouse/keyboard input during automated execution and yield control immediately
  useEffect(() => {
    if (!collaborationMode || (!activeStepLabel && liveTask?.state !== 'EXECUTING')) return;
    const onUserTakeover = (ev: Event) => {
      if (ev instanceof KeyboardEvent && ev.key === 'Escape') return;
      setActiveStepLabel(null);
      setProgressPercent(null);
      void updateDesktopSession({
        action: 'manual_takeover',
        reason: 'User manual input detected — paused conflicting automation.',
      })
        .then((res) => {
          if (res.session) setSessionState(res.session);
          if (res.task) setLiveTask(res.task);
        })
        .catch(() => {});
      announce('Paused automated step because you took manual control.');
    };
    window.addEventListener('pointerdown', onUserTakeover, { once: true });
    window.addEventListener('keydown', onUserTakeover, { once: true });
    return () => {
      window.removeEventListener('pointerdown', onUserTakeover);
      window.removeEventListener('keydown', onUserTakeover);
    };
  }, [activeStepLabel, announce, collaborationMode, liveTask?.state]);

  // Cleanup media streams & audio on unmount
  useEffect(
    () => () => {
      abortRef.current?.abort();
      stopAudioOutput();
      stopListening();
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
    },
    [stopAudioOutput, stopListening],
  );

  // Speak assistant reply (Gemini neural TTS when configured -> automatic Browser SpeechSynthesis fallback)
  const speakText = useCallback(
    async (text: string) => {
      if (!speakReplies || !text.trim()) return;
      stopAudioOutput();
      const cleaned = text.replace(/[*_`#>-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1200);
      if (!cleaned) return;

      if (status?.gemini.configured) {
        try {
          const tts = await synthesizeCompanionTts({ text: cleaned, language });
          if (tts?.audioBase64) {
            const audio = new Audio(`data:${tts.mimeType};base64,${tts.audioBase64}`);
            audio.playbackRate = speechRate;
            replyAudioRef.current = audio;
            await audio.play();
            return;
          }
        } catch {
          // Fallback transparently to browser voice
        }
      }

      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        const utter = new SpeechSynthesisUtterance(cleaned);
        const list = window.speechSynthesis.getVoices();
        const isTamil = language === 'ta-IN' || /[\u0B80-\u0BFF]/.test(cleaned);
        const isHindi = language === 'hi-IN' || /[\u0900-\u097F]/.test(cleaned);
        const chosen =
          (browserVoice ? list.find((v) => v.name === browserVoice) : undefined) ||
          (isTamil ? list.find((v) => v.lang.toLowerCase().startsWith('ta') && !isFastSynthVoice(v)) : undefined) ||
          (isTamil ? list.find((v) => v.lang.toLowerCase().startsWith('ta')) : undefined) ||
          (isHindi ? list.find((v) => v.lang.toLowerCase().startsWith('hi') && !isFastSynthVoice(v)) : undefined) ||
          (isHindi ? list.find((v) => v.lang.toLowerCase().startsWith('hi')) : undefined) ||
          list.find((v) => v.lang.toLowerCase().startsWith('en') && !isFastSynthVoice(v)) ||
          list.find((v) => v.lang.toLowerCase().startsWith('en'));
        if (chosen) utter.voice = chosen;
        utter.lang = isTamil ? 'ta-IN' : isHindi ? 'hi-IN' : 'en-IN';
        utter.rate = computeSafeSpeechRate(speechRate, chosen);
        keepAliveCleanupRef.current = startSpeechSynthesisKeepAlive();
        utter.onend = utter.onerror = () => {
          keepAliveCleanupRef.current?.();
          keepAliveCleanupRef.current = null;
        };
        try {
          window.speechSynthesis.speak(utter);
        } catch {
          // Ignore browser autoplay restrictions
        }
      }
    },
    [browserVoice, language, speakReplies, speechRate, status?.gemini.configured, stopAudioOutput],
  );

  // Capture ephemeral frame from browser getDisplayMedia stream (downscaled to max 1024px for Intel Iris Xe efficiency)
  const grabCurrentBrowserFrame = useCallback((): string | null => {
    const video = videoRef.current;
    if (!streamActive || !video || video.videoWidth === 0 || video.videoHeight === 0) {
      return capturedFrame;
    }
    const maxW = 1024;
    const scale = Math.min(1, maxW / video.videoWidth);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return capturedFrame;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.76);
    const sig = `${dataUrl.length}:${dataUrl.slice(64, 160)}:${dataUrl.slice(-96)}`;
    setFrameChanged(sig !== lastFrameSignature);
    setLastFrameSignature(sig);
    setCapturedFrame(dataUrl);
    return dataUrl;
  }, [capturedFrame, lastFrameSignature, streamActive]);

  const syncEphemeralFrame = useCallback(
    async (imageDataUrl: string, authorizeNow = false) => {
      try {
        const res = await ingestVisualFrame({
          imageDataUrl,
          ocrText: ocrText || undefined,
          mode: captureMode,
          source: 'browser',
          authorizeNow,
          geminiVisionAuthorized: authorizeNow ? true : Boolean(sessionState?.geminiVisionAuthorized),
        });
        if (res.session) setSessionState(res.session);
        if (typeof res.changed === 'boolean') setFrameChanged(res.changed);
      } catch {
        // Keep local preview resilient
      }
    },
    [captureMode, ocrText, sessionState?.geminiVisionAuthorized],
  );

  // User-controlled periodic capture interval with automatic identical-frame skipping
  useEffect(() => {
    const intervalSec = sessionState?.captureIntervalSec ?? 0;
    const pausedOrStopped =
      sessionState?.state === 'paused' || sessionState?.state === 'stopped' || sessionState?.state === 'error';
    if (intervalSec <= 0 || pausedOrStopped || (!streamActive && !status?.localAgent.connected)) {
      return;
    }
    const timer = window.setInterval(() => {
      if (streamActive) {
        const frame = grabCurrentBrowserFrame();
        if (frame) void syncEphemeralFrame(frame, false);
      } else if (status?.localAgent.connected) {
        void executeCompanionTool({
          tool: 'capture_screen',
          args: { mode: captureMode, maxWidth: 1024 },
          summary: `Periodic ${captureMode} capture via Local Linux Agent`,
        }).then((resp) => {
          if (resp.executed && typeof resp.result?.imageDataUrl === 'string') {
            setCapturedFrame(resp.result.imageDataUrl);
            setFrameChanged(Boolean(resp.result.changed ?? true));
            void refreshAll();
          }
        });
      }
    }, intervalSec * 1000);
    return () => window.clearInterval(timer);
  }, [
    captureMode,
    grabCurrentBrowserFrame,
    refreshAll,
    sessionState?.captureIntervalSec,
    sessionState?.state,
    status?.localAgent.connected,
    streamActive,
    syncEphemeralFrame,
  ]);

  const handleStartBrowserShare = async () => {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setBridgeMessage('Screen sharing is not supported by this browser.');
      return;
    }
    try {
      const reqRes = await updateDesktopSession({ action: 'request_permission' }).catch(() => null);
      if (reqRes?.session) setSessionState(reqRes.session);

      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 4, max: 8 } },
        audio: false,
      });
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        setStreamActive(false);
        mediaStreamRef.current = null;
        setCapturedFrame(null);
        void releaseVisualFrame();
        void updateDesktopSession({ action: 'end_session' }).then((res) => {
          if (res.session) setSessionState(res.session);
          if (res.task) setLiveTask(res.task);
        });
      });
      setStreamActive(true);
      const grantRes = await updateDesktopSession({
        action: 'grant_permission',
        geminiVisionAuthorized: true,
      }).catch(() => null);
      if (grantRes?.session) setSessionState(grantRes.session);

      // Push initial frame into ephemeral server visual context once video dimensions settle
      window.setTimeout(() => {
        const video = videoRef.current;
        if (!video || video.videoWidth === 0) return;
        const maxW = 1024;
        const scale = Math.min(1, maxW / video.videoWidth);
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.76);
        setCapturedFrame(dataUrl);
        void syncEphemeralFrame(dataUrl, true);
      }, 350);

      announce('Authorized browser screen preview started.');
    } catch {
      const denyRes = await updateDesktopSession({ action: 'deny_permission' }).catch(() => null);
      if (denyRes?.session) setSessionState(denyRes.session);
      setBridgeMessage('Screen sharing permission was cancelled or denied by user.');
    }
  };

  const handleStopBrowserShare = () => {
    mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
    mediaStreamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setStreamActive(false);
    setCapturedFrame(null);
    void releaseVisualFrame();
    void updateDesktopSession({ action: 'end_session' })
      .then((res) => {
        if (res.session) setSessionState(res.session);
        if (res.task) setLiveTask(res.task);
      })
      .catch(() => {});
    announce('Screen sharing stopped and temporary capture memory released.');
  };

  const handleSessionAction = async (payload: Parameters<typeof updateDesktopSession>[0]) => {
    if (payload.action === 'end_session') {
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;
      setStreamActive(false);
      setCapturedFrame(null);
      setScreenAnalysis(null);
      setOcrText('');
      setAccessibilitySummary('');
      await releaseVisualFrame().catch(() => {});
    }
    const res = await updateDesktopSession(payload);
    if (res.session) setSessionState(res.session);
    if (res.task) setLiveTask(res.task);
    if (payload.action === 'manual_takeover') {
      setActiveStepLabel(null);
      setProgressPercent(null);
      setBridgeMessage('Manual takeover active — automated desktop actions paused.');
      announce('Manual takeover active.');
    } else if (payload.action === 'end_session') {
      setBridgeMessage('Desktop session ended and ephemeral visual buffers released.');
      announce('Desktop session ended.');
    }
    void refreshAll();
  };

  const handleCaptureViaLocalAgent = async () => {
    setAnalyzingScreen(true);
    try {
      const resp = await executeCompanionTool({
        tool: 'capture_screen',
        args: { mode: captureMode, maxWidth: 1024 },
        summary: `Capture ephemeral ${captureMode} desktop frame via Local Linux Agent`,
      });
      if (resp.executed && typeof resp.result?.imageDataUrl === 'string') {
        setCapturedFrame(resp.result.imageDataUrl);
        setFrameChanged(Boolean(resp.result.changed ?? true));
        announce('Captured ephemeral desktop frame from Linux agent.');
      } else {
        setBridgeMessage(resp.detail || resp.error || 'Local Linux agent capture unavailable.');
      }
    } finally {
      setAnalyzingScreen(false);
      void refreshAll();
    }
  };

  const handleCaptureAndAnalyze = async (customPrompt?: string) => {
    const frame = grabCurrentBrowserFrame();
    if (!frame && !ocrText && !accessibilitySummary) {
      setBridgeMessage('Share a screen/window or capture from the Local Linux Agent first.');
      return;
    }
    if (!sessionState?.geminiVisionAuthorized) {
      setBridgeMessage('Enable "Allow Gemini Vision" in the Desktop Session bar before sending screen frames to Gemini.');
      return;
    }
    if (frame) {
      await syncEphemeralFrame(frame, false);
    }
    setAnalyzingScreen(true);
    setActiveStepLabel('Analyzing current screen frame...');
    setProgressPercent(45);
    try {
      const result = await analyzeCompanionScreen({
        imageDataUrl: frame ?? undefined,
        ocrText: ocrText || undefined,
        accessibilitySummary: accessibilitySummary || undefined,
        prompt: customPrompt,
        language,
        authorized: true,
      });
      setScreenAnalysis(result);
      setActiveStepLabel(null);
      setProgressPercent(null);
      setMessages((prev) => [
        ...prev,
        {
          id: `vis_${Date.now()}`,
          role: 'assistant',
          provider: result.source,
          content: `${result.summary}${
            result.errorsDetected.length > 0
              ? `\n\nErrors detected: ${result.errorsDetected.join('; ')}`
              : ''
          }`,
          ts: Date.now(),
        },
      ]);
      announce(`Screen analyzed: ${result.visibleApp}. ${result.summary}`);
      if (speakReplies && result.source === 'gemini') {
        void speakText(result.summary);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Screen analysis failed.';
      setBridgeMessage(msg);
      setActiveStepLabel(null);
      setProgressPercent(null);
    }
    void refreshAll();
  };

  const handleRunLiveTask = async (requestText: string) => {
    setTaskBusy(true);
    setActiveStepLabel(`Running task: ${requestText}`);
    setProgressPercent(35);
    try {
      const res = await runLiveTask({ request: requestText, language });
      if (res.task) setLiveTask(res.task);
      if (res.session) setSessionState(res.session);
      if (Array.isArray(res.approvals)) setApprovals(res.approvals);
      const summaryLine = res.task.error
        ? `Task [${res.task.state}]: ${res.task.error}${res.task.recoverySuggestion ? ` Recovery: ${res.task.recoverySuggestion}` : ''}`
        : `Task [${res.task.state}]: ${res.task.verificationStatus}`;
      setMessages((prev) => [
        ...prev,
        {
          id: `task_${Date.now()}`,
          role: 'assistant',
          provider: res.task.source,
          content: `${requestText}\n${summaryLine}`,
          ts: Date.now(),
        },
      ]);
      announce(summaryLine);
    } catch (err) {
      setBridgeMessage(err instanceof Error ? err.message : 'Live task execution failed.');
    } finally {
      setTaskBusy(false);
      setActiveStepLabel(null);
      setProgressPercent(null);
      void refreshAll();
    }
  };

  const handleCancelLiveTask = async () => {
    const res = await cancelLiveTask('User cancelled active task.');
    if (res.task) setLiveTask(res.task);
    if (res.session) setSessionState(res.session);
    setActiveStepLabel(null);
    setProgressPercent(null);
    announce('Active task cancelled.');
    void refreshAll();
  };

  const handleFindSemanticTarget = async (query: string) => {
    setTaskBusy(true);
    try {
      const res = await findSemanticElement({
        query,
        intendedAction: 'click',
        requireFresh: false,
      });
      if (res.target) {
        const t = res.target;
        setLiveTask((prev) => ({
          id: prev?.id ?? null,
          request: prev?.request || `Locate "${query}"`,
          state: prev?.state ?? 'IDLE',
          source: prev?.source ?? 'deterministic',
          currentStepIndex: prev?.currentStepIndex ?? -1,
          steps: prev?.steps ?? [],
          activeTarget: t,
          screenAwarenessNote: prev?.screenAwarenessNote ?? '',
          verificationStatus: t.found
            ? `Located "${t.description}" via ${t.tier} (${Math.round(t.confidence * 100)}%)`
            : `Target "${query}" not found in current visual context.`,
          error: null,
          recoverySuggestion: t.needsClarification ? (t.clarificationPrompt ?? null) : null,
          startedAt: prev?.startedAt ?? Date.now(),
          updatedAt: Date.now(),
        }));
        announce(
          t.found
            ? `Found ${t.description} with ${Math.round(t.confidence * 100)} percent confidence.`
            : `Could not locate ${query}.`,
        );
      } else if (res.error) {
        setBridgeMessage(res.error);
      }
    } finally {
      setTaskBusy(false);
      void refreshAll();
    }
  };

  // Send message or handle unified voice/text control intent
  const handleSend = useCallback(
    async (rawInput: string) => {
      const trimmed = rawInput.trim();
      if (!trimmed) return;

      const intent = parseCommandIntent(trimmed);
      if (intent.kind === 'stop') {
        await handlePriorityStop(`Voice/Text stop: "${trimmed}"`, intent.releaseMic);
        return;
      }
      if (intent.kind === 'navigate') {
        navigate(intent.path);
        return;
      }
      if (intent.kind === 'clear') {
        setMessages([]);
        announce('Conversation cleared.');
        return;
      }

      const finalText = intent.kind === 'redirect' ? `Redirect instruction: ${intent.instruction}` : trimmed;
      if (intent.kind === 'redirect') {
        abortRef.current?.abort();
        stopAudioOutput();
      }

      const userTurn: ChatTurn = {
        id: `u_${Date.now()}`,
        role: 'user',
        content: finalText,
        ts: Date.now(),
      };
      const assistantId = `a_${Date.now() + 1}`;
      const historyForApi = [...messages, userTurn]
        .filter((m): m is ChatTurn & { role: 'user' | 'assistant' } => m.role === 'user' || m.role === 'assistant')
        .slice(-10)
        .map((m) => ({ role: m.role, content: m.content }));

      setMessages((prev) => [
        ...prev,
        userTurn,
        { id: assistantId, role: 'assistant', content: '', ts: Date.now() },
      ]);
      setDraft('');
      setStreaming(true);

      const controller = new AbortController();
      abortRef.current = controller;

      // 1) Try structured desktop command execution FIRST so commands like
      // "Increase brightness by 10%" execute through the Local Linux Agent and
      // report real verification stages instead of hallucinating success in LLM chat.
      try {
        const desktopReport = await executeCompanionVoiceCommand(finalText, controller.signal, {
          conversationId: voiceConversationId,
          language,
        });
        if (desktopReport.unified) {
          setUnifiedTurn(desktopReport.unified);
          if (desktopReport.unified.stop_speech) {
            stopAudioOutput();
          }
        }
        if (desktopReport.matched) {
          if (desktopReport.session) setSessionState(desktopReport.session);
          if (Array.isArray(desktopReport.approvals)) setApprovals(desktopReport.approvals);
          const providerBadge = desktopReport.unified?.routing_target
            ? `${desktopReport.unified.routing_target} · ${desktopReport.unified.execution_status}`
            : desktopReport.verified
              ? `desktop · ${desktopReport.tool || 'verified'}`
              : desktopReport.finalStage === 'permission_required'
                ? 'desktop · permission required'
                : desktopReport.finalStage === 'local_agent_disconnected'
                  ? 'desktop · disconnected'
                  : 'desktop · failed';
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    content: desktopReport.reply,
                    provider: providerBadge,
                    stages: desktopReport.stages,
                    finalStage: desktopReport.finalStage,
                  }
                : m,
            ),
          );
          announce(desktopReport.reply);
          if (
            desktopReport.reply.trim() &&
            !controller.signal.aborted &&
            !desktopReport.unified?.stop_speech
          ) {
            void speakText(desktopReport.reply);
          }
          if (abortRef.current === controller) abortRef.current = null;
          setStreaming(false);
          void refreshAll();
          return;
        }
      } catch (err) {
        if (controller.signal.aborted) {
          if (abortRef.current === controller) abortRef.current = null;
          setStreaming(false);
          return;
        }
        // If the desktop command endpoint itself threw a transport error, continue to chat fallback below.
        void err;
      }

      // Attach ephemeral screen frame only if user explicitly shared AND authorized Gemini Vision
      const visionAuthorized = Boolean(sessionState?.geminiVisionAuthorized);
      const frameForTurn = visionAuthorized
        ? streamActive
          ? grabCurrentBrowserFrame()
          : capturedFrame
        : null;

      let accumulated = '';
      let usedProvider = 'auto';
      let chunkUnified: UnifiedVoiceResponse | undefined;

      try {
        for await (const chunk of streamCompanionChat(
          {
            messages: historyForApi,
            language,
            provider,
            conversationId: voiceConversationId,
            screenFrameDataUrl: frameForTurn ?? undefined,
            ocrText: ocrText || undefined,
            accessibilitySummary: accessibilitySummary || undefined,
            screenReaderMode: a11y.screenReaderAnnouncements,
            geminiVisionAuthorized: visionAuthorized,
          },
          controller.signal,
        )) {
          if (chunk.error) {
            accumulated += `\n[Error: ${chunk.error}]`;
          }
          if (chunk.unified) {
            chunkUnified = chunk.unified;
            setUnifiedTurn(chunk.unified);
            if (chunk.unified.stop_speech) {
              stopAudioOutput();
            }
          }
          if (chunk.delta) {
            accumulated += chunk.delta;
          }
          if (chunk.provider) {
            usedProvider = chunk.provider;
          }
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId ? { ...m, content: accumulated, provider: usedProvider } : m,
            ),
          );
          if (chunk.interrupted || chunk.done) break;
        }
        if (accumulated.trim() && !controller.signal.aborted && !chunkUnified?.stop_speech) {
          void speakText(accumulated);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          const msg = err instanceof Error ? err.message : 'Companion stream failed.';
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantId ? { ...m, content: `Error: ${msg}` } : m)),
          );
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        setStreaming(false);
        void refreshAll();
      }
    },
    [
      a11y.screenReaderAnnouncements,
      accessibilitySummary,
      announce,
      capturedFrame,
      grabCurrentBrowserFrame,
      handlePriorityStop,
      language,
      messages,
      navigate,
      ocrText,
      provider,
      refreshAll,
      sessionState?.geminiVisionAuthorized,
      speakText,
      stopAudioOutput,
      streamActive,
    ],
  );

  // Plan structured multi-step workflow
  const handlePlanTask = async (goalText?: string) => {
    const reqText = (goalText ?? draft).trim();
    if (!reqText) return;
    setActiveStepLabel('Creating structured allowlisted task plan...');
    setProgressPercent(30);
    try {
      const plan = await planCompanionGoal({
        request: reqText,
        screenSummary: screenAnalysis?.summary,
        language,
      });
      setTaskPlan(plan);
      setDraft('');
      setMessages((prev) => [
        ...prev,
        {
          id: `plan_${Date.now()}`,
          role: 'assistant',
          provider: plan.source,
          content: `Task plan for "${plan.goal}": ${plan.summary} (${plan.steps.length} allowlisted step(s) prepared in Tasks & Approvals).`,
          ts: Date.now(),
        },
      ]);
      announce(`Created task plan with ${plan.steps.length} steps.`);
    } catch (err) {
      setBridgeMessage(err instanceof Error ? err.message : 'Task planning failed.');
    } finally {
      setActiveStepLabel(null);
      setProgressPercent(null);
      void refreshAll();
    }
  };

  // Start speech recognition (Push-to-Talk or explicit Continuous Listening)
  const startSpeechCapture = useCallback(
    (continuous: boolean) => {
      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) {
        setMicNotice(
          'Browser Web Speech recognition is unavailable in this browser. Type commands below or use Chromium/Edge for live voice input.',
        );
        return;
      }

      stopAudioOutput();
      setMicNotice(null);
      const rec = new Ctor();
      rec.continuous = continuous;
      rec.interimResults = true;
      rec.lang = language === 'ta-IN' ? 'ta-IN' : language === 'hi-IN' ? 'hi-IN' : 'en-IN';

      rec.onresult = (event) => {
        let interim = '';
        let finalText = '';
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const item = event.results[i];
          const text = item[0]?.transcript || '';
          if (item.isFinal) finalText += text;
          else interim += text;
        }
        setInterimTranscript(interim.trim());
        if (finalText.trim()) {
          setInterimTranscript('');
          void handleSend(finalText.trim());
        }
      };

      rec.onerror = (ev) => {
        const err = ev.error || 'audio-capture';
        if (err === 'not-allowed' || err === 'service-not-allowed') {
          setMicNotice('Microphone permission was denied. Allow microphone access in browser settings or use text input.');
          stopListening();
        } else if (err !== 'no-speech' && err !== 'aborted') {
          setMicNotice(`Speech recognition status: ${err}. Text fallback remains active.`);
        }
      };

      rec.onend = () => {
        if (continuousRef.current) {
          try {
            rec.start();
            return;
          } catch {
            // Fall through to clean idle
          }
        }
        setMicActive(false);
      };

      recognitionRef.current = rec;
      try {
        rec.start();
        setMicActive(true);
        setContinuousMode(continuous);
        continuousRef.current = continuous;
        announce(continuous ? 'Continuous listening active.' : 'Push-to-talk listening active.');
      } catch {
        setMicNotice('Could not start browser speech recognition. Use text input below.');
      }
    },
    [announce, handleSend, language, stopAudioOutput, stopListening],
  );

  // Local Linux Agent pairing & allowlisted tool runners
  const handleConnectAgent = async (url: string, token: string) => {
    setConnectingAgent(true);
    setBridgeMessage(null);
    try {
      const resp = await connectLocalAgent(url, token);
      if (resp.ok) {
        setBridgeMessage(`Paired with Local Linux Agent at ${resp.url} (${resp.desktopSession || 'linux'}).`);
      } else {
        setBridgeMessage(resp.error || 'Could not pair local Linux agent.');
      }
    } catch (err) {
      setBridgeMessage(err instanceof Error ? err.message : 'Pairing error.');
    } finally {
      setConnectingAgent(false);
      void refreshAll();
    }
  };

  const handleDisconnectAgent = async () => {
    await disconnectLocalAgent();
    setBridgeMessage('Disconnected from Local Linux Agent (returned to Browser-Only Mode).');
    void refreshAll();
  };

  const handleRunTool = async (tool: string, args: Record<string, unknown>, summary: string) => {
    setActiveStepLabel(summary);
    setProgressPercent(50);
    try {
      const res = await executeCompanionTool({ tool, args, summary });
      if (res.status === 'approval_required' && res.approval) {
        setBridgeMessage(`Confirmation queued for "${res.approval.label}" (${res.approval.riskLevel} risk). Approve in Tasks & Approvals.`);
        announce(`Confirmation required for ${res.approval.label}.`);
      } else if (res.executed) {
        if (typeof res.result?.ocrText === 'string') {
          setOcrText(res.result.ocrText);
        }
        if (Array.isArray(res.result?.controls)) {
          const text = res.result.controls
            .map((c: { app?: string; role?: string; name?: string }) => `${c.app || ''}: ${c.role || ''} "${c.name || ''}"`)
            .join('\n');
          setAccessibilitySummary(text);
        }
        setBridgeMessage(res.detail || `Executed ${tool} successfully.`);
        setMessages((prev) => [
          ...prev,
          { id: `tool_${Date.now()}`, role: 'system', content: res.detail || `Executed ${tool}.`, ts: Date.now() },
        ]);
      } else {
        setBridgeMessage(res.detail || res.error || `${tool} could not be executed.`);
        setMessages((prev) => [
          ...prev,
          {
            id: `tool_blk_${Date.now()}`,
            role: 'system',
            content: res.detail || res.error || `Tool ${tool} blocked.`,
            ts: Date.now(),
          },
        ]);
      }
    } finally {
      setActiveStepLabel(null);
      setProgressPercent(null);
      void refreshAll();
    }
  };

  const handleDecideApproval = async (id: string, decision: 'approve' | 'reject', hash: string) => {
    const res = await decideCompanionApproval(id, decision, hash);
    if (res.session) setSessionState(res.session);
    if (res.task) setLiveTask(res.task);
    if (res.error) {
      setBridgeMessage(res.error);
    } else if (decision === 'reject') {
      setBridgeMessage('Action rejected and permanently invalidated.');
    } else {
      setBridgeMessage(res.detail || (res.executed ? 'Approved action executed.' : 'Approval processed.'));
    }
    void refreshAll();
  };

  const handleSelectControl = (ctrl: ScreenControlHighlight) => {
    setDraft(`Click or explain "${ctrl.label}" (${ctrl.description})`);
  };

  const screenReaderSource = useMemo(() => {
    const parts: string[] = [];
    if (screenAnalysis) {
      parts.push(`Visible Application: ${screenAnalysis.visibleApp}\n${screenAnalysis.summary}`);
      if (screenAnalysis.errorsDetected.length > 0) {
        parts.push(`Detected Errors\n${screenAnalysis.errorsDetected.join('. ')}`);
      }
      if (screenAnalysis.controls.length > 0) {
        parts.push(
          `Visible Controls\n${screenAnalysis.controls
            .map((c, idx) => `${idx + 1}. ${c.label}: ${c.description}`)
            .join('. ')}`,
        );
      }
    }
    if (ocrText) {
      parts.push(`OCR Screen Text\n${ocrText}`);
    }
    return parts.join('\n\n');
  }, [ocrText, screenAnalysis]);

  const modeLabel =
    status?.mode === 'hybrid'
      ? 'Hybrid Linux Desktop'
      : status?.mode === 'offline-ollama'
        ? 'Offline Ollama Mode'
        : 'Browser-Only Mode';

  return (
    <div className="flex flex-col min-h-full h-full w-full overflow-y-auto bg-[var(--color-bg)] text-[var(--color-text)]">
      {/* Screen reader live region */}
      <div className="sr-only" aria-live="assertive" aria-atomic="true">
        {liveAnnouncement}
      </div>

      {/* Top Companion Header */}
      <header className="shrink-0 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <Sparkles size={18} className="text-[var(--color-accent)] shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <h1 className="text-sm font-semibold tracking-tight text-[var(--color-text)] truncate">
                Ultron Desktop Companion
              </h1>
              <p className="text-[11px] text-[var(--color-text-secondary)] truncate">
                {modeLabel} · {status?.gemini.configured ? 'Gemini 4 Hydrogen Ready' : 'Gemini Key Not Set'}
                {status?.ollama.reachable ? ` · Ollama (${status.ollama.models.length})` : ''}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Language selector (English / Tamil / Tanglish / Hindi) */}
            <label className="sr-only" htmlFor="companion-language">
              Companion language
            </label>
            <select
              id="companion-language"
              aria-label="Companion language"
              value={language}
              onChange={(e) => setLanguage(e.target.value as CompanionLanguage)}
              className="rounded-md border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs text-[var(--color-text)]"
            >
              <option value="en-IN">English (India)</option>
              <option value="en-US">English (US)</option>
              <option value="ta-IN">Tamil (தமிழ்)</option>
              <option value="ta-Latn">Tanglish (Tamil + English)</option>
              <option value="hi-IN">Hindi (हिन्दी)</option>
            </select>

            {/* AI Provider routing */}
            <select
              aria-label="AI provider routing"
              value={provider}
              onChange={(e) => setProvider(e.target.value as 'auto' | 'gemini' | 'ollama')}
              className="rounded-md border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs text-[var(--color-text)]"
            >
              <option value="auto">Auto (Gemini → Ollama)</option>
              <option value="gemini">Gemini Server</option>
              <option value="ollama">Offline Ollama</option>
            </select>

            {/* Collaboration Mode toggle */}
            <button
              type="button"
              aria-pressed={collaborationMode}
              onClick={() => setCollaborationMode((c) => !c)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium cursor-pointer ${
                collaborationMode
                  ? 'border-[var(--color-accent)] bg-[var(--color-accent-subtle)] text-[var(--color-text)]'
                  : 'border-[var(--color-border)] bg-[var(--color-bg-secondary)] text-[var(--color-text-secondary)]'
              }`}
              title="Automatically pauses conflicting automated actions when you take manual control"
            >
              <Hand size={13} aria-hidden="true" />
              Co-Pilot {collaborationMode ? 'On' : 'Off'}
            </button>

            {/* Prominent Always-Accessible Priority STOP Button */}
            <button
              type="button"
              onClick={() => void handlePriorityStop('Stop button clicked', true)}
              aria-label="Stop Ultron immediately"
              className="inline-flex items-center gap-1.5 rounded-md bg-[#dc2626] px-3.5 py-1.5 text-xs font-bold tracking-wide text-white hover:bg-[#b91c1c] cursor-pointer"
            >
              <OctagonX size={15} aria-hidden="true" />
              STOP (Esc)
            </button>
          </div>
        </div>
      </header>

      {/* Live Desktop Session Status & User Control Strip */}
      <DesktopSessionBar
        session={sessionState}
        onStart={() => void handleSessionAction({ action: 'resume' })}
        onPause={() => void handleSessionAction({ action: 'pause', reason: 'Paused by user' })}
        onResume={() => void handleSessionAction({ action: 'resume' })}
        onManualTakeover={() =>
          void handleSessionAction({ action: 'manual_takeover', reason: 'User clicked Take Over' })
        }
        onEndSession={() => void handleSessionAction({ action: 'end_session' })}
        onIntervalChange={(seconds) =>
          void handleSessionAction({ action: 'set_capture_interval', seconds })
        }
        onToggleGeminiVision={(authorized) =>
          void handleSessionAction({ action: 'set_gemini_vision', authorized })
        }
      />

      {/* Main Responsive Two-Column Desktop Companion Layout */}
      <main className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[minmax(0,1.35fr)_minmax(340px,0.95fr)] gap-3 p-3 overflow-y-auto lg:overflow-hidden">
        {/* Left Column: Screen Awareness + Live Task Execution + Screen Reader + Natural Conversation */}
        <div className="flex flex-col gap-3 min-h-0 lg:overflow-y-auto pr-0.5">
          <VisualOverlayPreview
            streamActive={streamActive}
            videoRef={videoRef}
            capturedFrame={capturedFrame}
            frameChanged={frameChanged}
            analyzing={analyzingScreen}
            analysis={screenAnalysis}
            session={sessionState}
            captureMode={captureMode}
            onCaptureModeChange={setCaptureMode}
            overlayEnabled={a11y.overlayEnabled}
            overlayPosition={a11y.overlayPosition}
            activeStepLabel={activeStepLabel}
            progressPercent={progressPercent}
            localAgentConnected={Boolean(status?.localAgent.connected)}
            onStartBrowserShare={() => void handleStartBrowserShare()}
            onStopBrowserShare={handleStopBrowserShare}
            onCaptureAndAnalyze={() => void handleCaptureAndAnalyze()}
            onCaptureViaLocalAgent={() => void handleCaptureViaLocalAgent()}
            onClearFrame={() => {
              setCapturedFrame(null);
              setScreenAnalysis(null);
              setOcrText('');
              void releaseVisualFrame();
            }}
            onSelectControl={handleSelectControl}
          />

          <UrdieRealtimePanel />

          <TaskExecutionPanel
            task={liveTask}
            session={sessionState}
            busy={taskBusy}
            onRunTask={handleRunLiveTask}
            onCancelTask={handleCancelLiveTask}
            onFindElement={handleFindSemanticTarget}
          />

          <SmartScreenReaderBar
            sourceText={screenReaderSource}
            language={language}
            speechRate={speechRate}
            onSpeechRateChange={setSpeechRate}
            voiceName={browserVoice}
            geminiTtsAvailable={Boolean(status?.gemini.configured)}
            onReadVisibleScreenRequest={() => void handleCaptureAndAnalyze('Read and summarize the visible screen cleanly for a screen reader.')}
            onExplainControlsRequest={() => void handleCaptureAndAnalyze('List and explain the visible buttons, menus, dialogs, and controls.')}
            stopSignalGeneration={stopSignalGeneration}
          />

          {/* Natural Companion Conversation Feed */}
          <section
            aria-label="Ultron Companion Conversation"
            className="flex flex-col flex-1 min-h-[280px] rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 border-b border-[var(--color-border)] bg-[var(--color-bg-secondary)]">
              <span className="text-xs font-semibold text-[var(--color-text)]">
                Live Companion Stream
              </span>
              <div className="flex items-center gap-2">
                {voices.length > 0 && (
                  <select
                    aria-label="Browser voice selection"
                    value={browserVoice}
                    onChange={(e) => setBrowserVoice(e.target.value)}
                    className="max-w-[160px] rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2 py-1 text-[11px] text-[var(--color-text)]"
                  >
                    <option value="">Auto voice ({language})</option>
                    {voices.slice(0, 30).map((v) => (
                      <option key={`${v.name}-${v.lang}`} value={v.name}>
                        {v.name} ({v.lang})
                      </option>
                    ))}
                  </select>
                )}

                <button
                  type="button"
                  aria-pressed={speakReplies}
                  onClick={() => {
                    if (speakReplies) stopAudioOutput();
                    setSpeakReplies((s) => !s);
                  }}
                  className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[11px] text-[var(--color-text)] cursor-pointer"
                >
                  {speakReplies ? <Volume2 size={13} aria-hidden="true" /> : <VolumeX size={13} aria-hidden="true" />}
                  {speakReplies ? 'Voice On' : 'Muted'}
                </button>
              </div>
            </div>

            {(micActive || unifiedTurn) && (
              <div
                aria-label="Unified Voice Intelligence Bridge Status"
                className="px-3.5 py-2 border-b border-[var(--color-border)] bg-[var(--color-bg-secondary)]/70 text-[11px] space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 font-mono">
                    <span
                      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 ${
                        micActive
                          ? 'border-[var(--color-success)]/50 bg-[var(--color-success)]/15 text-[var(--color-success)]'
                          : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-secondary)]'
                      }`}
                    >
                      {micActive ? (continuousMode ? 'Listening · Continuous' : 'Listening · PTT') : 'Mic Idle'}
                    </span>
                    {unifiedTurn && (
                      <>
                        <span className="text-[var(--color-text)]">
                          {unifiedTurn.detected_language} · {unifiedTurn.detected_intent} → {unifiedTurn.routing_target}
                        </span>
                        {unifiedTurn.task_id && (
                          <span className="text-[var(--color-text-secondary)]">
                            Task {unifiedTurn.task_id}
                          </span>
                        )}
                        <span
                          className={`rounded border px-1.5 py-0.5 ${
                            unifiedTurn.verification_status === 'verified'
                              ? 'border-[var(--color-success)]/50 bg-[var(--color-success)]/15 text-[var(--color-success)]'
                              : unifiedTurn.permission_status === 'approval_required'
                                ? 'border-[var(--color-warning)]/50 bg-[var(--color-warning)]/15 text-[var(--color-warning)]'
                                : unifiedTurn.verification_status === 'failed'
                                  ? 'border-[var(--color-error)]/50 bg-[var(--color-error)]/15 text-[var(--color-error)]'
                                  : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-secondary)]'
                          }`}
                        >
                          {unifiedTurn.execution_status} / verify:{unifiedTurn.verification_status}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void interruptUnifiedVoice('User clicked stop task').catch(() => {})}
                      className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--color-text)] hover:border-[var(--color-error)] cursor-pointer"
                    >
                      Stop Task
                    </button>
                  </div>
                </div>

                {unifiedTurn?.recognized_text && (
                  <div className="text-[var(--color-text-secondary)] truncate">
                    Transcript: <span className="text-[var(--color-text)]">{unifiedTurn.recognized_text}</span>
                  </div>
                )}

                {unifiedTurn?.pendingApprovals && unifiedTurn.pendingApprovals.length > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--color-warning)]/50 bg-[var(--color-warning)]/10 px-2.5 py-1.5">
                    <span className="text-[var(--color-text)]">
                      Permission approval needed for <strong>{unifiedTurn.pendingApprovals[0].toolId}</strong> ({unifiedTurn.pendingApprovals[0].scope})
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          const ap = unifiedTurn.pendingApprovals![0];
                          void decideUaeVoiceApproval(ap.taskId, ap.id, 'approve').then((res) => {
                            if (res.task) {
                              setUnifiedTurn((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      execution_status: res.task!.status,
                                      permission_status: 'approved',
                                      pendingApprovals: [],
                                      spoken_response: res.task!.summary,
                                    }
                                  : prev,
                              );
                            }
                            void refreshAll();
                          });
                        }}
                        className="rounded bg-[var(--color-accent)] px-2 py-0.5 text-[10px] font-semibold text-[var(--color-on-accent)] cursor-pointer"
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const ap = unifiedTurn.pendingApprovals![0];
                          void decideUaeVoiceApproval(ap.taskId, ap.id, 'reject').then(() => {
                            setUnifiedTurn((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    execution_status: 'cancelled',
                                    permission_status: 'rejected',
                                    pendingApprovals: [],
                                  }
                                : prev,
                            );
                            void refreshAll();
                          });
                        }}
                        className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-0.5 text-[10px] font-medium cursor-pointer"
                      >
                        Reject
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Messages */}
            <div className="flex-1 overflow-y-auto p-3.5 space-y-2.5">
              {messages.map((m) => (
                <div
                  key={m.id}
                  className={`rounded-md px-3 py-2 text-xs leading-relaxed ${
                    m.role === 'user'
                      ? 'ml-8 bg-[var(--color-accent-subtle)] border border-[var(--color-accent)]/35 text-[var(--color-text)]'
                      : m.role === 'system'
                        ? 'bg-[var(--color-bg-secondary)] border border-[var(--color-border)] text-[var(--color-text-secondary)]'
                        : 'mr-8 bg-[var(--color-bg-secondary)] border border-[var(--color-border)] text-[var(--color-text)]'
                  }`}
                >
                  <div className="flex items-center justify-between text-[10px] text-[var(--color-text-secondary)] mb-1 tabular-nums">
                    <span className="font-semibold uppercase">
                      {m.role === 'user' ? 'You' : m.role === 'system' ? 'System' : `Ultron${m.provider ? ` · ${m.provider}` : ''}`}
                    </span>
                    <span>{new Date(m.ts).toLocaleTimeString()}</span>
                  </div>
                  {m.stages && m.stages.length > 0 && (
                    <div
                      aria-label="Desktop execution stages"
                      className="mb-1.5 flex flex-wrap items-center gap-1 text-[10px] font-mono"
                    >
                      {m.stages.map((st, idx) => {
                        const tone =
                          st.stage === 'completed'
                            ? 'border-[var(--color-success)]/50 bg-[var(--color-success)]/15 text-[var(--color-success)]'
                            : st.stage === 'failed' || st.stage === 'local_agent_disconnected'
                              ? 'border-[var(--color-error)]/50 bg-[var(--color-error)]/15 text-[var(--color-error)]'
                              : st.stage === 'permission_required'
                                ? 'border-[var(--color-warning)]/50 bg-[var(--color-warning)]/15 text-[var(--color-warning)]'
                                : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-secondary)]';
                        return (
                          <span key={`${m.id}_st_${idx}`} className={`rounded border px-1.5 py-0.5 ${tone}`}>
                            {st.label}
                          </span>
                        );
                      })}
                    </div>
                  )}
                  <div className="whitespace-pre-wrap">{m.content || (streaming ? 'Thinking...' : '')}</div>
                </div>
              ))}
              <div ref={chatEndRef} />
            </div>

            {/* Starter quick intents */}
            <div className="flex flex-wrap gap-1.5 px-3.5 py-2 border-t border-[var(--color-border)] bg-[var(--color-bg-secondary)]">
              {STARTER_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => void handleSend(prompt)}
                  className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[11px] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                >
                  {prompt}
                </button>
              ))}
            </div>

            {/* Continuous Listening Explicit Permission Confirmation */}
            {continuousPermissionPrompt && (
              <div className="px-3.5 py-2.5 border-t border-[var(--color-warning)]/50 bg-[var(--color-warning)]/10 text-xs flex flex-wrap items-center justify-between gap-2">
                <span>
                  Enable continuous microphone listening? Your browser will listen continuously until you click Stop or say &ldquo;Stop&rdquo; / &ldquo;நிறுத்து&rdquo;.
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setContinuousPermissionPrompt(false);
                      startSpeechCapture(true);
                    }}
                    className="rounded bg-[var(--color-accent)] px-2.5 py-1 text-xs font-medium text-[var(--color-on-accent)] cursor-pointer"
                  >
                    Allow Continuous Mic
                  </button>
                  <button
                    type="button"
                    onClick={() => setContinuousPermissionPrompt(false)}
                    className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-1 text-xs cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {/* Voice + Text Composer */}
            <div className="p-3 border-t border-[var(--color-border)] bg-[var(--color-surface)] space-y-2">
              {(micActive || interimTranscript || micNotice) && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  {micActive ? (
                    <span className="inline-flex items-center gap-1.5 font-medium text-[var(--color-success)]">
                      <span className="w-2 h-2 rounded-full bg-[var(--color-success)]" aria-hidden="true" />
                      {continuousMode ? 'Continuous listening active' : 'Push-to-talk listening'}
                      {interimTranscript ? ` — "${interimTranscript}"` : ''}
                    </span>
                  ) : (
                    <span className="text-[var(--color-text-secondary)]">{micNotice}</span>
                  )}
                </div>
              )}

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSend(draft);
                }}
                className="flex flex-wrap items-center gap-2"
              >
                <button
                  type="button"
                  onClick={() => (micActive ? stopListening() : startSpeechCapture(false))}
                  aria-label={micActive ? 'Stop microphone' : 'Push to talk'}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-2 text-xs font-medium cursor-pointer ${
                    micActive
                      ? 'border-[var(--color-error)] bg-[var(--color-error)]/15 text-[var(--color-error)]'
                      : 'border-[var(--color-border)] bg-[var(--color-bg-secondary)] text-[var(--color-text)] hover:border-[var(--color-accent)]'
                  }`}
                >
                  {micActive ? <MicOff size={15} aria-hidden="true" /> : <Mic size={15} aria-hidden="true" />}
                  {micActive ? 'Stop Mic' : 'Push-to-Talk'}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (continuousMode) {
                      stopListening();
                    } else {
                      setContinuousPermissionPrompt(true);
                    }
                  }}
                  aria-pressed={continuousMode}
                  className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-2 text-xs font-medium cursor-pointer ${
                    continuousMode
                      ? 'border-[var(--color-success)] bg-[var(--color-success)]/15 text-[var(--color-success)]'
                      : 'border-[var(--color-border)] bg-[var(--color-bg-secondary)] text-[var(--color-text-secondary)] hover:text-[var(--color-text)]'
                  }`}
                >
                  <Radio size={14} aria-hidden="true" />
                  Continuous
                </button>

                <input
                  type="text"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder="Speak or type naturally in English, Tamil, or Tanglish..."
                  aria-label="Command or question for Ultron Companion"
                  className="flex-1 min-w-[180px] rounded-md border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-3 py-2 text-xs text-[var(--color-text)] placeholder:text-[var(--color-text-tertiary)]"
                />

                <button
                  type="button"
                  onClick={() => void handlePlanTask()}
                  disabled={!draft.trim() || streaming}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-3 py-2 text-xs font-medium text-[var(--color-text)] hover:border-[var(--color-accent)] disabled:opacity-45 cursor-pointer"
                >
                  <ListChecks size={14} aria-hidden="true" />
                  Plan Task
                </button>

                <button
                  type="submit"
                  disabled={!draft.trim() || streaming}
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--color-accent)] px-3.5 py-2 text-xs font-semibold text-[var(--color-on-accent)] hover:opacity-90 disabled:opacity-45 cursor-pointer"
                >
                  <Send size={14} aria-hidden="true" />
                  Send
                </button>
              </form>
            </div>
          </section>
        </div>

        {/* Right Column: Tasks, Approvals, Local Linux Bridge, Capabilities, Accessibility */}
        <div className="min-h-[420px] lg:min-h-0 lg:h-full">
          <DesktopBridgePanel
            status={status}
            matrix={matrix}
            approvals={approvals}
            history={history}
            taskPlan={taskPlan}
            a11y={a11y}
            onUpdateA11y={handleUpdateA11y}
            onConnectAgent={handleConnectAgent}
            onDisconnectAgent={handleDisconnectAgent}
            onRunQuickTool={handleRunTool}
            onRunVoiceCommand={handleSend}
            onRunPlannedStep={(step: PlannedStep) =>
              handleRunTool(step.tool, step.args, step.title)
            }
            onDecideApproval={handleDecideApproval}
            onClearHistory={async () => {
              await clearCompanionHistory();
              void refreshAll();
            }}
            onRedirectPlan={(instruction) => handlePlanTask(instruction)}
            bridgeMessage={bridgeMessage}
            connectingAgent={connectingAgent}
          />
        </div>
      </main>
      <WorkspaceSuitePanel language={language} />
    </div>
  );
}
