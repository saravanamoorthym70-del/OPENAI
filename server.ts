import path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import express, { type Request, type Response } from 'express';

const PORT = 3000;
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

const memoryEntries: MemoryEntry[] = [
  {
    id: 'mem_welcome',
    content: 'Ultron is running in AI Studio web mode with an in-memory Node.js API bridge.',
    metadata: { source: 'system' },
    created_at: nowSec(),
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
let sentinelLook: 'orb' | 'humanoid' = 'orb';
let interruptGeneration = 0;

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
    return 'Ultron is online. Ask a question, toggle Deep Research, or configure a remote OpenJarvis server URL in Settings.';
  }
  if (/^(hi|hello|hey|greetings)\b/.test(lower)) {
    return `Hello! Ultron is running in web preview mode with model \`${model}\`. You can explore Chat, Deep Research, Dashboard telemetry, Managed Agents, Data Sources, and the Sentinel Voice HUD — or point Settings → API URL at your own live \`ultron serve\` backend.`;
  }
  const matchingMemories = memoryEntries.filter((entry) =>
    entry.content.toLowerCase().includes(lower.slice(0, 24)),
  );
  const memoryNote = matchingMemories.length > 0
    ? `\n\nMatched ${matchingMemories.length} entry from in-memory knowledge store:\n> ${matchingMemories[0].content}`
    : '';
  return `**[Ultron Web Preview · \`${model}\`]**\n\nReceived your prompt: "${trimmed.slice(0, 240)}"\n\nThe Python/Rust on-device inference daemon (\`ultron serve\` + Ollama) is mocked by this Node.js API bridge in AI Studio so the full interface runs smoothly. To connect live local or cloud inference, configure your server endpoint in **Settings → API URL**.${memoryNote}`;
}

async function streamWords(res: Response, text: string, writeChunk: (delta: string) => void) {
  const words = text.split(/(\s+)/);
  for (const part of words) {
    if (!part) continue;
    writeChunk(part);
    await new Promise((r) => setTimeout(r, 12));
  }
}

