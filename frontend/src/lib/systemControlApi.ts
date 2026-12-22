import { getAuthToken } from './workspaceApi';

export type PermissionLevel = 1 | 2 | 3;

export interface PermissionLevelMeta {
  level: PermissionLevel;
  key: 'level_1_autonomous' | 'level_2_confirmation' | 'level_3_restricted';
  name: string;
  summary: string;
  runtimeGrantable: boolean;
}

export interface PermissionScopeInfo {
  scope: string;
  label: string;
  description: string;
  level: PermissionLevel;
  levelKey: string;
  category: string;
  grantable: boolean;
  defaultTtlMs: number;
  maxTtlMs: number;
  adminOnlyGrant: boolean;
  activeGrant: boolean;
}

export interface PermissionGrantRecord {
  id: string;
  userId: string;
  scope: string;
  level: PermissionLevel;
  grantedBy: string;
  reason: string;
  grantedAt: number;
  expiresAt: number;
}

export interface PermissionAuditEntry {
  id: string;
  ts: number;
  userId: string;
  actor: string;
  action: string;
  scope: string;
  level: PermissionLevel;
  decision: 'allow' | 'require_approval' | 'deny';
  detail: string;
}

export interface PermissionsSnapshot {
  ok: boolean;
  userId: string;
  levels: PermissionLevelMeta[];
  activeGrants: PermissionGrantRecord[];
  scopes: PermissionScopeInfo[];
  restrictedScopes: PermissionScopeInfo[];
  audit: PermissionAuditEntry[];
}

export interface CapabilityRegistryEntry {
  id: string;
  kind: 'tool' | 'system_tool' | 'terminal_tier' | 'restricted_rule';
  name: string;
  label: string;
  description: string;
  category: string;
  scope: string;
  level: PermissionLevel;
  levelKey: string;
  riskLevel: 'low' | 'medium' | 'high';
  reversible: boolean;
  requiresLocalAgent: boolean;
  grantable: boolean;
  timeoutMs?: number;
  activeGrant?: boolean;
  available?: boolean;
}

export interface CapabilityRegistryResponse {
  ok: boolean;
  levels: PermissionLevelMeta[];
  localAgentConnected: boolean;
  summary: {
    total: number;
    level1Autonomous: number;
    level2Confirmation: number;
    level3Restricted: number;
    activeGrants: number;
  };
  entries: CapabilityRegistryEntry[];
  scopes: PermissionScopeInfo[];
}

export interface TerminalJobSummary {
  jobId: string;
  userId: string;
  command: string;
  args: string[];
  cwd: string;
  level: PermissionLevel;
  scope: string;
  status: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  error?: string;
}

export interface TerminalApprovalRecord {
  id: string;
  userId: string;
  command: string;
  args: string[];
  cwd: string;
  scope: string;
  level: PermissionLevel;
  reason: string;
  actionHash: string;
  createdAt: number;
  expiresAt: number;
  status: string;
}

export interface TerminalJobsResponse {
  ok: boolean;
  active: TerminalJobSummary[];
  recent: TerminalJobSummary[];
  pendingApprovals: TerminalApprovalRecord[];
}

export interface TerminalExecuteResponse {
  ok: boolean;
  status: number;
  outcome: string;
  jobId?: string;
  command: string;
  args: string[];
  cwd?: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  approval?: TerminalApprovalRecord;
  error?: string;
}

async function controlFetch<T>(url: string, init: RequestInit = {}): Promise<{ status: number; data: T }> {
  const token = getAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  if (token && !headers.Authorization && !headers.authorization) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, { ...init, headers });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

