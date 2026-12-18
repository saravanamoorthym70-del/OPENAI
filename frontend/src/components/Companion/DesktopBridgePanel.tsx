import { useState } from 'react';
import {
  Accessibility,
  Check,
  Clipboard,
  Cpu,
  FileSearch,
  Keyboard,
  Lock,
  MousePointerClick,
  Plug,
  ShieldCheck,
  Sliders,
  Sun,
  Trash2,
  Unplug,
  Volume2,
  X,
} from 'lucide-react';
import type {
  ApprovalRecord,
  CapabilityMatrixRow,
  CompanionActivityEntry,
  CompanionStatus,
  CompanionTaskPlan,
  PlannedStep,
} from '../../lib/companionApi';
import type { AccessibilitySettings, FontSizeScale, OverlayPosition } from '../../lib/accessibility';

type PanelTab = 'tasks' | 'bridge' | 'capabilities' | 'a11y';

interface DesktopBridgePanelProps {
  status: CompanionStatus | null;
  matrix: CapabilityMatrixRow[];
  approvals: ApprovalRecord[];
  history: CompanionActivityEntry[];
  taskPlan: CompanionTaskPlan | null;
  a11y: AccessibilitySettings;
  onUpdateA11y: (patch: Partial<AccessibilitySettings>) => void;
  onConnectAgent: (url: string, token: string) => Promise<void>;
  onDisconnectAgent: () => Promise<void>;
  onRunQuickTool: (tool: string, args: Record<string, unknown>, summary: string) => Promise<void>;
  onRunVoiceCommand?: (command: string) => Promise<void>;
  onRunPlannedStep: (step: PlannedStep) => Promise<void>;
  onDecideApproval: (id: string, decision: 'approve' | 'reject', hash: string) => Promise<void>;
  onClearHistory: () => Promise<void>;
  onRedirectPlan: (instruction: string) => Promise<void>;
  bridgeMessage: string | null;
  connectingAgent: boolean;
}

