import { getAuthToken } from './workspaceApi';

export interface PlanStep {
  id: string;
  stage: string;
  agent: string;
  title: string;
  description: string;
  dependencies: string[];
  risk_level: 'low' | 'medium' | 'high' | 'critical';
  requires_approval: boolean;
  status: string;
  checkpoint_note: string;
}

export interface FileInspectionRecord {
  path: string;
  language: string;
  size_bytes: number;
  line_count: number;
  imports: string[];
  symbols: string[];
  sha256: string;
}

export interface FileChangeRecord {
  id: string;
  path: string;
  action: 'create' | 'modify' | 'delete';
  reason: string;
  before_sha256: string | null;
  after_sha256: string | null;
  backup_path: string | null;
  unified_diff: string;
  applied: boolean;
  rolled_back: boolean;
  timestamp: string;
}

export interface CommandExecutionRecord {
  id: string;
  argv: string[];
  cwd: string;
  exit_code: number | null;
  duration_ms: number;
  stdout_excerpt: string;
  stderr_excerpt: string;
  error_category: string;
  approved: boolean;
  blocked_reason: string | null;
  timed_out: boolean;
  cancelled: boolean;
  timestamp: string;
}

export interface TestSuiteResult {
  name: string;
  runner: string;
  command: string[];
  status: 'passed' | 'failed' | 'skipped' | 'not_run' | 'error';
  passed: number;
  failed: number;
  skipped: number;
  duration_ms: number;
  failures: Array<{ test: string; summary: string }>;
  output_excerpt: string;
  error_category: string;
}

export interface RepairAttempt {
  attempt_number: number;
  target_file: string | null;
  root_cause: string;
  proposed_fix: string;
  patch_diff: string;
  applied: boolean;
  verified: boolean;
  escalated: boolean;
  error_message: string;
  timestamp: string;
}

export interface SecurityFinding {
  id: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  category: string;
  message: string;
  file_path: string | null;
  line_number: number | null;
  recommendation: string;
  blocked: boolean;
}

export interface ApprovalRequest {
  id: string;
  title: string;
  description: string;
  category: string;
  risk_level: 'low' | 'medium' | 'high' | 'critical';
  affected_paths: string[];
  diff_preview: string;
  status: 'pending' | 'approved' | 'rejected';
  created_at: string;
  decided_at: string | null;
  decision_note: string;
}

export interface GitCheckpoint {
  available: boolean;
  branch: string;
  commit_sha: string;
  dirty: boolean;
  status_summary: string;
  backup_dir: string;
  created_at: string;
}

export interface DeliverableRecord {
  kind: string;
  path: string;
  sha256: string;
  size_bytes: number;
  description: string;
  verified: boolean;
}

export interface AuditEvent {
  timestamp: string;
  stage: string;
  agent: string;
  action: string;
  outcome: string;
  details: string;
}

export interface EngineeringTaskState {
  task_id: string;
  user_id: string;
  request: string;
  workspace_root: string;
  status: 'idle' | 'running' | 'paused' | 'awaiting_approval' | 'completed' | 'failed' | 'cancelled';
  current_stage: string;
  active_agent: string;
  completed_stages: string[];
  stage_order: string[];
  intent_summary: string;
  requested_capabilities: string[];
  plan: PlanStep[];
  repo_summary: {
    total_files?: number;
    languages?: Record<string, number>;
    dependencies?: Record<string, string[]>;
    duplicate_candidates?: Array<{ type: string; name: string; paths: string[] }>;
    integration_gaps?: Array<{ severity: string; category: string; file: string; message: string }>;
    detected_test_suites?: Array<{ name: string; runner: string; command: string[] }>;
    summary?: string;
  };
  inspected_files: FileInspectionRecord[];
  modified_files: FileChangeRecord[];
  commands_executed: CommandExecutionRecord[];
  test_results: TestSuiteResult[];
  repair_attempts: RepairAttempt[];
  security_findings: SecurityFinding[];
  pending_approvals: ApprovalRequest[];
  git_checkpoint: GitCheckpoint | null;
  rollback_available: boolean;
  deliverables: DeliverableRecord[];
  audit_log: AuditEvent[];
  retry_count: number;
  max_retries: number;
  escalation_reason: string | null;
  final_summary: string;
  created_at: string;
  updated_at: string;
}

export interface EngineeringHistoryItem {
  task_id: string;
  user_id: string;
  request: string;
  status: string;
  current_stage: string;
  modified_count: number;
  tests_run: number;
  repairs: number;
  security_findings: number;
  deliverables: number;
  final_summary: string;
  created_at: string;
  updated_at: string;
}

