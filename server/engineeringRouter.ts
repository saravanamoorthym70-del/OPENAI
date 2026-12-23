import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import express, { type Request, type Response, type Router } from 'express';
import type { AuditLogger } from './security.ts';
import type { PersistentMemoryStore } from './memoryStore.ts';
import {
  AEI_AGENTS,
  analyzeRepository,
  buildEngineeringPlan,
  diagnoseFailure,
  getProviderHealthSummary,
  inspectGitDiff,
  isProtectedPath,
  runSelectedTests,
  scanContentForSecurity,
  scanWorkspaceSecurity,
  selectTestsForChanges,
  type RepositoryIntelligence,
  type TestRunSummary,
} from './aeiEngine.ts';

export interface EngineeringRpcClient {
  call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  close(): void;
}

export interface PlannedEditInput {
  path: string;
  content: string;
  reason?: string;
}

export interface FileDiffPreview {
  path: string;
  action: 'create' | 'modify';
  addedLines: number;
  removedLines: number;
  diff: string;
  reason: string;
}

export interface EngineeringDiffPreview {
  diffHash: string;
  affectedPaths: string[];
  totalAdded: number;
  totalRemoved: number;
  files: FileDiffPreview[];
  combinedDiff: string;
}

export interface EngineeringVerificationResult {
  ok: boolean;
  command?: string;
  summary: string;
  failingSuites: string[];
}

export interface EngineeringRollbackSummary {
  rollbackNeeded: boolean;
  rollbackAvailable: boolean;
  rollbackCommand: string;
  gitFallbackCommand: string | null;
  backupDir: string | null;
  modifiedFiles: string[];
  failingSuites: string[];
  summary: string;
}

export interface EngineeringBridgeOptions {
  workspaceRoot: string;
  pythonBin?: string;
  stateDir?: string;
  ephemeralMemory?: boolean;
  getUserId?: (req: Request) => string;
  auditLogger?: Pick<AuditLogger, 'record'>;
  /** Internal test/host override for injecting a stub RPC bridge without spawning Python. */
  bridge?: EngineeringRpcClient;
  /** Optional targeted verification hook run after an edit approval is applied. */
  runVerification?: (state: Record<string, unknown>) => Promise<EngineeringVerificationResult>;
  /** Server-side escape hatch (defaults to false so client auto_approve cannot bypass diff review). */
  allowUnsafeAutoApprove?: boolean;
  /** Optional persistent user-isolated memory store for engineering architecture snapshots. */
  memoryStore?: PersistentMemoryStore;
}

