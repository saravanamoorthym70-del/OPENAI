import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import express, { type Request, type Response } from 'express';
import { createCompanionRuntime } from './server/companionRouter.ts';
import { createPhoneCompanionRouter, getLanCompanionUrl } from './server/phoneCompanion.ts';
import { createSkydiveRouter } from './server/skydiveRouter.ts';
import {
  DEFAULT_RESEARCH_TIMEOUT_MS,
  analyzeCodeOrError,
  analyzeScreenFrame,
  checkOllamaStatus,
  checkOmniRouteStatus,
  getActiveGeminiTextModel,
  isGeminiConfigured,
  runGroundedWebResearch,
  type CompanionLanguage,
} from './server/gemini.ts';
import {
  classifyIntent,
  detectAutonomousScreenContext,
  extractProposedActionCommand,
} from './server/intentRouter.ts';
import {
  AuditLogger,
  SessionAuthManager,
  createRateLimiter,
  type AuthedRequest,
} from './server/security.ts';
import { PersistentMemoryStore, normalizeProjectId, type MemoryCategory } from './server/memoryStore.ts';
import { MultiAgentOrchestrator, planMultiAgentTask, type OrchestratorEvent } from './server/orchestrator.ts';
import { SystemMonitor, TaskScheduler, type ScheduledTaskKind, type ScheduledTaskStatus } from './server/systemMonitor.ts';
import {
  applyPatchWithBackup,
  getRepoStatus,
  listBackups,
  listWorkspaceFiles,
  previewPatch,
  readWorkspaceFile,
  rollbackBackup,
  runAllowlistedCheck,
} from './server/developerMode.ts';
import { createEngineeringRuntime } from './server/engineeringRouter.ts';
import { createUrdieRuntime } from './server/urdieRouter.ts';
import {
  isNvidiaConfigured,
  getNvidiaStatus,
  createNvidiaChatCompletion,
  streamNvidiaChat,
  DEFAULT_NVIDIA_MODEL,
} from './server/nvidia.ts';
import {
  getSecretsFileStatus,
  loadUserSecretsFile,
} from './server/secretsLoader.ts';
import {
  PermissionManager,
  type PermissionScope,
} from './server/permissionManager.ts';
import { UniversalToolRegistry } from './server/universalToolRegistry.ts';
import { TerminalExecutor } from './server/terminalExecutor.ts';
import { UniversalActionEngine } from './server/universalActionEngine.ts';
import { ReliabilityEngine } from './server/reliabilityEngine.ts';
import { ReadinessEngine } from './server/readinessEngine.ts';
import { VoiceIntelligenceBridge } from './server/voiceIntelligenceBridge.ts';
import { createVoiceBridgeRouter } from './server/voiceRouter.ts';
import { createUaeRouter } from './server/uaeRouter.ts';
import { createReliabilityRouter } from './server/reliabilityRouter.ts';
import { createReadinessRouter } from './server/readinessRouter.ts';
import {
  controlsPercentToOverlayAnnotations,
  DEFAULT_OVERLAY_DURATION_MS,
} from './frontend/src/lib/overlayAnnotations.ts';

// Load optional user-owned (0600) ~/.config/ultron/secrets.env without overwriting process.env
const bootSecretsLoad = loadUserSecretsFile();
if (bootSecretsLoad.error) {
  console.warn(`[ULTRON Secrets] ${bootSecretsLoad.error}`);
} else if (bootSecretsLoad.loadedVarNames.length > 0) {
  console.info(
    `[ULTRON Secrets] Loaded ${bootSecretsLoad.loadedVarNames.length} variable(s) from private secrets file (${bootSecretsLoad.modeOctal || '0600'}).`,
  );
}

const WORKSPACE_ROOT = path.resolve(import.meta.dirname);

const PORT = Number(process.env.ULTRON_PORT || process.env.PORT || 3000);
const HOST = process.env.ULTRON_HOST || process.env.HOST || '0.0.0.0';
const IS_PROD = process.env.NODE_ENV === 'production';
const FRONTEND_ROOT = path.resolve(import.meta.dirname, 'frontend');
const FRONTEND_DIST = path.resolve(FRONTEND_ROOT, 'dist');

// ---------------------------------------------------------------------------
// In-memory state (stubbed Node.js replacement for the Python FastAPI backend)
// ---------------------------------------------------------------------------

interface MemoryEntry {
  id: string;
  content: string;
  metadata: Record<string, unknown>;
  created_at: number;
}

interface TraceRecord {
  id: string;
  query: string;
  created_at: string;
  steps: Array<{
    step_type: string;
    duration_ms: number;
    data: Record<string, unknown>;
  }>;
}

interface ManagedAgentRecord {
  id: string;
  name: string;
  agent_type: string;
  config: Record<string, unknown>;
  status: 'idle' | 'running' | 'paused' | 'error' | 'archived';
  summary_memory: string;
  created_at: number;
  updated_at: number;
  total_runs: number;
  total_cost: number;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  last_run_at: number | null;
  learning_enabled: boolean;
  current_activity?: string;
}

const nowSec = () => Math.floor(Date.now() / 1000);
const uid = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

let models = [
  { id: 'qwen3:8b', object: 'model', created: nowSec(), owned_by: 'ollama' },
  { id: 'llama3.2:latest', object: 'model', created: nowSec(), owned_by: 'ollama' },
  { id: 'gemma3:4b', object: 'model', created: nowSec(), owned_by: 'ollama' },
];

const stats = {
  total_calls: 0,
  total_prompt_tokens: 0,
  total_completion_tokens: 0,
  total_energy_j: 142.5,
  avg_power_w: 18.4,
  samples: Array.from({ length: 12 }, (_, idx) => ({
    timestamp: new Date(Date.now() - (11 - idx) * 15000).toISOString(),
    power_w: 16 + ((idx * 3.7) % 8),
    energy_j: 110 + idx * 3,
  })),
};

const traces: TraceRecord[] = [
  {
    id: 'trace_boot_1',
    query: 'System startup check',
    created_at: new Date().toISOString(),
    steps: [
      { step_type: 'route', duration_ms: 8, data: { engine: 'node-stub', model: 'qwen3:8b' } },
      { step_type: 'generate', duration_ms: 42, data: { tokens: 24, status: 'ready' } },
    ],
  },
];

const templates = [
  {
    id: 'code_reviewer',
    name: 'Code Reviewer',
    description: 'Reviews diffs and pull requests for correctness, edge cases, and security issues.',
    source: 'built-in',
    agent_type: 'react',
  },
  {
    id: 'inbox_triager',
    name: 'Inbox Triager',
    description: 'Summarizes unread threads and drafts concise responses.',
    source: 'built-in',
    agent_type: 'react',
  },
  {
    id: 'personal_deep_research',
    name: 'Personal Deep Research',
    description: 'Synthesizes findings across connected notes, messages, and documents.',
    source: 'built-in',
    agent_type: 'deep_research',
  },
  {
    id: 'research_monitor',
    name: 'Research Monitor',
    description: 'Tracks topics on a schedule and logs structured findings.',
    source: 'built-in',
    agent_type: 'monitor',
  },
];

const managedAgents = new Map<string, ManagedAgentRecord>([
  [
    'agent_digest',
    {
      id: 'agent_digest',
      name: 'Morning Digest',
      agent_type: 'monitor',
      config: { schedule_type: 'daily', schedule_value: '08:00', model: 'qwen3:8b' },
      status: 'idle',
      summary_memory: 'Ready to compile daily updates when run.',
      created_at: nowSec() - 3600,
      updated_at: nowSec() - 1800,
      total_runs: 1,
      total_cost: 0,
      total_tokens: 340,
      input_tokens: 180,
      output_tokens: 160,
      last_run_at: nowSec() - 1800,
      learning_enabled: true,
    },
  ],
]);

const agentTasks = new Map<string, Array<Record<string, unknown>>>();
const agentMessages = new Map<string, Array<Record<string, unknown>>>();
const agentChannels = new Map<string, Array<Record<string, unknown>>>();
const agentLearning = new Map<string, Array<Record<string, unknown>>>();

const connectorsState = new Map<string, {
  connector_id: string;
  display_name: string;
  auth_type: 'oauth' | 'local' | 'bridge' | 'filesystem' | 'token';
  connected: boolean;
  chunks: number;
  last_sync: string | null;
}>([
  ['upload', { connector_id: 'upload', display_name: 'Upload / Paste', auth_type: 'filesystem', connected: true, chunks: 1, last_sync: new Date().toISOString() }],
  ['gmail_imap', { connector_id: 'gmail_imap', display_name: 'Gmail', auth_type: 'oauth', connected: false, chunks: 0, last_sync: null }],
  ['imap', { connector_id: 'imap', display_name: 'Email (IMAP)', auth_type: 'oauth', connected: false, chunks: 0, last_sync: null }],
  ['slack', { connector_id: 'slack', display_name: 'Slack', auth_type: 'oauth', connected: false, chunks: 0, last_sync: null }],
  ['notion', { connector_id: 'notion', display_name: 'Notion', auth_type: 'oauth', connected: false, chunks: 0, last_sync: null }],
  ['granola', { connector_id: 'granola', display_name: 'Granola', auth_type: 'oauth', connected: false, chunks: 0, last_sync: null }],
  ['obsidian', { connector_id: 'obsidian', display_name: 'Obsidian', auth_type: 'filesystem', connected: false, chunks: 0, last_sync: null }],
  ['gdrive', { connector_id: 'gdrive', display_name: 'Google Drive', auth_type: 'oauth', connected: false, chunks: 0, last_sync: null }],
  ['gcalendar', { connector_id: 'gcalendar', display_name: 'Google Calendar', auth_type: 'oauth', connected: false, chunks: 0, last_sync: null }],
  ['gcontacts', { connector_id: 'gcontacts', display_name: 'Google Contacts', auth_type: 'oauth', connected: false, chunks: 0, last_sync: null }],
  ['outlook', { connector_id: 'outlook', display_name: 'Outlook', auth_type: 'oauth', connected: false, chunks: 0, last_sync: null }],
  ['dropbox', { connector_id: 'dropbox', display_name: 'Dropbox', auth_type: 'oauth', connected: false, chunks: 0, last_sync: null }],
  ['whatsapp', { connector_id: 'whatsapp', display_name: 'WhatsApp', auth_type: 'oauth', connected: false, chunks: 0, last_sync: null }],
]);

const availableTools = [
  { name: 'memory_search', description: 'Search indexed local knowledge and notes', category: 'memory', source: 'tool', requires_credentials: false, credential_keys: [], configured: true },
  { name: 'calculator', description: 'Evaluate arithmetic and unit expressions', category: 'utility', source: 'tool', requires_credentials: false, credential_keys: [], configured: true },
  { name: 'web_fetch', description: 'Fetch and summarize a public web page', category: 'web', source: 'tool', requires_credentials: false, credential_keys: [], configured: true },
];

const toolCredentials = new Map<string, Record<string, string>>();
const pendingApprovals: Array<Record<string, unknown>> = [];
const sentinelLookByUser = new Map<string, 'orb' | 'humanoid'>();
let interruptGeneration = 0;

interface UltronActionRecord {
  userId?: string;
  ts: number;
  channel: string;
  tool: string;
  args: string;
  result: string;
}

const MAX_ULTRON_EVENTS_PER_USER = 200;
const ultronActions: UltronActionRecord[] = [];
const ultronEventQueuesByUser = new Map<string, Array<{ id: string; text: string; created_at: number }>>();

function getSentinelLookForUser(userId: string): 'orb' | 'humanoid' {
  return sentinelLookByUser.get(userId) ?? 'orb';
}

function getUserEventQueue(userId: string) {
  let q = ultronEventQueuesByUser.get(userId);
  if (!q) {
    q = [];
    ultronEventQueuesByUser.set(userId, q);
  }
  return q;
}

function recordUltronAction(
  tool: string,
  args: Record<string, unknown>,
  result: string,
  channel = 'voice',
  userId?: string,
) {
  ultronActions.unshift({
    userId,
    ts: nowSec(),
    channel,
    tool,
    args: JSON.stringify(args),
    result,
  });
  if (ultronActions.length > 100) ultronActions.length = 100;
}