export function DesktopBridgePanel({
  status,
  matrix,
  approvals,
  history,
  taskPlan,
  a11y,
  onUpdateA11y,
  onConnectAgent,
  onDisconnectAgent,
  onRunQuickTool,
  onRunVoiceCommand,
  onRunPlannedStep,
  onDecideApproval,
  onClearHistory,
  onRedirectPlan,
  bridgeMessage,
  connectingAgent,
}: DesktopBridgePanelProps) {
  const [tab, setTab] = useState<PanelTab>('tasks');
  const [agentUrl, setAgentUrl] = useState(status?.localAgent.url || 'http://127.0.0.1:47821');
  const [agentToken, setAgentToken] = useState('');
  const [redirectDraft, setRedirectDraft] = useState('');
  const [brightnessTarget, setBrightnessTarget] = useState(75);
  const [docQuery, setDocQuery] = useState('');
  const [valEditorOpened, setValEditorOpened] = useState(false);
  const [valTextConfirmed, setValTextConfirmed] = useState(false);
  const [valPointerConfirmed, setValPointerConfirmed] = useState(false);
  const [valLastStatus, setValLastStatus] = useState<string | null>(null);

  const ydotoolSocket =
    typeof status?.localAgent.capabilities?.ydotool_socket === 'string'
      ? status.localAgent.capabilities.ydotool_socket
      : null;
  const ydotoolReady = Boolean(status?.localAgent.capabilities?.ydotool_socket_ready);
  const inputControlReady = Boolean(status?.localAgent.capabilities?.input_control_ready);

  const pendingApprovals = approvals.filter((a) => a.status === 'pending');

  const tabs: Array<{ id: PanelTab; label: string; badge?: number }> = [
    { id: 'tasks', label: 'Tasks & Approvals', badge: pendingApprovals.length || undefined },
    { id: 'bridge', label: 'Linux Bridge' },
    { id: 'capabilities', label: 'Capabilities' },
    { id: 'a11y', label: 'Accessibility' },
  ];

  return (
    <aside
      aria-label="Companion Tasks, Bridge, Capabilities, and Accessibility Controls"
      className="flex flex-col h-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden"
    >
      {/* Flat tab header */}
      <div
        role="tablist"
        aria-label="Companion panels"
        className="grid grid-cols-2 sm:grid-cols-4 border-b border-[var(--color-border)] bg-[var(--color-bg-secondary)]"
      >
        {tabs.map((t) => {
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              role="tab"
              type="button"
              aria-selected={active}
              onClick={() => setTab(t.id)}
              className={`relative px-2.5 py-2.5 text-xs font-medium text-center transition-colors cursor-pointer ${
                active
                  ? 'bg-[var(--color-surface)] text-[var(--color-text)] border-b-2 border-[var(--color-accent)]'
                  : 'text-[var(--color-text-secondary)] hover:text-[var(--color-text)]'
              }`}
            >
              <span>{t.label}</span>
              {t.badge ? (
                <span className="ml-1.5 inline-flex items-center justify-center rounded px-1.5 py-0.5 text-[10px] font-semibold bg-[var(--color-error)] text-white tabular-nums">
                  {t.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* Tab Body */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
        {/* TAB 1: TASKS & APPROVALS */}
        {tab === 'tasks' && (
          <>
            {/* Parameter-Bound Confirmation Queue */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--color-text-secondary)] flex items-center gap-1.5">
                  <ShieldCheck size={14} className="text-[var(--color-accent)]" aria-hidden="true" />
                  Action Confirmations
                </h3>
                <span className="text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                  {pendingApprovals.length} pending
                </span>
              </div>

              {pendingApprovals.length === 0 ? (
                <p className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5 text-xs text-[var(--color-text-secondary)]">
                  No actions awaiting confirmation. Medium- and high-risk desktop actions pause here with exact parameter hashes before running.
                </p>
              ) : (
                <div className="space-y-2">
                  {pendingApprovals.map((apr) => (
                    <div
                      key={apr.id}
                      className="rounded-md border border-[var(--color-warning)]/60 bg-[var(--color-bg-secondary)] p-2.5 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[var(--color-text)]">
                          {apr.label}
                        </span>
                        <span
                          className={`text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded ${
                            apr.riskLevel === 'high'
                              ? 'bg-[var(--color-error)]/15 text-[var(--color-error)]'
                              : 'bg-[var(--color-warning)]/15 text-[var(--color-warning)]'
                          }`}
                        >
                          {apr.riskLevel} risk
                        </span>
                      </div>
                      <p className="text-xs text-[var(--color-text-secondary)]">{apr.summary}</p>
                      <pre className="rounded bg-[var(--color-code-bg)] p-2 text-[11px] font-mono overflow-x-auto text-[var(--color-text)]">
                        {JSON.stringify(apr.args)}
                      </pre>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void onDecideApproval(apr.id, 'approve', apr.actionHash)}
                          className="inline-flex items-center gap-1 rounded bg-[var(--color-success)] px-2.5 py-1.5 text-xs font-semibold text-white hover:opacity-90 cursor-pointer"
                        >
                          <Check size={13} aria-hidden="true" />
                          Approve Once
                        </button>
                        <button
                          type="button"
                          onClick={() => void onDecideApproval(apr.id, 'reject', apr.actionHash)}
                          className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--color-text)] hover:bg-[var(--color-bg-tertiary)] cursor-pointer"
                        >
                          <X size={13} aria-hidden="true" />
                          Reject
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Structured Multi-Step Task Plan */}
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--color-text-secondary)] mb-2">
                Task Plan & Mid-Task Redirect
              </h3>

              {taskPlan ? (
                <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-3 space-y-2.5">
                  <div className="text-xs font-semibold text-[var(--color-text)]">{taskPlan.goal}</div>
                  <p className="text-xs text-[var(--color-text-secondary)]">{taskPlan.summary}</p>
                  {taskPlan.steps.length === 0 ? (
                    <p className="text-xs text-[var(--color-warning)]">
                      {taskPlan.warning || 'No executable steps generated.'}
                    </p>
                  ) : (
                    <ol className="space-y-2">
                      {taskPlan.steps.map((step, i) => (
                        <li
                          key={step.id}
                          className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] p-2 space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-medium text-[var(--color-text)]">
                              {i + 1}. {step.title}
                            </span>
                            <span className="font-mono text-[10px] text-[var(--color-text-secondary)]">
                              {step.tool} · {step.riskLevel}
                            </span>
                          </div>
                          <div className="text-[11px] text-[var(--color-text-secondary)]">
                            Verify: {step.verification}
                          </div>
                          <button
                            type="button"
                            onClick={() => void onRunPlannedStep(step)}
                            className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1 text-[11px] font-medium text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                          >
                            {step.requiresApproval ? 'Queue for Confirmation' : 'Run Step'}
                          </button>
                        </li>
                      ))}
                    </ol>
                  )}

                  {/* Mid-task redirect bar */}
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!redirectDraft.trim()) return;
                      void onRedirectPlan(redirectDraft.trim());
                      setRedirectDraft('');
                    }}
                    className="flex gap-1.5 pt-1"
                  >
                    <input
                      type="text"
                      value={redirectDraft}
                      onChange={(e) => setRedirectDraft(e.target.value)}
                      placeholder="Redirect task mid-way (e.g. open VS Code instead)..."
                      aria-label="Redirect current task plan"
                      className="flex-1 rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2 py-1 text-xs text-[var(--color-text)]"
                    />
                    <button
                      type="submit"
                      className="rounded bg-[var(--color-accent)] px-2.5 py-1 text-xs font-medium text-[var(--color-on-accent)] cursor-pointer"
                    >
                      Redirect
                    </button>
                  </form>
                </div>
              ) : (
                <p className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5 text-xs text-[var(--color-text-secondary)]">
                  Ask Ultron to plan a multi-step desktop workflow using the <strong>Plan Task</strong> button below the chat input.
                </p>
              )}
            </div>

            {/* Session Activity Log */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--color-text-secondary)]">
                  Session Activity (Secrets Redacted)
                </h3>
                {history.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void onClearHistory()}
                    className="inline-flex items-center gap-1 text-[11px] text-[var(--color-text-secondary)] hover:text-[var(--color-error)] cursor-pointer"
                  >
                    <Trash2 size={12} aria-hidden="true" />
                    Clear
                  </button>
                )}
              </div>
              <div className="space-y-1.5 max-h-52 overflow-y-auto">
                {history.length === 0 ? (
                  <p className="text-xs text-[var(--color-text-secondary)]">No session events recorded yet.</p>
                ) : (
                  history.slice(0, 18).map((item) => (
                    <div
                      key={item.id}
                      className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="flex items-center justify-between text-[10px] text-[var(--color-text-secondary)] tabular-nums">
                        <span className="uppercase font-semibold">{item.kind} · {item.status}</span>
                        <span>{new Date(item.ts).toLocaleTimeString()}</span>
                      </div>
                      <p className="mt-0.5 text-[var(--color-text)]">{item.summary}</p>
                    </div>
                  ))
                )}
              </div>
            </div>
          </>
        )}

        {/* TAB 2: LOCAL LINUX AGENT BRIDGE */}
        {tab === 'bridge' && (
          <div className="space-y-4">
            <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[var(--color-text)] flex items-center gap-1.5">
                  {status?.localAgent.connected ? (
                    <Plug size={14} className="text-[var(--color-success)]" aria-hidden="true" />
                  ) : (
                    <Unplug size={14} className="text-[var(--color-text-secondary)]" aria-hidden="true" />
                  )}
                  Local Linux Desktop Agent
                </span>
                <span className="text-[11px] font-medium text-[var(--color-text-secondary)]">
                  {status?.localAgent.connected ? 'Paired & Connected' : 'Disconnected (Browser-Only)'}
                </span>
              </div>
              <p className="text-xs text-[var(--color-text-secondary)]">
                Run <code className="font-mono">python3 local_agent/ultron_linux_agent.py</code> on your Linux host, then pair via loopback (<code className="font-mono">127.0.0.1</code> only) with its printed Bearer token.
              </p>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void onConnectAgent(agentUrl, agentToken);
                }}
                className="space-y-2 pt-1"
              >
                <label className="block text-[11px] font-medium text-[var(--color-text-secondary)]">
                  Loopback Agent URL
                  <input
                    type="url"
                    value={agentUrl}
                    onChange={(e) => setAgentUrl(e.target.value)}
                    placeholder="http://127.0.0.1:47821"
                    className="mt-1 w-full rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs font-mono text-[var(--color-text)]"
                  />
                </label>

                <label className="block text-[11px] font-medium text-[var(--color-text-secondary)]">
                  Session Pairing Token
                  <input
                    type="password"
                    value={agentToken}
                    onChange={(e) => setAgentToken(e.target.value)}
                    placeholder="Paste token printed by ultron_linux_agent.py"
                    autoComplete="off"
                    className="mt-1 w-full rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs font-mono text-[var(--color-text)]"
                  />
                </label>

                <div className="flex items-center gap-2">
                  <button
                    type="submit"
                    disabled={connectingAgent || !agentUrl.trim() || !agentToken.trim()}
                    className="rounded bg-[var(--color-accent)] px-3 py-1.5 text-xs font-medium text-[var(--color-on-accent)] disabled:opacity-45 cursor-pointer"
                  >
                    {connectingAgent ? 'Pairing...' : 'Pair Local Agent'}
                  </button>
                  {status?.localAgent.configured && (
                    <button
                      type="button"
                      onClick={() => void onDisconnectAgent()}
                      className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs text-[var(--color-text)] cursor-pointer"
                    >
                      Disconnect
                    </button>
                  )}
                </div>
              </form>

              {bridgeMessage && (
                <p className="text-xs text-[var(--color-text)] bg-[var(--color-surface)] border border-[var(--color-border)] rounded p-2">
                  {bridgeMessage}
                </p>
              )}

              {status?.localAgent.connected && (
                <div className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-2 text-[11px] space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--color-text-secondary)]">Input Control Ready:</span>
                    <strong className={inputControlReady ? 'text-[var(--color-success)]' : 'text-[var(--color-warning)]'}>
                      {inputControlReady ? 'Yes' : 'Missing backend'}
                    </strong>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--color-text-secondary)]">Wayland ydotool Socket:</span>
                    <strong className={ydotoolReady ? 'text-[var(--color-success)]' : 'text-[var(--color-warning)]'}>
                      {ydotoolReady ? 'Ready' : 'Unavailable'}
                    </strong>
                  </div>
                  {ydotoolSocket && (
                    <div className="font-mono text-[10px] text-[var(--color-text-secondary)] truncate" title={ydotoolSocket}>
                      {ydotoolSocket}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Allowlisted Host Desktop Controls */}
            <div className="space-y-2.5">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--color-text-secondary)]">
                Allowlisted Desktop Operations
              </h3>
              <p className="text-[11px] text-[var(--color-text-secondary)]">
                In Browser-Only Mode, clicking these tools reports honestly that the local Linux agent is required instead of faking success. Medium/High actions queue a confirmation first.
              </p>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => void onRunQuickTool('get_desktop_status', {}, 'Inspect Linux desktop session and tool readiness')}
                  className="flex items-center gap-1.5 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-2 text-xs text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                >
                  <Cpu size={14} aria-hidden="true" />
                  Desktop Status
                </button>
                <button
                  type="button"
                  onClick={() => void onRunQuickTool('read_ocr', { lang: 'eng+tam' }, 'Read active screen text via Tesseract OCR (eng+tam)')}
                  className="flex items-center gap-1.5 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-2 text-xs text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                >
                  <FileSearch size={14} aria-hidden="true" />
                  OCR Screen (EN+TA)
                </button>
                <button
                  type="button"
                  onClick={() => void onRunQuickTool('inspect_accessibility_tree', { maxItems: 40 }, 'Inspect GNOME AT-SPI accessibility tree')}
                  className="flex items-center gap-1.5 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-2 text-xs text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                >
                  <Accessibility size={14} aria-hidden="true" />
                  Inspect AT-SPI
                </button>
                <button
                  type="button"
                  onClick={() => void onRunQuickTool('read_clipboard', {}, 'Read host desktop clipboard')}
                  className="flex items-center gap-1.5 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-2 text-xs text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                >
                  <Clipboard size={14} aria-hidden="true" />
                  Read Clipboard
                </button>
                <button
                  type="button"
                  onClick={() => void onRunQuickTool('control_media', { action: 'play-pause' }, 'Toggle desktop media play/pause')}
                  className="flex items-center gap-1.5 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-2 text-xs text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                >
                  <Volume2 size={14} aria-hidden="true" />
                  Media Play/Pause
                </button>
                <button
                  type="button"
                  onClick={() => void onRunQuickTool('scroll_screen', { direction: 'down', amount: 3 }, 'Scroll active window down')}
                  className="flex items-center gap-1.5 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-2 text-xs text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                >
                  <Sliders size={14} aria-hidden="true" />
                  Scroll Down
                </button>
                <button
                  type="button"
                  onClick={() => void onRunQuickTool('move_mouse', { position: 'center', label: 'screen center' }, 'Move mouse pointer to center of screen')}
                  className="flex items-center gap-1.5 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-2 text-xs text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                >
                  <MousePointerClick size={14} aria-hidden="true" />
                  Move to Center
                </button>
                <button
                  type="button"
                  onClick={() => void onRunQuickTool('click_element', { atCurrentPointer: true, target: 'current pointer' }, 'Left-click at current pointer position')}
                  className="flex items-center gap-1.5 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-2 text-xs text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                >
                  <MousePointerClick size={14} aria-hidden="true" />
                  Left Click Here
                </button>
              </div>

              {/* Safe Physical Host Validation Workflow (Explicit User Confirmation Required) */}
              <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5 space-y-2 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--color-text)] flex items-center gap-1.5">
                    <Keyboard size={13} className="text-[var(--color-accent)]" aria-hidden="true" />
                    Safe Physical Validation
                  </span>
                  <span className="text-[10px] font-medium text-[var(--color-warning)]">
                    {valTextConfirmed && valPointerConfirmed ? 'Confirmed by you' : 'Pending your confirmation'}
                  </span>
                </div>
                <p className="text-[var(--color-text-secondary)]">
                  Never marked complete until you physically confirm the result on your Ubuntu GNOME Wayland desktop.
                </p>

                <label className="flex items-start gap-2 cursor-pointer text-[var(--color-text)]">
                  <input
                    type="checkbox"
                    checked={valEditorOpened}
                    onChange={(e) => setValEditorOpened(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 accent-[var(--color-accent)]"
                  />
                  <span>1. Open and focus a blank text editor (e.g. Text Editor / <code className="font-mono">gnome-text-editor</code> or <code className="font-mono">gedit</code>).</span>
                </label>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const cmd = 'Type ULTRON REAL DESKTOP TEST.';
                      setValLastStatus('Dispatched typing command — check your text editor and live stream.');
                      if (onRunVoiceCommand) {
                        void onRunVoiceCommand(cmd);
                      } else {
                        void onRunQuickTool('type_text', { text: 'ULTRON REAL DESKTOP TEST' }, cmd);
                      }
                    }}
                    className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[11px] font-medium text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                  >
                    2. Type Test Phrase
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const cmd = 'Move the mouse to the center.';
                      setValLastStatus('Dispatched center mouse move — verify pointer moved.');
                      if (onRunVoiceCommand) {
                        void onRunVoiceCommand(cmd);
                      } else {
                        void onRunQuickTool('move_mouse', { position: 'center', label: 'screen center' }, cmd);
                      }
                    }}
                    className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[11px] font-medium text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                  >
                    5a. Move Mouse Center
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const cmd = 'Click here.';
                      setValLastStatus('Dispatched left-click at current pointer — verify click target.');
                      if (onRunVoiceCommand) {
                        void onRunVoiceCommand(cmd);
                      } else {
                        void onRunQuickTool('click_element', { atCurrentPointer: true, target: 'current pointer' }, cmd);
                      }
                    }}
                    className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[11px] font-medium text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                  >
                    5b. Click Here
                  </button>
                </div>

                {valLastStatus && (
                  <p className="text-[10px] text-[var(--color-text-secondary)]">{valLastStatus}</p>
                )}

                <label className="flex items-start gap-2 cursor-pointer text-[var(--color-text)]">
                  <input
                    type="checkbox"
                    checked={valTextConfirmed}
                    onChange={(e) => setValTextConfirmed(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 accent-[var(--color-success)]"
                  />
                  <span>3–4. Confirm <code className="font-mono">ULTRON REAL DESKTOP TEST</code> visibly appeared in the editor.</span>
                </label>

                <label className="flex items-start gap-2 cursor-pointer text-[var(--color-text)]">
                  <input
                    type="checkbox"
                    checked={valPointerConfirmed}
                    onChange={(e) => setValPointerConfirmed(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 accent-[var(--color-success)]"
                  />
                  <span>6. Confirm mouse moved to center and clicked where expected.</span>
                </label>
              </div>

              {/* Brightness control */}
              <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5 space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 font-medium text-[var(--color-text)]">
                    <Sun size={14} aria-hidden="true" />
                    Display Brightness ({brightnessTarget}%)
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      void onRunQuickTool(
                        'set_brightness',
                        { level: brightnessTarget },
                        `Set Linux display brightness to ${brightnessTarget}%`,
                      )
                    }
                    className="rounded bg-[var(--color-surface)] border border-[var(--color-border)] px-2 py-1 text-[11px] font-medium text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
                  >
                    Apply
                  </button>
                </div>
                <input
                  type="range"
                  min={10}
                  max={100}
                  step={5}
                  value={brightnessTarget}
                  onChange={(e) => setBrightnessTarget(Number(e.target.value))}
                  aria-label="Target display brightness percentage"
                  className="w-full accent-[var(--color-accent)] cursor-pointer"
                />
              </div>

              {/* Recent documents */}
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={docQuery}
                  onChange={(e) => setDocQuery(e.target.value)}
                  placeholder="Find recent document by filename..."
                  aria-label="Search recent Linux documents"
                  className="flex-1 rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs text-[var(--color-text)]"
                />
                <button
                  type="button"
                  onClick={() =>
                    void onRunQuickTool(
                      'find_recent_documents',
                      { query: docQuery.trim(), limit: 10 },
                      `Find recent documents matching "${docQuery.trim() || '*'}"`,
                    )
                  }
                  className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-1.5 text-xs font-medium text-[var(--color-text)] cursor-pointer"
                >
                  Find Docs
                </button>
              </div>

              {/* High-risk lock screen */}
              <button
                type="button"
                onClick={() => void onRunQuickTool('lock_screen', {}, 'Lock Linux desktop session immediately')}
                className="w-full flex items-center justify-center gap-1.5 rounded border border-[var(--color-error)]/40 bg-[var(--color-error)]/10 px-3 py-2 text-xs font-medium text-[var(--color-error)] hover:bg-[var(--color-error)]/15 cursor-pointer"
              >
                <Lock size={14} aria-hidden="true" />
                Lock Desktop Screen (Requires Confirmation)
              </button>
            </div>
          </div>
        )}

        {/* TAB 3: CAPABILITY MATRIX & OFFLINE STATUS */}
        {tab === 'capabilities' && (
          <div className="space-y-3">
            <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-3 text-xs space-y-1.5">
              <div className="font-semibold text-[var(--color-text)] flex items-center gap-1.5">
                <Cpu size={14} className="text-[var(--color-accent)]" aria-hidden="true" />
                Live Runtime Diagnostics
              </div>
              <div className="grid grid-cols-2 gap-2 pt-1 text-[11px]">
                <div>
                  <span className="text-[var(--color-text-secondary)]">Gemini Server:</span>{' '}
                  <strong className="text-[var(--color-text)]">
                    {status?.gemini.configured ? 'Configured' : 'Key Not Set'}
                  </strong>
                </div>
                <div>
                  <span className="text-[var(--color-text-secondary)]">Offline Ollama:</span>{' '}
                  <strong className="text-[var(--color-text)]">
                    {status?.ollama.reachable ? `Online (${status.ollama.models.length})` : 'Not Reachable'}
                  </strong>
                </div>
                <div>
                  <span className="text-[var(--color-text-secondary)]">Local Linux Agent:</span>{' '}
                  <strong className="text-[var(--color-text)]">
                    {status?.localAgent.connected ? 'Connected' : 'Browser-Only'}
                  </strong>
                </div>
                <div>
                  <span className="text-[var(--color-text-secondary)]">Interrupt Gen:</span>{' '}
                  <strong className="font-mono tabular-nums text-[var(--color-text)]">
                    #{status?.interruptGeneration ?? 0}
                  </strong>
                </div>
              </div>
            </div>

            <div className="space-y-2">
              {matrix.map((row) => (
                <div
                  key={row.capability}
                  className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5 text-xs space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[var(--color-text)]">{row.capability}</span>
                    <span className="text-[10px] font-mono uppercase text-[var(--color-text-secondary)]">
                      {row.status.replace(/_/g, ' ')}
                    </span>
                  </div>
                  <p className="text-[11px] text-[var(--color-text-secondary)]">
                    <strong>Browser-only:</strong> {row.browserOnly}
                  </p>
                  <p className="text-[11px] text-[var(--color-text-secondary)]">
                    <strong>With Linux Agent:</strong> {row.withLocalAgent}
                  </p>
                  <p className="text-[11px] text-[var(--color-text-secondary)]">
                    <strong>Offline Ollama:</strong> {row.offlineOllama}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* TAB 4: ACCESSIBILITY & PRIVACY */}
        {tab === 'a11y' && (
          <div className="space-y-3 text-xs">
            <div className="flex items-center gap-1.5 font-semibold text-[var(--color-text)]">
              <Sliders size={14} className="text-[var(--color-accent)]" aria-hidden="true" />
              Accessibility-First Controls
            </div>

            <label className="block space-y-1">
              <span className="font-medium text-[var(--color-text)]">Text Size Scale</span>
              <select
                aria-label="Text Size Scale"
                value={a11y.fontSizeScale}
                onChange={(e) => onUpdateA11y({ fontSizeScale: e.target.value as FontSizeScale })}
                className="w-full rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs text-[var(--color-text)]"
              >
                <option value="normal">Standard (100%)</option>
                <option value="large">Large (112.5%)</option>
                <option value="xlarge">Extra Large (125%)</option>
              </select>
            </label>

            <label className="flex items-center justify-between gap-2 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-3 py-2 cursor-pointer">
              <span className="font-medium text-[var(--color-text)]">High-Contrast Mode (WCAG AAA)</span>
              <input
                type="checkbox"
                checked={a11y.highContrast}
                onChange={(e) => onUpdateA11y({ highContrast: e.target.checked })}
                className="h-4 w-4 accent-[var(--color-accent)]"
              />
            </label>

            <label className="flex items-center justify-between gap-2 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-3 py-2 cursor-pointer">
              <span className="font-medium text-[var(--color-text)]">Large Motor-Friendly Controls</span>
              <input
                type="checkbox"
                checked={a11y.largeControls}
                onChange={(e) => onUpdateA11y({ largeControls: e.target.checked })}
                className="h-4 w-4 accent-[var(--color-accent)]"
              />
            </label>

            <label className="flex items-center justify-between gap-2 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-3 py-2 cursor-pointer">
              <span className="font-medium text-[var(--color-text)]">Reduced Motion</span>
              <input
                type="checkbox"
                checked={a11y.reducedMotion}
                onChange={(e) => onUpdateA11y({ reducedMotion: e.target.checked })}
                className="h-4 w-4 accent-[var(--color-accent)]"
              />
            </label>

            <label className="flex items-center justify-between gap-2 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-3 py-2 cursor-pointer">
              <span className="font-medium text-[var(--color-text)]">Switch-Access Focus Ring</span>
              <input
                type="checkbox"
                checked={a11y.switchAccess}
                onChange={(e) => onUpdateA11y({ switchAccess: e.target.checked })}
                className="h-4 w-4 accent-[var(--color-accent)]"
              />
            </label>

            <label className="flex items-center justify-between gap-2 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-3 py-2 cursor-pointer">
              <span className="font-medium text-[var(--color-text)]">Visual Assistance Overlay</span>
              <input
                type="checkbox"
                checked={a11y.overlayEnabled}
                onChange={(e) => onUpdateA11y({ overlayEnabled: e.target.checked })}
                className="h-4 w-4 accent-[var(--color-accent)]"
              />
            </label>

            <label className="block space-y-1">
              <span className="font-medium text-[var(--color-text)]">Overlay HUD Position</span>
              <select
                aria-label="Overlay HUD Position"
                value={a11y.overlayPosition}
                onChange={(e) => onUpdateA11y({ overlayPosition: e.target.value as OverlayPosition })}
                className="w-full rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs text-[var(--color-text)]"
              >
                <option value="top-right">Top Right</option>
                <option value="top-left">Top Left</option>
                <option value="bottom-right">Bottom Right</option>
                <option value="bottom-left">Bottom Left</option>
              </select>
            </label>

            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5 space-y-1 text-[11px] text-[var(--color-text-secondary)]">
              <div className="font-semibold text-[var(--color-text)]">Privacy Safeguards</div>
              <p>Screenshots and OCR frames are ephemeral in memory only and never saved to disk.</p>
              <p>Screen and clipboard text are wrapped as untrusted data to block prompt injection.</p>
              <p>API keys and tokens are redacted from all logs and never exposed in the UI.</p>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