const MAX_PLANNED_EDITS = 20;
const MAX_EDIT_CONTENT_BYTES = 256 * 1024;
const MAX_DIFF_PREVIEW_CHARS = 16000;

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function isSubpath(parent: string, target: string): boolean {
  const rel = path.relative(parent, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Validates planned edits before sending them across the JSON-RPC bridge.
 * Rejects absolute paths, traversal outside `workspaceRoot`, null bytes, and oversized payloads.
 */
export function validatePlannedEdits(
  workspaceRoot: string,
  rawEdits: unknown,
): { ok: true; edits: PlannedEditInput[] } | { ok: false; error: string } {
  if (rawEdits === undefined || rawEdits === null) {
    return { ok: true, edits: [] };
  }
  if (!Array.isArray(rawEdits)) {
    return { ok: false, error: 'planned_edits must be an array.' };
  }
  if (rawEdits.length > MAX_PLANNED_EDITS) {
    return { ok: false, error: `Too many planned edits (${rawEdits.length}); max is ${MAX_PLANNED_EDITS}.` };
  }

  const root = path.resolve(workspaceRoot);
  const edits: PlannedEditInput[] = [];
  for (let i = 0; i < rawEdits.length; i++) {
    const item = rawEdits[i] as Record<string, unknown>;
    if (!item || typeof item !== 'object') {
      return { ok: false, error: `planned_edits[${i}] must be an object.` };
    }
    const relPath = typeof item.path === 'string' ? item.path.trim() : '';
    if (!relPath || relPath.includes('\0')) {
      return { ok: false, error: `planned_edits[${i}].path must be a non-empty relative path.` };
    }
    if (path.isAbsolute(relPath)) {
      return { ok: false, error: `planned_edits[${i}].path must be relative, not absolute.` };
    }
    const normalized = path.posix.normalize(relPath.replace(/\\/g, '/'));
    if (normalized === '..' || normalized.startsWith('../')) {
      return { ok: false, error: `planned_edits[${i}].path escapes workspace root.` };
    }
    const resolved = path.resolve(root, normalized);
    if (!isSubpath(root, resolved)) {
      return { ok: false, error: `planned_edits[${i}].path escapes workspace root.` };
    }
    if (typeof item.content !== 'string') {
      return { ok: false, error: `planned_edits[${i}].content must be a string.` };
    }
    if (Buffer.byteLength(item.content, 'utf8') > MAX_EDIT_CONTENT_BYTES) {
      return { ok: false, error: `planned_edits[${i}].content exceeds ${MAX_EDIT_CONTENT_BYTES} bytes.` };
    }
    edits.push({
      path: normalized,
      content: item.content,
      reason: typeof item.reason === 'string' ? item.reason.trim().slice(0, 240) : 'Planned code edit',
    });
  }
  return { ok: true, edits };
}

function splitDiffLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized) return [];
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function makeSimpleUnifiedDiff(relPath: string, before: string | null, after: string): {
  diff: string;
  addedLines: number;
  removedLines: number;
} {
  const beforeLines = before === null ? [] : splitDiffLines(before);
  const afterLines = splitDiffLines(after);

  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
  const added = afterLines.slice(prefix, afterLines.length - suffix);
  const header = [
    `--- ${before === null ? '/dev/null' : `a/${relPath}`}`,
    `+++ b/${relPath}`,
    `@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`,
  ];
  const body = [
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ];

  return {
    diff: [...header, ...body].join('\n').slice(0, 6000),
    addedLines: added.length,
    removedLines: removed.length,
  };
}

/**
 * Generates a read-only unified diff preview + SHA-256 hash without touching any workspace files.
 */
export function buildDiffPreview(
  workspaceRoot: string,
  edits: PlannedEditInput[],
): EngineeringDiffPreview {
  const root = path.resolve(workspaceRoot);
  const files: FileDiffPreview[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const edit of edits) {
    const fullPath = path.resolve(root, edit.path);
    let before: string | null = null;
    if (isSubpath(root, fullPath) && fs.existsSync(fullPath)) {
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && stat.size <= MAX_EDIT_CONTENT_BYTES) {
          before = fs.readFileSync(fullPath, 'utf8');
        }
      } catch {
        before = null;
      }
    }
    const { diff, addedLines, removedLines } = makeSimpleUnifiedDiff(edit.path, before, edit.content);
    totalAdded += addedLines;
    totalRemoved += removedLines;
    files.push({
      path: edit.path,
      action: before === null ? 'create' : 'modify',
      addedLines,
      removedLines,
      diff,
      reason: edit.reason || 'Planned code edit',
    });
  }

  const combinedDiff = files.map((f) => f.diff).join('\n\n').slice(0, MAX_DIFF_PREVIEW_CHARS);
  const diffHash = crypto
    .createHash('sha256')
    .update(combinedDiff || edits.map((e) => `${e.path}:${e.content.length}`).join('|'))
    .digest('hex');

  return {
    diffHash,
    affectedPaths: files.map((f) => f.path),
    totalAdded,
    totalRemoved,
    files,
    combinedDiff,
  };
}

/**
 * Builds a concrete rollback command and failure summary from worker state + optional verification result.
 */