function computeSavings() {
  const promptK = stats.total_prompt_tokens / 1_000_000;
  const compK = stats.total_completion_tokens / 1_000_000;
  const totalTokens = stats.total_prompt_tokens + stats.total_completion_tokens;
  const providers = [
    { provider: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', inRate: 5, outRate: 30 },
    { provider: 'claude-fable-5', label: 'Claude Fable 5', inRate: 10, outRate: 50 },
    { provider: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro', inRate: 2, outRate: 12 },
  ];
  return {
    total_calls: stats.total_calls,
    total_prompt_tokens: stats.total_prompt_tokens,
    total_completion_tokens: stats.total_completion_tokens,
    total_tokens: totalTokens,
    local_cost: 0,
    token_counting_version: 1,
    per_provider: providers.map((p) => {
      const input_cost = promptK * p.inRate;
      const output_cost = compK * p.outRate;
      return {
        provider: p.provider,
        label: p.label,
        input_cost,
        output_cost,
        total_cost: input_cost + output_cost,
        energy_wh: stats.total_energy_j / 3600,
        energy_joules: stats.total_energy_j,
        flops: totalTokens * 1.4e10,
      };
    }),
  };
}

function generateAssistantReply(userText: string, model: string): string {
  const trimmed = userText.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed) {
    return 'Ultron is online. Ask a question, toggle Deep Research, or configure a remote server URL in Settings.';
  }
  if (/^(hi|hello|hey|greetings)\b/.test(lower)) {
    const nv = getNvidiaStatus();
    const activeProvider = isGeminiConfigured()
      ? 'Gemini 4'
      : isNvidiaConfigured()
        ? `NVIDIA NIM (${nv.defaultModel}, slot: ${nv.activeKeySlot})`
        : model;
    return `Hello! Ultron is running with AI provider: \`${activeProvider}\`. You can use Chat, Companion, Autonomous Engineering, Deep Research, Managed Agents, Data Sources, and Voice Mode.`;
  }
  if (isNvidiaConfigured()) {
    const nv = getNvidiaStatus();
    return `**[Ultron · NVIDIA NIM · \`${nv.defaultModel}\`]**\n\nReceived: "${trimmed.slice(0, 240)}"\n\nNVIDIA NIM dual-key integration is active (active slot: \`${nv.activeKeySlot}\`).`;
  }
  return `**[Ultron · \`${model}\`]**\n\nReceived your prompt: "${trimmed.slice(0, 240)}"\n\nAI providers are currently unconfigured on this server (configure \`GEMINI_API_KEY\` or NVIDIA NIM keys server-side for live conversational intelligence), or connect your local backend in **Settings → API URL**.`;
}

async function streamWords(
  res: Response,
  text: string,
  writeChunk: (delta: string) => void,
  signal?: AbortSignal,
) {
  const words = text.split(/(\s+)/);
  for (const part of words) {
    if (!part) continue;
    if (signal?.aborted || res.writableEnded || res.destroyed) break;
    writeChunk(part);
    await new Promise((r) => setTimeout(r, 12));
  }
}

// ---------------------------------------------------------------------------
// Express App
// ---------------------------------------------------------------------------

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  // Public static 3D Sentinel assets only (never applied to authenticated /v1 or /api routes).
  // Allows loading inside sandbox="allow-scripts" opaque-origin iframes.
  app.use('/sentinel', (_req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    next();
  });
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));

  const auditLogger = new AuditLogger();
  const authManager = new SessionAuthManager({ host: HOST });
  if (authManager.isAuthRequired) {
    console.info(
      `[ULTRON Security] Authentication enabled (${authManager.authReason}). Set ULTRON_REQUIRE_AUTH=0 only behind a trusted reverse proxy.`,
    );
  } else {
    console.info(`[ULTRON Security] Authentication optional (${authManager.authReason}).`);
  }
  const memoryStore = new PersistentMemoryStore();
  const permissionManager = new PermissionManager();

  const authLimiter = createRateLimiter({ windowMs: 60_000, max: 20, name: 'auth' });
  const researchLimiter = createRateLimiter({ windowMs: 60_000, max: 20, name: 'web-research' });
  const chatLimiter = createRateLimiter({ windowMs: 60_000, max: 60, name: 'chat-voice' });
  const devCheckLimiter = createRateLimiter({ windowMs: 60_000, max: 10, name: 'dev-checks' });

  const getUserId = (req: Request): string => (req as AuthedRequest).userId || 'local-default';
  const getIsAdmin = (req: Request): boolean => (req as AuthedRequest).authUser?.role === 'admin';

  // Seed default welcome entry only when store is completely empty for local-default
  if (memoryStore.list('local-default', { limit: 1 }).length === 0) {
    memoryStore.store({
      userId: 'local-default',
      category: 'projects',
      content: 'Ultron workspace initialized with persistent user-isolated memory and 7-category intent routing.',
      metadata: { source: 'system' },
    });
  }

  // Public Health
  app.get('/health', (_req, res) => {
    const nvStatus = getNvidiaStatus();
    res.json({
      status: 'ok',
      runtime: 'node-bridge',
      version: '1.0.1',
      ai_provider: isGeminiConfigured() ? 'gemini' : nvStatus.configured ? 'nvidia' : 'unconfigured',
      gemini_configured: isGeminiConfigured(),
      nvidia: {
        configured: nvStatus.configured,
        activeKeySlot: nvStatus.activeKeySlot,
        primaryConfigured: nvStatus.primaryConfigured,
        secondaryConfigured: nvStatus.secondaryConfigured,
        defaultModel: nvStatus.defaultModel,
      },
      auth_required: authManager.isAuthRequired,
      memory_backend: memoryStore.backendLabel,
    });
  });

  // Auth endpoints (public login/setup/status; logout/me verify Bearer token)
  app.get('/v1/auth/status', (req, res) => {
    const authHeader = req.headers.authorization;
    let currentUser: { id: string; username: string; displayName: string; role: string } | null = null;
    if (typeof authHeader === 'string') {
      const m = /^Bearer\s+([A-Za-z0-9._~+/-]+=*)$/i.exec(authHeader.trim());
      const session = m ? authManager.verifyToken(m[1]) : null;
      if (session) {
        currentUser = {
          id: session.userId,
          username: session.username,
          displayName: session.displayName,
          role: session.role,
        };
      }
    }
    res.json({
      hasUsers: authManager.hasUsers,
      authRequired: authManager.isAuthRequired,
      passcodeRequiredForSetup: authManager.hasAdminPasscodeEnv,
      authenticated: Boolean(currentUser),
      user: currentUser,
    });
  });

  app.post('/v1/auth/setup', authLimiter, async (req, res) => {
    const result = await authManager.setupFirstAdmin({
      username: String(req.body?.username || ''),
      password: String(req.body?.password || ''),
      displayName: typeof req.body?.displayName === 'string' ? req.body.displayName : undefined,
      envPasscode: typeof req.body?.passcode === 'string' ? req.body.passcode : undefined,
    });
    if (!result.ok || !result.token || !result.user) {
      auditLogger.record({
        userId: 'anonymous',
        action: 'auth_setup',
        category: 'auth',
        status: 'blocked',
        detail: result.error || 'Setup failed',
        ip: req.ip,
      });
      return res.status(400).json({ detail: result.error });
    }
    auditLogger.record({
      userId: result.user.userId,
      action: 'auth_setup',
      category: 'auth',
      status: 'ok',
      detail: `Initial admin account created (${result.user.username}).`,
      ip: req.ip,
    });
    return res.status(201).json({
      token: result.token,
      user: {
        id: result.user.userId,
        username: result.user.username,
        displayName: result.user.displayName,
        role: result.user.role,
      },
      expiresAt: result.user.expiresAt,
    });
  });

  app.post('/v1/auth/register', authLimiter, async (req, res) => {
    // When auth users already exist, only allow self-registration if explicitly enabled via env
    if (authManager.hasUsers && process.env.ULTRON_ALLOW_REGISTRATION !== '1') {
      return res.status(403).json({
        detail: 'Self-registration is disabled. Enable ULTRON_ALLOW_REGISTRATION=1 or sign in with an existing account.',
      });
    }
    const created = await authManager.createUser({
      username: String(req.body?.username || ''),
      password: String(req.body?.password || ''),
      displayName: typeof req.body?.displayName === 'string' ? req.body.displayName : undefined,
      role: 'user',
    });
    if (!created.ok || !created.user) {
      return res.status(400).json({ detail: created.error });
    }
    const loginRes = await authManager.login(String(req.body?.username || ''), String(req.body?.password || ''));
    auditLogger.record({
      userId: created.user.id,
      action: 'auth_register',
      category: 'auth',
      status: 'ok',
      detail: `User registered (${created.user.username}).`,
      ip: req.ip,
    });
    return res.status(201).json({
      token: loginRes.token,
      user: created.user,
      expiresAt: loginRes.session?.expiresAt,
    });
  });

  app.post('/v1/auth/login', authLimiter, async (req, res) => {
    const loginRes = await authManager.login(String(req.body?.username || ''), String(req.body?.password || ''));
    if (!loginRes.ok || !loginRes.token || !loginRes.session) {
      auditLogger.record({
        userId: 'anonymous',
        action: 'auth_login',
        category: 'auth',
        status: 'blocked',
        detail: 'Failed login attempt.',
        ip: req.ip,
      });
      return res.status(401).json({ detail: loginRes.error || 'Invalid credentials.' });
    }
    auditLogger.record({
      userId: loginRes.session.userId,
      action: 'auth_login',
      category: 'auth',
      status: 'ok',
      detail: `Signed in (${loginRes.session.username}).`,
      ip: req.ip,
    });
    return res.json({
      token: loginRes.token,
      user: {
        id: loginRes.session.userId,
        username: loginRes.session.username,
        displayName: loginRes.session.displayName,
        role: loginRes.session.role,
      },
      expiresAt: loginRes.session.expiresAt,
    });
  });

  app.post('/v1/auth/logout', (req, res) => {
    const m = /^Bearer\s+([A-Za-z0-9._~+/-]+=*)$/i.exec(String(req.headers.authorization || '').trim());
    if (m) {
      const s = authManager.verifyToken(m[1]);
      authManager.logout(m[1]);
      if (s) {
        auditLogger.record({
          userId: s.userId,
          action: 'auth_logout',
          category: 'auth',
          status: 'ok',
          detail: 'Session ended.',
          ip: req.ip,
        });
      }
    }
    return res.json({ ok: true });
  });

  // Apply auth context resolution to all remaining /v1 and /api endpoints
  app.use('/v1', authManager.middleware);
  app.use('/api', authManager.middleware);

  app.get('/v1/auth/me', (req, res) => {
    res.json({ user: (req as AuthedRequest).authUser });
  });

  app.get('/v1/audit', (req, res) => {
    const limit = Number(req.query.limit) || 50;
    res.json({
      entries: auditLogger.list({
        userId: getUserId(req),
        isAdmin: getIsAdmin(req),
        limit,
      }),
    });
  });

  // Phase 9: System health monitor with per-service circuit breakers & minimal scheduler
  let companionRef: ReturnType<typeof createCompanionRuntime> | null = null;
  const taskScheduler = new TaskScheduler({
    onExecute: async (task) => {
      if (task.kind === 'health_check') {
        const snap = await systemMonitor.checkAll();
        auditLogger.record({
          userId: task.userId,
          category: 'security',
          action: 'scheduled_health_check',
          status: snap.status === 'offline' ? 'error' : 'ok',
          detail: `status=${snap.status} mode=${snap.mode} recommended=${snap.recommendedProvider}`,
        });
        return `Health check: ${snap.status} (${snap.mode}, provider=${snap.recommendedProvider})`;
      }
      auditLogger.record({
        userId: task.userId,
        category: 'memory',
        action: `scheduled_${task.kind}`,
        status: 'ok',
        detail: `${task.title}${task.message ? `: ${task.message}` : ''}`,
      });
      return `${task.kind}: ${task.title}`;
    },
  });

  const systemMonitor = new SystemMonitor({
    intervalMs: Number(process.env.ULTRON_HEALTH_INTERVAL_MS) || 30_000,
    probeTimeoutMs: 2_500,
    getSchedulerStats: () => taskScheduler.stats(),
    probes: {
      omniroute: async () => {
        const omniUrl = process.env.OMNIROUTE_URL?.trim();
        if (!omniUrl) {
          return { configured: false, healthy: false, detail: 'OMNIROUTE_URL not set' };
        }
        const status = await checkOmniRouteStatus(omniUrl);
        return {
          configured: true,
          healthy: status.reachable,
          detail: status.reachable ? `OmniRoute reachable (${status.model})` : (status.error || 'unreachable'),
          error: status.error,
          meta: { baseUrl: status.baseUrl, model: status.model },
        };
      },
      gemini: async () => {
        const configured = isGeminiConfigured();
        const model = getActiveGeminiTextModel();
        return {
          configured,
          healthy: configured,
          detail: configured ? `Gemini configured (${model})` : 'GEMINI_API_KEY not configured',
          meta: { model },
        };
      },
      nvidia: async () => {
        const nv = getNvidiaStatus();
        return {
          configured: nv.configured,
          healthy: nv.configured,
          detail: nv.configured ? `NVIDIA NIM configured (${nv.defaultModel})` : 'NVIDIA API key not configured',
          meta: { model: nv.defaultModel, activeKeySlot: nv.activeKeySlot },
        };
      },
      ollama: async () => {
        const ollamaUrl = process.env.OLLAMA_BASE_URL?.trim() || 'http://127.0.0.1:11434';
        const status = await checkOllamaStatus(ollamaUrl);
        return {
          configured: true,
          healthy: status.reachable && status.models.length > 0,
          detail: status.reachable
            ? (status.models.length > 0
              ? `Ollama ready (${status.models.length} model(s), keep_alive=30m)`
              : 'Ollama reachable but no models installed')
            : (status.error || 'Ollama unreachable'),
          error: status.error,
          meta: { baseUrl: status.baseUrl, models: status.models, keepAlive: '30m' },
        };
      },
      local_agent: async () => {
        const agentStatus = companionRef?.getLocalAgentStatus();
        const connected = Boolean(agentStatus?.connected);
        return {
          configured: true,
          healthy: connected,
          detail: connected
            ? `Paired (${agentStatus?.url || '127.0.0.1:47821'})`
            : 'Local Linux desktop agent not paired (expected 127.0.0.1:47821)',
          meta: {
            url: agentStatus?.url ?? null,
            platform: agentStatus?.platform ?? null,
            desktopSession: agentStatus?.desktopSession ?? null,
          },
        };
      },
    },
  });

  // Shared Companion + Local Linux Desktop Agent execution bridge
  const companion = createCompanionRuntime({
    getInterruptGeneration: () => interruptGeneration,
    bumpInterruptGeneration: () => {
      interruptGeneration += 1;
      return interruptGeneration;
    },
    recordUltronAction,
    circuitBreaker: {
      isOpen: (service) => systemMonitor.isOpen(service),
      recordOutcome: (service, ok, error, latencyMs) => systemMonitor.recordOutcome(service, ok, error, latencyMs),
    },
  });
  companionRef = companion;

  // Unified Voice OS Runtime (Single shared Tool Registry, UAE, RRS, PRHV, and UVIB instances)
  const toolRegistry = new UniversalToolRegistry();
  const terminalExecutor = new TerminalExecutor({
    allowedRoots: [WORKSPACE_ROOT],
    permissionManager,
    auditLogger,
  });

  const checkYdotoolSocket = () => {
    const candidates = [
      process.env.YDOTOOL_SOCKET?.trim(),
      '/run/openultron-ydotoold/1000.sock',
      '/run/ydotoold.sock',
    ].filter((p): p is string => Boolean(p));
    for (const sockPath of candidates) {
      try {
        if (fs.existsSync(sockPath)) {
          return { exists: true, path: sockPath };
        }
      } catch {
        // Ignore unreadable socket paths
      }
    }
    return { exists: false, path: candidates[0] || '/run/openultron-ydotoold/1000.sock' };
  };

  const uaeEngine = new UniversalActionEngine({
    workspaceRoot: WORKSPACE_ROOT,
    allowedRoots: [WORKSPACE_ROOT],
    registry: toolRegistry,
    permissionManager,
    terminalExecutor,
    memoryStore,
    auditLogger,
    transcriptDedupWindowMs: 4_000,
    onClipboardSync: (text) => companion.syncClipboard(text),
    executeDesktopTool: async (tool, args) => {
      if (!companion.isLocalAgentConnected()) {
        return {
          ok: false,
          executed: false,
          verified: false,
          disconnected: true,
          detail: 'Local Linux desktop agent is not connected.',
        };
      }
      if (typeof args.command === 'string' && args.command.trim()) {
        const report = await companion.executeVoiceDesktopCommand(args.command.trim());
        return {
          ok: report.ok && report.executed,
          executed: report.executed,
          verified: report.verified,
          detail: report.reply || (report.executed ? `Executed ${tool}.` : `Desktop tool ${tool} did not execute.`),
          data: report,
        };
      }
      return companion.executeDesktopToolDirect(tool, args);
    },
    getVisualObservation: () => {
      const screen = companion.getScreenStatus();
      return {
        summary: screen.accessibilitySummary || screen.ocrText || 'Desktop observation requested.',
        hasFreshFrame: screen.hasFreshFrame,
        hasOcr: screen.hasOcr,
        activeWindow: screen.activeWindow,
        screenWidth: screen.screenWidth,
        screenHeight: screen.screenHeight,
        normalizedBounds: screen.normalizedBounds,
      };
    },
    runWebResearch: async (query, language, signal) => {
      const result = await companion.runWebResearch({ query, language, signal });
      return {
        ok: result.source === 'gemini',
        answer: result.answer,
        source: result.source,
      };
    },
  });

  const reliabilityEngine = new ReliabilityEngine({
    uaeEngine,
    permissionManager,
    memoryStore,
    auditLogger,
    workspaceRoot: WORKSPACE_ROOT,
    isLocalAgentConnected: () => companion.isLocalAgentConnected(),
    getProviderHealth: () => {
      const nv = getNvidiaStatus();
      return {
        geminiConfigured: isGeminiConfigured(),
        nvidiaConfigured: nv.configured,
        ollamaReachable: false,
        omniRouteReachable: false,
      };
    },
    getActiveTerminalJobs: (uid) => terminalExecutor.listJobs({ userId: uid }).active.length,
    checkYdotoolSocket,
  });

  const readinessEngine = new ReadinessEngine({
    uaeEngine,
    reliabilityEngine,
    permissionManager,
    memoryStore,
    workspaceRoot: WORKSPACE_ROOT,
    isLocalAgentConnected: () => companion.isLocalAgentConnected(),
    getScreenStatus: () => companion.getScreenStatus(),
    getActiveTerminalJobs: (uid) => terminalExecutor.listJobs({ userId: uid }).active.length,
    getProviderConfig: () => {
      const nv = getNvidiaStatus();
      return {
        geminiConfigured: isGeminiConfigured(),
        nvidiaConfigured: nv.configured,
        ollamaUrl: process.env.OLLAMA_BASE_URL?.trim() || '',
        omniRouteUrl: process.env.OMNIROUTE_URL?.trim() || '',
        geminiCooling: false,
        nvidiaCooling: false,
      };
    },
    probeOllama: async (url) => {
      const target = url.trim();
      if (!target) return { reachable: false };
      const status = await checkOllamaStatus(target);
      return { reachable: status.reachable, error: status.error };
    },
    probeOmniRoute: async (url) => {
      const target = url.trim();
      if (!target) return { reachable: false };
      const status = await checkOmniRouteStatus(target);
      return { reachable: status.reachable, error: status.error };
    },
  });

  reliabilityEngine.setProviderDiagnosticsGetter(() => readinessEngine.getLastProviderDiagnostics());
  uaeEngine.setToolActionListener((event) => {
    reliabilityEngine.recordToolAction(event);
  });

  const voiceBridge = new VoiceIntelligenceBridge({
    uaeEngine,
    reliabilityEngine,
    readinessEngine,
    transcriptDedupWindowMs: 4_000,
    interruptedMutationGuardMs: 60_000,
    onStopSpeech: async (userId, reason) => {
      terminalExecutor.cancelAllForUser(userId);
      const stopped = await companion.triggerGlobalStop(reason);
      return { cancelledDesktopApprovals: stopped.cancelledApprovals };
    },
    getActiveApplicationContext: async () => companion.getActiveWindowTitle(),
    resolveDesktopApproval: async (_userId, approvalId, decision, actionHash) => {
      const out = await companion.decideApprovalById(approvalId, decision, actionHash);
      return {
        ok: out.ok,
        executed: out.executed,
        detail: out.detail,
      };
    },
    runConversation: async ({ transcript, language, signal }) => {
      let fullText = '';
      const result = await companion.streamConversation({
        messages: [{ role: 'user', content: transcript }],
        language,
        includeScreenContext: false,
        allowLocalContext: false,
        signal,
        onDelta: (delta) => {
          fullText += delta;
        },
      });
      return {
        text: fullText.trim() || 'No AI provider returned a response.',
        provider: result.provider,
        model: result.model,
      };
    },
  });

  companion.setVoiceBridge(voiceBridge);

  systemMonitor.start();
  taskScheduler.start();

  // Phase 9: System health & circuit-breaker summary
  app.get('/v1/system/health', async (req, res) => {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const snapshot = refresh ? await systemMonitor.checkAll({ force: true }) : await systemMonitor.checkAll();
    res.json(snapshot);
  });

  // Phase 9: Minimal background/scheduled task runner CRUD
  app.get('/v1/scheduler/tasks', (req, res) => {
    const userId = getUserId(req);
    const status = typeof req.query.status === 'string'
      ? (req.query.status as ScheduledTaskStatus)
      : undefined;
    const projectId = getProjectId(req);
    res.json({
      tasks: taskScheduler.list(userId, { status, projectId }),
      stats: taskScheduler.stats(),
    });
  });

  app.post('/v1/scheduler/tasks', (req, res) => {
    const userId = getUserId(req);
    const projectId = getProjectId(req) ?? 'global';
    const created = taskScheduler.create({
      userId,
      projectId,
      kind: (req.body?.kind as ScheduledTaskKind | undefined) ?? 'reminder',
      title: String(req.body?.title || ''),
      message: typeof req.body?.message === 'string' ? req.body.message : '',
      runAt: typeof req.body?.runAt === 'number' ? req.body.runAt : undefined,
      delayMs: typeof req.body?.delayMs === 'number' ? req.body.delayMs : undefined,
      intervalMs: typeof req.body?.intervalMs === 'number' ? req.body.intervalMs : null,
    });
    if (!created.ok || !created.task) {
      return res.status(400).json({ ok: false, error: created.error || 'Failed to schedule task.' });
    }
    auditLogger.record({
      userId,
      category: 'memory',
      action: 'scheduler_create',
      status: 'ok',
      detail: `Scheduled ${created.task.kind} "${created.task.title}" (${created.task.id})`,
      ip: req.ip,
    });
    res.status(201).json({ ok: true, task: created.task });
  });

  app.delete('/v1/scheduler/tasks/:id', (req, res) => {
    const userId = getUserId(req);
    const ok = taskScheduler.cancel(userId, req.params.id);
    if (!ok) {
      return res.status(404).json({ ok: false, error: 'Task not found or already finished.' });
    }
    auditLogger.record({
      userId,
      category: 'memory',
      action: 'scheduler_cancel',
      status: 'ok',
      detail: `Cancelled scheduled task ${req.params.id}`,
      ip: req.ip,
    });
    res.json({ ok: true, cancelled: req.params.id });
  });

  // Multi-Provider Status (Zero credentials revealed)
  app.get('/v1/providers/status', async (_req, res) => {
    const nvStatus = getNvidiaStatus();
    const activeAi = await companion.getActiveAiProvider();
    res.json({
      activeProvider: activeAi.provider,
      activeProviderLabel: activeAi.activeProvider,
      activeModel: activeAi.model,
      gemini: {
        configured: isGeminiConfigured(),
        model: getActiveGeminiTextModel(),
      },
      nvidia: nvStatus,
      secretsFile: (() => {
        const sf = getSecretsFileStatus();
        return {
          exists: sf.exists,
          loaded: sf.loaded,
          ownerOk: sf.ownerOk,
          permissionsOk: sf.permissionsOk,
          modeOctal: sf.modeOctal,
          loadedVarCount: sf.loadedVarNames.length,
          loadedVarNames: sf.loadedVarNames,
          error: sf.error,
        };
      })(),
      ollama: {
        reachable: activeAi.ollamaReachable,
        baseUrl: activeAi.ollamaBaseUrl,
        model: process.env.OLLAMA_MODEL || 'qwen3.5:2b',
      },
    });
  });

  // Models & Info
  app.get('/v1/models', (_req, res) => {
    const list = [...models];
    if (isNvidiaConfigured()) {
      list.unshift(
        { id: DEFAULT_NVIDIA_MODEL, object: 'model', created: nowSec(), owned_by: 'nvidia' },
        { id: 'google/gemma-3-12b-it', object: 'model', created: nowSec(), owned_by: 'nvidia' },
        { id: 'qwen/qwen4-35b-a3b', object: 'model', created: nowSec(), owned_by: 'nvidia' },
      );
    }
    if (isGeminiConfigured()) {
      list.unshift(
        { id: getActiveGeminiTextModel(), object: 'model', created: nowSec(), owned_by: 'google' },
        { id: 'gemini-helium', object: 'model', created: nowSec(), owned_by: 'google' },
        { id: 'gemini-4-hydrogen', object: 'model', created: nowSec(), owned_by: 'google' },
      );
    }
    res.json({ object: 'list', data: list });
  });

  app.get('/v1/recommended-model', (_req, res) => {
    const prefer = process.env.ULTRON_PREFER_PROVIDER?.trim().toLowerCase();
    if (prefer === 'nvidia' && isNvidiaConfigured()) {
      res.json({
        model: DEFAULT_NVIDIA_MODEL,
        provider: 'nvidia',
        reason: 'NVIDIA NIM selected via ULTRON_PREFER_PROVIDER=nvidia (dual-key failover enabled)',
      });
      return;
    }
    if (isGeminiConfigured() && prefer !== 'ollama' && prefer !== 'nvidia') {
      res.json({
        model: getActiveGeminiTextModel(),
        provider: 'gemini',
        reason: 'Gemini preserved as primary multimodal and web-grounded assistant (NVIDIA fallback ready)',
      });
      return;
    }
    if (isNvidiaConfigured() && prefer !== 'ollama') {
      res.json({
        model: DEFAULT_NVIDIA_MODEL,
        provider: 'nvidia',
        reason: 'NVIDIA NIM active fallback with dual-key failover',
      });
      return;
    }
    res.json({
      model: models[0]?.id ?? 'qwen3:8b',
      reason: 'Balanced default for Ultron web preview',
    });
  });

  app.post('/v1/models/pull', (req, res) => {
    const modelName = String(req.body?.model || '').trim();
    if (!modelName) return res.status(400).json({ detail: 'Model name is required' });
    if (!models.some((m) => m.id === modelName)) {
      models.push({ id: modelName, object: 'model', created: nowSec(), owned_by: 'ollama' });
    }
    res.json({ status: 'pulled', model: modelName });
  });

  app.delete('/v1/models/:model', (req, res) => {
    const target = decodeURIComponent(req.params.model);
    models = models.filter((m) => m.id !== target);
    res.json({ deleted: target });
  });

  app.get('/v1/info', (_req, res) => {
    res.json({
      model: isNvidiaConfigured() ? DEFAULT_NVIDIA_MODEL : (models[0]?.id ?? 'qwen3:8b'),
      agent: 'ultron',
      engine: isNvidiaConfigured() ? 'nvidia-nim' : 'node-bridge',
    });
  });

  app.get('/v1/savings', (_req, res) => {
    res.json(computeSavings());
  });

  // Telemetry & Traces
  app.get('/v1/telemetry/energy', (_req, res) => {
    const totalTokens = Math.max(1, stats.total_prompt_tokens + stats.total_completion_tokens);
    res.json({
      total_energy_j: stats.total_energy_j,
      energy_per_token_j: stats.total_energy_j / totalTokens,
      avg_power_w: stats.avg_power_w,
      cpu_temp_c: 48,
      gpu_temp_c: 52,
      samples: stats.samples,
    });
  });

  app.get('/v1/telemetry/stats', (_req, res) => {
    res.json({
      total_requests: stats.total_calls,
      total_tokens: stats.total_prompt_tokens + stats.total_completion_tokens,
    });
  });

  app.get('/v1/traces', (req, res) => {
    const limit = Math.max(1, Number(req.query.limit) || 50);
    res.json({ traces: traces.slice(0, limit) });
  });

  app.get('/v1/traces/:id', (req, res) => {
    const found = traces.find((t) => t.id === req.params.id);
    if (!found) return res.status(404).json({ detail: 'Trace not found' });
    res.json(found);
  });

  // Chat Completions (SSE streaming + non-streaming)
  app.post('/v1/chat/completions', async (req: Request, res: Response) => {
    const defaultModel = isNvidiaConfigured() ? DEFAULT_NVIDIA_MODEL : (models[0]?.id || 'qwen3:8b');
    const model = String(req.body?.model || defaultModel);
    const messages: Array<{ role: string; content: string }> = Array.isArray(req.body?.messages)
      ? req.body.messages
      : [];
    const isStream = req.body?.stream !== false;
    const isNvidiaTarget =
      isNvidiaConfigured() &&
      (model.startsWith('meta/') ||
        model.startsWith('nvidia/') ||
        model.startsWith('google/gemma') ||
        model === DEFAULT_NVIDIA_MODEL ||
        req.body?.provider === 'nvidia');

    if (isNvidiaTarget) {
      const promptTokens = Math.max(12, Math.ceil(messages.reduce((s, m) => s + String(m.content || '').length, 0) / 4));
      const chatMessages = messages.map((m) => ({
        role: (m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user') as 'system' | 'user' | 'assistant',
        content: String(m.content || ''),
      }));

      if (!isStream) {
        try {
          const result = await createNvidiaChatCompletion({
            messages: chatMessages,
            model,
            temperature: typeof req.body?.temperature === 'number' ? req.body.temperature : 0.7,
            maxTokens: typeof req.body?.max_tokens === 'number' ? req.body.max_tokens : 1024,
          });

          const completionTokens = result.usage?.completion_tokens ?? Math.max(10, Math.ceil(result.text.length / 4));
          const usage = {
            prompt_tokens: result.usage?.prompt_tokens ?? promptTokens,
            completion_tokens: completionTokens,
            total_tokens: (result.usage?.prompt_tokens ?? promptTokens) + completionTokens,
          };

          stats.total_calls += 1;
          stats.total_prompt_tokens += usage.prompt_tokens;
          stats.total_completion_tokens += usage.completion_tokens;

          return res.json({
            id: uid('chatcmpl_nv'),
            object: 'chat.completion',
            created: nowSec(),
            model: result.model,
            provider: 'nvidia',
            key_slot: result.keySlot,
            choices: [{ index: 0, message: { role: 'assistant', content: result.text }, finish_reason: 'stop' }],
            usage,
          });
        } catch (err: unknown) {
          console.warn('[NVIDIA NIM non-stream failover to bridge reply]:', err instanceof Error ? err.message : String(err));
          // Continue to fallback reply below
        }
      } else {
        // Streaming mode for NVIDIA
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();

        try {
          res.write(`event: inference_start\ndata: ${JSON.stringify({ model, engine: 'nvidia-nim', turn: 1 })}\n\n`);

          let completionText = '';
          let lastSlot: string = 'primary';
          for await (const chunk of streamNvidiaChat({
            messages: chatMessages,
            model,
            temperature: typeof req.body?.temperature === 'number' ? req.body.temperature : 0.7,
            maxTokens: typeof req.body?.max_tokens === 'number' ? req.body.max_tokens : 1024,
          })) {
            completionText += chunk.delta;
            lastSlot = chunk.keySlot;
            res.write(`data: ${JSON.stringify({
              id: 'chatcmpl-stream',
              object: 'chat.completion.chunk',
              model: chunk.model,
              engine: 'nvidia-nim',
              key_slot: chunk.keySlot,
              choices: [{ index: 0, delta: { content: chunk.delta }, finish_reason: null }],
            })}\n\n`);
          }

          const completionTokens = Math.max(1, Math.ceil(completionText.length / 4));
          const usage = {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          };

          stats.total_calls += 1;
          stats.total_prompt_tokens += promptTokens;
          stats.total_completion_tokens += completionTokens;

          res.write(`data: ${JSON.stringify({
            id: 'chatcmpl-stream',
            object: 'chat.completion.chunk',
            model,
            engine: 'nvidia-nim',
            key_slot: lastSlot,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage,
          })}\n\n`);
          res.write('data: [DONE]\n\n');
          return res.end();
        } catch (err: unknown) {
          console.warn('[NVIDIA NIM stream error, streaming fallback notice]:', err instanceof Error ? err.message : String(err));
          // If streaming already started, deliver error or fallback message gracefully
          const fallbackText = `\n\n*(NVIDIA NIM stream interrupted: ${err instanceof Error ? err.message : 'transient error'}. Falling back to local assistant.)*`;
          res.write(`data: ${JSON.stringify({
            id: 'chatcmpl-stream',
            object: 'chat.completion.chunk',
            model,
            engine: 'nvidia-nim',
            choices: [{ index: 0, delta: { content: fallbackText }, finish_reason: 'stop' }],
          })}\n\n`);
          res.write('data: [DONE]\n\n');
          return res.end();
        }
      }
    }

    const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
    const reply = generateAssistantReply(lastUser, model);

    const promptTokens = Math.max(12, Math.ceil(messages.reduce((s, m) => s + String(m.content || '').length, 0) / 4));
    const completionTokens = Math.max(10, Math.ceil(reply.length / 4));
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    };

    stats.total_calls += 1;
    stats.total_prompt_tokens += promptTokens;
    stats.total_completion_tokens += completionTokens;
    stats.total_energy_j += 1.8;
    stats.samples = [
      ...stats.samples.slice(-19),
      { timestamp: new Date().toISOString(), power_w: 22.5, energy_j: stats.total_energy_j },
    ];
    traces.unshift({
      id: uid('trace'),
      query: lastUser.slice(0, 120) || 'Chat message',
      created_at: new Date().toISOString(),
      steps: [
        { step_type: 'route', duration_ms: 9, data: { model, engine: 'node-bridge' } },
        { step_type: 'generate', duration_ms: 185, data: { model, tokens: completionTokens } },
      ],
    });

    if (req.body?.stream === false) {
      return res.json({
        id: uid('chatcmpl'),
        object: 'chat.completion',
        created: nowSec(),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
        usage,
      });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    res.write(`event: inference_start\ndata: ${JSON.stringify({ model, engine: 'node-bridge', turn: 1 })}\n\n`);

    await streamWords(res, reply, (delta) => {
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-stream',
        object: 'chat.completion.chunk',
        model,
        engine: 'node-bridge',
        choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
      })}\n\n`);
    });

    res.write(`data: ${JSON.stringify({
      id: 'chatcmpl-stream',
      object: 'chat.completion.chunk',
      model,
      engine: 'node-bridge',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage,
    })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  // Live Grounded Web Research SSE (Gemini google_search — zero fabricated results)
  app.post('/api/research', researchLimiter, async (req, res) => {
    const query = String(req.body?.query || '').trim();
    const language: CompanionLanguage =
      req.body?.language === 'ta-IN' || req.body?.language === 'ta-Latn' || req.body?.language === 'hi-IN'
        ? req.body.language
        : 'en-IN';
    const userId = getUserId(req);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const send = (payload: Record<string, unknown>) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    send({ type: 'search_call', arguments: { query: query || 'empty query' } });

    try {
      const research = await runGroundedWebResearch({ query, language });
      const formattedSources = research.sources.map((s, i) => ({
        ref: i + 1,
        title: s.title,
        url: s.url,
        date: new Date().toISOString().slice(0, 10),
      }));

      auditLogger.record({
        userId,
        action: 'web_research',
        category: 'research',
        status: research.source === 'gemini' ? 'ok' : 'error',
        detail: `${research.source}: "${query.slice(0, 80)}" (${formattedSources.length} source(s))`,
        ip: req.ip,
      });

      send({
        type: 'search_result',
        num_hits: formattedSources.length,
        top_titles: formattedSources.map((s) => s.title),
        sources: formattedSources,
        provider: research.source,
      });

      await streamWords(res, research.answer, (text) => {
        send({ type: 'synthesis', text });
      });

      send({
        type: 'done',
        provider: research.source,
        warning: research.warning,
        usage: {
          prompt_tokens: Math.ceil(query.length / 4),
          completion_tokens: Math.ceil(research.answer.length / 4),
          total_tokens: Math.ceil((query.length + research.answer.length) / 4),
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Web research request failed.';
      auditLogger.record({
        userId,
        action: 'web_research',
        category: 'research',
        status: 'error',
        detail: msg,
        ip: req.ip,
      });
      send({ type: 'error', message: msg });
      send({ type: 'synthesis', text: `Web research failed: ${msg}` });
      send({ type: 'done', provider: 'unavailable', warning: msg });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });

  // JSON convenience endpoint for Web Research UI
  app.post('/v1/research', researchLimiter, async (req, res) => {
    const query = String(req.body?.query || '').trim();
    const language: CompanionLanguage =
      req.body?.language === 'ta-IN' || req.body?.language === 'ta-Latn' || req.body?.language === 'hi-IN'
        ? req.body.language
        : 'en-IN';
    const userId = getUserId(req);
    try {
      const result = await runGroundedWebResearch({ query, language });
      auditLogger.record({
        userId,
        action: 'web_research',
        category: 'research',
        status: result.source === 'gemini' ? 'ok' : 'error',
        detail: `${result.source}: "${query.slice(0, 80)}" (${result.sources.length} source(s))`,
        ip: req.ip,
      });
      return res.json(result);
    } catch (err) {
      return res.status(502).json({
        query,
        answer: err instanceof Error ? err.message : 'Web research failed.',
        sources: [],
        source: 'unavailable',
      });
    }
  });

  app.get('/api/digest', (_req, res) => {
    res.json({ audio_available: false, summary: '' });
  });

  // Managed Agents
  app.get('/v1/templates', (_req, res) => {
    res.json({ templates });
  });

  app.get('/v1/agents/errors', (_req, res) => {
    const errored = Array.from(managedAgents.values()).filter((a) => a.status === 'error');
    res.json({ agents: errored });
  });

  app.get('/v1/managed-agents', (_req, res) => {
    res.json({ agents: Array.from(managedAgents.values()) });
  });

  app.post('/v1/managed-agents', (req, res) => {
    const id = uid('agent');
    const now = nowSec();
    const template = templates.find((t) => t.id === req.body?.template_id);
    const agent: ManagedAgentRecord = {
      id,
      name: String(req.body?.name || template?.name || 'New Agent'),
      agent_type: String(req.body?.agent_type || template?.agent_type || 'react'),
      config: (req.body?.config && typeof req.body.config === 'object') ? req.body.config : {},
      status: 'idle',
      summary_memory: template?.description || 'Initialized in web preview.',
      created_at: now,
      updated_at: now,
      total_runs: 0,
      total_cost: 0,
      total_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      last_run_at: null,
      learning_enabled: true,
    };
    managedAgents.set(id, agent);
    res.status(201).json(agent);
  });

  app.get('/v1/managed-agents/:id', (req, res) => {
    const agent = managedAgents.get(req.params.id);
    if (!agent) return res.status(404).json({ detail: 'Agent not found' });
    res.json(agent);
  });

  app.patch('/v1/managed-agents/:id', (req, res) => {
    const agent = managedAgents.get(req.params.id);
    if (!agent) return res.status(404).json({ detail: 'Agent not found' });
    if (req.body?.name) agent.name = String(req.body.name);
    if (req.body?.agent_type) agent.agent_type = String(req.body.agent_type);
    if (req.body?.config && typeof req.body.config === 'object') {
      agent.config = { ...agent.config, ...req.body.config };
    }
    agent.updated_at = nowSec();
    res.json(agent);
  });

  app.delete('/v1/managed-agents/:id', (req, res) => {
    managedAgents.delete(req.params.id);
    res.json({ deleted: req.params.id });
  });

  app.post('/v1/managed-agents/:id/pause', (req, res) => {
    const agent = managedAgents.get(req.params.id);
    if (!agent) return res.status(404).json({ detail: 'Agent not found' });
    agent.status = 'paused';
    agent.updated_at = nowSec();
    res.json(agent);
  });

  app.post('/v1/managed-agents/:id/resume', (req, res) => {
    const agent = managedAgents.get(req.params.id);
    if (!agent) return res.status(404).json({ detail: 'Agent not found' });
    agent.status = 'idle';
    agent.updated_at = nowSec();
    res.json(agent);
  });

  app.post('/v1/managed-agents/:id/run', (req, res) => {
    const agent = managedAgents.get(req.params.id);
    if (!agent) return res.status(404).json({ detail: 'Agent not found' });
    agent.total_runs += 1;
    agent.last_run_at = nowSec();
    agent.updated_at = nowSec();
    res.json({ started: true, agent_id: agent.id });
  });

  app.post('/v1/managed-agents/:id/recover', (req, res) => {
    const agent = managedAgents.get(req.params.id);
    if (!agent) return res.status(404).json({ detail: 'Agent not found' });
    agent.status = 'idle';
    res.json({ recovered: true, checkpoint: null });
  });

  app.get('/v1/managed-agents/:id/state', (req, res) => {
    const agent = managedAgents.get(req.params.id);
    if (!agent) return res.status(404).json({ detail: 'Agent not found' });
    res.json({
      agent,
      tasks: agentTasks.get(agent.id) || [],
      channels: agentChannels.get(agent.id) || [],
      messages: agentMessages.get(agent.id) || [],
      checkpoint: null,
    });
  });

  app.get('/v1/managed-agents/:id/tasks', (req, res) => {
    res.json({ tasks: agentTasks.get(req.params.id) || [] });
  });

  app.post('/v1/managed-agents/:id/tasks', (req, res) => {
    const task = {
      id: uid('task'),
      agent_id: req.params.id,
      description: String(req.body?.description || ''),
      status: 'pending',
      progress: {},
      findings: [],
      created_at: nowSec(),
    };
    const list = agentTasks.get(req.params.id) || [];
    list.unshift(task);
    agentTasks.set(req.params.id, list);
    res.status(201).json(task);
  });

  app.get('/v1/managed-agents/:id/channels', (req, res) => {
    res.json({ bindings: agentChannels.get(req.params.id) || [] });
  });

  app.post('/v1/managed-agents/:id/channels', (req, res) => {
    const binding = {
      id: uid('chan'),
      agent_id: req.params.id,
      channel_type: String(req.body?.channel_type || 'webchat'),
      config: req.body?.config || {},
      session_id: uid('sess'),
      routing_mode: String(req.body?.routing_mode || 'dedicated'),
    };
    const list = agentChannels.get(req.params.id) || [];
    list.push(binding);
    agentChannels.set(req.params.id, list);
    res.status(201).json(binding);
  });

  app.delete('/v1/managed-agents/:id/channels/:bindingId', (req, res) => {
    const list = (agentChannels.get(req.params.id) || []).filter((c) => c.id !== req.params.bindingId);
    agentChannels.set(req.params.id, list);
    res.json({ deleted: req.params.bindingId });
  });

  app.get('/v1/managed-agents/:id/messages', (req, res) => {
    res.json({ messages: agentMessages.get(req.params.id) || [] });
  });

  app.post('/v1/managed-agents/:id/messages', async (req, res) => {
    const agentId = req.params.id;
    const content = String(req.body?.content || '');
    const mode = req.body?.mode === 'immediate' ? 'immediate' : 'queued';
    const list = agentMessages.get(agentId) || [];

    const userMsg = {
      id: uid('msg'),
      agent_id: agentId,
      direction: 'user_to_agent',
      content,
      mode,
      status: 'delivered',
      created_at: nowSec(),
    };
    list.push(userMsg);

    const agent = managedAgents.get(agentId);
    const replyText = `[${agent?.name || 'Agent'}] Acknowledged: "${content}". (Running in Node.js preview mode.)`;
    const replyMsg = {
      id: uid('msg'),
      agent_id: agentId,
      direction: 'agent_to_user',
      content: replyText,
      mode,
      status: 'responded',
      created_at: nowSec(),
    };
    list.push(replyMsg);
    agentMessages.set(agentId, list);

    if (req.body?.stream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.flushHeaders?.();
      await streamWords(res, replyText, (delta) => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`);
      });
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    res.json(userMsg);
  });

  app.get('/v1/managed-agents/:id/learning', (req, res) => {
    res.json({ learning_log: agentLearning.get(req.params.id) || [] });
  });

  app.post('/v1/managed-agents/:id/learning/run', (req, res) => {
    const list = agentLearning.get(req.params.id) || [];
    list.unshift({
      id: uid('learn'),
      agent_id: req.params.id,
      event_type: 'policy_update',
      description: 'Evaluated recent traces in preview mode',
      data: { delta: 0 },
      created_at: nowSec(),
    });
    agentLearning.set(req.params.id, list);
    res.json({ ok: true });
  });

  app.get('/v1/managed-agents/:id/traces', (_req, res) => {
    res.json({ traces: [] });
  });

  app.get('/v1/managed-agents/:id/traces/:traceId', (req, res) => {
    res.json({
      id: req.params.traceId,
      agent: req.params.id,
      outcome: 'success',
      duration: 0.2,
      started_at: nowSec(),
      steps: [],
    });
  });

  // Tools
  app.get('/v1/tools', (_req, res) => {
    res.json({ tools: availableTools });
  });

  app.post('/v1/tools/:name/credentials', (req, res) => {
    toolCredentials.set(req.params.name, req.body || {});
    res.json({ saved: true });
  });

  app.get('/v1/tools/:name/credentials/status', (req, res) => {
    const creds = toolCredentials.get(req.params.name) || {};
    const status: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(creds)) status[k] = Boolean(v);
    res.json(status);
  });

  app.delete('/v1/tools/:name/credentials/:key', (req, res) => {
    const creds = toolCredentials.get(req.params.name);
    if (creds) delete creds[req.params.key];
    res.json({ deleted: true });
  });

  // Connectors
  app.get('/v1/connectors', (_req, res) => {
    res.json({ connectors: Array.from(connectorsState.values()) });
  });

  app.get('/v1/connectors/:id', (req, res) => {
    const conn = connectorsState.get(req.params.id);
    if (!conn) return res.status(404).json({ detail: 'Connector not found' });
    res.json(conn);
  });

  app.post('/v1/connectors/:id/connect', (req, res) => {
    const id = req.params.id;
    const existing = connectorsState.get(id) || {
      connector_id: id,
      display_name: id,
      auth_type: 'token' as const,
      connected: false,
      chunks: 0,
      last_sync: null,
    };
    existing.connected = true;
    existing.last_sync = new Date().toISOString();
    connectorsState.set(id, existing);
    res.json({ connector_id: id, connected: true, status: 'connected', sync_status: 'idle' });
  });

  app.post('/v1/connectors/:id/disconnect', (req, res) => {
    const conn = connectorsState.get(req.params.id);
    if (conn) {
      conn.connected = false;
      conn.chunks = 0;
    }
    res.json({ disconnected: true });
  });

  app.get('/v1/connectors/:id/sync', (req, res) => {
    const conn = connectorsState.get(req.params.id);
    res.json({
      state: 'idle',
      items_synced: conn?.chunks ?? 0,
      items_total: conn?.chunks ?? 0,
      new_items_synced: 0,
      oldest_item_date: conn?.last_sync ?? null,
      last_sync: conn?.last_sync ?? null,
      error: null,
    });
  });

  app.post('/v1/connectors/:id/sync', (req, res) => {
    const conn = connectorsState.get(req.params.id);
    if (conn) {
      conn.last_sync = new Date().toISOString();
    }
    res.json({ connector_id: req.params.id, chunks_indexed: conn?.chunks ?? 0, status: 'idle' });
  });

  app.post('/v1/connectors/upload/ingest', (req, res) => {
    const userId = getUserId(req);
    const text = String(req.body?.content || req.body?.text || '').trim();
    const title = String(req.body?.title || 'Pasted document');
    if (text) {
      memoryStore.store({
        userId,
        category: 'projects',
        content: `[${title}] ${text}`,
        metadata: { title, source: 'upload' },
      });
      const uploadConn = connectorsState.get('upload');
      if (uploadConn) {
        uploadConn.chunks += 1;
        uploadConn.last_sync = new Date().toISOString();
      }
    }
    res.json({ chunks_indexed: text ? 1 : 0, status: 'indexed' });
  });

  app.post('/v1/connectors/upload/ingest/files', (_req, res) => {
    const uploadConn = connectorsState.get('upload');
    if (uploadConn) {
      uploadConn.chunks += 1;
      uploadConn.last_sync = new Date().toISOString();
    }
    res.json({ chunks_indexed: 1, status: 'indexed' });
  });

  const getProjectId = (req: Request): string | undefined => {
    const raw =
      (typeof req.query.projectId === 'string' && req.query.projectId) ||
      (typeof req.query.project_id === 'string' && req.query.project_id) ||
      (typeof req.body?.projectId === 'string' && req.body.projectId) ||
      (typeof req.body?.project_id === 'string' && req.body.project_id) ||
      (typeof req.header('x-ultron-project-id') === 'string' && req.header('x-ultron-project-id'));
    return raw ? normalizeProjectId(raw) : undefined;
  };

  // Persistent, user- and project-isolated Memory & Privacy API
  app.get('/v1/memory/stats', (req, res) => {
    const userId = getUserId(req);
    const projectId = getProjectId(req);
    res.json(memoryStore.getStats(userId, projectId));
  });

  app.get('/v1/memory/projects', (req, res) => {
    const userId = getUserId(req);
    res.json({ projects: memoryStore.listProjects(userId), userId });
  });

  app.get('/v1/memory/config', (req, res) => {
    const userId = getUserId(req);
    res.json({
      backend: memoryStore.backendLabel,
      available: true,
      detail: 'Owner-only 0600 file-backed store partitioned per user ID and projectId.',
      context_from_memory: true,
      context_top_k: 5,
      context_min_score: 0.25,
      context_max_tokens: 1500,
      preferences: memoryStore.getPreferences(userId),
    });
  });

  app.get('/v1/memory/list', (req, res) => {
    const userId = getUserId(req);
    const projectId = getProjectId(req);
    const category = typeof req.query.category === 'string' && req.query.category !== 'all'
      ? (req.query.category as MemoryCategory)
      : undefined;
    const limit = Number(req.query.limit) || 100;
    res.json({
      entries: memoryStore.list(userId, { category, limit, projectId }),
      projects: memoryStore.listProjects(userId),
      projectId: projectId ?? null,
      userId,
    });
  });

  app.post('/v1/memory/search', (req, res) => {
    const userId = getUserId(req);
    const projectId = getProjectId(req);
    const query = String(req.body?.query || '');
    const topK = Number(req.body?.top_k) || 5;
    const category = typeof req.body?.category === 'string' ? (req.body.category as MemoryCategory) : undefined;
    const results = memoryStore.search(userId, query, topK, category, projectId);
    res.json({ results, projectId: projectId ?? null });
  });

  app.post('/v1/memory/store', (req, res) => {
    const userId = getUserId(req);
    const projectId = getProjectId(req) ?? 'global';
    const stored = memoryStore.store({
      userId,
      projectId,
      content: String(req.body?.content || ''),
      category: req.body?.category,
      metadata: (req.body?.metadata && typeof req.body.metadata === 'object') ? req.body.metadata : {},
      sensitive: Boolean(req.body?.sensitive),
    });
    if (!stored.ok) {
      auditLogger.record({
        userId,
        action: 'memory_store',
        category: 'memory',
        status: 'blocked',
        detail: `[project=${projectId}] ${stored.error || 'Rejected memory entry'}`,
        ip: req.ip,
      });
      return res.status(400).json({ detail: stored.error });
    }
    auditLogger.record({
      userId,
      action: 'memory_store',
      category: 'memory',
      status: 'ok',
      detail: `Stored ${stored.item?.category} memory (${stored.item?.id}) in project="${stored.item?.projectId}".`,
      ip: req.ip,
    });
    res.json({ stored: true, item: stored.item, entries: stored.total });
  });

  app.get('/v1/memory/export', (req, res) => {
    const userId = getUserId(req);
    const projectId = getProjectId(req);
    auditLogger.record({
      userId,
      action: 'memory_export',
      category: 'memory',
      status: 'ok',
      detail: `Exported memory archive (project=${projectId ?? 'all'}).`,
      ip: req.ip,
    });
    res.json(memoryStore.exportAll(userId, projectId));
  });

  app.patch('/v1/memory/preferences', (req, res) => {
    const userId = getUserId(req);
    const updates = req.body && typeof req.body === 'object' ? req.body : {};
    const preferences = memoryStore.setPreferences(userId, updates);
    auditLogger.record({
      userId,
      action: 'memory_preferences',
      category: 'memory',
      status: 'ok',
      detail: `Updated preferences: ${Object.keys(updates).join(', ')}`,
      ip: req.ip,
    });
    res.json({ preferences });
  });

  app.delete('/v1/memory/project/:projectId', (req, res) => {
    const userId = getUserId(req);
    const projectId = normalizeProjectId(req.params.projectId);
    const deleted = memoryStore.clearProject(userId, projectId);
    auditLogger.record({
      userId,
      action: 'memory_clear_project',
      category: 'memory',
      status: 'ok',
      detail: `Cleared project="${projectId}": deleted ${deleted.deletedMemories} memories and ${deleted.deletedConversations} conversations.`,
      ip: req.ip,
    });
    res.json({ ok: true, ...deleted });
  });

  app.delete('/v1/memory/all', (req, res) => {
    const userId = getUserId(req);
    const deleted = memoryStore.clearAll(userId);
    auditLogger.record({
      userId,
      action: 'memory_clear_all',
      category: 'memory',
      status: 'ok',
      detail: `Deleted ${deleted.deletedMemories} memories and ${deleted.deletedConversations} conversations.`,
      ip: req.ip,
    });
    res.json({ ok: true, ...deleted });
  });

  app.delete('/v1/memory/:id', (req, res) => {
    const userId = getUserId(req);
    const projectId = getProjectId(req);
    const ok = memoryStore.deleteById(userId, req.params.id, projectId);
    if (!ok) return res.status(404).json({ detail: 'Memory entry not found.' });
    auditLogger.record({
      userId,
      action: 'memory_delete',
      category: 'memory',
      status: 'ok',
      detail: `Deleted memory ${req.params.id} (project=${projectId ?? 'any'}).`,
      ip: req.ip,
    });
    res.json({ deleted: req.params.id });
  });

  app.get('/v1/conversations', (req, res) => {
    const userId = getUserId(req);
    res.json({ conversations: memoryStore.listConversations(userId) });
  });

  app.delete('/v1/conversations/:id', (req, res) => {
    const userId = getUserId(req);
    const ok = memoryStore.deleteConversation(userId, req.params.id);
    if (!ok) return res.status(404).json({ detail: 'Conversation not found.' });
    res.json({ deleted: req.params.id });
  });

  app.post('/v1/memory/index', (_req, res) => {
    res.json({ chunks_indexed: 0, note: 'Local filesystem indexing requires the desktop/Python daemon.' });
  });

  // Sandboxed Developer Mode API (strict workspace confinement, zero arbitrary shell)
  app.get('/v1/dev/status', async (_req, res) => {
    res.json(await getRepoStatus(WORKSPACE_ROOT));
  });

  app.post('/v1/dev/files', (req, res) => {
    const subDir = typeof req.body?.dir === 'string' ? req.body.dir : '.';
    const limit = Number(req.body?.limit) || 120;
    const out = listWorkspaceFiles(WORKSPACE_ROOT, subDir, limit);
    if (!out.ok) return res.status(400).json({ detail: out.error });
    res.json(out);
  });

  app.post('/v1/dev/read', (req, res) => {
    const relPath = String(req.body?.path || '');
    const out = readWorkspaceFile(WORKSPACE_ROOT, relPath);
    if (!out.ok) return res.status(400).json({ detail: out.error });
    res.json(out);
  });

  app.post('/v1/dev/analyze', chatLimiter, async (req, res) => {
    const userId = getUserId(req);
    const question = String(req.body?.question || '').trim();
    const relPath = typeof req.body?.path === 'string' ? req.body.path.trim() : '';
    const errorLog = typeof req.body?.errorLog === 'string' ? req.body.errorLog : undefined;
    const language: CompanionLanguage =
      req.body?.language === 'ta-IN' || req.body?.language === 'ta-Latn' || req.body?.language === 'hi-IN'
        ? req.body.language
        : 'en-IN';
    let fileContent: string | undefined;
    if (relPath) {
      const readRes = readWorkspaceFile(WORKSPACE_ROOT, relPath);
      if (!readRes.ok) return res.status(400).json({ detail: readRes.error });
      fileContent = readRes.content;
    }
    const repo = await getRepoStatus(WORKSPACE_ROOT);
    const gitSummary = repo.isGitRepo
      ? `Branch: ${repo.branch}\n${repo.changes.join('\n')}`
      : repo.note;
    try {
      const analysis = await analyzeCodeOrError({
        question,
        filePath: relPath || undefined,
        fileContent,
        errorLog,
        gitSummary,
        language,
      });
      auditLogger.record({
        userId,
        action: 'dev_analyze',
        category: 'developer',
        status: analysis.source === 'gemini' ? 'ok' : 'pending',
        detail: `Analyzed ${relPath || 'workspace'} (${analysis.source}).`,
        ip: req.ip,
      });
      return res.json(analysis);
    } catch (err) {
      return res.status(502).json({
        analysis: err instanceof Error ? err.message : 'Code analysis failed.',
        source: 'unavailable',
      });
    }
  });

  app.post('/v1/dev/patch/preview', (req, res) => {
    const relPath = String(req.body?.path || '');
    const newContent = typeof req.body?.content === 'string' ? req.body.content : '';
    const out = previewPatch(WORKSPACE_ROOT, relPath, newContent);
    if (!out.ok) return res.status(400).json({ detail: out.error });
    res.json(out);
  });

  app.post('/v1/dev/patch/apply', (req, res) => {
    const userId = getUserId(req);
    if (req.body?.approved !== true) {
      return res.status(400).json({ detail: 'Explicit approval (approved: true) is required to apply a patch.' });
    }
    const relPath = String(req.body?.path || '');
    const newContent = typeof req.body?.content === 'string' ? req.body.content : '';
    const expectedSha256 = typeof req.body?.expectedSha256 === 'string' ? req.body.expectedSha256 : undefined;
    const out = applyPatchWithBackup(WORKSPACE_ROOT, relPath, newContent, expectedSha256);
    auditLogger.record({
      userId,
      action: 'dev_patch_apply',
      category: 'developer',
      status: out.ok ? 'ok' : 'blocked',
      detail: out.ok ? `Applied patch to ${out.path} (backup ${out.backupId}).` : (out.error || 'Patch blocked'),
      ip: req.ip,
    });
    if (!out.ok) return res.status(400).json({ detail: out.error });
    res.json(out);
  });

  app.get('/v1/dev/backups', (_req, res) => {
    res.json({ backups: listBackups(WORKSPACE_ROOT) });
  });

  app.post('/v1/dev/rollback', (req, res) => {
    const userId = getUserId(req);
    const backupId = String(req.body?.backupId || '');
    const out = rollbackBackup(WORKSPACE_ROOT, backupId);
    auditLogger.record({
      userId,
      action: 'dev_rollback',
      category: 'developer',
      status: out.ok ? 'ok' : 'error',
      detail: out.ok ? `Rolled back ${out.path} (${backupId}).` : (out.error || 'Rollback failed'),
      ip: req.ip,
    });
    if (!out.ok) return res.status(400).json({ detail: out.error });
    res.json(out);
  });

  app.post('/v1/dev/run-checks', devCheckLimiter, async (req, res) => {
    const userId = getUserId(req);
    const check = String(req.body?.check || '');
    const out = await runAllowlistedCheck(WORKSPACE_ROOT, check);
    auditLogger.record({
      userId,
      action: `dev_check_${check}`,
      category: 'developer',
      status: out.ok ? 'ok' : 'error',
      detail: `Check "${check}" exit=${out.exitCode} (${out.durationMs}ms).`,
      ip: req.ip,
    });
    res.status(out.exitCode === -1 ? 400 : 200).json(out);
  });

  // Approvals (user-scoped, backed by real UAE & pending desktop approvals — never blind stubs)
  app.get('/v1/approvals/pending', (req, res) => {
    const userId = getUserId(req);
    const uaePending = uaeEngine
      .listTasks(userId, 100)
      .flatMap((t) =>
        t.pendingApprovals
          .filter((a) => a.status === 'pending' && a.userId === userId)
          .map((a) => ({
            id: a.id,
            taskId: t.taskId,
            stepId: a.stepId,
            toolId: a.toolId,
            scope: a.scope,
            reason: a.reason,
            status: a.status,
            source: 'uae',
            createdAt: a.createdAt,
            expiresAt: a.expiresAt,
          })),
      );
    const legacyPending = pendingApprovals.filter(
      (a) => typeof a.userId === 'string' && a.userId === userId && a.status === 'pending',
    );
    res.json({ actions: [...uaePending, ...legacyPending] });
  });

  const handleLegacyApprovalDecision = (decision: 'approve' | 'reject', req: Request, res: Response) => {
    const userId = getUserId(req);
    const approvalId = String(req.params.id || '').trim();
    if (!approvalId) {
      return res.status(400).json({ ok: false, error: 'Approval ID is required.' });
    }

    // 1. Check real UAE pending approvals owned by this user
    for (const task of uaeEngine.listTasks(userId, 100)) {
      const match = task.pendingApprovals.find((a) => a.id === approvalId && a.userId === userId);
      if (match) {
        const out = uaeEngine.decideApproval({
          taskId: task.taskId,
          approvalId,
          userId,
          decision,
        });
        auditLogger.record({
          userId,
          category: 'security',
          action: `approval_${decision}`,
          status: out.ok ? 'ok' : 'error',
          detail: `Approval ${approvalId} (${task.taskId}): ${decision} (status=${out.status}).`,
          ip: req.ip,
        });
        return res.status(out.status).json({
          ...out,
          approved: decision === 'approve' && out.ok,
          denied: decision === 'reject' && out.ok,
        });
      }
    }

    // 2. Check legacy pendingApprovals owned by this user
    const idx = pendingApprovals.findIndex(
      (a) => String(a.id || '') === approvalId && typeof a.userId === 'string' && a.userId === userId,
    );
    if (idx !== -1) {
      const entry = pendingApprovals[idx];
      if (entry.status !== 'pending') {
        return res.status(409).json({ ok: false, error: 'Approval is no longer pending.' });
      }
      entry.status = decision === 'approve' ? 'approved' : 'rejected';
      auditLogger.record({
        userId,
        category: 'security',
        action: `approval_${decision}`,
        status: 'ok',
        detail: `Legacy approval ${approvalId}: ${decision}.`,
        ip: req.ip,
      });
      return res.json({
        ok: true,
        id: approvalId,
        approved: decision === 'approve',
        denied: decision === 'reject',
        status: entry.status,
      });
    }

    // Never fabricate success for unknown or cross-user approval IDs
    auditLogger.record({
      userId,
      category: 'security',
      action: `approval_${decision}_missing`,
      status: 'denied',
      detail: `Rejected ${decision} for unknown or unowned approval ${approvalId}.`,
      ip: req.ip,
    });
    return res.status(404).json({ ok: false, error: 'Pending approval not found for this user.' });
  };

  app.post('/v1/approvals/:id/approve', (req, res) => handleLegacyApprovalDecision('approve', req, res));
  app.post('/v1/approvals/:id/deny', (req, res) => handleLegacyApprovalDecision('reject', req, res));

  // Speech & Ultron HUD endpoints
  app.get('/v1/speech/health', (_req, res) => {
    const geminiReady = isGeminiConfigured();
    const groqConfigured = Boolean(process.env.GROQ_API_KEY?.trim());
    const localWhisperReady = false;
    res.json({
      available: localWhisperReady,
      backend: localWhisperReady ? 'whisper' : 'unavailable',
      local_whisper_ready: localWhisperReady,
      groq_configured: groqConfigured,
      gemini_companion_ready: geminiReady,
      gemini_model: geminiReady ? 'gemini-3.5-transcribe' : null,
      fallback: 'browser',
      reason: geminiReady
        ? 'Local Whisper is not running; server STT is available via Gemini (/v1/companion/transcribe) or browser SpeechRecognition fallback.'
        : 'Local Whisper is not running and GEMINI_API_KEY is unset; browser SpeechRecognition fallback is required.',
    });
  });

  app.get('/v1/speech/tts/health', (_req, res) => {
    const geminiReady = isGeminiConfigured();
    const kokoroReady = false;
    res.json({
      available: kokoroReady,
      backend: kokoroReady ? 'kokoro' : 'unavailable',
      server_tts_ready: kokoroReady,
      kokoro_ready: kokoroReady,
      gemini_companion_ready: geminiReady,
      gemini_model: geminiReady ? 'gemini-3.8-flash-lite-tts' : null,
      fallback: 'browser',
      reason: geminiReady
        ? 'Local Kokoro/Piper TTS is not running; server TTS is available via Gemini (/v1/companion/tts) or browser speechSynthesis fallback.'
        : 'Local Kokoro/Piper TTS is not running and GEMINI_API_KEY is unset; browser speechSynthesis fallback is required.',
    });
  });

  app.post('/v1/speech/transcribe', (_req, res) => {
    res.status(422).json({
      detail: 'Server-side Whisper is not running in web preview. Switch Ears to Instant (browser) for continuous live transcription.',
    });
  });

  app.post('/v1/ultron/speech/transcribe', (_req, res) => {
    res.status(422).json({
      detail: 'Groq Whisper requires a connected Ultron backend with GROQ_API_KEY configured. Use Instant (browser) ears in web preview.',
    });
  });

  app.post('/v1/speech/synthesize', (_req, res) => {
    res.status(503).json({
      detail: 'Server TTS backend (Kokoro) is not running in web preview; use browser neural voices.',
    });
  });

  app.post('/v1/ultron/speak', (_req, res) => {
    res.status(503).json({
      detail: 'Server Ultron TTS backend is not running in web preview; falling back to browser voices.',
    });
  });

  app.get('/v1/ultron/presence', (req, res) => {
    const userId = getUserId(req);
    const look = getSentinelLookForUser(userId);
    res.json({ state: 'idle', look, sentinel: look === 'humanoid' });
  });

  app.post('/v1/ultron/sentinel', (req, res) => {
    const userId = getUserId(req);
    const look: 'orb' | 'humanoid' = req.query.on === 'true' ? 'humanoid' : 'orb';
    sentinelLookByUser.set(userId, look);
    recordUltronAction('sentinel_look', { look }, `Switched visual look to ${look}`, 'voice', userId);
    res.json({ look, sentinel: look === 'humanoid' });
  });

  app.get('/v1/ultron/actions', (req, res) => {
    const userId = getUserId(req);
    const isAdmin = getIsAdmin(req);
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 40));
    const visible = isAdmin
      ? ultronActions
      : ultronActions.filter((a) => !a.userId || a.userId === userId);
    res.json({ actions: visible.slice(0, limit).map(({ userId: _u, ...rest }) => rest) });
  });

  app.get('/v1/ultron/bugbounty', (_req, res) => {
    res.json({ active: null, in_scope: [], counts: {}, findings: [] });
  });

  app.get('/v1/ultron/provider-status', async (_req, res) => {
    const omniUrl = process.env.OMNIROUTE_URL?.trim() || 'http://127.0.0.1:20128';
    const omniExplicit = Boolean(process.env.OMNIROUTE_URL?.trim());
    const ollamaUrl = process.env.OLLAMA_BASE_URL?.trim() || 'http://127.0.0.1:11434';
    const configuredLocalModel = process.env.OLLAMA_MODEL?.trim() || 'qwen3.5:2b';
    const prefer = process.env.ULTRON_PREFER_PROVIDER?.trim().toLowerCase();
    const geminiConfigured = isGeminiConfigured();
    const nvidiaStatus = getNvidiaStatus();
    const nvidiaConfigured = nvidiaStatus.configured;

    const shouldProbeOmni = omniExplicit || (!geminiConfigured && !nvidiaConfigured);
    const [omni, ollama] = await Promise.all([
      shouldProbeOmni
        ? checkOmniRouteStatus(omniUrl)
        : Promise.resolve({ reachable: false, baseUrl: omniUrl, model: 'ultron-free' }),
      checkOllamaStatus(ollamaUrl),
    ]);

    const nvidiaSlotLabel =
      nvidiaStatus.activeKeySlot === 'primary'
        ? 'NVIDIA Slot 1'
        : nvidiaStatus.activeKeySlot === 'secondary'
          ? 'NVIDIA Slot 2'
          : 'NVIDIA NIM';

    let cloudName = 'Unconfigured';
    let cloudModel = 'none';
    let cloudAvailable = false;
    let activeSlot: string | undefined;

    if (prefer === 'nvidia' && nvidiaConfigured) {
      cloudName = nvidiaSlotLabel;
      cloudModel = nvidiaStatus.defaultModel || DEFAULT_NVIDIA_MODEL;
      cloudAvailable = true;
      activeSlot = nvidiaStatus.activeKeySlot;
    } else if (omniExplicit && omni.reachable && prefer !== 'gemini' && prefer !== 'nvidia' && prefer !== 'ollama') {
      cloudName = 'OmniRoute';
      cloudModel = omni.model;
      cloudAvailable = true;
    } else if (geminiConfigured && prefer !== 'ollama' && prefer !== 'nvidia') {
      cloudName = 'Gemini';
      cloudModel = getActiveGeminiTextModel();
      cloudAvailable = true;
    } else if (nvidiaConfigured && prefer !== 'ollama') {
      cloudName = nvidiaSlotLabel;
      cloudModel = nvidiaStatus.defaultModel || DEFAULT_NVIDIA_MODEL;
      cloudAvailable = true;
      activeSlot = nvidiaStatus.activeKeySlot;
    } else if (omni.reachable && prefer !== 'ollama') {
      cloudName = 'OmniRoute';
      cloudModel = omni.model;
      cloudAvailable = true;
    }

    const activeProvider = cloudAvailable
      ? cloudName
      : ollama.reachable
        ? 'Ollama'
        : 'Unconfigured';

    res.json({
      active_provider: activeProvider,
      cloud: {
        name: cloudName,
        model: cloudModel,
        available: cloudAvailable,
        ...(activeSlot ? { active_slot: activeSlot } : {}),
      },
      local: {
        name: 'Ollama',
        available: ollama.reachable,
        models: ollama.models,
        configured_model: configuredLocalModel,
        model_ready: ollama.reachable && ollama.models.length > 0,
      },
    });
  });

  app.get('/v1/ultron/interrupt-state', (_req, res) => {
    res.json({ generation: interruptGeneration });
  });

  app.post('/v1/ultron/interrupt', async (req, res) => {
    const reason = String(req.body?.reason || 'User triggered priority interrupt.');
    const stopped = await companion.triggerGlobalStop(reason);
    auditLogger.record({
      userId: getUserId(req),
      action: 'emergency_stop',
      category: 'desktop',
      status: 'ok',
      detail: `gen=${stopped.generation}, streams=${stopped.abortedStreams}, approvals=${stopped.cancelledApprovals}, agentNotified=${stopped.agentNotified}`,
      ip: req.ip,
    });
    res.json(stopped);
  });

  app.get('/v1/ultron/events', (req, res) => {
    const userId = getUserId(req);
    const queue = getUserEventQueue(userId);
    const events = queue.splice(0, queue.length);
    res.json({ look: getSentinelLookForUser(userId), events });
  });

  app.post('/v1/ultron/events', (req, res) => {
    const userId = getUserId(req);
    const text = String(req.body?.text || '').trim().slice(0, 500);
    if (!text) return res.status(400).json({ detail: 'Event text is required' });
    const ev = { id: uid('ev'), text, created_at: nowSec() };
    const queue = getUserEventQueue(userId);
    queue.push(ev);
    if (queue.length > MAX_ULTRON_EVENTS_PER_USER) {
      queue.splice(0, queue.length - MAX_ULTRON_EVENTS_PER_USER);
    }
    res.status(201).json(ev);
  });

  app.post('/v1/ultron/reply/stream', chatLimiter, async (req, res) => {
    const userId = getUserId(req);
    const messages: Array<{ role: string; content: string }> = Array.isArray(req.body?.messages)
      ? req.body.messages
      : [];
    const emitEvents = Boolean(req.body?.events);
    const convId =
      typeof req.body?.conversation_id === 'string' && req.body.conversation_id.trim()
        ? req.body.conversation_id.trim().slice(0, 120)
        : `voice:${userId}`;
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    const lastUser = (lastUserIdx >= 0 ? messages[lastUserIdx]?.content || '' : '').trim();
    const priorMessages = lastUserIdx > 0 ? messages.slice(0, lastUserIdx) : [];
    const previousAssistantMessage =
      [...priorMessages].reverse().find((m) => m?.role === 'assistant')?.content?.trim() || undefined;
    const previousUserMessage =
      [...priorMessages].reverse().find((m) => m?.role === 'user')?.content?.trim() || undefined;
    const lower = lastUser.toLowerCase();

    const writeEvent = (ev: Record<string, unknown>) => {
      if (emitEvents && !res.writableEnded) res.write(`\x1e${JSON.stringify(ev)}\n`);
    };

    const reqAbort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) reqAbort.abort();
    });

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders?.();

    const pendingProposedCommand = companion.getPendingProposedAction(convId);
    const intent = classifyIntent(lastUser, {
      previousAssistantMessage,
      previousUserMessage,
      pendingProposedCommand,
    });
    writeEvent({
      type: 'status',
      stage: 'intent_routed',
      label: `Intent: ${intent.category}`,
      detail: `${intent.reason} (${Math.round(intent.confidence * 100)}%, ${intent.language})`,
    });

    let reply = '';
    let streamedLive = false;
    let toolUsed: { name: string; args: Record<string, unknown>; result: string } | null = null;

    const normalizedHistory = messages
      .filter(
        (m) =>
          m &&
          m.role !== 'system' &&
          typeof m.content === 'string' &&
          m.content.trim().length > 0,
      )
      .slice(-10)
      .map((m) => ({
        role: (m.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant',
        content: m.content.slice(0, 6000),
      }));

    const emitStage = (ev: { stage: string; label: string; detail?: string; tool?: string }) => {
      writeEvent({
        type: 'status',
        stage: ev.stage,
        label: ev.label,
        detail: ev.detail,
        tool: ev.tool,
      });
      if (ev.stage === 'executing_action' && ev.tool) {
        writeEvent({ type: 'tool', name: ev.tool, phase: 'start' });
      } else if (ev.stage === 'verifying_result' && ev.tool) {
        writeEvent({ type: 'tool', name: ev.tool, phase: 'end' });
      } else if (
        ev.stage === 'failed' ||
        ev.stage === 'local_agent_disconnected' ||
        ev.stage === 'permission_required'
      ) {
        writeEvent({ type: 'error' });
      }
    };

    const providerStatusNotice = (lang: string, baseUrl: string) => {
      if (lang === 'ta-IN') {
        return `நான் உங்கள் கேள்வியைக் கேட்டேன், ஆனால் நேரடி AI சேவை இப்போது இணைக்கப்படவில்லை (GEMINI_API_KEY அமைக்கப்படவில்லை மற்றும் Ollama ${baseUrl} இல் இல்லை). சாதாரண உரையாடலுக்கு GEMINI_API_KEY அமைக்கவும் அல்லது உள்ளூர் Ollama ஐ இயக்கவும்.`;
      }
      if (lang === 'ta-Latn') {
        return `Ungal question-ah purinjukitten, aana live AI provider ippo configure aagala (GEMINI_API_KEY set pannala, Ollama ${baseUrl}-la reachable illa). Normal chat-ku GEMINI_API_KEY set pannunga illana local Ollama start pannunga.`;
      }
      return `I understood your question, but no live AI model is currently connected (GEMINI_API_KEY is not set on the server and Ollama is unreachable at ${baseUrl}). Configure GEMINI_API_KEY or start local Ollama to enable full conversational replies.`;
    };

    const screenFrameFromBody =
      typeof req.body?.screen_frame === 'string' && req.body.screen_frame.startsWith('data:image/')
        ? req.body.screen_frame
        : undefined;
    const autoCtx = detectAutonomousScreenContext(lastUser);

    // Path 0: Hands-free voice confirmation / cancellation for pending approvals or proposed actions
    const voiceApproval = await companion.resolvePendingApprovalByVoice(lastUser, emitStage, {
      conversationId: convId,
      previousAssistantMessage,
      previousUserMessage,
    });
    if (voiceApproval.matched) {
      reply = voiceApproval.reply || (voiceApproval.decision === 'approve' ? 'Confirmed.' : 'Cancelled.');
      if (voiceApproval.tool) {
        toolUsed = {
          name: voiceApproval.tool,
          args: voiceApproval.args || {},
          result: `${voiceApproval.status || voiceApproval.decision}: ${reply}`,
        };
      }
    }
    // Path 1: CLARIFICATION_REQUIRED (if screen/agent is live and deictic, observe first up to 3 safe steps)
    else if (intent.intent === 'ambiguous') {
      const preScreen = companion.getScreenStatus();
      const canInspectLive =
        autoCtx.triggered &&
        (companion.isLocalAgentConnected() ||
          Boolean(screenFrameFromBody) ||
          preScreen.hasFreshFrame ||
          preScreen.hasOcr ||
          preScreen.hasAccessibility);

      if (canInspectLive) {
        writeEvent({ type: 'effort', level: 'normal' });
        writeEvent({
          type: 'status',
          stage: 'executing_action',
          label: 'Inspecting live screen context',
          detail: 'Gathering active window, OCR, and visible controls before answering.',
        });
        const loopRes = await companion.runAutonomousScreenLoop({
          prompt: lastUser,
          language: intent.language,
          imageDataUrl: screenFrameFromBody,
          maxSteps: 3,
        });
        if (loopRes.observed.annotations.length > 0) {
          writeEvent({ type: 'annotations', annotations: loopRes.observed.annotations });
        }
        if (loopRes.observed.hasContext && loopRes.observed.controls.length > 0) {
          const labels = loopRes.observed.controls.slice(0, 4).map((c) => c.label).join(', ');
          reply = `I highlighted ${loopRes.observed.controls.length} visible control(s)${loopRes.observed.activeWindow ? ` in ${loopRes.observed.activeWindow}` : ''}: ${labels}. Tell me which one to click by name.`;
          toolUsed = {
            name: 'observe_screen_context',
            args: { maxSteps: loopRes.maxSteps },
            result: `Highlighted ${loopRes.observed.controls.length} control(s)`,
          };
        } else if (loopRes.observed.hasContext) {
          reply = `${loopRes.observed.summary} ${intent.clarificationPrompt || 'Which control should I target?'}`;
        } else {
          reply = intent.clarificationPrompt || 'Could you clarify which app, target, or action you mean?';
        }
      } else {
        reply = intent.clarificationPrompt || 'Could you clarify which app, target, or action you mean?';
      }
    }
    // Path 2: WEB_RESEARCH (grounded Google Search via Gemini; 8s timeout, honest unavailable if unconfigured/rate-limited)
    else if (intent.intent === 'web_research') {
      writeEvent({ type: 'effort', level: 'hard' });
      writeEvent({ type: 'tool', name: 'web_research', phase: 'start' });
      const researchQuery = intent.researchQuery || lastUser;
      const resResearch = await companion.runWebResearch({
        query: researchQuery,
        language: intent.language,
        timeoutMs: DEFAULT_RESEARCH_TIMEOUT_MS,
        signal: reqAbort.signal,
      });
      writeEvent({ type: 'tool', name: 'web_research', phase: 'end' });
      auditLogger.record({
        userId,
        action: 'web_research',
        category: 'research',
        status: resResearch.source === 'gemini' ? 'ok' : 'error',
        detail: `${resResearch.source}${resResearch.errorCode ? `(${resResearch.errorCode})` : ''}: "${researchQuery.slice(0, 80)}" (${resResearch.sources.length} source(s), ${resResearch.elapsedMs ?? 0}ms)`,
        ip: req.ip,
      });
      writeEvent({
        type: 'sources',
        provider: resResearch.source,
        sources: resResearch.sources.slice(0, 8),
        ...(resResearch.warning ? { warning: resResearch.warning } : {}),
      });
      if (resResearch.source !== 'gemini') {
        writeEvent({
          type: 'status',
          stage: 'failed',
          label: 'Web research unavailable',
          detail: resResearch.warning || resResearch.answer,
        });
      }
      const citations = resResearch.sources.length > 0
        ? `\n\nSources:\n${resResearch.sources.slice(0, 5).map((s, i) => `${i + 1}. ${s.title} — ${s.url}`).join('\n')}`
        : '';
      reply = `${resResearch.answer}${citations}`;
      toolUsed = {
        name: 'web_research',
        args: { query: researchQuery },
        result: `${resResearch.source}${resResearch.errorCode ? `:${resResearch.errorCode}` : ''} (${resResearch.sources.length} source(s))`,
      };
    }
    // Path 3: DEVELOPER_TASK (safe workspace inspection / git status / allowlisted checks)
    else if (intent.intent === 'developer_task') {
      writeEvent({ type: 'effort', level: 'normal' });
      writeEvent({ type: 'tool', name: 'developer_mode', phase: 'start' });
      if (intent.developerAction === 'git_status') {
        const repo = await getRepoStatus(WORKSPACE_ROOT);
        reply = repo.isGitRepo
          ? `Git branch: ${repo.branch}. ${repo.changes.length === 0 ? 'Working tree is clean.' : `${repo.changes.length} changed file(s): ${repo.changes.slice(0, 6).join(', ')}`}`
          : `This cloud workspace is not a Git repository. Top-level entries include: ${repo.topLevelEntries.slice(0, 12).join(', ')}.`;
        toolUsed = { name: 'git_status', args: {}, result: repo.isGitRepo ? `${repo.changes.length} change(s)` : 'not a git repo' };
      } else if (intent.developerAction === 'run_lint' || intent.developerAction === 'run_build' || intent.developerAction === 'run_tests') {
        const checkName =
          intent.developerAction === 'run_lint'
            ? 'lint'
            : intent.developerAction === 'run_build'
              ? 'build'
              : 'test_server';
        reply = `Developer Mode check "${checkName}" is allowlisted and ready. Open Companion → Developer Mode to run it with live output and review any patch diffs before applying.`;
        toolUsed = { name: 'developer_mode', args: { suggestedCheck: checkName }, result: 'ready for approval' };
      } else {
        const repo = await getRepoStatus(WORKSPACE_ROOT);
        reply = `Workspace inspected (${repo.topLevelEntries.length} top-level entries). Open Companion → Developer Mode to browse files safely, run AI code analysis, preview diffs with SHA-256 checks, or trigger allowlisted lint/build/test runs.`;
        toolUsed = { name: 'developer_mode', args: { action: intent.developerAction || 'inspect_repo' }, result: `${repo.topLevelEntries.length} entries` };
      }
      writeEvent({ type: 'tool', name: 'developer_mode', phase: 'end' });
    }
    // Path 4: DESKTOP_ACTION (allowlisted EN / Tamil / Tanglish commands)
    else if (intent.intent === 'desktop_action') {
      const desktopReport = intent.desktopCommand
        ? await companion.executeParsedDesktopCommand(intent.desktopCommand, lastUser, emitStage)
        : await companion.executeVoiceDesktopCommand(lastUser, emitStage);
      if (pendingProposedCommand && intent.desktopCommand) {
        companion.clearPendingProposedAction(convId);
      }
      reply = desktopReport.reply;
      if (desktopReport.parsed) {
        if (desktopReport.executed && typeof desktopReport.parsed.args?.app === 'string') {
          memoryStore.recordFrequentApp(userId, desktopReport.parsed.args.app);
        }
        toolUsed = {
          name: desktopReport.parsed.tool,
          args: desktopReport.parsed.args,
          result: `${desktopReport.finalStage}: ${desktopReport.reply}`,
        };
      }
    }
    // Path 5: MULTI_STEP_TASK (desktop + screen + research + AI)
    else if (intent.intent === 'mixed_task') {
      const planSteps = intent.planSteps || [];
      writeEvent({ type: 'effort', level: 'hard' });
      writeEvent({
        type: 'status',
        stage: 'plan_ready',
        label: `Planned ${planSteps.length} step(s)`,
        detail: planSteps.map((s, idx) => `${idx + 1}. ${s.description}`).join(' | '),
      });

      const needsAiFollowUp = planSteps.some((s) => s.kind === 'ai' || s.kind === 'screen');
      if (intent.researchQuery) {
        const resResearch = await companion.runWebResearch({
          query: intent.researchQuery,
          language: intent.language,
          timeoutMs: DEFAULT_RESEARCH_TIMEOUT_MS,
          signal: reqAbort.signal,
        });
        auditLogger.record({
          userId,
          action: 'web_research',
          category: 'research',
          status: resResearch.source === 'gemini' ? 'ok' : 'error',
          detail: `mixed:${resResearch.source}: "${intent.researchQuery.slice(0, 80)}" (${resResearch.sources.length} source(s))`,
          ip: req.ip,
        });
        writeEvent({
          type: 'sources',
          provider: resResearch.source,
          sources: resResearch.sources.slice(0, 8),
          ...(resResearch.warning ? { warning: resResearch.warning } : {}),
        });
        if (resResearch.source !== 'gemini') {
          writeEvent({
            type: 'status',
            stage: 'failed',
            label: 'Web research unavailable',
            detail: resResearch.warning || resResearch.answer,
          });
        }
        reply = `${resResearch.answer}${resResearch.sources.length ? `\n\nSources: ${resResearch.sources.slice(0, 4).map((s) => `${s.title} — ${s.url}`).join(', ')}` : ''}`;
        toolUsed = { name: 'web_research', args: { query: intent.researchQuery }, result: `${resResearch.source} (${resResearch.sources.length} source(s))` };
      } else if (intent.desktopCommand) {
        const desktopReport = await companion.executeParsedDesktopCommand(
          intent.desktopCommand,
          lastUser,
          emitStage,
        );
        reply = desktopReport.reply;
        toolUsed = {
          name: intent.desktopCommand.tool,
          args: intent.desktopCommand.args,
          result: `${desktopReport.finalStage}: ${desktopReport.reply}`,
        };
      } else if (needsAiFollowUp) {
        const screen = companion.getScreenStatus();
        const agentStatus = companion.getLocalAgentStatus();
        const stepLines = planSteps.map((s, idx) => `${idx + 1}. ${s.description}`).join(' ');
        if (!agentStatus.connected && !screen.hasFreshFrame && !screen.hasOcr && !screen.hasAccessibility) {
          reply = `Planned steps: ${stepLines} Host desktop automation and screen capture are currently unavailable because the local Linux agent is disconnected and no browser screen frame has been shared. Pair the agent in Companion → Linux Bridge or share a screen/window first.`;
        } else {
          const outcome = await companion.streamConversation({
            messages: normalizedHistory.length > 0 ? normalizedHistory : [{ role: 'user', content: lastUser }],
            language: intent.language,
            includeScreenContext: screen.geminiVisionAuthorized && (screen.hasOcr || screen.hasAccessibility),
            signal: reqAbort.signal,
            onDelta: (delta) => {
              streamedLive = true;
              reply += delta;
              if (!res.writableEnded) res.write(delta);
            },
          });
          if (!streamedLive && !outcome.interrupted) {
            const p = await companion.getActiveAiProvider();
            reply = `Planned steps: ${stepLines} ${providerStatusNotice(intent.language, p.ollamaBaseUrl)}`;
          }
        }
      }
    }
    // Path 6: SCREEN_UNDERSTANDING (EN / Tamil / Tanglish — triggers live observation when authorized/connected)
    else if (intent.intent === 'screen_understanding') {
      let observed: Awaited<ReturnType<typeof companion.observeScreenContext>> | null = null;
      const agentConnected = companion.isLocalAgentConnected();
      if (agentConnected || screenFrameFromBody) {
        writeEvent({
          type: 'status',
          stage: 'executing_action',
          label: 'Inspecting live screen context',
          detail: 'Reading active window, accessibility tree, and screen text.',
        });
        observed = await companion.observeScreenContext({
          prompt: lastUser,
          language: intent.language,
          imageDataUrl: screenFrameFromBody,
          includeVision: Boolean(screenFrameFromBody) || companion.getScreenStatus().geminiVisionAuthorized,
        });
        if (observed.annotations.length > 0) {
          writeEvent({ type: 'annotations', annotations: observed.annotations });
        }
      }

      const screen = companion.getScreenStatus();
      const hasContext =
        Boolean(observed?.hasContext) || screen.hasFreshFrame || screen.hasOcr || screen.hasAccessibility;
      const canUseAiWithScreen =
        hasContext &&
        (screen.geminiVisionAuthorized || Boolean(screenFrameFromBody) || (agentConnected && (screen.hasOcr || screen.hasAccessibility || Boolean(observed?.activeWindow))));

      if (!screen.geminiVisionAuthorized && !hasContext) {
        reply = agentConnected
          ? 'Screen inspection is paused or no frame has been captured yet, and Gemini Vision is currently disabled. Grant screen permission and trigger a capture in Companion → Screen Awareness to let me read what is on your screen.'
          : 'I cannot see your Linux desktop right now because no screen frame has been shared and the local Linux agent is disconnected. Share a window/screen in Companion → Screen Awareness (with Gemini Vision opt-in if you want cloud analysis), or pair your local Linux agent for AT-SPI and OCR inspection.';
      } else if (canUseAiWithScreen) {
        writeEvent({ type: 'effort', level: 'normal' });
        const contextNote = observed?.visionSummary
          ? `[Live Screen Summary${observed.activeWindow ? ` · ${observed.activeWindow}` : ''}: ${observed.visionSummary}]`
          : observed?.activeWindow
            ? `[Active Window: ${observed.activeWindow}]`
            : '';
        const historyWithScreen = contextNote
          ? [
              ...(normalizedHistory.length > 0 ? normalizedHistory.slice(0, -1) : []),
              { role: 'user' as const, content: `${contextNote}\n\n${lastUser}` },
            ]
          : normalizedHistory.length > 0
            ? normalizedHistory
            : [{ role: 'user' as const, content: lastUser }];

        const outcome = await companion.streamConversation({
          messages: historyWithScreen,
          language: intent.language,
          includeScreenContext: true,
          allowLocalContext: agentConnected || Boolean(screenFrameFromBody),
          activeWindowHint: observed?.activeWindow ?? null,
          signal: reqAbort.signal,
          onDelta: (delta) => {
            streamedLive = true;
            reply += delta;
            if (!res.writableEnded) res.write(delta);
          },
        });
        if (!streamedLive && !outcome.interrupted) {
          if (observed?.visionSummary || observed?.ocrText || observed?.activeWindow) {
            reply = observed.visionSummary || observed.summary;
          } else {
            const p = await companion.getActiveAiProvider();
            reply = `Screen context is available, but ${providerStatusNotice(intent.language, p.ollamaBaseUrl)}`;
          }
        }
      } else if (hasContext && !screen.geminiVisionAuthorized) {
        const preview = screen.hasOcr ? ` Local OCR text is available (${screen.ocrText.length} chars).` : '';
        reply = `A screen capture is present locally, but Gemini Vision is disabled for privacy.${preview} Enable Gemini Vision authorization in Companion → Screen Awareness or switch to local Ollama OCR reasoning.`;
      } else {
        reply = 'A screen frame is authorized, but no OCR text or accessibility tree has been extracted yet. Run Analyze Screen in Companion → Screen Awareness so I can read visible text and controls accurately.';
      }
    }
    // Path 7: NORMAL_CONVERSATION (greetings, status, coding help, general questions)
    else {
      const rememberMatch = lastUser.match(/^(?:please\s+)?remember(?:\s+that)?\s+(.+)$/i);
      if (rememberMatch?.[1]) {
        const note = rememberMatch[1].trim();
        writeEvent({ type: 'effort', level: 'normal' });
        writeEvent({ type: 'tool', name: 'memory_store', phase: 'start' });
        const stored = memoryStore.store({
          userId,
          category: 'projects',
          content: note,
          metadata: { source: 'voice' },
        });
        writeEvent({ type: 'tool', name: 'memory_store', phase: 'end' });
        if (stored.ok) {
          toolUsed = { name: 'memory_store', args: { content: note }, result: `Stored (${stored.total} total)` };
          reply = `Noted. I have saved that to your private memory: ${stored.item?.content}.`;
        } else {
          toolUsed = { name: 'memory_store', args: {}, result: 'Blocked by privacy guard' };
          reply = stored.error || 'Could not save that entry to memory.';
        }
      } else if (/\b(what do you remember|recall|search memory|check memory|my notes)\b/i.test(lower)) {
        writeEvent({ type: 'effort', level: 'normal' });
        writeEvent({ type: 'tool', name: 'memory_search', phase: 'start' });
        const statsMem = memoryStore.getStats(userId);
        const latest = memoryStore.list(userId, { limit: 3 }).map((m) => m.content);
        writeEvent({ type: 'tool', name: 'memory_search', phase: 'end' });
        toolUsed = { name: 'memory_search', args: { query: lastUser }, result: `${latest.length} entries` };
        reply = latest.length > 0
          ? `You have ${statsMem.entries} item(s) in private memory. Most recent: ${latest[0]}`
          : 'Your memory is currently empty. Say "remember" followed by anything you want me to store.';
      } else if (/\b(what time|current time|time is it|what day|today'?s date|what is the date)\b/i.test(lower)) {
        writeEvent({ type: 'tool', name: 'clock', phase: 'start' });
        const now = new Date();
        const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const dateStr = now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
        writeEvent({ type: 'tool', name: 'clock', phase: 'end' });
        toolUsed = { name: 'clock', args: {}, result: `${timeStr} · ${dateStr}` };
        reply = `It is ${timeStr} on ${dateStr}.`;
      } else if (/\b(agents?|managed agents?)\b/i.test(lower) && /\b(list|status|how many|show|active|running)\b/i.test(lower)) {
        writeEvent({ type: 'tool', name: 'managed_agents', phase: 'start' });
        const list = Array.from(managedAgents.values());
        const names = list.map((a) => `${a.name} (${a.status})`).join(', ');
        writeEvent({ type: 'tool', name: 'managed_agents', phase: 'end' });
        toolUsed = { name: 'managed_agents', args: {}, result: `${list.length} agent(s)` };
        reply = list.length > 0
          ? `You have ${list.length} managed agent${list.length === 1 ? '' : 's'}: ${names}.`
          : 'No managed agents are configured yet.';
      } else if (/\b(system status|telemetry|energy|power|diagnostics|status report)\b/i.test(lower)) {
        writeEvent({ type: 'effort', level: 'normal' });
        writeEvent({ type: 'tool', name: 'telemetry', phase: 'start' });
        const ai = await companion.getActiveAiProvider();
        const memStats = memoryStore.getStats(userId);
        writeEvent({ type: 'tool', name: 'telemetry', phase: 'end' });
        const agentNote = companion.isLocalAgentConnected()
          ? 'Local Linux agent is connected.'
          : 'Local Linux agent is disconnected.';
        const aiNote =
          ai.provider === 'gemini'
            ? `AI provider: Gemini (${ai.model}).`
            : ai.provider === 'ollama'
              ? `AI provider: Ollama (${ai.model}).`
              : 'AI provider: unconfigured (set GEMINI_API_KEY or start Ollama).';
        toolUsed = { name: 'telemetry', args: {}, result: `${stats.total_calls} calls, ${ai.provider}` };
        reply = `Systems check complete. ${aiNote} ${agentNote} ${memStats.entries} private memory entries are stored.`;
      } else {
        // Real conversational AI reply via Gemini or Ollama (preserving multi-turn history)
        writeEvent({ type: 'effort', level: lastUser.length > 100 ? 'hard' : 'normal' });
        let autoObserved: Awaited<ReturnType<typeof companion.observeScreenContext>> | null = null;
        if (autoCtx.triggered && (companion.isLocalAgentConnected() || screenFrameFromBody)) {
          autoObserved = await companion.observeScreenContext({
            prompt: lastUser,
            language: intent.language,
            imageDataUrl: screenFrameFromBody,
            includeVision: Boolean(screenFrameFromBody) || companion.getScreenStatus().geminiVisionAuthorized,
          });
          if (autoObserved.annotations.length > 0) {
            writeEvent({ type: 'annotations', annotations: autoObserved.annotations });
          }
        }
        const startedAt = Date.now();
        try {
          const outcome = await companion.streamConversation({
            messages: normalizedHistory.length > 0 ? normalizedHistory : [{ role: 'user', content: lastUser }],
            language: intent.language,
            includeScreenContext: Boolean(autoObserved?.hasContext),
            allowLocalContext: Boolean(autoObserved?.hasContext),
            activeWindowHint: autoObserved?.activeWindow ?? null,
            signal: reqAbort.signal,
            onDelta: (delta) => {
              streamedLive = true;
              reply += delta;
              if (!res.writableEnded) res.write(delta);
            },
          });
          const elapsedMs = Date.now() - startedAt;
          if (streamedLive) {
            console.info(
              `[ultron-reply] provider=${outcome.provider} model=${outcome.model} elapsed=${elapsedMs}ms interrupted=${Boolean(outcome.interrupted)}`,
            );
          }
          if (!streamedLive && !outcome.interrupted) {
            console.warn(
              `[ultron-reply] No live tokens streamed (provider=${outcome.provider}, model=${outcome.model}, elapsed=${elapsedMs}ms); returning fallback reply.`,
            );
            if (/^(hi|hello|hey|good morning|good afternoon|good evening|vanakkam|வணக்கம்)\b/i.test(lastUser)) {
              const p = await companion.getActiveAiProvider();
              reply =
                intent.language === 'ta-IN'
                  ? 'வணக்கம்! நான் தயாராக இருக்கிறேன். என்ன உதவி வேண்டும்?'
                  : intent.language === 'ta-Latn'
                    ? 'Vanakkam! Naan ready-aa irukken. Enna help venum?'
                    : `Hello! I'm ready to chat or help with tasks. Note: live AI generation needs GEMINI_API_KEY or local Ollama (${p.ollamaBaseUrl}).`;
            } else if (/^how are you\b/i.test(lower)) {
              reply = 'Doing well and listening. Ask me a question, or give a desktop command when the Linux agent is paired.';
            } else if (/^what(?:'s|\s+is)\s+happening\b/i.test(lower)) {
              const p = await companion.getActiveAiProvider();
              const agentState = companion.isLocalAgentConnected() ? 'connected' : 'disconnected';
              reply = `Everything is quiet and standing by. Voice pipeline is ready, local Linux agent is ${agentState}, and AI provider is ${p.provider}. What would you like to work on?`;
            } else {
              const activeProjectId = getProjectId(req) ?? 'global';
              const hits = memoryStore.search(userId, lastUser, 2, undefined, activeProjectId);
              if (hits.length > 0 && hits[0].score >= 0.5) {
                reply = `From your private memory (${activeProjectId}): ${hits[0].content}`;
              } else {
                const p = await companion.getActiveAiProvider();
                reply = providerStatusNotice(intent.language, p.ollamaBaseUrl);
              }
            }
          }
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : 'AI provider error';
          console.warn(`[ultron-reply] AI provider error after ${Date.now() - startedAt}ms: ${rawMsg}`);
          if (/429|rate limit|quota|resource_exhausted/i.test(rawMsg)) {
            reply =
              'All available AI providers have hit their current rate/quota limit. Try again shortly, configure NVIDIA_API_KEY_1 / NVIDIA_API_KEY_2 for automatic failover, or start local Ollama.';
          } else {
            const shortMsg = rawMsg.replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim().slice(0, 180);
            reply = `I could not reach the configured AI provider (${shortMsg}). Check GEMINI_API_KEY, NVIDIA_API_KEY_1 / NVIDIA_API_KEY_2, or your local Ollama service.`;
          }
        }
      }
    }

    if (!toolUsed && reply && intent.intent === 'conversation') {
      const proposed = extractProposedActionCommand(reply, lastUser);
      if (proposed) {
        companion.setPendingProposedAction(convId, proposed);
      }
    }

    if (toolUsed) {
      recordUltronAction(toolUsed.name, toolUsed.args, toolUsed.result, 'voice', userId);
    }

    if (lastUser && reply) {
      memoryStore.recordConversationTurn({
        userId,
        projectId: getProjectId(req) ?? 'global',
        userText: lastUser,
        assistantText: reply,
        language: intent.language,
        intent: intent.category,
      });
    }

    auditLogger.record({
      userId,
      action: `intent_${intent.category.toLowerCase()}`,
      category: intent.intent === 'desktop_action' ? 'desktop' : 'chat',
      status: 'ok',
      detail: `${intent.category} (${intent.language})${toolUsed ? ` -> ${toolUsed.name}` : ''}`,
      ip: req.ip,
    });

    const promptTokens = Math.max(8, Math.ceil(lastUser.length / 4));
    const completionTokens = Math.max(8, Math.ceil(reply.length / 4));
    stats.total_calls += 1;
    stats.total_prompt_tokens += promptTokens;
    stats.total_completion_tokens += completionTokens;
    traces.unshift({
      id: uid('trace'),
      query: lastUser.slice(0, 120) || 'Voice command',
      created_at: new Date().toISOString(),
      steps: [
        { step_type: 'intent', duration_ms: 2, data: { intent: intent.intent, category: intent.category, language: intent.language, confidence: intent.confidence } },
        ...(toolUsed ? [{ step_type: 'tool', duration_ms: 40, data: { tool: toolUsed.name, result: toolUsed.result } }] : []),
        { step_type: 'voice_reply', duration_ms: 90, data: { tokens: completionTokens } },
      ],
    });

    if (!streamedLive && !res.writableEnded && !reqAbort.signal.aborted) {
      await streamWords(
        res,
        reply,
        (chunk) => {
          if (!res.writableEnded && !reqAbort.signal.aborted) res.write(chunk);
        },
        reqAbort.signal,
      );
    }
    if (!res.writableEnded) res.end();
  });

  app.post('/v1/ultron/screen/analyze', async (req, res) => {
    const userId = getUserId(req);
    auditLogger.record({
      userId,
      category: 'desktop',
      action: 'screen_analyze',
      status: isGeminiConfigured() ? 'ok' : 'pending',
      detail: isGeminiConfigured() ? 'Screen analysis started' : 'GEMINI_API_KEY unconfigured',
      ip: req.ip,
    });
    if (!isGeminiConfigured()) {
      return res.json({
        text: 'Screen analysis requires GEMINI_API_KEY configured on the server or a connected local vision backend.',
        target: null,
        annotations: [],
        durationMs: DEFAULT_OVERLAY_DURATION_MS,
      });
    }
    try {
      const result = await analyzeScreenFrame({
        imageDataUrl: typeof req.body?.image === 'string' ? req.body.image : undefined,
        prompt: typeof req.body?.prompt === 'string' ? req.body.prompt : undefined,
        language: 'en-IN',
      });
      const firstControl = result.controls[0];
      const annotations = controlsPercentToOverlayAnnotations(result.controls, {
        durationMs: DEFAULT_OVERLAY_DURATION_MS,
      });
      return res.json({
        text: result.summary,
        target: firstControl?.x !== undefined && firstControl?.y !== undefined
          ? { x: firstControl.x, y: firstControl.y, label: firstControl.label }
          : null,
        annotations,
        durationMs: DEFAULT_OVERLAY_DURATION_MS,
      });
    } catch (err) {
      return res.status(502).json({
        text: err instanceof Error ? err.message : 'Screen analysis failed.',
        target: null,
        annotations: [],
        durationMs: DEFAULT_OVERLAY_DURATION_MS,
      });
    }
  });

  app.get('/v1/channels/sendblue/health', (_req, res) => {
    res.json({ channel_connected: false, bridge_wired: false, ready: false });
  });

  // Ultron Ultimate Companion API (Gemini intelligence, safety approvals, local Linux agent bridge)
  app.use('/v1/companion', companion.router);

  // Skydive Mode API (On-Demand Floating Voice Overlay)
  const skydiveRuntime = createSkydiveRouter({
    companion,
    auditLogger,
    getUserId,
    recordUltronAction,
  });
  app.use('/api/skydive', skydiveRuntime.router);

  // Ultron Autonomous Engineering System (bridges via stdin/stdout JSON-RPC to src/ultron/engineering/)
  const engineeringRuntime = createEngineeringRuntime({
    workspaceRoot: WORKSPACE_ROOT,
    getUserId,
    auditLogger,
    memoryStore,
  });
  app.use('/v1/engineering', engineeringRuntime.router);

  const cleanupEngineering = () => {
    engineeringRuntime.bridge.close();
    uaeEngine.stopAllUsers();
    terminalExecutor.cancelAllForUser();
    void companion.triggerGlobalStop('Server shutdown');
  };
  process.once('SIGTERM', cleanupEngineering);
  process.once('SIGINT', cleanupEngineering);

  // Ultron Real-Time Desktop Intelligence Engine (URDIE: WebRTC signaling, 17-verb protocol, safety interlocks)
  const urdieRuntime = createUrdieRuntime({
    getUserId,
    auditLogger,
    getVisualOverlay: (userId) => uaeEngine.getUserOverlay(userId),
    localAgent: {
      isConnected: () => companion.isLocalAgentConnected(),
      executeAction: async (action, mappedCoords) => {
        // Route approved actions through existing companion local-agent bridge (never bypasses safety/allowlist)
        const targetLabel =
          action.verb === 'launch'
            ? `open ${String(action.parameters.app || action.target)}`
            : action.verb === 'spotlight'
              ? 'open activities'
              : action.verb === 'space_left'
                ? 'switch to previous workspace'
                : action.verb === 'space_right'
                  ? 'switch to next workspace'
                  : mappedCoords
                    ? `${action.verb} at ${mappedCoords.physicalX},${mappedCoords.physicalY}`
                    : `${action.verb} ${action.target}`;
        const report = await companion.executeVoiceDesktopCommand(targetLabel);
        return {
          ok: report.executed,
          executed: report.executed,
          simulated: false,
          backend: 'companion-linux-bridge',
          detail: report.reply || `${action.verb} dispatched via companion Linux bridge.`,
        };
      },
      notifyStop: async (reason) => {
        await companion.triggerGlobalStop(reason);
      },
    },
    onEmergencyStop: async (userId, reason) => {
      uaeEngine.stopAll(userId);
      terminalExecutor.cancelAllForUser(userId);
      await companion.triggerGlobalStop(reason);
    },
  });
  app.use('/v1/realtime', urdieRuntime.router);

  // Unified Voice OS API routers (single shared UVIB, UAE, RRS, PRHV instances)
  app.use('/v1/uae', createUaeRouter({ engine: uaeEngine, registry: toolRegistry, getUserId }));
  app.use('/v1/reliability', createReliabilityRouter({ reliability: reliabilityEngine, uaeEngine, getUserId }));
  app.use('/v1/readiness', createReadinessRouter({ readiness: readinessEngine, getUserId }));
  app.use('/v1/voice', createVoiceBridgeRouter({ bridge: voiceBridge, getUserId }));

  // Phone Companion Bridge (mobile remote over LAN/Tailscale; mutating APIs strictly behind authManager.middleware)
  const fetchLocalAgentJson = async (agentPath: string, method: 'GET' | 'POST' = 'GET', body?: unknown) => {
    const agentHost = process.env.ULTRON_AGENT_HOST || '127.0.0.1';
    const agentPort = Number(process.env.ULTRON_AGENT_PORT || 47821);
    const token = process.env.ULTRON_AGENT_TOKEN || '';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    try {
      const resp = await fetch(`http://${agentHost}:${agentPort}${agentPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(3000),
      });
      const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: resp.ok, status: resp.status, ...json };
    } catch {
      return { ok: false, status: 503, error: 'Local agent unreachable.' };
    }
  };

  app.use(
    '/companion',
    createPhoneCompanionRouter({
      authMiddleware: authManager.middleware,
      getUserId,
      getWorkersStatus: () => fetchLocalAgentJson('/v1/workers/status'),
      getWorkersEvents: () => fetchLocalAgentJson('/v1/workers/events'),
      listPendingApprovals: (userId) => {
        const uaePending = uaeEngine
          .listTasks(userId, 100)
          .flatMap((t) =>
            t.pendingApprovals
              .filter((a) => a.status === 'pending' && a.userId === userId)
              .map((a) => ({
                id: a.id,
                taskId: t.taskId,
                toolId: a.toolId,
                reason: a.reason,
                status: a.status,
                createdAt: a.createdAt,
              })),
          );
        const legacy = pendingApprovals
          .filter((a) => typeof a.userId === 'string' && a.userId === userId && a.status === 'pending')
          .map((a) => ({
            id: String(a.id || ''),
            toolId: typeof a.tool === 'string' ? a.tool : undefined,
            reason: typeof a.reason === 'string' ? a.reason : undefined,
            status: String(a.status || 'pending'),
          }));
        return [...uaePending, ...legacy];
      },
      decideApproval: (userId, approvalId, decision) => {
        for (const task of uaeEngine.listTasks(userId, 100)) {
          const match = task.pendingApprovals.find((a) => a.id === approvalId && a.userId === userId);
          if (match) {
            const out = uaeEngine.decideApproval({ taskId: task.taskId, approvalId, userId, decision });
            return {
              ok: out.ok,
              status: out.status,
              approved: decision === 'approve' && out.ok,
              denied: decision === 'reject' && out.ok,
              error: out.error,
            };
          }
        }
        const entry = pendingApprovals.find(
          (a) => String(a.id || '') === approvalId && typeof a.userId === 'string' && a.userId === userId,
        );
        if (entry) {
          if (entry.status !== 'pending') {
            return { ok: false, status: 409, error: 'Approval is no longer pending.' };
          }
          entry.status = decision === 'approve' ? 'approved' : 'rejected';
          return { ok: true, status: 200, approved: decision === 'approve', denied: decision === 'reject' };
        }
        return { ok: false, status: 404, error: 'Pending approval not found for this user.' };
      },
      runRoutine: async (_userId, routineName) => {
        const res = (await fetchLocalAgentJson('/v1/routines/run', 'POST', { name: routineName })) as {
          ok: boolean;
          status?: number;
          error?: string;
        };
        return {
          ok: Boolean(res.ok),
          status: res.status || (res.ok ? 200 : 503),
          detail: res.ok ? `Routine '${routineName}' finished.` : res.error || 'Routine failed.',
        };
      },
      stopAll: async (userId) => {
        uaeEngine.stopAll(userId);
        terminalExecutor.cancelAllForUser(userId);
        await companion.triggerGlobalStop('Phone Companion Stop All');
        return { ok: true, detail: 'Stop All triggered.' };
      },
    }),
  );

  // Lightweight deterministic multi-agent coordinator (Desktop delegates to shared UAE; Vision/Research/Engineering/Security/Memory coordinate read/context steps)
  const orchestrator = new MultiAgentOrchestrator({
    auditLogger,
    handlers: {
      desktop: async (step, ctx) => {
        if (ctx.signal.aborted) return { ok: false, status: 'cancelled', summary: 'Cancelled.' };
        const created = uaeEngine.createTask({
          userId: ctx.userId,
          projectId: ctx.projectId,
          goal: step.label,
          source: 'api',
          autoStart: false,
        });
        if (!created.ok) {
          return {
            ok: false,
            status: 'failed',
            summary: created.error || 'Unable to create UAE task for desktop step.',
            data: created,
          };
        }
        const taskId = created.task.taskId;
        const onAbort = () => {
          uaeEngine.stopTask(taskId, ctx.userId);
        };
        ctx.signal.addEventListener('abort', onAbort, { once: true });
        try {
          const finished = await uaeEngine.runTask(taskId, ctx.userId);
          if (!finished) {
            return { ok: false, status: 'failed', summary: 'UAE task could not be retrieved.' };
          }
          if (ctx.signal.aborted || finished.status === 'cancelled') {
            return { ok: false, status: 'cancelled', summary: finished.summary || 'Cancelled.', data: finished };
          }
          if (finished.status === 'awaiting_approval') {
            return {
              ok: false,
              status: 'blocked',
              summary: finished.summary || 'Explicit approval required before executing desktop step.',
              data: finished,
            };
          }
          if (finished.status === 'completed') {
            return { ok: true, status: 'completed', summary: finished.summary || 'Desktop task completed.', data: finished };
          }
          return { ok: false, status: 'failed', summary: finished.summary || 'Desktop task failed.', data: finished };
        } finally {
          ctx.signal.removeEventListener('abort', onAbort);
        }
      },
      vision: async (step, ctx) => {
        if (ctx.signal.aborted) return { ok: false, status: 'cancelled', summary: 'Cancelled.' };
        const screen = companion.getScreenStatus();
        if (!screen.hasFreshFrame && !screen.hasOcr && !screen.hasAccessibility) {
          return {
            ok: false,
            status: 'failed',
            summary: 'No authorized screen frame or OCR context available yet.',
          };
        }
        return {
          ok: true,
          status: 'completed',
          summary: `Screen context ready for: ${String(step.input?.prompt || step.label).slice(0, 80)}`,
          data: screen,
        };
      },
      research: async (step, ctx) => {
        const resResearch = await companion.runWebResearch({
          query: String(step.input?.query || step.label),
          language: 'en-IN',
          timeoutMs: DEFAULT_RESEARCH_TIMEOUT_MS,
          signal: ctx.signal,
        });
        return {
          ok: resResearch.source === 'gemini',
          status: ctx.signal.aborted
            ? 'cancelled'
            : resResearch.source === 'gemini'
              ? 'completed'
              : 'failed',
          summary: resResearch.answer.slice(0, 240),
          data: resResearch,
        };
      },
      engineering: async (step, ctx) => {
        if (ctx.signal.aborted) return { ok: false, status: 'cancelled', summary: 'Cancelled.' };
        const repo = await getRepoStatus(WORKSPACE_ROOT);
        return {
          ok: true,
          status: 'completed',
          summary: repo.isGitRepo
            ? `Git branch ${repo.branch} (${repo.changes.length} change(s)).`
            : `Workspace ready (${repo.topLevelEntries.length} top-level entries).`,
          data: repo,
        };
      },
      security: async (_step, ctx) => {
        if (ctx.signal.aborted) return { ok: false, status: 'cancelled', summary: 'Cancelled.' };
        const entries = auditLogger.list({ userId: ctx.userId, limit: 10 });
        return {
          ok: true,
          status: 'completed',
          summary: `Security audit snapshot: ${entries.length} recent audit event(s) checked.`,
          data: { recentAuditCount: entries.length },
        };
      },
      memory: async (step, ctx) => {
        if (ctx.signal.aborted) return { ok: false, status: 'cancelled', summary: 'Cancelled.' };
        const mode = String(step.input?.mode || 'search');
        const text = String(step.input?.text || step.label);
        if (mode === 'store') {
          const saved = memoryStore.store({
            userId: ctx.userId,
            projectId: ctx.projectId,
            category: 'projects',
            content: text,
          });
          return {
            ok: saved.ok,
            status: saved.ok ? 'completed' : 'failed',
            summary: saved.ok ? `Saved memory to project "${ctx.projectId}".` : (saved.error || 'Memory rejected.'),
            data: saved,
          };
        }
        const hits = memoryStore.search(ctx.userId, text, 5, undefined, ctx.projectId);
        return {
          ok: true,
          status: 'completed',
          summary: `Found ${hits.length} memory item(s) in project "${ctx.projectId}".`,
          data: hits,
        };
      },
    },
  });

  app.post('/v1/orchestrator/run', async (req, res) => {
    const userId = getUserId(req);
    const projectId = getProjectId(req) ?? 'global';
    const requestText = String(req.body?.request || req.body?.goal || '').trim();
    if (!requestText) {
      return res.status(400).json({ ok: false, error: 'request is required.' });
    }
    const stream = Boolean(req.body?.stream);
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    const plan = planMultiAgentTask(requestText, { projectId });
    const emitEvent = (ev: OrchestratorEvent) => {
      if (stream && !res.writableEnded) {
        res.write(`\x1e${JSON.stringify(ev)}\n`);
      }
    };

    if (stream) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.flushHeaders?.();
    }

    const result = await orchestrator.execute({
      plan,
      userId,
      signal: ac.signal,
      onEvent: emitEvent,
    });

    if (stream) {
      if (!res.writableEnded) {
        res.write(`${result.summary}\n`);
        res.end();
      }
      return;
    }
    return res.json(result);
  });

  // Direct download for the verified Ubuntu migration release archives (zero user-controlled path input)
  const migrationArchivePath = path.resolve(
    WORKSPACE_ROOT,
    'ubuntu_migration_package',
    'ultron-ubuntu-migration-package.tar.gz',
  );
  app.get('/downloads/ultron-ubuntu-migration-package.tar.gz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/gzip');
    res.download(migrationArchivePath, 'ultron-ubuntu-migration-package.tar.gz', (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({ detail: 'Migration archive not found' });
      }
    });
  });

  const finalReleaseArchivePath = path.resolve(
    WORKSPACE_ROOT,
    'ultron-final-ubuntu-release.tar.gz',
  );
  app.get('/downloads/ultron-final-ubuntu-release.tar.gz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/gzip');
    res.download(finalReleaseArchivePath, 'ultron-final-ubuntu-release.tar.gz', (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({ detail: 'Final release archive not found' });
      }
    });
  });

  const autonomousReleaseArchivePath = path.resolve(
    WORKSPACE_ROOT,
    'ultron-autonomous-engineering-ubuntu-release.tar.gz',
  );
  app.get('/downloads/ultron-autonomous-engineering-ubuntu-release.tar.gz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/gzip');
    res.download(
      autonomousReleaseArchivePath,
      'ultron-autonomous-engineering-ubuntu-release.tar.gz',
      (err) => {
        if (err && !res.headersSent) {
          res.status(404).json({ detail: 'Autonomous engineering release archive not found' });
        }
      },
    );
  });

  const nvidiaVerifiedArchivePath = path.resolve(
    WORKSPACE_ROOT,
    'ubuntu_nvidia_migration_verified',
    'ultron-nvidia-provider-migration-verified.tar.gz',
  );
  app.get('/downloads/ultron-nvidia-provider-migration-verified.tar.gz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/gzip');
    res.download(
      nvidiaVerifiedArchivePath,
      'ultron-nvidia-provider-migration-verified.tar.gz',
      (err) => {
        if (err && !res.headersSent) {
          res.status(404).json({ detail: 'Verified NVIDIA migration archive not found' });
        }
      },
    );
  });

  const nvidiaVerifiedShaPath = path.resolve(
    WORKSPACE_ROOT,
    'ubuntu_nvidia_migration_verified',
    'ultron-nvidia-provider-migration-verified.tar.gz.sha256',
  );
  app.get('/downloads/ultron-nvidia-provider-migration-verified.tar.gz.sha256', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/plain');
    res.download(
      nvidiaVerifiedShaPath,
      'ultron-nvidia-provider-migration-verified.tar.gz.sha256',
      (err) => {
        if (err && !res.headersSent) {
          res.status(404).json({ detail: 'Checksum file not found' });
        }
      },
    );
  });

  const nvidiaAuditReportPath = path.resolve(
    WORKSPACE_ROOT,
    'NVIDIA_MIGRATION_FINAL_AUDIT.md',
  );
  app.get('/downloads/NVIDIA_MIGRATION_FINAL_AUDIT.md', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/markdown');
    res.download(nvidiaAuditReportPath, 'NVIDIA_MIGRATION_FINAL_AUDIT.md', (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({ detail: 'Audit report not found' });
      }
    });
  });

  const nvidiaV2ArchivePath = path.resolve(
    WORKSPACE_ROOT,
    'ubuntu_nvidia_migration_v2',
    'ultron-nvidia-provider-migration-v2.tar.gz',
  );
  app.get('/downloads/ultron-nvidia-provider-migration-v2.tar.gz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/gzip');
    res.download(
      nvidiaV2ArchivePath,
      'ultron-nvidia-provider-migration-v2.tar.gz',
      (err) => {
        if (err && !res.headersSent) {
          res.status(404).json({ detail: 'NVIDIA migration v2 archive not found' });
        }
      },
    );
  });

  const nvidiaV2ShaPath = path.resolve(
    WORKSPACE_ROOT,
    'ubuntu_nvidia_migration_v2',
    'ultron-nvidia-provider-migration-v2.tar.gz.sha256',
  );
  app.get('/downloads/ultron-nvidia-provider-migration-v2.tar.gz.sha256', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/plain');
    res.download(
      nvidiaV2ShaPath,
      'ultron-nvidia-provider-migration-v2.tar.gz.sha256',
      (err) => {
        if (err && !res.headersSent) {
          res.status(404).json({ detail: 'v2 checksum file not found' });
        }
      },
    );
  });

  const nvidiaV2AuditPath = path.resolve(
    WORKSPACE_ROOT,
    'NVIDIA_MIGRATION_V2_AUDIT.md',
  );
  app.get('/downloads/NVIDIA_MIGRATION_V2_AUDIT.md', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/markdown');
    res.download(nvidiaV2AuditPath, 'NVIDIA_MIGRATION_V2_AUDIT.md', (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({ detail: 'v2 audit report not found' });
      }
    });
  });

  const nvidiaV3ArchivePath = path.resolve(
    WORKSPACE_ROOT,
    'ubuntu_nvidia_migration_v3',
    'ultron-nvidia-provider-migration-v3.tar.gz',
  );
  app.get('/downloads/ultron-nvidia-provider-migration-v3.tar.gz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/gzip');
    res.download(
      nvidiaV3ArchivePath,
      'ultron-nvidia-provider-migration-v3.tar.gz',
      (err) => {
        if (err && !res.headersSent) {
          res.status(404).json({ detail: 'NVIDIA migration v3 archive not found' });
        }
      },
    );
  });

  const nvidiaV3ShaPath = path.resolve(
    WORKSPACE_ROOT,
    'ubuntu_nvidia_migration_v3',
    'ultron-nvidia-provider-migration-v3.tar.gz.sha256',
  );
  app.get('/downloads/ultron-nvidia-provider-migration-v3.tar.gz.sha256', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/plain');
    res.download(
      nvidiaV3ShaPath,
      'ultron-nvidia-provider-migration-v3.tar.gz.sha256',
      (err) => {
        if (err && !res.headersSent) {
          res.status(404).json({ detail: 'v3 checksum file not found' });
        }
      },
    );
  });

  const nvidiaV3AuditPath = path.resolve(
    WORKSPACE_ROOT,
    'NVIDIA_MIGRATION_V3_AUDIT.md',
  );
  app.get('/downloads/NVIDIA_MIGRATION_V3_AUDIT.md', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/markdown');
    res.download(nvidiaV3AuditPath, 'NVIDIA_MIGRATION_V3_AUDIT.md', (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({ detail: 'v3 audit report not found' });
      }
    });
  });

  const resolveUserId = getUserId;

  app.get('/v1/permissions', (req: Request, res: Response) => {
    res.json(permissionManager.getPermissions(resolveUserId(req)));
  });

  const handleSetScope = (req: Request, res: Response) => {
    const userId = resolveUserId(req);
    const scope = String(req.params.scope || '') as PermissionScope;
    const result = permissionManager.setScope(userId, scope, {
      enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : undefined,
      maxLevel: typeof req.body?.maxLevel === 'string' ? req.body.maxLevel : undefined,
    });
    if (!result.ok) {
      return res.status(400).json({ ok: false, error: result.error });
    }
    auditLogger.record({
      userId,
      category: 'security',
      action: 'permission_scope_update',
      status: 'ok',
      detail: `Updated scope ${scope} (enabled=${result.scope?.enabled}, maxLevel=${result.scope?.maxLevel})`,
      ip: req.ip,
    });
    return res.json(result);
  };
  app.post('/v1/permissions/revoke-all', (req: Request, res: Response) => {
    const userId = resolveUserId(req);
    const result = permissionManager.revokeAll(userId);
    auditLogger.record({
      userId,
      category: 'security',
      action: 'permissions_revoke_all',
      status: 'ok',
      detail: 'Revoked all runtime permission scopes.',
      ip: req.ip,
    });
    return res.json(result);
  });

  app.put('/v1/permissions/:scope', handleSetScope);
  app.post('/v1/permissions/:scope', handleSetScope);

  app.get('/v1/capabilities/registry', (req: Request, res: Response) => {
    const userId = resolveUserId(req);
    const perms = permissionManager.getPermissions(userId);
    res.json({
      capabilities: permissionManager.getCapabilityRegistry(),
      scopes: perms.scopes,
      levels: perms.levels,
    });
  });

  // Fallback for any other unmatched API routes so they return JSON instead of SPA HTML
  app.use('/v1', (_req, res) => {
    res.status(501).json({ detail: 'Endpoint not yet migrated to the Node.js bridge' });
  });
  app.use('/api', (_req, res) => {
    res.status(501).json({ detail: 'Endpoint not yet migrated to the Node.js bridge' });
  });

  // Frontend serving (Vite dev middleware in dev, static dist in production)
  if (!IS_PROD) {
    const frontendRequire = createRequire(path.join(FRONTEND_ROOT, 'package.json'));
    const viteEntryUrl = pathToFileURL(frontendRequire.resolve('vite')).href;
    const { createServer: createViteServer } = await import(viteEntryUrl);
    const vite = await createViteServer({
      root: FRONTEND_ROOT,
      configFile: path.resolve(FRONTEND_ROOT, 'vite.config.ts'),
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(FRONTEND_DIST));
    app.use((_req, res) => {
      res.sendFile(path.join(FRONTEND_DIST, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`Ultron web server listening on http://${HOST}:${PORT} (${IS_PROD ? 'production' : 'dev'})`);
    const lanUrl = getLanCompanionUrl(PORT);
    if (lanUrl) {
      console.log(`Phone Companion remote: ${lanUrl}`);
    }
  });
}

startServer().catch((err) => {
  console.error('Failed to start Ultron server:', err);
  process.exit(1);
});
