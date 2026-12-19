import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import path from 'path';
import readline from 'readline';
import express, { type Request, type Response, type Router } from 'express';

export interface EngineeringBridgeOptions {
  workspaceRoot: string;
  pythonBin?: string;
  stateDir?: string;
  ephemeralMemory?: boolean;
  getUserId?: (req: Request) => string;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class PythonEngineeringBridge {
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
  bridge: PythonEngineeringBridge;
} {
  const bridge = new PythonEngineeringBridge(options);
  const router = express.Router();
  const resolveUserId =
    options.getUserId ||
    ((req: Request) => {
      const hdr = req.header('x-ultron-user-id');
      return typeof hdr === 'string' && hdr.trim() ? hdr.trim().slice(0, 64) : 'local-operator';
    });

  const handleError = (res: Response, err: unknown) => {
    const message = err instanceof Error ? err.message : 'Engineering backend error.';
    const status = /not found|no matching/i.test(message)
      ? 404
      : /already active|cannot be empty|refusing|blocked|unsupported|required/i.test(message)
        ? 400
        : 500;
    res.status(status).json({ ok: false, error: message });
  };

  router.get('/state', async (_req, res) => {
    try {
      const state = await bridge.call('get_state');
      res.json(state);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/report', async (_req, res) => {
    try {
      const report = await bridge.call('get_report');
      res.json(report);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/history', async (_req, res) => {
    try {
      const data = await bridge.call('list_history');
      res.json(data);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/tasks/start', async (req, res) => {
    try {
      const userId = resolveUserId(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const requestText = typeof body.request === 'string' ? body.request.trim() : '';
      if (!requestText) {
        return res.status(400).json({ ok: false, error: 'Task request cannot be empty.' });
      }
      const state = await bridge.call('start_task', {
        request: requestText.slice(0, 4000),
        user_id: userId,
        planned_edits: Array.isArray(body.planned_edits) ? body.planned_edits : undefined,
        run_tests: body.run_tests !== false,
        include_frontend_tests: Boolean(body.include_frontend_tests),
        auto_approve: Boolean(body.auto_approve),
        background: body.background !== false,
        max_retries:
          typeof body.max_retries === 'number' && Number.isFinite(body.max_retries)
            ? body.max_retries
            : undefined,
      });
      return res.json(state);
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.post('/tasks/pause', async (_req, res) => {
    try {
      res.json(await bridge.call('pause'));
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/tasks/resume', async (_req, res) => {
    try {
      res.json(await bridge.call('resume'));
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/tasks/stop', async (_req, res) => {
    try {
      res.json(await bridge.call('stop_immediately'));
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/approvals/:id/decide', async (req, res) => {
    try {
      const approvalId = req.params.id === 'latest' ? null : req.params.id;
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const state = await bridge.call('decide_approval', {
        approval_id: approvalId,
        approve: Boolean(body.approve),
        note: typeof body.note === 'string' ? body.note.slice(0, 300) : '',
      });
      res.json(state);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/rollback', async (_req, res) => {
    try {
      res.json(await bridge.call('rollback'));
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/memory', async (req, res) => {
    try {
      const userId = resolveUserId(req);
      const kind = typeof req.query.kind === 'string' && req.query.kind.trim() ? req.query.kind.trim() : undefined;
      const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      res.json(await bridge.call('memory_list', { user_id: userId, kind, query }));
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/memory', async (req, res) => {
    try {
      const userId = resolveUserId(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      res.json(
        await bridge.call('memory_remember', {
          user_id: userId,
          kind: typeof body.kind === 'string' ? body.kind : 'note',
          title: typeof body.title === 'string' ? body.title : '',
          content: typeof body.content === 'string' ? body.content : '',
          tags: Array.isArray(body.tags) ? body.tags.filter((t: unknown) => typeof t === 'string') : [],
        }),
      );
    } catch (err) {
      handleError(res, err);
    }
  });

  router.delete('/memory/:id', async (req, res) => {
    try {
      const userId = resolveUserId(req);
      res.json(await bridge.call('memory_delete', { user_id: userId, entry_id: req.params.id }));
    } catch (err) {
      handleError(res, err);
    }
  });

  router.delete('/memory', async (req, res) => {
    try {
      const userId = resolveUserId(req);
      res.json(await bridge.call('memory_clear', { user_id: userId }));
    } catch (err) {
      handleError(res, err);
    }
  });

  return { router, bridge };
}