export function buildRollbackSummary(
  state: Record<string, unknown> | null | undefined,
  verification?: EngineeringVerificationResult | null,
): EngineeringRollbackSummary {
  const s = state && typeof state === 'object' ? state : {};
  const testResults = Array.isArray(s.test_results) ? (s.test_results as Array<Record<string, unknown>>) : [];
  const rawModified = Array.isArray(s.modified_files)
    ? (s.modified_files as Array<Record<string, unknown>>)
    : Array.isArray(s.files_modified)
      ? (s.files_modified as Array<Record<string, unknown>>)
      : [];

  const modifiedFiles = rawModified
    .map((m) => (typeof m?.path === 'string' ? m.path : ''))
    .filter(Boolean);

  const failingFromState = testResults
    .filter((r) => r?.status === 'failed' || r?.status === 'error')
    .map((r) => String(r.name || r.suite || r.command || 'unnamed suite'));

  const failingSuites = Array.from(
    new Set([...(verification?.failingSuites || []), ...failingFromState]),
  );

  const statusFailed = s.status === 'failed' || (verification ? !verification.ok : false);
  const rollbackAvailable = Boolean(s.rollback_available) || modifiedFiles.length > 0;
  const rollbackNeeded = rollbackAvailable && (statusFailed || failingSuites.length > 0);

  const checkpoint =
    s.git_checkpoint && typeof s.git_checkpoint === 'object'
      ? (s.git_checkpoint as Record<string, unknown>)
      : null;
  const backupDir =
    checkpoint && typeof checkpoint.backup_dir === 'string' && checkpoint.backup_dir.trim()
      ? checkpoint.backup_dir.trim()
      : null;
  const gitCommit =
    checkpoint && checkpoint.available && typeof checkpoint.commit === 'string' && checkpoint.commit.trim()
      ? checkpoint.commit.trim()
      : null;

  const rollbackCommand = 'curl -s -X POST http://127.0.0.1:3000/v1/engineering/rollback';
  const gitFallbackCommand =
    gitCommit && modifiedFiles.length > 0
      ? `git checkout ${gitCommit} -- ${modifiedFiles.map((f) => JSON.stringify(f)).join(' ')}`
      : null;

  const summary = rollbackNeeded
    ? `Verification failed (${failingSuites.length > 0 ? failingSuites.join(', ') : String(s.escalation_reason || 'task failed')}). Roll back ${modifiedFiles.length} modified file(s) with: ${rollbackCommand}${backupDir ? ` (backup: ${backupDir})` : ''}.`
    : rollbackAvailable
      ? `Rollback is ready for ${modifiedFiles.length} modified file(s) via ${rollbackCommand}.`
      : 'No modified files require rollback.';

  return {
    rollbackNeeded,
    rollbackAvailable,
    rollbackCommand,
    gitFallbackCommand,
    backupDir,
    modifiedFiles,
    failingSuites,
    summary,
  };
}

export class PythonEngineeringBridge implements EngineeringRpcClient {
  private readonly workspaceRoot: string;
  private readonly pythonBin: string;
  private readonly stateDir?: string;
  private readonly ephemeralMemory: boolean;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private closed = false;

  constructor(options: EngineeringBridgeOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.pythonBin = options.pythonBin || 'python3';
    this.stateDir = options.stateDir;
    this.ephemeralMemory = Boolean(options.ephemeralMemory || process.env.ULTRON_EPHEMERAL_MEMORY === '1');
  }

  private ensureWorker(): ChildProcessWithoutNullStreams {
    if (this.closed) {
      throw new Error('Engineering worker bridge has been shut down.');
    }
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }

    const srcDir = path.join(this.workspaceRoot, 'src');
    const existingPyPath = process.env.PYTHONPATH || '';
    const pythonPath = existingPyPath ? `${srcDir}:${existingPyPath}` : srcDir;

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONPATH: pythonPath,
      PYTHONUNBUFFERED: '1',
      ULTRON_ENGINEERING_WORKSPACE: this.workspaceRoot,
    };
    if (this.stateDir) {
      env.ULTRON_ENGINEERING_STATE_DIR = this.stateDir;
    }
    if (this.ephemeralMemory) {
      env.ULTRON_EPHEMERAL_MEMORY = '1';
    }

    const child = spawn(this.pythonBin, ['-m', 'ultron.engineering.worker'], {
      cwd: this.workspaceRoot,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as {
          id?: number;
          ok?: boolean;
          result?: unknown;
          error?: string;
        };
        if (typeof msg.id !== 'number') return;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          entry.reject(new Error(msg.error || 'Engineering worker returned an error.'));
        }
      } catch {
        // Ignore malformed non-JSON lines if any
      }
    });

    child.on('exit', (code, signal) => {
      this.proc = null;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(`Engineering worker exited unexpectedly (code=${code}, signal=${signal}).`),
        );
        this.pending.delete(id);
      }
    });

    child.on('error', (err) => {
      this.proc = null;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(err);
        this.pending.delete(id);
      }
    });

    this.proc = child;
    return child;
  }

  public call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30000,
  ): Promise<T> {
    const proc = this.ensureWorker();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Engineering RPC '${method}' timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      const payload = JSON.stringify({ id, method, params }) + '\n';
      proc.stdin.write(payload, 'utf-8', (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  public close(): void {
    this.closed = true;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Engineering bridge closed.'));
      this.pending.delete(id);
    }
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.stdin.end();
        this.proc.kill('SIGTERM');
      } catch {
        // Ignore cleanup errors
      }
    }
    this.proc = null;
  }
}

