import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Cpu,
  Gauge,
  Network,
  RefreshCw,
  Server,
  ShieldCheck,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  readinessApi,
  type ProductionReadinessReport,
  type ReadinessStatus,
} from '../lib/readinessApi';

function statusColor(status: ReadinessStatus | string): string {
  if (status === 'READY' || status === 'INTEGRATED') return 'var(--color-success, #22c55e)';
  if (status === 'PARTIALLY_READY' || status === 'PARTIAL' || status === 'DUPLICATED_OVERLAP') {
    return 'var(--color-warning, #f59e0b)';
  }
  if (status === 'BLOCKED') return 'var(--color-error, #ef4444)';
  return 'var(--color-text-secondary)';
}

export function ProductionReadinessPage() {
  const [report, setReport] = useState<ProductionReadinessReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadReport = useCallback(async () => {
    try {
      const res = await readinessApi.getReport();
      setReport(res.report);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load production readiness report.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadReport();
  }, [loadReport]);

  const handleEvaluate = async () => {
    setBusy(true);
    try {
      const res = await readinessApi.evaluate(true);
      setReport(res.report);
      toast.success(`Readiness evaluated: ${res.report.overallStatus.replace(/_/g, ' ')}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Evaluation failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto p-6 space-y-5" style={{ color: 'var(--color-text)' }}>
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <ClipboardCheck size={20} style={{ color: 'var(--color-accent)' }} />
            Production Readiness
          </h1>
          <p className="text-xs mt-1" style={{ color: 'var(--color-text-secondary)' }}>
            Evidence-based integration status, security certification, provider checks, performance metrics, and pending Ubuntu host validation.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {report && (
            <span
              className="px-2.5 py-1 rounded-md text-xs font-semibold"
              style={{
                color: statusColor(report.overallStatus),
                background: 'var(--color-bg-secondary)',
                border: `1px solid ${statusColor(report.overallStatus)}`,
              }}
            >
              {report.overallStatus.replace(/_/g, ' ')}
            </span>
          )}
          <button
            onClick={() => void handleEvaluate()}
            disabled={busy}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs cursor-pointer disabled:opacity-50"
            style={{ background: 'var(--color-accent)', color: '#fff' }}
          >
            <RefreshCw size={13} className={busy ? 'animate-spin' : ''} />
            Re-evaluate Readiness
          </button>
        </div>
      </div>

      {error && (
        <div
          className="p-3 rounded-lg text-xs flex items-center gap-2"
          style={{
            background: 'var(--color-bg-secondary)',
            border: '1px solid var(--color-error, #ef4444)',
            color: 'var(--color-error, #ef4444)',
          }}
        >
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}

      {loading && !report ? (
        <div
          className="p-6 rounded-xl text-sm"
          style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
        >
          Loading production readiness evidence…
        </div>
      ) : null}

      {report && (
        <>
          {/* Summary Banner */}
          <section
            className="p-4 rounded-xl flex flex-wrap items-center justify-between gap-3"
            style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
          >
            <div className="space-y-1 max-w-3xl">
              <div className="text-xs font-medium uppercase tracking-wide" style={{ color: 'var(--color-text-secondary)' }}>
                Environment: {report.environment.replace(/_/g, ' ')}
              </div>
              <p className="text-sm">{report.summary}</p>
            </div>
            <span className="text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
              Evaluated {new Date(report.generatedAt).toLocaleString()}
            </span>
          </section>

          {/* Domain Readiness Matrix */}
          <section className="space-y-2">
            <h2 className="text-sm font-medium flex items-center gap-2">
              <Server size={15} style={{ color: 'var(--color-accent)' }} />
              Subsystem Readiness
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {report.domains.map((domain) => (
                <div
                  key={domain.id}
                  className="p-4 rounded-xl space-y-2"
                  style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-xs font-semibold">{domain.name}</span>
                    <span
                      className="text-[10px] font-semibold uppercase shrink-0"
                      style={{ color: statusColor(domain.status) }}
                    >
                      {domain.status.replace(/_/g, ' ')}
                    </span>
                  </div>
                  <p className="text-[11px] leading-relaxed" style={{ color: 'var(--color-text-secondary)' }}>
                    {domain.summary}
                  </p>
                  <div className="text-[10px]" style={{ color: 'var(--color-text-secondary)' }}>
                    Evidence source: <strong>{domain.verifiedBy.replace(/_/g, ' ')}</strong>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Providers + Performance */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <section
              className="p-4 rounded-xl space-y-3"
              style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
            >
              <h2 className="text-sm font-medium flex items-center gap-2">
                <Cpu size={15} style={{ color: 'var(--color-accent)' }} />
                AI Provider Diagnostics (Non-Destructive)
              </h2>
              <div className="space-y-2">
                {report.providers.map((p) => (
                  <div
                    key={p.provider}
                    className="p-3 rounded-lg space-y-1 text-xs"
                    style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)' }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium capitalize">
                        {p.provider} <span className="text-[10px]" style={{ color: 'var(--color-text-secondary)' }}>({p.role.replace(/_/g, ' ')})</span>
                      </span>
                      <span className="text-[10px] font-semibold uppercase" style={{ color: statusColor(p.status) }}>
                        {p.status.replace(/_/g, ' ')}
                      </span>
                    </div>
                    <p className="text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>{p.note}</p>
                  </div>
                ))}
              </div>
            </section>

            <section
              className="p-4 rounded-xl space-y-3"
              style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
            >
              <h2 className="text-sm font-medium flex items-center gap-2">
                <Gauge size={15} style={{ color: 'var(--color-accent)' }} />
                Performance & Resource Metrics
              </h2>
              <div className="space-y-2">
                {report.performance.map((m) => (
                  <div
                    key={m.id}
                    className="p-2.5 rounded-lg flex items-center justify-between gap-2 text-xs"
                    style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)' }}
                  >
                    <div className="min-w-0">
                      <div className="font-medium truncate">{m.label}</div>
                      <div className="text-[10px]" style={{ color: 'var(--color-text-secondary)' }}>
                        {m.kind === 'measured' ? 'Measured' : 'Not measured'} · Threshold: {m.threshold} {m.unit}
                      </div>
                    </div>
                    <span
                      className="text-xs font-mono shrink-0"
                      style={{
                        color:
                          m.withinThreshold === true
                            ? 'var(--color-success, #22c55e)'
                            : m.withinThreshold === false
                              ? 'var(--color-error, #ef4444)'
                              : 'var(--color-text-secondary)',
                      }}
                    >
                      {m.valueNumber !== null ? `${m.valueNumber} ${m.unit}` : '—'}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          </div>

          {/* Security Certification & Pending Host Validation */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <section
              className="p-4 rounded-xl space-y-2.5"
              style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
            >
              <h2 className="text-sm font-medium flex items-center gap-2">
                <ShieldCheck size={15} style={{ color: 'var(--color-success, #22c55e)' }} />
                Security Certification Checks
              </h2>
              {report.securityChecks.map((sc) => (
                <div
                  key={sc.id}
                  className="p-2.5 rounded-lg text-xs space-y-0.5"
                  style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium flex items-center gap-1.5">
                      <CheckCircle2 size={13} style={{ color: statusColor(sc.status) }} />
                      {sc.label}
                    </span>
                    <span className="text-[10px] font-semibold uppercase" style={{ color: statusColor(sc.status) }}>
                      {sc.status}
                    </span>
                  </div>
                  <p className="text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>{sc.evidence}</p>
                </div>
              ))}
            </section>

            <section
              className="p-4 rounded-xl space-y-3"
              style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
            >
              <h2 className="text-sm font-medium">Pending Ubuntu Host Validation</h2>
              <ul className="list-disc list-inside space-y-1 text-xs" style={{ color: 'var(--color-text-secondary)' }}>
                {report.pendingHostValidation.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
              <h3 className="text-xs font-medium pt-2 border-t" style={{ borderColor: 'var(--color-border)' }}>
                Known Limitations
              </h3>
              <ul className="list-disc list-inside space-y-1 text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                {report.knownLimitations.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </section>
          </div>

          {/* 15-Subsystem Integration Audit Table */}
          <section
            className="p-4 rounded-xl space-y-3"
            style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
          >
            <h2 className="text-sm font-medium flex items-center gap-2">
              <Network size={15} style={{ color: 'var(--color-accent)' }} />
              System Integration Audit ({report.integrationMap.length} Subsystems)
            </h2>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr style={{ color: 'var(--color-text-secondary)', borderBottom: '1px solid var(--color-border)' }}>
                    <th className="py-2 pr-3 font-medium">Subsystem</th>
                    <th className="py-2 pr-3 font-medium">Status</th>
                    <th className="py-2 pr-3 font-medium">Modules</th>
                    <th className="py-2 font-medium">Audit Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {report.integrationMap.map((node) => (
                    <tr key={node.id} style={{ borderBottom: '1px solid var(--color-border)' }}>
                      <td className="py-2 pr-3 font-medium">{node.label}</td>
                      <td className="py-2 pr-3 text-[10px] font-semibold uppercase whitespace-nowrap" style={{ color: statusColor(node.status) }}>
                        {node.status.replace(/_/g, ' ')}
                      </td>
                      <td className="py-2 pr-3 font-mono text-[10px]" style={{ color: 'var(--color-text-secondary)' }}>
                        {node.modulePath}
                      </td>
                      <td className="py-2 text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                        {node.gapNote || 'Wired and verified.'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