export const systemControlApi = {
  async getPermissions(): Promise<PermissionsSnapshot> {
    const { status, data } = await controlFetch<PermissionsSnapshot & { detail?: string; error?: string }>('/v1/permissions');
    if (status >= 400 || !data.ok) {
      throw new Error(data.error || data.detail || `Failed to load permissions (HTTP ${status})`);
    }
    return data;
  },

  async grantScope(scope: string, ttlMs?: number, reason?: string): Promise<{ ok: boolean; grant?: PermissionGrantRecord; error?: string }> {
    const { status, data } = await controlFetch<{ ok: boolean; grant?: PermissionGrantRecord; error?: string; detail?: string }>(
      `/v1/permissions/${encodeURIComponent(scope)}/grant`,
      {
        method: 'POST',
        body: JSON.stringify({ ttlMs, reason }),
      },
    );
    if (status >= 400 || !data.ok) {
      throw new Error(data.error || data.detail || `Grant rejected (HTTP ${status})`);
    }
    return data;
  },

  async revokeScope(scope: string): Promise<{ ok: boolean; revoked: boolean }> {
    const { status, data } = await controlFetch<{ ok: boolean; revoked: boolean; error?: string; detail?: string }>(
      `/v1/permissions/${encodeURIComponent(scope)}/revoke`,
      { method: 'POST' },
    );
    if (status >= 400 || !data.ok) {
      throw new Error(data.error || data.detail || `Revoke failed (HTTP ${status})`);
    }
    return data;
  },

  async revokeAll(reason = 'Revoke-all from System Control panel'): Promise<{ ok: boolean; revokedCount: number; cancelledJobs: number }> {
    const { status, data } = await controlFetch<{ ok: boolean; revokedCount: number; cancelledJobs: number; error?: string; detail?: string }>(
      '/v1/permissions/revoke-all',
      {
        method: 'POST',
        body: JSON.stringify({ reason, cancelActiveJobs: true }),
      },
    );
    if (status >= 400 || !data.ok) {
      throw new Error(data.error || data.detail || `Revoke-all failed (HTTP ${status})`);
    }
    return data;
  },

  async getCapabilityRegistry(): Promise<CapabilityRegistryResponse> {
    const { status, data } = await controlFetch<CapabilityRegistryResponse & { error?: string; detail?: string }>(
      '/v1/capabilities/registry',
    );
    if (status >= 400 || !data.ok) {
      throw new Error(data.error || data.detail || `Failed to load capability registry (HTTP ${status})`);
    }
    return data;
  },

  async getTerminalJobs(): Promise<TerminalJobsResponse> {
    const { status, data } = await controlFetch<TerminalJobsResponse & { error?: string; detail?: string }>(
      '/v1/terminal/jobs',
    );
    if (status >= 400 || !data.ok) {
      throw new Error(data.error || data.detail || `Failed to load terminal jobs (HTTP ${status})`);
    }
    return data;
  },

  async executeTerminal(payload: {
    command: string;
    args?: string[];
    cwd?: string;
    timeoutMs?: number;
    approvalId?: string;
  }): Promise<TerminalExecuteResponse> {
    const { status, data } = await controlFetch<TerminalExecuteResponse>('/v1/terminal/execute', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return { ...data, status: data.status ?? status };
  },

  async decideTerminalApproval(approvalId: string, decision: 'approve' | 'reject'): Promise<{ ok: boolean; approval?: TerminalApprovalRecord; error?: string }> {
    const { status, data } = await controlFetch<{ ok: boolean; approval?: TerminalApprovalRecord; error?: string; detail?: string }>(
      `/v1/terminal/approvals/${encodeURIComponent(approvalId)}/decide`,
      {
        method: 'POST',
        body: JSON.stringify({ decision }),
      },
    );
    if (status >= 400 || !data.ok) {
      throw new Error(data.error || data.detail || `Approval decision failed (HTTP ${status})`);
    }
    return data;
  },

  async cancelTerminalJob(jobId: string): Promise<{ ok: boolean; cancelled: boolean }> {
    const { status, data } = await controlFetch<{ ok: boolean; cancelled: boolean; error?: string; detail?: string }>(
      `/v1/terminal/cancel/${encodeURIComponent(jobId)}`,
      { method: 'POST' },
    );
    if (status >= 400 || !data.ok) {
      throw new Error(data.error || data.detail || `Cancel failed (HTTP ${status})`);
    }
    return data;
  },

  async runSystemTool(tool: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const { status, data } = await controlFetch<Record<string, unknown>>(
      `/v1/system/tools/${encodeURIComponent(tool)}`,
      {
        method: 'POST',
        body: JSON.stringify({ args }),
      },
    );
    return { ...data, _httpStatus: status };
  },
};
