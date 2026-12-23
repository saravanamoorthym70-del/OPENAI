import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import {
  ALLOWLISTED_TOOLS,
  ApprovalStore,
  classifyActionRiskTier,
  redactSecrets,
  validateLoopbackAgentUrl,
  validateToolArguments,
  type RiskLevel,
} from "./safety.ts";
import {
  DEFAULT_RESEARCH_TIMEOUT_MS,
  analyzeScreenFrame,
  checkOllamaStatus,
  checkOmniRouteStatus,
  getActiveGeminiTextModel,
  isGeminiConfigured,
  planCompanionTask,
  runGroundedWebResearch,
  streamCompanionReply,
  streamOllamaReply,
  streamOmniRouteReply,
  synthesizeGeminiSpeech,
  transcribeGeminiAudio,
  type CompanionChatMessage,
  type CompanionLanguage,
  type WebResearchResult,
} from "./gemini.ts";
import {
  isNvidiaConfigured,
  getNvidiaStatus,
  streamNvidiaChat,
} from "./nvidia.ts";
import {
  DesktopSessionManager,
  buildDeterministicDesktopSteps,
  resolveSemanticElement,
  type AccessibilityNode,
  type LiveTaskStep,
  type SemanticElementCandidate,
} from "./desktopEngine.ts";
import {
  parseDesktopVoiceCommand,
  parseReliabilityVoiceCommand,
  parseVoiceApprovalDecision,
  parseVoiceControlCommand,
  type ExecutionStage,
  type ParsedDesktopVoiceCommand,
  type VoiceApprovalDecision,
} from "./voiceCommandRouter.ts";
import { extractProposedActionCommand, type DetectedLanguage } from "./intentRouter.ts";
import type { VoiceIntelligenceBridge } from "./voiceIntelligenceBridge.ts";
import {
  controlsPercentToOverlayAnnotations,
  DEFAULT_OVERLAY_DURATION_MS,
  type OverlayAnnotation,
} from "../frontend/src/lib/overlayAnnotations.ts";

export interface VoiceCommandStageEvent {
  stage: ExecutionStage;
  label: string;
  detail?: string;
  tool?: string;
  args?: Record<string, unknown>;
}

export interface VoiceCommandExecutionReport {
  matched: boolean;
  parsed?: ParsedDesktopVoiceCommand;
  finalStage: ExecutionStage;
  ok: boolean;
  executed: boolean;
  verified: boolean;
  reply: string;
  stages: VoiceCommandStageEvent[];
  approvalId?: string;
  result?: Record<string, unknown>;
}

export interface CompanionRuntime {
  router: Router;
  isLocalAgentConnected: () => boolean;
  getLocalAgentStatus: () => {
    connected: boolean;
    url: string | null;
    platform: string | null;
    desktopSession: string | null;
    persisted: boolean;
  };
  getScreenStatus: () => {
    permissionGranted: boolean;
    geminiVisionAuthorized: boolean;
    hasFreshFrame: boolean;
    hasOcr: boolean;
    hasAccessibility: boolean;
    ocrText: string;
    accessibilitySummary: string;
    activeWindow?: string;
    screenWidth?: number;
    screenHeight?: number;
    normalizedBounds: { minX: number; minY: number; maxX: number; maxY: number };
    clipboardPreview?: string | null;
  };
  syncClipboard: (text: string | null) => void;
  executeDesktopToolDirect: (
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: boolean; executed: boolean; verified: boolean; detail: string; data?: unknown; disconnected?: boolean }>;
  getActiveAiProvider: () => Promise<{
    provider: "gemini" | "nvidia" | "omniroute" | "ollama" | "unconfigured";
    activeProvider: string;
    model: string;
    activeKeySlot?: "primary" | "secondary" | "none";
    ollamaReachable: boolean;
    ollamaBaseUrl: string;
  }>;
  streamConversation: (params: {
    messages: CompanionChatMessage[];
    language: CompanionLanguage;
    includeScreenContext?: boolean;
    allowLocalContext?: boolean;
    activeWindowHint?: string | null;
    screenContext?: string;
    signal?: AbortSignal;
    onDelta: (delta: string) => void;
  }) => Promise<{ provider: "gemini" | "nvidia" | "omniroute" | "ollama" | "unconfigured"; model: string; interrupted?: boolean }>;
  executeVoiceDesktopCommand: (
    rawText: string,
    onStage?: (ev: VoiceCommandStageEvent) => void,
  ) => Promise<VoiceCommandExecutionReport>;
  executeParsedDesktopCommand: (
    parsed: ParsedDesktopVoiceCommand,
    rawText?: string,
    onStage?: (ev: VoiceCommandStageEvent) => void,
  ) => Promise<VoiceCommandExecutionReport>;
  setPendingProposedAction: (conversationId: string, command: ParsedDesktopVoiceCommand | null) => void;
  getPendingProposedAction: (conversationId?: string) => ParsedDesktopVoiceCommand | null;
  clearPendingProposedAction: (conversationId?: string) => void;
  resolvePendingApprovalByVoice: (
    rawText: string,
    onStage?: (ev: VoiceCommandStageEvent) => void,
    context?: {
      conversationId?: string;
      previousAssistantMessage?: string;
      previousUserMessage?: string;
    },
  ) => Promise<VoiceApprovalResolutionReport>;
  runWebResearch: (params: {
    query: string;
    language: CompanionLanguage;
    timeoutMs?: number;
    signal?: AbortSignal;
  }) => Promise<WebResearchResult>;
  getWakeWordStatus: () => Promise<Record<string, unknown>>;
  observeScreenContext: (params: {
    prompt: string;
    language?: CompanionLanguage;
    imageDataUrl?: string;
    includeVision?: boolean;
    generation?: number;
  }) => Promise<ObserveScreenContextResult>;
  runAutonomousScreenLoop: (params: {
    prompt: string;
    language?: CompanionLanguage;
    imageDataUrl?: string;
    plannedStep?: { tool: string; args: Record<string, unknown>; summary?: string };
    maxSteps?: number;
  }) => Promise<AutonomousScreenLoopResult>;
  triggerGlobalStop: (reason: string) => Promise<{
    ok: boolean;
    generation: number;
    abortedStreams: number;
    cancelledApprovals: number;
    agentNotified: boolean;
  }>;
  getPendingApprovals: () => ApprovalRecord[];
  decideApprovalById: (
    approvalId: string,
    decision: "approve" | "reject",
    expectedHash?: string,
  ) => Promise<{
    ok: boolean;
    status: string;
    executed: boolean;
    detail: string;
    tool?: string;
    args?: Record<string, unknown>;
    label?: string;
  }>;
  setVoiceBridge: (bridge: VoiceIntelligenceBridge) => void;
  getActiveWindowTitle: () => Promise<string | null>;
}

export interface ObserveScreenContextResult {
  ok: boolean;
  hasContext: boolean;
  activeWindow: string | null;
  ocrText: string;
  accessibilitySummary: string;
  visionSummary: string | null;
  controls: Array<{ label: string; description: string; x?: number; y?: number }>;
  annotations: OverlayAnnotation[];
  summary: string;
}

export interface AutonomousLoopStepRecord {
  step: number;
  phase: "observe" | "act" | "verify";
  ok: boolean;
  tool?: string;
  detail: string;
}

export interface AutonomousScreenLoopResult {
  ok: boolean;
  maxSteps: number;
  stoppedAtStep: number;
  pausedForApproval: boolean;
  approvalId?: string;
  reason?: string;
  verified: boolean;
  observed: ObserveScreenContextResult;
  steps: AutonomousLoopStepRecord[];
}

export interface VoiceApprovalResolutionReport {
  matched: boolean;
  decision?: VoiceApprovalDecision;
  approvalId?: string;
  ok?: boolean;
  status?: string;
  executed?: boolean;
  reply?: string;
  tool?: string;
  args?: Record<string, unknown>;
}

export interface CompanionActivityEntry {
  id: string;
  ts: number;
  kind: "chat" | "vision" | "tool" | "approval" | "stop" | "bridge" | "reader" | "task" | "session";
  summary: string;
  status: "ok" | "pending" | "blocked" | "cancelled" | "error";
  riskLevel?: RiskLevel;
}

interface LocalAgentConfig {
  url: string;
  token: string;
  connectedAt: number;
  capabilities: Record<string, unknown> | null;
  platform: string;
  desktopSession: string;
}

export interface CompanionRouterDeps {
  getInterruptGeneration: () => number;
  bumpInterruptGeneration: () => number;
  recordUltronAction?: (tool: string, args: Record<string, unknown>, result: string, channel?: string) => void;
  getUserId?: (req: Request) => string;
  circuitBreaker?: {
    isOpen: (service: "omniroute" | "gemini" | "nvidia" | "ollama" | "local_agent") => boolean;
    recordOutcome: (
      service: "omniroute" | "gemini" | "nvidia" | "ollama" | "local_agent",
      ok: boolean,
      error?: string | null,
      latencyMs?: number | null,
    ) => void;
  };
}

function parseLanguage(raw: unknown): CompanionLanguage {
  if (raw === "en-IN" || raw === "en-US" || raw === "ta-IN" || raw === "ta-Latn" || raw === "hi-IN") {
    return raw;
  }
  return "en-IN";
}