export function createEngineeringRuntime(options: EngineeringBridgeOptions): {
  router: Router;
  bridge: EngineeringRpcClient;
} {
  const bridge: EngineeringRpcClient = options.bridge ?? new PythonEngineeringBridge(options);
  const router = express.Router();
  const resolveUserId =
    options.getUserId ||
    ((req: Request) => {
      const hdr = req.header('x-ultron-user-id');
      return typeof hdr === 'string' && hdr.trim() ? hdr.trim().slice(0, 64) : 'local-operator';
    });

  const recordAudit = (
    req: Request,
    action: string,
    status: 'ok' | 'blocked' | 'error' | 'pending',
    detail: string,
  ) => {
    try {
      options.auditLogger?.record({
        userId: resolveUserId(req),
        category: 'developer',
        action,
        status,
        detail,
        ip: req.ip,
      });
    } catch {
      // Never break API handling if audit sink fails
    }
  };

  let activeDiffPreview: EngineeringDiffPreview | null = null;
  let cachedRepo: RepositoryIntelligence | null = null;
  let lastTestRun: TestRunSummary | null = null;
  let activeSandboxAbort: AbortController | null = null;
  const previousPassedSuites = new Set<string>();

  const getRepoIntelligence = (forceRefresh = false): RepositoryIntelligence => {
    if (!cachedRepo || forceRefresh) {
      cachedRepo = analyzeRepository(options.workspaceRoot);
    }
    return cachedRepo;
  };

  const handleError = (req: Request, res: Response, action: string, err: unknown) => {
    const message = err instanceof Error ? err.message : 'Engineering backend error.';
    const status = /not found|no matching/i.test(message)
      ? 404
      : /already active|cannot be empty|refusing|blocked|unsupported|required|escapes|must be/i.test(message)
        ? 400
        : 500;
    recordAudit(req, action, status === 400 ? 'blocked' : 'error', message);
    res.status(status).json({ ok: false, error: message });
  };

  router.get('/state', async (req, res) => {
    try {
      const state = (await bridge.call('get_state')) as Record<string, unknown>;
      res.json({
        ...state,
        ...(activeDiffPreview ? { diff_preview: activeDiffPreview } : {}),
        rollback_summary: buildRollbackSummary(state),
      });
    } catch (err) {
      handleError(req, res, 'engineering_state', err);
    }
  });

  router.get('/report', async (req, res) => {
    try {
      const report = (await bridge.call('get_report')) as Record<string, unknown>;
      res.json({
        ...report,
        rollback_summary: buildRollbackSummary(report),
      });
    } catch (err) {
      handleError(req, res, 'engineering_report', err);
    }
  });

  router.get('/history', async (req, res) => {
    try {
      const data = await bridge.call('list_history');
      res.json(data);
    } catch (err) {
      handleError(req, res, 'engineering_history', err);
    }
  });

  router.post('/tasks/start', async (req, res) => {
    try {
      const userId = resolveUserId(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const requestText = typeof body.request === 'string' ? body.request.trim() : '';
      if (!requestText) {
        recordAudit(req, 'engineering_task_start', 'blocked', 'Task request cannot be empty.');
        return res.status(400).json({ ok: false, error: 'Task request cannot be empty.' });
      }

      const editCheck = validatePlannedEdits(options.workspaceRoot, body.planned_edits);
      if (!editCheck.ok) {
        recordAudit(req, 'engineering_task_start', 'blocked', editCheck.error);
        return res.status(400).json({ ok: false, error: editCheck.error });
      }

      // Enforce protected-path guard & secret scan on proposed edits
      if (editCheck.edits.length > 0) {
        const patchScan = scanContentForSecurity(
          editCheck.edits.map((e) => ({ path: e.path, content: e.content })),
          'patch',
        );
        if (patchScan.protectedPathsBlocked.length > 0) {
          const msg = `Protected path modification blocked: ${patchScan.protectedPathsBlocked.join(', ')}`;
          recordAudit(req, 'engineering_task_start', 'blocked', msg);
          return res.status(403).json({ ok: false, error: msg, security: patchScan });
        }
        if (patchScan.summary.blocked > 0) {
          const msg = 'Proposed edits contain blocked security findings (e.g. hardcoded secrets).';
          recordAudit(req, 'engineering_task_start', 'blocked', msg);
          return res.status(400).json({ ok: false, error: msg, security: patchScan });
        }
      }

      const diffPreview = editCheck.edits.length > 0
        ? buildDiffPreview(options.workspaceRoot, editCheck.edits)
        : null;
      activeDiffPreview = diffPreview;

      // Enforce diff preview + explicit approval gate before any file edits apply.
      // Untrusted client `auto_approve: true` is ignored whenever planned_edits are present.
      const enforceApprovalGate = editCheck.edits.length > 0 && !options.allowUnsafeAutoApprove;
      const effectiveAutoApprove = enforceApprovalGate ? false : Boolean(body.auto_approve && options.allowUnsafeAutoApprove);

      if (body.preview_only === true && diffPreview) {
        recordAudit(
          req,
          'engineering_diff_preview',
          'pending',
          `Previewed ${diffPreview.affectedPaths.length} file edit(s) hash=${diffPreview.diffHash.slice(0, 12)}`,
        );
        return res.status(200).json({
          ok: true,
          status: 'awaiting_approval',
          preview_only: true,
          diff_preview: diffPreview,
          approval_gate: {
            required: true,
            diffHash: diffPreview.diffHash,
            affectedPaths: diffPreview.affectedPaths,
            autoApproveOverridden: Boolean(body.auto_approve),
          },
        });
      }

      const state = (await bridge.call('start_task', {
        request: requestText.slice(0, 4000),
        user_id: userId,
        planned_edits: editCheck.edits.length > 0 ? editCheck.edits : undefined,
        run_tests: body.run_tests !== false,
        include_frontend_tests: Boolean(body.include_frontend_tests),
        auto_approve: effectiveAutoApprove,
        background: body.background !== false,
        max_retries:
          typeof body.max_retries === 'number' && Number.isFinite(body.max_retries)
            ? body.max_retries
            : undefined,
      })) as Record<string, unknown>;

      recordAudit(
        req,
        'engineering_task_start',
        diffPreview ? 'pending' : 'ok',
        `task=${String(state?.task_id || 'unknown')} edits=${editCheck.edits.length} autoApprove=${effectiveAutoApprove}${diffPreview ? ` diffHash=${diffPreview.diffHash.slice(0, 12)}` : ''} req="${requestText.slice(0, 100)}"`,
      );

      return res.json({
        ...state,
        ...(diffPreview ? { diff_preview: diffPreview } : {}),
        approval_gate: {
          required: enforceApprovalGate,
          diffHash: diffPreview?.diffHash ?? null,
          affectedPaths: diffPreview?.affectedPaths ?? [],
          autoApproveOverridden: Boolean(body.auto_approve) && enforceApprovalGate,
        },
        rollback_summary: buildRollbackSummary(state),
      });
    } catch (err) {
      return handleError(req, res, 'engineering_task_start', err);
    }
  });

  router.post('/tasks/pause', async (req, res) => {
    try {
      const state = await bridge.call('pause');
      recordAudit(req, 'engineering_task_pause', 'ok', 'Paused active engineering task.');
      res.json(state);
    } catch (err) {
      handleError(req, res, 'engineering_task_pause', err);
    }
  });

  router.post('/tasks/resume', async (req, res) => {
    try {
      const state = await bridge.call('resume');
      recordAudit(req, 'engineering_task_resume', 'ok', 'Resumed active engineering task.');
      res.json(state);
    } catch (err) {
      handleError(req, res, 'engineering_task_resume', err);
    }
  });

  router.post('/tasks/stop', async (req, res) => {
    try {
      const state = await bridge.call('stop_immediately');
      activeDiffPreview = null;
      recordAudit(req, 'engineering_task_stop', 'ok', 'Emergency stop triggered on engineering task.');
      res.json(state);
    } catch (err) {
      handleError(req, res, 'engineering_task_stop', err);
    }
  });

  router.post('/approvals/:id/decide', async (req, res) => {
    try {
      const approvalId = req.params.id === 'latest' ? null : req.params.id;
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const approve = Boolean(body.approve);
      const expectedHash = typeof body.diffHash === 'string' && body.diffHash.trim()
        ? body.diffHash.trim()
        : undefined;

      if (approve && expectedHash && activeDiffPreview && expectedHash !== activeDiffPreview.diffHash) {
        recordAudit(
          req,
          'engineering_approval_decide',
          'blocked',
          `Diff hash mismatch for approval=${approvalId || 'latest'}`,
        );
        return res.status(409).json({
          ok: false,
          error: 'Diff preview hash mismatch. Review the latest diff preview before approving.',
          expectedDiffHash: activeDiffPreview.diffHash,
        });
      }

      const state = (await bridge.call('decide_approval', {
        approval_id: approvalId,
        approve,
        note: typeof body.note === 'string' ? body.note.slice(0, 300) : '',
      })) as Record<string, unknown>;

      let verification: EngineeringVerificationResult | null = null;
      if (approve && options.runVerification) {
        try {
          verification = await options.runVerification(state);
        } catch (verifyErr) {
          verification = {
            ok: false,
            summary: verifyErr instanceof Error ? verifyErr.message : 'Post-edit verification failed.',
            failingSuites: ['verification'],
          };
        }
      }

      const rollbackSummary = buildRollbackSummary(state, verification);

      if (approve && rollbackSummary.rollbackNeeded) {
        recordAudit(
          req,
          'engineering_verification_failed',
          'error',
          `approval=${approvalId || 'latest'} failing=[${rollbackSummary.failingSuites.join(', ')}] rollback=${rollbackSummary.rollbackCommand}`,
        );
      } else {
        recordAudit(
          req,
          'engineering_approval_decide',
          approve ? 'ok' : 'blocked',
          `approval=${approvalId || 'latest'} approve=${approve} task=${String(state?.task_id || 'unknown')}`,
        );
      }

      if (!approve) {
        activeDiffPreview = null;
      }

      return res.json({
        ...state,
        ...(verification ? { verification } : {}),
        rollback_summary: rollbackSummary,
      });
    } catch (err) {
      return handleError(req, res, 'engineering_approval_decide', err);
    }
  });

  router.post('/rollback', async (req, res) => {
    try {
      const result = (await bridge.call('rollback')) as Record<string, unknown>;
      const restored = Array.isArray(result?.restored_files) ? result.restored_files : [];
      activeDiffPreview = null;
      recordAudit(
        req,
        'engineering_rollback',
        'ok',
        `Restored ${restored.length} file(s): ${restored.join(', ')}`,
      );
      res.json(result);
    } catch (err) {
      handleError(req, res, 'engineering_rollback', err);
    }
  });

  router.get('/memory', async (req, res) => {
    try {
      const userId = resolveUserId(req);
      const kind = typeof req.query.kind === 'string' && req.query.kind.trim() ? req.query.kind.trim() : undefined;
      const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      res.json(await bridge.call('memory_list', { user_id: userId, kind, query }));
    } catch (err) {
      handleError(req, res, 'engineering_memory_list', err);
    }
  });

  router.post('/memory', async (req, res) => {
    try {
      const userId = resolveUserId(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const out = await bridge.call('memory_remember', {
        user_id: userId,
        kind: typeof body.kind === 'string' ? body.kind : 'note',
        title: typeof body.title === 'string' ? body.title : '',
        content: typeof body.content === 'string' ? body.content : '',
        tags: Array.isArray(body.tags) ? body.tags.filter((t: unknown) => typeof t === 'string') : [],
      });
      recordAudit(req, 'engineering_memory_remember', 'ok', `Stored memory entry "${String(body.title || '').slice(0, 60)}"`);
      res.json(out);
    } catch (err) {
      handleError(req, res, 'engineering_memory_remember', err);
    }
  });

  router.delete('/memory/:id', async (req, res) => {
    try {
      const userId = resolveUserId(req);
      const out = await bridge.call('memory_delete', { user_id: userId, entry_id: req.params.id });
      recordAudit(req, 'engineering_memory_delete', 'ok', `Deleted memory entry ${req.params.id}`);
      res.json(out);
    } catch (err) {
      handleError(req, res, 'engineering_memory_delete', err);
    }
  });

  router.delete('/memory', async (req, res) => {
    try {
      const userId = resolveUserId(req);
      const out = await bridge.call('memory_clear', { user_id: userId });
      recordAudit(req, 'engineering_memory_clear', 'ok', 'Cleared user engineering memory.');
      res.json(out);
    } catch (err) {
      handleError(req, res, 'engineering_memory_clear', err);
    }
  });

  // ---------------------------------------------------------------------------
  // Autonomous Engineering Intelligence (AEI) additive endpoints
  // (Single centralized /v1/engineering coordinator — no duplicate orchestrator)
  // ---------------------------------------------------------------------------

  router.get('/intelligence', (req, res) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const repo = getRepoIntelligence(refresh);
      const userId = resolveUserId(req);
      if (options.memoryStore && refresh) {
        options.memoryStore.store({
          userId,
          projectId: 'engineering',
          category: 'projects',
          content: `[AEI Architecture ${repo.fingerprint}] ${repo.architectureSummary}`,
          metadata: { source: 'aei_repo_scan', fingerprint: repo.fingerprint },
        });
      }
      recordAudit(req, 'engineering_repo_intelligence', 'ok', `Scanned ${repo.totalFiles} file(s), fp=${repo.fingerprint}`);
      res.json({
        ok: true,
        intelligence: repo,
        providers: getProviderHealthSummary(),
        protectedPathsPolicy: 'Enforced (src/ultron/, scripts/start-ultron-linux.sh, openultron-ydotoold.service, secrets.env)',
      });
    } catch (err) {
      handleError(req, res, 'engineering_repo_intelligence', err);
    }
  });

  router.get('/agents', (_req, res) => {
    res.json({
      ok: true,
      coordinator: 'central:/v1/engineering',
      agents: AEI_AGENTS,
      providers: getProviderHealthSummary(),
    });
  });

  router.post('/plan', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const requestText = typeof body.request === 'string' ? body.request.trim() : '';
      if (!requestText) {
        return res.status(400).json({ ok: false, error: 'request is required to build an engineering plan.' });
      }
      const repo = getRepoIntelligence(Boolean(body.refresh));
      const plan = await buildEngineeringPlan(requestText, repo, {
        useAi: body.useAi !== false,
      });
      recordAudit(req, 'engineering_plan', 'ok', `plan=${plan.planId} type=${plan.taskType} risk=${plan.riskClassification}`);
      res.json({ ok: true, plan });
    } catch (err) {
      handleError(req, res, 'engineering_plan', err);
    }
  });

  router.post('/debug', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const errorOutput = typeof body.error === 'string' ? body.error.trim() : '';
      if (!errorOutput) {
        return res.status(400).json({ ok: false, error: 'error output is required for debugging analysis.' });
      }
      const repo = getRepoIntelligence(false);
      const diagnosis = await diagnoseFailure(errorOutput, repo, {
        attempt: typeof body.attempt === 'number' ? body.attempt : 1,
        maxAttempts: typeof body.maxAttempts === 'number' ? body.maxAttempts : 3,
        useAi: body.useAi !== false,
      });
      recordAudit(
        req,
        'engineering_debug',
        'ok',
        `dbg=${diagnosis.id} category=${diagnosis.errorCategory} confidence=${diagnosis.confidence} file=${diagnosis.targetFile || 'unknown'}`,
      );
      res.json({ ok: true, diagnosis });
    } catch (err) {
      handleError(req, res, 'engineering_debug', err);
    }
  });

  router.post('/tests/select', (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const changedFiles = Array.isArray(body.changedFiles)
        ? body.changedFiles.filter((f: unknown): f is string => typeof f === 'string')
        : [];
      const repo = getRepoIntelligence(false);
      const selected = selectTestsForChanges(changedFiles, repo);
      res.json({
        ok: true,
        changedFiles,
        selectedSuites: selected,
        lastRun: lastTestRun,
      });
    } catch (err) {
      handleError(req, res, 'engineering_tests_select', err);
    }
  });

  router.post('/tests/run', async (req, res) => {
    try {
      if (activeSandboxAbort) {
        return res.status(409).json({ ok: false, error: 'A sandbox test run is already active. Cancel it first.' });
      }
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const changedFiles = Array.isArray(body.changedFiles)
        ? body.changedFiles.filter((f: unknown): f is string => typeof f === 'string')
        : [];
      const suiteIds = Array.isArray(body.suiteIds)
        ? body.suiteIds.filter((s: unknown): s is string => typeof s === 'string')
        : undefined;
      const timeoutMs =
        typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
          ? body.timeoutMs
          : 60_000;

      const repo = getRepoIntelligence(false);
      const ac = new AbortController();
      activeSandboxAbort = ac;
      try {
        const summary = await runSelectedTests({
          workspaceRoot: options.workspaceRoot,
          repo,
          changedFiles,
          suiteIds,
          timeoutMs,
          signal: ac.signal,
          previousPassedIds: Array.from(previousPassedSuites),
        });
        lastTestRun = summary;
        for (const r of summary.results) {
          if (r.status === 'passed') previousPassedSuites.add(r.suiteId);
        }
        recordAudit(
          req,
          'engineering_tests_run',
          summary.totals.failed > 0 ? 'error' : 'ok',
          `run=${summary.runId} passed=${summary.totals.passed} failed=${summary.totals.failed} skipped=${summary.totals.skipped} regression=${summary.regressionStatus}`,
        );
        res.json({ ok: true, summary });
      } finally {
        if (activeSandboxAbort === ac) activeSandboxAbort = null;
      }
    } catch (err) {
      handleError(req, res, 'engineering_tests_run', err);
    }
  });

  router.post('/sandbox/cancel', (req, res) => {
    if (!activeSandboxAbort) {
      return res.json({ ok: true, cancelled: false, message: 'No active sandbox execution.' });
    }
    activeSandboxAbort.abort();
    activeSandboxAbort = null;
    recordAudit(req, 'engineering_sandbox_cancel', 'ok', 'Cancelled active sandbox test execution.');
    res.json({ ok: true, cancelled: true });
  });

  router.get('/sandbox/diff', async (req, res) => {
    try {
      const gitDiff = await inspectGitDiff(options.workspaceRoot);
      res.json({
        ok: true,
        git: gitDiff,
        activeDiffPreview,
        protectedPathChecker: {
          sampleProtected: isProtectedPath('src/ultron/engineering/worker.py'),
        },
      });
    } catch (err) {
      handleError(req, res, 'engineering_sandbox_diff', err);
    }
  });

  router.post('/security/scan', (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const patchEdits = Array.isArray(body.planned_edits)
        ? body.planned_edits.filter(
            (e: unknown): e is { path: string; content: string } =>
              Boolean(e && typeof e === 'object' && typeof (e as any).path === 'string' && typeof (e as any).content === 'string'),
          )
        : null;
      const report =
        patchEdits && patchEdits.length > 0
          ? scanContentForSecurity(patchEdits, 'patch')
          : scanWorkspaceSecurity(options.workspaceRoot);
      recordAudit(
        req,
        'engineering_security_scan',
        report.summary.blocked > 0 ? 'blocked' : 'ok',
        `scope=${report.scope} files=${report.filesScanned} critical=${report.summary.critical} high=${report.summary.high} blocked=${report.summary.blocked}`,
      );
      res.json({ ok: true, report });
    } catch (err) {
      handleError(req, res, 'engineering_security_scan', err);
    }
  });

  return { router, bridge };
}
