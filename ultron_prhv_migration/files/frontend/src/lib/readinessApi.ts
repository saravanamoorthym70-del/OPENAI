import { getAuthToken } from './workspaceApi';

export type ReadinessStatus = 'READY' | 'PARTIALLY_READY' | 'BLOCKED' | 'NOT_TESTED';

export interface ReadinessDomainItem {
  id: string;
  name: string;
  status: ReadinessStatus;
  verifiedBy: string;
  summary: string;
  evidence: string[];
  pendingHostChecks: string[];
}

export interface ProviderDiagnosticResult {
  provider: string;
  role: string;
  configured: boolean;
  reachable: boolean | null;
  probeLatencyMs: number | null;
  status: ReadinessStatus;
  note: string;
}

export interface PerformanceMetric {
  id: string;
  label: string;
  valueMs: number | null;
  valueNumber: number | null;
  unit: string;
  threshold: number;
  withinThreshold: boolean | null;
  kind: 'measured' | 'not_measured';
  note: string;
}

export interface IntegrationDependencyNode {
  id: string;
  label: string;
  modulePath: string;
  wiredInServer: boolean;
  dependsOn: string[];
  status: 'INTEGRATED' | 'PARTIAL' | 'DUPLICATED_OVERLAP';
  gapNote: string | null;
}

export interface ProductionReadinessReport {
  generatedAt: number;
  environment: string;
  overallStatus: ReadinessStatus;
  summary: string;
  domains: ReadinessDomainItem[];
  providers: ProviderDiagnosticResult[];
  performance: PerformanceMetric[];
  securityChecks: Array<{ id: string; label: string; status: ReadinessStatus; evidence: string }>;
  integrationMap: IntegrationDependencyNode[];
  pendingHostValidation: string[];
  knownLimitations: string[];
}

async function readinessFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  if (token && !headers.Authorization) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, { ...init, headers });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; detail?: string };
  if (!res.ok) {
    throw new Error(data.error || data.detail || `Request failed (HTTP ${res.status})`);
  }
  return data;
}

export const readinessApi = {
  getReport: () =>
    readinessFetch<{ ok: boolean; report: ProductionReadinessReport }>('/v1/readiness/report'),
  evaluate: (probeProviders = true) =>
    readinessFetch<{ ok: boolean; report: ProductionReadinessReport }>('/v1/readiness/evaluate', {
      method: 'POST',
      body: JSON.stringify({ probeProviders }),
    }),
  probeProviders: () =>
    readinessFetch<{ ok: boolean; providers: ProviderDiagnosticResult[] }>('/v1/readiness/providers', {
      method: 'POST',
    }),
};