function splitReadableSections(text: string): Array<{ heading: string; text: string; sentences: string[] }> {
  const cleaned = redactSecrets(text).replace(/\r\n/g, "\n").trim();
  if (!cleaned) return [];

  const blocks = cleaned.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const sections: Array<{ heading: string; text: string; sentences: string[] }> = [];

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    let heading = `Section ${i + 1}`;
    let body = block;

    if (lines.length > 1 && lines[0].length <= 80 && !/[.!?]$/.test(lines[0])) {
      heading = lines[0].replace(/^#+\s*/, "");
      body = lines.slice(1).join(" ");
    } else if (/^#+\s+/.test(lines[0])) {
      heading = lines[0].replace(/^#+\s*/, "");
      body = lines.slice(1).join(" ") || heading;
    }

    const sentences = body
      .split(/(?<=[.!?।])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    sections.push({
      heading,
      text: body,
      sentences: sentences.length > 0 ? sentences : [body],
    });
  }

  return sections;
}

export function createCompanionRuntime(deps: CompanionRouterDeps): CompanionRuntime {
  const router = Router();
  const approvalStore = new ApprovalStore();
  const sessionManager = new DesktopSessionManager();
  const activeControllers = new Set<AbortController>();
  const activityHistory: CompanionActivityEntry[] = [];
  const PROPOSED_ACTION_TTL_MS = 180_000;
  const pendingProposedActions = new Map<string, { command: ParsedDesktopVoiceCommand; createdAt: number }>();
  let localAgent: LocalAgentConfig | null = null;
  let wakeWordEnabled = false;
  let wakeWordLastTriggerAt: number | null = null;
  let wakeWordLastPhrase: string | null = null;
  let voiceBridge: VoiceIntelligenceBridge | null = null;

  const resolveReqUserId = (req: Request): string =>
    deps.getUserId ? deps.getUserId(req) : ((req as { userId?: string }).userId || "local-default");

  const toDetectedLang = (lang: CompanionLanguage): DetectedLanguage => {
    if (lang === "ta-IN" || lang === "ta-Latn") return lang;
    return "en-IN";
  };

  const normalizeConvKey = (conversationId?: string): string =>
    (typeof conversationId === "string" && conversationId.trim() ? conversationId.trim().slice(0, 120) : "default");

  const getPendingProposedAction = (conversationId?: string): ParsedDesktopVoiceCommand | null => {
    const key = normalizeConvKey(conversationId);
    const entry = pendingProposedActions.get(key);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > PROPOSED_ACTION_TTL_MS) {
      pendingProposedActions.delete(key);
      return null;
    }
    return entry.command;
  };

  const setPendingProposedAction = (conversationId: string, command: ParsedDesktopVoiceCommand | null) => {
    const key = normalizeConvKey(conversationId);
    if (!command) {
      pendingProposedActions.delete(key);
      return;
    }
    pendingProposedActions.set(key, { command, createdAt: Date.now() });
  };

  const clearPendingProposedAction = (conversationId?: string) => {
    if (conversationId) {
      pendingProposedActions.delete(normalizeConvKey(conversationId));
    } else {
      pendingProposedActions.clear();
    }
  };

  const pushActivity = (entry: Omit<CompanionActivityEntry, "id" | "ts">) => {
    activityHistory.unshift({
      id: `act_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      ...entry,
      summary: redactSecrets(entry.summary).slice(0, 280),
    });
    if (activityHistory.length > 120) activityHistory.length = 120;
  };

  // Persistent owner-only (0600) loopback pairing config so restarts reconnect automatically
  const pairingConfigPath = (() => {
    const raw = process.env.ULTRON_AGENT_CONFIG_PATH?.trim();
    if (raw) return path.resolve(raw);
    return path.join(os.homedir(), ".config", "ultron", "agent-pairing.json");
  })();

  let pairingPersisted = false;

  const loadPersistedPairing = (): { url: string; token: string } | null => {
    if (process.env.ULTRON_DISABLE_PERSISTED_PAIRING === "1") return null;
    try {
      if (!fs.existsSync(pairingConfigPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(pairingConfigPath, "utf8")) as {
        url?: unknown;
        token?: unknown;
      };
      const url = typeof parsed.url === "string" ? parsed.url.trim() : "";
      const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
      if (!url || token.length < 12) return null;
      const checked = validateLoopbackAgentUrl(url);
      if (!checked.ok || !checked.url) return null;
      return { url: checked.url, token };
    } catch {
      return null;
    }
  };

  const savePersistedPairing = (url: string, token: string): boolean => {
    if (process.env.ULTRON_DISABLE_PERSISTED_PAIRING === "1") return false;
    try {
      fs.mkdirSync(path.dirname(pairingConfigPath), { recursive: true, mode: 0o700 });
      const payload = JSON.stringify({ url, token, updatedAt: Date.now() }, null, 2);
      const fd = fs.openSync(pairingConfigPath, "w", 0o600);
      try {
        fs.writeFileSync(fd, payload, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.chmodSync(pairingConfigPath, 0o600);
      } catch {
        // Ignore on filesystems that disallow chmod
      }
      pairingPersisted = true;
      return true;
    } catch {
      return false;
    }
  };

  const clearPersistedPairing = () => {
    pairingPersisted = false;
    try {
      if (fs.existsSync(pairingConfigPath)) {
        fs.unlinkSync(pairingConfigPath);
      }
    } catch {
      // Ignore cleanup errors
    }
  };

  // Optional env-configured or persisted loopback agent initialization (token kept server-side)
  const envAgentUrl = process.env.ULTRON_AGENT_URL?.trim();
  const envAgentToken = process.env.ULTRON_AGENT_TOKEN?.trim();
  if (envAgentUrl && envAgentToken) {
    const checked = validateLoopbackAgentUrl(envAgentUrl);
    if (checked.ok && checked.url) {
      localAgent = {
        url: checked.url,
        token: envAgentToken,
        connectedAt: Date.now(),
        capabilities: null,
        platform: "linux",
        desktopSession: "unknown",
      };
      sessionManager.setSessionState("connected");
    }
  } else {
    const saved = loadPersistedPairing();
    if (saved) {
      localAgent = {
        url: saved.url,
        token: saved.token,
        connectedAt: Date.now(),
        capabilities: null,
        platform: "linux",
        desktopSession: "unknown",
      };
      pairingPersisted = true;
      sessionManager.setSessionState("connecting");
    }
  }

  async function callLocalAgent(
    agent: { url: string; token: string },
    endpoint: string,
    options: { method?: "GET" | "POST"; body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ ok: boolean; status: number; data?: Record<string, unknown>; error?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);
    const onParentAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      const res = await fetch(`${agent.url}${endpoint}`, {
        method: options.method ?? "GET",
        headers: {
          Authorization: `Bearer ${agent.token}`,
          "Content-Type": "application/json",
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });

      let data: Record<string, unknown> | undefined;
      try {
        data = (await res.json()) as Record<string, unknown>;
      } catch {
        data = undefined;
      }

      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          data,
          error: typeof data?.error === "string" ? data.error : `Local agent returned HTTP ${res.status}`,
        };
      }
      return { ok: true, status: res.status, data };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        error: err instanceof Error ? err.message : "Could not reach local Linux agent.",
      };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onParentAbort);
    }
  }

  async function triggerGlobalStop(reason: string) {
    const generation = deps.bumpInterruptGeneration();
    let abortedStreams = 0;
    for (const controller of activeControllers) {
      try {
        controller.abort();
        abortedStreams += 1;
      } catch {
        // Ignore already-aborted controller
      }
    }
    activeControllers.clear();

    const cancelledApprovals = approvalStore.cancelAllPending(reason);
    pendingProposedActions.clear();
    sessionManager.cancelAll(reason);
    wakeWordEnabled = false;

    let agentNotified = false;
    if (localAgent) {
      const stopResp = await callLocalAgent(localAgent, "/v1/stop", {
        method: "POST",
        body: { generation, reason },
        timeoutMs: 1500,
      });
      agentNotified = stopResp.ok;
    }

    pushActivity({
      kind: "stop",
      summary: `Priority Stop (gen ${generation}): aborted ${abortedStreams} stream(s), cancelled ${cancelledApprovals} approval(s).`,
      status: "cancelled",
    });

    return {
      ok: true,
      generation,
      abortedStreams,
      cancelledApprovals,
      agentNotified,
    };
  }

  async function executeOnLocalAgent(
    tool: string,
    args: Record<string, unknown>,
    generation: number,
  ): Promise<{
    status: "executed" | "requires_local_agent" | "permission_required" | "verification_failed" | "error" | "cancelled";
    executed: boolean;
    verified: boolean;
    detail: string;
    result?: Record<string, unknown>;
  }> {
    if (generation !== deps.getInterruptGeneration()) {
      return {
        status: "cancelled",
        executed: false,
        verified: false,
        detail: "Action was cancelled before execution because Stop was triggered.",
      };
    }

    if (tool === "cancel_current_action") {
      const stopped = await triggerGlobalStop(String(args.reason || "cancel_current_action tool invoked."));
      return {
        status: "executed",
        executed: true,
        verified: true,
        detail: `Cancelled active/queued operations (gen #${stopped.generation}).`,
        result: stopped,
      };
    }

    if (tool === "find_visible_element") {
      const match = resolveSemanticElement({
        query: String(args.query || ""),
        role: typeof args.role === "string" ? args.role : undefined,
        intendedAction: typeof args.intendedAction === "string" ? args.intendedAction : "click",
        accessibilityNodes: sessionManager.visual.getAccessibilityNodes(),
        appSemanticNodes: sessionManager.visual.getAppSemanticNodes(),
        visionControls: sessionManager.visual.getVisionControls(),
        ocrText: sessionManager.visual.getOcrText(),
      });
      sessionManager.updateTaskState({ activeTarget: match });
      return {
        status: "executed",
        executed: true,
        verified: match.found,
        detail: match.found
          ? `Found "${match.description}" via ${match.tier} (${Math.round(match.confidence * 100)}% confidence).`
          : match.clarificationPrompt || match.description,
        result: { target: match },
      };
    }

    if (!localAgent) {
      return {
        status: "requires_local_agent",
        executed: false,
        verified: false,
        detail: `Local Linux desktop agent is disconnected. Cannot execute "${tool}" until you run python3 local_agent/ultron_linux_agent.py on your Linux host and pair it in Companion → Linux Bridge.`,
      };
    }

    const def = ALLOWLISTED_TOOLS[tool];
    const timeoutMs = def?.timeoutMs ?? 12000;
    const controller = new AbortController();
    activeControllers.add(controller);
    sessionManager.setSessionState("executing_action");
    try {
      const resp = await callLocalAgent(localAgent, "/v1/execute", {
        method: "POST",
        body: { tool, args, generation },
        timeoutMs,
        signal: controller.signal,
      });

      if (generation !== deps.getInterruptGeneration()) {
        return {
          status: "cancelled",
          executed: false,
          verified: false,
          detail: "Action interrupted by Stop.",
        };
      }

      if (!resp.ok) {
        const errText = redactSecrets(resp.error || "Local desktop agent execution failed.");
        const isUnreachable = resp.status === 0;
        sessionManager.setSessionState("error", { error: errText });
        return {
          status: isUnreachable ? "requires_local_agent" : "error",
          executed: false,
          verified: false,
          detail: isUnreachable
            ? `Local Linux agent at ${localAgent.url} is unreachable (${errText}). Ensure ultron_linux_agent.py is running on your host.`
            : errText,
          result: resp.data,
        };
      }

      // Strictly inspect agent payload: NEVER report executed/completed if ok===false or verified===false
      const agentOk = resp.data?.ok !== false;
      const agentVerified = resp.data?.verified !== false;
      const agentStatus = typeof resp.data?.status === "string" ? resp.data.status : "";

      if (!agentOk || !agentVerified) {
        const errDetail = redactSecrets(
          typeof resp.data?.error === "string"
            ? resp.data.error
            : typeof resp.data?.message === "string"
              ? resp.data.message
              : `Desktop operation "${tool}" failed verification.`,
        );
        const mappedStatus =
          agentStatus === "permission_required"
            ? "permission_required"
            : agentStatus === "verification_failed"
              ? "verification_failed"
              : "error";
        sessionManager.setSessionState(mappedStatus === "permission_required" ? "permission_required" : "error", {
          error: errDetail,
        });
        deps.recordUltronAction?.(tool, args, `FAILED: ${errDetail}`, "companion");
        return {
          status: mappedStatus,
          executed: false,
          verified: false,
          detail: errDetail,
          result: resp.data,
        };
      }

      // Synchronize fresh visual context returned by local Linux agent
      if (tool === "capture_screen" && resp.data) {
        sessionManager.setScreenPermission(true);
        const frameWidth =
          typeof resp.data.width === "number"
            ? resp.data.width
            : typeof resp.data.screen_width === "number"
              ? resp.data.screen_width
              : undefined;
        const frameHeight =
          typeof resp.data.height === "number"
            ? resp.data.height
            : typeof resp.data.screen_height === "number"
              ? resp.data.screen_height
              : undefined;
        const frameActiveWindow =
          typeof resp.data.active_window === "string"
            ? resp.data.active_window
            : typeof resp.data.activeWindow === "string"
              ? resp.data.activeWindow
              : undefined;
        const rawBounds =
          (resp.data.normalized_bounds as Record<string, unknown> | undefined) ??
          (resp.data.normalizedBounds as Record<string, unknown> | undefined);
        const frameBounds =
          rawBounds &&
          typeof rawBounds.minX === "number" &&
          typeof rawBounds.minY === "number" &&
          typeof rawBounds.maxX === "number" &&
          typeof rawBounds.maxY === "number"
            ? {
                minX: rawBounds.minX,
                minY: rawBounds.minY,
                maxX: rawBounds.maxX,
                maxY: rawBounds.maxY,
              }
            : undefined;
        sessionManager.visual.ingestFrame({
          imageDataUrl: typeof resp.data.imageDataUrl === "string" ? resp.data.imageDataUrl : undefined,
          frameSha256: typeof resp.data.frame_sha256 === "string" ? resp.data.frame_sha256 : undefined,
          source: "local_agent",
          mode: args.mode === "window" ? "window" : "full",
          activeWindow: frameActiveWindow,
          width: frameWidth,
          height: frameHeight,
          normalizedBounds: frameBounds,
        });
      } else if (tool === "read_ocr" && typeof resp.data?.ocrText === "string") {
        sessionManager.visual.updateOcrText(resp.data.ocrText);
      } else if (
        (tool === "inspect_accessibility_tree" || tool === "inspect_accessibility") &&
        Array.isArray(resp.data?.controls)
      ) {
        sessionManager.visual.updateAccessibilityNodes(resp.data.controls as AccessibilityNode[]);
      } else if ((tool === "read_clipboard" || tool === "clipboard_read") && typeof resp.data?.text === "string") {
        sessionManager.visual.updateClipboard(resp.data.text);
      } else if ((tool === "write_clipboard" || tool === "clipboard_write") && typeof args.text === "string") {
        sessionManager.visual.updateClipboard(args.text);
      }

      sessionManager.resume(true);
      const detail =
        typeof resp.data?.message === "string"
          ? redactSecrets(resp.data.message)
          : `Executed and verified ${tool} via local Linux agent.`;

      deps.recordUltronAction?.(tool, args, detail, "companion");
      return {
        status: "executed",
        executed: true,
        verified: true,
        detail,
        result: resp.data,
      };
    } finally {
      activeControllers.delete(controller);
    }
  }

  async function executeParsedDesktopCommand(
    parsed: ParsedDesktopVoiceCommand,
    rawText = parsed.intentSummary,
    onStage?: (ev: VoiceCommandStageEvent) => void,
  ): Promise<VoiceCommandExecutionReport> {
    const stages: VoiceCommandStageEvent[] = [];
    const emit = (ev: VoiceCommandStageEvent) => {
      stages.push(ev);
      onStage?.(ev);
    };

    emit({
      stage: "command_received",
      label: "Command received",
      detail: redactSecrets(rawText.trim()),
    });

    emit({
      stage: "command_understood",
      label: "Command understood",
      detail: `${parsed.intentSummary} (${parsed.tool})`,
      tool: parsed.tool,
      args: parsed.args,
    });

    if (parsed.validationError) {
      emit({
        stage: "failed",
        label: "Failed",
        detail: parsed.validationError,
        tool: parsed.tool,
      });
      pushActivity({
        kind: "tool",
        summary: `Voice command "${parsed.tool}" rejected: ${parsed.validationError}`,
        status: "blocked",
      });
      return {
        matched: true,
        parsed,
        finalStage: "failed",
        ok: false,
        executed: false,
        verified: false,
        reply: `Could not execute "${parsed.intentSummary}": ${parsed.validationError}`,
        stages,
      };
    }

    const startGen = deps.getInterruptGeneration();

    // Tier-1 policy classifier gate (read/navigate/focus = auto; send/delete/overwrite/system = approval)
    const policy = classifyActionRiskTier(parsed.tool, parsed.args);
    if (parsed.requiresConfirmation || policy.requiresApproval) {
      const approval = approvalStore.create({
        tool: parsed.tool,
        args: parsed.args,
        summary: parsed.intentSummary,
        generation: startGen,
      });
      emit({
        stage: "permission_required",
        label: "Permission required",
        detail: `${policy.reason} Approval ID: ${approval.id} (tier=${policy.tier}, category=${policy.category}).`,
        tool: parsed.tool,
        args: parsed.args,
      });
      pushActivity({
        kind: "approval",
        summary: `Voice command queued confirmation for ${parsed.tool} [${policy.category}]: ${parsed.intentSummary}`,
        status: "pending",
        riskLevel: approval.riskLevel,
      });
      return {
        matched: true,
        parsed: {
          ...parsed,
          requiresConfirmation: true,
          riskTier: "approval",
          riskCategory: policy.category,
          riskReason: policy.reason,
        },
        finalStage: "permission_required",
        ok: false,
        executed: false,
        verified: false,
        approvalId: approval.id,
        reply: `Confirmation required before running "${parsed.intentSummary}" (${policy.category}). Approve it in Companion → Tasks & Approvals to execute.`,
        stages,
      };
    }

    // Check local desktop agent connectivity BEFORE claiming execution
    emit({
      stage: "connecting_to_desktop",
      label: "Connecting to desktop",
      detail: localAgent ? `Reaching local Linux agent at ${localAgent.url}` : "Checking local Linux desktop agent...",
      tool: parsed.tool,
    });

    if (!localAgent) {
      emit({
        stage: "local_agent_disconnected",
        label: "Local agent disconnected",
        detail: "Start python3 local_agent/ultron_linux_agent.py on your Linux host and pair it in Companion → Linux Bridge.",
        tool: parsed.tool,
      });
      pushActivity({
        kind: "tool",
        summary: `Voice command "${parsed.tool}" blocked: local Linux agent disconnected`,
        status: "blocked",
      });
      const openUrlHint =
        parsed.tool === "open_url" && typeof parsed.args?.url === "string"
          ? ` Direct link: ${parsed.args.url}`
          : "";
      return {
        matched: true,
        parsed,
        finalStage: "local_agent_disconnected",
        ok: false,
        executed: false,
        verified: false,
        reply: `Local Linux agent is disconnected, so I did not change your desktop. To execute "${parsed.intentSummary}", start python3 local_agent/ultron_linux_agent.py on your Linux machine and pair it in Companion → Linux Bridge.${openUrlHint}`,
        stages,
      };
    }

    const stepsToRun = parsed.steps && parsed.steps.length > 0 ? parsed.steps : [parsed];
    const isNamedClickTool = (toolName: string, argsObj: Record<string, unknown>) =>
      (toolName === "click_element" || toolName === "double_click_element" || toolName === "right_click_element") &&
      !argsObj.atCurrentPointer &&
      typeof argsObj.target === "string" &&
      argsObj.x === undefined &&
      argsObj.y === undefined;

    let lastOutcome: {
      status: string;
      executed: boolean;
      verified: boolean;
      detail: string;
      result?: Record<string, unknown>;
    } | null = null;
    const completedDetails: string[] = [];

    for (let stepIdx = 0; stepIdx < stepsToRun.length; stepIdx += 1) {
      const step = stepsToRun[stepIdx];
      let effectiveArgs = { ...step.args };

      if (deps.getInterruptGeneration() !== startGen) {
        emit({
          stage: "failed",
          label: "Failed",
          detail: "Action cancelled by Stop.",
          tool: step.tool,
        });
        return {
          matched: true,
          parsed,
          finalStage: "failed",
          ok: false,
          executed: false,
          verified: false,
          reply: "Action cancelled by Stop.",
          stages,
        };
      }

      // Section 4: Screen Understanding pipeline BEFORE clicking a named target
      if (isNamedClickTool(step.tool, effectiveArgs)) {
        const targetQuery = String(effectiveArgs.target);

        emit({
          stage: "executing_action",
          label: "Capturing screen",
          detail: `Capturing authorized desktop frame to locate "${targetQuery}"`,
          tool: "capture_screen",
        });

        const capOutcome = await executeOnLocalAgent("capture_screen", { mode: "full", maxWidth: 1024 }, startGen);
        const capturedHash =
          typeof capOutcome.result?.frame_sha256 === "string" ? capOutcome.result.frame_sha256 : null;

        // Inspect AT-SPI tree (best effort; degrades gracefully if pyatspi not installed)
        await executeOnLocalAgent("inspect_accessibility_tree", {}, startGen);

        // Run OCR if AT-SPI tree didn't already supply nodes
        if (sessionManager.visual.getAccessibilityNodes().length === 0) {
          await executeOnLocalAgent("read_ocr", { lang: "eng+tam" }, startGen);
        }

        const intendedAction =
          step.tool === "double_click_element"
            ? "double_click"
            : step.tool === "right_click_element"
              ? "right_click"
              : "click";

        const match = resolveSemanticElement({
          query: targetQuery,
          intendedAction,
          accessibilityNodes: sessionManager.visual.getAccessibilityNodes(),
          appSemanticNodes: sessionManager.visual.getAppSemanticNodes(),
          visionControls: sessionManager.visual.getVisionControls(),
          ocrText: sessionManager.visual.getOcrText(),
        });
        sessionManager.updateTaskState({ activeTarget: match });

        if (!match.found || match.needsClarification || match.x === undefined || match.y === undefined) {
          const prompt =
            match.clarificationPrompt ||
            `I could not confidently resolve screen coordinates for "${targetQuery}". Please clarify the target or hover over it and say "Click here".`;
          emit({
            stage: "permission_required",
            label: "Permission required",
            detail: prompt,
            tool: step.tool,
            args: effectiveArgs,
          });
          return {
            matched: true,
            parsed,
            finalStage: "permission_required",
            ok: false,
            executed: false,
            verified: false,
            reply: prompt,
            stages,
            result: { target: match },
          };
        }

        // Sensitive target confirmation gate (delete/send/pay/submit/install/etc.)
        if (!match.safe && match.requiresApproval) {
          const approval = approvalStore.create({
            tool: step.tool,
            args: { ...effectiveArgs, x: match.x, y: match.y, confidence: match.confidence, source: match.tier },
            summary: `${step.intentSummary} (${match.description})`,
            generation: startGen,
          });
          emit({
            stage: "permission_required",
            label: "Permission required",
            detail: `Sensitive target "${match.description}" requires confirmation (${approval.id}).`,
            tool: step.tool,
          });
          return {
            matched: true,
            parsed,
            finalStage: "permission_required",
            ok: false,
            executed: false,
            verified: false,
            approvalId: approval.id,
            reply: `Confirmation required before clicking sensitive target "${match.description}". Approve it in Companion → Tasks & Approvals.`,
            stages,
            result: { target: match },
          };
        }

        // Stale-frame check: verify screen hash has not changed before dispatching coordinates
        if (capturedHash) {
          const recheck = await executeOnLocalAgent("capture_screen", { mode: "full", maxWidth: 1024 }, startGen);
          const recheckHash =
            typeof recheck.result?.frame_sha256 === "string" ? recheck.result.frame_sha256 : null;
          if (recheckHash && recheckHash !== capturedHash) {
            const staleMsg = `Screen changed while locating "${targetQuery}". Rejected stale coordinates (${match.x}, ${match.y}) — please repeat the command.`;
            emit({
              stage: "failed",
              label: "Failed",
              detail: staleMsg,
              tool: step.tool,
            });
            return {
              matched: true,
              parsed,
              finalStage: "failed",
              ok: false,
              executed: false,
              verified: false,
              reply: staleMsg,
              stages,
              result: { target: match, staleFrame: true },
            };
          }
        }

        effectiveArgs = {
          ...effectiveArgs,
          x: match.x,
          y: match.y,
          confidence: match.confidence,
          source: match.tier,
        };
      }

      emit({
        stage: "executing_action",
        label: "Executing action",
        detail: stepsToRun.length > 1 ? `Step ${stepIdx + 1}/${stepsToRun.length}: ${step.intentSummary}` : step.intentSummary,
        tool: step.tool,
        args: effectiveArgs,
      });

      const stepOutcome = await executeOnLocalAgent(step.tool, effectiveArgs, startGen);
      lastOutcome = stepOutcome;

      if (!(stepOutcome.status === "executed" && stepOutcome.executed && stepOutcome.verified)) {
        break;
      }
      completedDetails.push(stepOutcome.detail);

      // Brief delay between compound browser launch -> shortcut -> typing steps on real host
      if (stepsToRun.length > 1 && stepIdx < stepsToRun.length - 1) {
        const delayMs = step.tool === "open_application" ? 1200 : 180;
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }

    const outcome = lastOutcome ?? {
      status: "error",
      executed: false,
      verified: false,
      detail: "No executable desktop step ran.",
    };
    if (stepsToRun.length > 1 && completedDetails.length === stepsToRun.length && outcome.executed && outcome.verified) {
      outcome.detail = `${parsed.intentSummary}: ${completedDetails.join(" → ")}`;
    }

    emit({
      stage: "verifying_result",
      label: "Verifying result",
      detail: outcome.detail,
      tool: parsed.tool,
    });

    if (outcome.status === "executed" && outcome.executed && outcome.verified) {
      emit({
        stage: "completed",
        label: "Completed",
        detail: outcome.detail,
        tool: parsed.tool,
      });
      pushActivity({
        kind: "tool",
        summary: `Voice command verified (${parsed.tool}): ${outcome.detail}`,
        status: "ok",
      });
      return {
        matched: true,
        parsed,
        finalStage: "completed",
        ok: true,
        executed: true,
        verified: true,
        reply: outcome.detail,
        stages,
        result: outcome.result,
      };
    }

    if (outcome.status === "requires_local_agent") {
      emit({
        stage: "local_agent_disconnected",
        label: "Local agent disconnected",
        detail: outcome.detail,
        tool: parsed.tool,
      });
      return {
        matched: true,
        parsed,
        finalStage: "local_agent_disconnected",
        ok: false,
        executed: false,
        verified: false,
        reply: outcome.detail,
        stages,
        result: outcome.result,
      };
    }

    if (outcome.status === "permission_required") {
      emit({
        stage: "permission_required",
        label: "Permission required",
        detail: outcome.detail,
        tool: parsed.tool,
      });
      pushActivity({
        kind: "tool",
        summary: `Voice command "${parsed.tool}" permission required: ${outcome.detail}`,
        status: "blocked",
      });
      return {
        matched: true,
        parsed,
        finalStage: "permission_required",
        ok: false,
        executed: false,
        verified: false,
        reply: outcome.detail,
        stages,
        result: outcome.result,
      };
    }

    emit({
      stage: "failed",
      label: "Failed",
      detail: outcome.detail,
      tool: parsed.tool,
    });
    pushActivity({
      kind: "tool",
      summary: `Voice command "${parsed.tool}" failed: ${outcome.detail}`,
      status: outcome.status === "cancelled" ? "cancelled" : "error",
    });
    return {
      matched: true,
      parsed,
      finalStage: "failed",
      ok: false,
      executed: false,
      verified: false,
      reply: outcome.detail,
      stages,
      result: outcome.result,
    };
  }

  async function executeVoiceDesktopCommand(
    rawText: string,
    onStage?: (ev: VoiceCommandStageEvent) => void,
  ): Promise<VoiceCommandExecutionReport> {
    const parsed = parseDesktopVoiceCommand(rawText);
    if (!parsed) {
      return {
        matched: false,
        finalStage: "command_received",
        ok: false,
        executed: false,
        verified: false,
        reply: "",
        stages: [],
      };
    }
    return executeParsedDesktopCommand(parsed, rawText, onStage);
  }

  // -------------------------------------------------------------------------
  // Status, Desktop Session & Capabilities
  // -------------------------------------------------------------------------

  const formatNvidiaSlotLabel = (slot: "primary" | "secondary" | "none"): string =>
    slot === "primary" ? "NVIDIA Slot 1" : slot === "secondary" ? "NVIDIA Slot 2" : "NVIDIA NIM";

  router.get("/status", async (_req: Request, res: Response) => {
    const geminiConfigured = isGeminiConfigured();
    const nvidiaStatus = getNvidiaStatus();
    const prefer = process.env.ULTRON_PREFER_PROVIDER?.trim().toLowerCase();
    const ollamaUrl = process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434";
    const ollamaModel = process.env.OLLAMA_MODEL?.trim() || "qwen3.5:2b";

    const [ollama, probe] = await Promise.all([
      getCachedOllama(ollamaUrl),
      localAgent
        ? callLocalAgent(localAgent, "/v1/health", { timeoutMs: 1500 })
        : Promise.resolve(null),
    ]);

    let agentHealthy = false;
    let agentError: string | undefined;
    if (localAgent && probe) {
      agentHealthy = probe.ok;
      if (probe.ok && probe.data) {
        localAgent.platform = String(probe.data.platform || "linux");
        localAgent.desktopSession = String(probe.data.desktop_session || "unknown");
      } else {
        agentError = probe.error;
      }
    }

    const activeProvider =
      prefer === "nvidia" && nvidiaStatus.configured
        ? formatNvidiaSlotLabel(nvidiaStatus.activeKeySlot)
        : geminiConfigured && prefer !== "ollama" && prefer !== "nvidia"
          ? "Gemini"
          : nvidiaStatus.configured && prefer !== "ollama"
            ? formatNvidiaSlotLabel(nvidiaStatus.activeKeySlot)
            : ollama.reachable
              ? "Ollama"
              : "Unconfigured";

    const mode = agentHealthy
      ? "hybrid"
      : geminiConfigured || nvidiaStatus.configured
        ? "browser-only"
        : ollama.reachable
          ? "offline-ollama"
          : "browser-only";

    res.json({
      mode,
      activeProvider,
      interruptGeneration: deps.getInterruptGeneration(),
      activeStreams: activeControllers.size,
      pendingApprovals: approvalStore.list().filter((a) => a.status === "pending").length,
      session: sessionManager.getSessionSnapshot(agentHealthy),
      task: sessionManager.getTaskSnapshot(),
      gemini: {
        configured: geminiConfigured,
        textModel: getActiveGeminiTextModel(),
        visionModel: getActiveGeminiTextModel(),
        transcribeModel: "gemini-3.5-transcribe",
        ttsModel: "gemini-3.8-flash-lite-tts",
      },
      nvidia: nvidiaStatus,
      ollama: {
        reachable: ollama.reachable,
        baseUrl: ollamaUrl,
        configuredModel: ollamaModel,
        models: ollama.models,
        error: ollama.error,
      },
      localAgent: {
        configured: Boolean(localAgent),
        connected: agentHealthy,
        url: localAgent?.url ?? null,
        platform: localAgent?.platform ?? null,
        desktopSession: localAgent?.desktopSession ?? null,
        capabilities: localAgent?.capabilities ?? null,
        error: agentError,
      },
      allowlistedTools: Object.values(ALLOWLISTED_TOOLS),
    });
  });

  router.get("/session", (_req: Request, res: Response) => {
    res.json({
      session: sessionManager.getSessionSnapshot(Boolean(localAgent)),
      task: sessionManager.getTaskSnapshot(),
    });
  });

  router.post("/session", (req: Request, res: Response) => {
    const action = String(req.body?.action || "");
    const connected = Boolean(localAgent);

    switch (action) {
      case "request_permission":
        sessionManager.setSessionState("permission_required");
        pushActivity({ kind: "session", summary: "Requested explicit screen-capture permission from user.", status: "pending" });
        break;
      case "grant_permission": {
        const allowGemini = req.body?.geminiVisionAuthorized !== false;
        sessionManager.setScreenPermission(true, allowGemini);
        sessionManager.setSessionState("screen_sharing_active");
        pushActivity({
          kind: "session",
          summary: `Screen permission granted (Gemini vision ${allowGemini ? "authorized" : "local-only"}).`,
          status: "ok",
        });
        break;
      }
      case "deny_permission":
        sessionManager.setScreenPermission(false, false);
        sessionManager.setSessionState(connected ? "connected" : "disconnected", {
          error: "Screen capture permission denied by user.",
        });
        pushActivity({ kind: "session", summary: "Screen capture permission denied by user.", status: "blocked" });
        break;
      case "set_gemini_vision":
        sessionManager.setGeminiVisionAuthorized(Boolean(req.body?.authorized));
        pushActivity({
          kind: "session",
          summary: `Updated Gemini screen-frame authorization: ${Boolean(req.body?.authorized) ? "enabled" : "disabled"}.`,
          status: "ok",
        });
        break;
      case "set_capture_interval":
        sessionManager.setCaptureInterval(Number(req.body?.seconds) || 0);
        pushActivity({
          kind: "session",
          summary: `Updated capture interval to ${Number(req.body?.seconds) || 0}s.`,
          status: "ok",
        });
        break;
      case "pause":
        sessionManager.setSessionState("paused", {
          pausedReason: String(req.body?.reason || "Paused by user."),
        });
        pushActivity({ kind: "session", summary: "Desktop companion paused by user.", status: "cancelled" });
        break;
      case "manual_takeover":
        sessionManager.pauseForManualTakeover(
          String(req.body?.reason || "Manual keyboard or pointer takeover detected."),
        );
        pushActivity({
          kind: "session",
          summary: "Automation paused cleanly after manual user takeover.",
          status: "cancelled",
        });
        break;
      case "resume":
        sessionManager.resume(connected);
        pushActivity({ kind: "session", summary: "Resumed desktop companion session.", status: "ok" });
        break;
      case "end_session":
        sessionManager.endSession();
        pushActivity({ kind: "session", summary: "Ended desktop session and released ephemeral frame memory.", status: "ok" });
        break;
      default:
        return res.status(400).json({ ok: false, error: `Unsupported session action "${action}".` });
    }

    res.json({
      ok: true,
      session: sessionManager.getSessionSnapshot(connected),
      task: sessionManager.getTaskSnapshot(),
    });
  });

  // -------------------------------------------------------------------------
  // Ephemeral Visual Context & Identical-Frame Deduplication
  // -------------------------------------------------------------------------

  router.post("/context/frame", (req: Request, res: Response) => {
    const authorizeNow = Boolean(req.body?.authorizeNow);
    const geminiVisionAuthorized = req.body?.geminiVisionAuthorized !== false;
    if (authorizeNow) {
      sessionManager.setScreenPermission(true, geminiVisionAuthorized);
      sessionManager.setSessionState("screen_sharing_active");
    }

    const snap = sessionManager.getSessionSnapshot(Boolean(localAgent));
    if (!snap.screenPermissionGranted) {
      return res.status(403).json({
        ok: false,
        error: "Screen sharing permission has not been granted. Authorize screen capture first.",
      });
    }

    const imageDataUrl = typeof req.body?.imageDataUrl === "string" ? req.body.imageDataUrl : undefined;
    const ocrText = typeof req.body?.ocrText === "string" ? req.body.ocrText : undefined;
    const mode = req.body?.mode === "window" ? "window" : "full";
    const source = req.body?.source === "local_agent" ? "local_agent" : "browser";
    const accessibilityNodes = Array.isArray(req.body?.accessibilityNodes)
      ? (req.body.accessibilityNodes as AccessibilityNode[])
      : undefined;
    const appSemanticNodes = Array.isArray(req.body?.appSemanticNodes)
      ? (req.body.appSemanticNodes as SemanticElementCandidate[])
      : undefined;

    const ingested = sessionManager.visual.ingestFrame({
      imageDataUrl,
      source,
      mode,
      ocrText,
      accessibilityNodes,
      appSemanticNodes,
    });

    res.json({
      ok: true,
      ...ingested,
      session: sessionManager.getSessionSnapshot(Boolean(localAgent)),
    });
  });

  router.delete("/context/frame", (_req: Request, res: Response) => {
    sessionManager.visual.release();
    res.json({
      ok: true,
      released: true,
      session: sessionManager.getSessionSnapshot(Boolean(localAgent)),
    });
  });

  // -------------------------------------------------------------------------
  // Semantic 4-Tier Element Targeting
  // -------------------------------------------------------------------------

  router.post("/elements/find", (req: Request, res: Response) => {
    const query = String(req.body?.query || "").trim();
    if (!query) {
      return res.status(400).json({ ok: false, error: "Element search query is required." });
    }
    const requireFresh = Boolean(req.body?.requireFresh);
    const fresh = sessionManager.visual.isFresh();
    if (requireFresh && !fresh) {
      return res.status(409).json({
        ok: false,
        staleFrame: true,
        error: "Current visual context is stale or empty. Capture a fresh screen frame before targeting elements.",
      });
    }

    const fallbackCoordinates =
      typeof req.body?.fallbackX === "number" && typeof req.body?.fallbackY === "number"
        ? { x: req.body.fallbackX, y: req.body.fallbackY }
        : undefined;

    const match = resolveSemanticElement({
      query,
      role: typeof req.body?.role === "string" ? req.body.role : undefined,
      intendedAction: typeof req.body?.intendedAction === "string" ? req.body.intendedAction : "click",
      accessibilityNodes: sessionManager.visual.getAccessibilityNodes(),
      appSemanticNodes: sessionManager.visual.getAppSemanticNodes(),
      visionControls: sessionManager.visual.getVisionControls(),
      ocrText: sessionManager.visual.getOcrText(),
      fallbackCoordinates,
    });

    sessionManager.updateTaskState({ activeTarget: match });
    pushActivity({
      kind: "vision",
      summary: match.found
        ? `Target "${query}" matched via ${match.tier} (${Math.round(match.confidence * 100)}%)`
        : `Target "${query}" requires clarification (0% match)`,
      status: match.found && !match.needsClarification ? "ok" : "pending",
    });

    res.json({
      ok: true,
      frameFresh: fresh,
      target: match,
    });
  });

  // -------------------------------------------------------------------------
  // Live Task Execution State Machine
  // -------------------------------------------------------------------------

  router.get("/tasks/current", (_req: Request, res: Response) => {
    res.json({
      task: sessionManager.getTaskSnapshot(),
      session: sessionManager.getSessionSnapshot(Boolean(localAgent)),
    });
  });

  router.post("/tasks/run", async (req: Request, res: Response) => {
    const requestText = String(req.body?.request || "").trim();
    if (!requestText) {
      return res.status(400).json({ ok: false, error: "Task request text is required." });
    }
    const language = parseLanguage(req.body?.language);
    const startGen = deps.getInterruptGeneration();

    sessionManager.setSessionState("processing");
    sessionManager.updateTaskState({
      request: redactSecrets(requestText),
      state: "UNDERSTANDING",
      verificationStatus: "Understanding request and checking desktop context...",
      error: null,
      recoverySuggestion: null,
    });

    let steps: LiveTaskStep[] = [];
    let planSource: "gemini" | "deterministic" = "deterministic";

    if (isGeminiConfigured()) {
      try {
        const plan = await planCompanionTask({
          request: requestText,
          screenSummary: sessionManager.visual.getOcrText().slice(0, 600) || undefined,
          localAgentConnected: Boolean(localAgent),
          language,
        });
        if (plan.steps.length > 0) {
          planSource = "gemini";
          steps = plan.steps.map((s) => ({
            id: s.id,
            title: s.title,
            tool: s.tool,
            args: s.args,
            riskLevel: s.riskLevel,
            verification: s.verification,
            requiresFreshScreen: /click|type|find|element|press|scroll/i.test(s.tool),
            requiresApproval: s.requiresApproval,
            status: "pending",
          }));
        }
      } catch {
        // Fall through transparently to deterministic safe planner
      }
    }

    if (steps.length === 0) {
      steps = buildDeterministicDesktopSteps(requestText);
    }

    let task = sessionManager.startTask(requestText, steps, planSource);

    // Execute safe low-risk inspection steps automatically; pause at first medium/high approval step or disconnected agent
    for (let i = 0; i < task.steps.length; i += 1) {
      if (deps.getInterruptGeneration() !== startGen) {
        sessionManager.cancelAll("Cancelled during task execution.");
        break;
      }
      const step = task.steps[i];
      const def = ALLOWLISTED_TOOLS[step.tool];
      if (!def) continue;

      // Fresh screen requirement check before interacting visually
      if (step.requiresFreshScreen && !sessionManager.visual.isFresh() && step.tool !== "capture_screen" && step.tool !== "inspect_accessibility_tree") {
        if (!localAgent) {
          step.status = "failed";
          step.error = "Screen context is stale or unavailable in Browser-Only Mode.";
          task = sessionManager.updateTaskState({
            state: "FAILED",
            currentStepIndex: i,
            steps: task.steps,
            error: "Cannot interact with UI elements without a fresh authorized screen capture or connected local Linux agent.",
            recoverySuggestion: "Share a window/screen or connect local_agent/ultron_linux_agent.py, then re-run.",
            verificationStatus: "Blocked by stale-frame safety guard",
          });
          sessionManager.setSessionState("error", { error: task.error });
          break;
        }
      }

      if (step.requiresApproval) {
        const validation = validateToolArguments(step.tool, step.args);
        if (!validation.ok) {
          step.status = "failed";
          step.error = validation.error;
          task = sessionManager.updateTaskState({
            state: "FAILED",
            currentStepIndex: i,
            steps: task.steps,
            error: validation.error || "Invalid tool arguments.",
            recoverySuggestion: "Edit the task parameters or clarify your target.",
            verificationStatus: "Validation failed",
          });
          break;
        }
        const approval = approvalStore.create({
          tool: step.tool,
          args: validation.args,
          summary: `${step.title} — ${step.verification}`,
          generation: startGen,
        });
        step.status = "awaiting_approval";
        step.approvalId = approval.id;
        task = sessionManager.updateTaskState({
          state: "AWAITING_APPROVAL",
          currentStepIndex: i,
          steps: task.steps,
          verificationStatus: `Awaiting confirmation for step ${i + 1}: ${step.title}`,
          recoverySuggestion: localAgent
            ? "Approve or reject this step in Action Confirmations."
            : "Approve once local Linux agent is paired (Browser-Only Mode cannot execute host desktop actions).",
        });
        pushActivity({
          kind: "task",
          summary: `Task paused at step ${i + 1} (${step.title}) awaiting confirmation.`,
          status: "pending",
          riskLevel: step.riskLevel,
        });
        break;
      }

      // Low-risk harmless step executes immediately with verification
      step.status = "executing";
      sessionManager.updateTaskState({
        state: "EXECUTING",
        currentStepIndex: i,
        steps: task.steps,
        verificationStatus: `Executing step ${i + 1}: ${step.title}`,
      });

      const outcome = await executeOnLocalAgent(step.tool, step.args, startGen);
      step.status = "verifying";
      sessionManager.updateTaskState({
        state: "VERIFYING",
        currentStepIndex: i,
        steps: task.steps,
        verificationStatus: `Verifying step ${i + 1}: ${step.verification}`,
      });

      if (outcome.executed) {
        step.status = "completed";
        step.verificationResult = outcome.detail;
        task = sessionManager.updateTaskState({
          currentStepIndex: i,
          steps: task.steps,
          verificationStatus: `Verified: ${outcome.detail}`,
        });
      } else {
        step.status = outcome.status === "cancelled" ? "cancelled" : "failed";
        step.error = outcome.detail;
        task = sessionManager.updateTaskState({
          state: outcome.status === "cancelled" ? "CANCELLED" : "FAILED",
          currentStepIndex: i,
          steps: task.steps,
          error: outcome.detail,
          recoverySuggestion:
            outcome.status === "requires_local_agent"
              ? "Run `python3 local_agent/ultron_linux_agent.py` on your Linux machine and pair it in Linux Bridge."
              : "Check local agent permissions or retry with fresh screen context.",
          verificationStatus: `Step ${i + 1} failed`,
        });
        break;
      }

      if (i === task.steps.length - 1) {
        task = sessionManager.updateTaskState({
          state: "COMPLETED",
          currentStepIndex: i,
          steps: task.steps,
          verificationStatus: `All ${task.steps.length} step(s) verified and completed.`,
        });
      }
    }

    res.json({
      ok: true,
      task: sessionManager.getTaskSnapshot(),
      session: sessionManager.getSessionSnapshot(Boolean(localAgent)),
      approvals: approvalStore.list(),
    });
  });

  router.post("/tasks/cancel", async (req: Request, res: Response) => {
    const reason = String(req.body?.reason || "Task cancelled by user.");
    const stopped = await triggerGlobalStop(reason);
    res.json({
      ...stopped,
      task: sessionManager.getTaskSnapshot(),
      session: sessionManager.getSessionSnapshot(Boolean(localAgent)),
    });
  });

  router.get("/capabilities", async (_req: Request, res: Response) => {
    const geminiConfigured = isGeminiConfigured();
    const ollamaUrl = process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434";
    const ollama = await checkOllamaStatus(ollamaUrl);
    const agentConnected = Boolean(localAgent);

    res.json({
      matrix: [
        {
          capability: "Live Conversation & Reasoning",
          browserOnly: geminiConfigured ? "Available (Gemini 4 Hydrogen)" : "Requires GEMINI_API_KEY or Offline Ollama",
          withLocalAgent: geminiConfigured ? "Available (Gemini 4 Hydrogen)" : "Uses Offline Ollama if reachable",
          offlineOllama: ollama.reachable ? `Available (${ollama.models.length} local model(s))` : "Not reachable on loopback",
          status: geminiConfigured || ollama.reachable ? "ready" : "needs_config",
        },
        {
          capability: "Voice Input (English / Tamil / Tanglish)",
          browserOnly: "Browser Web Speech API (Chrome/Edge) + Push-to-Talk / Continuous mode",
          withLocalAgent: "Browser Speech + Gemini 3.5 Transcribe when GEMINI_API_KEY is set",
          offlineOllama: "Browser Web Speech API or local Whisper (host setup)",
          status: "ready",
        },
        {
          capability: "Natural Voice Output & Smart Screen Reader",
          browserOnly: geminiConfigured
            ? "Gemini 3.8 Flash-Lite TTS + Browser SpeechSynthesis fallback"
            : "Browser SpeechSynthesis (speed, pause/resume, repeat, Tamil/English voices)",
          withLocalAgent: "Same + AT-SPI & OCR screen text ingestion",
          offlineOllama: "Browser SpeechSynthesis (zero cloud calls)",
          status: "ready",
        },
        {
          capability: "Live Screen Awareness & Semantic Targeting",
          browserOnly: "Authorized getDisplayMedia preview + identical-frame dedup + in-app overlay",
          withLocalAgent: "GNOME/Wayland portal capture + Tesseract OCR + AT-SPI 4-tier targeting",
          offlineOllama: "OCR text reasoning via Ollama (no cloud vision)",
          status: agentConnected ? "ready" : "partial",
        },
        {
          capability: "Computer Use Engine (18 Structured Desktop Tools)",
          browserOnly: "Host control blocked honestly — find_visible_element & cancel_current_action work in-app",
          withLocalAgent: "Full validated tool registry with risk tiers, confirmations, and verification",
          offlineOllama: "Requires local Linux agent paired on 127.0.0.1",
          status: agentConnected ? "ready" : "requires_local_agent",
        },
        {
          capability: "Live Task State Machine & Manual Takeover",
          browserOnly: "IDLE → UNDERSTANDING → PLANNING → AWAITING_APPROVAL → EXECUTING → VERIFYING",
          withLocalAgent: "Full step verification + Pause/Resume/Takeover + stuck-key-free Stop",
          offlineOllama: "Deterministic planning & state tracking work offline",
          status: "ready",
        },
        {
          capability: "Accessibility Controls & Instant Stop",
          browserOnly: "High contrast, font scaling, large controls, reduced motion, switch access, Esc Stop",
          withLocalAgent: "Global Stop aborts server streams AND halts local desktop agent cleanly",
          offlineOllama: "Fully available offline",
          status: "ready",
        },
      ],
    });
  });

  // -------------------------------------------------------------------------
  // Local Linux Agent Bridge (Loopback-only, Bearer authenticated)
  // -------------------------------------------------------------------------

  router.post("/agent/connect", async (req: Request, res: Response) => {
    const rawUrl = String(req.body?.url || "");
    const token = String(req.body?.token || "").trim();

    const urlCheck = validateLoopbackAgentUrl(rawUrl);
    if (!urlCheck.ok || !urlCheck.url) {
      pushActivity({ kind: "bridge", summary: `Blocked invalid agent URL: ${urlCheck.error}`, status: "blocked" });
      return res.status(400).json({ ok: false, error: urlCheck.error });
    }

    if (token.length < 12) {
      return res.status(400).json({
        ok: false,
        error: "Pairing token must be at least 12 characters (copy the token printed by ultron_linux_agent.py).",
      });
    }

    sessionManager.setSessionState("connecting");
    const health = await callLocalAgent({ url: urlCheck.url, token }, "/v1/health", { timeoutMs: 2500 });
    if (!health.ok) {
      sessionManager.setSessionState("error", { error: health.error || "Connection refused" });
      pushActivity({
        kind: "bridge",
        summary: `Failed to pair local Linux agent at ${urlCheck.url}: ${health.error}`,
        status: "error",
      });
      return res.status(502).json({
        ok: false,
        error: `Could not authenticate with local agent at ${urlCheck.url}: ${health.error}`,
      });
    }

    const caps = await callLocalAgent({ url: urlCheck.url, token }, "/v1/capabilities", { timeoutMs: 2500 });
    localAgent = {
      url: urlCheck.url,
      token,
      connectedAt: Date.now(),
      capabilities: caps.ok ? caps.data ?? null : null,
      platform: String(health.data?.platform || "linux"),
      desktopSession: String(health.data?.desktop_session || "unknown"),
    };
    savePersistedPairing(urlCheck.url, token);
    sessionManager.setSessionState("connected", { error: null });

    pushActivity({
      kind: "bridge",
      summary: `Paired with local Linux agent at ${urlCheck.url} (${localAgent.desktopSession})`,
      status: "ok",
    });

    res.json({
      ok: true,
      connected: true,
      persisted: pairingPersisted,
      url: localAgent.url,
      platform: localAgent.platform,
      desktopSession: localAgent.desktopSession,
      capabilities: localAgent.capabilities,
      session: sessionManager.getSessionSnapshot(true),
    });
  });

  router.post("/agent/disconnect", (_req: Request, res: Response) => {
    const prev = localAgent?.url;
    localAgent = null;
    clearPersistedPairing();
    sessionManager.endSession();
    pushActivity({
      kind: "bridge",
      summary: prev ? `Disconnected local Linux agent (${prev})` : "Local Linux agent disconnected",
      status: "ok",
    });
    res.json({
      ok: true,
      connected: false,
      persisted: false,
      session: sessionManager.getSessionSnapshot(false),
    });
  });

  const getWakeWordStatus = async (): Promise<Record<string, unknown>> => {
    if (localAgent) {
      const probe = await callLocalAgent(localAgent, "/v1/wake-word/status", { timeoutMs: 1500 });
      if (probe.ok && probe.data) {
        return probe.data;
      }
    }
    return {
      ok: true,
      enabled: wakeWordEnabled,
      state: wakeWordEnabled ? "unavailable" : "off",
      backend: "none",
      browser_fallback: true,
      phrases: ["hey ultron", "ultron"],
      last_trigger_at: wakeWordLastTriggerAt,
      last_phrase: wakeWordLastPhrase,
      reason: wakeWordEnabled
        ? "Using browser Web Speech keyword spotting fallback for Hey Ultron / Ultron."
        : "Wake-word listener is off.",
    };
  };

  router.get("/wake-word/status", async (_req: Request, res: Response) => {
    res.json(await getWakeWordStatus());
  });

  router.post("/wake-word/toggle", async (req: Request, res: Response) => {
    const enabled = Boolean(req.body?.enabled);
    wakeWordEnabled = enabled;
    if (!enabled) {
      wakeWordLastTriggerAt = null;
    }
    if (localAgent) {
      const resp = await callLocalAgent(localAgent, "/v1/wake-word/toggle", {
        method: "POST",
        body: { enabled },
        timeoutMs: 1800,
      });
      if (resp.ok && resp.data) {
        pushActivity({
          kind: "session",
          summary: `Wake-word listener ${enabled ? "enabled" : "disabled"} (state=${String(resp.data.state || "unknown")})`,
          status: "ok",
        });
        return res.json(resp.data);
      }
    }
    pushActivity({
      kind: "session",
      summary: `Wake-word listener ${enabled ? "enabled (browser fallback)" : "disabled"}`,
      status: "ok",
    });
    res.json(await getWakeWordStatus());
  });

  router.post("/wake-word/trigger", async (req: Request, res: Response) => {
    const phrase = typeof req.body?.phrase === "string" && req.body.phrase.trim() ? req.body.phrase.trim().slice(0, 60) : "Hey Ultron";
    const ttlSeconds = typeof req.body?.ttl_seconds === "number" ? Math.max(1, Math.min(300, req.body.ttl_seconds)) : 30;
    wakeWordEnabled = true;
    wakeWordLastTriggerAt = Math.floor(Date.now() / 1000);
    wakeWordLastPhrase = phrase;
    if (localAgent) {
      const resp = await callLocalAgent(localAgent, "/v1/wake-word/trigger", {
        method: "POST",
        body: { phrase, ttl_seconds: ttlSeconds },
        timeoutMs: 1800,
      });
      if (resp.ok && resp.data) {
        return res.json(resp.data);
      }
    }
    res.json({
      ok: true,
      enabled: true,
      state: "awake",
      backend: "none",
      browser_fallback: true,
      last_trigger_at: wakeWordLastTriggerAt,
      last_phrase: wakeWordLastPhrase,
      awake_remaining_sec: ttlSeconds,
      reason: "Wake phrase detected; follow-up listening window active.",
    });
  });

  // -------------------------------------------------------------------------
  // Priority Global Stop & Interruption
  // -------------------------------------------------------------------------

  router.post("/stop", async (req: Request, res: Response) => {
    const reason = redactSecrets(String(req.body?.reason || "User triggered priority Stop."));
    const result = await triggerGlobalStop(reason);
    res.json({
      ...result,
      session: sessionManager.getSessionSnapshot(Boolean(localAgent)),
      task: sessionManager.getTaskSnapshot(),
    });
  });

  // -------------------------------------------------------------------------
  // Real-time Companion Streaming Chat (Gemini + Offline Ollama)
  // -------------------------------------------------------------------------

  router.post("/chat/stream", async (req: Request, res: Response) => {
    const rawMessages = Array.isArray(req.body?.messages) ? req.body.messages : [];
    const messages: CompanionChatMessage[] = rawMessages
      .filter((m: unknown) => typeof m === "object" && m !== null)
      .map((m: Record<string, unknown>) => ({
        role: (m.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
        content: String(m.content || "").slice(0, 6000),
      }))
      .filter((m: CompanionChatMessage) => m.content.trim().length > 0);

    if (messages.length === 0) {
      return res.status(400).json({ error: "At least one message is required." });
    }

    const language = parseLanguage(req.body?.language);
    const providerMode = String(req.body?.provider || "auto");
    // Respect strict screen-privacy rule: attach screen frame only when explicitly authorized
    const allowScreenForGemini =
      req.body?.geminiVisionAuthorized === true || sessionManager.isGeminiVisionAuthorized();
    const screenFrameDataUrl =
      allowScreenForGemini && typeof req.body?.screenFrameDataUrl === "string"
        ? req.body.screenFrameDataUrl
        : undefined;
    const ocrText =
      allowScreenForGemini && typeof req.body?.ocrText === "string" ? req.body.ocrText : undefined;
    const accessibilitySummary =
      allowScreenForGemini && typeof req.body?.accessibilitySummary === "string"
        ? req.body.accessibilitySummary
        : undefined;
    const screenReaderMode = Boolean(req.body?.screenReaderMode);

    const controller = new AbortController();
    activeControllers.add(controller);
    const startGen = deps.getInterruptGeneration();
    sessionManager.setSessionState("processing");

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const writeEvent = (payload: Record<string, unknown>) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    req.on("close", () => {
      controller.abort();
      activeControllers.delete(controller);
    });

    try {
      // UVIB Automatic UAE Handoff & Reliability/Control Intercept for /v1/companion/chat/stream
      const lastUserMessage = [...messages].reverse().find((m) => m.role === "user")?.content?.trim() || "";
      const conversationId = typeof req.body?.conversationId === "string" ? req.body.conversationId : undefined;
      if (voiceBridge && req.body?.skipUaeHandoff !== true && lastUserMessage) {
        const handoff = voiceBridge.shouldHandoffToUae(lastUserMessage);
        const isReliability = Boolean(parseReliabilityVoiceCommand(lastUserMessage));
        const isControl = Boolean(parseVoiceControlCommand(lastUserMessage));
        const userId = resolveReqUserId(req);
        const activeCtx = voiceBridge.getContext(userId, conversationId);
        const isPendingApproval = Boolean(activeCtx?.pendingApproval && parseVoiceApprovalDecision(lastUserMessage));

        if (handoff.handoff || isReliability || isControl || isPendingApproval) {
          const unified = await voiceBridge.processTurn({
            userId,
            transcript: lastUserMessage,
            conversationId,
            interactionMode: "companion",
            languageOverride: toDetectedLang(language),
            signal: controller.signal,
          });
          writeEvent({
            meta: {
              provider: unified.routing_target === "uae" ? "uae" : unified.routing_target,
              model: "universal-action-engine",
              generation: startGen,
            },
          });
          writeEvent({
            uaeHandoff: unified.routing_target === "uae",
            unified,
            task_id: unified.task_id,
            plan: unified.plan,
            pendingApprovals: unified.pendingApprovals,
          });
          if (unified.spoken_response) {
            writeEvent({ delta: unified.spoken_response });
          }
          writeEvent({
            done: true,
            provider: unified.routing_target === "uae" ? "uae" : unified.routing_target,
            uaeHandoff: unified.routing_target === "uae",
            unified,
          });
          return;
        }
      }

      const prefer = process.env.ULTRON_PREFER_PROVIDER?.trim().toLowerCase();
      const useOllamaOnly =
        providerMode === "ollama" ||
        (providerMode === "auto" && !isGeminiConfigured() && !isNvidiaConfigured());

      let handled = false;
      let yieldedAny = false;

      if (!useOllamaOnly && isGeminiConfigured() && prefer !== "nvidia") {
        const activeModel = getActiveGeminiTextModel();
        try {
          writeEvent({ meta: { provider: "gemini", model: activeModel, generation: startGen } });
          for await (const chunk of streamCompanionReply({
            messages,
            language,
            screenFrameDataUrl,
            ocrText,
            accessibilitySummary,
            localAgentConnected: Boolean(localAgent),
            screenReaderMode,
            signal: controller.signal,
          })) {
            if (controller.signal.aborted || deps.getInterruptGeneration() !== startGen) {
              writeEvent({ interrupted: true, done: true });
              handled = true;
              break;
            }
            if (chunk.delta) {
              yieldedAny = true;
              writeEvent({ delta: chunk.delta });
            }
          }
          if (!handled) {
            pushActivity({
              kind: "chat",
              summary: `Gemini reply (${activeModel}, ${language}${screenFrameDataUrl ? ", with authorized screen frame" : ""})`,
              status: "ok",
            });
            writeEvent({ done: true, provider: "gemini", model: activeModel });
            handled = true;
          }
        } catch (geminiErr) {
          if (controller.signal.aborted || deps.getInterruptGeneration() !== startGen) {
            writeEvent({ interrupted: true, done: true });
            handled = true;
          } else if (yieldedAny) {
            throw geminiErr;
          }
          // Otherwise fall through to NVIDIA NIM -> Ollama
        }
      }

      if (!handled && !useOllamaOnly && isNvidiaConfigured() && !controller.signal.aborted) {
        const nv = getNvidiaStatus();
        try {
          writeEvent({ meta: { provider: "nvidia", model: nv.defaultModel, generation: startGen } });
          const systemPrompt = [
            "You are ULTRON, a desktop AI assistant on Ubuntu Linux.",
            language === "ta-IN"
              ? "Respond natively in Tamil (தமிழ்)."
              : language === "ta-Latn"
                ? "Respond in conversational Tanglish (Tamil written in English script)."
                : "Provide clear, concise, and accurate responses.",
            ocrText ? `Visible Screen Context:\n${ocrText}` : "",
            accessibilitySummary ? `Accessibility Tree Context:\n${accessibilitySummary}` : "",
          ]
            .filter(Boolean)
            .join("\n\n");
          for await (const chunk of streamNvidiaChat({
            messages: messages.map((m) => ({ role: m.role, content: m.content })),
            systemPrompt,
            signal: controller.signal,
          })) {
            if (controller.signal.aborted || deps.getInterruptGeneration() !== startGen) {
              writeEvent({ interrupted: true, done: true });
              handled = true;
              break;
            }
            if (chunk.delta) {
              yieldedAny = true;
              writeEvent({ delta: chunk.delta });
            }
          }
          if (!handled) {
            pushActivity({
              kind: "chat",
              summary: `NVIDIA NIM fallback reply (${nv.defaultModel}, ${language})`,
              status: "ok",
            });
            writeEvent({ done: true, provider: "nvidia", model: nv.defaultModel });
            handled = true;
          }
        } catch (nvidiaErr) {
          if (controller.signal.aborted || deps.getInterruptGeneration() !== startGen) {
            writeEvent({ interrupted: true, done: true });
            handled = true;
          } else if (yieldedAny) {
            throw nvidiaErr;
          }
          // Otherwise fall through to Ollama
        }
      }

      if (!handled) {
        const ollamaUrl = process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434";
        const ollamaModel =
          typeof req.body?.ollamaModel === "string" && req.body.ollamaModel.trim()
            ? req.body.ollamaModel.trim()
            : process.env.OLLAMA_MODEL?.trim() || "qwen3.5:2b";
        const ollamaStatus = await checkOllamaStatus(ollamaUrl);

        if (ollamaStatus.reachable) {
          const activeModel = ollamaStatus.models.includes(ollamaModel)
            ? ollamaModel
            : ollamaStatus.models[0] || ollamaModel;
          writeEvent({ meta: { provider: "ollama", model: activeModel, generation: startGen } });
          for await (const chunk of streamOllamaReply({
            baseUrl: ollamaUrl,
            model: activeModel,
            messages,
            language,
            ocrText,
            localAgentConnected: Boolean(localAgent),
            signal: controller.signal,
          })) {
            if (controller.signal.aborted || deps.getInterruptGeneration() !== startGen) {
              writeEvent({ interrupted: true, done: true });
              break;
            }
            if (chunk.delta) {
              writeEvent({ delta: chunk.delta });
            }
          }
          pushActivity({
            kind: "chat",
            summary: `Offline Ollama reply (${activeModel}, ${language})`,
            status: "ok",
          });
          writeEvent({ done: true, provider: "ollama" });
        } else {
          const notice =
            language === "ta-IN"
              ? "சர்வரில் GEMINI_API_KEY அமைக்கப்படவில்லை மற்றும் உள்ளூர் Ollama இயங்கவில்லை. சோதனை செய்ய GEMINI_API_KEY ஐ சர்வரில் அமைக்கவும் அல்லது உள்ளூர் Ollama ஐ இயக்கவும். குரல் நிறுத்தம், அணுகல்தன்மை அமைப்புகள் மற்றும் Smart Screen Reader உலாவியில் நேரடியாக செயல்படுகின்றன."
              : language === "ta-Latn"
                ? "Server-la GEMINI_API_KEY set pannala, offline Ollama-um reachable illa. Live Gemini intelligence-ku server environment-la GEMINI_API_KEY set pannunga, illati local Ollama run pannunga. Voice Stop, Accessibility controls, Smart Screen Reader browser-laye work aagum."
                : "Neither GEMINI_API_KEY (server environment) nor a local Ollama server is currently reachable, so live LLM generation is unavailable. Configure GEMINI_API_KEY on the server or start local Ollama for offline chat. Desktop Session Controls, Task State Machine, Smart Screen Reader, Accessibility settings, and the Local Linux Agent bridge remain ready.";
          writeEvent({
            meta: { provider: "unconfigured", model: "none", generation: startGen },
          });
          writeEvent({ delta: notice, warning: "No live AI provider configured" });
          writeEvent({ done: true, provider: "unconfigured" });
          pushActivity({
            kind: "chat",
            summary: "Reported unconfigured AI provider honestly (no GEMINI_API_KEY or Ollama)",
            status: "blocked",
          });
        }
      }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : "Streaming error");
      if (!controller.signal.aborted) {
        writeEvent({ error: msg, done: true });
        pushActivity({ kind: "chat", summary: `Stream error: ${msg}`, status: "error" });
      }
    } finally {
      activeControllers.delete(controller);
      if (deps.getInterruptGeneration() === startGen) {
        sessionManager.resume(Boolean(localAgent));
      }
      if (!res.writableEnded) {
        res.write("data: [DONE]\n\n");
        res.end();
      }
    }
  });

  // -------------------------------------------------------------------------
  // Multimodal Screen Analysis (ephemeral — requires explicit user authorization)
  // -------------------------------------------------------------------------

  router.post("/vision/analyze", async (req: Request, res: Response) => {
    const explicitlyAuthorized = req.body?.authorized === true || sessionManager.isGeminiVisionAuthorized();
    if (!explicitlyAuthorized) {
      pushActivity({
        kind: "vision",
        summary: "Blocked sending private screen frame to Gemini without explicit user authorization.",
        status: "blocked",
      });
      return res.status(403).json({
        error: "Screen analysis requires explicit user authorization before sending frames to Gemini.",
      });
    }

    const language = parseLanguage(req.body?.language);
    const imageDataUrl = typeof req.body?.imageDataUrl === "string" ? req.body.imageDataUrl : undefined;
    const ocrText = typeof req.body?.ocrText === "string" ? req.body.ocrText : undefined;
    const accessibilitySummary =
      typeof req.body?.accessibilitySummary === "string" ? req.body.accessibilitySummary : undefined;
    const prompt = typeof req.body?.prompt === "string" ? req.body.prompt : undefined;

    sessionManager.setSessionState("processing");
    try {
      const analysis = await analyzeScreenFrame({
        imageDataUrl,
        ocrText,
        accessibilitySummary,
        prompt,
        language,
      });

      if (analysis.controls.length > 0) {
        sessionManager.visual.updateVisionControls(
          analysis.controls.map((c) => ({
            label: c.label,
            description: c.description,
            tier: "ocr_visual",
            x: c.x,
            y: c.y,
          })),
        );
      }

      sessionManager.resume(Boolean(localAgent));
      pushActivity({
        kind: "vision",
        summary: `Ephemeral screen analysis (${analysis.source}): ${analysis.visibleApp}`,
        status: analysis.source === "gemini" ? "ok" : "blocked",
      });
      res.json(analysis);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : "Vision analysis failed.");
      sessionManager.setSessionState("error", { error: msg });
      pushActivity({ kind: "vision", summary: `Vision error: ${msg}`, status: "error" });
      res.status(502).json({ error: msg });
    }
  });

  // -------------------------------------------------------------------------
  // Structured Task Planner (allowlisted tools only)
  // -------------------------------------------------------------------------

  router.post("/plan", async (req: Request, res: Response) => {
    const requestText = String(req.body?.request || "").trim();
    if (!requestText) {
      return res.status(400).json({ error: "Task request text is required." });
    }
    const language = parseLanguage(req.body?.language);
    const screenSummary = typeof req.body?.screenSummary === "string" ? req.body.screenSummary : undefined;

    try {
      const plan = await planCompanionTask({
        request: requestText,
        screenSummary,
        localAgentConnected: Boolean(localAgent),
        language,
      });

      const validatedSteps = plan.steps.map((step) => {
        const validation = validateToolArguments(step.tool, step.args);
        return {
          ...step,
          args: validation.ok ? validation.args : step.args,
          validationError: validation.ok ? undefined : validation.error,
        };
      });

      pushActivity({
        kind: "tool",
        summary: `Planned ${validatedSteps.length} step(s) for: ${requestText.slice(0, 80)}`,
        status: plan.source === "gemini" ? "ok" : "pending",
      });

      res.json({ ...plan, steps: validatedSteps });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : "Task planning failed.");
      res.status(502).json({ error: msg });
    }
  });

  // -------------------------------------------------------------------------
  // Allowlisted Tool Execution & Parameter-Bound Approvals
  // -------------------------------------------------------------------------

  router.post("/tools/execute", async (req: Request, res: Response) => {
    const tool = String(req.body?.tool || "").trim();
    const rawArgs = req.body?.args;
    const summary = typeof req.body?.summary === "string" ? req.body.summary : undefined;
    const autoApproveMedium = Boolean(req.body?.autoApproveMedium);
    const requireFreshScreen = Boolean(req.body?.requireFreshScreen);

    const validation = validateToolArguments(tool, rawArgs);
    if (!validation.ok) {
      pushActivity({
        kind: "tool",
        summary: `Blocked invalid tool request (${tool}): ${validation.error}`,
        status: "blocked",
      });
      return res.status(400).json({ ok: false, status: "blocked", error: validation.error });
    }

    // Stale-screen safety guard: never act visually on stale frames without rechecking
    if (requireFreshScreen && !sessionManager.visual.isFresh()) {
      return res.status(409).json({
        ok: false,
        status: "stale_screen",
        executed: false,
        detail: "Screen context is stale or empty. Capture a fresh screen frame before executing visual actions.",
      });
    }

    const def = ALLOWLISTED_TOOLS[tool];
    const currentGen = deps.getInterruptGeneration();

    // Low-confidence click guard: always require clarification/confirmation if confidence < 0.65
    const isClickTool = tool === "click_element" || tool === "double_click_element" || tool === "right_click_element";
    const confidence = typeof validation.args.confidence === "number" ? validation.args.confidence : undefined;
    const lowConfidence = isClickTool && confidence !== undefined && confidence < 0.65;

    // High-risk actions ALWAYS require explicit parameter-bound confirmation.
    // Medium-risk actions require confirmation unless explicitly trusted AND not low-confidence.
    const needsApproval =
      def.riskLevel === "high" || lowConfidence || (def.riskLevel === "medium" && !autoApproveMedium);

    if (needsApproval) {
      const approval = approvalStore.create({
        tool,
        args: validation.args,
        summary: lowConfidence
          ? `${summary || def.label} — Low target confidence (${Math.round((confidence || 0) * 100)}%). Clarify or approve explicitly.`
          : summary || `${def.label} (${def.riskLevel} risk)`,
        generation: currentGen,
      });
      pushActivity({
        kind: "approval",
        summary: `Confirmation required for ${def.label} (${def.riskLevel} risk)`,
        status: "pending",
        riskLevel: def.riskLevel,
      });
      return res.status(202).json({
        ok: true,
        status: "approval_required",
        executed: false,
        needsClarification: lowConfidence,
        approval,
      });
    }

    const outcome = await executeOnLocalAgent(tool, validation.args, currentGen);
    pushActivity({
      kind: "tool",
      summary: `${def.label}: ${outcome.detail}`,
      status: outcome.status === "executed" ? "ok" : outcome.status === "cancelled" ? "cancelled" : "blocked",
      riskLevel: def.riskLevel,
    });
    res.json({ ok: outcome.executed, ...outcome });
  });

  router.get("/approvals", (_req: Request, res: Response) => {
    res.json({ approvals: approvalStore.list() });
  });

  async function decideApproval(
    approvalId: string,
    decision: VoiceApprovalDecision,
    expectedHash?: string,
  ): Promise<{
    httpStatus: number;
    payload: Record<string, unknown>;
    executed: boolean;
    status: string;
    detail: string;
    tool?: string;
    args?: Record<string, unknown>;
    label?: string;
  }> {
    const currentGen = deps.getInterruptGeneration();
    const verdict = approvalStore.decide(approvalId, decision, currentGen, expectedHash);

    if (!verdict.ok || !verdict.record) {
      const errMsg = verdict.error || "Approval decision failed.";
      pushActivity({
        kind: "approval",
        summary: `Approval decision rejected: ${errMsg}`,
        status: "blocked",
      });
      return {
        httpStatus: 409,
        payload: { ok: false, error: errMsg, approval: verdict.record },
        executed: false,
        status: "conflict",
        detail: errMsg,
      };
    }

    const currentTask = sessionManager.getTaskSnapshot();
    const linkedStepIndex = currentTask.steps.findIndex((s) => s.approvalId === approvalId);

    if (decision === "reject") {
      if (linkedStepIndex >= 0) {
        currentTask.steps[linkedStepIndex].status = "cancelled";
        sessionManager.updateTaskState({
          state: "CANCELLED",
          steps: currentTask.steps,
          verificationStatus: `Step ${linkedStepIndex + 1} rejected by user.`,
        });
      }
      pushActivity({
        kind: "approval",
        summary: `User rejected ${verdict.record.label}`,
        status: "cancelled",
        riskLevel: verdict.record.riskLevel,
      });
      return {
        httpStatus: 200,
        payload: {
          ok: true,
          status: "rejected",
          executed: false,
          approval: verdict.record,
          task: sessionManager.getTaskSnapshot(),
        },
        executed: false,
        status: "rejected",
        detail: `Cancelled "${verdict.record.summary}".`,
        tool: verdict.record.tool,
        args: verdict.record.args,
        label: verdict.record.label,
      };
    }

    if (linkedStepIndex >= 0) {
      currentTask.steps[linkedStepIndex].status = "executing";
      sessionManager.updateTaskState({
        state: "EXECUTING",
        currentStepIndex: linkedStepIndex,
        steps: currentTask.steps,
        verificationStatus: `Executing approved step ${linkedStepIndex + 1}...`,
      });
    }

    const outcome = await executeOnLocalAgent(verdict.record.tool, verdict.record.args, currentGen);

    if (linkedStepIndex >= 0) {
      const step = currentTask.steps[linkedStepIndex];
      if (outcome.executed) {
        step.status = "completed";
        step.verificationResult = outcome.detail;
        const allDone = currentTask.steps.every((s) => s.status === "completed");
        sessionManager.updateTaskState({
          state: allDone ? "COMPLETED" : "VERIFYING",
          currentStepIndex: linkedStepIndex,
          steps: currentTask.steps,
          verificationStatus: `Verified: ${outcome.detail}`,
        });
      } else {
        step.status = "failed";
        step.error = outcome.detail;
        sessionManager.updateTaskState({
          state: "FAILED",
          currentStepIndex: linkedStepIndex,
          steps: currentTask.steps,
          error: outcome.detail,
          recoverySuggestion:
            outcome.status === "requires_local_agent"
              ? "Pair local_agent/ultron_linux_agent.py in Linux Bridge to execute approved desktop actions."
              : "Review the error message and retry when ready.",
          verificationStatus: `Step ${linkedStepIndex + 1} failed`,
        });
      }
    }

    pushActivity({
      kind: "tool",
      summary: `Approved ${verdict.record.label}: ${outcome.detail}`,
      status: outcome.executed ? "ok" : "blocked",
      riskLevel: verdict.record.riskLevel,
    });
    return {
      httpStatus: 200,
      payload: {
        ok: outcome.executed,
        approval: verdict.record,
        task: sessionManager.getTaskSnapshot(),
        session: sessionManager.getSessionSnapshot(Boolean(localAgent)),
        ...outcome,
      },
      executed: outcome.executed,
      status: outcome.status,
      detail: outcome.detail,
      tool: verdict.record.tool,
      args: verdict.record.args,
      label: verdict.record.label,
    };
  }

  async function resolvePendingApprovalByVoice(
    rawText: string,
    onStage?: (ev: VoiceCommandStageEvent) => void,
    context?: {
      conversationId?: string;
      previousAssistantMessage?: string;
      previousUserMessage?: string;
    },
  ): Promise<VoiceApprovalResolutionReport> {
    const decision = parseVoiceApprovalDecision(rawText);
    if (!decision) return { matched: false };

    const isTamilScript = /[\u0B80-\u0BFF]/.test(rawText);
    const isTanglish = /\b(aamam|aama|ama|amam|seri|sari|venda|vendam|venam|illai|illa|pannu|pannunga|rattu|ratthu)\b/i.test(rawText);

    const pending = approvalStore
      .list()
      .filter((a) => a.status === "pending");

    if (pending.length === 0) {
      const convKey = normalizeConvKey(context?.conversationId);
      const proposed =
        getPendingProposedAction(convKey) ??
        extractProposedActionCommand(context?.previousAssistantMessage, context?.previousUserMessage);
      if (!proposed) return { matched: false };

      clearPendingProposedAction(convKey);

      if (decision === "reject") {
        const reply = isTamilScript
          ? `ரத்து செய்யப்பட்டது: "${proposed.intentSummary}" இயக்கப்படவில்லை.`
          : isTanglish
            ? `Cancel pannitten: "${proposed.intentSummary}" run pannala.`
            : `Cancelled "${proposed.intentSummary}".`;
        onStage?.({
          stage: "completed",
          label: "Action cancelled",
          detail: reply,
          tool: proposed.tool,
        });
        return {
          matched: true,
          decision: "reject",
          ok: true,
          status: "cancelled",
          executed: false,
          reply,
          tool: proposed.tool,
          args: proposed.args,
        };
      }

      const execReport = await executeParsedDesktopCommand(proposed, rawText, onStage);
      return {
        matched: true,
        decision: "approve",
        approvalId: execReport.approvalId,
        ok: execReport.ok,
        status: execReport.finalStage,
        executed: execReport.executed,
        reply: execReport.reply,
        tool: proposed.tool,
        args: proposed.args,
      };
    }

    // Resolve the most recent pending approval (list() returns newest-first).
    const target = pending.reduce((latest, item) =>
      item.createdAt >= latest.createdAt ? item : latest,
    );

    onStage?.({
      stage: "command_understood",
      label: decision === "approve" ? "Voice confirmation received" : "Voice cancellation received",
      detail: `${decision === "approve" ? "Approving" : "Rejecting"} pending action "${target.summary}" (${target.id})`,
      tool: target.tool,
      args: target.args,
    });

    const result = await decideApproval(target.id, decision);

    if (decision === "reject") {
      const reply = isTamilScript
        ? `ரத்து செய்யப்பட்டது: "${target.summary}" இயக்கப்படவில்லை.`
        : isTanglish
          ? `Cancel pannitten: "${target.summary}" run pannala.`
          : `Cancelled "${target.summary}". It was not executed.`;
      onStage?.({
        stage: "completed",
        label: "Action cancelled",
        detail: reply,
        tool: target.tool,
      });
      return {
        matched: true,
        decision,
        approvalId: target.id,
        ok: result.httpStatus === 200,
        status: result.status,
        executed: false,
        reply,
        tool: target.tool,
        args: target.args,
      };
    }

    if (result.executed) {
      const reply = isTamilScript
        ? `உறுதி செய்யப்பட்டது. "${target.summary}" இயக்கப்பட்டது: ${result.detail}`
        : isTanglish
          ? `Confirm pannitten. "${target.summary}" run aayiduchu: ${result.detail}`
          : `Confirmed and executed "${target.summary}": ${result.detail}`;
      onStage?.({
        stage: "completed",
        label: "Approved action executed",
        detail: result.detail,
        tool: target.tool,
      });
      return {
        matched: true,
        decision,
        approvalId: target.id,
        ok: true,
        status: result.status,
        executed: true,
        reply,
        tool: target.tool,
        args: target.args,
      };
    }

    const stage: ExecutionStage =
      result.status === "requires_local_agent" ? "local_agent_disconnected" : "failed";
    const reply = isTamilScript
      ? `உறுதி செய்யப்பட்டது, ஆனால் "${target.summary}" இயக்க முடியவில்லை: ${result.detail}`
      : isTanglish
        ? `Confirm pannitten, aana "${target.summary}" run panna mudiyala: ${result.detail}`
        : `Confirmed "${target.summary}", but it could not execute: ${result.detail}`;
    onStage?.({
      stage,
      label: stage === "local_agent_disconnected" ? "Local agent disconnected" : "Failed",
      detail: result.detail,
      tool: target.tool,
    });
    return {
      matched: true,
      decision,
      approvalId: target.id,
      ok: false,
      status: result.status,
      executed: false,
      reply,
      tool: target.tool,
      args: target.args,
    };
  }

  router.post("/approvals/:id/decide", async (req: Request, res: Response) => {
    const decision = req.body?.decision === "approve" ? "approve" : req.body?.decision === "reject" ? "reject" : null;
    if (!decision) {
      return res.status(400).json({ ok: false, error: "decision must be 'approve' or 'reject'." });
    }
    const expectedHash = typeof req.body?.actionHash === "string" ? req.body.actionHash : undefined;
    const outcome = await decideApproval(req.params.id, decision, expectedHash);
    res.status(outcome.httpStatus).json(outcome.payload);
  });

  // -------------------------------------------------------------------------
  // Gemini Speech (TTS + STT) & Smart Screen Reader
  // -------------------------------------------------------------------------

  router.post("/tts", async (req: Request, res: Response) => {
    if (!isGeminiConfigured()) {
      return res.status(503).json({
        fallback: "browser",
        detail: "GEMINI_API_KEY is not configured on the server. Using browser voice synthesis fallback.",
      });
    }
    const text = String(req.body?.text || "").trim();
    if (!text) {
      return res.status(400).json({ detail: "Text is required." });
    }
    const language = parseLanguage(req.body?.language);
    const voice = typeof req.body?.voice === "string" ? req.body.voice : undefined;

    try {
      const audio = await synthesizeGeminiSpeech({ text, language, voice });
      res.json(audio);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : "Gemini TTS failed.");
      res.status(502).json({ fallback: "browser", detail: msg });
    }
  });

  router.post("/transcribe", async (req: Request, res: Response) => {
    if (!isGeminiConfigured()) {
      return res.status(503).json({
        fallback: "browser",
        detail: "GEMINI_API_KEY is not configured on the server. Use browser Web Speech recognition.",
      });
    }
    const audioBase64 = String(req.body?.audioBase64 || "");
    const mimeType = String(req.body?.mimeType || "audio/webm");
    const language = parseLanguage(req.body?.language);

    try {
      const result = await transcribeGeminiAudio({ audioBase64, mimeType, language });
      res.json(result);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : "Gemini transcription failed.");
      res.status(502).json({ detail: msg });
    }
  });

  router.post("/read-aloud", async (req: Request, res: Response) => {
    const rawText = String(req.body?.text || "").trim();
    if (!rawText) {
      return res.status(400).json({ error: "Provide screen text, OCR text, or selected text to read aloud." });
    }
    const sections = splitReadableSections(rawText);
    const totalSentences = sections.reduce((sum, s) => sum + s.sentences.length, 0);

    pushActivity({
      kind: "reader",
      summary: `Prepared Smart Screen Reader queue (${sections.length} section(s), ${totalSentences} sentence(s))`,
      status: "ok",
    });

    res.json({
      sections,
      totalSections: sections.length,
      totalSentences,
    });
  });

  // -------------------------------------------------------------------------
  // Direct Natural-Language Voice Command Execution (Verified Linux Actions)
  // -------------------------------------------------------------------------

  router.post("/voice-command", async (req: Request, res: Response) => {
    const command = String(req.body?.command || "").trim();
    if (!command) {
      return res.status(400).json({ ok: false, error: "Command text is required." });
    }
    const conversationId = typeof req.body?.conversationId === "string" ? req.body.conversationId : undefined;
    const reqLanguage = req.body?.language ? toDetectedLang(parseLanguage(req.body.language)) : undefined;
    if (voiceBridge) {
      const userId = resolveReqUserId(req);
      const handoff = voiceBridge.shouldHandoffToUae(command);
      const isReliability = Boolean(parseReliabilityVoiceCommand(command));
      const isControl = Boolean(parseVoiceControlCommand(command));
      const existingCtx = voiceBridge.getContext(userId, conversationId);
      const isPendingApproval = Boolean(existingCtx?.pendingApproval && parseVoiceApprovalDecision(command));

      if (handoff.handoff || isReliability || isControl || isPendingApproval) {
        const unified = await voiceBridge.processTurn({
          userId,
          transcript: command,
          conversationId,
          interactionMode: "companion",
          languageOverride: reqLanguage,
        });
        const finalStage: ExecutionStage =
          unified.permission_status === "approval_required"
            ? "permission_required"
            : unified.verification_status === "verified" && unified.ok
              ? "completed"
              : unified.ok
                ? "verifying_result"
                : "failed";
        return res.json({
          matched: true,
          ok: unified.ok,
          executed: unified.verification_status === "verified" && unified.execution_status === "completed",
          verified: unified.verification_status === "verified",
          finalStage,
          reply: unified.spoken_response,
          stages: [
            { stage: "command_received", label: "Command received", detail: unified.recognized_text },
            { stage: "command_understood", label: unified.detected_intent, detail: `Routed to ${unified.routing_target}` },
            { stage: finalStage, label: unified.execution_status, detail: unified.spoken_response },
          ],
          task_id: unified.task_id,
          routing_target: unified.routing_target,
          plan: unified.plan,
          pendingApprovals: unified.pendingApprovals,
          unified,
          session: sessionManager.getSessionSnapshot(Boolean(localAgent)),
          approvals: approvalStore.list(),
        });
      }
    }
    const report = await executeVoiceDesktopCommand(command);
    res.json({
      ...report,
      session: sessionManager.getSessionSnapshot(Boolean(localAgent)),
      approvals: approvalStore.list(),
    });
  });

  // -------------------------------------------------------------------------
  // Ephemeral Session Activity History (Secrets & Screenshots Never Stored)
  // -------------------------------------------------------------------------

  router.get("/history", (_req: Request, res: Response) => {
    res.json({ history: activityHistory });
  });

  router.delete("/history", (_req: Request, res: Response) => {
    activityHistory.length = 0;
    res.json({ ok: true, cleared: true });
  });

  const getScreenStatus = () => {
    const snap = sessionManager.getSessionSnapshot(Boolean(localAgent));
    const ocrText = sessionManager.visual.getOcrText();
    const nodes = sessionManager.visual.getAccessibilityNodes();
    const meta = sessionManager.visual.getFrameMetadata();
    const accessibilitySummary = nodes
      .slice(0, 40)
      .map((n) => `${n.role}: ${n.name}`)
      .join("\n");
    return {
      permissionGranted: snap.screenPermissionGranted,
      geminiVisionAuthorized: snap.geminiVisionAuthorized,
      hasFreshFrame: sessionManager.visual.isFresh(),
      hasOcr: ocrText.trim().length > 0,
      hasAccessibility: nodes.length > 0,
      ocrText,
      accessibilitySummary,
      activeWindow: meta.activeWindow ?? undefined,
      screenWidth: meta.width ?? undefined,
      screenHeight: meta.height ?? undefined,
      normalizedBounds: meta.normalizedBounds,
      clipboardPreview: meta.clipboardPreview ?? null,
    };
  };

  const getActiveAiProvider = async () => {
    const ollamaUrl = process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434";
    const ollamaModel = process.env.OLLAMA_MODEL?.trim() || "qwen3.5:2b";
    const prefer = process.env.ULTRON_PREFER_PROVIDER?.trim().toLowerCase();

    if (prefer === "nvidia" && isNvidiaConfigured()) {
      const nv = getNvidiaStatus();
      return {
        provider: "nvidia" as const,
        activeProvider: formatNvidiaSlotLabel(nv.activeKeySlot),
        model: nv.defaultModel,
        activeKeySlot: nv.activeKeySlot,
        ollamaReachable: false,
        ollamaBaseUrl: ollamaUrl,
      };
    }

    if (isGeminiConfigured() && prefer !== "ollama" && prefer !== "nvidia") {
      return {
        provider: "gemini" as const,
        activeProvider: "Gemini",
        model: getActiveGeminiTextModel(),
        ollamaReachable: false,
        ollamaBaseUrl: ollamaUrl,
      };
    }

    if (isNvidiaConfigured() && prefer !== "ollama") {
      const nv = getNvidiaStatus();
      return {
        provider: "nvidia" as const,
        activeProvider: formatNvidiaSlotLabel(nv.activeKeySlot),
        model: nv.defaultModel,
        activeKeySlot: nv.activeKeySlot,
        ollamaReachable: false,
        ollamaBaseUrl: ollamaUrl,
      };
    }

    const omniUrl = process.env.OMNIROUTE_URL?.trim();
    const [ollama, omni] = await Promise.all([
      getCachedOllama(ollamaUrl),
      omniUrl ? getCachedOmniRoute(omniUrl) : Promise.resolve(null),
    ]);
    if (omni?.reachable) {
      return {
        provider: "omniroute" as const,
        activeProvider: "OmniRoute",
        model: omni.model,
        ollamaReachable: ollama.reachable,
        ollamaBaseUrl: ollamaUrl,
      };
    }
    if (ollama.reachable) {
      const activeModel = ollama.models.includes(ollamaModel)
        ? ollamaModel
        : ollama.models[0] || ollamaModel;
      return {
        provider: "ollama" as const,
        activeProvider: "Ollama",
        model: activeModel,
        ollamaReachable: true,
        ollamaBaseUrl: ollamaUrl,
      };
    }

    return {
      provider: "unconfigured" as const,
      activeProvider: "Unconfigured",
      model: "none",
      ollamaReachable: false,
      ollamaBaseUrl: ollamaUrl,
    };
  };

  const loopbackCache = new Map<
    string,
    { reachable: boolean; checkedAt: number; models?: string[]; model?: string; error?: string; warnedOffline?: boolean }
  >();
  const LOOPBACK_DOWN_TTL_MS = 30_000;
  const LOOPBACK_UP_TTL_MS = 15_000;

  const getCachedOmniRoute = async (omniUrl: string) => {
    const key = `omni:${omniUrl}`;
    const now = Date.now();
    const cached = loopbackCache.get(key);
    if (cached && now - cached.checkedAt < (cached.reachable ? LOOPBACK_UP_TTL_MS : LOOPBACK_DOWN_TTL_MS)) {
      return { reachable: cached.reachable, model: cached.model || "ultron-free", error: cached.error, fromCache: true };
    }
    const status = await checkOmniRouteStatus(omniUrl);
    loopbackCache.set(key, {
      reachable: status.reachable,
      checkedAt: now,
      model: status.model,
      error: status.error,
      warnedOffline: cached?.reachable === false ? cached.warnedOffline : false,
    });
    return { reachable: status.reachable, model: status.model, error: status.error, fromCache: false };
  };

  const getCachedOllama = async (ollamaUrl: string) => {
    const key = `ollama:${ollamaUrl}`;
    const now = Date.now();
    const cached = loopbackCache.get(key);
    if (cached && now - cached.checkedAt < (cached.reachable ? LOOPBACK_UP_TTL_MS : LOOPBACK_DOWN_TTL_MS)) {
      return { reachable: cached.reachable, models: cached.models || [], error: cached.error, fromCache: true };
    }
    const status = await checkOllamaStatus(ollamaUrl);
    loopbackCache.set(key, {
      reachable: status.reachable,
      checkedAt: now,
      models: status.models,
      error: status.error,
      warnedOffline: cached?.reachable === false ? cached.warnedOffline : false,
    });
    return { reachable: status.reachable, models: status.models, error: status.error, fromCache: false };
  };

  const streamConversation: CompanionRuntime["streamConversation"] = async (params) => {
    const startGen = deps.getInterruptGeneration();
    const controller = new AbortController();
    activeControllers.add(controller);
    const onParentAbort = () => controller.abort();
    params.signal?.addEventListener("abort", onParentAbort, { once: true });

    const screenStatus = getScreenStatus();
    const allowScreen =
      Boolean(params.includeScreenContext) &&
      (screenStatus.geminiVisionAuthorized || Boolean(params.allowLocalContext));
    const ocrParts = [
      params.activeWindowHint ? `Active window: ${params.activeWindowHint}` : "",
      allowScreen && params.screenContext ? redactSecrets(params.screenContext).slice(0, 1500) : "",
      allowScreen && screenStatus.hasOcr ? screenStatus.ocrText : "",
    ].filter(Boolean);
    const ocrText = ocrParts.length > 0 ? ocrParts.join("\n\n") : undefined;
    const accessibilitySummary =
      allowScreen && screenStatus.hasAccessibility ? screenStatus.accessibilitySummary : undefined;

    try {
      const startedAt = Date.now();
      const defaultTimeoutMs = 12000;
      const geminiTimeoutMs = 20000;
      const prefer = process.env.ULTRON_PREFER_PROVIDER?.trim().toLowerCase();
      let lastProviderError: unknown = null;

      const withInitialTimeout = async <T>(
        label: string,
        timeoutMs: number,
        fn: (attemptSignal: AbortSignal) => Promise<T>,
      ): Promise<T> => {
        const attemptController = new AbortController();
        let timedOut = false;
        const onParentAbort = () => attemptController.abort();
        controller.signal.addEventListener("abort", onParentAbort, { once: true });
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          return await Promise.race([
            fn(attemptController.signal),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                timedOut = true;
                attemptController.abort();
                reject(new Error(`${label} timed out after ${timeoutMs}ms`));
              }, timeoutMs);
            }),
          ]);
        } catch (err) {
          if (timedOut && !(err instanceof Error && err.message.includes("timed out"))) {
            throw new Error(`${label} timed out after ${timeoutMs}ms`);
          }
          throw err;
        } finally {
          if (timer) clearTimeout(timer);
          controller.signal.removeEventListener("abort", onParentAbort);
        }
      };

      const runWithFirstTokenTimeout = async (
        label: string,
        timeoutMs: number,
        makeGen: (attemptSignal: AbortSignal) => AsyncGenerator<{ delta: string; model?: string }>,
      ): Promise<{ ok: boolean; interrupted: boolean; model?: string; error?: unknown }> => {
        const attemptController = new AbortController();
        const onParentAbort = () => attemptController.abort();
        controller.signal.addEventListener("abort", onParentAbort, { once: true });
        let yieldedAny = false;
        let lastModel: string | undefined;
        try {
          const gen = makeGen(attemptController.signal);
          const first = await withInitialTimeout(label, timeoutMs, (sig) => {
            if (sig !== attemptController.signal) {
              sig.addEventListener("abort", () => attemptController.abort(), { once: true });
            }
            return gen.next();
          });
          if (controller.signal.aborted || deps.getInterruptGeneration() !== startGen) {
            return { ok: false, interrupted: true, model: lastModel };
          }
          if (!first.done && first.value) {
            if (first.value.model) lastModel = first.value.model;
            if (first.value.delta) {
              yieldedAny = true;
              params.onDelta(first.value.delta);
            }
          }
          if (!first.done) {
            for await (const chunk of gen) {
              if (controller.signal.aborted || deps.getInterruptGeneration() !== startGen) {
                return { ok: false, interrupted: true, model: chunk.model || lastModel };
              }
              if (chunk.model) lastModel = chunk.model;
              if (chunk.delta) {
                yieldedAny = true;
                params.onDelta(chunk.delta);
              }
            }
          }
          return { ok: yieldedAny, interrupted: false, model: lastModel };
        } catch (err) {
          if (controller.signal.aborted || deps.getInterruptGeneration() !== startGen) {
            return { ok: false, interrupted: true, model: lastModel };
          }
          if (yieldedAny) {
            throw err;
          }
          return { ok: false, interrupted: false, model: lastModel, error: err };
        } finally {
          controller.signal.removeEventListener("abort", onParentAbort);
        }
      };

      const tryOmniRoute = async (): Promise<{
        outcome: "ok" | "interrupted" | "fail" | "skipped";
        model: string;
      }> => {
        const explicitlyConfigured = Boolean(process.env.OMNIROUTE_URL?.trim());
        const omniUrl = process.env.OMNIROUTE_URL?.trim() || "http://127.0.0.1:20128";
        const omniModel =
          process.env.OMNIROUTE_MODEL?.trim() ||
          process.env.OMNIROUTE_MODELS?.split(",")[0]?.trim() ||
          "ultron-free";
        const probe = await getCachedOmniRoute(omniUrl);
        if (!probe.reachable) {
          deps.circuitBreaker?.recordOutcome("omniroute", false, probe.error || "unreachable", null);
          if (explicitlyConfigured && !probe.fromCache) {
            console.warn(`[ultron-chat] OmniRoute unreachable (${omniUrl}): ${probe.error || "offline"}`);
          }
          return { outcome: "skipped", model: omniModel };
        }
        const attemptStart = Date.now();
        const res = await runWithFirstTokenTimeout("OmniRoute", 8000, (sig) =>
          streamOmniRouteReply({
            baseUrl: omniUrl,
            model: omniModel,
            messages: params.messages,
            language: params.language,
            ocrText,
            localAgentConnected: Boolean(localAgent),
            signal: sig,
            timeoutMs: 8000,
          }),
        );
        const elapsed = Date.now() - attemptStart;
        if (res.interrupted) return { outcome: "interrupted", model: omniModel };
        if (res.ok) {
          deps.circuitBreaker?.recordOutcome("omniroute", true, null, elapsed);
          console.info(`[ultron-chat] provider=omniroute model=${omniModel} elapsed=${elapsed}ms total=${Date.now() - startedAt}ms`);
          return { outcome: "ok", model: omniModel };
        }
        if (res.error) lastProviderError = res.error;
        const msg = redactSecrets(res.error instanceof Error ? res.error.message : String(res.error || "no output"));
        deps.circuitBreaker?.recordOutcome("omniroute", false, msg, elapsed);
        console.warn(`[ultron-chat] OmniRoute failed (${omniUrl}, model=${omniModel}, elapsed=${elapsed}ms): ${msg}`);
        return { outcome: "fail", model: omniModel };
      };

      const tryGemini = async (): Promise<{
        outcome: "ok" | "interrupted" | "fail";
        model: string;
      }> => {
        const activeModel = getActiveGeminiTextModel();
        const attemptStart = Date.now();
        const res = await runWithFirstTokenTimeout("Gemini", geminiTimeoutMs, (sig) =>
          streamCompanionReply({
            messages: params.messages,
            language: params.language,
            ocrText,
            accessibilitySummary,
            localAgentConnected: Boolean(localAgent),
            signal: sig,
          }),
        );
        const elapsed = Date.now() - attemptStart;
        const resolvedModel = res.model || activeModel;
        if (res.interrupted) return { outcome: "interrupted", model: resolvedModel };
        if (res.ok) {
          deps.circuitBreaker?.recordOutcome("gemini", true, null, elapsed);
          console.info(`[ultron-chat] provider=gemini model=${resolvedModel} elapsed=${elapsed}ms total=${Date.now() - startedAt}ms`);
          return { outcome: "ok", model: resolvedModel };
        }
        if (res.error) lastProviderError = res.error;
        const msg = redactSecrets(res.error instanceof Error ? res.error.message : String(res.error || "no output"));
        deps.circuitBreaker?.recordOutcome("gemini", false, msg, elapsed);
        console.warn(`[ultron-chat] Gemini failed (${resolvedModel}, elapsed=${elapsed}ms): ${msg}`);
        return { outcome: "fail", model: resolvedModel };
      };

      const tryNvidia = async (): Promise<{
        outcome: "ok" | "interrupted" | "fail";
        model: string;
      }> => {
        const nv = getNvidiaStatus();
        const attemptStart = Date.now();
        const systemPrompt = [
          "You are ULTRON, a desktop AI assistant on Ubuntu Linux.",
          params.language === "ta-IN"
            ? "Respond natively in Tamil (தமிழ்)."
            : params.language === "ta-Latn"
              ? "Respond in conversational Tanglish (Tamil written in English script)."
              : "Provide clear, concise, and accurate responses.",
          ocrText ? `Visible Screen Context:\n${ocrText}` : "",
          accessibilitySummary ? `Accessibility Tree Context:\n${accessibilitySummary}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        const res = await runWithFirstTokenTimeout("NVIDIA", defaultTimeoutMs, (sig) =>
          streamNvidiaChat({
            messages: params.messages.map((m) => ({ role: m.role, content: m.content })),
            systemPrompt,
            signal: sig,
          }),
        );
        const elapsed = Date.now() - attemptStart;
        const model = res.model || nv.defaultModel;
        if (res.interrupted) return { outcome: "interrupted", model };
        if (res.ok) {
          deps.circuitBreaker?.recordOutcome("nvidia", true, null, elapsed);
          console.info(`[ultron-chat] provider=nvidia model=${model} elapsed=${elapsed}ms total=${Date.now() - startedAt}ms`);
          return { outcome: "ok", model };
        }
        if (res.error) lastProviderError = res.error;
        const msg = redactSecrets(res.error instanceof Error ? res.error.message : String(res.error || "no output"));
        deps.circuitBreaker?.recordOutcome("nvidia", false, msg, elapsed);
        console.warn(`[ultron-chat] NVIDIA failed (${model}, elapsed=${elapsed}ms): ${msg}`);
        return { outcome: "fail", model };
      };

      // Default priority order: OmniRoute first only when OMNIROUTE_URL is explicitly set
      // (and pre-probed via cached checkOmniRouteStatus); otherwise Gemini -> OmniRoute -> NVIDIA.
      // Honors ULTRON_PREFER_PROVIDER override when explicitly set.
      const omniExplicitlyConfigured = Boolean(process.env.OMNIROUTE_URL?.trim());
      const cloudOrder: Array<"omniroute" | "gemini" | "nvidia"> =
        prefer === "gemini"
          ? ["gemini", "omniroute", "nvidia"]
          : prefer === "nvidia"
            ? ["nvidia", "omniroute", "gemini"]
            : prefer === "ollama"
              ? []
              : omniExplicitlyConfigured
                ? ["omniroute", "gemini", "nvidia"]
                : ["gemini", "omniroute", "nvidia"];

      let cloudAttempted = 0;
      let cloudSkippedOpenCircuit = 0;
      for (const provider of cloudOrder) {
        if (provider === "omniroute") {
          if (deps.circuitBreaker?.isOpen("omniroute")) {
            cloudSkippedOpenCircuit += 1;
            continue;
          }
          cloudAttempted += 1;
          const r = await tryOmniRoute();
          if (r.outcome === "interrupted") return { provider: "omniroute", model: r.model, interrupted: true };
          if (r.outcome === "ok") return { provider: "omniroute", model: r.model };
        } else if (provider === "gemini" && isGeminiConfigured()) {
          if (deps.circuitBreaker?.isOpen("gemini")) {
            cloudSkippedOpenCircuit += 1;
            continue;
          }
          cloudAttempted += 1;
          const r = await tryGemini();
          if (r.outcome === "interrupted") return { provider: "gemini", model: r.model, interrupted: true };
          if (r.outcome === "ok") return { provider: "gemini", model: r.model };
        } else if (provider === "nvidia" && isNvidiaConfigured()) {
          if (deps.circuitBreaker?.isOpen("nvidia")) {
            cloudSkippedOpenCircuit += 1;
            continue;
          }
          cloudAttempted += 1;
          const r = await tryNvidia();
          if (r.outcome === "interrupted") return { provider: "nvidia", model: r.model, interrupted: true };
          if (r.outcome === "ok") return { provider: "nvidia", model: r.model };
        }
      }

      if (cloudOrder.length > 0 && (cloudAttempted === 0 || cloudSkippedOpenCircuit > 0)) {
        console.info(
          `[ultron-chat] Offline fallback mode active (cloudAttempted=${cloudAttempted}, openCircuitSkipped=${cloudSkippedOpenCircuit}) — routing directly to local Ollama (keep_alive=30m).`,
        );
      }

      // Local Ollama fallback (only reached after all cloud providers fail, are open-circuit, or prefer=ollama)
      const ollamaUrl = process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434";
      const configuredOllamaModel = process.env.OLLAMA_MODEL?.trim() || "qwen3.5:2b";
      const ollamaStart = Date.now();
      const ollama = await getCachedOllama(ollamaUrl);
      if (ollama.reachable) {
        const installedMatch = ollama.models.includes(configuredOllamaModel)
          ? configuredOllamaModel
          : ollama.models[0];
        if (!installedMatch) {
          deps.circuitBreaker?.recordOutcome("ollama", false, "no models installed", Date.now() - ollamaStart);
          console.warn(`[ultron-chat] Ollama reachable (${ollamaUrl}) but no models installed (elapsed=${Date.now() - ollamaStart}ms).`);
        } else {
          if (installedMatch !== configuredOllamaModel) {
            console.warn(
              `[ultron-chat] OLLAMA_MODEL="${configuredOllamaModel}" is not installed; falling back to "${installedMatch}".`,
            );
          }
          const res = await runWithFirstTokenTimeout("Ollama", defaultTimeoutMs, (sig) =>
            streamOllamaReply({
              baseUrl: ollamaUrl,
              model: installedMatch,
              messages: params.messages,
              language: params.language,
              ocrText,
              localAgentConnected: Boolean(localAgent),
              signal: sig,
              timeoutMs: defaultTimeoutMs,
            }),
          );
          const ollamaElapsed = Date.now() - ollamaStart;
          if (res.interrupted) {
            return { provider: "ollama", model: installedMatch, interrupted: true };
          }
          if (res.ok) {
            deps.circuitBreaker?.recordOutcome("ollama", true, null, ollamaElapsed);
            console.info(`[ultron-chat] provider=ollama model=${installedMatch} keep_alive=30m elapsed=${ollamaElapsed}ms total=${Date.now() - startedAt}ms`);
            return { provider: "ollama", model: installedMatch };
          }
          if (res.error) lastProviderError = res.error;
          const msg = redactSecrets(res.error instanceof Error ? res.error.message : String(res.error || "no output"));
          deps.circuitBreaker?.recordOutcome("ollama", false, msg, ollamaElapsed);
          console.warn(`[ultron-chat] Ollama failed (${ollamaUrl}, model=${installedMatch}, elapsed=${ollamaElapsed}ms): ${msg}`);
        }
      } else {
        deps.circuitBreaker?.recordOutcome("ollama", false, ollama.error || "unreachable", Date.now() - ollamaStart);
        if (!ollama.fromCache || prefer === "ollama") {
          console.warn(`[ultron-chat] Ollama unreachable (${ollamaUrl}, elapsed=${Date.now() - ollamaStart}ms): ${ollama.error || "unknown error"}`);
        }
      }

      if (lastProviderError) {
        throw lastProviderError;
      }
      return { provider: "unconfigured", model: "none" };
    } finally {
      params.signal?.removeEventListener("abort", onParentAbort);
      activeControllers.delete(controller);
    }
  };

  const runWebResearch = async (params: {
    query: string;
    language: CompanionLanguage;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<WebResearchResult> => {
    const result = await runGroundedWebResearch({
      query: params.query,
      language: params.language,
      timeoutMs: params.timeoutMs ?? DEFAULT_RESEARCH_TIMEOUT_MS,
      signal: params.signal,
    });
    if (result.source === "gemini") {
      pushActivity({
        kind: "chat",
        summary: `Web research (${result.sources.length} source(s), ${result.elapsedMs ?? 0}ms): ${result.query.slice(0, 80)}`,
        status: "ok",
      });
    } else {
      pushActivity({
        kind: "chat",
        summary: `Web research unavailable (${result.errorCode || "error"}): ${result.warning || result.answer.slice(0, 80)}`,
        status: "error",
      });
    }
    return result;
  };

  const observeScreenContext: CompanionRuntime["observeScreenContext"] = async (params) => {
    const gen = params.generation ?? deps.getInterruptGeneration();
    let activeWindow: string | null = null;
    let capturedImageDataUrl = params.imageDataUrl;
    let visionSummary: string | null = null;
    let controls: Array<{ label: string; description: string; x?: number; y?: number }> = [];
    let annotations: OverlayAnnotation[] = [];

    if (localAgent && !capturedImageDataUrl) {
      let visionFetched = false;
      const visionRes = await callLocalAgent(localAgent, "/vision/capture?image=1&ocr=1", { timeoutMs: 4500 });
      if (visionRes.ok && visionRes.data?.ok) {
        visionFetched = true;
        if (typeof visionRes.data.active_window === "string" && visionRes.data.active_window.trim()) {
          activeWindow = visionRes.data.active_window.trim();
          sessionManager.visual.updateActiveWindow(activeWindow);
        }
        if (typeof visionRes.data.imageDataUrl === "string") {
          capturedImageDataUrl = visionRes.data.imageDataUrl;
          const vWidth =
            typeof visionRes.data.width === "number"
              ? visionRes.data.width
              : typeof visionRes.data.screen_width === "number"
                ? visionRes.data.screen_width
                : undefined;
          const vHeight =
            typeof visionRes.data.height === "number"
              ? visionRes.data.height
              : typeof visionRes.data.screen_height === "number"
                ? visionRes.data.screen_height
                : undefined;
          const rawVisionBounds =
            (visionRes.data.normalized_bounds as Record<string, unknown> | undefined) ??
            (visionRes.data.normalizedBounds as Record<string, unknown> | undefined);
          const vBounds =
            rawVisionBounds &&
            typeof rawVisionBounds.minX === "number" &&
            typeof rawVisionBounds.minY === "number" &&
            typeof rawVisionBounds.maxX === "number" &&
            typeof rawVisionBounds.maxY === "number"
              ? {
                  minX: rawVisionBounds.minX,
                  minY: rawVisionBounds.minY,
                  maxX: rawVisionBounds.maxX,
                  maxY: rawVisionBounds.maxY,
                }
              : undefined;
          sessionManager.visual.ingestFrame({
            imageDataUrl: capturedImageDataUrl,
            frameSha256: typeof visionRes.data.frame_sha256 === "string" ? visionRes.data.frame_sha256 : "vision",
            source: "local_agent",
            activeWindow,
            width: vWidth,
            height: vHeight,
            normalizedBounds: vBounds,
          });
        }
        const ocrFromVision =
          typeof visionRes.data.ocr_text === "string"
            ? visionRes.data.ocr_text
            : typeof visionRes.data.ocrText === "string"
              ? visionRes.data.ocrText
              : "";
        if (ocrFromVision.trim()) {
          sessionManager.visual.updateOcrText(ocrFromVision);
        }
      }

      if (!visionFetched) {
        const winOutcome = await executeOnLocalAgent("list_windows", {}, gen);
        const rawWindows = Array.isArray(winOutcome.result?.windows)
          ? (winOutcome.result.windows as unknown[])
          : [];
        const focusedLine = rawWindows
          .map((w) => String(w || ""))
          .find((w) => w.includes("[focused]"));
        if (focusedLine) {
          activeWindow = focusedLine.replace(/\s*\[focused\]\s*$/, "").trim();
        } else if (rawWindows.length > 0) {
          activeWindow = String(rawWindows[0] || "").trim() || null;
        }

        const capOutcome = await executeOnLocalAgent("capture_screen", { mode: "full", maxWidth: 1024 }, gen);
        if (typeof capOutcome.result?.imageDataUrl === "string") {
          capturedImageDataUrl = capOutcome.result.imageDataUrl;
        }
        await executeOnLocalAgent("inspect_accessibility_tree", {}, gen).catch(() => {});
        if (sessionManager.visual.getAccessibilityNodes().length === 0) {
          await executeOnLocalAgent("read_ocr", { lang: "eng+tam" }, gen).catch(() => {});
        }
      }
    }

    const screenNow = getScreenStatus();
    const allowVision =
      Boolean(capturedImageDataUrl) &&
      isGeminiConfigured() &&
      (Boolean(params.imageDataUrl) || screenNow.geminiVisionAuthorized || params.includeVision === true);

    if (allowVision && capturedImageDataUrl) {
      try {
        const analysis = await analyzeScreenFrame({
          imageDataUrl: capturedImageDataUrl,
          ocrText: screenNow.ocrText || undefined,
          accessibilitySummary: screenNow.accessibilitySummary || undefined,
          prompt: params.prompt,
          language: params.language ?? "en-IN",
        });
        visionSummary = analysis.summary || null;
        if (!activeWindow && analysis.visibleApp) {
          activeWindow = analysis.visibleApp;
        }
        controls = analysis.controls.map((c) => ({
          label: c.label,
          description: c.description,
          x: c.x,
          y: c.y,
        }));
        if (controls.length > 0) {
          sessionManager.visual.updateVisionControls(
            controls.map((c) => ({
              label: c.label,
              description: c.description,
              tier: "ocr_visual",
              x: c.x,
              y: c.y,
            })),
          );
          annotations = controlsPercentToOverlayAnnotations(controls, {
            durationMs: DEFAULT_OVERLAY_DURATION_MS,
          });
        }
      } catch {
        // Vision fallback is best-effort; preserve local OCR + A11y context
      }
    } else if (sessionManager.visual.getVisionControls().length > 0) {
      controls = sessionManager.visual.getVisionControls().map((c) => ({
        label: c.label,
        description: c.description,
        x: c.x,
        y: c.y,
      }));
      annotations = controlsPercentToOverlayAnnotations(controls, {
        durationMs: DEFAULT_OVERLAY_DURATION_MS,
      });
    }

    const updatedScreen = getScreenStatus();
    const hasContext =
      Boolean(activeWindow) ||
      Boolean(visionSummary) ||
      updatedScreen.hasFreshFrame ||
      updatedScreen.hasOcr ||
      updatedScreen.hasAccessibility ||
      controls.length > 0;

    const summaryParts = [
      activeWindow ? `Active window: ${activeWindow}` : "",
      visionSummary ? `Vision: ${visionSummary}` : "",
      updatedScreen.hasOcr ? `OCR (${updatedScreen.ocrText.length} chars): ${updatedScreen.ocrText.slice(0, 260)}` : "",
      controls.length > 0 ? `Controls: ${controls.slice(0, 5).map((c) => c.label).join(", ")}` : "",
    ].filter(Boolean);

    return {
      ok: hasContext,
      hasContext,
      activeWindow,
      ocrText: updatedScreen.ocrText,
      accessibilitySummary: updatedScreen.accessibilitySummary,
      visionSummary,
      controls,
      annotations,
      summary: summaryParts.join(" | ") || "No live screen context available.",
    };
  };

  const runAutonomousScreenLoop: CompanionRuntime["runAutonomousScreenLoop"] = async (params) => {
    const maxSteps = Math.min(3, Math.max(1, Math.round(params.maxSteps ?? 3)));
    const gen = deps.getInterruptGeneration();
    const steps: AutonomousLoopStepRecord[] = [];

    // Step 1: Observe
    const observed = await observeScreenContext({
      prompt: params.prompt,
      language: params.language,
      imageDataUrl: params.imageDataUrl,
      includeVision: Boolean(params.imageDataUrl),
      generation: gen,
    });
    steps.push({
      step: 1,
      phase: "observe",
      ok: observed.hasContext,
      tool: "capture_screen",
      detail: observed.summary,
    });

    if (!params.plannedStep || maxSteps < 2) {
      return {
        ok: observed.hasContext,
        maxSteps,
        stoppedAtStep: 1,
        pausedForApproval: false,
        verified: observed.hasContext,
        observed,
        steps,
      };
    }

    // Step 2: Act (strict Tier-1 safety gate — pause immediately if approval is required)
    const validation = validateToolArguments(params.plannedStep.tool, params.plannedStep.args);
    if (!validation.ok) {
      steps.push({
        step: 2,
        phase: "act",
        ok: false,
        tool: params.plannedStep.tool,
        detail: validation.error || "Invalid tool arguments.",
      });
      return {
        ok: false,
        maxSteps,
        stoppedAtStep: 2,
        pausedForApproval: false,
        reason: validation.error || "Invalid tool arguments.",
        verified: false,
        observed,
        steps,
      };
    }

    const policy = classifyActionRiskTier(params.plannedStep.tool, validation.args);
    const def = ALLOWLISTED_TOOLS[params.plannedStep.tool];
    const requiresApproval = policy.requiresApproval || (def ? def.riskLevel !== "low" : true);

    if (requiresApproval) {
      const approval = approvalStore.create({
        tool: params.plannedStep.tool,
        args: validation.args,
        summary: params.plannedStep.summary || `${def?.label || params.plannedStep.tool} (${policy.category})`,
        generation: gen,
      });
      steps.push({
        step: 2,
        phase: "act",
        ok: false,
        tool: params.plannedStep.tool,
        detail: `Paused for Tier-1 approval (${approval.id}): ${policy.reason}`,
      });
      pushActivity({
        kind: "approval",
        summary: `Autonomous loop paused at step 2/${maxSteps} awaiting approval for ${params.plannedStep.tool}`,
        status: "pending",
        riskLevel: approval.riskLevel,
      });
      return {
        ok: false,
        maxSteps,
        stoppedAtStep: 2,
        pausedForApproval: true,
        approvalId: approval.id,
        reason: policy.reason,
        verified: false,
        observed,
        steps,
      };
    }

    const actOutcome = await executeOnLocalAgent(params.plannedStep.tool, validation.args, gen);
    steps.push({
      step: 2,
      phase: "act",
      ok: actOutcome.executed,
      tool: params.plannedStep.tool,
      detail: actOutcome.detail,
    });

    if (!actOutcome.executed || maxSteps < 3) {
      return {
        ok: actOutcome.executed,
        maxSteps,
        stoppedAtStep: 2,
        pausedForApproval: false,
        verified: actOutcome.verified,
        observed,
        steps,
      };
    }

    // Step 3: Re-verify
    let verifyOk = actOutcome.verified;
    let verifyDetail = actOutcome.detail;
    if (localAgent) {
      const recheck = await executeOnLocalAgent("capture_screen", { mode: "full", maxWidth: 1024 }, gen);
      verifyOk = recheck.executed;
      verifyDetail = recheck.executed
        ? "Re-captured screen frame to verify post-action state."
        : recheck.detail;
    }
    steps.push({
      step: 3,
      phase: "verify",
      ok: verifyOk,
      tool: localAgent ? "capture_screen" : undefined,
      detail: verifyDetail,
    });

    return {
      ok: verifyOk,
      maxSteps,
      stoppedAtStep: 3,
      pausedForApproval: false,
      verified: verifyOk,
      observed,
      steps,
    };
  };

  return {
    router,
    isLocalAgentConnected: () => Boolean(localAgent),
    getLocalAgentStatus: () => ({
      connected: Boolean(localAgent),
      url: localAgent?.url ?? null,
      platform: localAgent?.platform ?? null,
      desktopSession: localAgent?.desktopSession ?? null,
      persisted: pairingPersisted,
    }),
    getScreenStatus,
    syncClipboard: (text) => sessionManager.visual.updateClipboard(text),
    executeDesktopToolDirect: async (tool, args) => {
      const outcome = await executeOnLocalAgent(tool, args, deps.getInterruptGeneration());
      return {
        ok: outcome.executed && outcome.verified,
        executed: outcome.executed,
        verified: outcome.verified,
        detail: outcome.detail,
        data: outcome.result,
        disconnected: outcome.status === "requires_local_agent",
      };
    },
    getActiveAiProvider,
    streamConversation,
    executeVoiceDesktopCommand,
    executeParsedDesktopCommand,
    setPendingProposedAction,
    getPendingProposedAction,
    clearPendingProposedAction,
    resolvePendingApprovalByVoice,
    runWebResearch,
    getWakeWordStatus,
    observeScreenContext,
    runAutonomousScreenLoop,
    triggerGlobalStop,
    getPendingApprovals: () => approvalStore.list().filter((a) => a.status === "pending"),
    decideApprovalById: async (approvalId, decision, expectedHash) => {
      const out = await decideApproval(approvalId, decision, expectedHash);
      return {
        ok: out.httpStatus === 200,
        status: out.status,
        executed: out.executed,
        detail: out.detail,
        tool: out.tool,
        args: out.args,
        label: out.label,
      };
    },
    setVoiceBridge: (bridge: VoiceIntelligenceBridge) => {
      voiceBridge = bridge;
    },
    getActiveWindowTitle: async () => {
      if (!localAgent) return null;
      const winOutcome = await executeOnLocalAgent("list_windows", {}, deps.getInterruptGeneration());
      const rawWindows = Array.isArray(winOutcome.result?.windows)
        ? (winOutcome.result.windows as unknown[])
        : [];
      const focused = rawWindows.map((w) => String(w || "")).find((w) => w.includes("[focused]"));
      if (focused) return focused.replace(/\s*\[focused\]\s*$/, "").trim();
      return rawWindows.length > 0 ? String(rawWindows[0] || "").trim() || null : null;
    },
  };
}

export function createCompanionRouter(deps: CompanionRouterDeps): Router {
  return createCompanionRuntime(deps).router;
}
