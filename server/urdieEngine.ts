import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { isProtectedPath } from './aeiEngine.ts';
import { detectLanguage, type DetectedLanguage } from './intentRouter.ts';
import { getActiveGeminiTextModel, isGeminiConfigured } from './gemini.ts';
import { getNvidiaStatus, isNvidiaConfigured } from './nvidia.ts';
import { redactSecrets } from './safety.ts';

// ---------------------------------------------------------------------------
// 1. Constants, 17-Verb Structured Action Protocol & Types
// ---------------------------------------------------------------------------

export const URDIE_PROTOCOL_VERSION = '1.0' as const;

export const URDIE_ACTION_VERBS = [
  'move',
  'click',
  'drag',
  'scroll',
  'type',
  'press',
  'hotkey',
  'paste',
  'launch',
  'spotlight',
  'space_left',
  'space_right',
  'screenshot',
  'wait',
  'canvas',
  'confirm',
  'hangup',
] as const;

export type UrdieActionVerb = (typeof URDIE_ACTION_VERBS)[number];

export const URDIE_VERB_SET = new Set<string>(URDIE_ACTION_VERBS);

export type UrdieCursorMode = 'virtual' | 'system';

export type UrdieCodec = 'H264' | 'VP8' | 'VP9';

export type UrdieSessionState =
  | 'idle'
  | 'connecting'
  | 'active'
  | 'reconnecting'
  | 'paused_user_takeover'
  | 'paused_manual'
  | 'emergency_stopped'
  | 'ended';

export type UrdiePermissionLevel = 1 | 2 | 3;

export interface MonitorGeometry {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  rotation: 0 | 90 | 180 | 270;
  primary: boolean;
}