export interface EngineeringMemoryEntry {
  id: string;
  user_id: string;
  project_id: string;
  kind: 'architecture' | 'decision' | 'task' | 'defect' | 'note';
  title: string;
  content: string;
  tags: string[];
  created_at: string;
  updated_at: string;
}

async function engFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  if (token && !headers.Authorization && !headers.authorization) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(`/v1/engineering${path}`, {
    ...init,
    headers,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(typeof data?.error === 'string' ? data.error : `Request failed (${res.status})`);
  }
  return data as T;
}

function normalizeTaskState(raw: EngineeringTaskState): EngineeringTaskState {
  const maybeCamel = raw as EngineeringTaskState & { pendingApprovals?: unknown };
  const pending_approvals = Array.isArray(raw?.pending_approvals)
    ? raw.pending_approvals
    : Array.isArray(maybeCamel?.pendingApprovals)
      ? (maybeCamel.pendingApprovals as ApprovalRequest[])
      : [];
  return {
    ...raw,
    pending_approvals,
  };
}

export const engineeringApi = {
  getState: () => engFetch<EngineeringTaskState>('/state').then(normalizeTaskState),
  getReport: () => engFetch<Record<string, unknown>>('/report'),
  getHistory: () => engFetch<{ history: EngineeringHistoryItem[] }>('/history'),
  startTask: (payload: {
    request: string;
    run_tests?: boolean;
    include_frontend_tests?: boolean;
    auto_approve?: boolean;
    max_retries?: number;
  }) =>
    engFetch<EngineeringTaskState>('/tasks/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }).then(normalizeTaskState),
  pauseTask: () =>
    engFetch<EngineeringTaskState>('/tasks/pause', { method: 'POST' }).then(normalizeTaskState),
  resumeTask: () =>
    engFetch<EngineeringTaskState>('/tasks/resume', { method: 'POST' }).then(normalizeTaskState),
  stopImmediately: () =>
    engFetch<EngineeringTaskState>('/tasks/stop', { method: 'POST' }).then(normalizeTaskState),
  decideApproval: (approvalId: string, approve: boolean, note = '') =>
    engFetch<EngineeringTaskState>(`/approvals/${encodeURIComponent(approvalId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve, note }),
    }).then(normalizeTaskState),
  rollback: () =>
    engFetch<{ restored_files: string[]; state: EngineeringTaskState }>('/rollback', {
      method: 'POST',
    }).then((res) => ({ ...res, state: normalizeTaskState(res.state) })),
  listMemory: (query = '') =>
    engFetch<{ entries: EngineeringMemoryEntry[] }>(
      query ? `/memory?q=${encodeURIComponent(query)}` : '/memory',
    ),
  addMemory: (payload: {
    kind: EngineeringMemoryEntry['kind'];
    title: string;
    content: string;
    tags?: string[];
  }) =>
    engFetch<{ entry: EngineeringMemoryEntry }>('/memory', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteMemory: (entryId: string) =>
    engFetch<{ removed: boolean }>(`/memory/${encodeURIComponent(entryId)}`, {
      method: 'DELETE',
    }),
  clearMemory: () =>
    engFetch<{ removed_count: number }>('/memory', { method: 'DELETE' }),
  getAiProvidersStatus: async (): Promise<AiProvidersStatus> => {
    const token = getAuthToken();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch('/v1/providers/status', { headers });
    if (!res.ok) throw new Error(`Provider status failed (${res.status})`);
    return (await res.json()) as AiProvidersStatus;
  },
};

export interface AiProvidersStatus {
  activeProvider: string;
  activeModel: string;
  gemini: {
    configured: boolean;
    model: string;
  };
  nvidia: {
    configured: boolean;
    primaryConfigured: boolean;
    secondaryConfigured: boolean;
    activeKeySlot: 'primary' | 'secondary' | 'none';
    primaryEnvName: string | null;
    secondaryEnvName: string | null;
    endpoint: string;
    defaultModel: string;
    circuitBreaker: {
      primaryCooling: boolean;
      secondaryCooling: boolean;
      primaryCoolingUntilMs: number | null;
      secondaryCoolingUntilMs: number | null;
      failoverCount: number;
      totalCalls: number;
    };
  };
  ollama: {
    reachable: boolean;
    baseUrl: string;
    model: string;
  };
}
