import { useCallback, useEffect, useState } from 'react';
import {
  Play,
  Pause,
  Square,
  OctagonX,
  RotateCcw,
  Check,
  X,
  RefreshCw,
  Layers,
  Workflow,
  History,
  Eye,
  ShieldAlert,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  uaeApi,
  type UaeContextSnapshot,
  type UaeTaskRecord,
  type UaeTaskStep,
  type UaeToolDescriptor,
} from '../lib/uaeApi';

type Tab = 'active' | 'registry' | 'history';

function statusColor(status: string): string {
  if (status === 'completed') return 'var(--color-success, #22c55e)';
  if (status === 'failed' || status === 'blocked' || status === 'cancelled') return 'var(--color-error, #ef4444)';
  if (status === 'awaiting_approval' || status === 'paused') return 'var(--color-warning, #f59e0b)';
  return 'var(--color-accent, #3b82f6)';
}

export function UniversalActionCenterPage() {
  const [tab, setTab] = useState<Tab>('active');
  const [goal, setGoal] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tasks, setTasks] = useState<UaeTaskRecord[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [context, setContext] = useState<UaeContextSnapshot | null>(null);
  const [tools, setTools] = useState<UaeToolDescriptor[]>([]);
  const [toolSummary, setToolSummary] = useState<{ total: number; byDomain: Record<string, number> } | null>(null);
  const [previewSteps, setPreviewSteps] = useState<UaeTaskStep[] | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [taskRes, ctxRes, regRes] = await Promise.all([
        uaeApi.listTasks(),
        uaeApi.getContext(),
        uaeApi.getRegistry(),
      ]);
      setTasks(taskRes.tasks);
      setContext(ctxRes.context);
      setTools(regRes.tools);
      setToolSummary(regRes.summary);
      setError(null);
      setSelectedTaskId((prev) => prev || ctxRes.context.activeTaskId || taskRes.tasks[0]?.taskId || null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load Universal Action Center.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  const activeTask =
    tasks.find((t) => t.taskId === selectedTaskId) ||
    tasks.find((t) => t.taskId === context?.activeTaskId) ||
    tasks[0] ||
    null;

  const handlePreview = async () => {
    if (!goal.trim()) return;
    setBusy(true);
    try {
      const res = await uaeApi.previewPlan(goal.trim());
      setPreviewSteps(res.steps);
      toast.success(`Planned ${res.steps.length} step(s).`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Planning failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleStart = async () => {
    if (!goal.trim()) return;
    setBusy(true);
    try {
      const res = await uaeApi.startTask(goal.trim(), 'text');
      setPreviewSteps(null);
      setSelectedTaskId(res.task.taskId);
      setGoal('');
      toast.success(res.duplicate ? 'Duplicate ignored; showing existing task.' : 'Task started.');
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to start task.');
    } finally {
      setBusy(false);
    }
  };

  const handleStopAll = async () => {
    try {
      const res = await uaeApi.stopAll();
      toast.success(`Emergency stop: ${res.stoppedTasks} task(s), ${res.cancelledJobs} job(s) halted.`);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Emergency stop failed.');
    }
  };

  const handleDecision = async (taskId: string, approvalId: string, decision: 'approve' | 'reject') => {
    try {
      await uaeApi.decideApproval(taskId, approvalId, decision);
      toast.success(decision === 'approve' ? 'Step approved.' : 'Step rejected.');
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Approval action failed.');
    }
  };

  const handleRollback = async (taskId: string) => {
    try {
      const res = await uaeApi.rollbackTask(taskId);
      if (res.rolledBack.length > 0) toast.success(res.rolledBack.join('; '));
      if (res.errors.length > 0) toast.error(res.errors.join('; '));
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Rollback failed.');
    }
  };

  return (
    <div className="h-full overflow-y-auto p-6 space-y-5" style={{ color: 'var(--color-text)' }}>
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <Workflow size={20} style={{ color: 'var(--color-accent)' }} />
            Universal Action Center
          </h1>
          <p className="text-xs mt-1" style={{ color: 'var(--color-text-secondary)' }}>
            Plan, execute, observe, verify, and recover multi-application tasks through one permission-gated engine.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => void refresh()}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs cursor-pointer"
            style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
          >
            <RefreshCw size={13} /> Refresh
          </button>
          <button
            onClick={() => void handleStopAll()}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer"
            style={{ background: 'var(--color-error, #ef4444)', color: '#fff' }}
          >
            <OctagonX size={13} /> Stop Everything
          </button>
        </div>
      </div>

      {/* Command input */}
      <div
        className="rounded-xl p-4 space-y-3"
        style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
      >
        <div className="flex flex-wrap gap-2">
          <input
            type="text"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void handleStart()}
            placeholder='e.g. "Find a Python tutorial on YouTube, open VS Code and create a learning notes file about it"'
            className="flex-1 min-w-[240px] px-3 py-2 rounded-lg text-sm outline-none"
            style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text)', border: '1px solid var(--color-border)' }}
          />
          <button
            disabled={busy || !goal.trim()}
            onClick={() => void handlePreview()}
            className="px-3 py-2 rounded-lg text-xs font-medium cursor-pointer disabled:opacity-50"
            style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)' }}
          >
            Preview Plan
          </button>
          <button
            disabled={busy || !goal.trim()}
            onClick={() => void handleStart()}
            className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-medium cursor-pointer disabled:opacity-50"
            style={{ background: 'var(--color-accent, #3b82f6)', color: '#fff' }}
          >
            <Play size={13} /> Start
          </button>
        </div>

        {previewSteps && (
          <div className="text-xs space-y-1 pt-2" style={{ borderTop: '1px solid var(--color-border)' }}>
            <div className="font-medium">Planned DAG ({previewSteps.length} steps):</div>
            {previewSteps.map((s) => (
              <div key={s.id} className="flex flex-wrap items-center gap-2 py-0.5">
                <span className="font-mono opacity-70">{s.id}</span>
                <span>{s.label}</span>
                <span className="font-mono opacity-60">[{s.toolId}]</span>
                {s.dependsOn.length > 0 && <span className="opacity-60">after {s.dependsOn.join(', ')}</span>}
                <span style={{ color: s.permissionLevel === 1 ? 'var(--color-success, #22c55e)' : 'var(--color-warning, #f59e0b)' }}>
                  L{s.permissionLevel}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {error && (
        <div className="rounded-lg p-3 text-xs" style={{ border: '1px solid var(--color-error, #ef4444)', color: 'var(--color-error, #ef4444)' }}>
          {error}
        </div>
      )}

      {/* Tabs */}
      <div className="flex gap-2">
        {([
          { id: 'active', label: 'Active Task', icon: Workflow },
          { id: 'registry', label: `Capabilities (${toolSummary?.total ?? tools.length})`, icon: Layers },
          { id: 'history', label: `History (${tasks.length})`, icon: History },
        ] as const).map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs cursor-pointer"
              style={{
                background: active ? 'var(--color-accent-subtle)' : 'var(--color-bg-secondary)',
                border: '1px solid var(--color-border)',
                color: active ? 'var(--color-text)' : 'var(--color-text-secondary)',
              }}
            >
              <Icon size={13} /> {t.label}
            </button>
          );
        })}
      </div>

      {loading && <div className="text-xs opacity-70">Loading Universal Action Engine...</div>}

      {/* Active Task & Cross-App Context */}
      {!loading && tab === 'active' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="lg:col-span-2 space-y-4">
            {!activeTask ? (
              <div className="rounded-xl p-6 text-xs text-center" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}>
                No tasks yet. Enter a natural-language goal above to plan and run a cross-application workflow.
              </div>
            ) : (
              <div className="rounded-xl p-4 space-y-4" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold">{activeTask.goal}</span>
                      <span className="text-[11px] font-mono px-2 py-0.5 rounded" style={{ border: `1px solid ${statusColor(activeTask.status)}`, color: statusColor(activeTask.status) }}>
                        {activeTask.status.toUpperCase()}
                      </span>
                    </div>
                    <div className="text-[11px] mt-1 font-mono" style={{ color: 'var(--color-text-secondary)' }}>
                      {activeTask.taskId} · {activeTask.progress}% · active tool: {activeTask.activeToolId || 'none'}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(activeTask.status === 'running' || activeTask.status === 'queued') && (
                      <button
                        onClick={() => void uaeApi.pauseTask(activeTask.taskId).then(refresh).catch((e) => toast.error(e.message))}
                        className="flex items-center gap-1 px-2.5 py-1 rounded text-xs cursor-pointer"
                        style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)' }}
                      >
                        <Pause size={12} /> Pause
                      </button>
                    )}
                    {activeTask.status === 'paused' && (
                      <button
                        onClick={() => void uaeApi.resumeTask(activeTask.taskId).then(refresh).catch((e) => toast.error(e.message))}
                        className="flex items-center gap-1 px-2.5 py-1 rounded text-xs cursor-pointer"
                        style={{ background: 'var(--color-accent)', color: '#fff' }}
                      >
                        <Play size={12} /> Resume
                      </button>
                    )}
                    {activeTask.status !== 'completed' && activeTask.status !== 'cancelled' && (
                      <button
                        onClick={() => void uaeApi.stopTask(activeTask.taskId).then(refresh).catch((e) => toast.error(e.message))}
                        className="flex items-center gap-1 px-2.5 py-1 rounded text-xs cursor-pointer"
                        style={{ border: '1px solid var(--color-error, #ef4444)', color: 'var(--color-error, #ef4444)' }}
                      >
                        <Square size={12} /> Stop
                      </button>
                    )}
                    {activeTask.checkpoints.length > 0 && (
                      <button
                        onClick={() => void handleRollback(activeTask.taskId)}
                        className="flex items-center gap-1 px-2.5 py-1 rounded text-xs cursor-pointer"
                        style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)' }}
                      >
                        <RotateCcw size={12} /> Rollback
                      </button>
                    )}
                  </div>
                </div>

                {/* Progress bar */}
                <div className="h-2 rounded-full overflow-hidden" style={{ background: 'var(--color-bg-tertiary)' }}>
                  <div className="h-full transition-all" style={{ width: `${activeTask.progress}%`, background: statusColor(activeTask.status) }} />
                </div>

                {/* Pending Approvals */}
                {activeTask.pendingApprovals.filter((a) => a.status === 'pending').map((ap) => (
                  <div key={ap.id} className="rounded-lg p-3 text-xs space-y-2" style={{ border: '1px solid var(--color-warning, #f59e0b)', background: 'var(--color-bg-tertiary)' }}>
                    <div className="flex items-center gap-1.5 font-medium" style={{ color: 'var(--color-warning, #f59e0b)' }}>
                      <ShieldAlert size={14} /> Approval Required: {ap.toolId} ({ap.scope})
                    </div>
                    <div className="opacity-80">{ap.reason}</div>
                    <div className="flex gap-2">
                      <button
                        onClick={() => void handleDecision(activeTask.taskId, ap.id, 'approve')}
                        className="flex items-center gap-1 px-2.5 py-1 rounded text-xs cursor-pointer"
                        style={{ background: 'var(--color-success, #22c55e)', color: '#fff' }}
                      >
                        <Check size={12} /> Approve
                      </button>
                      <button
                        onClick={() => void handleDecision(activeTask.taskId, ap.id, 'reject')}
                        className="flex items-center gap-1 px-2.5 py-1 rounded text-xs cursor-pointer"
                        style={{ background: 'var(--color-error, #ef4444)', color: '#fff' }}
                      >
                        <X size={12} /> Reject
                      </button>
                    </div>
                  </div>
                ))}

                {/* Execution Plan Steps */}
                <div className="space-y-2">
                  {activeTask.steps.map((step) => (
                    <div key={step.id} className="rounded-lg p-3 text-xs space-y-1" style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)' }}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="font-medium">
                          <span className="font-mono opacity-60 mr-2">{step.id}</span>
                          {step.label}
                        </div>
                        <span className="font-mono text-[10px]" style={{ color: statusColor(step.status) }}>
                          {step.status.toUpperCase()} · L{step.permissionLevel} · {step.domain}
                        </span>
                      </div>
                      <div className="font-mono text-[11px] opacity-70">
                        tool={step.toolId} · attempts={step.attempts}
                        {step.dependsOn.length > 0 ? ` · deps=${step.dependsOn.join(',')}` : ''}
                      </div>
                      {step.verification && (
                        <div className="text-[11px]" style={{ color: step.verification.verified ? 'var(--color-success, #22c55e)' : 'var(--color-error, #ef4444)' }}>
                          Verification ({step.verification.strategy}): {step.verification.evidence}
                        </div>
                      )}
                      {step.outputPreview && (
                        <pre className="text-[10px] p-2 rounded overflow-x-auto max-h-24" style={{ background: 'var(--color-bg-secondary)' }}>
                          {step.outputPreview}
                        </pre>
                      )}
                      {step.error && (
                        <div className="text-[11px]" style={{ color: 'var(--color-error, #ef4444)' }}>
                          Error ({step.failureClass || 'error'}): {step.error}
                        </div>
                      )}
                      {step.recoveryAttempts.length > 0 && (
                        <div className="text-[10px] opacity-75">
                          Recovery: {step.recoveryAttempts.map((r) => `${r.action} (${r.reason})`).join(' | ')}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Right rail: Cross-App Context & Observations */}
          <div className="space-y-4">
            <div className="rounded-xl p-4 space-y-2 text-xs" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
              <div className="font-semibold text-sm">Cross-App Context</div>
              <div>Current app: <span className="font-mono">{context?.currentApp || 'none'}</span></div>
              <div>Recovery state: <span className="font-mono">{context?.recoveryState || 'idle'}</span></div>
              <div>Pending approvals: <span className="font-mono">{context?.pendingApprovalCount ?? 0}</span></div>
              <div>Previous step: <span className="opacity-80">{context?.previousStep?.label || 'none'}</span></div>
              <div>Last verified: <span className="opacity-80">{context?.lastVerifiedResult?.summary || 'none'}</span></div>
              {context && context.relevantFiles.length > 0 && (
                <div>
                  <div className="font-medium mt-1">Relevant files:</div>
                  <div className="font-mono text-[10px] opacity-80 break-all">
                    {context.relevantFiles.slice(0, 6).join(', ')}
                  </div>
                </div>
              )}
            </div>

            {activeTask && activeTask.visualObservations.length > 0 && (
              <div className="rounded-xl p-4 space-y-1.5 text-xs" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                <div className="font-semibold text-sm flex items-center gap-1.5">
                  <Eye size={14} /> Visual Observations
                </div>
                {activeTask.visualObservations.map((obs, idx) => (
                  <div key={idx} className="text-[11px] opacity-80">{obs}</div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Registry Tab */}
      {!loading && tab === 'registry' && (
        <div className="rounded-xl overflow-hidden" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
          <table className="w-full text-xs">
            <thead>
              <tr style={{ background: 'var(--color-bg-tertiary)', borderBottom: '1px solid var(--color-border)' }}>
                <th className="text-left p-2.5">Tool ID</th>
                <th className="text-left p-2.5">Domain</th>
                <th className="text-left p-2.5">Level</th>
                <th className="text-left p-2.5">Env</th>
                <th className="text-left p-2.5">Verification</th>
              </tr>
            </thead>
            <tbody>
              {tools.map((t) => (
                <tr key={t.id} style={{ borderBottom: '1px solid var(--color-border)' }}>
                  <td className="p-2.5 font-mono">{t.id}</td>
                  <td className="p-2.5">{t.domain}</td>
                  <td className="p-2.5 font-mono">L{t.permissionLevel}</td>
                  <td className="p-2.5">{t.executionEnv}</td>
                  <td className="p-2.5 opacity-75">{t.verificationStrategy}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* History Tab */}
      {!loading && tab === 'history' && (
        <div className="space-y-2">
          {tasks.map((t) => (
            <button
              key={t.taskId}
              onClick={() => {
                setSelectedTaskId(t.taskId);
                setTab('active');
              }}
              className="w-full text-left rounded-xl p-3 text-xs cursor-pointer flex items-center justify-between gap-2"
              style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
            >
              <div className="min-w-0">
                <div className="font-medium truncate">{t.goal}</div>
                <div className="font-mono text-[10px] opacity-65">{t.taskId} · {t.summary}</div>
              </div>
              <span className="font-mono text-[10px] shrink-0" style={{ color: statusColor(t.status) }}>
                {t.status.toUpperCase()}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
