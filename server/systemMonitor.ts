import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./safety.ts";

export type MonitoredServiceName =
  | "omniroute"
  | "gemini"
  | "nvidia"
  | "ollama"
  | "local_agent";

export type CircuitState = "closed" | "open" | "half_open";

export interface ServiceProbeResult {
  configured: boolean;
  healthy: boolean;
  detail: string;
  error?: string;
  latencyMs?: number;
  meta?: Record<string, unknown>;
}

export interface ServiceHealthSnapshot {
  name: MonitoredServiceName;
  configured: boolean;
  healthy: boolean;
  circuit: CircuitState;
  consecutiveFailures: number;
  latencyMs: number | null;
  lastCheckedAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  detail: string;
  openedAt: number | null;
  nextRetryAt: number | null;
  meta?: Record<string, unknown>;
}

export interface SystemHealthSnapshot {
  status: "healthy" | "degraded" | "offline";
  mode: "cloud" | "offline_ollama" | "unavailable";
  offlineFallback: boolean;
  recommendedProvider: "gemini" | "omniroute" | "nvidia" | "ollama" | "none";
  ollamaKeepAlive: "30m";
  uptimeSec: number;
  checkedAt: string;
  services: Record<MonitoredServiceName, ServiceHealthSnapshot>;
  scheduler?: SchedulerStats;
}

export type ServiceProbeFn = (signal: AbortSignal) => Promise<ServiceProbeResult>;

export interface SystemMonitorOptions {
  probes: Record<MonitoredServiceName, ServiceProbeFn>;
  failureThreshold?: number;
  cooldownMs?: number;
  intervalMs?: number;
  probeTimeoutMs?: number;
  now?: () => number;
  getSchedulerStats?: () => SchedulerStats;
}

interface InternalCircuitEntry {
  configured: boolean;
  healthy: boolean;
  circuit: CircuitState;
  consecutiveFailures: number;
  latencyMs: number | null;
  lastCheckedAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  detail: string;
  openedAt: number | null;
  nextRetryAt: number | null;
  meta?: Record<string, unknown>;
}

const SERVICE_NAMES: MonitoredServiceName[] = [
  "omniroute",
  "gemini",
  "nvidia",
  "ollama",
  "local_agent",
];

const CLOUD_SERVICES: MonitoredServiceName[] = ["gemini", "omniroute", "nvidia"];

