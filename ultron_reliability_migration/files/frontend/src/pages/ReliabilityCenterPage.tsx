import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Download,
  HeartPulse,
  History,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Square,
  Stethoscope,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  reliabilityApi,
  type HealthReport,
  type HealthStatus,
  type RecoveryHistoryEntry,
  type RecoveryPlan,
  type ReliabilityOperationRecord,
  type RollbackStatus,
} from '../lib/reliabilityApi';
import { uaeApi, type UaeTaskRecord } from '../lib/uaeApi';

function healthColor(status: HealthStatus): string {
  if (status === 'HEALTHY') return 'var(--color-success, #22c55e)';
  if (status === 'DEGRADED' || status === 'NEEDS_ATTENTION') return 'var(--color-warning, #f59e0b)';
  return 'var(--color-error, #ef4444)';
}

function rollbackColor(status: RollbackStatus): string {
  if (status === 'fully_rolled_back' || status === 'not_needed') return 'var(--color-success, #22c55e)';
  if (status === 'partially_rolled_back' || status === 'pending') return 'var(--color-warning, #f59e0b)';
  return 'var(--color-error, #ef4444)';
}

function formatComponentLabel(name: string): string {
  const map: Record<string, string> = {
    backend: 'Backend Server',
    local_agent: 'Local Linux Agent',
    ydotool: 'ydotool Input',
    ai_providers: 'AI Providers',
    audio_voice: 'Audio & Voice',
    memory_service: 'Memory Store',
    uae_queue: 'Task Queue (UAE)',
    resources: 'RAM & Disk',
  };
  return map[name] || name.replace(/_/g, ' ');
}

function formatTimestamp(ts: number | null): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