export interface NormalizedCoord {
  x: number; // 0..1000
  y: number; // 0..1000
  toX?: number; // optional drag destination 0..1000
  toY?: number; // optional drag destination 0..1000
  monitorId?: string;
  windowBounds?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export interface UrdieActionMessage {
  protocol_version: typeof URDIE_PROTOCOL_VERSION;
  session_id: string;
  task_id: string;
  action_id: string;
  verb: UrdieActionVerb;
  target: string;
  normalized_coordinates?: NormalizedCoord | null;
  parameters: Record<string, unknown>;
  permission_level: UrdiePermissionLevel;
  approval_id?: string | null;
  timestamp: number;
  timeout: number;
  expected_result: string;
  verification_requirement: 'none' | 'frame_change' | 'ocr_match' | 'window_state' | 'manual_confirm';
}

export interface UrdieActionValidationResult {
  valid: boolean;
  errors: string[];
  normalizedAction?: UrdieActionMessage;
  mappedCoordinates?: MappedDisplayCoordinates | null;
  duplicate?: boolean;
  expired?: boolean;
  staleFrame?: boolean;
}

export interface MappedDisplayCoordinates {
  monitorId: string;
  logicalX: number;
  logicalY: number;
  physicalX: number;
  physicalY: number;
  toLogicalX?: number;
  toLogicalY?: number;
  toPhysicalX?: number;
  toPhysicalY?: number;
  scale: number;
  rotation: 0 | 90 | 180 | 270;
  clamped: boolean;
  frameAgeMs: number | null;
}

export interface UrdieSafetyEvaluation {
  decision: 'allow' | 'require_approval' | 'block';
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  effectivePermissionLevel: UrdiePermissionLevel;
  category: string;
  reasons: string[];
  requiresFreshObservation: boolean;
}

export interface UrdieCanvasElement {
  id: string;
  kind: 'highlight' | 'click' | 'drag_path' | 'selection' | 'ocr_box' | 'label' | 'approval' | 'error';
  x: number; // 0..1000
  y: number; // 0..1000
  w?: number; // 0..1000
  h?: number; // 0..1000
  toX?: number; // 0..1000
  toY?: number; // 0..1000
  label?: string;
  color?: string;
  expiresAt?: number;
}

export interface UrdieApprovalRecord {
  approvalId: string;
  actionId: string;
  actionHash: string;
  verb: UrdieActionVerb;
  target: string;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  reasons: string[];
  action: UrdieActionMessage;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  createdAt: number;
  resolvedAt?: number;
}

export interface UrdieTimelineEntry {
  id: string;
  ts: number;
  type:
    | 'session'
    | 'signal'
    | 'consent'
    | 'command'
    | 'action_proposed'
    | 'action_blocked'
    | 'action_executed'
    | 'approval'
    | 'takeover'
    | 'emergency_stop'
    | 'verification'
    | 'error';
  summary: string;
  verb?: UrdieActionVerb;
  status?: string;
  latencyMs?: number;
  simulated?: boolean;
}

export interface UrdieStageLatencies {
  captureMs: number[];
  encodeMs: number[];
  transportMs: number[];
  inferenceMs: number[];
  actionGenMs: number[];
  executionMs: number[];
  verificationMs: number[];
}

export interface UrdieLatencySummary {
  sampleCount: number;
  capture: LatencyStats;
  encode: LatencyStats;
  transport: LatencyStats;
  inference: LatencyStats;
  actionGeneration: LatencyStats;
  execution: LatencyStats;
  verification: LatencyStats;
  note: string;
}

export interface LatencyStats {
  count: number;
  lastMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  avgMs: number | null;
}

export interface UrdieMediaConfig {
  targetFps: number;
  minFps: number;
  maxFps: number;
  width: number;
  height: number;
  maxBitrateKbps: number;
  preferredCodecs: UrdieCodec[];
  audioCodec: 'opus';
  vadEnabled: boolean;
  bargeInEnabled: boolean;
  overlayExclusionMode: 'native_portal_if_available' | 'region_masking_fallback' | 'none';
  staleFrameMaxMs: number;
}

export interface UrdieEnvironmentReport {
  auditedAt: string;
  platform: NodeJS.Platform;
  arch: string;
  sessionType: 'wayland' | 'x11' | 'headless';
  displayPresent: boolean;
  waylandDisplayPresent: boolean;
  binaries: Record<string, { available: boolean; path: string | null }>;
  pythonModules: Record<string, boolean>;
  capabilities: {
    pipewireCapture: boolean;
    xdgDesktopPortal: boolean;
    gstreamerPipeline: boolean;
    ffmpegAvailable: boolean;
    ydotoolInput: boolean;
    xdotoolFallback: boolean;
    atSpiAccessibility: boolean;
    nativeOverlayExclusion: boolean;
    hardwareH264Encode: boolean;
    webrtcPythonAiortc: boolean;
    livekitSdk: boolean;
    evdevPhysicalOrigin: boolean;
  };
  providers: Array<{
    id: 'gemini' | 'nvidia' | 'ollama';
    configured: boolean;
    model: string | null;
    transportAdapter: 'sampled_frame_and_audio_adapter';
    nativeWebRtcIngest: false;
    note: string;
  }>;
  supportedCodecs: {
    videoPreferenceOrder: UrdieCodec[];
    audio: 'opus';
    hardwareAccelNote: string;
  };
  overlayExclusionNote: string;
  limitations: string[];
}

export interface UrdieIceServerConfig {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface UrdieLocalAgentExecutor {
  isConnected: () => boolean;
  executeAction: (
    action: UrdieActionMessage,
    mappedCoords: MappedDisplayCoordinates | null,
    opts: { signal?: AbortSignal },
  ) => Promise<{
    ok: boolean;
    executed: boolean;
    simulated: boolean;
    backend: string;
    detail: string;
    verificationDetail?: string;
  }>;
  notifyStop?: (reason: string) => Promise<void>;
}

export interface UrdieSessionSnapshot {
  sessionId: string;
  userId: string;
  state: UrdieSessionState;
  createdAt: number;
  updatedAt: number;
  cursorMode: UrdieCursorMode;
  activeTaskId: string | null;
  activeTaskTitle: string | null;
  currentAction: UrdieActionMessage | null;
  consent: {
    screenAuthorized: boolean;
    micAuthorized: boolean;
    externalProviderVisionAuthorized: boolean;
    updatedAt: number;
  };
  webrtc: {
    connectionState: 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed';
    dataChannelState: 'closed' | 'open';
    negotiatedVideoCodec: UrdieCodec | null;
    negotiatedAudioCodec: 'opus' | null;
    hasOffer: boolean;
    hasAnswer: boolean;
    iceCandidateCount: number;
    iceServers: UrdieIceServerConfig[];
    rttMs: number | null;
    packetLossPct: number | null;
    bitrateKbps: number | null;
    reconnectCount: number;
    lastSignalAt: number | null;
  };
  media: {
    config: UrdieMediaConfig;
    activeMonitorId: string;
    monitors: MonitorGeometry[];
    sharingSource: 'browser_display_media' | 'linux_portal' | 'none';
    frameCount: number;
    skippedIdenticalFrames: number;
    lastFrameHash: string | null;
    lastFrameAt: number | null;
    lastFrameAgeMs: number | null;
    lastFrameFresh: boolean;
    highResStillPending: boolean;
    overlayExclusionStatus: 'region_masking_fallback' | 'native_portal_exclusion' | 'not_supported';
    micActive: boolean;
    vadSpeaking: boolean;
    currentAdaptiveFps: number;
  };
  provider: {
    activeProvider: 'gemini' | 'nvidia' | 'ollama' | 'deterministic';
    adapterMode: 'sampled_frame_and_audio_adapter';
    nativeWebRtcIngest: false;
  };
  virtualCursor: {
    x: number;
    y: number;
    visible: boolean;
    trail: Array<{ x: number; y: number; ts: number }>;
    mode: UrdieCursorMode;
    lastActionLabel: string | null;
  };
  canvasOverlays: UrdieCanvasElement[];
  takeover: {
    active: boolean;
    reason: string | null;
    origin: 'physical_mouse' | 'physical_keyboard' | 'emergency_shortcut' | 'voice_barge_in' | 'manual_button' | null;
    originConfidence: 'hardware' | 'heuristic' | 'manual' | null;
    requiresFreshObservation: boolean;
    detectedAt: number | null;
  };
  queuedActionsCount: number;
  pendingApprovals: UrdieApprovalRecord[];
  timeline: UrdieTimelineEntry[];
  latency: UrdieLatencySummary;
  lastError: string | null;
}

export interface UrdieSessionEvent {
  eventId: string;
  sessionId: string;
  type: string;
  ts: number;
  payload: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 2. Environment Audit (Truthful — never fabricates capabilities)
// ---------------------------------------------------------------------------

const DEFAULT_MONITORS: MonitorGeometry[] = [
  {
    id: 'primary-0',
    name: 'Primary Display',
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    scale: 1,
    rotation: 0,
    primary: true,
  },
];

const DEFAULT_MEDIA_CONFIG: UrdieMediaConfig = {
  targetFps: 12,
  minFps: 2,
  maxFps: 30,
  width: 1280,
  height: 720,
  maxBitrateKbps: 2500,
  preferredCodecs: ['H264', 'VP8', 'VP9'],
  audioCodec: 'opus',
  vadEnabled: true,
  bargeInEnabled: true,
  overlayExclusionMode: 'region_masking_fallback',
  staleFrameMaxMs: 5_000,
};

function probeBinary(name: string): { available: boolean; path: string | null } {
  try {
    const out = execFileSync('which', [name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1_500,
    }).trim();
    return out ? { available: true, path: out.split('\n')[0] } : { available: false, path: null };
  } catch {
    return { available: false, path: null };
  }
}

function probePythonModules(modules: string[]): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  for (const m of modules) result[m] = false;
  try {
    const script =
      'import importlib.util,json,sys;' +
      'print(json.dumps({m: importlib.util.find_spec(m) is not None for m in sys.argv[1:]}))';
    const raw = execFileSync('python3', ['-c', script, ...modules], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_500,
    }).trim();
    const parsed = JSON.parse(raw) as Record<string, boolean>;
    for (const m of modules) result[m] = Boolean(parsed[m]);
  } catch {
    // Keep all false on failure
  }
  return result;
}

let cachedEnvReport: { report: UrdieEnvironmentReport; ts: number } | null = null;

export function auditUrdieEnvironment(force = false): UrdieEnvironmentReport {
  if (!force && cachedEnvReport && Date.now() - cachedEnvReport.ts < 30_000) {
    return cachedEnvReport.report;
  }

  const binaryNames = [
    'pipewire',
    'wireplumber',
    'gst-launch-1.0',
    'ffmpeg',
    'ydotool',
    'xdotool',
    'dbus-send',
    'gdbus',
    'python3',
  ];
  const binaries: Record<string, { available: boolean; path: string | null }> = {};
  for (const b of binaryNames) binaries[b] = probeBinary(b);

  const pythonModules = probePythonModules([
    'gi',
    'pyatspi',
    'aiortc',
    'av',
    'PIL',
    'cv2',
    'mss',
    'numpy',
    'livekit',
    'evdev',
  ]);

  const waylandDisplayPresent = Boolean(process.env.WAYLAND_DISPLAY);
  const displayPresent = Boolean(process.env.DISPLAY);
  const rawSession = (process.env.XDG_SESSION_TYPE || '').toLowerCase();
  const sessionType: UrdieEnvironmentReport['sessionType'] =
    rawSession === 'wayland' || waylandDisplayPresent
      ? 'wayland'
      : rawSession === 'x11' || displayPresent
        ? 'x11'
        : 'headless';

  const geminiConfigured = isGeminiConfigured();
  const nvidiaStatus = getNvidiaStatus();
  const ollamaConfigured = Boolean(process.env.OLLAMA_BASE_URL || process.env.OLLAMA_HOST);

  const limitations: string[] = [];
  if (sessionType === 'headless') {
    limitations.push('Headless environment detected (no WAYLAND_DISPLAY or DISPLAY); OS screen capture and physical input injection are unavailable here.');
  }
  if (!binaries.ydotool.available) {
    limitations.push('ydotool binary is not installed in this environment; Wayland pointer/keyboard execution requires the Ubuntu host agent.');
  }
  if (!binaries.pipewire.available || !binaries['gst-launch-1.0'].available) {
    limitations.push('PipeWire/GStreamer host libraries are absent here; browser getDisplayMedia + WebRTC signaling are available, while native Linux PipeWire/GStreamer runs on Ubuntu.');
  }
  if (!pythonModules.pyatspi) {
    limitations.push('python3-pyatspi is unavailable here; AT-SPI accessibility tree inspection requires GNOME/Ubuntu with toolkit-accessibility enabled.');
  }
  if (!pythonModules.evdev) {
    limitations.push('python3-evdev is unavailable here; hardware-level physical vs synthetic HID origin separation cannot be guaranteed.');
  }
  limitations.push('Gemini, NVIDIA NIM, and Ollama providers are connected via the sampled-frame/audio adapter rather than native raw WebRTC media ingest.');

  const report: UrdieEnvironmentReport = {
    auditedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    sessionType,
    displayPresent,
    waylandDisplayPresent,
    binaries,
    pythonModules,
    capabilities: {
      pipewireCapture: binaries.pipewire.available && sessionType !== 'headless',
      xdgDesktopPortal: (binaries.gdbus.available || binaries['dbus-send'].available) && sessionType !== 'headless',
      gstreamerPipeline: binaries['gst-launch-1.0'].available,
      ffmpegAvailable: binaries.ffmpeg.available,
      ydotoolInput: binaries.ydotool.available,
      xdotoolFallback: binaries.xdotool.available && sessionType === 'x11',
      atSpiAccessibility: pythonModules.pyatspi && sessionType !== 'headless',
      nativeOverlayExclusion: false, // GNOME/Mutter XDG Portal does not guarantee universal per-window exclusion without compositor support
      hardwareH264Encode: false, // Only claimed true after explicit VAAPI/NVENC probe on host
      webrtcPythonAiortc: pythonModules.aiortc,
      livekitSdk: pythonModules.livekit,
      evdevPhysicalOrigin: pythonModules.evdev && sessionType !== 'headless',
    },
    providers: [
      {
        id: 'gemini',
        configured: geminiConfigured,
        model: geminiConfigured ? getActiveGeminiTextModel() : null,
        transportAdapter: 'sampled_frame_and_audio_adapter',
        nativeWebRtcIngest: false,
        note: geminiConfigured
          ? 'Configured server-side; receives deduplicated sampled frames and transcribed speech via adapter.'
          : 'Not configured in server environment.',
      },
      {
        id: 'nvidia',
        configured: isNvidiaConfigured(),
        model: nvidiaStatus.configured ? nvidiaStatus.model : null,
        transportAdapter: 'sampled_frame_and_audio_adapter',
        nativeWebRtcIngest: false,
        note: isNvidiaConfigured()
          ? 'Configured server-side; receives structured context and OCR/vision summaries.'
          : 'Not configured in server environment.',
      },
      {
        id: 'ollama',
        configured: ollamaConfigured,
        model: ollamaConfigured ? process.env.OLLAMA_MODEL || 'local-default' : null,
        transportAdapter: 'sampled_frame_and_audio_adapter',
        nativeWebRtcIngest: false,
        note: ollamaConfigured
          ? 'Local Ollama endpoint configured; uses sampled-frame/text adapter.'
          : 'Optional local Ollama endpoint not configured.',
      },
    ],
    supportedCodecs: {
      videoPreferenceOrder: ['H264', 'VP8', 'VP9'],
      audio: 'opus',
      hardwareAccelNote:
        'Hardware encoding (VAAPI/NVENC) is enabled only when probed and confirmed available on the Ubuntu host; otherwise software encoding or browser WebRTC negotiation is used.',
    },
    overlayExclusionNote:
      'GNOME/Wayland XDG Desktop Portal does not guarantee native exclusion of ULTRON overlays across all compositor versions; URDIE defaults to explicit region-masking / in-app canvas isolation.',
    limitations,
  };

  cachedEnvReport = { report, ts: Date.now() };
  return report;
}

export function getIceServersFromEnv(): UrdieIceServerConfig[] {
  const servers: UrdieIceServerConfig[] = [];
  const stunUrl = process.env.URDIE_STUN_URL?.trim();
  if (stunUrl) {
    servers.push({ urls: stunUrl.split(',').map((u) => u.trim()).filter(Boolean) });
  } else {
    servers.push({ urls: ['stun:stun.l.google.com:19302'] });
  }
  const turnUrl = process.env.URDIE_TURN_URL?.trim();
  if (turnUrl) {
    const entry: UrdieIceServerConfig = {
      urls: turnUrl.split(',').map((u) => u.trim()).filter(Boolean),
    };
    if (process.env.URDIE_TURN_USERNAME) entry.username = process.env.URDIE_TURN_USERNAME;
    if (process.env.URDIE_TURN_CREDENTIAL) entry.credential = process.env.URDIE_TURN_CREDENTIAL;
    servers.push(entry);
  }
  return servers;
}

// ---------------------------------------------------------------------------
// 3. Normalized 0–1000 Coordinate System (Multi-Monitor + Scale + Rotation)
// ---------------------------------------------------------------------------

function rotateNormalized(nx: number, ny: number, rotation: 0 | 90 | 180 | 270): { x: number; y: number } {
  switch (rotation) {
    case 90:
      return { x: 1000 - ny, y: nx };
    case 180:
      return { x: 1000 - nx, y: 1000 - ny };
    case 270:
      return { x: ny, y: 1000 - nx };
    default:
      return { x: nx, y: ny };
  }
}

export function normalizeToMonitorCoords(
  coord: NormalizedCoord,
  monitors: MonitorGeometry[],
  opts?: { activeMonitorId?: string; frameAgeMs?: number | null },
): { ok: true; mapped: MappedDisplayCoordinates } | { ok: false; error: string } {
  if (!Number.isFinite(coord.x) || !Number.isFinite(coord.y)) {
    return { ok: false, error: 'Normalized coordinates must be finite numbers.' };
  }
  if (coord.x < 0 || coord.x > 1000 || coord.y < 0 || coord.y > 1000) {
    return { ok: false, error: `Normalized coordinates (${coord.x}, ${coord.y}) are outside 0..1000.` };
  }
  if (
    (coord.toX !== undefined || coord.toY !== undefined) &&
    (typeof coord.toX !== 'number' ||
      typeof coord.toY !== 'number' ||
      !Number.isFinite(coord.toX) ||
      !Number.isFinite(coord.toY) ||
      coord.toX < 0 ||
      coord.toX > 1000 ||
      coord.toY < 0 ||
      coord.toY > 1000)
  ) {
    return { ok: false, error: 'Drag destination coordinates (toX, toY) must be finite numbers within 0..1000.' };
  }

  const list = monitors.length > 0 ? monitors : DEFAULT_MONITORS;
  const monitor =
    (coord.monitorId ? list.find((m) => m.id === coord.monitorId) : undefined) ||
    (opts?.activeMonitorId ? list.find((m) => m.id === opts.activeMonitorId) : undefined) ||
    list.find((m) => m.primary) ||
    list[0];

  const baseBounds = coord.windowBounds
    ? {
        x: Math.max(monitor.x, coord.windowBounds.x),
        y: Math.max(monitor.y, coord.windowBounds.y),
        width: Math.max(1, Math.min(monitor.width, coord.windowBounds.width)),
        height: Math.max(1, Math.min(monitor.height, coord.windowBounds.height)),
      }
    : { x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height };

  const rotStart = rotateNormalized(coord.x, coord.y, monitor.rotation);
  const rawLogicalX = baseBounds.x + (rotStart.x / 1000) * baseBounds.width;
  const rawLogicalY = baseBounds.y + (rotStart.y / 1000) * baseBounds.height;
  const logicalX = Math.max(monitor.x, Math.min(monitor.x + monitor.width - 1, Math.round(rawLogicalX)));
  const logicalY = Math.max(monitor.y, Math.min(monitor.y + monitor.height - 1, Math.round(rawLogicalY)));
  const clamped = logicalX !== Math.round(rawLogicalX) || logicalY !== Math.round(rawLogicalY);

  const scale = Number.isFinite(monitor.scale) && monitor.scale > 0 ? monitor.scale : 1;
  const mapped: MappedDisplayCoordinates = {
    monitorId: monitor.id,
    logicalX,
    logicalY,
    physicalX: Math.round(logicalX * scale),
    physicalY: Math.round(logicalY * scale),
    scale,
    rotation: monitor.rotation,
    clamped,
    frameAgeMs: opts?.frameAgeMs ?? null,
  };

  if (coord.toX !== undefined && coord.toY !== undefined) {
    const rotEnd = rotateNormalized(coord.toX, coord.toY, monitor.rotation);
    const toLX = Math.max(
      monitor.x,
      Math.min(monitor.x + monitor.width - 1, Math.round(baseBounds.x + (rotEnd.x / 1000) * baseBounds.width)),
    );
    const toLY = Math.max(
      monitor.y,
      Math.min(monitor.y + monitor.height - 1, Math.round(baseBounds.y + (rotEnd.y / 1000) * baseBounds.height)),
    );
    mapped.toLogicalX = toLX;
    mapped.toLogicalY = toLY;
    mapped.toPhysicalX = Math.round(toLX * scale);
    mapped.toPhysicalY = Math.round(toLY * scale);
  }

  return { ok: true, mapped };
}

// ---------------------------------------------------------------------------
// 4. Strict 17-Verb Action Validation & Pre-Execution Safety Interlock
// ---------------------------------------------------------------------------

const COORDINATE_VERBS = new Set<UrdieActionVerb>(['move', 'click', 'drag', 'scroll']);

const BLOCKED_AUTH_OR_SYSTEM_RE =
  /\b(?:polkit|pkexec|sudo\s+|su\s+-|gnome-keyring|pinentry|ssh-askpass|pam_unix|authenticate\s+to\s+run|root\s+password|system\s+authorization|unlock\s+keyring|kwallet|bitwarden|1password|keepass)\b/i;

const BLOCKED_SECRET_EXTRACTION_RE =
  /(?:cat\s+.*(?:\.env|id_rsa|id_ed25519|secrets\.env|shadow|credentials)|printenv|env\s*\||\.ssh\/|\.aws\/credentials)/i;

const DESTRUCTIVE_OP_RE =
  /\b(?:rm\s+-rf|mkfs|dd\s+if=|shred\s+|wipefs|fdisk|parted|chmod\s+777\s+\/|chown\s+-R\s+|git\s+push\s+--force|git\s+reset\s+--hard|drop\s+table|truncate\s+table|delete\s+all\s+files)\b/i;

const EXTERNAL_PUBLISH_RE =
  /\b(?:git\s+push|npm\s+publish|twine\s+upload|docker\s+push|gh\s+pr\s+merge|kubectl\s+apply|terraform\s+apply|curl\s+-X\s+(?:POST|PUT|DELETE))\b/i;

const SHELL_INJECTION_RE = /(?:;\s*|\|\||&&|`|\$\(|>\s*\/dev\/)/;

const APPROVED_APP_ALLOWLIST = new Set([
  'firefox',
  'google-chrome',
  'chromium',
  'code',
  'vscode',
  'gnome-terminal',
  'terminal',
  'nautilus',
  'files',
  'gedit',
  'gnome-text-editor',
  'libreoffice',
  'calculator',
  'gnome-calculator',
  'settings',
  'gnome-control-center',
  'vlc',
  'evince',
  'thunderbird',
]);

export function hashUrdieAction(action: UrdieActionMessage): string {
  const canonical = JSON.stringify({
    v: action.protocol_version,
    s: action.session_id,
    t: action.task_id,
    a: action.action_id,
    verb: action.verb,
    target: action.target,
    c: action.normalized_coordinates ?? null,
    p: action.parameters,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function validateUrdieAction(
  raw: unknown,
  ctx: {
    sessionId: string;
    seenActionIds: Set<string>;
    monitors: MonitorGeometry[];
    activeMonitorId: string;
    frameAgeMs: number | null;
    staleFrameMaxMs: number;
    requireFreshFrameForCoords?: boolean;
    now?: number;
  },
): UrdieActionValidationResult {
  const now = ctx.now ?? Date.now();
  const errors: string[] = [];

  if (!raw || typeof raw !== 'object') {
    return { valid: false, errors: ['Action payload must be a JSON object.'] };
  }
  const obj = raw as Record<string, unknown>;

  if (obj.protocol_version !== URDIE_PROTOCOL_VERSION) {
    errors.push(`Unsupported protocol_version "${String(obj.protocol_version)}"; expected "${URDIE_PROTOCOL_VERSION}".`);
  }
  if (typeof obj.session_id !== 'string' || !obj.session_id.trim()) {
    errors.push('session_id is required.');
  } else if (obj.session_id !== ctx.sessionId) {
    errors.push(`session_id mismatch: expected "${ctx.sessionId}".`);
  }
  if (typeof obj.task_id !== 'string' || !obj.task_id.trim()) {
    errors.push('task_id is required.');
  }
  if (typeof obj.action_id !== 'string' || !obj.action_id.trim()) {
    errors.push('action_id is required.');
  } else if (ctx.seenActionIds.has(obj.action_id)) {
    return {
      valid: false,
      duplicate: true,
      errors: [`Duplicate action_id "${obj.action_id}" rejected for idempotency.`],
    };
  }

  if (typeof obj.verb !== 'string' || !URDIE_VERB_SET.has(obj.verb)) {
    errors.push(`Unknown action verb "${String(obj.verb)}". Allowed: ${URDIE_ACTION_VERBS.join(', ')}.`);
  }
  const verb = obj.verb as UrdieActionVerb;

  if (typeof obj.target !== 'string') {
    errors.push('target must be a string.');
  }

  const parameters =
    obj.parameters && typeof obj.parameters === 'object' && !Array.isArray(obj.parameters)
      ? (obj.parameters as Record<string, unknown>)
      : null;
  if (!parameters) {
    errors.push('parameters must be a plain object.');
  }

  const permLevel = obj.permission_level;
  if (permLevel !== 1 && permLevel !== 2 && permLevel !== 3) {
    errors.push('permission_level must be 1, 2, or 3.');
  }

  const timestamp = typeof obj.timestamp === 'number' && Number.isFinite(obj.timestamp) ? obj.timestamp : NaN;
  const timeout =
    typeof obj.timeout === 'number' && Number.isFinite(obj.timeout) && obj.timeout > 0 && obj.timeout <= 120_000
      ? obj.timeout
      : NaN;

  if (!Number.isFinite(timestamp)) {
    errors.push('timestamp must be a finite Unix epoch ms number.');
  }
  if (!Number.isFinite(timeout)) {
    errors.push('timeout must be a positive number <= 120000 ms.');
  }
  if (Number.isFinite(timestamp) && Number.isFinite(timeout)) {
    if (now - timestamp > timeout + 5_000) {
      return {
        valid: false,
        expired: true,
        errors: [`Action "${String(obj.action_id)}" expired (${Math.round(now - timestamp)}ms old, timeout ${timeout}ms).`],
      };
    }
    if (timestamp - now > 30_000) {
      errors.push('Action timestamp is too far in the future.');
    }
  }

  if (typeof obj.expected_result !== 'string' || !obj.expected_result.trim()) {
    errors.push('expected_result is required.');
  }

  const validVerifications = new Set(['none', 'frame_change', 'ocr_match', 'window_state', 'manual_confirm']);
  const verificationReq =
    typeof obj.verification_requirement === 'string' && validVerifications.has(obj.verification_requirement)
      ? (obj.verification_requirement as UrdieActionMessage['verification_requirement'])
      : null;
  if (!verificationReq) {
    errors.push('verification_requirement must be one of none, frame_change, ocr_match, window_state, manual_confirm.');
  }

  // Coordinate validation & stale frame check
  let mappedCoordinates: MappedDisplayCoordinates | null = null;
  let normalizedCoords: NormalizedCoord | null = null;

  if (obj.normalized_coordinates !== undefined && obj.normalized_coordinates !== null) {
    if (typeof obj.normalized_coordinates !== 'object') {
      errors.push('normalized_coordinates must be an object or null.');
    } else {
      normalizedCoords = obj.normalized_coordinates as NormalizedCoord;
      const mapped = normalizeToMonitorCoords(normalizedCoords, ctx.monitors, {
        activeMonitorId: ctx.activeMonitorId,
        frameAgeMs: ctx.frameAgeMs,
      });
      if (!mapped.ok) {
        errors.push(mapped.error);
      } else {
        mappedCoordinates = mapped.mapped;
      }
    }
  } else if (COORDINATE_VERBS.has(verb) && verb !== 'scroll') {
    errors.push(`Verb "${verb}" requires normalized_coordinates within 0..1000.`);
  }

  if (
    ctx.requireFreshFrameForCoords &&
    COORDINATE_VERBS.has(verb) &&
    (ctx.frameAgeMs === null || ctx.frameAgeMs > ctx.staleFrameMaxMs)
  ) {
    return {
      valid: false,
      staleFrame: true,
      errors: [
        ctx.frameAgeMs === null
          ? `Cannot execute "${verb}" without an observed screen frame.`
          : `Stale screen frame (${Math.round(ctx.frameAgeMs)}ms > ${ctx.staleFrameMaxMs}ms max); re-observe before clicking or dragging.`,
      ],
    };
  }

  if (verb === 'drag' && normalizedCoords && (normalizedCoords.toX === undefined || normalizedCoords.toY === undefined)) {
    errors.push('Verb "drag" requires destination coordinates (toX, toY).');
  }

  if (verb === 'launch' && parameters) {
    const appName = String(parameters.app || obj.target || '').trim().toLowerCase();
    if (!appName || SHELL_INJECTION_RE.test(appName)) {
      errors.push('Verb "launch" requires a safe application name without shell metacharacters.');
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const normalizedAction: UrdieActionMessage = {
    protocol_version: URDIE_PROTOCOL_VERSION,
    session_id: obj.session_id as string,
    task_id: obj.task_id as string,
    action_id: obj.action_id as string,
    verb,
    target: (obj.target as string).slice(0, 240),
    normalized_coordinates: normalizedCoords,
    parameters: parameters!,
    permission_level: permLevel as UrdiePermissionLevel,
    approval_id: typeof obj.approval_id === 'string' ? obj.approval_id : null,
    timestamp,
    timeout,
    expected_result: (obj.expected_result as string).slice(0, 320),
    verification_requirement: verificationReq!,
  };

  return {
    valid: true,
    errors: [],
    normalizedAction,
    mappedCoordinates,
  };
}

export function classifyUrdieActionSafety(
  action: UrdieActionMessage,
  ctx: {
    activeApp?: string | null;
    cursorMode: UrdieCursorMode;
    hasValidApproval?: boolean;
  },
): UrdieSafetyEvaluation {
  const reasons: string[] = [];
  const textToInspect = redactSecrets(
    [
      action.target,
      action.expected_result,
      String(action.parameters.text ?? ''),
      String(action.parameters.app ?? ''),
      String(action.parameters.command ?? ''),
      String(action.parameters.path ?? ''),
      ctx.activeApp ?? '',
    ].join(' '),
  );

  // Hard L3 blocks (cannot be bypassed by model decisions)
  if (action.permission_level === 3) {
    return {
      decision: 'block',
      riskLevel: 'critical',
      effectivePermissionLevel: 3,
      category: 'restricted_level_3',
      reasons: ['Action explicitly classified as Level 3 restricted and blocked by local safety interlock.'],
      requiresFreshObservation: true,
    };
  }

  if (BLOCKED_AUTH_OR_SYSTEM_RE.test(textToInspect)) {
    return {
      decision: 'block',
      riskLevel: 'critical',
      effectivePermissionLevel: 3,
      category: 'auth_or_privileged_prompt',
      reasons: ['Interaction with privileged authentication, keyring, password, or system authorization targets is hard-blocked.'],
      requiresFreshObservation: true,
    };
  }

  if (BLOCKED_SECRET_EXTRACTION_RE.test(textToInspect)) {
    return {
      decision: 'block',
      riskLevel: 'critical',
      effectivePermissionLevel: 3,
      category: 'credential_extraction',
      reasons: ['Potential credential or secret file access detected and blocked locally.'],
      requiresFreshObservation: false,
    };
  }

  if (action.parameters.path && typeof action.parameters.path === 'string' && isProtectedPath(action.parameters.path)) {
    return {
      decision: 'block',
      riskLevel: 'critical',
      effectivePermissionLevel: 3,
      category: 'protected_system_path',
      reasons: [`Target path "${action.parameters.path}" is protected and cannot be modified or manipulated.`],
      requiresFreshObservation: false,
    };
  }

  if (DESTRUCTIVE_OP_RE.test(textToInspect)) {
    return {
      decision: 'block',
      riskLevel: 'critical',
      effectivePermissionLevel: 3,
      category: 'destructive_operation',
      reasons: ['Destructive filesystem, disk, or database operation detected and hard-blocked.'],
      requiresFreshObservation: true,
    };
  }

  if (EXTERNAL_PUBLISH_RE.test(textToInspect)) {
    return {
      decision: 'require_approval',
      riskLevel: 'high',
      effectivePermissionLevel: 2,
      category: 'external_publication',
      reasons: ['External publication or remote mutation requires explicit user approval.'],
      requiresFreshObservation: true,
    };
  }

  // Raw arbitrary command strings are never permitted
  if (typeof action.parameters.command === 'string' && action.parameters.command.trim()) {
    return {
      decision: 'block',
      riskLevel: 'high',
      effectivePermissionLevel: 3,
      category: 'arbitrary_command_bypass',
      reasons: ['Raw executable command strings cannot bypass the capability registry. Use structured allowlisted verbs.'],
      requiresFreshObservation: false,
    };
  }

  // Level 1 non-mutating / preview-only verbs
  if (
    action.verb === 'wait' ||
    action.verb === 'canvas' ||
    action.verb === 'screenshot' ||
    action.verb === 'hangup'
  ) {
    return {
      decision: 'allow',
      riskLevel: 'low',
      effectivePermissionLevel: 1,
      category: 'read_or_overlay_only',
      reasons: [`Verb "${action.verb}" does not mutate the host OS.`],
      requiresFreshObservation: false,
    };
  }

  // In virtual preview mode, pointer actions only move the in-app ULTRON preview cursor
  if (
    ctx.cursorMode === 'virtual' &&
    (action.verb === 'move' || action.verb === 'click' || action.verb === 'drag' || action.verb === 'scroll')
  ) {
    return {
      decision: 'allow',
      riskLevel: 'low',
      effectivePermissionLevel: 1,
      category: 'virtual_preview_only',
      reasons: ['Virtual Cursor Mode renders an in-app preview only and does not move the physical OS pointer.'],
      requiresFreshObservation: false,
    };
  }

  // Check launch allowlist
  if (action.verb === 'launch') {
    const appName = String(action.parameters.app || action.target || '').trim().toLowerCase();
    if (!APPROVED_APP_ALLOWLIST.has(appName)) {
      return {
        decision: 'require_approval',
        riskLevel: 'high',
        effectivePermissionLevel: 2,
        category: 'unlisted_application_launch',
        reasons: [`Application "${appName || 'unknown'}" is not in the pre-approved Linux allowlist and requires explicit approval.`],
        requiresFreshObservation: true,
      };
    }
    if (!ctx.hasValidApproval) {
      return {
        decision: 'require_approval',
        riskLevel: 'medium',
        effectivePermissionLevel: 2,
        category: 'application_launch',
        reasons: [`Launching "${appName}" requires explicit user confirmation.`],
        requiresFreshObservation: true,
      };
    }
  }

  // Explicit confirm verb always pauses for user approval
  if (action.verb === 'confirm') {
    return {
      decision: ctx.hasValidApproval ? 'allow' : 'require_approval',
      riskLevel: 'medium',
      effectivePermissionLevel: 2,
      category: 'explicit_confirmation',
      reasons: ['Action explicitly requests user confirmation before proceeding.'],
      requiresFreshObservation: true,
    };
  }

  // System OS input mutations require approval unless already approved
  const mutatingSystemVerbs = new Set<UrdieActionVerb>([
    'click',
    'drag',
    'type',
    'press',
    'hotkey',
    'paste',
    'space_left',
    'space_right',
    'spotlight',
  ]);
  if (mutatingSystemVerbs.has(action.verb) || action.permission_level === 2) {
    if (ctx.hasValidApproval) {
      return {
        decision: 'allow',
        riskLevel: action.verb === 'paste' || action.verb === 'hotkey' ? 'medium' : 'low',
        effectivePermissionLevel: 2,
        category: 'approved_os_input',
        reasons: ['Parameter-bound user approval verified for OS input mutation.'],
        requiresFreshObservation: true,
      };
    }
    reasons.push(`System input action "${action.verb}" mutates host desktop state and requires explicit approval.`);
    return {
      decision: 'require_approval',
      riskLevel: action.verb === 'paste' || action.verb === 'hotkey' || action.verb === 'drag' ? 'medium' : 'low',
      effectivePermissionLevel: 2,
      category: 'os_input_mutation',
      reasons,
      requiresFreshObservation: true,
    };
  }

  return {
    decision: 'allow',
    riskLevel: 'low',
    effectivePermissionLevel: 1,
    category: 'safe_pointer_motion',
    reasons: ['Validated low-risk desktop action.'],
    requiresFreshObservation: false,
  };
}

// ---------------------------------------------------------------------------
// 5. Voice/Text Intent -> Structured 17-Verb Action Proposal (EN/Tamil/Tanglish)
// ---------------------------------------------------------------------------

export function isInterruptionPhrase(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return (
    /\b(?:stop,?\s*i(?:'ll|\s+will)?\s+take\s+control|i(?:'m|\s+am)?\s+taking\s+over|stop\s+now|emergency\s+stop|abort\s+now|freeze|hands\s+off|let\s+me\s+take\s+over)\b/i.test(lower) ||
    /\b(?:nillu|niruthu|vidunga|naan\s+paathukuren|naane\s+pannikiren)\b/i.test(lower) ||
    /(நிறுத்து|நான்\s+பார்த்துக்கிறேன்|விடு|எடுத்துக்கொள்கிறேன்)/.test(raw)
  );
}

export function negotiateVideoCodec(offered: string[], preferred: UrdieCodec[] = ['H264', 'VP8', 'VP9']): UrdieCodec | null {
  const upperOffered = new Set(offered.map((c) => c.trim().toUpperCase().replace(/^VIDEO\//, '')));
  for (const codec of preferred) {
    if (upperOffered.has(codec)) return codec;
  }
  return null;
}

function summarizeLatencies(samples: number[]): LatencyStats {
  if (samples.length === 0) {
    return { count: 0, lastMs: null, p50Ms: null, p95Ms: null, avgMs: null };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = samples.reduce((acc, v) => acc + v, 0);
  const p50Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.5));
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  const round2 = (n: number) => Math.round(n * 100) / 100;
  return {
    count: samples.length,
    lastMs: round2(samples[samples.length - 1]),
    p50Ms: round2(sorted[p50Idx]),
    p95Ms: round2(sorted[p95Idx]),
    avgMs: round2(sum / samples.length),
  };
}

// ---------------------------------------------------------------------------
// 6. Session Record & Manager (Server-Authoritative, User-Isolated)
// ---------------------------------------------------------------------------

interface InternalSession {
  sessionId: string;
  userId: string;
  state: UrdieSessionState;
  createdAt: number;
  updatedAt: number;
  cursorMode: UrdieCursorMode;
  activeTaskId: string | null;
  activeTaskTitle: string | null;
  currentAction: UrdieActionMessage | null;
  consent: UrdieSessionSnapshot['consent'];
  webrtc: UrdieSessionSnapshot['webrtc'] & {
    lastOfferSdp: string | null;
    lastAnswerSdp: string | null;
    iceCandidates: Array<{ candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null; from: string }>;
  };
  mediaConfig: UrdieMediaConfig;
  activeMonitorId: string;
  monitors: MonitorGeometry[];
  sharingSource: 'browser_display_media' | 'linux_portal' | 'none';
  frameCount: number;
  skippedIdenticalFrames: number;
  lastFrameHash: string | null;
  lastFrameAt: number | null;
  lastFrameDataUrl: string | null;
  lastOcrText: string;
  highResStillPending: boolean;
  micActive: boolean;
  vadSpeaking: boolean;
  currentAdaptiveFps: number;
  activeProvider: UrdieSessionSnapshot['provider']['activeProvider'];
  virtualCursor: UrdieSessionSnapshot['virtualCursor'];
  canvasOverlays: UrdieCanvasElement[];
  takeover: UrdieSessionSnapshot['takeover'];
  seenActionIds: Set<string>;
  queuedActions: UrdieActionMessage[];
  pendingApprovals: Map<string, UrdieApprovalRecord>;
  timeline: UrdieTimelineEntry[];
  latencies: UrdieStageLatencies;
  lastError: string | null;
  listeners: Set<(ev: UrdieSessionEvent) => void>;
}

const MAX_TIMELINE_ENTRIES = 80;
const MAX_LATENCY_SAMPLES = 100;
const MAX_TRAIL_POINTS = 18;
const MAX_CANVAS_OVERLAYS = 24;
const MAX_QUEUED_ACTIONS = 16;

function pushLatency(bucket: number[], ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  bucket.push(ms);
  if (bucket.length > MAX_LATENCY_SAMPLES) bucket.shift();
}

export class UrdieSessionManager {
  private readonly sessions = new Map<string, InternalSession>();
  private readonly localAgent?: UrdieLocalAgentExecutor;

  constructor(opts?: { localAgent?: UrdieLocalAgentExecutor }) {
    this.localAgent = opts?.localAgent;
  }

  private getOwned(sessionId: string, userId: string): InternalSession | null {
    const s = this.sessions.get(sessionId);
    if (!s || s.userId !== userId) return null;
    return s;
  }

  private emit(session: InternalSession, type: string, payload: Record<string, unknown>): UrdieSessionEvent {
    const ev: UrdieSessionEvent = {
      eventId: `ev_${crypto.randomBytes(6).toString('hex')}`,
      sessionId: session.sessionId,
      type,
      ts: Date.now(),
      payload,
    };
    session.updatedAt = ev.ts;
    for (const listener of session.listeners) {
      try {
        listener(ev);
      } catch {
        // Ignore disconnected listeners
      }
    }
    return ev;
  }

  private pushTimeline(
    session: InternalSession,
    entry: Omit<UrdieTimelineEntry, 'id' | 'ts'>,
  ): void {
    session.timeline.push({
      id: `tl_${crypto.randomBytes(4).toString('hex')}`,
      ts: Date.now(),
      ...entry,
      summary: redactSecrets(entry.summary).slice(0, 320),
    });
    if (session.timeline.length > MAX_TIMELINE_ENTRIES) {
      session.timeline.splice(0, session.timeline.length - MAX_TIMELINE_ENTRIES);
    }
  }

  private pickActiveProvider(): UrdieSessionSnapshot['provider']['activeProvider'] {
    if (isGeminiConfigured()) return 'gemini';
    if (isNvidiaConfigured()) return 'nvidia';
    if (process.env.OLLAMA_BASE_URL || process.env.OLLAMA_HOST) return 'ollama';
    return 'deterministic';
  }

  private toSnapshot(session: InternalSession): UrdieSessionSnapshot {
    const now = Date.now();
    // Prune expired canvas overlays lazily
    session.canvasOverlays = session.canvasOverlays.filter((o) => !o.expiresAt || o.expiresAt > now);
    const frameAgeMs = session.lastFrameAt !== null ? Math.max(0, now - session.lastFrameAt) : null;
    const lastFrameFresh = frameAgeMs !== null && frameAgeMs <= session.mediaConfig.staleFrameMaxMs;

    return {
      sessionId: session.sessionId,
      userId: session.userId,
      state: session.state,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      cursorMode: session.cursorMode,
      activeTaskId: session.activeTaskId,
      activeTaskTitle: session.activeTaskTitle,
      currentAction: session.currentAction,
      consent: { ...session.consent },
      webrtc: {
        connectionState: session.webrtc.connectionState,
        dataChannelState: session.webrtc.dataChannelState,
        negotiatedVideoCodec: session.webrtc.negotiatedVideoCodec,
        negotiatedAudioCodec: session.webrtc.negotiatedAudioCodec,
        hasOffer: Boolean(session.webrtc.lastOfferSdp),
        hasAnswer: Boolean(session.webrtc.lastAnswerSdp),
        iceCandidateCount: session.webrtc.iceCandidates.length,
        iceServers: session.webrtc.iceServers,
        rttMs: session.webrtc.rttMs,
        packetLossPct: session.webrtc.packetLossPct,
        bitrateKbps: session.webrtc.bitrateKbps,
        reconnectCount: session.webrtc.reconnectCount,
        lastSignalAt: session.webrtc.lastSignalAt,
      },
      media: {
        config: { ...session.mediaConfig },
        activeMonitorId: session.activeMonitorId,
        monitors: session.monitors.map((m) => ({ ...m })),
        sharingSource: session.sharingSource,
        frameCount: session.frameCount,
        skippedIdenticalFrames: session.skippedIdenticalFrames,
        lastFrameHash: session.lastFrameHash,
        lastFrameAt: session.lastFrameAt,
        lastFrameAgeMs: frameAgeMs,
        lastFrameFresh,
        highResStillPending: session.highResStillPending,
        overlayExclusionStatus: 'region_masking_fallback',
        micActive: session.micActive,
        vadSpeaking: session.vadSpeaking,
        currentAdaptiveFps: session.currentAdaptiveFps,
      },
      provider: {
        activeProvider: session.activeProvider,
        adapterMode: 'sampled_frame_and_audio_adapter',
        nativeWebRtcIngest: false,
      },
      virtualCursor: {
        ...session.virtualCursor,
        trail: session.virtualCursor.trail.slice(-MAX_TRAIL_POINTS),
      },
      canvasOverlays: session.canvasOverlays.map((o) => ({ ...o })),
      takeover: { ...session.takeover },
      queuedActionsCount: session.queuedActions.length,
      pendingApprovals: Array.from(session.pendingApprovals.values()).filter((a) => a.status === 'pending'),
      timeline: session.timeline.slice(-40),
      latency: {
        sampleCount:
          session.latencies.captureMs.length +
          session.latencies.transportMs.length +
          session.latencies.inferenceMs.length +
          session.latencies.actionGenMs.length +
          session.latencies.executionMs.length +
          session.latencies.verificationMs.length,
        capture: summarizeLatencies(session.latencies.captureMs),
        encode: summarizeLatencies(session.latencies.encodeMs),
        transport: summarizeLatencies(session.latencies.transportMs),
        inference: summarizeLatencies(session.latencies.inferenceMs),
        actionGeneration: summarizeLatencies(session.latencies.actionGenMs),
        execution: summarizeLatencies(session.latencies.executionMs),
        verification: summarizeLatencies(session.latencies.verificationMs),
        note: 'All latency figures are measured directly from live session timestamps (zero synthetic speedups).',
      },
      lastError: session.lastError,
    };
  }

  createSession(
    userId: string,
    opts?: {
      cursorMode?: UrdieCursorMode;
      mediaConfig?: Partial<UrdieMediaConfig>;
      monitors?: MonitorGeometry[];
      screenAuthorized?: boolean;
      micAuthorized?: boolean;
      externalProviderVisionAuthorized?: boolean;
    },
  ): UrdieSessionSnapshot {
    const now = Date.now();
    const sessionId = `urdie_${crypto.randomBytes(6).toString('hex')}`;
    const monitors = opts?.monitors?.length ? opts.monitors : DEFAULT_MONITORS.map((m) => ({ ...m }));
    const mediaConfig: UrdieMediaConfig = {
      ...DEFAULT_MEDIA_CONFIG,
      ...(opts?.mediaConfig || {}),
    };
    const session: InternalSession = {
      sessionId,
      userId,
      state: 'idle',
      createdAt: now,
      updatedAt: now,
      cursorMode: opts?.cursorMode === 'system' ? 'system' : 'virtual',
      activeTaskId: null,
      activeTaskTitle: null,
      currentAction: null,
      consent: {
        screenAuthorized: Boolean(opts?.screenAuthorized),
        micAuthorized: Boolean(opts?.micAuthorized),
        externalProviderVisionAuthorized: Boolean(opts?.externalProviderVisionAuthorized),
        updatedAt: now,
      },
      webrtc: {
        connectionState: 'new',
        dataChannelState: 'closed',
        negotiatedVideoCodec: null,
        negotiatedAudioCodec: null,
        hasOffer: false,
        hasAnswer: false,
        iceCandidateCount: 0,
        iceServers: getIceServersFromEnv(),
        rttMs: null,
        packetLossPct: null,
        bitrateKbps: null,
        reconnectCount: 0,
        lastSignalAt: null,
        lastOfferSdp: null,
        lastAnswerSdp: null,
        iceCandidates: [],
      },
      mediaConfig,
      activeMonitorId: monitors.find((m) => m.primary)?.id ?? monitors[0].id,
      monitors,
      sharingSource: 'none',
      frameCount: 0,
      skippedIdenticalFrames: 0,
      lastFrameHash: null,
      lastFrameAt: null,
      lastFrameDataUrl: null,
      lastOcrText: '',
      highResStillPending: false,
      micActive: false,
      vadSpeaking: false,
      currentAdaptiveFps: mediaConfig.targetFps,
      activeProvider: this.pickActiveProvider(),
      virtualCursor: {
        x: 500,
        y: 500,
        visible: false,
        trail: [],
        mode: opts?.cursorMode === 'system' ? 'system' : 'virtual',
        lastActionLabel: null,
      },
      canvasOverlays: [],
      takeover: {
        active: false,
        reason: null,
        origin: null,
        originConfidence: null,
        requiresFreshObservation: false,
        detectedAt: null,
      },
      seenActionIds: new Set(),
      queuedActions: [],
      pendingApprovals: new Map(),
      timeline: [],
      latencies: {
        captureMs: [],
        encodeMs: [],
        transportMs: [],
        inferenceMs: [],
        actionGenMs: [],
        executionMs: [],
        verificationMs: [],
      },
      lastError: null,
      listeners: new Set(),
    };
    this.sessions.set(sessionId, session);
    this.pushTimeline(session, {
      type: 'session',
      summary: `Created real-time session (${session.cursorMode} cursor mode; consent required before capture/mic).`,
      status: 'created',
    });
    return this.toSnapshot(session);
  }

  listSessions(userId: string): UrdieSessionSnapshot[] {
    const out: UrdieSessionSnapshot[] = [];
    for (const s of this.sessions.values()) {
      if (s.userId === userId) out.push(this.toSnapshot(s));
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getSession(sessionId: string, userId: string): UrdieSessionSnapshot | null {
    const s = this.getOwned(sessionId, userId);
    return s ? this.toSnapshot(s) : null;
  }

  subscribe(sessionId: string, userId: string, listener: (ev: UrdieSessionEvent) => void): (() => void) | null {
    const s = this.getOwned(sessionId, userId);
    if (!s) return null;
    s.listeners.add(listener);
    return () => {
      s.listeners.delete(listener);
    };
  }

  updateConsent(
    sessionId: string,
    userId: string,
    patch: {
      screenAuthorized?: boolean;
      micAuthorized?: boolean;
      externalProviderVisionAuthorized?: boolean;
      cursorMode?: UrdieCursorMode;
      activeMonitorId?: string;
      monitors?: MonitorGeometry[];
      sharingSource?: 'browser_display_media' | 'linux_portal' | 'none';
      micActive?: boolean;
      vadSpeaking?: boolean;
    },
  ): UrdieSessionSnapshot | null {
    const s = this.getOwned(sessionId, userId);
    if (!s) return null;
    const now = Date.now();
    if (patch.screenAuthorized !== undefined) {
      s.consent.screenAuthorized = Boolean(patch.screenAuthorized);
      if (!s.consent.screenAuthorized) {
        s.lastFrameDataUrl = null;
        s.lastFrameHash = null;
        s.lastFrameAt = null;
        s.sharingSource = 'none';
      }
    }
    if (patch.micAuthorized !== undefined) {
      s.consent.micAuthorized = Boolean(patch.micAuthorized);
      if (!s.consent.micAuthorized) {
        s.micActive = false;
        s.vadSpeaking = false;
      }
    }
    if (patch.externalProviderVisionAuthorized !== undefined) {
      s.consent.externalProviderVisionAuthorized = Boolean(patch.externalProviderVisionAuthorized);
    }
    s.consent.updatedAt = now;
    if (patch.cursorMode === 'virtual' || patch.cursorMode === 'system') {
      s.cursorMode = patch.cursorMode;
      s.virtualCursor.mode = patch.cursorMode;
    }
    if (patch.monitors?.length) {
      s.monitors = patch.monitors.slice(0, 8);
    }
    if (patch.activeMonitorId && s.monitors.some((m) => m.id === patch.activeMonitorId)) {
      s.activeMonitorId = patch.activeMonitorId;
    }
    if (patch.sharingSource) s.sharingSource = patch.sharingSource;
    if (patch.micActive !== undefined) s.micActive = Boolean(patch.micActive) && s.consent.micAuthorized;
    if (patch.vadSpeaking !== undefined) s.vadSpeaking = Boolean(patch.vadSpeaking) && s.micActive;

    this.pushTimeline(s, {
      type: 'consent',
      summary: `Updated controls: screen=${s.consent.screenAuthorized}, mic=${s.consent.micAuthorized}, vision=${s.consent.externalProviderVisionAuthorized}, cursor=${s.cursorMode}.`,
      status: 'updated',
    });
    this.emit(s, 'session:updated', { state: s.state, consent: s.consent, cursorMode: s.cursorMode });
    return this.toSnapshot(s);
  }

  handleSignal(
    sessionId: string,
    userId: string,
    signal: {
      type: 'offer' | 'answer' | 'ice_candidate' | 'codec_negotiation' | 'network_stats' | 'data_channel_state' | 'reconnect';
      sdp?: string;
      candidate?: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null };
      from?: string;
      offeredVideoCodecs?: string[];
      offeredAudioCodecs?: string[];
      rttMs?: number;
      packetLossPct?: number;
      bitrateKbps?: number;
      connectionState?: UrdieSessionSnapshot['webrtc']['connectionState'];
      dataChannelState?: 'closed' | 'open';
    },
  ): { ok: true; session: UrdieSessionSnapshot; negotiatedCodec?: UrdieCodec | null } | { ok: false; error: string } {
    const s = this.getOwned(sessionId, userId);
    if (!s) return { ok: false, error: 'Session not found.' };
    const start = performance.now();
    const now = Date.now();
    s.webrtc.lastSignalAt = now;

    if (signal.type === 'offer') {
      if (!signal.sdp || typeof signal.sdp !== 'string' || signal.sdp.length > 100_000) {
        return { ok: false, error: 'Valid SDP offer string is required.' };
      }
      s.webrtc.lastOfferSdp = signal.sdp;
      s.webrtc.connectionState = 'connecting';
      if (s.state === 'idle') s.state = 'connecting';
      this.pushTimeline(s, { type: 'signal', summary: 'Received WebRTC SDP offer.', status: 'connecting' });
      this.emit(s, 'signal:offer', { hasOffer: true });
    } else if (signal.type === 'answer') {
      if (!signal.sdp || typeof signal.sdp !== 'string' || signal.sdp.length > 100_000) {
        return { ok: false, error: 'Valid SDP answer string is required.' };
      }
      s.webrtc.lastAnswerSdp = signal.sdp;
      s.webrtc.connectionState = 'connected';
      if (s.state === 'connecting' || s.state === 'reconnecting' || s.state === 'idle') {
        s.state = 'active';
      }
      this.pushTimeline(s, { type: 'signal', summary: 'WebRTC SDP answer negotiated; persistent session connected.', status: 'connected' });
      this.emit(s, 'signal:answer', { hasAnswer: true, state: s.state });
    } else if (signal.type === 'ice_candidate') {
      if (!signal.candidate?.candidate) {
        return { ok: false, error: 'ICE candidate string is required.' };
      }
      if (s.webrtc.iceCandidates.length < 100) {
        s.webrtc.iceCandidates.push({
          candidate: signal.candidate.candidate.slice(0, 1024),
          sdpMid: signal.candidate.sdpMid ?? null,
          sdpMLineIndex: signal.candidate.sdpMLineIndex ?? null,
          from: signal.from || 'client',
        });
      }
      this.emit(s, 'signal:ice_candidate', { count: s.webrtc.iceCandidates.length });
    } else if (signal.type === 'codec_negotiation') {
      const negotiated = negotiateVideoCodec(signal.offeredVideoCodecs ?? [], s.mediaConfig.preferredCodecs);
      s.webrtc.negotiatedVideoCodec = negotiated;
      const audioOk = (signal.offeredAudioCodecs ?? ['opus']).some((a) => a.toLowerCase().includes('opus'));
      s.webrtc.negotiatedAudioCodec = audioOk ? 'opus' : null;
      this.pushTimeline(s, {
        type: 'signal',
        summary: `Negotiated codecs: video=${negotiated ?? 'none'}, audio=${s.webrtc.negotiatedAudioCodec ?? 'none'}.`,
        status: 'negotiated',
      });
      this.emit(s, 'signal:codec_negotiated', {
        video: negotiated,
        audio: s.webrtc.negotiatedAudioCodec,
      });
      pushLatency(s.latencies.transportMs, performance.now() - start);
      return { ok: true, session: this.toSnapshot(s), negotiatedCodec: negotiated };
    } else if (signal.type === 'network_stats') {
      if (typeof signal.rttMs === 'number' && Number.isFinite(signal.rttMs)) {
        s.webrtc.rttMs = Math.max(0, Math.round(signal.rttMs));
        pushLatency(s.latencies.transportMs, s.webrtc.rttMs);
      }
      if (typeof signal.packetLossPct === 'number' && Number.isFinite(signal.packetLossPct)) {
        s.webrtc.packetLossPct = Math.max(0, Math.min(100, Math.round(signal.packetLossPct * 100) / 100));
      }
      if (typeof signal.bitrateKbps === 'number' && Number.isFinite(signal.bitrateKbps)) {
        s.webrtc.bitrateKbps = Math.max(0, Math.round(signal.bitrateKbps));
      }
      if (signal.connectionState) s.webrtc.connectionState = signal.connectionState;
      // Adaptive FPS tuning from real observed RTT & packet loss
      if ((s.webrtc.packetLossPct ?? 0) > 5 || (s.webrtc.rttMs ?? 0) > 250) {
        s.currentAdaptiveFps = Math.max(s.mediaConfig.minFps, Math.floor(s.currentAdaptiveFps * 0.75));
      } else if ((s.webrtc.packetLossPct ?? 0) < 1 && (s.webrtc.rttMs ?? 0) < 80) {
        s.currentAdaptiveFps = Math.min(s.mediaConfig.maxFps, s.mediaConfig.targetFps);
      }
      this.emit(s, 'network:stats', {
        rttMs: s.webrtc.rttMs,
        packetLossPct: s.webrtc.packetLossPct,
        bitrateKbps: s.webrtc.bitrateKbps,
        adaptiveFps: s.currentAdaptiveFps,
      });
    } else if (signal.type === 'data_channel_state' && signal.dataChannelState) {
      s.webrtc.dataChannelState = signal.dataChannelState;
      if (signal.dataChannelState === 'open' && s.state === 'connecting') {
        s.state = 'active';
      }
      this.emit(s, 'signal:data_channel', { dataChannelState: s.webrtc.dataChannelState });
    } else if (signal.type === 'reconnect') {
      s.webrtc.reconnectCount += 1;
      s.webrtc.connectionState = 'connecting';
      s.state = 'reconnecting';
      this.pushTimeline(s, {
        type: 'signal',
        summary: `WebRTC reconnection initiated (attempt #${s.webrtc.reconnectCount}).`,
        status: 'reconnecting',
      });
      this.emit(s, 'signal:reconnect', { reconnectCount: s.webrtc.reconnectCount });
    } else {
      return { ok: false, error: `Unsupported signaling message type "${String(signal.type)}".` };
    }

    if (signal.type !== 'network_stats') {
      pushLatency(s.latencies.transportMs, performance.now() - start);
    }
    return { ok: true, session: this.toSnapshot(s) };
  }

  ingestFrame(
    sessionId: string,
    userId: string,
    frame: {
      frameHash?: string;
      imageDataUrl?: string;
      ocrText?: string;
      width?: number;
      height?: number;
      captureMs?: number;
      encodeMs?: number;
      highResStill?: boolean;
      source?: 'browser_display_media' | 'linux_portal';
    },
  ): { ok: true; changed: boolean; skipped: boolean; session: UrdieSessionSnapshot } | { ok: false; error: string } {
    const s = this.getOwned(sessionId, userId);
    if (!s) return { ok: false, error: 'Session not found.' };
    if (!s.consent.screenAuthorized) {
      return { ok: false, error: 'Screen capture consent has not been granted for this session.' };
    }
    const now = Date.now();
    const computedHash =
      frame.frameHash ||
      (frame.imageDataUrl
        ? crypto.createHash('sha256').update(frame.imageDataUrl).digest('hex').slice(0, 32)
        : null);

    if (typeof frame.captureMs === 'number') pushLatency(s.latencies.captureMs, frame.captureMs);
    if (typeof frame.encodeMs === 'number') pushLatency(s.latencies.encodeMs, frame.encodeMs);

    const isIdentical = Boolean(computedHash && s.lastFrameHash && computedHash === s.lastFrameHash && !frame.highResStill);
    s.lastFrameAt = now;
    if (frame.source) s.sharingSource = frame.source;
    if (typeof frame.ocrText === 'string') {
      s.lastOcrText = redactSecrets(frame.ocrText).slice(0, 12_000);
    }
    if (s.takeover.requiresFreshObservation) {
      s.takeover.requiresFreshObservation = false;
    }

    if (isIdentical) {
      s.skippedIdenticalFrames += 1;
      return { ok: true, changed: false, skipped: true, session: this.toSnapshot(s) };
    }

    if (computedHash) {
      s.lastFrameHash = computedHash;
      // Bounded single-frame RAM storage
      if (frame.imageDataUrl && frame.imageDataUrl.length <= 2_500_000) {
        s.lastFrameDataUrl = frame.imageDataUrl;
      }
      s.frameCount += 1;
      if (frame.highResStill) s.highResStillPending = false;
    }

    if (s.state === 'idle' || s.state === 'connecting') {
      s.state = 'active';
    }

    this.emit(s, 'frame:updated', {
      frameCount: s.frameCount,
      skippedIdenticalFrames: s.skippedIdenticalFrames,
      highResStill: Boolean(frame.highResStill),
      fresh: true,
    });
    return { ok: true, changed: true, skipped: false, session: this.toSnapshot(s) };
  }

  updateCanvas(
    sessionId: string,
    userId: string,
    patch: {
      cursor?: { x: number; y: number; visible?: boolean; label?: string };
      overlays?: UrdieCanvasElement[];
      clear?: boolean;
    },
  ): UrdieSessionSnapshot | null {
    const s = this.getOwned(sessionId, userId);
    if (!s) return null;
    const now = Date.now();
    if (patch.clear) {
      s.canvasOverlays = [];
      s.virtualCursor.trail = [];
    }
    if (patch.cursor) {
      const cx = Math.max(0, Math.min(1000, Math.round(patch.cursor.x)));
      const cy = Math.max(0, Math.min(1000, Math.round(patch.cursor.y)));
      s.virtualCursor.x = cx;
      s.virtualCursor.y = cy;
      if (patch.cursor.visible !== undefined) s.virtualCursor.visible = patch.cursor.visible;
      if (patch.cursor.label !== undefined) s.virtualCursor.lastActionLabel = redactSecrets(patch.cursor.label).slice(0, 80);
      s.virtualCursor.trail.push({ x: cx, y: cy, ts: now });
      if (s.virtualCursor.trail.length > MAX_TRAIL_POINTS) {
        s.virtualCursor.trail.splice(0, s.virtualCursor.trail.length - MAX_TRAIL_POINTS);
      }
    }
    if (Array.isArray(patch.overlays)) {
      const cleaned = patch.overlays
        .filter((o) => o && Number.isFinite(o.x) && Number.isFinite(o.y) && o.x >= 0 && o.x <= 1000 && o.y >= 0 && o.y <= 1000)
        .slice(0, MAX_CANVAS_OVERLAYS)
        .map((o) => ({
          ...o,
          id: (o.id || `ov_${crypto.randomBytes(3).toString('hex')}`).slice(0, 48),
          label: o.label ? redactSecrets(o.label).slice(0, 80) : undefined,
          expiresAt: o.expiresAt ?? now + 10_000,
        }));
      s.canvasOverlays = cleaned;
    }
    this.emit(s, 'canvas:updated', {
      virtualCursor: s.virtualCursor,
      overlayCount: s.canvasOverlays.length,
    });
    return this.toSnapshot(s);
  }

  async submitAction(
    sessionId: string,
    userId: string,
    rawAction: unknown,
    opts?: { bypassFreshFrameCheck?: boolean; approvedId?: string },
  ): Promise<{
    ok: boolean;
    status: 'executed' | 'awaiting_approval' | 'blocked' | 'rejected' | 'paused_user_takeover';
    validation: UrdieActionValidationResult;
    safety?: UrdieSafetyEvaluation;
    approval?: UrdieApprovalRecord;
    execution?: { ok: boolean; executed: boolean; simulated: boolean; backend: string; detail: string };
    session: UrdieSessionSnapshot;
  }> {
    const s = this.getOwned(sessionId, userId);
    if (!s) {
      return {
        ok: false,
        status: 'rejected',
        validation: { valid: false, errors: ['Session not found.'] },
        session: this.createSession(userId),
      };
    }

    if (s.state === 'emergency_stopped') {
      return {
        ok: false,
        status: 'blocked',
        validation: { valid: false, errors: ['Session is emergency-stopped. Resume explicitly before issuing actions.'] },
        session: this.toSnapshot(s),
      };
    }

    if (s.state === 'paused_user_takeover' || s.takeover.active) {
      return {
        ok: false,
        status: 'paused_user_takeover',
        validation: { valid: false, errors: ['User takeover is active; queued/new model actions are paused until resumed with a fresh observation.'] },
        session: this.toSnapshot(s),
      };
    }

    const genStart = performance.now();
    const frameAgeMs = s.lastFrameAt !== null ? Math.max(0, Date.now() - s.lastFrameAt) : null;
    const rawVerb = rawAction && typeof rawAction === 'object' ? (rawAction as Record<string, unknown>).verb : undefined;
    const requireFresh =
      !opts?.bypassFreshFrameCheck &&
      s.cursorMode === 'system' &&
      (rawVerb === 'click' || rawVerb === 'drag' || rawVerb === 'move');

    const validation = validateUrdieAction(rawAction, {
      sessionId: s.sessionId,
      seenActionIds: s.seenActionIds,
      monitors: s.monitors,
      activeMonitorId: s.activeMonitorId,
      frameAgeMs,
      staleFrameMaxMs: s.mediaConfig.staleFrameMaxMs,
      requireFreshFrameForCoords: requireFresh,
    });
    pushLatency(s.latencies.actionGenMs, performance.now() - genStart);

    if (!validation.valid || !validation.normalizedAction) {
      this.pushTimeline(s, {
        type: 'action_blocked',
        summary: `Rejected action: ${validation.errors[0] || 'Invalid action schema.'}`,
        status: validation.duplicate ? 'duplicate' : validation.staleFrame ? 'stale_frame' : validation.expired ? 'expired' : 'invalid',
      });
      this.emit(s, 'action:rejected', { errors: validation.errors });
      return { ok: false, status: 'rejected', validation, session: this.toSnapshot(s) };
    }

    const action = validation.normalizedAction;
    s.seenActionIds.add(action.action_id);
    if (s.seenActionIds.size > 500) {
      const first = s.seenActionIds.values().next().value;
      if (first) s.seenActionIds.delete(first);
    }

    const hasValidApproval = Boolean(
      opts?.approvedId &&
        (() => {
          const rec = s.pendingApprovals.get(opts.approvedId!);
          return rec && rec.status === 'approved' && rec.actionHash === hashUrdieAction(action);
        })(),
    );

    const safety = classifyUrdieActionSafety(action, {
      activeApp: action.target,
      cursorMode: s.cursorMode,
      hasValidApproval,
    });

    if (safety.decision === 'block') {
      this.pushTimeline(s, {
        type: 'action_blocked',
        verb: action.verb,
        summary: `Blocked "${action.verb}" on "${action.target}": ${safety.reasons[0]}`,
        status: 'blocked',
      });
      this.emit(s, 'action:blocked', { actionId: action.action_id, verb: action.verb, safety });
      return { ok: false, status: 'blocked', validation, safety, session: this.toSnapshot(s) };
    }

    if (safety.decision === 'require_approval') {
      const approvalId = `appr_${crypto.randomBytes(5).toString('hex')}`;
      const record: UrdieApprovalRecord = {
        approvalId,
        actionId: action.action_id,
        actionHash: hashUrdieAction(action),
        verb: action.verb,
        target: action.target,
        riskLevel: safety.riskLevel,
        reasons: safety.reasons,
        action: { ...action, approval_id: approvalId },
        status: 'pending',
        createdAt: Date.now(),
      };
      s.pendingApprovals.set(approvalId, record);
      if (action.normalized_coordinates) {
        this.updateCanvas(sessionId, userId, {
          cursor: {
            x: action.normalized_coordinates.x,
            y: action.normalized_coordinates.y,
            visible: true,
            label: `Awaiting approval: ${action.verb}`,
          },
          overlays: [
            {
              id: `appr_ov_${approvalId}`,
              kind: 'approval',
              x: action.normalized_coordinates.x,
              y: action.normalized_coordinates.y,
              w: 60,
              h: 60,
              label: `Approve: ${action.verb}`,
              color: '#f59e0b',
              expiresAt: Date.now() + 60_000,
            },
          ],
        });
      }
      this.pushTimeline(s, {
        type: 'approval',
        verb: action.verb,
        summary: `Approval required for "${action.verb}" on "${action.target}" (${safety.category}).`,
        status: 'pending',
      });
      this.emit(s, 'approval:requested', { approval: record });
      return { ok: true, status: 'awaiting_approval', validation, safety, approval: record, session: this.toSnapshot(s) };
    }

    // Execute approved / Level-1 action
    return this.executeValidatedAction(s, action, validation, safety);
  }

  private async executeValidatedAction(
    s: InternalSession,
    action: UrdieActionMessage,
    validation: UrdieActionValidationResult,
    safety: UrdieSafetyEvaluation,
  ) {
    const execStart = performance.now();
    s.currentAction = action;
    s.activeTaskId = action.task_id;
    s.activeTaskTitle = action.expected_result;

    // Handle local preview / protocol-only verbs directly
    if (action.verb === 'hangup') {
      const ended = this.hangupSession(s.sessionId, s.userId, 'Model/user hangup action');
      return {
        ok: true,
        status: 'executed' as const,
        validation,
        safety,
        execution: { ok: true, executed: true, simulated: false, backend: 'urdie-session', detail: 'Session terminated safely.' },
        session: ended!,
      };
    }

    if (action.verb === 'screenshot') {
      s.highResStillPending = true;
      this.pushTimeline(s, {
        type: 'action_executed',
        verb: 'screenshot',
        summary: 'Requested high-resolution still frame for OCR / visual inspection.',
        status: 'requested',
        latencyMs: Math.round((performance.now() - execStart) * 100) / 100,
      });
      this.emit(s, 'frame:high_res_requested', { actionId: action.action_id });
      pushLatency(s.latencies.executionMs, performance.now() - execStart);
      return {
        ok: true,
        status: 'executed' as const,
        validation,
        safety,
        execution: { ok: true, executed: true, simulated: false, backend: 'urdie-media', detail: 'High-resolution capture requested.' },
        session: this.toSnapshot(s),
      };
    }

    if (action.verb === 'wait') {
      const ms = Math.min(5_000, Math.max(0, Number(action.parameters.ms ?? 250)));
      pushLatency(s.latencies.executionMs, ms);
      this.pushTimeline(s, {
        type: 'action_executed',
        verb: 'wait',
        summary: `Wait scheduled (${ms}ms).`,
        status: 'completed',
      });
      return {
        ok: true,
        status: 'executed' as const,
        validation,
        safety,
        execution: { ok: true, executed: true, simulated: false, backend: 'urdie-session', detail: `Scheduled ${ms}ms wait.` },
        session: this.toSnapshot(s),
      };
    }

    if (
      action.verb === 'canvas' ||
      (s.cursorMode === 'virtual' && ['move', 'click', 'drag', 'scroll'].includes(action.verb))
    ) {
      const c = action.normalized_coordinates ?? { x: s.virtualCursor.x, y: s.virtualCursor.y };
      const overlays: UrdieCanvasElement[] = [];
      if (action.verb === 'drag' && c.toX !== undefined && c.toY !== undefined) {
        overlays.push({
          id: `drag_${action.action_id}`,
          kind: 'drag_path',
          x: c.x,
          y: c.y,
          toX: c.toX,
          toY: c.toY,
          label: action.target || 'Drag preview',
          color: '#38bdf8',
          expiresAt: Date.now() + 8_000,
        });
      } else if (action.verb === 'click') {
        overlays.push({
          id: `clk_${action.action_id}`,
          kind: 'click',
          x: c.x,
          y: c.y,
          w: 44,
          h: 44,
          label: action.target || 'Click preview',
          color: '#22c55e',
          expiresAt: Date.now() + 6_000,
        });
      } else {
        overlays.push({
          id: `hl_${action.action_id}`,
          kind: 'highlight',
          x: c.x,
          y: c.y,
          w: Number(action.parameters.w ?? 64),
          h: Number(action.parameters.h ?? 40),
          label: String(action.parameters.label ?? action.target ?? 'Target'),
          color: '#38bdf8',
          expiresAt: Date.now() + 8_000,
        });
      }
      this.updateCanvas(s.sessionId, s.userId, {
        cursor: { x: c.x, y: c.y, visible: true, label: `[Virtual Preview] ${action.verb}: ${action.target}` },
        overlays,
      });
      const elapsed = performance.now() - execStart;
      pushLatency(s.latencies.executionMs, elapsed);
      this.pushTimeline(s, {
        type: 'action_executed',
        verb: action.verb,
        summary: `Virtual cursor preview updated (${action.verb} @ ${c.x},${c.y}) — physical OS pointer untouched.`,
        status: 'preview_only',
        latencyMs: Math.round(elapsed * 100) / 100,
        simulated: true,
      });
      return {
        ok: true,
        status: 'executed' as const,
        validation,
        safety,
        execution: {
          ok: true,
          executed: true,
          simulated: true,
          backend: 'ultron-virtual-canvas',
          detail: 'Rendered in-app virtual cursor preview only (no OS input injected).',
        },
        session: this.toSnapshot(s),
      };
    }

    // System OS execution requires the connected local Linux desktop agent
    if (!this.localAgent || !this.localAgent.isConnected()) {
      const elapsed = performance.now() - execStart;
      pushLatency(s.latencies.executionMs, elapsed);
      this.pushTimeline(s, {
        type: 'error',
        verb: action.verb,
        summary: `Local Linux desktop agent is not connected; "${action.verb}" was NOT executed on host OS.`,
        status: 'agent_disconnected',
      });
      return {
        ok: false,
        status: 'rejected' as const,
        validation,
        safety,
        execution: {
          ok: false,
          executed: false,
          simulated: false,
          backend: 'linux-agent-unavailable',
          detail: 'Local Linux agent (ydotool/AT-SPI) is not connected. Physical OS input was not fabricated.',
        },
        session: this.toSnapshot(s),
      };
    }

    const verifyStart = performance.now();
    const res = await this.localAgent.executeAction(action, validation.mappedCoordinates ?? null, {});
    pushLatency(s.latencies.executionMs, performance.now() - execStart);
    pushLatency(s.latencies.verificationMs, performance.now() - verifyStart);

    this.pushTimeline(s, {
      type: res.executed ? 'action_executed' : 'error',
      verb: action.verb,
      summary: `${res.backend}: ${res.detail}`,
      status: res.executed ? 'executed' : 'failed',
      simulated: res.simulated,
    });
    this.emit(s, 'action:executed', { actionId: action.action_id, verb: action.verb, result: res });
    return {
      ok: res.ok,
      status: res.ok ? ('executed' as const) : ('rejected' as const),
      validation,
      safety,
      execution: res,
      session: this.toSnapshot(s),
    };
  }

  async resolveApproval(
    sessionId: string,
    userId: string,
    approvalId: string,
    decision: 'approve' | 'reject',
  ): Promise<{ ok: boolean; status: string; session: UrdieSessionSnapshot; execution?: unknown } | null> {
    const s = this.getOwned(sessionId, userId);
    if (!s) return null;
    const rec = s.pendingApprovals.get(approvalId);
    if (!rec || rec.status !== 'pending') {
      return { ok: false, status: 'not_found_or_resolved', session: this.toSnapshot(s) };
    }
    rec.resolvedAt = Date.now();
    if (decision === 'reject') {
      rec.status = 'rejected';
      this.pushTimeline(s, {
        type: 'approval',
        verb: rec.verb,
        summary: `User rejected "${rec.verb}" on "${rec.target}".`,
        status: 'rejected',
      });
      this.emit(s, 'approval:resolved', { approvalId, decision: 'reject' });
      return { ok: true, status: 'rejected', session: this.toSnapshot(s) };
    }

    rec.status = 'approved';
    const mapped = rec.action.normalized_coordinates
      ? normalizeToMonitorCoords(rec.action.normalized_coordinates, s.monitors, {
          activeMonitorId: s.activeMonitorId,
          frameAgeMs: s.lastFrameAt !== null ? Math.max(0, Date.now() - s.lastFrameAt) : null,
        })
      : null;

    const validation: UrdieActionValidationResult = {
      valid: true,
      errors: [],
      normalizedAction: rec.action,
      mappedCoordinates: mapped && mapped.ok ? mapped.mapped : null,
    };
    const safety = classifyUrdieActionSafety(rec.action, {
      activeApp: rec.target,
      cursorMode: s.cursorMode,
      hasValidApproval: true,
    });
    const exec = await this.executeValidatedAction(s, rec.action, validation, safety);
    this.emit(s, 'approval:resolved', { approvalId, decision: 'approve', execStatus: exec.status });
    return { ok: exec.ok, status: exec.status, execution: exec.execution, session: exec.session };
  }

  async proposeFromCommand(
    sessionId: string,
    userId: string,
    rawCommand: string,
  ): Promise<{
    ok: boolean;
    language: DetectedLanguage;
    interrupted?: boolean;
    action?: UrdieActionMessage;
    result?: unknown;
    reply: string;
    session: UrdieSessionSnapshot;
  } | null> {
    const s = this.getOwned(sessionId, userId);
    if (!s) return null;
    const text = rawCommand.trim();
    const language = detectLanguage(text);
    const start = performance.now();

    if (isInterruptionPhrase(text)) {
      const paused = await this.triggerTakeover(sessionId, userId, {
        reason: `Voice barge-in: "${text.slice(0, 80)}"`,
        origin: 'voice_barge_in',
        originConfidence: 'manual',
      });
      return {
        ok: true,
        language,
        interrupted: true,
        reply:
          language === 'ta-IN'
            ? 'நிறுத்தப்பட்டது. கட்டுப்பாடு உங்களிடம் உள்ளது.'
            : language === 'ta-Latn'
              ? 'Stop panniten. Control unga kitta irukku.'
              : 'Paused immediately. You have control — I will re-observe before resuming.',
        session: paused!,
      };
    }

    const lower = text.toLowerCase();
    const taskId = s.activeTaskId || `task_${crypto.randomBytes(4).toString('hex')}`;
    const actionId = `act_${crypto.randomBytes(5).toString('hex')}`;
    let proposed: UrdieActionMessage;

    if (/\b(?:what(?:'s|\s+is)\s+on\s+my\s+screen|screen|screenshot|capture)\b/i.test(lower) || /ஸ்கிரீன்|screen-ல/.test(text)) {
      proposed = {
        protocol_version: URDIE_PROTOCOL_VERSION,
        session_id: s.sessionId,
        task_id: taskId,
        action_id: actionId,
        verb: 'screenshot',
        target: 'active_display',
        parameters: { highRes: true, prompt: text },
        permission_level: 1,
        timestamp: Date.now(),
        timeout: 15_000,
        expected_result: 'Capture fresh screen frame for visual analysis.',
        verification_requirement: 'frame_change',
      };
    } else if (/\b(?:workspace\s+left|previous\s+workspace|space\s+left)\b/i.test(lower)) {
      proposed = {
        protocol_version: URDIE_PROTOCOL_VERSION,
        session_id: s.sessionId,
        task_id: taskId,
        action_id: actionId,
        verb: 'space_left',
        target: 'gnome_workspace',
        parameters: {},
        permission_level: 2,
        timestamp: Date.now(),
        timeout: 15_000,
        expected_result: 'Switch to previous GNOME workspace.',
        verification_requirement: 'frame_change',
      };
    } else if (/\b(?:workspace\s+right|next\s+workspace|space\s+right)\b/i.test(lower)) {
      proposed = {
        protocol_version: URDIE_PROTOCOL_VERSION,
        session_id: s.sessionId,
        task_id: taskId,
        action_id: actionId,
        verb: 'space_right',
        target: 'gnome_workspace',
        parameters: {},
        permission_level: 2,
        timestamp: Date.now(),
        timeout: 15_000,
        expected_result: 'Switch to next GNOME workspace.',
        verification_requirement: 'frame_change',
      };
    } else if (/\b(?:spotlight|app\s+search|activities)\b/i.test(lower)) {
      proposed = {
        protocol_version: URDIE_PROTOCOL_VERSION,
        session_id: s.sessionId,
        task_id: taskId,
        action_id: actionId,
        verb: 'spotlight',
        target: 'gnome_overview',
        parameters: {},
        permission_level: 2,
        timestamp: Date.now(),
        timeout: 15_000,
        expected_result: 'Open GNOME Activities / application search.',
        verification_requirement: 'frame_change',
      };
    } else if (/^(?:open|launch)\s+([a-zA-Z0-9_-]+)/i.test(lower)) {
      const m = /^(?:open|launch)\s+([a-zA-Z0-9_-]+)/i.exec(lower);
      const app = m?.[1] || 'terminal';
      proposed = {
        protocol_version: URDIE_PROTOCOL_VERSION,
        session_id: s.sessionId,
        task_id: taskId,
        action_id: actionId,
        verb: 'launch',
        target: app,
        parameters: { app },
        permission_level: 2,
        timestamp: Date.now(),
        timeout: 20_000,
        expected_result: `Launch approved application "${app}".`,
        verification_requirement: 'window_state',
      };
    } else if (/\b(?:click|tap|highlight|point)\b/i.test(lower)) {
      proposed = {
        protocol_version: URDIE_PROTOCOL_VERSION,
        session_id: s.sessionId,
        task_id: taskId,
        action_id: actionId,
        verb: 'click',
        target: text.slice(0, 120),
        normalized_coordinates: { x: s.virtualCursor.x, y: s.virtualCursor.y },
        parameters: { button: 'left', previewOnly: s.cursorMode === 'virtual' },
        permission_level: s.cursorMode === 'virtual' ? 1 : 2,
        timestamp: Date.now(),
        timeout: 15_000,
        expected_result: `Click target requested: "${text.slice(0, 80)}".`,
        verification_requirement: 'frame_change',
      };
    } else if (/\b(?:hang\s*up|end\s+session|close\s+session)\b/i.test(lower)) {
      proposed = {
        protocol_version: URDIE_PROTOCOL_VERSION,
        session_id: s.sessionId,
        task_id: taskId,
        action_id: actionId,
        verb: 'hangup',
        target: 'session',
        parameters: {},
        permission_level: 1,
        timestamp: Date.now(),
        timeout: 10_000,
        expected_result: 'Safely terminate the real-time session.',
        verification_requirement: 'none',
      };
    } else {
      proposed = {
        protocol_version: URDIE_PROTOCOL_VERSION,
        session_id: s.sessionId,
        task_id: taskId,
        action_id: actionId,
        verb: 'canvas',
        target: text.slice(0, 120),
        normalized_coordinates: { x: s.virtualCursor.x, y: s.virtualCursor.y },
        parameters: { label: text.slice(0, 60) },
        permission_level: 1,
        timestamp: Date.now(),
        timeout: 10_000,
        expected_result: `Highlight or annotate "${text.slice(0, 80)}" inside the preview overlay.`,
        verification_requirement: 'none',
      };
    }

    pushLatency(s.latencies.inferenceMs, performance.now() - start);
    this.pushTimeline(s, {
      type: 'command',
      verb: proposed.verb,
      summary: `Command (${language}): "${text.slice(0, 80)}" -> ${proposed.verb}`,
      status: 'proposed',
    });

    const outcome = await this.submitAction(sessionId, userId, proposed, { bypassFreshFrameCheck: true });
    return {
      ok: outcome.ok,
      language,
      action: proposed,
      result: outcome,
      reply:
        outcome.status === 'awaiting_approval'
          ? `Approval required before running "${proposed.verb}" on "${proposed.target}".`
          : outcome.status === 'blocked'
            ? `Blocked by local safety interlock: ${outcome.safety?.reasons[0] || outcome.validation.errors[0]}`
            : outcome.status === 'executed'
              ? outcome.execution?.detail || `Completed "${proposed.verb}".`
              : outcome.execution?.detail || outcome.validation.errors[0] || 'Action could not be executed.',
      session: outcome.session,
    };
  }

  async triggerTakeover(
    sessionId: string,
    userId: string,
    opts: {
      reason: string;
      origin: NonNullable<UrdieSessionSnapshot['takeover']['origin']>;
      originConfidence?: 'hardware' | 'heuristic' | 'manual';
    },
  ): Promise<UrdieSessionSnapshot | null> {
    const s = this.getOwned(sessionId, userId);
    if (!s) return null;
    const now = Date.now();
    s.state = 'paused_user_takeover';
    s.queuedActions = [];
    for (const appr of s.pendingApprovals.values()) {
      if (appr.status === 'pending') {
        appr.status = 'cancelled';
        appr.resolvedAt = now;
      }
    }
    s.takeover = {
      active: true,
      reason: redactSecrets(opts.reason).slice(0, 200),
      origin: opts.origin,
      originConfidence: opts.originConfidence ?? 'manual',
      requiresFreshObservation: true,
      detectedAt: now,
    };
    if (this.localAgent?.notifyStop) {
      try {
        await this.localAgent.notifyStop(opts.reason);
      } catch {
        // Never block local takeover on agent connectivity
      }
    }
    this.pushTimeline(s, {
      type: 'takeover',
      summary: `User takeover (${opts.origin}, ${s.takeover.originConfidence}): ${opts.reason}. Queued actions cleared; fresh frame required before resume.`,
      status: 'paused',
    });
    this.emit(s, 'takeover:detected', { takeover: s.takeover });
    return this.toSnapshot(s);
  }

  async emergencyStop(sessionId: string, userId: string, reason = 'Manual emergency stop'): Promise<UrdieSessionSnapshot | null> {
    const s = this.getOwned(sessionId, userId);
    if (!s) return null;
    const now = Date.now();
    s.state = 'emergency_stopped';
    s.queuedActions = [];
    s.currentAction = null;
    s.micActive = false;
    s.vadSpeaking = false;
    s.lastFrameDataUrl = null;
    for (const appr of s.pendingApprovals.values()) {
      if (appr.status === 'pending') {
        appr.status = 'cancelled';
        appr.resolvedAt = now;
      }
    }
    s.takeover = {
      active: true,
      reason: redactSecrets(reason).slice(0, 200),
      origin: 'emergency_shortcut',
      originConfidence: 'manual',
      requiresFreshObservation: true,
      detectedAt: now,
    };
    if (this.localAgent?.notifyStop) {
      try {
        await this.localAgent.notifyStop(reason);
      } catch {
        // Emergency stop succeeds locally even if agent/AI providers are down
      }
    }
    this.pushTimeline(s, {
      type: 'emergency_stop',
      summary: `EMERGENCY STOP: ${reason}. All actions halted independently of AI providers.`,
      status: 'stopped',
    });
    this.emit(s, 'session:emergency_stop', { reason });
    return this.toSnapshot(s);
  }

  resumeSession(sessionId: string, userId: string): UrdieSessionSnapshot | null {
    const s = this.getOwned(sessionId, userId);
    if (!s) return null;
    s.state = s.webrtc.connectionState === 'connected' ? 'active' : 'idle';
    s.takeover = {
      active: false,
      reason: null,
      origin: null,
      originConfidence: null,
      requiresFreshObservation: true, // Always request fresh observation before new pointer mutations
      detectedAt: null,
    };
    this.pushTimeline(s, {
      type: 'session',
      summary: 'Session resumed by user. Fresh screen observation required before OS pointer actions.',
      status: 'resumed',
    });
    this.emit(s, 'session:resumed', { state: s.state, requiresFreshObservation: true });
    return this.toSnapshot(s);
  }

  hangupSession(sessionId: string, userId: string, reason = 'Session ended by user'): UrdieSessionSnapshot | null {
    const s = this.getOwned(sessionId, userId);
    if (!s) return null;
    s.state = 'ended';
    s.webrtc.connectionState = 'closed';
    s.webrtc.dataChannelState = 'closed';
    s.queuedActions = [];
    s.currentAction = null;
    s.micActive = false;
    s.vadSpeaking = false;
    s.sharingSource = 'none';
    s.lastFrameDataUrl = null;
    s.lastFrameHash = null;
    s.lastFrameAt = null;
    s.consent.screenAuthorized = false;
    s.consent.micAuthorized = false;
    s.canvasOverlays = [];
    this.pushTimeline(s, {
      type: 'session',
      summary: `Session ended: ${reason}. Ephemeral media buffers cleared.`,
      status: 'ended',
    });
    this.emit(s, 'session:ended', { reason });
    return this.toSnapshot(s);
  }

  enqueueAction(sessionId: string, userId: string, action: UrdieActionMessage): boolean {
    const s = this.getOwned(sessionId, userId);
    if (!s || s.state === 'paused_user_takeover' || s.state === 'emergency_stopped' || s.state === 'ended') {
      return false;
    }
    if (s.queuedActions.length >= MAX_QUEUED_ACTIONS) {
      s.queuedActions.shift();
    }
    s.queuedActions.push(action);
    return true;
  }
}