function freshEntry(name: MonitoredServiceName): InternalCircuitEntry {
  return {
    configured: false,
    healthy: false,
    circuit: "closed",
    consecutiveFailures: 0,
    latencyMs: null,
    lastCheckedAt: null,
    lastSuccessAt: null,
    lastError: null,
    detail: `${name} not yet checked`,
    openedAt: null,
    nextRetryAt: null,
  };
}

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<T>((_, reject) => {
        controller.signal.addEventListener(
          "abort",
          () => reject(new Error(`${label} probe timed out after ${timeoutMs}ms`)),
          { once: true },
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class SystemMonitor {
  private readonly probes: Record<MonitoredServiceName, ServiceProbeFn>;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly intervalMs: number;
  private readonly probeTimeoutMs: number;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly getSchedulerStats?: () => SchedulerStats;
  private readonly entries: Record<MonitoredServiceName, InternalCircuitEntry>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<SystemHealthSnapshot> | null = null;

  constructor(options: SystemMonitorOptions) {
    this.probes = options.probes;
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.cooldownMs = Math.max(1_000, options.cooldownMs ?? 30_000);
    this.intervalMs = Math.max(5_000, options.intervalMs ?? 30_000);
    this.probeTimeoutMs = Math.max(100, options.probeTimeoutMs ?? 2_500);
    this.now = options.now ?? (() => Date.now());
    this.startedAt = this.now();
    this.getSchedulerStats = options.getSchedulerStats;
    this.entries = {
      omniroute: freshEntry("omniroute"),
      gemini: freshEntry("gemini"),
      nvidia: freshEntry("nvidia"),
      ollama: freshEntry("ollama"),
      local_agent: freshEntry("local_agent"),
    };
  }

  private refreshHalfOpen(name: MonitoredServiceName, ts: number): void {
    const entry = this.entries[name];
    if (entry.circuit === "open" && entry.nextRetryAt !== null && ts >= entry.nextRetryAt) {
      entry.circuit = "half_open";
    }
  }

  isOpen(name: MonitoredServiceName): boolean {
    const ts = this.now();
    this.refreshHalfOpen(name, ts);
    return this.entries[name].circuit === "open";
  }

  recordOutcome(
    name: MonitoredServiceName,
    ok: boolean,
    error?: string | null,
    latencyMs?: number | null,
    extra?: { configured?: boolean; detail?: string; meta?: Record<string, unknown> },
  ): void {
    const ts = this.now();
    const entry = this.entries[name];
    entry.lastCheckedAt = ts;
    if (extra?.configured !== undefined) entry.configured = extra.configured;
    if (latencyMs !== undefined) entry.latencyMs = latencyMs;
    if (extra?.meta !== undefined) entry.meta = extra.meta;

    // Unconfigured services stay closed (do not trip circuit breakers on missing optional keys).
    if (extra?.configured === false) {
      entry.healthy = false;
      entry.circuit = "closed";
      entry.consecutiveFailures = 0;
      entry.openedAt = null;
      entry.nextRetryAt = null;
      entry.lastError = null;
      entry.detail = extra.detail || `${name} not configured`;
      return;
    }

    if (ok) {
      entry.healthy = true;
      entry.circuit = "closed";
      entry.consecutiveFailures = 0;
      entry.openedAt = null;
      entry.nextRetryAt = null;
      entry.lastSuccessAt = ts;
      entry.lastError = null;
      if (extra?.detail) entry.detail = extra.detail;
      return;
    }

    entry.healthy = false;
    entry.consecutiveFailures += 1;
    const cleanErr = error ? redactSecrets(String(error)).slice(0, 220) : `${name} unavailable`;
    entry.lastError = cleanErr;
    entry.detail = extra?.detail || cleanErr;

    if (entry.circuit === "half_open" || entry.consecutiveFailures >= this.failureThreshold) {
      entry.circuit = "open";
      entry.openedAt = ts;
      entry.nextRetryAt = ts + this.cooldownMs;
    }
  }

  async checkAll(options?: { force?: boolean }): Promise<SystemHealthSnapshot> {
    if (this.inFlight && !options?.force) return this.inFlight;
    const run = (async () => {
      await Promise.all(
        SERVICE_NAMES.map(async (name) => {
          const ts = this.now();
          this.refreshHalfOpen(name, ts);
          const started = this.now();
          try {
            const res = await runWithTimeout(
              this.probes[name],
              this.probeTimeoutMs,
              name,
            );
            const latency = res.latencyMs ?? Math.max(0, this.now() - started);
            this.recordOutcome(name, res.configured && res.healthy, res.error, latency, {
              configured: res.configured,
              detail: res.detail,
              meta: res.meta,
            });
          } catch (err) {
            const latency = Math.max(0, this.now() - started);
            this.recordOutcome(
              name,
              false,
              err instanceof Error ? err.message : `${name} probe failed`,
              latency,
              { configured: true },
            );
          }
        }),
      );
      return this.getSnapshot();
    })();
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  getSnapshot(): SystemHealthSnapshot {
    const ts = this.now();
    for (const name of SERVICE_NAMES) {
      this.refreshHalfOpen(name, ts);
    }
    const cloudHealthy = CLOUD_SERVICES.some(
      (name) => this.entries[name].configured && this.entries[name].healthy && this.entries[name].circuit !== "open",
    );
    const ollamaHealthy = this.entries.ollama.healthy && this.entries.ollama.circuit !== "open";

    const recommendedProvider: SystemHealthSnapshot["recommendedProvider"] =
      this.entries.gemini.configured && this.entries.gemini.healthy && this.entries.gemini.circuit !== "open"
        ? "gemini"
        : this.entries.omniroute.configured && this.entries.omniroute.healthy && this.entries.omniroute.circuit !== "open"
          ? "omniroute"
          : this.entries.nvidia.configured && this.entries.nvidia.healthy && this.entries.nvidia.circuit !== "open"
            ? "nvidia"
            : ollamaHealthy
              ? "ollama"
              : "none";

    const offlineFallback = !cloudHealthy;
    const mode: SystemHealthSnapshot["mode"] = cloudHealthy
      ? "cloud"
      : ollamaHealthy
        ? "offline_ollama"
        : "unavailable";

    const anyOpen = SERVICE_NAMES.some((n) => this.entries[n].circuit === "open");
    const status: SystemHealthSnapshot["status"] =
      mode === "unavailable"
        ? "offline"
        : offlineFallback || anyOpen || !this.entries.local_agent.healthy
          ? "degraded"
          : "healthy";

    const services = Object.fromEntries(
      SERVICE_NAMES.map((name) => [name, { name, ...this.entries[name] }]),
    ) as Record<MonitoredServiceName, ServiceHealthSnapshot>;

    return {
      status,
      mode,
      offlineFallback,
      recommendedProvider,
      ollamaKeepAlive: "30m",
      uptimeSec: Math.max(0, Math.floor((ts - this.startedAt) / 1000)),
      checkedAt: new Date(ts).toISOString(),
      services,
      ...(this.getSchedulerStats ? { scheduler: this.getSchedulerStats() } : {}),
    };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.checkAll();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Minimal Scheduled / Background Task Runner
// ---------------------------------------------------------------------------

export type ScheduledTaskKind = "reminder" | "health_check" | "note";
export type ScheduledTaskStatus = "pending" | "running" | "completed" | "cancelled" | "failed";

export interface ScheduledTask {
  id: string;
  userId: string;
  projectId: string;
  kind: ScheduledTaskKind;
  title: string;
  message: string;
  runAt: number;
  intervalMs: number | null;
  status: ScheduledTaskStatus;
  runs: number;
  createdAt: number;
  updatedAt: number;
  lastRunAt: number | null;
  lastResult: string | null;
}

export interface SchedulerStats {
  total: number;
  pending: number;
  running: number;
  completed: number;
  cancelled: number;
  failed: number;
}

export interface TaskSchedulerOptions {
  persistPath?: string | null;
  tickIntervalMs?: number;
  maxTasks?: number;
  now?: () => number;
  onExecute?: (task: ScheduledTask) => Promise<string | void> | string | void;
}

function atomicWriteOwnerOnly(filePath: string, data: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, data, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on filesystems that disallow chmod
  }
}

export class TaskScheduler {
  private readonly persistPath: string | null;
  private readonly tickIntervalMs: number;
  private readonly maxTasks: number;
  private readonly now: () => number;
  private readonly onExecute?: TaskSchedulerOptions["onExecute"];
  private tasks: ScheduledTask[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(options?: TaskSchedulerOptions) {
    if (options?.persistPath === null || process.env.ULTRON_EPHEMERAL_SCHEDULER === "1") {
      this.persistPath = null;
    } else if (options?.persistPath) {
      this.persistPath = path.resolve(options.persistPath);
    } else if (process.env.ULTRON_SCHEDULER_PATH?.trim()) {
      this.persistPath = path.resolve(process.env.ULTRON_SCHEDULER_PATH.trim());
    } else {
      // Safe default: in-memory unless explicitly persisted via ULTRON_SCHEDULER_PATH
      this.persistPath = null;
    }
    this.tickIntervalMs = Math.max(1_000, options?.tickIntervalMs ?? 15_000);
    this.maxTasks = Math.max(1, options?.maxTasks ?? 100);
    this.now = options?.now ?? (() => Date.now());
    this.onExecute = options?.onExecute;
    this.load();
  }

  private load(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = fs.readFileSync(this.persistPath, "utf8");
      const parsed = JSON.parse(raw) as { tasks?: ScheduledTask[] };
      if (Array.isArray(parsed.tasks)) {
        this.tasks = parsed.tasks.slice(0, this.maxTasks);
      }
    } catch {
      // Start clean if file is corrupt
    }
  }

  private save(): void {
    if (!this.persistPath) return;
    try {
      atomicWriteOwnerOnly(this.persistPath, JSON.stringify({ tasks: this.tasks }, null, 2));
    } catch {
      // Non-fatal
    }
  }

  create(params: {
    userId: string;
    projectId?: string;
    kind?: ScheduledTaskKind;
    title: string;
    message?: string;
    runAt?: number;
    delayMs?: number;
    intervalMs?: number | null;
  }): { ok: boolean; task?: ScheduledTask; error?: string } {
    const title = redactSecrets(String(params.title || "").trim()).slice(0, 120);
    if (!title) return { ok: false, error: "title is required." };
    const activeCount = this.tasks.filter((t) => t.status === "pending" || t.status === "running").length;
    if (activeCount >= this.maxTasks) {
      return { ok: false, error: `Maximum active tasks limit (${this.maxTasks}) reached.` };
    }

    const kind: ScheduledTaskKind =
      params.kind === "health_check" || params.kind === "note" ? params.kind : "reminder";
    const ts = this.now();
    const delayMs = typeof params.delayMs === "number" && Number.isFinite(params.delayMs)
      ? Math.max(0, params.delayMs)
      : 0;
    const runAt = typeof params.runAt === "number" && Number.isFinite(params.runAt)
      ? params.runAt
      : ts + delayMs;
    const intervalMs =
      typeof params.intervalMs === "number" && Number.isFinite(params.intervalMs) && params.intervalMs > 0
        ? Math.max(10_000, Math.floor(params.intervalMs))
        : null;

    const task: ScheduledTask = {
      id: `tsk_${crypto.randomBytes(6).toString("hex")}`,
      userId: String(params.userId || "local-default"),
      projectId: String(params.projectId || "global").trim() || "global",
      kind,
      title,
      message: redactSecrets(String(params.message || "").trim()).slice(0, 500),
      runAt,
      intervalMs,
      status: "pending",
      runs: 0,
      createdAt: ts,
      updatedAt: ts,
      lastRunAt: null,
      lastResult: null,
    };
    this.tasks.unshift(task);
    if (this.tasks.length > this.maxTasks * 2) this.tasks.length = this.maxTasks * 2;
    this.save();
    return { ok: true, task: { ...task } };
  }

  list(userId: string, options?: { status?: ScheduledTaskStatus; projectId?: string }): ScheduledTask[] {
    return this.tasks
      .filter((t) => {
        if (t.userId !== userId) return false;
        if (options?.status && t.status !== options.status) return false;
        if (options?.projectId && t.projectId !== options.projectId) return false;
        return true;
      })
      .map((t) => ({ ...t }));
  }

  get(userId: string, id: string): ScheduledTask | null {
    const found = this.tasks.find((t) => t.id === id && t.userId === userId);
    return found ? { ...found } : null;
  }

  cancel(userId: string, id: string): boolean {
    const found = this.tasks.find((t) => t.id === id && t.userId === userId);
    if (!found) return false;
    if (found.status === "cancelled" || found.status === "completed") return false;
    found.status = "cancelled";
    found.updatedAt = this.now();
    found.lastResult = "Cancelled by user.";
    this.save();
    return true;
  }

  async tick(nowOverride?: number): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    let executed = 0;
    try {
      const ts = nowOverride ?? this.now();
      const due = this.tasks.filter((t) => t.status === "pending" && t.runAt <= ts);
      for (const task of due) {
        task.status = "running";
        task.updatedAt = ts;
        try {
          const out = this.onExecute ? await this.onExecute({ ...task }) : undefined;
          task.runs += 1;
          task.lastRunAt = ts;
          task.lastResult = typeof out === "string" && out ? redactSecrets(out).slice(0, 300) : "Executed.";
          if (task.intervalMs) {
            task.status = "pending";
            task.runAt = ts + task.intervalMs;
          } else {
            task.status = "completed";
          }
          executed += 1;
        } catch (err) {
          task.runs += 1;
          task.lastRunAt = ts;
          task.status = "failed";
          task.lastResult = redactSecrets(err instanceof Error ? err.message : "Task failed").slice(0, 300);
        }
        task.updatedAt = this.now();
      }
      if (due.length > 0) this.save();
    } finally {
      this.ticking = false;
    }
    return executed;
  }

  stats(): SchedulerStats {
    const out: SchedulerStats = {
      total: this.tasks.length,
      pending: 0,
      running: 0,
      completed: 0,
      cancelled: 0,
      failed: 0,
    };
    for (const t of this.tasks) {
      out[t.status] += 1;
    }
    return out;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