export function ReliabilityCenterPage() {
  const [health, setHealth] = useState<HealthReport | null>(null);
  const [failures, setFailures] = useState<ReliabilityOperationRecord[]>([]);
  const [recoveries, setRecoveries] = useState<RecoveryHistoryEntry[]>([]);
  const [tasks, setTasks] = useState<UaeTaskRecord[]>([]);
  const [selectedFailure, setSelectedFailure] = useState<ReliabilityOperationRecord | null>(null);
  const [recoveryPlan, setRecoveryPlan] = useState<RecoveryPlan | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [healthRes, failRes, histRes, taskRes] = await Promise.all([
        reliabilityApi.getHealth(),
        reliabilityApi.listFailures(30),
        reliabilityApi.getHistory(30),
        uaeApi.listTasks(),
      ]);
      setHealth(healthRes.report);
      setFailures(failRes.failures);
      setRecoveries(histRes.recoveries);
      setTasks(taskRes.tasks);
      setSelectedFailure((prev) => {
        if (prev) {
          const updated = failRes.failures.find((f) => f.operation_id === prev.operation_id);
          if (updated) return updated;
        }
        return failRes.failures[0] || null;
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load Reliability Center.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  const handleRunDiagnostics = async () => {
    setBusy(true);
    try {
      const res = await reliabilityApi.runDiagnostics();
      setHealth(res.report);
      toast.success(`Diagnostics completed: ${res.report.overallStatus}`);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Diagnostics failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleInspectFailure = async (op: ReliabilityOperationRecord) => {
    setSelectedFailure(op);
    setRecoveryPlan(null);
    setBusy(true);
    try {
      const res = await reliabilityApi.planRecovery(op.task_id, op.step_id);
      if (res.plan) {
        setRecoveryPlan(res.plan);
        toast.success(`Recovery plan generated (${res.plan.strategy}).`);
      } else {
        toast.error(res.error || 'No recovery plan available.');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to inspect failure.');
    } finally {
      setBusy(false);
    }
  };

  const handleRetryOperation = async (op: ReliabilityOperationRecord) => {
    setBusy(true);
    try {
      const res = await reliabilityApi.executeRecovery(op.task_id, op.step_id);
      toast.success(res.detail);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Recovery retry blocked or failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleStopTask = async (taskId: string) => {
    setBusy(true);
    try {
      await uaeApi.stopTask(taskId);
      toast.success(`Stopped task ${taskId}.`);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to stop task.');
    } finally {
      setBusy(false);
    }
  };

  const handleRollbackTask = async (taskId: string) => {
    setBusy(true);
    try {
      const res = await reliabilityApi.rollbackTask(taskId);
      toast.success(`${res.rollbackStatus}: ${res.detail}`);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Rollback request failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleExportReport = async () => {
    setBusy(true);
    try {
      const res = await reliabilityApi.exportReport();
      const blob = new Blob([JSON.stringify(res.report, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ultron-reliability-report-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success('Redacted diagnostic report exported.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Export failed.');
    } finally {
      setBusy(false);
    }
  };

  const activeTasks = tasks.filter(
    (t) => t.status === 'running' || t.status === 'queued' || t.status === 'paused' || t.status === 'awaiting_approval',
  );

  return (
    <div className="h-full overflow-y-auto p-6 space-y-5" style={{ color: 'var(--color-text)' }}>
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <HeartPulse size={20} style={{ color: 'var(--color-accent)' }} />
            Reliability Center
          </h1>
          <p className="text-xs mt-1" style={{ color: 'var(--color-text-secondary)' }}>
            Real-time health checks, failure diagnosis, policy-safe recovery, and verified rollback status.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {health && (
            <span
              className="px-2.5 py-1 rounded-md text-xs font-medium"
              style={{
                color: healthColor(health.overallStatus),
                background: 'var(--color-bg-secondary)',
                border: `1px solid ${healthColor(health.overallStatus)}`,
              }}
            >
              {health.overallStatus.replace(/_/g, ' ')}
            </span>
          )}
          <button
            onClick={() => void handleRunDiagnostics()}
            disabled={busy}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs cursor-pointer disabled:opacity-50"
            style={{ background: 'var(--color-accent)', color: '#fff' }}
          >
            <Stethoscope size={13} />
            Run Diagnostics
          </button>
          <button
            onClick={() => void handleExportReport()}
            disabled={busy}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs cursor-pointer disabled:opacity-50"
            style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
          >
            <Download size={13} />
            Export Redacted Report
          </button>
          <button
            onClick={() => void refresh()}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs cursor-pointer"
            style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
          >
            <RefreshCw size={13} />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div
          className="p-3 rounded-lg text-xs flex items-center gap-2"
          style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-error, #ef4444)', color: 'var(--color-error, #ef4444)' }}
        >
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}

      {loading && !health ? (
        <div className="p-6 rounded-xl text-sm" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
          Loading reliability diagnostics…
        </div>
      ) : null}

      {/* Component Health Matrix */}
      {health && (
        <section className="space-y-2">
          <div className="flex items-center justify-between text-xs" style={{ color: 'var(--color-text-secondary)' }}>
            <span className="font-medium uppercase tracking-wide flex items-center gap-1.5">
              <Activity size={13} />
              System Components
            </span>
            <span>Last checked: {formatTimestamp(health.generatedAt)}</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {health.components.map((comp) => (
              <div
                key={comp.component}
                className="p-3.5 rounded-xl space-y-1.5"
                style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium truncate">{formatComponentLabel(comp.component)}</span>
                  <span
                    className="text-[10px] font-semibold uppercase"
                    style={{ color: healthColor(comp.status) }}
                  >
                    {comp.status.replace(/_/g, ' ')}
                  </span>
                </div>
                <p className="text-[11px] leading-relaxed" style={{ color: 'var(--color-text-secondary)' }}>
                  {comp.summary}
                </p>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Active Tasks + Quick Stop */}
      <section
        className="p-4 rounded-xl space-y-3"
        style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-medium">Active Tasks ({activeTasks.length})</h2>
          {health && (
            <span className="text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
              Queue: {health.queue.activeTasks} active · {health.queue.awaitingApproval} awaiting approval · {health.queue.failedTasks} failed · {health.queue.completedTasks} completed
            </span>
          )}
        </div>
        {activeTasks.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
            No running or paused tasks right now.
          </p>
        ) : (
          <div className="space-y-2">
            {activeTasks.map((task) => (
              <div
                key={task.taskId}
                className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg"
                style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)' }}
              >
                <div className="min-w-0">
                  <div className="text-xs font-medium truncate">{task.goal}</div>
                  <div className="text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                    {task.taskId} · {task.status} · {task.progress}%
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => void handleStopTask(task.taskId)}
                    disabled={busy}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs cursor-pointer disabled:opacity-50"
                    style={{ border: '1px solid var(--color-error, #ef4444)', color: 'var(--color-error, #ef4444)' }}
                  >
                    <Square size={12} />
                    Stop Task
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Failures & Diagnosis Split View */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section
          className="p-4 rounded-xl space-y-3"
          style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
        >
          <h2 className="text-sm font-medium flex items-center gap-2">
            <ShieldAlert size={15} style={{ color: 'var(--color-warning, #f59e0b)' }} />
            Failed & Blocked Operations ({failures.length})
          </h2>
          {failures.length === 0 ? (
            <div className="text-xs flex items-center gap-2 py-4" style={{ color: 'var(--color-success, #22c55e)' }}>
              <CheckCircle2 size={14} />
              No failed or blocked operations recorded for your account.
            </div>
          ) : (
            <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
              {failures.map((op) => {
                const isSelected = selectedFailure?.operation_id === op.operation_id;
                return (
                  <div
                    key={op.operation_id}
                    className="p-3 rounded-lg space-y-2"
                    style={{
                      background: 'var(--color-bg)',
                      border: `1px solid ${isSelected ? 'var(--color-accent)' : 'var(--color-border)'}`,
                    }}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-medium truncate">
                          {op.tool_id} · {op.error_category || 'UNKNOWN_ERROR'}
                        </div>
                        <div className="text-[11px] truncate" style={{ color: 'var(--color-text-secondary)' }}>
                          Task {op.task_id} · Step {op.step_id} · {op.mutating ? 'Mutating' : 'Read-only'}
                        </div>
                      </div>
                      <span
                        className="text-[10px] font-medium shrink-0"
                        style={{ color: rollbackColor(op.rollback_status) }}
                      >
                        Rollback: {op.rollback_status.replace(/_/g, ' ')}
                      </span>
                    </div>
                    {op.error_message && (
                      <p className="text-[11px] break-words" style={{ color: 'var(--color-text-secondary)' }}>
                        {op.error_message}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        onClick={() => void handleInspectFailure(op)}
                        disabled={busy}
                        className="px-2.5 py-1 rounded-md text-[11px] cursor-pointer disabled:opacity-50"
                        style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
                      >
                        Inspect Failure
                      </button>
                      <button
                        onClick={() => void handleRetryOperation(op)}
                        disabled={busy || op.mutating}
                        title={op.mutating ? 'Automatic retry blocked on mutating operations' : 'Retry eligible read-only operation'}
                        className="px-2.5 py-1 rounded-md text-[11px] cursor-pointer disabled:opacity-40"
                        style={{ background: 'var(--color-accent)', color: '#fff' }}
                      >
                        Retry Operation
                      </button>
                      <button
                        onClick={() => void handleRollbackTask(op.task_id)}
                        disabled={busy}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] cursor-pointer disabled:opacity-50"
                        style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
                      >
                        <RotateCcw size={11} />
                        Request Rollback
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Diagnosis & Recovery Plan Inspector */}
        <section
          className="p-4 rounded-xl space-y-3"
          style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
        >
          <h2 className="text-sm font-medium flex items-center gap-2">
            <Stethoscope size={15} style={{ color: 'var(--color-accent)' }} />
            Diagnosis & Recovery Inspector
          </h2>
          {!selectedFailure ? (
            <p className="text-xs py-4" style={{ color: 'var(--color-text-secondary)' }}>
              Select a failed operation and click <strong>Inspect Failure</strong> to see confirmed vs probable causes, evidence, and safe recovery steps.
            </p>
          ) : (
            <div className="space-y-3 text-xs">
              <div className="p-3 rounded-lg space-y-1.5" style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)' }}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">{selectedFailure.diagnosis?.category || selectedFailure.error_category}</span>
                  <span
                    className="text-[10px] font-semibold uppercase"
                    style={{
                      color:
                        selectedFailure.diagnosis?.confidence === 'confirmed'
                          ? 'var(--color-error, #ef4444)'
                          : 'var(--color-warning, #f59e0b)',
                    }}
                  >
                    {selectedFailure.diagnosis?.confidence || 'probable'} cause
                  </span>
                </div>
                <p style={{ color: 'var(--color-text-secondary)' }}>{selectedFailure.diagnosis?.summary}</p>
                <div className="pt-1 text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                  <div>Verification: <strong>{selectedFailure.verification_status}</strong></div>
                  <div>Rollback status: <strong style={{ color: rollbackColor(selectedFailure.rollback_status) }}>{selectedFailure.rollback_status.replace(/_/g, ' ')}</strong></div>
                  <div>Recovery attempts: <strong>{selectedFailure.recovery_attempts}</strong></div>
                </div>
              </div>

              {selectedFailure.diagnosis && selectedFailure.diagnosis.evidence.length > 0 && (
                <div className="space-y-1">
                  <div className="font-medium text-[11px] uppercase tracking-wide" style={{ color: 'var(--color-text-secondary)' }}>
                    Evidence
                  </div>
                  <ul className="list-disc list-inside space-y-0.5 text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                    {selectedFailure.diagnosis.evidence.map((ev, i) => (
                      <li key={i} className="break-words">{ev}</li>
                    ))}
                  </ul>
                </div>
              )}

              {recoveryPlan ? (
                <div className="p-3 rounded-lg space-y-2" style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)' }}>
                  <div className="flex items-center justify-between">
                    <span className="font-medium">Strategy: {recoveryPlan.strategy}</span>
                    <span className="text-[10px]" style={{ color: recoveryPlan.canAutoExecute ? 'var(--color-success, #22c55e)' : 'var(--color-warning, #f59e0b)' }}>
                      {recoveryPlan.canAutoExecute ? 'Eligible for safe retry' : 'Manual approval required'}
                    </span>
                  </div>
                  <ol className="list-decimal list-inside space-y-0.5 text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                    {recoveryPlan.steps.map((s, idx) => (
                      <li key={idx}>{s}</li>
                    ))}
                  </ol>
                  <div className="text-[10px] pt-1 border-t" style={{ borderColor: 'var(--color-border)', color: 'var(--color-text-secondary)' }}>
                    Bounds: max {recoveryPlan.maxAttempts} attempt(s), {recoveryPlan.boundedTimeoutMs}ms timeout. {recoveryPlan.safetyNotes.join(' ')}
                  </div>
                </div>
              ) : (
                <p className="text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                  Click <strong>Inspect Failure</strong> on the left to generate a bounded recovery plan.
                </p>
              )}
            </div>
          )}
        </section>
      </div>

      {/* Recovery History */}
      <section
        className="p-4 rounded-xl space-y-3"
        style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
      >
        <h2 className="text-sm font-medium flex items-center gap-2">
          <History size={15} style={{ color: 'var(--color-accent)' }} />
          Recovery History ({recoveries.length})
        </h2>
        {recoveries.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
            No recovery attempts recorded yet.
          </p>
        ) : (
          <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
            {recoveries.map((entry) => (
              <div
                key={entry.id}
                className="flex flex-wrap items-start justify-between gap-2 p-2.5 rounded-lg text-xs"
                style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)' }}
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-1.5 font-medium">
                    {entry.outcome === 'recovered' ? (
                      <CheckCircle2 size={13} style={{ color: 'var(--color-success, #22c55e)' }} />
                    ) : (
                      <XCircle size={13} style={{ color: entry.outcome === 'blocked' ? 'var(--color-warning, #f59e0b)' : 'var(--color-error, #ef4444)' }} />
                    )}
                    <span>{entry.strategy} · {entry.outcome}</span>
                  </div>
                  <p className="text-[11px] break-words" style={{ color: 'var(--color-text-secondary)' }}>
                    {entry.detail}
                  </p>
                </div>
                <span className="text-[10px] shrink-0" style={{ color: 'var(--color-text-secondary)' }}>
                  {formatTimestamp(entry.ts)}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
