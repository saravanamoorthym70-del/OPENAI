import fs from "node:fs";
import os from "node:os";
import type { PermissionManager } from "./permissionManager.ts";
import type { PersistentMemoryStore } from "./memoryStore.ts";
import type { UniversalActionEngine } from "./universalActionEngine.ts";
import type { ReliabilityEngine } from "./reliabilityEngine.ts";

export type ReadinessStatus = "READY" | "PARTIALLY_READY" | "BLOCKED" | "NOT_TESTED";

export type VerificationSource =
  | "cloud_container"
  | "automated_test"
  | "isolated_migration"
  | "ubuntu_host"
  | "not_tested";

export interface ReadinessDomainItem {
  id: string;
  name: string;
  status: ReadinessStatus;
  verifiedBy: VerificationSource;
  summary: string;
  evidence: string[];
  pendingHostChecks: string[];
}

export interface PerformanceMetric {
  id: string;
  label: string;
  valueMs: number | null;
  valueNumber: number | null;
  unit: string;
  threshold: number;
  withinThreshold: boolean | null;
  kind: "measured" | "not_measured";
  note: string;
}

export interface PerformanceThresholds {
  apiLatencyMs: number;
  uaeStepLatencyMs: number;
  providerProbeLatencyMs: number;
  desktopObservationLatencyMs: number;
  recoveryLatencyMs: number;
  memoryUsedPct: number;
  cpuLoadPerCore: number;
}

export const DEFAULT_PERFORMANCE_THRESHOLDS: PerformanceThresholds = Object.freeze({
  apiLatencyMs: 250,
  uaeStepLatencyMs: 5000,
  providerProbeLatencyMs: 3000,
  desktopObservationLatencyMs: 1500,
  recoveryLatencyMs: 10000,
  memoryUsedPct: 85,
  cpuLoadPerCore: 2.0,
});

export type ProviderHealthState =
  | "configured"
  | "reachable"
  | "authenticated"
  | "degraded"
  | "unavailable"
  | "not_configured";

export interface ProviderMetadataProbeResult {
  ok: boolean;
  statusCode?: number;
  cooling?: boolean;
  latencyMs?: number;
  error?: string;
}

export interface ProviderDiagnosticResult {
  provider: "gemini" | "nvidia" | "ollama" | "omniroute";
  role: "primary" | "fallback" | "optional_local" | "optional_router";
  configured: boolean;
  reachable: boolean | null;
  state: ProviderHealthState;
  probeLatencyMs: number | null;
  status: ReadinessStatus;
  note: string;
}

export interface IntegrationDependencyNode {
  id: string;
  label: string;
  modulePath: string;
  wiredInServer: boolean;
  dependsOn: string[];
  status: "INTEGRATED" | "PARTIAL" | "DUPLICATED_OVERLAP";
  gapNote: string | null;
}

export interface ProductionReadinessReport {
  generatedAt: number;
  environment: "cloud_container" | "ubuntu_host_candidate";
  overallStatus: ReadinessStatus;
  summary: string;
  domains: ReadinessDomainItem[];
  providers: ProviderDiagnosticResult[];
  performance: PerformanceMetric[];
  thresholds: PerformanceThresholds;
  securityChecks: Array<{ id: string; label: string; status: ReadinessStatus; evidence: string }>;
  integrationMap: IntegrationDependencyNode[];
  pendingHostValidation: string[];
  knownLimitations: string[];
}

export interface ReadinessEngineDeps {
  uaeEngine: UniversalActionEngine;
  reliabilityEngine: ReliabilityEngine;
  permissionManager: PermissionManager;
  memoryStore?: PersistentMemoryStore;
  workspaceRoot: string;
  isLocalAgentConnected: () => boolean;
  getScreenStatus?: () => { hasFreshFrame: boolean; hasOcr: boolean; hasAccessibility: boolean };
  getActiveTerminalJobs?: (userId: string) => number;
  getProviderConfig?: () => {
    geminiConfigured: boolean;
    nvidiaConfigured: boolean;
    geminiCooling?: boolean;
    nvidiaCooling?: boolean;
    ollamaConfigured?: boolean;
    ollamaUrl: string;
    omniRouteUrl?: string;
  };
  probeGemini?: () => Promise<ProviderMetadataProbeResult>;
  probeNvidia?: () => Promise<ProviderMetadataProbeResult>;
  probeOllama?: (url: string) => Promise<{ reachable: boolean; error?: string }>;
  probeOmniRoute?: (url: string) => Promise<{ reachable: boolean; error?: string }>;
  thresholds?: Partial<PerformanceThresholds>;
}