// ---------------------------------------------------------------------------
// Express App
// ---------------------------------------------------------------------------

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Health
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', runtime: 'node-bridge', version: '1.0.1' });
  });

  // Models & Info
  app.get('/v1/models', (_req, res) => {
    res.json({ object: 'list', data: models });
  });

  app.get('/v1/recommended-model', (_req, res) => {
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
      model: models[0]?.id ?? 'qwen3:8b',
      agent: 'ultron',
      engine: 'node-bridge',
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
    const model = String(req.body?.model || models[0]?.id || 'qwen3:8b');
    const messages: Array<{ role: string; content: string }> = Array.isArray(req.body?.messages)
      ? req.body.messages
      : [];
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

  // Deep Research SSE
  app.post('/api/research', async (req, res) => {
    const query = String(req.body?.query || '').trim();
    const model = String(req.body?.model || models[0]?.id || 'qwen3:8b');

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const send = (payload: Record<string, unknown>) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    send({ type: 'search_call', arguments: { query: query || 'knowledge base overview' } });
    send({ type: 'system_metrics', power_w: 24.3, energy_j: 4.2, duration_s: 0.4 });
    await new Promise((r) => setTimeout(r, 150));

    const hits = memoryEntries.filter((e) =>
      !query || e.content.toLowerCase().includes(query.toLowerCase().split(/\s+/)[0] || ''),
    );
    const sources = (hits.length > 0 ? hits : memoryEntries).slice(0, 3).map((entry, i) => ({
      ref: i + 1,
      title: String(entry.metadata?.title || entry.metadata?.source || `Memory #${i + 1}`),
      date: new Date(entry.created_at * 1000).toISOString().slice(0, 10),
    }));

    send({
      type: 'search_result',
      num_hits: sources.length,
      top_titles: sources.map((s) => s.title),
      sources,
    });

    const synthesis = `### Deep Research Summary (${model})\n\nAnalyzed **${sources.length}** indexed source(s) for: *${query || 'general query'}* [1].\n\n- **Environment**: Running with the built-in Node.js API bridge in AI Studio.\n- **Next step**: Add notes under **Data Sources → Upload / Paste** or connect a live \`ultron serve\` backend in **Settings** to search across external connectors.`;

    await streamWords(res, synthesis, (text) => {
      send({ type: 'synthesis', text });
    });

    send({ type: 'system_metrics', power_w: 19.1, energy_j: 8.6, duration_s: 1.1 });
    send({
      type: 'done',
      usage: { prompt_tokens: 84, completion_tokens: 68, total_tokens: 152 },
    });
    res.write('data: [DONE]\n\n');
    res.end();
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
    const text = String(req.body?.content || req.body?.text || '').trim();
    const title = String(req.body?.title || 'Pasted document');
    if (text) {
      memoryEntries.unshift({
        id: uid('mem'),
        content: text,
        metadata: { title, source: 'upload' },
        created_at: nowSec(),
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

  // Memory
  app.get('/v1/memory/stats', (_req, res) => {
    res.json({ entries: memoryEntries.length, backend: 'in-memory' });
  });

  app.get('/v1/memory/config', (_req, res) => {
    res.json({
      backend: 'in-memory',
      available: true,
      detail: null,
      context_from_memory: true,
      context_top_k: 5,
      context_min_score: 0.25,
      context_max_tokens: 1500,
    });
  });

  app.post('/v1/memory/search', (req, res) => {
    const query = String(req.body?.query || '').toLowerCase();
    const topK = Number(req.body?.top_k) || 5;
    const results = memoryEntries
      .filter((e) => !query || e.content.toLowerCase().includes(query))
      .slice(0, topK)
      .map((e) => ({ content: e.content, score: 0.92, metadata: e.metadata }));
    res.json({ results });
  });

  app.post('/v1/memory/store', (req, res) => {
    const content = String(req.body?.content || '').trim();
    if (!content) return res.status(400).json({ detail: 'Content is required' });
    memoryEntries.unshift({
      id: uid('mem'),
      content,
      metadata: (req.body?.metadata && typeof req.body.metadata === 'object') ? req.body.metadata : {},
      created_at: nowSec(),
    });
    res.json({ stored: true, entries: memoryEntries.length });
  });

  app.post('/v1/memory/index', (_req, res) => {
    res.json({ chunks_indexed: 0, note: 'Local filesystem indexing requires the desktop/Python daemon.' });
  });

  // Approvals
  app.get('/v1/approvals/pending', (_req, res) => {
    res.json({ actions: pendingApprovals });
  });

  app.post('/v1/approvals/:id/approve', (_req, res) => res.json({ approved: true }));
  app.post('/v1/approvals/:id/deny', (_req, res) => res.json({ denied: true }));

  // Speech & Ultron HUD endpoints
  app.get('/v1/speech/health', (_req, res) => {
    res.json({ available: false, backend: 'browser', reason: 'Use browser speech recognition in web preview' });
  });

  app.get('/v1/speech/tts/health', (_req, res) => {
    res.json({ available: false, backend: 'browser', reason: 'Use browser speech synthesis in web preview' });
  });

  app.get('/v1/ultron/presence', (_req, res) => {
    res.json({ look: sentinelLook, sentinel: sentinelLook === 'humanoid' });
  });

  app.post('/v1/ultron/sentinel', (req, res) => {
    sentinelLook = req.query.on === 'true' ? 'humanoid' : 'orb';
    res.json({ look: sentinelLook, sentinel: sentinelLook === 'humanoid' });
  });

  app.get('/v1/ultron/actions', (_req, res) => {
    res.json({ actions: [] });
  });

  app.get('/v1/ultron/bugbounty', (_req, res) => {
    res.json({ active: null, in_scope: [], counts: {}, findings: [] });
  });

  app.get('/v1/ultron/provider-status', (_req, res) => {
    res.json({
      cloud: { name: 'Web Bridge', model: models[0]?.id ?? 'qwen3:8b', available: true },
      local: {
        name: 'Ollama (Stub)',
        available: true,
        models: models.map((m) => m.id),
        configured_model: models[0]?.id ?? 'qwen3:8b',
        model_ready: true,
      },
    });
  });

  app.get('/v1/ultron/interrupt-state', (_req, res) => {
    res.json({ generation: interruptGeneration });
  });

  app.post('/v1/ultron/interrupt', (_req, res) => {
    interruptGeneration += 1;
    res.json({ ok: true, generation: interruptGeneration });
  });

  app.get('/v1/ultron/events', (_req, res) => {
    res.json({ look: sentinelLook, events: [] });
  });

  app.post('/v1/ultron/reply/stream', async (req, res) => {
    const messages: Array<{ role: string; content: string }> = Array.isArray(req.body?.messages)
      ? req.body.messages
      : [];
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
    const reply = `Ultron online. I heard: ${lastUser || 'standing by'}. Web preview bridge is active.`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.flushHeaders?.();
    await streamWords(res, reply, (chunk) => res.write(chunk));
    res.end();
  });

  app.post('/v1/ultron/screen/analyze', (_req, res) => {
    res.json({ text: 'Screen analysis requires a connected vision model backend.', target: null });
  });

  app.get('/v1/channels/sendblue/health', (_req, res) => {
    res.json({ channel_connected: false, bridge_wired: false, ready: false });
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

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Ultron web server listening on http://0.0.0.0:${PORT} (${IS_PROD ? 'production' : 'dev'})`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Ultron server:', err);
  process.exit(1);
});
