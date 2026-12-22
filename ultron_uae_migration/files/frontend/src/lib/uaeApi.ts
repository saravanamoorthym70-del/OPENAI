import { getAuthToken } from './workspaceApi';

export type UaeTaskStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface UaeVerificationResult {
  verified: boolean;
  strategy: string;
  evidence: string;
  checkedAt: number;
}

export interface UaeRecoveryAttempt {
  attempt: number;
  failureClass: string;
  action: string;
  reason: string;
  ts: number;
}

export interface UaeApprovalRecord {
  id: string;
  taskId: string;
  stepId: string;
  userId: string;
  toolId: string;
  args: Record<string, unknown>;
  scope: string;
  reason: string;
  status: string;
  createdAt: number;
  expiresAt: number;
}

export interface UaeTaskStep {
  id: string;
  toolId: string;
  domain: string;
  label: string;
  args: Record<string, unknown>;
  dependsOn: string[];
  parallelGroup?: string;
  permissionScope: string;
  permissionLevel: 1 | 2 | 3;
  requiresApproval: boolean;
  mutating: boolean;
  reversible: boolean;
  verificationStrategy: string;
  status: string;
  attempts: number;
  observationBefore?: string;
  observationAfter?: string;
  outputPreview?: string;
  error?: string;
  failureClass?: string;
  verification?: UaeVerificationResult;
  recoveryAttempts: UaeRecoveryAttempt[];
  approvalId?: string;
}

export interface UaeTaskRecord {
  taskId: string;
  userId: string;
  projectId: string;
  goal: string;
  language: string;
  source: string;
  status: UaeTaskStatus;
  progress: number;
  currentStepId: string | null;
  activeToolId: string | null;
  steps: UaeTaskStep[];
  pendingApprovals: UaeApprovalRecord[];
  checkpoints: Array<{ stepId: string; toolId: string; rollbackKind?: string; backupId?: string; createdPath?: string }>;
  visualObservations: string[];
  errors: string[];
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  summary: string;
}

export interface UaeToolDescriptor {
  id: string;
  label: string;
  domain: string;
  description: string;
  permissionScope: string;
  permissionLevel: 1 | 2 | 3;
  riskLevel: 'low' | 'medium' | 'high';
  executionEnv: string;
  timeoutMs: number;
  cancellable: boolean;
  reversible: boolean;
  mutating: boolean;
  verificationStrategy: string;
  sourceModule: string;
}

export interface UaeContextSnapshot {
  userId: string;
  activeTaskId: string | null;
  previousStep: { taskId: string; stepId: string; toolId: string; label: string } | null;
  currentApp: string | null;
  relevantFiles: string[];
  lastVerifiedResult: { toolId: string; summary: string; ts: number } | null;
  pendingApprovalCount: number;
  failedOperations: Array<{ taskId: string; stepId: string; toolId: string; error: string; ts: number }>;
  recoveryState: string;
}

async function uaeFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  if (token && !headers.Authorization) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, { ...init, headers });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; detail?: string; ok?: boolean };
  if (!res.ok) {
    throw new Error(data.error || data.detail || `Request failed (HTTP ${res.status})`);
  }
  return data;
}

export const uaeApi = {
  getRegistry: () =>
    uaeFetch<{ ok: boolean; summary: { total: number; byDomain: Record<string, number>; byLevel: Record<string, number> }; tools: UaeToolDescriptor[] }>('/v1/uae/registry'),
  getContext: () => uaeFetch<{ ok: boolean; context: UaeContextSnapshot }>('/v1/uae/context'),
  listTasks: () => uaeFetch<{ ok: boolean; tasks: UaeTaskRecord[] }>('/v1/uae/tasks'),
  previewPlan: (goal: string) =>
    uaeFetch<{ ok: boolean; goal: string; steps: UaeTaskStep[] }>('/v1/uae/plan', {
      method: 'POST',
      body: JSON.stringify({ goal }),
    }),
  startTask: (goal: string, source: 'text' | 'voice' = 'text') =>
    uaeFetch<{ ok: boolean; task: UaeTaskRecord; duplicate?: boolean }>('/v1/uae/tasks', {
      method: 'POST',
      body: JSON.stringify({ goal, source, autoStart: true }),
    }),
  pauseTask: (taskId: string) =>
    uaeFetch<{ ok: boolean; task: UaeTaskRecord }>(`/v1/uae/tasks/${encodeURIComponent(taskId)}/pause`, { method: 'POST' }),
  resumeTask: (taskId: string) =>
    uaeFetch<{ ok: boolean; task: UaeTaskRecord }>(`/v1/uae/tasks/${encodeURIComponent(taskId)}/resume`, { method: 'POST' }),
  stopTask: (taskId: string) =>
    uaeFetch<{ ok: boolean; task: UaeTaskRecord }>(`/v1/uae/tasks/${encodeURIComponent(taskId)}/stop`, { method: 'POST' }),
  decideApproval: (taskId: string, approvalId: string, decision: 'approve' | 'reject') =>
    uaeFetch<{ ok: boolean; task: UaeTaskRecord }>(
      `/v1/uae/tasks/${encodeURIComponent(taskId)}/approvals/${encodeURIComponent(approvalId)}/decide`,
      { method: 'POST', body: JSON.stringify({ decision }) },
    ),
  rollbackTask: (taskId: string) =>
    uaeFetch<{ ok: boolean; rolledBack: string[]; errors: string[]; task?: UaeTaskRecord }>(
      `/v1/uae/tasks/${encodeURIComponent(taskId)}/rollback`,
      { method: 'POST' },
    ),
  stopAll: () =>
    uaeFetch<{ ok: boolean; stoppedTasks: number; cancelledJobs: number }>('/v1/uae/stop-all', { method: 'POST' }),
};
