import { useCallback, useEffect, useState } from 'react';
import {
  Brain,
  Code2,
  Download,
  ExternalLink,
  GitBranch,
  Globe,
  History,
  Play,
  RefreshCw,
  RotateCcw,
  Shield,
  Trash2,
  UserCheck,
} from 'lucide-react';
import {
  analyzeDevCode,
  applyDevPatch,
  clearAllMemory,
  deleteConversation,
  deleteMemoryEntry,
  exportUserMemory,
  fetchAuditLog,
  fetchAuthStatus,
  fetchConversations,
  fetchDevBackups,
  fetchDevFiles,
  fetchDevStatus,
  fetchMemoryList,
  fetchMemoryStats,
  isSafeExternalUrl,
  loginAccount,
  logoutAccount,
  previewDevPatch,
  readDevFile,
  rollbackDevBackup,
  runDevCheck,
  runWebResearch,
  setupAdminAccount,
  storeMemoryEntry,
  updateMemoryPreferences,
  type AuditLogEntry,
  type AuthStatusResponse,
  type ConversationSummary,
  type DevBackupItem,
  type DevCheckResult,
  type MemoryCategory,
  type MemoryItem,
  type MemoryStats,
  type RepoStatusResponse,
  type WebResearchResponse,
} from '../../lib/workspaceApi';

type SuiteTab = 'memory' | 'developer' | 'research' | 'account';

interface WorkspaceSuitePanelProps {
  language: string;
}