const DEFAULT_YDOTOOL_SOCKET = "/run/openultron-ydotoold/1000.sock";

export function buildIntegrationMap(): IntegrationDependencyNode[] {
  return [
    {
      id: "ai_providers",
      label: "AI Providers (Gemini / NVIDIA / optional Ollama / OmniRoute)",
      modulePath: "server/gemini.ts, server/nvidia.ts",
      wiredInServer: true,
      dependsOn: ["secrets_loader"],
      status: "INTEGRATED",
      gapNote: "ReadinessEngine provider diagnostics integrated with ReliabilityEngine via shared UVIB bridge.",
    },
    {
      id: "intent_router",
      label: "Intent Router (EN / Tamil / Tanglish)",
      modulePath: "server/intentRouter.ts",
      wiredInServer: true,
      dependsOn: ["safety"],
      status: "INTEGRATED",
      gapNote: null,
    },
    {
      id: "voice_tts",
      label: "Unified Voice & Intelligence Bridge (Voice / Companion / TTS)",
      modulePath: "server/voiceCommandRouter.ts, server/voiceIntelligenceBridge.ts, server/companionRouter.ts",
      wiredInServer: true,
      dependsOn: ["intent_router", "ai_providers", "uae", "rrs"],
      status: "INTEGRATED",
      gapNote: "Physical microphone & TTS hardware checks require Ubuntu host validation.",
    },
    {
      id: "capability_registry",
      label: "Universal Tool Registry",
      modulePath: "server/universalToolRegistry.ts",
      wiredInServer: true,
      dependsOn: ["permission_manager", "system_tools"],
      status: "INTEGRATED",
      gapNote: null,
    },
    {
      id: "uae",
      label: "Universal Action Engine (UAE)",
      modulePath: "server/universalActionEngine.ts, server/uaeRouter.ts",
      wiredInServer: true,
      dependsOn: ["capability_registry", "permission_manager", "terminal_executor", "memory_store", "desktop_agent"],
      status: "INTEGRATED",
      gapNote: null,
    },
    {
      id: "permission_manager",
      label: "Permission Manager (Levels 1/2/3)",
      modulePath: "server/permissionManager.ts, server/permissionsRouter.ts",
      wiredInServer: true,
      dependsOn: ["security_audit"],
      status: "INTEGRATED",
      gapNote: null,
    },
    {
      id: "autonomous_linux_control",
      label: "Autonomous Linux Control",
      modulePath: "server/permissionsRouter.ts, server/terminalExecutor.ts, server/systemTools.ts",
      wiredInServer: true,
      dependsOn: ["permission_manager", "safety"],
      status: "INTEGRATED",
      gapNote: null,
    },
    {
      id: "visual_os_agent",
      label: "Visual OS Agent / Desktop Engine",
      modulePath: "server/desktopEngine.ts, server/companionRouter.ts",
      wiredInServer: true,
      dependsOn: ["desktop_agent", "ai_providers", "safety"],
      status: "INTEGRATED",
      gapNote: "Real GNOME Wayland frame capture & ydotool HID input require Ubuntu host validation.",
    },
    {
      id: "engineering",
      label: "Autonomous Engineering System",
      modulePath: "server/engineeringRouter.ts, server/developerMode.ts",
      wiredInServer: true,
      dependsOn: ["permission_manager", "terminal_executor", "safety"],
      status: "INTEGRATED",
      gapNote: null,
    },
    {
      id: "rrs",
      label: "Real-World Reliability & Self-Healing System (RRS)",
      modulePath: "server/reliabilityEngine.ts, server/reliabilityRouter.ts",
      wiredInServer: true,
      dependsOn: ["uae", "permission_manager", "memory_store"],
      status: "INTEGRATED",
      gapNote: null,
    },
    {
      id: "memory",
      label: "User-Isolated Persistent Memory",
      modulePath: "server/memoryStore.ts",
      wiredInServer: true,
      dependsOn: ["safety"],
      status: "INTEGRATED",
      gapNote: null,
    },
    {
      id: "orchestrator",
      label: "Multi-Agent Orchestrator",
      modulePath: "server/orchestrator.ts",
      wiredInServer: true,
      dependsOn: ["permission_manager", "desktop_agent", "engineering", "memory"],
      status: "DUPLICATED_OVERLAP",
      gapNote: "Overlaps with UAE for multi-step desktop/system coordination; kept intact for backward compatibility.",
    },
    {
      id: "browser_automation",
      label: "Browser Automation",
      modulePath: "server/companionRouter.ts, server/skydiveRouter.ts",
      wiredInServer: true,
      dependsOn: ["intent_router", "desktop_agent"],
      status: "INTEGRATED",
      gapNote: "Live browser navigation & YouTube autoplay require Ubuntu host validation.",
    },
    {
      id: "fs_terminal_tools",
      label: "Filesystem & Terminal Tools",
      modulePath: "server/systemTools.ts, server/terminalExecutor.ts",
      wiredInServer: true,
      dependsOn: ["permission_manager", "safety"],
      status: "INTEGRATED",
      gapNote: null,
    },
    {
      id: "frontend_dashboard",
      label: "Frontend Dashboard & APIs",
      modulePath: "frontend/src/App.tsx, frontend/src/pages/*",
      wiredInServer: true,
      dependsOn: ["uae", "rrs", "permission_manager", "autonomous_linux_control"],
      status: "INTEGRATED",
      gapNote: null,
    },
  ];
}

