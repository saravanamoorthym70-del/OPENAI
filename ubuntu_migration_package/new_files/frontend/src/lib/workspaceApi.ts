// Module-scoped in-memory session token (NEVER stored in localStorage/sessionStorage)
let inMemoryAuthToken: string | null = null;

export function getAuthToken(): string | null {
  return inMemoryAuthToken;
}

export function setAuthToken(token: string | null): void {
  inMemoryAuthToken = token;
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  if (inMemoryAuthToken) {
    headers.Authorization = `Bearer ${inMemoryAuthToken}`;
  }
  const res = await fetch(url, { ...init, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(String((data as { detail?: string }).detail || `HTTP ${res.status}`));
  }
  return data as T;
}

// --- Auth ---
export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: string;
}

export interface AuthStatusResponse {
  hasUsers: boolean;
  authRequired: boolean;
  passcodeRequiredForSetup: boolean;
  authenticated: boolean;
  user: AuthUser | null;
}

export const fetchAuthStatus = () => apiFetch<AuthStatusResponse>('/v1/auth/status');

export async function setupAdminAccount(payload: {
  username: string;
  password: string;
  displayName?: string;
  passcode?: string;
}): Promise<{ token: string; user: AuthUser }> {
  const res = await apiFetch<{ token: string; user: AuthUser }>('/v1/auth/setup', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  setAuthToken(res.token);
  return res;
}

export async function loginAccount(payload: {
  username: string;
  password: string;
}): Promise<{ token: string; user: AuthUser }> {
  const res = await apiFetch<{ token: string; user: AuthUser }>('/v1/auth/login', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  setAuthToken(res.token);
  return res;
}

export async function logoutAccount(): Promise<void> {
  try {
    await apiFetch<{ ok: boolean }>('/v1/auth/logout', { method: 'POST' });
  } finally {
    setAuthToken(null);
  }
}

// --- Memory & Privacy ---
export type MemoryCategory =
  | 'preferences'
  | 'projects'
  | 'conversations'
  | 'frequent_apps'
  | 'task_history'
  | 'language';

export interface MemoryItem {
  id: string;
  userId: string;
  category: MemoryCategory;
  content: string;
  metadata: Record<string, unknown>;
  created_at: number;
}

export interface MemoryStats {
  entries: number;
  conversations: number;
  backend: string;
  byCategory: Record<string, number>;
  frequentApps: Array<{ app: string; count: number }>;
  preferences: Record<string, string | boolean | number>;
}

export interface ConversationSummary {
  id: string;
  title: string;
  language: string;
  updatedAt: number;
  turns: Array<{ role: string; content: string; ts: number; intent?: string }>;
}

export const fetchMemoryStats = () => apiFetch<MemoryStats>('/v1/memory/stats');
export const fetchMemoryList = (category = 'all') =>
  apiFetch<{ entries: MemoryItem[]; userId: string }>(
    `/v1/memory/list?category=${encodeURIComponent(category)}`,
  );
export const storeMemoryEntry = (content: string, category: MemoryCategory) =>
  apiFetch<{ stored: boolean; item: MemoryItem; entries: number }>('/v1/memory/store', {
    method: 'POST',
    body: JSON.stringify({ content, category }),
  });
export const deleteMemoryEntry = (id: string) =>
  apiFetch<{ deleted: string }>(`/v1/memory/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const clearAllMemory = () =>
  apiFetch<{ ok: boolean; deletedMemories: number; deletedConversations: number }>('/v1/memory/all', {
    method: 'DELETE',
  });
export const exportUserMemory = () => apiFetch<Record<string, unknown>>('/v1/memory/export');
export const updateMemoryPreferences = (updates: Record<string, string | boolean | number>) =>
  apiFetch<{ preferences: Record<string, string | boolean | number> }>('/v1/memory/preferences', {
    method: 'PATCH',
    body: JSON.stringify(updates),
  });
export const fetchConversations = () =>
  apiFetch<{ conversations: ConversationSummary[] }>('/v1/conversations');
export const deleteConversation = (id: string) =>
  apiFetch<{ deleted: string }>(`/v1/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' });

// --- Web Research ---
export interface WebResearchResponse {
  query: string;
  answer: string;
  sources: Array<{ title: string; url: string }>;
  source: 'gemini' | 'unavailable';
  warning?: string;
}

export const runWebResearch = (query: string, language: string) =>
  apiFetch<WebResearchResponse>('/v1/research', {
    method: 'POST',
    body: JSON.stringify({ query, language }),
  });

export function isSafeExternalUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

// --- Developer Mode ---
export interface RepoStatusResponse {
  workspaceRoot: string;
  isGitRepo: boolean;
  branch?: string;
  changes: string[];
  topLevelEntries: string[];
  note?: string;
}

export interface DevBackupItem {
  backupId: string;
  relativePath: string;
  createdAt: number;
}

export interface DevCheckResult {
  ok: boolean;
  check: string;
  exitCode: number;
  output: string;
  durationMs: number;
}

export const fetchDevStatus = () => apiFetch<RepoStatusResponse>('/v1/dev/status');
export const fetchDevFiles = (dir = '.') =>
  apiFetch<{ ok: boolean; files: string[] }>('/v1/dev/files', {
    method: 'POST',
    body: JSON.stringify({ dir }),
  });
export const readDevFile = (path: string) =>
  apiFetch<{ ok: boolean; path: string; content: string; sha256: string; truncated: boolean }>(
    '/v1/dev/read',
    { method: 'POST', body: JSON.stringify({ path }) },
  );
export const analyzeDevCode = (payload: {
  question: string;
  path?: string;
  errorLog?: string;
  language?: string;
}) =>
  apiFetch<{ analysis: string; source: 'gemini' | 'unavailable'; warning?: string }>(
    '/v1/dev/analyze',
    { method: 'POST', body: JSON.stringify(payload) },
  );
export const previewDevPatch = (path: string, content: string) =>
  apiFetch<{ ok: boolean; path: string; diff: string; currentSha256: string }>(
    '/v1/dev/patch/preview',
    { method: 'POST', body: JSON.stringify({ path, content }) },
  );
export const applyDevPatch = (path: string, content: string, expectedSha256: string) =>
  apiFetch<{ ok: boolean; path: string; backupId: string; diff: string }>('/v1/dev/patch/apply', {
    method: 'POST',
    body: JSON.stringify({ path, content, expectedSha256, approved: true }),
  });
export const fetchDevBackups = () => apiFetch<{ backups: DevBackupItem[] }>('/v1/dev/backups');
export const rollbackDevBackup = (backupId: string) =>
  apiFetch<{ ok: boolean; path: string }>('/v1/dev/rollback', {
    method: 'POST',
    body: JSON.stringify({ backupId }),
  });
export const runDevCheck = (check: 'lint' | 'build' | 'test_server' | 'test_frontend' | 'test_python') =>
  apiFetch<DevCheckResult>('/v1/dev/run-checks', {
    method: 'POST',
    body: JSON.stringify({ check }),
  });

// --- Audit Log ---
export interface AuditLogEntry {
  id: string;
  ts: number;
  userId: string;
  action: string;
  category: string;
  status: 'ok' | 'blocked' | 'error' | 'pending';
  detail: string;
}

export const fetchAuditLog = (limit = 50) =>
  apiFetch<{ entries: AuditLogEntry[] }>(`/v1/audit?limit=${limit}`);
