import { useCallback, useEffect, useState } from 'react';
import {
  Shield,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  RefreshCw,
  OctagonX,
  Check,
  X,
  Play,
  Lock,
  ScrollText,
  Layers,
  FolderSearch,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  systemControlApi,
  type CapabilityRegistryResponse,
  type PermissionsSnapshot,
  type TerminalExecuteResponse,
  type TerminalJobsResponse,
} from '../lib/systemControlApi';

type TabKey = 'permissions' | 'capabilities' | 'terminal' | 'tools' | 'audit';

function levelBadgeStyle(level: 1 | 2 | 3) {
  if (level === 1) {
    return {
      color: 'var(--color-success, #22c55e)',
      border: '1px solid var(--color-success, #22c55e)',
      label: 'L1 AUTONOMOUS',
    };
  }
  if (level === 2) {
    return {
      color: 'var(--color-warning, #f59e0b)',
      border: '1px solid var(--color-warning, #f59e0b)',
      label: 'L2 CONFIRMATION',
    };
  }
  return {
    color: 'var(--color-error, #ef4444)',
    border: '1px solid var(--color-error, #ef4444)',
    label: 'L3 RESTRICTED',
  };
}

export function SystemControlPage() {
  const [tab, setTab] = useState<TabKey>('permissions');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [permissions, setPermissions] = useState<PermissionsSnapshot | null>(null);
  const [registry, setRegistry] = useState<CapabilityRegistryResponse | null>(null);
  const [jobs, setJobs] = useState<TerminalJobsResponse | null>(null);
  const [busyScope, setBusyScope] = useState<string | null>(null);

  // Terminal console state
  const [cmdInput, setCmdInput] = useState('pwd');
  const [argsInput, setArgsInput] = useState('');
  const [cwdInput, setCwdInput] = useState('');
  const [runningCmd, setRunningCmd] = useState(false);
  const [lastResult, setLastResult] = useState<TerminalExecuteResponse | null>(null);

  // Quick system tool runner state
  const [toolName, setToolName] = useState('list_directory');
  const [toolArgPath, setToolArgPath] = useState('.');
  const [toolQuery, setToolQuery] = useState('');
  const [toolOutput, setToolOutput] = useState<string>('');
  const [runningTool, setRunningTool] = useState(false);

  const refreshAll = useCallback(async () => {
    setError(null);
    try {
      const [permData, regData, jobData] = await Promise.all([
        systemControlApi.getPermissions(),
        systemControlApi.getCapabilityRegistry(),
        systemControlApi.getTerminalJobs(),
      ]);
      setPermissions(permData);
      setRegistry(regData);
      setJobs(jobData);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load system control state.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const handleGrant = async (scope: string) => {
    setBusyScope(scope);
    try {
      await systemControlApi.grantScope(scope, 60 * 60 * 1000, 'Granted from System Control panel');
      toast.success(`Granted temporary scope: ${scope}`);
      await refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Grant rejected by server.');
    } finally {
      setBusyScope(null);
    }
  };

  const handleRevoke = async (scope: string) => {
    setBusyScope(scope);
    try {
      await systemControlApi.revokeScope(scope);
      toast.success(`Revoked scope: ${scope}`);
      await refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Revoke failed.');
    } finally {
      setBusyScope(null);
    }
  };

  const handleRevokeAll = async () => {
    setBusyScope('*');
    try {
      const res = await systemControlApi.revokeAll();
      toast.success(`Revoked ${res.revokedCount} grant(s) and cancelled ${res.cancelledJobs} job(s).`);
      await refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Revoke-all failed.');
    } finally {
      setBusyScope(null);
    }
  };

  const handleRunCommand = async (approvalId?: string, override?: { command: string; args: string[]; cwd?: string }) => {
    setRunningCmd(true);
    try {
      const command = override?.command ?? cmdInput.trim();
      const args = override?.args ?? (argsInput.trim() ? argsInput.trim().split(/\s+/) : []);
      const cwd = override?.cwd ?? (cwdInput.trim() || undefined);
      const res = await systemControlApi.executeTerminal({ command, args, cwd, approvalId });
      setLastResult(res);
      if (res.ok) {
        toast.success(`Command completed (${res.durationMs}ms)`);
      } else if (res.outcome === 'approval_required') {
        toast.warning('Approval required before executing this mutating command.');
      } else if (res.outcome === 'blocked') {
        toast.error(res.error || 'Blocked by Level 3 security policy.');
      } else {
        toast.error(res.error || `Command ended with status: ${res.outcome}`);
      }
      await refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Terminal execution failed.');
    } finally {
      setRunningCmd(false);
    }
  };

  const handleDecideApproval = async (approvalId: string, decision: 'approve' | 'reject', cmd: string, args: string[], cwd: string) => {
    try {
      await systemControlApi.decideTerminalApproval(approvalId, decision);
      if (decision === 'approve') {
        await handleRunCommand(approvalId, { command: cmd, args, cwd });
      } else {
        toast.info('Approval rejected.');
        await refreshAll();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to process approval.');
    }
  };

  const handleCancelJob = async (jobId: string) => {
    try {
      await systemControlApi.cancelTerminalJob(jobId);
      toast.success(`Cancelled job ${jobId}`);
      await refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Cancel failed.');
    }
  };

  const handleRunSystemTool = async () => {
    setRunningTool(true);
    try {
      const args: Record<string, unknown> = {};
      if (toolName === 'list_directory') args.path = toolArgPath || '.';
      if (toolName === 'search_files') {
        args.path = toolArgPath || '.';
        args.query = toolQuery || 'py';
      }
      if (toolName === 'make_directory') args.path = toolArgPath;
      if (toolName === 'list_processes' || toolName === 'get_installed_apps' || toolName === 'list_services') {
        if (toolQuery.trim()) args.filter = toolQuery.trim();
        args.limit = 40;
      }
      const res = await systemControlApi.runSystemTool(toolName, args);
      setToolOutput(JSON.stringify(res, null, 2));
      if (res.ok) toast.success(`${toolName} succeeded`);
      else if (res.outcome === 'approval_required') toast.warning('Explicit approval required for this action.');
      else toast.error(String(res.error || `${toolName} failed`));
      await refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'System tool request failed.');
    } finally {
      setRunningTool(false);
    }
  };

  const tabs: Array<{ key: TabKey; label: string; icon: typeof Shield }> = [
    { key: 'permissions', label: 'Permissions', icon: Shield },
    { key: 'capabilities', label: 'Capabilities', icon: Layers },
    { key: 'terminal', label: 'Terminal', icon: Terminal },
    { key: 'tools', label: 'System Tools', icon: FolderSearch },
    { key: 'audit', label: 'Audit', icon: ScrollText },
  ];

  return (
    <div
      className="h-full overflow-y-auto px-6 py-6 max-w-6xl mx-auto"
      style={{ color: 'var(--color-text)' }}
    >
      <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <ShieldCheck size={20} style={{ color: 'var(--color-accent, #6366f1)' }} />
            System Control &amp; Permissions
          </h1>
          <p className="text-xs mt-1" style={{ color: 'var(--color-text-secondary)' }}>
            Server-enforced three-level permissions, controlled argv terminal, system tools, and live audit log.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => void refreshAll()}
            className="px-3 py-1.5 rounded-lg text-xs flex items-center gap-1.5 cursor-pointer"
            style={{
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-border)',
              color: 'var(--color-text)',
            }}
          >
            <RefreshCw size={13} />
            Refresh
          </button>
          <button
            onClick={() => void handleRevokeAll()}
            disabled={busyScope !== null}
            className="px-3 py-1.5 rounded-lg text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            style={{
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-error, #ef4444)',
              color: 'var(--color-error, #ef4444)',
            }}
          >
            <OctagonX size={13} />
            Revoke All &amp; Stop Jobs
          </button>
        </div>
      </div>

      {error && (
        <div
          className="mb-4 px-4 py-3 rounded-lg text-xs"
          style={{
            background: 'var(--color-bg-secondary)',
            border: '1px solid var(--color-error, #ef4444)',
            color: 'var(--color-error, #ef4444)',
          }}
        >
          {error}
        </div>
      )}

      {registry && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-5">
          {[
            { label: 'L1 Autonomous', value: registry.summary.level1Autonomous, color: 'var(--color-success, #22c55e)' },
            { label: 'L2 Confirmation', value: registry.summary.level2Confirmation, color: 'var(--color-warning, #f59e0b)' },
            { label: 'L3 Hard-Blocked', value: registry.summary.level3Restricted, color: 'var(--color-error, #ef4444)' },
            { label: 'Active Grants', value: registry.summary.activeGrants, color: 'var(--color-text)' },
          ].map((stat) => (
            <div
              key={stat.label}
              className="rounded-lg px-4 py-3"
              style={{
                background: 'var(--color-bg-secondary)',
                border: '1px solid var(--color-border)',
              }}
            >
              <div className="text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                {stat.label}
              </div>
              <div className="text-xl font-semibold mt-0.5" style={{ color: stat.color }}>
                {stat.value}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap gap-2 mb-5 border-b pb-3" style={{ borderColor: 'var(--color-border)' }}>
        {tabs.map((t) => {
          const Icon = t.icon;
          const active = tab === t.key;
          return (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className="px-3 py-1.5 rounded-lg text-xs flex items-center gap-1.5 cursor-pointer"
              style={{
                background: active ? 'var(--color-bg-tertiary)' : 'transparent',
                color: active ? 'var(--color-text)' : 'var(--color-text-secondary)',
                border: active ? '1px solid var(--color-border)' : '1px solid transparent',
              }}
            >
              <Icon size={13} />
              {t.label}
            </button>
          );
        })}
      </div>

      {loading ? (
        <div className="text-xs py-8" style={{ color: 'var(--color-text-secondary)' }}>
          Loading live permission state from server...
        </div>
      ) : null}

      {!loading && tab === 'permissions' && permissions && (
        <div className="space-y-3">
          {permissions.scopes.map((s) => {
            const badge = levelBadgeStyle(s.level);
            return (
              <div
                key={s.scope}
                className="rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3"
                style={{
                  background: 'var(--color-bg-secondary)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{s.label}</span>
                    <code className="text-[11px] px-1.5 py-0.5 rounded" style={{ background: 'var(--color-bg-tertiary)' }}>
                      {s.scope}
                    </code>
                    <span
                      className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                      style={{ color: badge.color, border: badge.border }}
                    >
                      {badge.label}
                    </span>
                    {s.activeGrant && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded" style={{ color: 'var(--color-success, #22c55e)' }}>
                        GRANTED (SERVER CONFIRMED)
                      </span>
                    )}
                  </div>
                  <p className="text-xs mt-1" style={{ color: 'var(--color-text-secondary)' }}>
                    {s.description}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {s.level === 3 ? (
                    <span className="text-xs flex items-center gap-1" style={{ color: 'var(--color-error, #ef4444)' }}>
                      <Lock size={12} /> Hard-Blocked
                    </span>
                  ) : s.level === 1 ? (
                    <span className="text-xs" style={{ color: 'var(--color-success, #22c55e)' }}>Always On</span>
                  ) : s.activeGrant ? (
                    <button
                      onClick={() => void handleRevoke(s.scope)}
                      disabled={busyScope === s.scope}
                      className="px-2.5 py-1 rounded text-xs cursor-pointer disabled:opacity-50"
                      style={{
                        border: '1px solid var(--color-error, #ef4444)',
                        color: 'var(--color-error, #ef4444)',
                      }}
                    >
                      Revoke
                    </button>
                  ) : s.grantable ? (
                    <button
                      onClick={() => void handleGrant(s.scope)}
                      disabled={busyScope === s.scope}
                      className="px-2.5 py-1 rounded text-xs cursor-pointer disabled:opacity-50"
                      style={{
                        border: '1px solid var(--color-border)',
                        background: 'var(--color-bg-tertiary)',
                        color: 'var(--color-text)',
                      }}
                    >
                      Grant 1h
                    </button>
                  ) : (
                    <span className="text-xs flex items-center gap-1" style={{ color: 'var(--color-warning, #f59e0b)' }}>
                      <ShieldAlert size={12} /> Per-action approval
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {!loading && tab === 'capabilities' && registry && (
        <div className="space-y-2">
          {registry.entries.map((entry) => {
            const badge = levelBadgeStyle(entry.level);
            return (
              <div
                key={entry.id}
                className="rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                style={{
                  background: 'var(--color-bg-secondary)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-sm">{entry.name}</span>
                    <span style={{ color: badge.color }}>[{badge.label}]</span>
                    <span style={{ color: 'var(--color-text-secondary)' }}>{entry.scope}</span>
                  </div>
                  <div className="mt-0.5" style={{ color: 'var(--color-text-secondary)' }}>
                    {entry.description}
                  </div>
                </div>
                <span style={{ color: entry.level === 3 ? 'var(--color-error, #ef4444)' : 'var(--color-text-secondary)' }}>
                  {entry.level === 3 ? 'Blocked' : entry.kind}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {!loading && tab === 'terminal' && (
        <div className="space-y-4">
          <div
            className="rounded-lg p-4 space-y-3"
            style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
          >
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              <input
                value={cmdInput}
                onChange={(e) => setCmdInput(e.target.value)}
                placeholder="Executable (e.g. pwd, ls, git)"
                className="px-3 py-2 rounded text-xs"
                style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
              />
              <input
                value={argsInput}
                onChange={(e) => setArgsInput(e.target.value)}
                placeholder="Args (space-separated, shell=False)"
                className="px-3 py-2 rounded text-xs"
                style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
              />
              <input
                value={cwdInput}
                onChange={(e) => setCwdInput(e.target.value)}
                placeholder="Working directory (optional)"
                className="px-3 py-2 rounded text-xs"
                style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
              />
            </div>
            <button
              onClick={() => void handleRunCommand()}
              disabled={runningCmd}
              className="px-3 py-1.5 rounded text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
            >
              <Play size={12} />
              {runningCmd ? 'Running...' : 'Execute'}
            </button>
            {lastResult && (
              <pre
                className="text-[11px] p-3 rounded overflow-x-auto max-h-64 whitespace-pre-wrap"
                style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)' }}
              >
                {`status=${lastResult.outcome} exit=${lastResult.exitCode ?? 'n/a'} (${lastResult.durationMs}ms)\n`}
                {lastResult.error ? `error: ${lastResult.error}\n` : ''}
                {lastResult.stdout}
                {lastResult.stderr ? `\n[stderr]\n${lastResult.stderr}` : ''}
              </pre>
            )}
          </div>

          {jobs && jobs.pendingApprovals.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--color-warning, #f59e0b)' }}>
                Pending Terminal Approvals
              </h3>
              {jobs.pendingApprovals.map((apr) => (
                <div
                  key={apr.id}
                  className="rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs"
                  style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-warning, #f59e0b)' }}
                >
                  <div>
                    <code className="font-medium">{apr.command} {apr.args.join(' ')}</code>
                    <div style={{ color: 'var(--color-text-secondary)' }}>{apr.reason}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => void handleDecideApproval(apr.id, 'approve', apr.command, apr.args, apr.cwd)}
                      className="px-2.5 py-1 rounded flex items-center gap-1 cursor-pointer"
                      style={{ border: '1px solid var(--color-success, #22c55e)', color: 'var(--color-success, #22c55e)' }}
                    >
                      <Check size={12} /> Approve &amp; Run
                    </button>
                    <button
                      onClick={() => void handleDecideApproval(apr.id, 'reject', apr.command, apr.args, apr.cwd)}
                      className="px-2.5 py-1 rounded flex items-center gap-1 cursor-pointer"
                      style={{ border: '1px solid var(--color-error, #ef4444)', color: 'var(--color-error, #ef4444)' }}
                    >
                      <X size={12} /> Reject
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {jobs && jobs.active.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold">Active Jobs</h3>
              {jobs.active.map((j) => (
                <div
                  key={j.jobId}
                  className="rounded-lg px-4 py-2.5 flex items-center justify-between text-xs"
                  style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
                >
                  <code>{j.command} {j.args.join(' ')}</code>
                  <button
                    onClick={() => void handleCancelJob(j.jobId)}
                    className="px-2 py-1 rounded cursor-pointer"
                    style={{ border: '1px solid var(--color-error, #ef4444)', color: 'var(--color-error, #ef4444)' }}
                  >
                    Cancel
                  </button>
                </div>
              ))}
            </div>
          )}

          {jobs && jobs.recent.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold" style={{ color: 'var(--color-text-secondary)' }}>Execution History</h3>
              {jobs.recent.slice(0, 15).map((j) => (
                <div
                  key={j.jobId}
                  className="rounded-lg px-4 py-2 flex items-center justify-between text-xs"
                  style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
                >
                  <code>{j.command} {j.args.join(' ')}</code>
                  <span style={{ color: 'var(--color-text-secondary)' }}>
                    {j.status} · exit {j.exitCode ?? 'n/a'} · {j.durationMs ?? 0}ms
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {!loading && tab === 'tools' && (
        <div
          className="rounded-lg p-4 space-y-3"
          style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
        >
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            <select
              value={toolName}
              onChange={(e) => setToolName(e.target.value)}
              className="px-3 py-2 rounded text-xs"
              style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
            >
              <option value="list_directory">list_directory</option>
              <option value="search_files">search_files</option>
              <option value="make_directory">make_directory</option>
              <option value="list_processes">list_processes</option>
              <option value="list_services">list_services</option>
              <option value="get_installed_apps">get_installed_apps</option>
            </select>
            <input
              value={toolArgPath}
              onChange={(e) => setToolArgPath(e.target.value)}
              placeholder="Path (for file tools)"
              className="px-3 py-2 rounded text-xs"
              style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
            />
            <input
              value={toolQuery}
              onChange={(e) => setToolQuery(e.target.value)}
              placeholder="Query / filter"
              className="px-3 py-2 rounded text-xs"
              style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
            />
          </div>
          <button
            onClick={() => void handleRunSystemTool()}
            disabled={runningTool}
            className="px-3 py-1.5 rounded text-xs cursor-pointer disabled:opacity-50"
            style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
          >
            {runningTool ? 'Executing...' : `Run ${toolName}`}
          </button>
          {toolOutput && (
            <pre
              className="text-[11px] p-3 rounded overflow-x-auto max-h-80 whitespace-pre-wrap"
              style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)' }}
            >
              {toolOutput}
            </pre>
          )}
        </div>
      )}

      {!loading && tab === 'audit' && permissions && (
        <div className="space-y-2">
          {permissions.audit.length === 0 ? (
            <div className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
              No permission audit events recorded yet.
            </div>
          ) : (
            permissions.audit.map((ev) => (
              <div
                key={ev.id}
                className="rounded-lg px-4 py-2 text-xs flex flex-wrap items-center justify-between gap-2"
                style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
              >
                <div>
                  <span className="font-medium">[{ev.action}]</span>{' '}
                  <code>{ev.scope}</code>{' '}
                  <span style={{ color: 'var(--color-text-secondary)' }}>— {ev.detail}</span>
                </div>
                <span style={{ color: 'var(--color-text-secondary)' }}>
                  L{ev.level} · {new Date(ev.ts).toLocaleTimeString()}
                </span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