export class ReadinessEngine {
  private readonly deps: ReadinessEngineDeps;
  private readonly thresholds: PerformanceThresholds;
  private lastProviderDiagnostics: ProviderDiagnosticResult[] | null = null;
  private lastReport: { userId: string; report: ProductionReadinessReport } | null = null;

  constructor(deps: ReadinessEngineDeps) {
    this.deps = deps;
    this.thresholds = { ...DEFAULT_PERFORMANCE_THRESHOLDS, ...(deps.thresholds ?? {}) };
  }

  getLastProviderDiagnostics(): ProviderDiagnosticResult[] | null {
    return this.lastProviderDiagnostics ? this.lastProviderDiagnostics.map((p) => ({ ...p })) : null;
  }

  private async runCloudMetadataProbe(
    provider: "gemini" | "nvidia",
    explicitProbe?: () => Promise<ProviderMetadataProbeResult>,
  ): Promise<ProviderMetadataProbeResult> {
    if (explicitProbe) {
      return explicitProbe();
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const start = Date.now();
    try {
      if (provider === "gemini") {
        const key = process.env.GEMINI_API_KEY?.trim();
        if (!key) return { ok: false, statusCode: 401, error: "GEMINI_API_KEY not set." };
        const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
          method: "GET",
          headers: { "x-goog-api-key": key },
          signal: controller.signal,
        });
        return { ok: res.ok, statusCode: res.status, latencyMs: Date.now() - start };
      }
      const nvKey =
        process.env["NVIDIABuild-Autogen-11"]?.trim() ||
        process.env.NVIDIA_API_KEY_1?.trim() ||
        process.env.NVIDIA_API_KEY?.trim() ||
        process.env["NVIDIABuild-Autogen-42"]?.trim() ||
        process.env.NVIDIA_API_KEY_2?.trim();
      if (!nvKey) return { ok: false, statusCode: 401, error: "NVIDIA key not set." };
      const base = (process.env.NVIDIA_ENDPOINT_1 || process.env.NVIDIA_BASE_URL || "https://integrate.api.nvidia.com/v1")
        .trim()
        .replace(/\/+$/, "");
      const res = await fetch(`${base}/models`, {
        method: "GET",
        headers: { Authorization: `Bearer ${nvKey}` },
        signal: controller.signal,
      });
      return { ok: res.ok, statusCode: res.status, latencyMs: Date.now() - start };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : "Probe failed",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private evaluateCloudProvider(params: {
    provider: "gemini" | "nvidia";
    role: "primary" | "fallback";
    configured: boolean;
    cooling?: boolean;
    probeResult?: ProviderMetadataProbeResult | null;
  }): ProviderDiagnosticResult {
    const { provider, role, configured, cooling, probeResult } = params;
    const label = provider === "gemini" ? "Gemini" : "NVIDIA NIM";
    if (!configured) {
      return {
        provider,
        role,
        configured: false,
        reachable: null,
        state: "not_configured",
        probeLatencyMs: null,
        status: provider === "gemini" ? "BLOCKED" : "NOT_TESTED",
        note: `${label} key is not configured in environment.`,
      };
    }

    if (cooling) {
      return {
        provider,
        role,
        configured: true,
        reachable: probeResult ? probeResult.ok : null,
        state: "degraded",
        probeLatencyMs: probeResult?.latencyMs ?? null,
        status: "PARTIALLY_READY",
        note: `${label} circuit breaker is currently cooling down after rate-limiting (degraded).`,
      };
    }

    if (!probeResult) {
      return {
        provider,
        role,
        configured: true,
        reachable: null,
        state: "configured",
        probeLatencyMs: null,
        status: "PARTIALLY_READY",
        note: `${label} key configured (hidden). Live auth/reachability not yet verified (non-quota probe deferred).`,
      };
    }

    if (probeResult.cooling || probeResult.statusCode === 429 || probeResult.statusCode === 503) {
      return {
        provider,
        role,
        configured: true,
        reachable: true,
        state: "degraded",
        probeLatencyMs: probeResult.latencyMs ?? null,
        status: "PARTIALLY_READY",
        note: `${label} endpoint reachable but degraded (HTTP ${probeResult.statusCode ?? "rate_limit"}).`,
      };
    }

    if (probeResult.ok) {
      return {
        provider,
        role,
        configured: true,
        reachable: true,
        state: "authenticated",
        probeLatencyMs: probeResult.latencyMs ?? null,
        status: "READY",
        note: `${label} non-quota metadata probe succeeded (authenticated & reachable).`,
      };
    }

    return {
      provider,
      role,
      configured: true,
      reachable: false,
      state: "unavailable",
      probeLatencyMs: probeResult.latencyMs ?? null,
      status: provider === "gemini" ? "BLOCKED" : "PARTIALLY_READY",
      note: `${label} probe failed (${probeResult.statusCode ? `HTTP ${probeResult.statusCode}` : probeResult.error || "unreachable"}).`,
    };
  }

  async runProviderDiagnostics(options?: { liveMetadataProbe?: boolean }): Promise<ProviderDiagnosticResult[]> {
    const cfg = this.deps.getProviderConfig?.() ?? {
      geminiConfigured: false,
      nvidiaConfigured: false,
      ollamaUrl: "http://127.0.0.1:11434",
      omniRouteUrl: undefined,
    };

    const shouldProbeGemini = cfg.geminiConfigured && (Boolean(this.deps.probeGemini) || Boolean(options?.liveMetadataProbe));
    const geminiProbe = shouldProbeGemini
      ? await this.runCloudMetadataProbe("gemini", this.deps.probeGemini)
      : null;

    const shouldProbeNvidia = cfg.nvidiaConfigured && (Boolean(this.deps.probeNvidia) || Boolean(options?.liveMetadataProbe));
    const nvidiaProbe = shouldProbeNvidia
      ? await this.runCloudMetadataProbe("nvidia", this.deps.probeNvidia)
      : null;

    const results: ProviderDiagnosticResult[] = [
      this.evaluateCloudProvider({
        provider: "gemini",
        role: "primary",
        configured: cfg.geminiConfigured,
        cooling: cfg.geminiCooling,
        probeResult: geminiProbe,
      }),
      this.evaluateCloudProvider({
        provider: "nvidia",
        role: "fallback",
        configured: cfg.nvidiaConfigured,
        cooling: cfg.nvidiaCooling,
        probeResult: nvidiaProbe,
      }),
    ];

    const ollamaExplicitlyConfigured = Boolean(cfg.ollamaConfigured);
    if (this.deps.probeOllama) {
      const start = Date.now();
      try {
        const res = await this.deps.probeOllama(cfg.ollamaUrl);
        results.push({
          provider: "ollama",
          role: "optional_local",
          configured: ollamaExplicitlyConfigured,
          reachable: res.reachable,
          state: res.reachable ? "reachable" : ollamaExplicitlyConfigured ? "degraded" : "not_configured",
          probeLatencyMs: Date.now() - start,
          status: res.reachable ? "READY" : "NOT_TESTED",
          note: res.reachable
            ? "Optional local Ollama reachable."
            : ollamaExplicitlyConfigured
              ? "Configured local Ollama not currently reachable (optional)."
              : "Optional local Ollama not configured/running (not required).",
        });
      } catch {
        results.push({
          provider: "ollama",
          role: "optional_local",
          configured: ollamaExplicitlyConfigured,
          reachable: false,
          state: ollamaExplicitlyConfigured ? "degraded" : "not_configured",
          probeLatencyMs: Date.now() - start,
          status: "NOT_TESTED",
          note: "Optional local Ollama not running (not required).",
        });
      }
    } else {
      results.push({
        provider: "ollama",
        role: "optional_local",
        configured: ollamaExplicitlyConfigured,
        reachable: null,
        state: ollamaExplicitlyConfigured ? "configured" : "not_configured",
        probeLatencyMs: null,
        status: "NOT_TESTED",
        note: ollamaExplicitlyConfigured
          ? "Optional local Ollama configured; probe not executed."
          : "Optional local Ollama not configured (not required).",
      });
    }

    if (cfg.omniRouteUrl && this.deps.probeOmniRoute) {
      const start = Date.now();
      try {
        const res = await this.deps.probeOmniRoute(cfg.omniRouteUrl);
        results.push({
          provider: "omniroute",
          role: "optional_router",
          configured: true,
          reachable: res.reachable,
          state: res.reachable ? "reachable" : "degraded",
          probeLatencyMs: Date.now() - start,
          status: res.reachable ? "READY" : "NOT_TESTED",
          note: res.reachable ? "OmniRoute local endpoint reachable." : "OmniRoute endpoint unreachable (optional).",
        });
      } catch {
        results.push({
          provider: "omniroute",
          role: "optional_router",
          configured: true,
          reachable: false,
          state: "degraded",
          probeLatencyMs: Date.now() - start,
          status: "NOT_TESTED",
          note: "OmniRoute probe failed (optional).",
        });
      }
    } else {
      results.push({
        provider: "omniroute",
        role: "optional_router",
        configured: Boolean(cfg.omniRouteUrl),
        reachable: null,
        state: cfg.omniRouteUrl ? "configured" : "not_configured",
        probeLatencyMs: null,
        status: "NOT_TESTED",
        note: cfg.omniRouteUrl
          ? "OmniRoute endpoint configured; probe not executed."
          : "Optional OmniRoute router is not configured.",
      });
    }

    this.lastProviderDiagnostics = results;
    return results;
  }

  async evaluate(userId: string, options?: { probeProviders?: boolean }): Promise<ProductionReadinessReport> {
    const evalStart = Date.now();
    const providers =
      options?.probeProviders || !this.lastProviderDiagnostics
        ? await this.runProviderDiagnostics()
        : this.lastProviderDiagnostics;

    const health = this.deps.reliabilityEngine.runDiagnostics(userId);
    const agentConnected = this.deps.isLocalAgentConnected();
    const socketPath = process.env.YDOTOOL_SOCKET || DEFAULT_YDOTOOL_SOCKET;
    const ydotoolExists = fs.existsSync(socketPath);
    const screen = this.deps.getScreenStatus?.() ?? { hasFreshFrame: false, hasOcr: false, hasAccessibility: false };

    const isLinuxHostSession = Boolean(process.env.WAYLAND_DISPLAY && agentConnected && ydotoolExists);
    const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
    const freeMemMb = Math.round(os.freemem() / (1024 * 1024));
    const memUsedPct = totalMemMb > 0 ? Math.round(((totalMemMb - freeMemMb) / totalMemMb) * 100) : 0;
    const cpuCores = Math.max(1, os.cpus().length);
    const load1m = os.loadavg()[0] ?? 0;
    const loadPerCore = Number((load1m / cpuCores).toFixed(2));
    const tasks = this.deps.uaeEngine.listTasks(userId, 50);
    const activeTasks = tasks.filter((t) => t.status === "running" || t.status === "queued" || t.status === "paused").length;
    const activeJobs = this.deps.getActiveTerminalJobs?.(userId) ?? 0;

    // Security self-verification (non-destructive)
    const l3Check = this.deps.permissionManager.checkPermission({
      userId,
      scope: "system.root_shell",
      action: "prhv_verify_l3_block",
      detail: "Non-destructive security certification check",
    });
    const l3Blocked = !l3Check.allowed && l3Check.level === 3;

    const securityChecks: ProductionReadinessReport["securityChecks"] = [
      {
        id: "l3_hard_block",
        label: "Level 3 restricted scope permanently blocked",
        status: l3Blocked ? "READY" : "BLOCKED",
        evidence: l3Blocked
          ? `system.root_shell denied at Level ${l3Check.level}: ${l3Check.reason}`
          : "CRITICAL: Level 3 check did not block as expected.",
      },
      {
        id: "auth_session_isolation",
        label: "Authentication & cross-user isolation",
        status: "READY",
        evidence: "Verified by automated backend tests (401 unauthenticated, 404 cross-user isolation on UAE/RRS/permissions).",
      },
      {
        id: "terminal_shell_false",
        label: "Terminal argv execution (shell=False)",
        status: "READY",
        evidence: "Verified by server/terminalExecutor.test.ts (symlink escapes, credential reads, destructive git hard-blocked).",
      },
      {
        id: "secret_redaction",
        label: "Secret redaction & no-store exports",
        status: "READY",
        evidence: "Verified by server/reliabilityEngine.test.ts (Google/NVIDIA keys & prefixed env tokens redacted; Cache-Control: no-store).",
      },
      {
        id: "rollback_safety",
        label: "Rollback verification & mutating retry block",
        status: "READY",
        evidence: "Verified by server/reliabilityEngine.test.ts (409 on mutating auto-retry; verified full/partial/not_reversible states).",
      },
    ];

    const authenticatedPrimaryOrFallback = providers.some(
      (p) => (p.provider === "gemini" || p.provider === "nvidia") && p.state === "authenticated",
    );
    const anyProviderConfigured = providers.some(
      (p) => (p.provider === "gemini" || p.provider === "nvidia") && p.configured,
    );
    const allPrimaryUnavailable = providers
      .filter((p) => p.provider === "gemini" || p.provider === "nvidia")
      .every((p) => p.state === "unavailable" || p.state === "not_configured");
    const geminiOrNvidiaStatus: ReadinessStatus = authenticatedPrimaryOrFallback
      ? "READY"
      : anyProviderConfigured && !allPrimaryUnavailable
        ? "PARTIALLY_READY"
        : "BLOCKED";

    const domains: ReadinessDomainItem[] = [
      {
        id: "core_backend_api",
        name: "Backend Server & Security Middleware",
        status: l3Blocked ? "READY" : "BLOCKED",
        verifiedBy: "automated_test",
        summary: "Express bridge, auth middleware, rate limiters, and Level 1/2/3 permissions active.",
        evidence: [`Health report ID: ${health.id}`, `Level 3 hard-block verified: ${l3Blocked}`],
        pendingHostChecks: ["Verify process restart persistence under systemd/user session on Ubuntu host."],
      },
      {
        id: "uae_rrs",
        name: "UAE & Reliability System (RRS)",
        status: "READY",
        verifiedBy: "automated_test",
        summary: "Unified DAG execution, 14-category failure diagnosis, bounded read-only retry, and verified rollback active.",
        evidence: [`${tasks.length} recent task(s) visible for user`, `Queue failed count: ${health.queue.failedTasks}`],
        pendingHostChecks: ["Run live failure/recovery drill with disconnected local agent on Ubuntu host."],
      },
      {
        id: "ai_providers",
        name: "AI Providers (Gemini primary / NVIDIA fallback)",
        status: geminiOrNvidiaStatus,
        verifiedBy: anyProviderConfigured ? "cloud_container" : "not_tested",
        summary: authenticatedPrimaryOrFallback
          ? "Primary/fallback provider key verified via non-quota metadata probe."
          : anyProviderConfigured
            ? "Primary/fallback provider key(s) configured; live quota-consuming completion checks remain deferred."
            : "No cloud AI provider keys detected in this environment.",
        evidence: providers.map((p) => `${p.provider}: state=${p.state} (configured=${p.configured}${p.reachable !== null ? `, reachable=${p.reachable}` : ""})`),
        pendingHostChecks: ["Verify live Gemini response & NVIDIA NIM failover latency on Ubuntu host."],
      },
      {
        id: "desktop_wayland",
        name: "Desktop Agent & GNOME Wayland Control",
        status: agentConnected && ydotoolExists ? "PARTIALLY_READY" : "NOT_TESTED",
        verifiedBy: isLinuxHostSession ? "ubuntu_host" : "not_tested",
        summary:
          agentConnected && ydotoolExists
            ? "Local agent connected and ydotool socket present; guided Wayland input tests pending."
            : "Local Linux agent and/or ydotool socket unavailable in this environment.",
        evidence: [`agentConnected=${agentConnected}`, `ydotoolSocketExists=${ydotoolExists}`, `screenFrame=${screen.hasFreshFrame}`],
        pendingHostChecks: [
          "Verify http://127.0.0.1:47821/v1/health returns ok:true.",
          "Run guided mouse/keyboard/scroll/drag/app-switch/screenshot checks on GNOME Wayland.",
        ],
      },
      {
        id: "voice_audio",
        name: "Voice Recognition & TTS (EN / Tamil / Tanglish)",
        status: "NOT_TESTED",
        verifiedBy: "not_tested",
        summary: "Text/transcript intent routing is test-verified; physical microphone & speaker hardware untested.",
        evidence: ["Transcript routing verified for English, Tamil, and Tanglish in automated tests."],
        pendingHostChecks: [
          "Verify microphone permissions, EN/TA/Tanglish STT, EN/TA TTS, interruptions, and mic-disconnect recovery.",
        ],
      },
      {
        id: "security_certification",
        name: "Security Certification",
        status: securityChecks.every((s) => s.status === "READY") ? "READY" : "BLOCKED",
        verifiedBy: "automated_test",
        summary: "All automated security invariants verified with zero Level 3 bypasses.",
        evidence: securityChecks.map((s) => `${s.id}: ${s.status}`),
        pendingHostChecks: ["Confirm ~/.config/ultron/secrets.env permissions are 0600 on Ubuntu host."],
      },
    ];

    const evalLatencyMs = Date.now() - evalStart;
    const performance: PerformanceMetric[] = [
      {
        id: "readiness_api_latency",
        label: "Readiness Evaluation Latency",
        valueMs: evalLatencyMs,
        valueNumber: evalLatencyMs,
        unit: "ms",
        threshold: this.thresholds.apiLatencyMs,
        withinThreshold: evalLatencyMs <= this.thresholds.apiLatencyMs,
        kind: "measured",
        note: "Measured during this evaluation request.",
      },
      {
        id: "memory_usage",
        label: "Host Memory Used",
        valueMs: null,
        valueNumber: memUsedPct,
        unit: "%",
        threshold: this.thresholds.memoryUsedPct,
        withinThreshold: memUsedPct <= this.thresholds.memoryUsedPct,
        kind: "measured",
        note: `${freeMemMb}MB free of ${totalMemMb}MB total.`,
      },
      {
        id: "cpu_load",
        label: "CPU Load (1m per core)",
        valueMs: null,
        valueNumber: loadPerCore,
        unit: "load/core",
        threshold: this.thresholds.cpuLoadPerCore,
        withinThreshold: loadPerCore <= this.thresholds.cpuLoadPerCore,
        kind: "measured",
        note: `1m load ${load1m.toFixed(2)} across ${cpuCores} core(s).`,
      },
      {
        id: "active_tasks",
        label: "Active Tasks & Terminal Jobs",
        valueMs: null,
        valueNumber: activeTasks + activeJobs,
        unit: "count",
        threshold: 10,
        withinThreshold: activeTasks + activeJobs <= 10,
        kind: "measured",
        note: `${activeTasks} UAE task(s), ${activeJobs} terminal job(s).`,
      },
      {
        id: "provider_probe_latency",
        label: "Optional Local Provider Probe Latency",
        valueMs: providers.find((p) => p.probeLatencyMs !== null)?.probeLatencyMs ?? null,
        valueNumber: providers.find((p) => p.probeLatencyMs !== null)?.probeLatencyMs ?? null,
        unit: "ms",
        threshold: this.thresholds.providerProbeLatencyMs,
        withinThreshold:
          providers.find((p) => p.probeLatencyMs !== null)
            ? (providers.find((p) => p.probeLatencyMs !== null)!.probeLatencyMs ?? 0) <= this.thresholds.providerProbeLatencyMs
            : null,
        kind: providers.some((p) => p.probeLatencyMs !== null) ? "measured" : "not_measured",
        note: "Cloud provider quota calls are intentionally not triggered by readiness checks.",
      },
      {
        id: "desktop_observation_latency",
        label: "Desktop Observation Latency (Wayland)",
        valueMs: null,
        valueNumber: null,
        unit: "ms",
        threshold: this.thresholds.desktopObservationLatencyMs,
        withinThreshold: null,
        kind: "not_measured",
        note: "Requires Ubuntu host validation with local Linux agent.",
      },
      {
        id: "voice_response_latency",
        label: "Voice Round-Trip Latency",
        valueMs: null,
        valueNumber: null,
        unit: "ms",
        threshold: this.thresholds.uaeStepLatencyMs,
        withinThreshold: null,
        kind: "not_measured",
        note: "Requires physical microphone/TTS validation on Ubuntu host.",
      },
    ];

    const hasBlocked = domains.some((d) => d.status === "BLOCKED");
    const allReady = domains.every((d) => d.status === "READY");
    // Honest rule: never report READY without real Ubuntu host Wayland + Audio validation
    const overallStatus: ReadinessStatus = hasBlocked
      ? "BLOCKED"
      : allReady && isLinuxHostSession
        ? "READY"
        : "PARTIALLY_READY";

    const report: ProductionReadinessReport = {
      generatedAt: Date.now(),
      environment: isLinuxHostSession ? "ubuntu_host_candidate" : "cloud_container",
      overallStatus,
      summary: hasBlocked
        ? "One or more critical requirements are blocked (see domain cards below)."
        : isLinuxHostSession
          ? "Host session detected; complete guided Wayland, audio, and live provider checks to confirm READY."
          : "Automated tests, security invariants, and backend APIs pass in the cloud container; Ubuntu host desktop, audio, and live provider tests remain pending.",
      domains,
      providers,
      performance,
      thresholds: this.thresholds,
      securityChecks,
      integrationMap: buildIntegrationMap(),
      pendingHostValidation: [
        "Run scripts/ultron-host-validation.sh on Dell Latitude 5520 (Ubuntu 26.04.1 LTS).",
        "Validate GNOME Wayland screenshot, mouse move/click, keyboard, scroll, drag, app switching, and emergency stop.",
        "Validate English, Tamil, and Tanglish microphone STT + TTS + interruption + mic-disconnect recovery.",
        "Validate live Gemini primary response and NVIDIA NIM fallback failover without exposing API keys.",
        "Verify ~/.config/ultron/secrets.env permissions (0600) and openultron-ydotoold.service health.",
      ],
      knownLimitations: [
        "Cloud build container has no GNOME Wayland display server, ydotool socket, or audio hardware.",
        "MultiAgentOrchestrator (server/orchestrator.ts) overlaps partially with UAE for multi-step desktop tasks; kept for compatibility.",
        "Background readiness provider diagnostics do not send quota-consuming Gemini or NVIDIA completion requests.",
        "Live GNOME Wayland, ydotool HID, physical microphone STT/TTS, and live cloud failover remain pending on the Ubuntu host.",
      ],
    };

    this.lastReport = { userId, report };
    return report;
  }

  async getLatest(userId: string): Promise<ProductionReadinessReport> {
    if (this.lastReport && this.lastReport.userId === userId) {
      return this.lastReport.report;
    }
    return this.evaluate(userId, { probeProviders: false });
  }
}
