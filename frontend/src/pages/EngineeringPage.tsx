import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Play,
  Pause,
  RotateCw,
  OctagonX,
  Check,
  X,
  Undo2,
  ShieldCheck,
  Terminal,
  FileCode2,
  GitBranch,
  Package,
  Wrench,
  BookOpen,
  Trash2,
  Plus,
  Search,
  RefreshCw,
  Cpu,
  Sparkles,
  Server,
  Key,
  Zap,
  CheckCircle2,
  AlertCircle,
  Download,
  GitCompareArrows,
  Bug,
  Layers,
  ListChecks,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  engineeringApi,
  type AeiAgentSpec,
  type AeiDebugDiagnosis,
  type AeiEngineeringPlan,
  type AeiRepositoryIntelligence,
  type AeiSecurityScanReport,
  type AeiTestRunSummary,
  type AiProvidersStatus,
  type EngineeringHistoryItem,
  type EngineeringMemoryEntry,
  type EngineeringTaskState,
} from '../lib/engineeringApi';

type TabKey = 'plan' | 'intelligence' | 'files' | 'commands' | 'repairs' | 'deliverables' | 'memory';

const STAGE_LABELS: Record<string, string> = {
  user_request: 'User Request',
  task_understanding: 'Task Understanding',
  repository_inspection: 'Repository Inspection',
  engineering_plan: 'Engineering Plan',
  risk_and_permission_check: 'Risk & Permission',
  code_modification: 'Code Modification',
  automated_testing: 'Automated Testing',
  failure_analysis: 'Failure Analysis',
  automatic_repair: 'Automatic Repair',
  retesting: 'Retesting',
  security_review: 'Security Review',
  final_verification: 'Final Verification',
  deliverable: 'Deliverable',
};

const QUICK_PROMPTS = [
  'ULTRON, inspect this project, find all problems, fix them, test everything and prepare a release',
  'Inspect repository architecture, detect duplicate modules and integration gaps, and run security review',
  'Run full automated test verification and generate an engineering audit report',
];

function statusColor(status: string): string {
  switch (status) {
    case 'completed':
    case 'passed':
    case 'approved':
    case 'ok':
      return 'var(--color-success)';
    case 'running':
    case 'awaiting_approval':
    case 'paused':
    case 'pending':
      return 'var(--color-warning)';
    case 'failed':
    case 'cancelled':
    case 'rejected':
    case 'error':
    case 'blocked':
      return 'var(--color-error)';
    default:
      return 'var(--color-text-secondary)';
  }
}

