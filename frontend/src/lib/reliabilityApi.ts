import { getAuthToken } from './workspaceApi';

export type HealthStatus = 'HEALTHY' | 'DEGRADED' | 'UNAVAILABLE' | 'NEEDS_ATTENTION';

export type RollbackStatus =
  | 'not_needed'
  | 'pending'
  | 'fully_rolled_back'
  | 'partially_rolled_back'
  | 'not_reversible'
  | 'failed';

export interface ComponentHealth {
  component: string;
  status: HealthStatus;
  summary: string;
  checkedAt: number;
  details?: Record<string, string | number | boolean | null>;
}

export interface HealthReport {
  id: string;
  overallStatus: HealthStatus;
  generatedAt: number;
  components: ComponentHealth[];
  queue: {
    activeTasks: number;
    awaitingApproval: number;
    failedTasks: number;
    completedTasks: number;
  };
  resources: {
    memoryUsedPct: number;
    freeMemoryMb: number;
    totalMemoryMb: number;
    diskFreeMb: number | null;
  };
}

export interface FailureDiagnosis {
  category: string;
  confidence: 'confirmed' | 'probable';
  summary: string;
  evidence: string[];
  recommendedAction: string;
  eligibleForAutoRetry: boolean;
}

export interface ReliabilityOperationRecord {
  operation_id: string;
  task_id: string;
  user_id: string;
  step_id: string;
  tool_id: string;
  mutating: boolean;
  status: string;
  start_time: number;
  end_time: number | null;
  error_category: string | null;
  error_message: string | null;
  recovery_attempts: number;
  verification_status: 'verified' | 'failed' | 'unverified';
  rollback_status: RollbackStatus;
  diagnosis: FailureDiagnosis | null;
}

export interface RecoveryPlan {
  id: string;
  taskId: string;
  stepId: string | null;
  userId: string;
  category: string;
  strategy: string;
  canAutoExecute: boolean;
  requiresApproval: boolean;
  boundedTimeoutMs: number;
  maxAttempts: number;
  steps: string[];
  safetyNotes: string[];
  createdAt: number;
}

export interface RecoveryHistoryEntry {
  id: string;
  userId: string;
  taskId: string;
  stepId: string | null;
  strategy: string;
  outcome: 'recovered' | 'blocked' | 'failed' | 'skipped';
  detail: string;
  ts: number;
}

export interface RedactedDiagnosticReport {
  exportedAt: number;
  version: string;
  redacted: true;
  note: string;
  health: HealthReport;
  failures: ReliabilityOperationRecord[];
  recoveries: RecoveryHistoryEntry[];
}

export interface RollbackResult {
  ok: boolean;
  status: number;
  rollbackStatus: RollbackStatus;
  rolledBack: string[];
  errors: string[];
  detail: string;
}

export interface RecoveryExecutionResult {
  ok: boolean;
  status: number;
  outcome: 'recovered' | 'blocked' | 'failed' | 'skipped';
  plan?: RecoveryPlan;
  detail: string;
}

async function reliabilityFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  if (token && !headers.Authorization) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, { ...init, headers });
  const data = (await res.json().catch(() => ({}))) as T & {
    error?: string;
    detail?: string;
    ok?: boolean;
  };
  if (!res.ok) {
    throw new Error(data.error || data.detail || `Request failed (HTTP ${res.status})`);
  }
  return data;
}

export const reliabilityApi = {
  getHealth: () =>
    reliabilityFetch<{ ok: boolean; report: HealthReport }>('/v1/reliability/health'),

  runDiagnostics: () =>
    reliabilityFetch<{ ok: boolean; report: HealthReport }>('/v1/reliability/diagnostics', {
      method: 'POST',
    }),

  listFailures: (limit = 30) =>
    reliabilityFetch<{ ok: boolean; failures: ReliabilityOperationRecord[] }>(
      `/v1/reliability/failures?limit=${encodeURIComponent(String(limit))}`,
    ),

  getHistory: (limit = 40) =>
    reliabilityFetch<{
      ok: boolean;
      operations: ReliabilityOperationRecord[];
      recoveries: RecoveryHistoryEntry[];
      healthReports: HealthReport[];
    }>(`/v1/reliability/history?limit=${encodeURIComponent(String(limit))}`),

  getTaskReliability: (taskId: string) =>
    reliabilityFetch<{
      ok: boolean;
      taskId: string;
      status?: string;
      rollback?: { status: RollbackStatus; detail: string; verifiedAt?: number };
      operations: ReliabilityOperationRecord[];
      failureCount: number;
    }>(`/v1/reliability/tasks/${encodeURIComponent(taskId)}`),

  planRecovery: (taskId: string, stepId?: string) =>
    reliabilityFetch<{ ok: boolean; status: number; plan?: RecoveryPlan; error?: string }>(
      '/v1/reliability/recovery/plan',
      {
        method: 'POST',
        body: JSON.stringify({ taskId, ...(stepId ? { stepId } : {}) }),
      },
    ),

  executeRecovery: (taskId: string, stepId?: string) =>
    reliabilityFetch<RecoveryExecutionResult>('/v1/reliability/recovery/execute', {
      method: 'POST',
      body: JSON.stringify({ taskId, ...(stepId ? { stepId } : {}) }),
    }),

  rollbackTask: (taskId: string) =>
    reliabilityFetch<RollbackResult>(`/v1/reliability/rollback/${encodeURIComponent(taskId)}`, {
      method: 'POST',
    }),

  exportReport: () =>
    reliabilityFetch<{ ok: boolean; report: RedactedDiagnosticReport }>('/v1/reliability/export'),

  runVoiceCommand: (transcript: string) =>
    reliabilityFetch<{
      ok: boolean;
      matched: boolean;
      action?: string;
      message?: string;
      detail?: string;
      report?: HealthReport;
      plan?: RecoveryPlan;
    }>('/v1/reliability/voice', {
      method: 'POST',
      body: JSON.stringify({ transcript }),
    }),
};