export function WorkspaceSuitePanel({ language }: WorkspaceSuitePanelProps) {
  const [tab, setTab] = useState<SuiteTab>('memory');

  // Memory & privacy state
  const [memStats, setMemStats] = useState<MemoryStats | null>(null);
  const [memItems, setMemItems] = useState<MemoryItem[]>([]);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [memCategory, setMemCategory] = useState<string>('all');
  const [memDraft, setMemDraft] = useState('');
  const [memSaveCategory, setMemSaveCategory] = useState<MemoryCategory>('projects');
  const [memNotice, setMemNotice] = useState<string | null>(null);

  // Developer mode state
  const [repoStatus, setRepoStatus] = useState<RepoStatusResponse | null>(null);
  const [devFiles, setDevFiles] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<string>('');
  const [fileContent, setFileContent] = useState<string>('');
  const [editedContent, setEditedContent] = useState<string>('');
  const [fileSha, setFileSha] = useState<string>('');
  const [diffPreview, setDiffPreview] = useState<string>('');
  const [patchApproved, setPatchApproved] = useState(false);
  const [devQuestion, setDevQuestion] = useState('');
  const [devAnalysis, setDevAnalysis] = useState<string>('');
  const [checkResult, setCheckResult] = useState<DevCheckResult | null>(null);
  const [backups, setBackups] = useState<DevBackupItem[]>([]);
  const [devBusy, setDevBusy] = useState(false);
  const [devNotice, setDevNotice] = useState<string | null>(null);

  // Web research state
  const [researchQuery, setResearchQuery] = useState('');
  const [researchBusy, setResearchBusy] = useState(false);
  const [researchResult, setResearchResult] = useState<WebResearchResponse | null>(null);
  const [researchError, setResearchError] = useState<string | null>(null);

  // Auth & audit state
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [authUsername, setAuthUsername] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authDisplay, setAuthDisplay] = useState('');
  const [authPasscode, setAuthPasscode] = useState('');
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [auditEntries, setAuditEntries] = useState<AuditLogEntry[]>([]);

  const refreshMemory = useCallback(async () => {
    try {
      const [s, l, c] = await Promise.all([
        fetchMemoryStats(),
        fetchMemoryList(memCategory),
        fetchConversations(),
      ]);
      setMemStats(s);
      setMemItems(l.entries);
      setConversations(c.conversations);
    } catch (err) {
      setMemNotice(err instanceof Error ? err.message : 'Unable to load memory.');
    }
  }, [memCategory]);

  const refreshDeveloper = useCallback(async () => {
    try {
      const [statusRes, filesRes, backupsRes] = await Promise.all([
        fetchDevStatus(),
        fetchDevFiles('.'),
        fetchDevBackups(),
      ]);
      setRepoStatus(statusRes);
      setDevFiles(filesRes.files ?? []);
      setBackups(backupsRes.backups ?? []);
    } catch (err) {
      setDevNotice(err instanceof Error ? err.message : 'Unable to load workspace status.');
    }
  }, []);

  const refreshAuthAndAudit = useCallback(async () => {
    try {
      const [a, aud] = await Promise.all([fetchAuthStatus(), fetchAuditLog(40)]);
      setAuthStatus(a);
      setAuditEntries(aud.entries);
    } catch (err) {
      setAuthNotice(err instanceof Error ? err.message : 'Unable to load auth/audit status.');
    }
  }, []);

  useEffect(() => {
    if (tab === 'memory') void refreshMemory();
    if (tab === 'developer') void refreshDeveloper();
    if (tab === 'account') void refreshAuthAndAudit();
  }, [tab, refreshMemory, refreshDeveloper, refreshAuthAndAudit]);

  const handleSaveMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memDraft.trim()) return;
    setMemNotice(null);
    try {
      await storeMemoryEntry(memDraft.trim(), memSaveCategory);
      setMemDraft('');
      setMemNotice('Saved to your private, user-isolated memory store.');
      await refreshMemory();
    } catch (err) {
      setMemNotice(err instanceof Error ? err.message : 'Could not save memory.');
    }
  };

  const handleExportMemory = async () => {
    try {
      const archive = await exportUserMemory();
      const blob = new Blob([JSON.stringify(archive, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ultron-memory-export-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setMemNotice('Exported your memory archive as JSON.');
    } catch (err) {
      setMemNotice(err instanceof Error ? err.message : 'Export failed.');
    }
  };

  const handleOpenFile = async (relPath: string) => {
    setDevBusy(true);
    setDevNotice(null);
    setDiffPreview('');
    setPatchApproved(false);
    try {
      const res = await readDevFile(relPath);
      setSelectedFile(res.path);
      setFileContent(res.content);
      setEditedContent(res.content);
      setFileSha(res.sha256);
    } catch (err) {
      setDevNotice(err instanceof Error ? err.message : 'Could not read file.');
    } finally {
      setDevBusy(false);
    }
  };

  const handlePreviewPatch = async () => {
    if (!selectedFile) return;
    setDevNotice(null);
    try {
      const res = await previewDevPatch(selectedFile, editedContent);
      setDiffPreview(res.diff);
      setFileSha(res.currentSha256);
      setPatchApproved(false);
    } catch (err) {
      setDevNotice(err instanceof Error ? err.message : 'Diff preview failed.');
    }
  };

  const handleApplyPatch = async () => {
    if (!selectedFile || !patchApproved) return;
    setDevBusy(true);
    setDevNotice(null);
    try {
      const res = await applyDevPatch(selectedFile, editedContent, fileSha);
      setDevNotice(`Patch applied to ${res.path} with rollback backup ${res.backupId}.`);
      setFileContent(editedContent);
      setDiffPreview('');
      setPatchApproved(false);
      await refreshDeveloper();
    } catch (err) {
      setDevNotice(err instanceof Error ? err.message : 'Apply patch failed.');
    } finally {
      setDevBusy(false);
    }
  };

  const handleAnalyzeCode = async () => {
    setDevBusy(true);
    setDevAnalysis('');
    try {
      const res = await analyzeDevCode({
        question: devQuestion || 'Explain the structure and flag any potential bugs or security issues.',
        path: selectedFile || undefined,
        language,
      });
      setDevAnalysis(res.analysis);
    } catch (err) {
      setDevAnalysis(err instanceof Error ? err.message : 'Code analysis failed.');
    } finally {
      setDevBusy(false);
    }
  };

  const handleRunCheck = async (check: 'lint' | 'build' | 'test_server' | 'test_frontend' | 'test_python') => {
    setDevBusy(true);
    setCheckResult(null);
    try {
      const res = await runDevCheck(check);
      setCheckResult(res);
    } catch (err) {
      setDevNotice(err instanceof Error ? err.message : 'Check execution failed.');
    } finally {
      setDevBusy(false);
    }
  };

  const handleResearchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!researchQuery.trim()) return;
    setResearchBusy(true);
    setResearchError(null);
    try {
      const res = await runWebResearch(researchQuery.trim(), language);
      setResearchResult(res);
    } catch (err) {
      setResearchError(err instanceof Error ? err.message : 'Web research failed.');
    } finally {
      setResearchBusy(false);
    }
  };

  const handleAuthAction = async (mode: 'setup' | 'login') => {
    setAuthNotice(null);
    try {
      if (mode === 'setup') {
        await setupAdminAccount({
          username: authUsername,
          password: authPassword,
          displayName: authDisplay || undefined,
          passcode: authPasscode || undefined,
        });
        setAuthNotice('Initial admin account created. Session token held strictly in memory.');
      } else {
        await loginAccount({ username: authUsername, password: authPassword });
        setAuthNotice('Signed in. Your memory and audit scope are now isolated to this account.');
      }
      setAuthPassword('');
      setAuthPasscode('');
      await Promise.all([refreshAuthAndAudit(), refreshMemory()]);
    } catch (err) {
      setAuthNotice(err instanceof Error ? err.message : 'Authentication failed.');
    }
  };

  const tabs: Array<{ id: SuiteTab; label: string; icon: typeof Brain }> = [
    { id: 'memory', label: 'Memory & Privacy', icon: Brain },
    { id: 'developer', label: 'Developer Mode', icon: Code2 },
    { id: 'research', label: 'Web Research', icon: Globe },
    { id: 'account', label: 'Account & Audit', icon: Shield },
  ];

  return (
    <section
      aria-label="Workspace Memory, Developer Mode, Web Research, and Security Audit"
      className="mx-3 mb-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden"
    >
      <div
        role="tablist"
        aria-label="Ultron workspace suite"
        className="flex flex-wrap border-b border-[var(--color-border)] bg-[var(--color-bg-secondary)]"
      >
        {tabs.map(({ id, label, icon: Icon }) => {
          const active = tab === id;
          return (
            <button
              key={id}
              role="tab"
              type="button"
              aria-selected={active}
              onClick={() => setTab(id)}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2.5 text-xs font-medium cursor-pointer transition-colors ${
                active
                  ? 'bg-[var(--color-surface)] text-[var(--color-text)] border-b-2 border-[var(--color-accent)]'
                  : 'text-[var(--color-text-secondary)] hover:text-[var(--color-text)]'
              }`}
            >
              <Icon size={14} aria-hidden="true" />
              {label}
            </button>
          );
        })}
      </div>

      {/* MEMORY & PRIVACY TAB */}
      {tab === 'memory' && (
        <div className="p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">Persistent User-Isolated Memory</h2>
              <p className="text-xs text-[var(--color-text-secondary)]">
                Backend: {memStats?.backend ?? 'loading...'} · {memStats?.entries ?? 0} entries ·{' '}
                {memStats?.conversations ?? 0} conversations · Passwords, API keys, and sensitive content are rejected automatically.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleExportMemory()}
                className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-1.5 text-xs cursor-pointer"
              >
                <Download size={13} aria-hidden="true" /> Export JSON
              </button>
              <button
                type="button"
                onClick={async () => {
                  await clearAllMemory();
                  setMemNotice('Cleared all memories and conversations for your user scope.');
                  void refreshMemory();
                }}
                className="inline-flex items-center gap-1 rounded border border-[var(--color-error)]/50 bg-[var(--color-error)]/10 px-2.5 py-1.5 text-xs text-[var(--color-error)] cursor-pointer"
              >
                <Trash2 size={13} aria-hidden="true" /> Clear All
              </button>
            </div>
          </div>

          <form onSubmit={handleSaveMemory} className="flex flex-wrap items-center gap-2">
            <select
              value={memSaveCategory}
              onChange={(e) => setMemSaveCategory(e.target.value as MemoryCategory)}
              aria-label="Memory category"
              className="rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2 py-1.5 text-xs"
            >
              <option value="projects">Projects</option>
              <option value="preferences">Preferences</option>
              <option value="language">Language</option>
              <option value="task_history">Task History</option>
            </select>
            <input
              type="text"
              value={memDraft}
              onChange={(e) => setMemDraft(e.target.value)}
              placeholder="Save a preference, project note, or workflow reminder..."
              className="flex-1 min-w-[200px] rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-3 py-1.5 text-xs"
            />
            <button
              type="submit"
              disabled={!memDraft.trim()}
              className="rounded bg-[var(--color-accent)] px-3 py-1.5 text-xs font-medium text-[var(--color-on-accent)] disabled:opacity-45 cursor-pointer"
            >
              Save Memory
            </button>
          </form>

          {memStats && (
            <div className="flex flex-wrap items-center gap-4 text-xs">
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={memStats.preferences.storeConversations !== false}
                  onChange={async (e) => {
                    await updateMemoryPreferences({ storeConversations: e.target.checked });
                    void refreshMemory();
                  }}
                />
                Save conversation history
              </label>
              <select
                value={memCategory}
                onChange={(e) => setMemCategory(e.target.value)}
                aria-label="Filter memories by category"
                className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1 text-xs"
              >
                <option value="all">All categories</option>
                <option value="projects">Projects</option>
                <option value="preferences">Preferences</option>
                <option value="language">Language</option>
                <option value="task_history">Task History</option>
              </select>
              {memStats.frequentApps.length > 0 && (
                <span className="text-[var(--color-text-secondary)]">
                  Frequent apps: {memStats.frequentApps.slice(0, 4).map((a) => `${a.app} (${a.count})`).join(', ')}
                </span>
              )}
            </div>
          )}

          {memNotice && (
            <p className="text-xs text-[var(--color-accent)] break-words">{memNotice}</p>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="space-y-2 max-h-60 overflow-y-auto">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--color-text-secondary)]">
                Stored Memories ({memItems.length})
              </h3>
              {memItems.length === 0 ? (
                <p className="text-xs text-[var(--color-text-tertiary)]">No entries stored in this category.</p>
              ) : (
                memItems.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-start justify-between gap-2 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="text-[10px] font-semibold uppercase text-[var(--color-accent)]">
                        {item.category}
                      </span>
                      <p className="mt-0.5 break-words whitespace-pre-wrap">{item.content}</p>
                    </div>
                    <button
                      type="button"
                      aria-label={`Delete memory ${item.id}`}
                      onClick={async () => {
                        await deleteMemoryEntry(item.id);
                        void refreshMemory();
                      }}
                      className="text-[var(--color-text-tertiary)] hover:text-[var(--color-error)] cursor-pointer p-1"
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="space-y-2 max-h-60 overflow-y-auto">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--color-text-secondary)] inline-flex items-center gap-1">
                <History size={12} aria-hidden="true" /> Conversation History ({conversations.length})
              </h3>
              {conversations.length === 0 ? (
                <p className="text-xs text-[var(--color-text-tertiary)]">No saved conversations yet.</p>
              ) : (
                conversations.map((conv) => (
                  <div
                    key={conv.id}
                    className="flex items-start justify-between gap-2 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="font-medium break-words">{conv.title}</p>
                      <p className="text-[10px] text-[var(--color-text-tertiary)]">
                        {conv.language} · {new Date(conv.updatedAt).toLocaleString()}
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-label={`Delete conversation ${conv.title}`}
                      onClick={async () => {
                        await deleteConversation(conv.id);
                        void refreshMemory();
                      }}
                      className="text-[var(--color-text-tertiary)] hover:text-[var(--color-error)] cursor-pointer p-1"
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* DEVELOPER MODE TAB */}
      {tab === 'developer' && (
        <div className="p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold inline-flex items-center gap-1.5">
                <GitBranch size={14} aria-hidden="true" />
                Sandboxed Developer Mode
              </h2>
              <p className="text-xs text-[var(--color-text-secondary)]">
                {repoStatus?.isGitRepo
                  ? `Branch: ${repoStatus.branch} · ${repoStatus.changes.length} change(s)`
                  : repoStatus?.note || 'Workspace ready'}
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(['lint', 'build', 'test_server', 'test_frontend', 'test_python'] as const).map((chk) => (
                <button
                  key={chk}
                  type="button"
                  disabled={devBusy}
                  onClick={() => void handleRunCheck(chk)}
                  className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1 text-[11px] font-medium hover:border-[var(--color-accent)] disabled:opacity-45 cursor-pointer"
                >
                  <Play size={11} aria-hidden="true" /> {chk}
                </button>
              ))}
              <button
                type="button"
                onClick={() => void refreshDeveloper()}
                aria-label="Refresh workspace status"
                className="rounded border border-[var(--color-border)] p-1.5 cursor-pointer"
              >
                <RefreshCw size={12} aria-hidden="true" />
              </button>
            </div>
          </div>

          {devNotice && <p className="text-xs text-[var(--color-accent)] break-words">{devNotice}</p>}

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2 max-h-64 overflow-y-auto space-y-1">
              <div className="text-[11px] font-semibold text-[var(--color-text-secondary)] px-1">
                Workspace Files ({devFiles.length})
              </div>
              {devFiles.map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => void handleOpenFile(f)}
                  className={`block w-full text-left px-2 py-1 rounded text-[11px] font-mono truncate cursor-pointer ${
                    selectedFile === f
                      ? 'bg-[var(--color-accent)] text-[var(--color-on-accent)]'
                      : 'hover:bg-[var(--color-surface)]'
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>

            <div className="lg:col-span-2 space-y-2">
              {selectedFile ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-mono font-semibold break-all">{selectedFile}</span>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handlePreviewPatch()}
                        className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-1 text-xs cursor-pointer"
                      >
                        Preview Diff
                      </button>
                      <button
                        type="button"
                        disabled={!patchApproved || editedContent === fileContent || devBusy}
                        onClick={() => void handleApplyPatch()}
                        className="rounded bg-[var(--color-accent)] px-2.5 py-1 text-xs text-[var(--color-on-accent)] disabled:opacity-45 cursor-pointer"
                      >
                        Apply w/ Backup
                      </button>
                    </div>
                  </div>
                  <textarea
                    value={editedContent}
                    onChange={(e) => {
                      setEditedContent(e.target.value);
                      setPatchApproved(false);
                    }}
                    aria-label={`Editor for ${selectedFile}`}
                    className="w-full h-40 rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] p-2 font-mono text-[11px]"
                  />
                  {diffPreview && (
                    <div className="space-y-1.5">
                      <pre className="max-h-36 overflow-auto rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2 text-[11px] font-mono whitespace-pre-wrap break-words">
                        {diffPreview}
                      </pre>
                      <label className="inline-flex items-center gap-1.5 text-xs cursor-pointer">
                        <input
                          type="checkbox"
                          checked={patchApproved}
                          onChange={(e) => setPatchApproved(e.target.checked)}
                        />
                        I reviewed this diff and approve writing it (backup saved for rollback).
                      </label>
                    </div>
                  )}
                </>
              ) : (
                <p className="text-xs text-[var(--color-text-secondary)]">
                  Select a file on the left to inspect safely, preview a reviewable diff, or run AI analysis. Secrets (.env, keys, pairing configs) are blocked by policy.
                </p>
              )}

              <div className="flex flex-wrap gap-2">
                <input
                  type="text"
                  value={devQuestion}
                  onChange={(e) => setDevQuestion(e.target.value)}
                  placeholder="Ask about this file or error..."
                  className="flex-1 min-w-[180px] rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs"
                />
                <button
                  type="button"
                  disabled={devBusy}
                  onClick={() => void handleAnalyzeCode()}
                  className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-3 py-1.5 text-xs font-medium cursor-pointer"
                >
                  Analyze Code
                </button>
              </div>
              {devAnalysis && (
                <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5 text-xs whitespace-pre-wrap break-words">
                  {devAnalysis}
                </div>
              )}
              {checkResult && (
                <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5 text-xs space-y-1">
                  <div className="font-semibold">
                    Check `{checkResult.check}`: {checkResult.ok ? 'PASS' : `FAIL (exit ${checkResult.exitCode})`} · {checkResult.durationMs}ms
                  </div>
                  <pre className="max-h-36 overflow-auto font-mono text-[11px] whitespace-pre-wrap break-words">
                    {checkResult.output || '(no output)'}
                  </pre>
                </div>
              )}
              {backups.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] font-semibold text-[var(--color-text-secondary)]">
                    Rollback Backups
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {backups.slice(0, 6).map((b) => (
                      <button
                        key={b.backupId}
                        type="button"
                        onClick={async () => {
                          const res = await rollbackDevBackup(b.backupId);
                          setDevNotice(`Rolled back ${res.path}.`);
                          void refreshDeveloper();
                        }}
                        className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1 text-[11px] cursor-pointer"
                      >
                        <RotateCcw size={11} aria-hidden="true" /> {b.relativePath}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* WEB RESEARCH TAB */}
      {tab === 'research' && (
        <div className="p-4 space-y-3">
          <div>
            <h2 className="text-sm font-semibold">Grounded Web Research</h2>
            <p className="text-xs text-[var(--color-text-secondary)]">
              Uses server-side Gemini Google Search grounding. Returns only verified citations — never fabricated links.
            </p>
          </div>
          <form onSubmit={handleResearchSubmit} className="flex flex-wrap gap-2">
            <input
              type="text"
              value={researchQuery}
              onChange={(e) => setResearchQuery(e.target.value)}
              placeholder="Ask about recent news, docs, versions, or live facts..."
              className="flex-1 min-w-[220px] rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-3 py-2 text-xs"
            />
            <button
              type="submit"
              disabled={!researchQuery.trim() || researchBusy}
              className="rounded bg-[var(--color-accent)] px-4 py-2 text-xs font-semibold text-[var(--color-on-accent)] disabled:opacity-45 cursor-pointer"
            >
              {researchBusy ? 'Searching...' : 'Search Web'}
            </button>
          </form>
          {researchError && <p className="text-xs text-[var(--color-error)]">{researchError}</p>}
          {researchResult && (
            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-3 space-y-2 text-xs">
              <div className="flex items-center justify-between text-[11px] text-[var(--color-text-secondary)]">
                <span>Provider: {researchResult.source}</span>
                <span>{researchResult.sources.length} cited source(s)</span>
              </div>
              <div className="whitespace-pre-wrap break-words leading-relaxed">{researchResult.answer}</div>
              {researchResult.sources.length > 0 && (
                <ul className="pt-2 border-t border-[var(--color-border)] space-y-1">
                  {researchResult.sources.filter((s) => isSafeExternalUrl(s.url)).map((s) => (
                    <li key={s.url}>
                      <a
                        href={s.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[var(--color-accent)] hover:underline break-all"
                      >
                        <ExternalLink size={11} aria-hidden="true" />
                        {s.title}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      {/* ACCOUNT & AUDIT TAB */}
      {tab === 'account' && (
        <div className="p-4 space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-3 space-y-2.5 text-xs">
              <h2 className="text-sm font-semibold inline-flex items-center gap-1.5">
                <UserCheck size={14} aria-hidden="true" /> Session Authentication
              </h2>
              <p className="text-[var(--color-text-secondary)]">
                Bearer session tokens are held strictly in memory (never localStorage). Sign in to isolate memory, conversations, and audit logs to your account.
              </p>
              {authStatus?.authenticated && authStatus.user ? (
                <div className="flex items-center justify-between gap-2 rounded border border-[var(--color-success)]/40 bg-[var(--color-success)]/10 p-2">
                  <span>
                    Signed in as <strong>{authStatus.user.displayName}</strong> ({authStatus.user.role})
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      await logoutAccount();
                      setAuthNotice('Signed out and cleared in-memory session token.');
                      void refreshAuthAndAudit();
                    }}
                    className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-1 text-xs cursor-pointer"
                  >
                    Sign Out
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  <input
                    type="text"
                    value={authUsername}
                    onChange={(e) => setAuthUsername(e.target.value)}
                    placeholder="Username (3–32 chars)"
                    className="w-full rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs"
                  />
                  <input
                    type="password"
                    value={authPassword}
                    onChange={(e) => setAuthPassword(e.target.value)}
                    placeholder="Password (min 8 chars)"
                    className="w-full rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs"
                  />
                  {!authStatus?.hasUsers && (
                    <>
                      <input
                        type="text"
                        value={authDisplay}
                        onChange={(e) => setAuthDisplay(e.target.value)}
                        placeholder="Display name (optional)"
                        className="w-full rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs"
                      />
                      {authStatus?.passcodeRequiredForSetup && (
                        <input
                          type="password"
                          value={authPasscode}
                          onChange={(e) => setAuthPasscode(e.target.value)}
                          placeholder="Setup passcode (from server env)"
                          className="w-full rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs"
                        />
                      )}
                    </>
                  )}
                  <div className="flex gap-2">
                    {!authStatus?.hasUsers ? (
                      <button
                        type="button"
                        onClick={() => void handleAuthAction('setup')}
                        className="rounded bg-[var(--color-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--color-on-accent)] cursor-pointer"
                      >
                        Create Admin Account
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleAuthAction('login')}
                        className="rounded bg-[var(--color-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--color-on-accent)] cursor-pointer"
                      >
                        Sign In
                      </button>
                    )}
                  </div>
                </div>
              )}
              {authNotice && <p className="text-[var(--color-accent)] break-words">{authNotice}</p>}
            </div>

            <div className="space-y-2 max-h-64 overflow-y-auto">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">Security Audit Log</h2>
                <button
                  type="button"
                  onClick={() => void refreshAuthAndAudit()}
                  className="text-xs text-[var(--color-accent)] cursor-pointer"
                >
                  Refresh
                </button>
              </div>
              {auditEntries.length === 0 ? (
                <p className="text-xs text-[var(--color-text-tertiary)]">No audit events recorded yet.</p>
              ) : (
                auditEntries.map((entry) => (
                  <div
                    key={entry.id}
                    className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-2 font-medium">
                      <span>{entry.action}</span>
                      <span className="uppercase text-[10px] text-[var(--color-text-secondary)]">
                        {entry.status}
                      </span>
                    </div>
                    <p className="text-[var(--color-text-secondary)] break-words">{entry.detail}</p>
                    <p className="text-[10px] text-[var(--color-text-tertiary)]">
                      {new Date(entry.ts).toLocaleTimeString()} · {entry.category}
                    </p>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