export function EngineeringPage() {
  const [state, setState] = useState<EngineeringTaskState | null>(null);
  const [history, setHistory] = useState<EngineeringHistoryItem[]>([]);
  const [memoryEntries, setMemoryEntries] = useState<EngineeringMemoryEntry[]>([]);
  const [providerStatus, setProviderStatus] = useState<AiProvidersStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabKey>('plan');

  // Task submission state
  const [requestText, setRequestText] = useState(QUICK_PROMPTS[0]);
  const [runTests, setRunTests] = useState(true);
  const [includeFrontendTests, setIncludeFrontendTests] = useState(false);
  const [autoApprove, setAutoApprove] = useState(false);

  // Filters
  const [fileFilter, setFileFilter] = useState('');
  const [memoryQuery, setMemoryQuery] = useState('');
  const [newMemKind, setNewMemKind] = useState<EngineeringMemoryEntry['kind']>('decision');
  const [newMemTitle, setNewMemTitle] = useState('');
  const [newMemContent, setNewMemContent] = useState('');

  // AEI Intelligence state (live backend data only)
  const [intelligence, setIntelligence] = useState<AeiRepositoryIntelligence | null>(null);
  const [aeiAgents, setAeiAgents] = useState<AeiAgentSpec[]>([]);
  const [aeiPlan, setAeiPlan] = useState<AeiEngineeringPlan | null>(null);
  const [debugInput, setDebugInput] = useState('');
  const [debugDiagnosis, setDebugDiagnosis] = useState<AeiDebugDiagnosis | null>(null);
  const [sandboxTestRun, setSandboxTestRun] = useState<AeiTestRunSummary | null>(null);
  const [securityReport, setSecurityReport] = useState<AeiSecurityScanReport | null>(null);
  const [diffSnapshot, setDiffSnapshot] = useState<{ isGitRepo: boolean; diff: string; note?: string; activePreview?: string } | null>(null);

  const refreshAll = useCallback(async () => {
    try {
      const [st, hist, mem, prov] = await Promise.all([
        engineeringApi.getState(),
        engineeringApi.getHistory(),
        engineeringApi.listMemory(memoryQuery),
        engineeringApi.getAiProvidersStatus().catch(() => null),
      ]);
      setState(st);
      setHistory(hist.history || []);
      setMemoryEntries(mem.entries || []);
      if (prov) setProviderStatus(prov);
    } catch (err) {
      if (loading) {
        toast.error(err instanceof Error ? err.message : 'Unable to reach Engineering orchestrator.');
      }
    } finally {
      setLoading(false);
    }
  }, [loading, memoryQuery]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const isActive =
    state?.status === 'running' ||
    state?.status === 'paused' ||
    state?.status === 'awaiting_approval';

  useEffect(() => {
    const interval = setInterval(() => {
      void refreshAll();
    }, isActive ? 1500 : 8000);
    return () => clearInterval(interval);
  }, [isActive, refreshAll]);

  const pendingApproval = useMemo(
    () => (state?.pending_approvals ?? []).find((a) => a.status === 'pending') ?? null,
    [state],
  );

  const filteredInspectedFiles = useMemo(() => {
    const list = state?.inspected_files || [];
    const q = fileFilter.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (f) => f.path.toLowerCase().includes(q) || f.language.toLowerCase().includes(q),
    );
  }, [state, fileFilter]);

  const handleStartTask = async () => {
    if (!requestText.trim()) {
      toast.error('Enter an engineering request before starting.');
      return;
    }
    setBusyAction('start');
    try {
      const next = await engineeringApi.startTask({
        request: requestText.trim(),
        run_tests: runTests,
        include_frontend_tests: includeFrontendTests,
        auto_approve: autoApprove,
      });
      setState(next);
      toast.success(`Started engineering task ${next.task_id}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to start engineering task.');
    } finally {
      setBusyAction(null);
    }
  };

  const handlePause = async () => {
    setBusyAction('pause');
    try {
      setState(await engineeringApi.pauseTask());
      toast.info('Engineering workflow paused.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Pause failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleResume = async () => {
    setBusyAction('resume');
    try {
      setState(await engineeringApi.resumeTask());
      toast.success('Engineering workflow resumed.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Resume failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopImmediately = async () => {
    setBusyAction('stop');
    try {
      setState(await engineeringApi.stopImmediately());
      toast.warning('Emergency Stop executed. Active operations halted.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Stop failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleApprovalDecision = async (approve: boolean) => {
    const targetId = pendingApproval?.id || 'latest';
    setBusyAction(approve ? 'approve' : 'reject');
    try {
      setState(await engineeringApi.decideApproval(targetId, approve));
      toast.success(approve ? 'Changes approved.' : 'Changes rejected.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Approval action failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRollback = async () => {
    setBusyAction('rollback');
    try {
      const res = await engineeringApi.rollback();
      setState(res.state);
      toast.success(
        res.restored_files.length > 0
          ? `Rolled back ${res.restored_files.length} file(s).`
          : 'No applied changes required rollback.',
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Rollback failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddMemory = async () => {
    if (!newMemTitle.trim() || !newMemContent.trim()) {
      toast.error('Provide both a title and content for Engineering Memory.');
      return;
    }
    setBusyAction('mem_add');
    try {
      await engineeringApi.addMemory({
        kind: newMemKind,
        title: newMemTitle.trim(),
        content: newMemContent.trim(),
      });
      setNewMemTitle('');
      setNewMemContent('');
      await refreshAll();
      toast.success('Saved to Engineering Memory.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save memory.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteMemory = async (id: string) => {
    try {
      await engineeringApi.deleteMemory(id);
      await refreshAll();
      toast.success('Deleted memory entry.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete entry.');
    }
  };

  const handleClearMemory = async () => {
    try {
      const res = await engineeringApi.clearMemory();
      await refreshAll();
      toast.success(`Cleared ${res.removed_count} memory entries.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to clear memory.');
    }
  };

  const handleAnalyzeRepo = async (refresh = true) => {
    setBusyAction('analyze');
    try {
      const [intelRes, agentsRes] = await Promise.all([
        engineeringApi.getIntelligence(refresh),
        engineeringApi.getAgents(),
      ]);
      setIntelligence(intelRes.intelligence);
      setAeiAgents(agentsRes.agents);
      setActiveTab('intelligence');
      toast.success(`Analyzed ${intelRes.intelligence.totalFiles} files (${intelRes.intelligence.ecosystems.join(', ') || 'workspace'}).`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Repository analysis failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleBuildPlan = async () => {
    if (!requestText.trim()) {
      toast.error('Enter an engineering objective first.');
      return;
    }
    setBusyAction('plan');
    try {
      const res = await engineeringApi.buildPlan({ request: requestText.trim(), useAi: true });
      setAeiPlan(res.plan);
      setActiveTab('plan');
      toast.success(`Generated ${res.plan.taskType} plan (${res.plan.riskClassification} risk).`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to build plan.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleInspectDiff = async () => {
    setBusyAction('diff');
    try {
      const res = await engineeringApi.inspectDiff();
      setDiffSnapshot({
        isGitRepo: res.git.isGitRepo,
        diff: res.git.diff,
        note: res.git.note,
        activePreview: res.activeDiffPreview?.combinedDiff,
      });
      setActiveTab('files');
      toast.info(res.git.isGitRepo ? 'Loaded live git diff.' : 'Workspace diff inspected.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to inspect diff.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunSandboxTests = async () => {
    setBusyAction('tests');
    try {
      const changedFiles = (state?.modified_files || []).map((m) => m.path);
      const res = await engineeringApi.runTests({ changedFiles });
      setSandboxTestRun(res.summary);
      setActiveTab('commands');
      toast.success(`Tests finished: ${res.summary.totals.passed} passed, ${res.summary.totals.failed} failed, ${res.summary.totals.skipped} skipped.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Sandbox test execution failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSecurityScan = async () => {
    setBusyAction('secscan');
    try {
      const res = await engineeringApi.scanSecurity();
      setSecurityReport(res.report);
      setActiveTab('repairs');
      toast.success(`Security scan complete: ${res.report.filesScanned} files scanned, ${res.report.findings.length} finding(s).`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Security scan failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDiagnoseError = async () => {
    if (!debugInput.trim()) {
      toast.error('Paste an error or build/test output to diagnose.');
      return;
    }
    setBusyAction('debug');
    try {
      const res = await engineeringApi.diagnoseFailure({
        error: debugInput.trim(),
        attempt: (state?.retry_count ?? 0) + 1,
        maxAttempts: state?.max_retries ?? 3,
      });
      setDebugDiagnosis(res.diagnosis);
      toast.success(`Diagnosis (${res.diagnosis.confidence}): ${res.diagnosis.errorCategory}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failure diagnosis failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const stageOrder = state?.stage_order?.length
    ? state.stage_order
    : Object.keys(STAGE_LABELS);

  const tabs: Array<{ key: TabKey; label: string; count?: number }> = [
    { key: 'plan', label: 'Plan & Checkpoints', count: (state?.plan.length ?? 0) + (aeiPlan ? aeiPlan.steps.length : 0) },
    { key: 'intelligence', label: 'Repo Intelligence', count: intelligence?.totalFiles ?? 0 },
    {
      key: 'files',
      label: 'Files & Diffs',
      count: (state?.inspected_files.length ?? 0) + (state?.modified_files.length ?? 0),
    },
    {
      key: 'commands',
      label: 'Commands & Tests',
      count: (state?.commands_executed.length ?? 0) + (state?.test_results.length ?? 0) + (sandboxTestRun?.results.length ?? 0),
    },
    {
      key: 'repairs',
      label: 'Repairs & Security',
      count: (state?.repair_attempts.length ?? 0) + (state?.security_findings.length ?? 0) + (securityReport?.findings.length ?? 0),
    },
    {
      key: 'deliverables',
      label: 'Deliverables & Report',
      count: state?.deliverables.length ?? 0,
    },
    { key: 'memory', label: 'Engineering Memory', count: memoryEntries.length },
  ];

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Top Bar */}
      <header
        className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 shrink-0"
        style={{
          borderBottom: '1px solid var(--color-border)',
          background: 'var(--color-surface)',
        }}
      >
        <div className="min-w-0">
          <div className="text-xs font-medium" style={{ color: 'var(--color-text-secondary)' }}>
            ULTRON / Autonomous Engineering
          </div>
          <div className="flex items-center gap-3 mt-0.5">
            <h1 className="text-lg font-semibold tracking-tight" style={{ color: 'var(--color-text)' }}>
              Engineering Console
            </h1>
            <span
              className="text-xs font-mono font-semibold uppercase tracking-wide tabular-nums"
              style={{ color: statusColor(state?.status || 'idle') }}
              data-testid="engineering-status"
            >
              {state?.status || 'idle'}
            </span>
            {state && state.task_id !== 'idle' && (
              <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--color-text-secondary)' }}>
                {state.task_id} · {state.active_agent}
              </span>
            )}
          </div>
        </div>

        {/* Operator Action Controls */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleStartTask}
            disabled={busyAction !== null || isActive}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45"
            style={{
              background: 'var(--color-accent)',
              color: 'var(--color-on-accent)',
            }}
          >
            <Play size={14} />
            Start Task
          </button>

          <button
            type="button"
            onClick={handlePause}
            disabled={busyAction !== null || state?.status !== 'running'}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40"
            style={{
              background: 'var(--color-bg-secondary)',
              color: 'var(--color-text)',
              border: '1px solid var(--color-border)',
            }}
          >
            <Pause size={14} />
            Pause
          </button>

          <button
            type="button"
            onClick={handleResume}
            disabled={busyAction !== null || state?.status !== 'paused'}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40"
            style={{
              background: 'var(--color-bg-secondary)',
              color: 'var(--color-text)',
              border: '1px solid var(--color-border)',
            }}
          >
            <RotateCw size={14} />
            Resume
          </button>

          <button
            type="button"
            onClick={handleStopImmediately}
            disabled={busyAction !== null || !isActive}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40"
            style={{
              background: 'var(--color-error)',
              color: '#ffffff',
            }}
          >
            <OctagonX size={14} />
            Stop Immediately
          </button>

          <button
            type="button"
            onClick={() => handleApprovalDecision(true)}
            disabled={busyAction !== null || !pendingApproval}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40"
            style={{
              background: 'var(--color-success)',
              color: '#ffffff',
            }}
          >
            <Check size={14} />
            Approve Changes
          </button>

          <button
            type="button"
            onClick={() => handleApprovalDecision(false)}
            disabled={busyAction !== null || !pendingApproval}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40"
            style={{
              background: 'var(--color-bg-secondary)',
              color: 'var(--color-error)',
              border: '1px solid var(--color-border)',
            }}
          >
            <X size={14} />
            Reject Changes
          </button>

          <button
            type="button"
            onClick={handleRollback}
            disabled={busyAction !== null || !state?.rollback_available}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40"
            style={{
              background: 'var(--color-bg-secondary)',
              color: 'var(--color-text)',
              border: '1px solid var(--color-border)',
            }}
          >
            <Undo2 size={14} />
            Rollback
          </button>

          <button
            type="button"
            onClick={() => void refreshAll()}
            title="Refresh engineering state"
            className="inline-flex items-center justify-center p-1.5 rounded-md cursor-pointer"
            style={{
              background: 'var(--color-bg-secondary)',
              color: 'var(--color-text-secondary)',
              border: '1px solid var(--color-border)',
            }}
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </header>

      {/* Main Scrollable Workspace */}
      <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
        {/* Task Prompt Bar + Options */}
        <section
          className="rounded-lg p-4 space-y-3"
          style={{
            background: 'var(--color-surface)',
            border: '1px solid var(--color-border)',
          }}
        >
          <div className="flex flex-col gap-2">
            <label
              htmlFor="engineering-request-input"
              className="text-xs font-medium"
              style={{ color: 'var(--color-text-secondary)' }}
            >
              Autonomous Engineering Objective
            </label>
            <textarea
              id="engineering-request-input"
              rows={2}
              value={requestText}
              onChange={(e) => setRequestText(e.target.value)}
              placeholder="Describe the engineering task (inspect, fix, test, security audit, release)..."
              className="w-full rounded-md px-3 py-2 text-sm resize-none outline-none"
              style={{
                background: 'var(--color-input-bg)',
                border: '1px solid var(--color-input-border)',
                color: 'var(--color-text)',
              }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-4 text-xs" style={{ color: 'var(--color-text-secondary)' }}>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={runTests}
                  onChange={(e) => setRunTests(e.target.checked)}
                />
                Run automated tests
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeFrontendTests}
                  onChange={(e) => setIncludeFrontendTests(e.target.checked)}
                />
                Include frontend Vitest suite
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoApprove}
                  onChange={(e) => setAutoApprove(e.target.checked)}
                />
                Auto-approve safe workspace gates
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleBuildPlan}
                disabled={busyAction !== null}
                className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-md cursor-pointer whitespace-nowrap disabled:opacity-45"
                style={{
                  background: 'var(--color-accent-subtle)',
                  color: 'var(--color-accent)',
                  border: '1px solid var(--color-accent)',
                }}
              >
                <ListChecks size={13} />
                Plan Task
              </button>
              <button
                type="button"
                onClick={() => void handleAnalyzeRepo(true)}
                disabled={busyAction !== null}
                className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-md cursor-pointer whitespace-nowrap disabled:opacity-45"
                style={{
                  background: 'var(--color-bg-secondary)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <Layers size={13} />
                Analyze Repo
              </button>
              <button
                type="button"
                onClick={handleInspectDiff}
                disabled={busyAction !== null}
                className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-md cursor-pointer whitespace-nowrap disabled:opacity-45"
                style={{
                  background: 'var(--color-bg-secondary)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <GitCompareArrows size={13} />
                Inspect Diff
              </button>
              <button
                type="button"
                onClick={handleRunSandboxTests}
                disabled={busyAction !== null}
                className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-md cursor-pointer whitespace-nowrap disabled:opacity-45"
                style={{
                  background: 'var(--color-bg-secondary)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <Terminal size={13} />
                Run Tests
              </button>
              <button
                type="button"
                onClick={handleSecurityScan}
                disabled={busyAction !== null}
                className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-md cursor-pointer whitespace-nowrap disabled:opacity-45"
                style={{
                  background: 'var(--color-bg-secondary)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <ShieldCheck size={13} />
                Security Scan
              </button>
              {QUICK_PROMPTS.map((preset, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => setRequestText(preset)}
                  className="text-xs px-2.5 py-1 rounded-md cursor-pointer whitespace-nowrap"
                  style={{
                    background: 'var(--color-bg-secondary)',
                    color: 'var(--color-text-secondary)',
                    border: '1px solid var(--color-border)',
                  }}
                >
                  Preset {idx + 1}
                </button>
              ))}
            </div>
          </div>
        </section>

        {/* Key Operational Metrics Row */}
        <section
          className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-px rounded-lg overflow-hidden"
          style={{
            background: 'var(--color-border)',
            border: '1px solid var(--color-border)',
          }}
        >
          {[
            {
              label: 'Current Stage',
              value: STAGE_LABELS[state?.current_stage || 'user_request'] || state?.current_stage || 'Idle',
            },
            { label: 'Active Agent', value: state?.active_agent || 'EngineeringOrchestrator' },
            { label: 'Files Inspected', value: String(state?.inspected_files.length ?? 0), mono: true },
            { label: 'Files Modified', value: String(state?.modified_files.length ?? 0), mono: true },
            {
              label: 'Retries',
              value: `${state?.retry_count ?? 0} / ${state?.max_retries ?? 3}`,
              mono: true,
            },
            {
              label: 'Git Checkpoint',
              value: state?.git_checkpoint?.available
                ? `${state.git_checkpoint.branch} @ ${state.git_checkpoint.commit_sha.slice(0, 7)}`
                : 'Backup Ready',
              mono: true,
            },
          ].map((metric) => (
            <div
              key={metric.label}
              className="px-4 py-3"
              style={{ background: 'var(--color-surface)' }}
            >
              <div className="text-[11px] font-medium" style={{ color: 'var(--color-text-secondary)' }}>
                {metric.label}
              </div>
              <div
                className={`text-sm font-semibold mt-1 truncate ${metric.mono ? 'font-mono tabular-nums' : ''}`}
                style={{ color: 'var(--color-text)' }}
              >
                {metric.value}
              </div>
            </div>
          ))}
        </section>

        {/* AI Provider Architecture & Dual-Key NIM Routing */}
        <section
          className="rounded-lg p-4 space-y-3"
          style={{
            background: 'var(--color-surface)',
            border: '1px solid var(--color-border)',
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Cpu size={16} style={{ color: 'var(--color-accent)' }} />
              <h2 className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--color-text)' }}>
                AI Provider Architecture & Dual-Key NIM Routing
              </h2>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <span className="font-medium" style={{ color: 'var(--color-text-secondary)' }}>
                Active Provider:
              </span>
              <span
                className="px-2 py-0.5 rounded font-mono font-semibold uppercase text-[11px]"
                style={{
                  background:
                    providerStatus?.activeProvider === 'nvidia'
                      ? 'rgba(118, 185, 0, 0.15)'
                      : providerStatus?.activeProvider === 'gemini'
                        ? 'rgba(66, 133, 244, 0.15)'
                        : 'var(--color-bg-secondary)',
                  color:
                    providerStatus?.activeProvider === 'nvidia'
                      ? '#76b900'
                      : providerStatus?.activeProvider === 'gemini'
                        ? '#4285f4'
                        : 'var(--color-text-secondary)',
                  border: `1px solid ${
                    providerStatus?.activeProvider === 'nvidia'
                      ? '#76b900'
                      : providerStatus?.activeProvider === 'gemini'
                        ? '#4285f4'
                        : 'var(--color-border)'
                  }`,
                }}
              >
                {providerStatus?.activeProvider || 'Local Fallback'}
              </span>
              {providerStatus?.activeModel && (
                <span className="text-xs font-mono" style={{ color: 'var(--color-text-secondary)' }}>
                  ({providerStatus.activeModel})
                </span>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {/* NVIDIA NIM Panel */}
            <div
              className="p-3 rounded-md space-y-2 text-xs"
              style={{
                background: 'var(--color-bg-secondary)',
                border: '1px solid var(--color-border)',
              }}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 font-semibold" style={{ color: 'var(--color-text)' }}>
                  <Zap size={14} style={{ color: '#76b900' }} />
                  NVIDIA NIM
                </div>
                <span
                  className="px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold"
                  style={{
                    background: providerStatus?.nvidia.configured ? 'rgba(118, 185, 0, 0.2)' : 'var(--color-border)',
                    color: providerStatus?.nvidia.configured ? '#76b900' : 'var(--color-text-secondary)',
                  }}
                >
                  {providerStatus?.nvidia.configured ? 'ONLINE' : 'UNCONFIGURED'}
                </span>
              </div>

              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span style={{ color: 'var(--color-text-secondary)' }}>Slot 1 (Primary):</span>
                  <div className="flex items-center gap-1 font-mono">
                    <Key size={11} style={{ color: 'var(--color-text-secondary)' }} />
                    <span style={{ color: 'var(--color-text)' }}>
                      {providerStatus?.nvidia.primaryEnvName || 'NVIDIABuild-Autogen-11'}
                    </span>
                    {providerStatus?.nvidia.activeKeySlot === 'primary' && (
                      <span className="text-[9px] px-1 rounded bg-green-500/20 text-green-400 font-semibold">
                        ACTIVE
                      </span>
                    )}
                    {providerStatus?.nvidia.circuitBreaker.primaryCooling && (
                      <span className="text-[9px] px-1 rounded bg-yellow-500/20 text-yellow-400 font-semibold">
                        COOLING
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-between text-[11px]">
                  <span style={{ color: 'var(--color-text-secondary)' }}>Slot 2 (Failover):</span>
                  <div className="flex items-center gap-1 font-mono">
                    <Key size={11} style={{ color: 'var(--color-text-secondary)' }} />
                    <span style={{ color: 'var(--color-text)' }}>
                      {providerStatus?.nvidia.secondaryEnvName || 'NVIDIABuild-Autogen-42'}
                    </span>
                    {providerStatus?.nvidia.activeKeySlot === 'secondary' && (
                      <span className="text-[9px] px-1 rounded bg-green-500/20 text-green-400 font-semibold">
                        ACTIVE
                      </span>
                    )}
                    {providerStatus?.nvidia.circuitBreaker.secondaryCooling && (
                      <span className="text-[9px] px-1 rounded bg-yellow-500/20 text-yellow-400 font-semibold">
                        COOLING
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-between text-[11px]">
                  <span style={{ color: 'var(--color-text-secondary)' }}>Failovers / Calls:</span>
                  <span className="font-mono tabular-nums" style={{ color: 'var(--color-text)' }}>
                    {providerStatus?.nvidia.circuitBreaker.failoverCount ?? 0} failovers · {providerStatus?.nvidia.circuitBreaker.totalCalls ?? 0} calls
                  </span>
                </div>

                <div className="flex items-center justify-between text-[11px] truncate">
                  <span style={{ color: 'var(--color-text-secondary)' }}>Model:</span>
                  <span className="font-mono truncate" style={{ color: 'var(--color-text)' }}>
                    {providerStatus?.nvidia.defaultModel || 'nvidia/nemotron-3.5-lightning-30b-a3b'}
                  </span>
                </div>
              </div>
            </div>

            {/* Google Gemini Panel */}
            <div
              className="p-3 rounded-md space-y-2 text-xs"
              style={{
                background: 'var(--color-bg-secondary)',
                border: '1px solid var(--color-border)',
              }}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 font-semibold" style={{ color: 'var(--color-text)' }}>
                  <Sparkles size={14} style={{ color: '#4285f4' }} />
                  Google Gemini
                </div>
                <span
                  className="px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold"
                  style={{
                    background: providerStatus?.gemini.configured ? 'rgba(66, 133, 244, 0.2)' : 'var(--color-border)',
                    color: providerStatus?.gemini.configured ? '#4285f4' : 'var(--color-text-secondary)',
                  }}
                >
                  {providerStatus?.gemini.configured ? 'ONLINE' : 'UNCONFIGURED'}
                </span>
              </div>

              <div className="space-y-1.5 pt-1 text-[11px]">
                <div className="flex items-center justify-between">
                  <span style={{ color: 'var(--color-text-secondary)' }}>Model:</span>
                  <span className="font-mono" style={{ color: 'var(--color-text)' }}>
                    {providerStatus?.gemini.model || 'gemini-4-hydrogen'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span style={{ color: 'var(--color-text-secondary)' }}>Grounded Search:</span>
                  <span style={{ color: 'var(--color-text)' }}>
                    {providerStatus?.gemini.configured ? 'Google Search Grounding' : 'Disabled'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span style={{ color: 'var(--color-text-secondary)' }}>Screen / OCR:</span>
                  <span style={{ color: 'var(--color-text)' }}>
                    {providerStatus?.gemini.configured ? 'Active Vision Pipeline' : 'Local OCR Fallback'}
                  </span>
                </div>
              </div>
            </div>

            {/* Local Ollama / System Fallback Panel */}
            <div
              className="p-3 rounded-md space-y-2 text-xs"
              style={{
                background: 'var(--color-bg-secondary)',
                border: '1px solid var(--color-border)',
              }}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 font-semibold" style={{ color: 'var(--color-text)' }}>
                  <Server size={14} style={{ color: 'var(--color-text-secondary)' }} />
                  Ollama / Local
                </div>
                <span
                  className="px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold"
                  style={{
                    background: providerStatus?.ollama.reachable ? 'rgba(34, 197, 94, 0.2)' : 'var(--color-border)',
                    color: providerStatus?.ollama.reachable ? 'var(--color-success)' : 'var(--color-text-secondary)',
                  }}
                >
                  {providerStatus?.ollama.reachable ? 'CONNECTED' : 'OFFLINE'}
                </span>
              </div>

              <div className="space-y-1.5 pt-1 text-[11px]">
                <div className="flex items-center justify-between">
                  <span style={{ color: 'var(--color-text-secondary)' }}>Endpoint:</span>
                  <span className="font-mono truncate" style={{ color: 'var(--color-text)' }}>
                    {providerStatus?.ollama.baseUrl || 'http://127.0.0.1:11434'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span style={{ color: 'var(--color-text-secondary)' }}>Model:</span>
                  <span className="font-mono" style={{ color: 'var(--color-text)' }}>
                    {providerStatus?.ollama.model || 'qwen3.5:2b'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span style={{ color: 'var(--color-text-secondary)' }}>Zero-Telemetry:</span>
                  <span style={{ color: 'var(--color-text)' }}>100% On-Device Airgap</span>
                </div>
              </div>
            </div>
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-2 pt-3 text-xs"
            style={{ borderTop: '1px solid var(--color-border)' }}
          >
            <div className="min-w-0 space-y-0.5">
              <div className="font-medium" style={{ color: 'var(--color-text)' }}>
                Verified Ubuntu Migration Package
              </div>
              <div
                className="font-mono text-[11px] truncate"
                style={{ color: 'var(--color-text-secondary)' }}
              >
                SHA-256: ec89c3960e7a7e523e92c4cc49d39dc898c8c321d72622b8613a01be94dc5528
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <a
                href="/downloads/ultron-nvidia-provider-migration-verified.tar.gz"
                download="ultron-nvidia-provider-migration-verified.tar.gz"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap"
                style={{
                  background: 'var(--color-accent)',
                  color: 'var(--color-on-accent)',
                }}
              >
                <Download size={13} />
                Verified Archive (.tar.gz)
              </a>
              <a
                href="/downloads/ultron-nvidia-provider-migration-verified.tar.gz.sha256"
                download="ultron-nvidia-provider-migration-verified.tar.gz.sha256"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium whitespace-nowrap"
                style={{
                  background: 'var(--color-bg-secondary)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <Download size={13} />
                SHA-256
              </a>
              <a
                href="/downloads/NVIDIA_MIGRATION_FINAL_AUDIT.md"
                download="NVIDIA_MIGRATION_FINAL_AUDIT.md"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium whitespace-nowrap"
                style={{
                  background: 'var(--color-bg-secondary)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <Download size={13} />
                Audit Report (.md)
              </a>
            </div>
          </div>
        </section>

        {/* Pending Approval Banner */}
        {pendingApproval && (
          <section
            className="rounded-lg p-4 space-y-3"
            style={{
              background: 'var(--color-surface)',
              border: '1px solid var(--color-warning)',
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--color-warning)' }}>
                  Approval Required · {pendingApproval.risk_level} risk
                </div>
                <div className="text-sm font-semibold mt-0.5" style={{ color: 'var(--color-text)' }}>
                  {pendingApproval.title}
                </div>
                <p className="text-xs mt-1" style={{ color: 'var(--color-text-secondary)' }}>
                  {pendingApproval.description}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => handleApprovalDecision(true)}
                  className="px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer"
                  style={{ background: 'var(--color-success)', color: '#ffffff' }}
                >
                  Approve
                </button>
                <button
                  type="button"
                  onClick={() => handleApprovalDecision(false)}
                  className="px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer"
                  style={{
                    background: 'var(--color-bg-secondary)',
                    color: 'var(--color-error)',
                    border: '1px solid var(--color-border)',
                  }}
                >
                  Reject
                </button>
              </div>
            </div>

            {pendingApproval.affected_paths.length > 0 && (
              <div className="text-xs font-mono" style={{ color: 'var(--color-text-secondary)' }}>
                Affected files: {pendingApproval.affected_paths.join(', ')}
              </div>
            )}

            {pendingApproval.diff_preview && (
              <pre
                className="text-xs font-mono p-3 rounded-md overflow-x-auto max-h-56"
                style={{
                  background: 'var(--color-code-bg)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                }}
              >
                {pendingApproval.diff_preview}
              </pre>
            )}
          </section>
        )}

        {/* Escalation or Final Summary Notice */}
        {(state?.escalation_reason || state?.final_summary) && (
          <section
            className="rounded-lg px-4 py-3 text-xs space-y-1"
            style={{
              background: 'var(--color-surface)',
              border: `1px solid ${state.escalation_reason ? 'var(--color-error)' : 'var(--color-border)'}`,
            }}
          >
            {state.final_summary && (
              <div style={{ color: 'var(--color-text)' }}>{state.final_summary}</div>
            )}
            {state.escalation_reason && (
              <div className="font-medium" style={{ color: 'var(--color-error)' }}>
                Escalation: {state.escalation_reason}
              </div>
            )}
          </section>
        )}

        {/* 13-Stage Workflow Rail */}
        <section
          className="rounded-lg p-4"
          style={{
            background: 'var(--color-surface)',
            border: '1px solid var(--color-border)',
          }}
        >
          <div className="text-xs font-semibold mb-3" style={{ color: 'var(--color-text)' }}>
            Autonomous 13-Stage Execution Pipeline
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-7 gap-2">
            {stageOrder.map((stage, index) => {
              const done = state?.completed_stages.includes(stage);
              const current = state?.current_stage === stage && state?.status !== 'idle';
              return (
                <div
                  key={stage}
                  className="px-2.5 py-2 rounded-md text-xs"
                  style={{
                    background: current
                      ? 'var(--color-accent-subtle)'
                      : 'var(--color-bg-secondary)',
                    border: `1px solid ${
                      current
                        ? 'var(--color-accent)'
                        : done
                          ? 'var(--color-success)'
                          : 'var(--color-border)'
                    }`,
                  }}
                >
                  <div className="flex items-center justify-between gap-1 font-mono text-[10px] tabular-nums">
                    <span style={{ color: 'var(--color-text-secondary)' }}>
                      {String(index + 1).padStart(2, '0')}
                    </span>
                    <span
                      style={{
                        color: done
                          ? 'var(--color-success)'
                          : current
                            ? 'var(--color-accent)'
                            : 'var(--color-text-tertiary)',
                      }}
                    >
                      {done ? 'DONE' : current ? 'ACTIVE' : 'WAIT'}
                    </span>
                  </div>
                  <div className="font-medium mt-1 truncate" style={{ color: 'var(--color-text)' }}>
                    {STAGE_LABELS[stage] || stage}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Tabbed Inspection & Execution Details */}
        <section
          className="rounded-lg overflow-hidden"
          style={{
            background: 'var(--color-surface)',
            border: '1px solid var(--color-border)',
          }}
        >
          <div
            className="flex flex-wrap items-center gap-1 px-3 pt-2"
            style={{ borderBottom: '1px solid var(--color-border)' }}
          >
            {tabs.map((tab) => {
              const selected = activeTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setActiveTab(tab.key)}
                  className="px-3 py-2 text-xs font-medium cursor-pointer whitespace-nowrap"
                  style={{
                    color: selected ? 'var(--color-accent)' : 'var(--color-text-secondary)',
                    borderBottom: selected
                      ? '2px solid var(--color-accent)'
                      : '2px solid transparent',
                  }}
                >
                  {tab.label}
                  {typeof tab.count === 'number' && (
                    <span className="ml-1.5 font-mono tabular-nums opacity-75">
                      ({tab.count})
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="p-4">
            {loading ? (
              <div className="text-xs py-6 text-center" style={{ color: 'var(--color-text-secondary)' }}>
                Loading autonomous engineering orchestrator state...
              </div>
            ) : activeTab === 'plan' ? (
              <div className="space-y-4">
                {state?.git_checkpoint && (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-md text-xs"
                    style={{
                      background: 'var(--color-bg-secondary)',
                      border: '1px solid var(--color-border)',
                    }}
                  >
                    <div className="flex items-center gap-2">
                      <GitBranch size={14} style={{ color: 'var(--color-accent)' }} />
                      <span className="font-medium" style={{ color: 'var(--color-text)' }}>
                        Git Checkpoint:
                      </span>
                      <span className="font-mono" style={{ color: 'var(--color-text-secondary)' }}>
                        {state.git_checkpoint.available
                          ? `${state.git_checkpoint.branch} (${state.git_checkpoint.commit_sha.slice(0, 10)}) · ${state.git_checkpoint.status_summary}`
                          : state.git_checkpoint.status_summary}
                      </span>
                    </div>
                    <span className="font-mono text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                      Rollback: {state.rollback_available ? 'Available' : 'Clean'}
                    </span>
                  </div>
                )}

                {aeiPlan && (
                  <div
                    className="rounded-md p-3.5 space-y-2.5 text-xs"
                    style={{
                      background: 'var(--color-bg-secondary)',
                      border: '1px solid var(--color-accent)',
                    }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-semibold" style={{ color: 'var(--color-text)' }}>
                        AEI Structured Plan · {aeiPlan.taskType.replace(/_/g, ' ')}
                      </div>
                      <div className="font-mono text-[11px]" style={{ color: 'var(--color-accent)' }}>
                        {aeiPlan.riskClassification.toUpperCase()} RISK · {aeiPlan.estimatedComplexity.toUpperCase()} · {aeiPlan.providerUsed}
                      </div>
                    </div>
                    <div style={{ color: 'var(--color-text-secondary)' }}>{aeiPlan.repositoryAnalysis}</div>
                    <div className="font-mono text-[11px]" style={{ color: 'var(--color-text)' }}>
                      Files affected: {aeiPlan.filesAffected.join(', ') || 'None identified'}
                    </div>
                    <div className="space-y-1">
                      {aeiPlan.steps.map((s) => (
                        <div key={s.id} className="flex items-center justify-between gap-2 py-1 border-b" style={{ borderColor: 'var(--color-border-subtle)' }}>
                          <span style={{ color: 'var(--color-text)' }}>{s.title}</span>
                          <span className="font-mono text-[10px]" style={{ color: s.requiresApproval ? 'var(--color-warning)' : 'var(--color-text-secondary)' }}>
                            {s.agent}{s.requiresApproval ? ' · APPROVAL REQUIRED' : ''}
                          </span>
                        </div>
                      ))}
                    </div>
                    <div className="text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                      Rollback: {aeiPlan.rollbackStrategy}
                    </div>
                  </div>
                )}

                {state?.plan.length ? (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs border-collapse">
                      <thead>
                        <tr style={{ borderBottom: '1px solid var(--color-border)' }}>
                          <th className="text-left py-2 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Step</th>
                          <th className="text-left py-2 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Agent</th>
                          <th className="text-left py-2 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Risk</th>
                          <th className="text-left py-2 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Status</th>
                          <th className="text-left py-2 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Checkpoint</th>
                        </tr>
                      </thead>
                      <tbody>
                        {state.plan.map((step) => (
                          <tr
                            key={step.id}
                            style={{ borderBottom: '1px solid var(--color-border-subtle)' }}
                          >
                            <td className="py-2.5 pr-3">
                              <div className="font-medium" style={{ color: 'var(--color-text)' }}>
                                {step.title}
                              </div>
                              <div className="text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                                {step.description}
                              </div>
                            </td>
                            <td className="py-2.5 pr-3 font-mono whitespace-nowrap" style={{ color: 'var(--color-text-secondary)' }}>
                              {step.agent}
                            </td>
                            <td className="py-2.5 pr-3 font-mono uppercase whitespace-nowrap" style={{ color: 'var(--color-text-secondary)' }}>
                              {step.risk_level}
                            </td>
                            <td
                              className="py-2.5 pr-3 font-mono uppercase whitespace-nowrap font-semibold"
                              style={{ color: statusColor(step.status) }}
                            >
                              {step.status}
                            </td>
                            <td className="py-2.5 text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                              {step.checkpoint_note || '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="text-xs py-6 text-center" style={{ color: 'var(--color-text-secondary)' }}>
                    No engineering plan active yet. Click Plan Task to preview a structured plan or Start Task to execute.
                  </div>
                )}
              </div>
            ) : activeTab === 'intelligence' ? (
              <div className="space-y-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold" style={{ color: 'var(--color-text)' }}>
                    Multi-Ecosystem Repository Intelligence
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleAnalyzeRepo(true)}
                    disabled={busyAction !== null}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md cursor-pointer"
                    style={{
                      background: 'var(--color-accent)',
                      color: 'var(--color-on-accent)',
                    }}
                  >
                    <RefreshCw size={12} />
                    Refresh Scan
                  </button>
                </div>

                {intelligence ? (
                  <>
                    <div className="p-3 rounded-md space-y-1.5" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                      <div style={{ color: 'var(--color-text)' }}>{intelligence.architectureSummary}</div>
                      <div className="font-mono text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                        Fingerprint: {intelligence.fingerprint} · Ecosystems: {intelligence.ecosystems.join(', ') || 'none'} · Frameworks: {intelligence.frameworks.join(', ') || 'none'}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div className="p-3 rounded-md space-y-1.5" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                        <div className="font-semibold" style={{ color: 'var(--color-text)' }}>Dependency Graph Hubs ({intelligence.dependencyGraph.nodes.length} nodes / {intelligence.dependencyGraph.edges.length} edges)</div>
                        {intelligence.dependencyGraph.hubs.slice(0, 6).map((h) => (
                          <div key={h.file} className="flex justify-between font-mono text-[11px]">
                            <span className="truncate pr-2" style={{ color: 'var(--color-text)' }}>{h.file}</span>
                            <span style={{ color: 'var(--color-text-secondary)' }}>{h.inDegree} refs</span>
                          </div>
                        ))}
                        {intelligence.dependencyGraph.circularEdges.length > 0 && (
                          <div className="text-[11px]" style={{ color: 'var(--color-warning)' }}>
                            Circular edges detected: {intelligence.dependencyGraph.circularEdges.length}
                          </div>
                        )}
                      </div>

                      <div className="p-3 rounded-md space-y-1.5" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                        <div className="font-semibold" style={{ color: 'var(--color-text)' }}>API Routes ({intelligence.apiRoutes.length}) & Schemas ({intelligence.databaseSchemas.length})</div>
                        {intelligence.apiRoutes.slice(0, 6).map((r, i) => (
                          <div key={`${r.file}-${r.line}-${i}`} className="font-mono text-[11px] truncate" style={{ color: 'var(--color-text-secondary)' }}>
                            {r.method} {r.path} ({r.file}:{r.line})
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="p-3 rounded-md space-y-1.5" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                      <div className="font-semibold" style={{ color: 'var(--color-text)' }}>
                        Required Config Variables (names only — zero values exposed): {intelligence.configEnvVars.length}
                      </div>
                      <div className="font-mono text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                        {intelligence.configEnvVars.slice(0, 30).join(', ') || 'None detected'}
                      </div>
                    </div>

                    {aeiAgents.length > 0 && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                        {aeiAgents.map((agent) => (
                          <div key={agent.id} className="p-2.5 rounded-md space-y-1" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                            <div className="font-semibold" style={{ color: 'var(--color-text)' }}>{agent.name}</div>
                            <div className="text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>{agent.role}</div>
                            <div className="font-mono text-[10px]" style={{ color: 'var(--color-accent)' }}>
                              L{agent.permissionLevel} · {agent.mutating ? 'APPROVAL REQUIRED' : 'READ-ONLY'}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                ) : (
                  <div className="py-6 text-center" style={{ color: 'var(--color-text-secondary)' }}>
                    Click Analyze Repo to inspect languages, frameworks, entry points, API routes, dependency graph, and test suites.
                  </div>
                )}
              </div>
            ) : activeTab === 'files' ? (
              <div className="space-y-5">
                {diffSnapshot && (
                  <div className="rounded-md p-3 space-y-2 text-xs" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                    <div className="font-semibold" style={{ color: 'var(--color-text)' }}>
                      Live Diff Inspection ({diffSnapshot.isGitRepo ? 'git diff' : 'patch preview'})
                    </div>
                    {diffSnapshot.note && <div style={{ color: 'var(--color-text-secondary)' }}>{diffSnapshot.note}</div>}
                    <pre className="text-[11px] font-mono p-2.5 rounded overflow-x-auto max-h-56" style={{ background: 'var(--color-code-bg)', color: 'var(--color-text)' }}>
                      {diffSnapshot.activePreview || diffSnapshot.diff || 'No uncommitted diff changes.'}
                    </pre>
                  </div>
                )}
                {/* Modified Files with Unified Diff Preview */}
                <div>
                  <div className="flex items-center gap-2 text-xs font-semibold mb-2" style={{ color: 'var(--color-text)' }}>
                    <FileCode2 size={14} />
                    Modified Files ({state?.modified_files.length ?? 0})
                  </div>
                  {state?.modified_files.length ? (
                    <div className="space-y-3">
                      {state.modified_files.map((mod) => (
                        <div
                          key={mod.id}
                          className="rounded-md p-3 space-y-2"
                          style={{
                            background: 'var(--color-bg-secondary)',
                            border: '1px solid var(--color-border)',
                          }}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="font-mono font-semibold" style={{ color: 'var(--color-text)' }}>
                              [{mod.action.toUpperCase()}] {mod.path}
                            </span>
                            <span className="font-mono text-[11px]" style={{ color: statusColor(mod.rolled_back ? 'cancelled' : 'completed') }}>
                              {mod.rolled_back ? 'ROLLED BACK' : mod.applied ? 'APPLIED (BACKUP SAVED)' : 'PREVIEW'}
                            </span>
                          </div>
                          <div className="text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                            {mod.reason}
                          </div>
                          {mod.unified_diff && (
                            <pre
                              className="text-[11px] font-mono p-2.5 rounded overflow-x-auto max-h-48"
                              style={{
                                background: 'var(--color-code-bg)',
                                color: 'var(--color-text)',
                                border: '1px solid var(--color-border)',
                              }}
                            >
                              {mod.unified_diff}
                            </pre>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
                      No files modified during the current task.
                    </div>
                  )}
                </div>

                {/* Inspected Files Table */}
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div className="text-xs font-semibold" style={{ color: 'var(--color-text)' }}>
                      Inspected Repository Files ({filteredInspectedFiles.length})
                    </div>
                    <div
                      className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs"
                      style={{
                        background: 'var(--color-input-bg)',
                        border: '1px solid var(--color-input-border)',
                      }}
                    >
                      <Search size={12} style={{ color: 'var(--color-text-tertiary)' }} />
                      <input
                        type="text"
                        value={fileFilter}
                        onChange={(e) => setFileFilter(e.target.value)}
                        placeholder="Filter path or language..."
                        className="bg-transparent outline-none text-xs w-44"
                        style={{ color: 'var(--color-text)' }}
                      />
                    </div>
                  </div>

                  {filteredInspectedFiles.length ? (
                    <div className="overflow-x-auto max-h-72 overflow-y-auto">
                      <table className="w-full text-xs border-collapse">
                        <thead>
                          <tr style={{ borderBottom: '1px solid var(--color-border)' }}>
                            <th className="text-left py-1.5 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Path</th>
                            <th className="text-left py-1.5 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Language</th>
                            <th className="text-right py-1.5 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Lines</th>
                            <th className="text-right py-1.5 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Imports</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredInspectedFiles.slice(0, 80).map((f) => (
                            <tr key={f.path} style={{ borderBottom: '1px solid var(--color-border-subtle)' }}>
                              <td className="py-1.5 pr-3 font-mono" style={{ color: 'var(--color-text)' }}>
                                {f.path}
                              </td>
                              <td className="py-1.5 pr-3 font-mono" style={{ color: 'var(--color-text-secondary)' }}>
                                {f.language}
                              </td>
                              <td className="py-1.5 pr-3 text-right font-mono tabular-nums" style={{ color: 'var(--color-text-secondary)' }}>
                                {f.line_count}
                              </td>
                              <td className="py-1.5 text-right font-mono tabular-nums" style={{ color: 'var(--color-text-secondary)' }}>
                                {f.imports.length}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
                      No files inspected yet.
                    </div>
                  )}
                </div>
              </div>
            ) : activeTab === 'commands' ? (
              <div className="space-y-5">
                {sandboxTestRun && (
                  <div className="rounded-md p-3 space-y-2 text-xs" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold" style={{ color: 'var(--color-text)' }}>
                        Sandbox Test Execution ({sandboxTestRun.runId})
                      </span>
                      <span className="font-mono text-[11px]" style={{ color: sandboxTestRun.totals.failed > 0 ? 'var(--color-error)' : 'var(--color-success)' }}>
                        passed={sandboxTestRun.totals.passed} · failed={sandboxTestRun.totals.failed} · skipped={sandboxTestRun.totals.skipped} · build={sandboxTestRun.buildStatus} · regression={sandboxTestRun.regressionStatus}
                      </span>
                    </div>
                    {sandboxTestRun.results.map((r) => (
                      <div key={r.suiteId} className="flex flex-wrap items-center justify-between gap-2 py-1 border-t font-mono text-[11px]" style={{ borderColor: 'var(--color-border-subtle)' }}>
                        <span style={{ color: 'var(--color-text)' }}>{r.name}</span>
                        <span style={{ color: statusColor(r.status) }}>
                          {r.status.toUpperCase()} ({r.durationMs} ms){r.skipReason ? ` — ${r.skipReason}` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                {/* Test Results */}
                <div>
                  <div className="text-xs font-semibold mb-2" style={{ color: 'var(--color-text)' }}>
                    Automated Test Results ({state?.test_results.length ?? 0})
                  </div>
                  {state?.test_results.length ? (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs border-collapse">
                        <thead>
                          <tr style={{ borderBottom: '1px solid var(--color-border)' }}>
                            <th className="text-left py-2 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Suite</th>
                            <th className="text-left py-2 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Status</th>
                            <th className="text-right py-2 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Passed</th>
                            <th className="text-right py-2 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Failed</th>
                            <th className="text-right py-2 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Duration</th>
                          </tr>
                        </thead>
                        <tbody>
                          {state.test_results.map((t, i) => (
                            <tr key={`${t.name}-${i}`} style={{ borderBottom: '1px solid var(--color-border-subtle)' }}>
                              <td className="py-2 pr-3 font-medium" style={{ color: 'var(--color-text)' }}>
                                {t.name}
                              </td>
                              <td className="py-2 pr-3 font-mono uppercase font-semibold" style={{ color: statusColor(t.status) }}>
                                {t.status}
                              </td>
                              <td className="py-2 pr-3 text-right font-mono tabular-nums" style={{ color: 'var(--color-success)' }}>
                                {t.passed}
                              </td>
                              <td className="py-2 pr-3 text-right font-mono tabular-nums" style={{ color: t.failed > 0 ? 'var(--color-error)' : 'var(--color-text-secondary)' }}>
                                {t.failed}
                              </td>
                              <td className="py-2 text-right font-mono tabular-nums" style={{ color: 'var(--color-text-secondary)' }}>
                                {t.duration_ms} ms
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
                      No test suites executed yet.
                    </div>
                  )}
                </div>

                {/* Commands Executed */}
                <div>
                  <div className="flex items-center gap-2 text-xs font-semibold mb-2" style={{ color: 'var(--color-text)' }}>
                    <Terminal size={14} />
                    Commands Executed ({state?.commands_executed.length ?? 0})
                  </div>
                  {state?.commands_executed.length ? (
                    <div className="space-y-2.5">
                      {state.commands_executed.map((cmd) => (
                        <div
                          key={cmd.id}
                          className="rounded-md p-3 space-y-1.5"
                          style={{
                            background: 'var(--color-bg-secondary)',
                            border: '1px solid var(--color-border)',
                          }}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
                            <span style={{ color: 'var(--color-text)' }}>{cmd.argv.join(' ')}</span>
                            <span
                              className="tabular-nums"
                              style={{
                                color: cmd.exit_code === 0 ? 'var(--color-success)' : 'var(--color-error)',
                              }}
                            >
                              exit {cmd.exit_code ?? '—'} · {cmd.duration_ms} ms · {cmd.error_category}
                            </span>
                          </div>
                          {(cmd.stderr_excerpt || cmd.stdout_excerpt) && (
                            <pre
                              className="text-[11px] font-mono p-2 rounded overflow-x-auto max-h-36"
                              style={{
                                background: 'var(--color-code-bg)',
                                color: 'var(--color-text-secondary)',
                              }}
                            >
                              {(cmd.stderr_excerpt || cmd.stdout_excerpt).slice(-1200)}
                            </pre>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
                      No terminal commands have been executed yet.
                    </div>
                  )}
                </div>
              </div>
            ) : activeTab === 'repairs' ? (
              <div className="space-y-5">
                {/* Intelligent Debugging Panel */}
                <div className="rounded-md p-3 space-y-2.5 text-xs" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                  <div className="flex items-center gap-2 font-semibold" style={{ color: 'var(--color-text)' }}>
                    <Bug size={14} />
                    Intelligent Failure Diagnosis (Bounded Repair)
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      value={debugInput}
                      onChange={(e) => setDebugInput(e.target.value)}
                      placeholder="Paste compiler/test error output to trace root cause..."
                      className="flex-1 rounded-md px-2.5 py-1.5 text-xs outline-none font-mono"
                      style={{
                        background: 'var(--color-input-bg)',
                        border: '1px solid var(--color-input-border)',
                        color: 'var(--color-text)',
                      }}
                    />
                    <button
                      type="button"
                      onClick={handleDiagnoseError}
                      disabled={busyAction !== null}
                      className="px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer shrink-0"
                      style={{ background: 'var(--color-accent)', color: 'var(--color-on-accent)' }}
                    >
                      Diagnose Error
                    </button>
                  </div>
                  {debugDiagnosis && (
                    <div className="p-2.5 rounded space-y-1 font-mono text-[11px]" style={{ background: 'var(--color-code-bg)', color: 'var(--color-text)' }}>
                      <div>[{debugDiagnosis.confidence.toUpperCase()}] {debugDiagnosis.errorCategory}{debugDiagnosis.targetFile ? ` · ${debugDiagnosis.targetFile}${debugDiagnosis.line ? `:${debugDiagnosis.line}` : ''}` : ''}</div>
                      <div style={{ color: 'var(--color-text-secondary)' }}>Cause: {debugDiagnosis.rootCause}</div>
                      <div>Proposed fix: {debugDiagnosis.proposedFix}</div>
                      <div style={{ color: 'var(--color-text-secondary)' }}>Budget: {debugDiagnosis.repairBudget.reason}</div>
                    </div>
                  )}
                </div>

                {securityReport && (
                  <div className="rounded-md p-3 space-y-1.5 text-xs" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                    <div className="font-semibold" style={{ color: 'var(--color-text)' }}>
                      Static Security Scan ({securityReport.filesScanned} files) — critical={securityReport.summary.critical}, high={securityReport.summary.high}, medium={securityReport.summary.medium}, blocked={securityReport.summary.blocked}
                    </div>
                    {securityReport.findings.slice(0, 10).map((f) => (
                      <div key={f.id} className="font-mono text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                        [{f.severity.toUpperCase()}] {f.category} {f.file || ''}{f.line ? `:${f.line}` : ''} — {f.message}
                      </div>
                    ))}
                  </div>
                )}

                {/* Repair Attempts */}
                <div>
                  <div className="flex items-center gap-2 text-xs font-semibold mb-2" style={{ color: 'var(--color-text)' }}>
                    <Wrench size={14} />
                    Automatic Repair Attempts ({state?.repair_attempts.length ?? 0})
                  </div>
                  {state?.repair_attempts.length ? (
                    <div className="space-y-2.5">
                      {state.repair_attempts.map((rep) => (
                        <div
                          key={rep.attempt_number}
                          className="rounded-md p-3 text-xs space-y-1.5"
                          style={{
                            background: 'var(--color-bg-secondary)',
                            border: '1px solid var(--color-border)',
                          }}
                        >
                          <div className="flex items-center justify-between gap-2 font-mono">
                            <span style={{ color: 'var(--color-text)' }}>
                              Attempt #{rep.attempt_number} · {rep.target_file || 'Unresolved file'}
                            </span>
                            <span
                              style={{
                                color: rep.verified
                                  ? 'var(--color-success)'
                                  : rep.escalated
                                    ? 'var(--color-error)'
                                    : 'var(--color-warning)',
                              }}
                            >
                              {rep.verified ? 'VERIFIED' : rep.escalated ? 'ESCALATED' : 'APPLIED'}
                            </span>
                          </div>
                          <div style={{ color: 'var(--color-text-secondary)' }}>
                            Root cause: {rep.root_cause}
                          </div>
                          <div style={{ color: 'var(--color-text)' }}>
                            Action: {rep.proposed_fix}
                          </div>
                          {rep.error_message && (
                            <div style={{ color: 'var(--color-error)' }}>{rep.error_message}</div>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
                      No automatic repair attempts recorded.
                    </div>
                  )}
                </div>

                {/* Security Findings */}
                <div>
                  <div className="flex items-center gap-2 text-xs font-semibold mb-2" style={{ color: 'var(--color-text)' }}>
                    <ShieldCheck size={14} />
                    Security Findings ({state?.security_findings.length ?? 0})
                  </div>
                  {state?.security_findings.length ? (
                    <div className="space-y-2">
                      {state.security_findings.map((finding) => (
                        <div
                          key={finding.id}
                          className="rounded-md p-3 text-xs space-y-1"
                          style={{
                            background: 'var(--color-bg-secondary)',
                            border: '1px solid var(--color-border)',
                          }}
                        >
                          <div className="flex items-center justify-between gap-2 font-mono">
                            <span style={{ color: 'var(--color-text)' }}>
                              [{finding.severity.toUpperCase()}] {finding.category}
                              {finding.file_path ? ` · ${finding.file_path}` : ''}
                              {finding.line_number ? `:${finding.line_number}` : ''}
                            </span>
                            <span style={{ color: finding.blocked ? 'var(--color-error)' : 'var(--color-warning)' }}>
                              {finding.blocked ? 'BLOCKED' : 'ADVISORY'}
                            </span>
                          </div>
                          <div style={{ color: 'var(--color-text)' }}>{finding.message}</div>
                          {finding.recommendation && (
                            <div style={{ color: 'var(--color-text-secondary)' }}>
                              Fix: {finding.recommendation}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-xs" style={{ color: 'var(--color-success)' }}>
                      No security findings detected in the current run.
                    </div>
                  )}
                </div>
              </div>
            ) : activeTab === 'deliverables' ? (
              <div className="space-y-5">
                <div>
                  <div className="flex items-center gap-2 text-xs font-semibold mb-2" style={{ color: 'var(--color-text)' }}>
                    <Package size={14} />
                    Final Deliverables ({state?.deliverables.length ?? 0})
                  </div>
                  {state?.deliverables.length ? (
                    <div className="space-y-2">
                      {state.deliverables.map((del, idx) => (
                        <div
                          key={idx}
                          className="rounded-md p-3 text-xs space-y-1"
                          style={{
                            background: 'var(--color-bg-secondary)',
                            border: '1px solid var(--color-border)',
                          }}
                        >
                          <div className="flex items-center justify-between gap-2 font-mono">
                            <span style={{ color: 'var(--color-text)' }}>{del.path}</span>
                            <span style={{ color: del.verified ? 'var(--color-success)' : 'var(--color-warning)' }}>
                              {del.verified ? 'VERIFIED' : 'UNVERIFIED'} · {del.size_bytes} B
                            </span>
                          </div>
                          <div className="font-mono text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                            SHA-256: {del.sha256}
                          </div>
                          <div style={{ color: 'var(--color-text-secondary)' }}>{del.description}</div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
                      No release deliverables generated in this run. Include &quot;prepare a release&quot; in your request to build a verified archive.
                    </div>
                  )}
                </div>

                {/* Activity History */}
                <div>
                  <div className="text-xs font-semibold mb-2" style={{ color: 'var(--color-text)' }}>
                    Recent Task History ({history.length})
                  </div>
                  {history.length ? (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs border-collapse">
                        <thead>
                          <tr style={{ borderBottom: '1px solid var(--color-border)' }}>
                            <th className="text-left py-1.5 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Task</th>
                            <th className="text-left py-1.5 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Status</th>
                            <th className="text-left py-1.5 pr-3 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Request</th>
                            <th className="text-right py-1.5 font-medium" style={{ color: 'var(--color-text-secondary)' }}>Tests</th>
                          </tr>
                        </thead>
                        <tbody>
                          {history.map((item) => (
                            <tr key={item.task_id} style={{ borderBottom: '1px solid var(--color-border-subtle)' }}>
                              <td className="py-1.5 pr-3 font-mono" style={{ color: 'var(--color-text)' }}>
                                {item.task_id}
                              </td>
                              <td className="py-1.5 pr-3 font-mono uppercase" style={{ color: statusColor(item.status) }}>
                                {item.status}
                              </td>
                              <td className="py-1.5 pr-3 truncate max-w-md" style={{ color: 'var(--color-text-secondary)' }}>
                                {item.request}
                              </td>
                              <td className="py-1.5 text-right font-mono tabular-nums" style={{ color: 'var(--color-text-secondary)' }}>
                                {item.tests_run}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
                      No completed engineering tasks recorded in this session yet.
                    </div>
                  )}
                </div>
              </div>
            ) : (
              /* Engineering Memory Tab */
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold" style={{ color: 'var(--color-text)' }}>
                    <BookOpen size={14} />
                    Engineering Memory (Owner-Only, User-Isolated)
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={memoryQuery}
                      onChange={(e) => setMemoryQuery(e.target.value)}
                      placeholder="Search memory..."
                      className="rounded-md px-2.5 py-1 text-xs outline-none"
                      style={{
                        background: 'var(--color-input-bg)',
                        border: '1px solid var(--color-input-border)',
                        color: 'var(--color-text)',
                      }}
                    />
                    <button
                      type="button"
                      onClick={handleClearMemory}
                      disabled={memoryEntries.length === 0}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs cursor-pointer disabled:opacity-40"
                      style={{
                        background: 'var(--color-bg-secondary)',
                        color: 'var(--color-error)',
                        border: '1px solid var(--color-border)',
                      }}
                    >
                      <Trash2 size={12} />
                      Clear All
                    </button>
                  </div>
                </div>

                {/* Add Memory Form */}
                <div
                  className="grid grid-cols-1 md:grid-cols-4 gap-2 p-3 rounded-md"
                  style={{
                    background: 'var(--color-bg-secondary)',
                    border: '1px solid var(--color-border)',
                  }}
                >
                  <select
                    value={newMemKind}
                    onChange={(e) => setNewMemKind(e.target.value as EngineeringMemoryEntry['kind'])}
                    className="rounded-md px-2 py-1.5 text-xs outline-none"
                    style={{
                      background: 'var(--color-input-bg)',
                      border: '1px solid var(--color-input-border)',
                      color: 'var(--color-text)',
                    }}
                  >
                    <option value="decision">Decision</option>
                    <option value="architecture">Architecture</option>
                    <option value="defect">Defect</option>
                    <option value="task">Task</option>
                    <option value="note">Note</option>
                  </select>
                  <input
                    type="text"
                    value={newMemTitle}
                    onChange={(e) => setNewMemTitle(e.target.value)}
                    placeholder="Title"
                    className="rounded-md px-2.5 py-1.5 text-xs outline-none"
                    style={{
                      background: 'var(--color-input-bg)',
                      border: '1px solid var(--color-input-border)',
                      color: 'var(--color-text)',
                    }}
                  />
                  <input
                    type="text"
                    value={newMemContent}
                    onChange={(e) => setNewMemContent(e.target.value)}
                    placeholder="Engineering context (secrets blocked automatically)"
                    className="rounded-md px-2.5 py-1.5 text-xs outline-none"
                    style={{
                      background: 'var(--color-input-bg)',
                      border: '1px solid var(--color-input-border)',
                      color: 'var(--color-text)',
                    }}
                  />
                  <button
                    type="button"
                    onClick={handleAddMemory}
                    disabled={busyAction !== null}
                    className="inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer"
                    style={{
                      background: 'var(--color-accent)',
                      color: 'var(--color-on-accent)',
                    }}
                  >
                    <Plus size={12} />
                    Save Entry
                  </button>
                </div>

                {memoryEntries.length ? (
                  <div className="space-y-2">
                    {memoryEntries.map((entry) => (
                      <div
                        key={entry.id}
                        className="flex items-start justify-between gap-3 rounded-md p-3 text-xs"
                        style={{
                          background: 'var(--color-bg-secondary)',
                          border: '1px solid var(--color-border)',
                        }}
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2">
                            <span className="font-mono uppercase text-[10px]" style={{ color: 'var(--color-accent)' }}>
                              {entry.kind}
                            </span>
                            <span className="font-semibold" style={{ color: 'var(--color-text)' }}>
                              {entry.title}
                            </span>
                          </div>
                          <div style={{ color: 'var(--color-text-secondary)' }}>{entry.content}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleDeleteMemory(entry.id)}
                          aria-label={`Delete memory ${entry.title}`}
                          className="p-1 rounded cursor-pointer shrink-0"
                          style={{ color: 'var(--color-text-tertiary)' }}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="text-xs py-4 text-center" style={{ color: 'var(--color-text-secondary)' }}>
                    No Engineering Memory entries saved yet.
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
