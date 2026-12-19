import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { createEngineeringRuntime } from './engineeringRouter.ts';

async function jsonFetch(url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

test('EngineeringRouter bridges Express /v1/engineering/* to Python worker end-to-end', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-eng-router-'));
  const workspace = path.join(tmpRoot, 'ws');
  const stateDir = path.join(tmpRoot, 'state');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  // Symlink repo src/ultron so python3 -m ultron.engineering.worker resolves cleanly inside temp workspace
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.symlinkSync(
    path.resolve(import.meta.dirname, '..', 'src', 'ultron'),
    path.join(workspace, 'src', 'ultron'),
  );
  fs.writeFileSync(path.join(workspace, 'sample.py'), 'VALUE = 1\n', 'utf-8');

  const runtime = createEngineeringRuntime({
    workspaceRoot: workspace,
    stateDir,
    ephemeralMemory: false,
  });

  const app = express();
  app.use(express.json());
  app.use('/v1/engineering', runtime.router);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/v1/engineering`;

  t.after(async () => {
    runtime.bridge.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  // 1. Initial idle state
  const initState = await jsonFetch(`${baseUrl}/state`);
  assert.equal(initState.status, 200);
  assert.equal(initState.body.status, 'idle');

  // 2. Start task with planned edit requiring explicit approval
  const started = await jsonFetch(`${baseUrl}/tasks/start`, {
    method: 'POST',
    headers: { 'x-ultron-user-id': 'alice' },
    body: JSON.stringify({
      request: 'Update sample constant',
      planned_edits: [{ path: 'sample.py', content: 'VALUE = 2\n', reason: 'Update value' }],
      run_tests: false,
      auto_approve: false,
      background: true,
    }),
  });
  assert.equal(started.status, 200);

  // Wait for awaiting_approval
  let current: any = started.body;
  for (let i = 0; i < 40; i++) {
    const poll = await jsonFetch(`${baseUrl}/state`);
    current = poll.body;
    if (current.status === 'awaiting_approval') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(current.status, 'awaiting_approval');
  assert.equal(current.pending_approvals.length, 1);

  // 3. Approve change and wait for completion
  const approvalId = current.pending_approvals[0].id;
  const approved = await jsonFetch(`${baseUrl}/approvals/${approvalId}/decide`, {
    method: 'POST',
    body: JSON.stringify({ approve: true, note: 'Looks safe' }),
  });
  assert.equal(approved.status, 200);

  for (let i = 0; i < 40; i++) {
    const poll = await jsonFetch(`${baseUrl}/state`);
    current = poll.body;
    if (current.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(current.status, 'completed');
  assert.equal(fs.readFileSync(path.join(workspace, 'sample.py'), 'utf-8'), 'VALUE = 2\n');

  // 4. Rollback restores original file
  const rb = await jsonFetch(`${baseUrl}/rollback`, { method: 'POST' });
  assert.equal(rb.status, 200);
  assert.deepEqual(rb.body.restored_files, ['sample.py']);
  assert.equal(fs.readFileSync(path.join(workspace, 'sample.py'), 'utf-8'), 'VALUE = 1\n');

  // 5. Memory isolation & secret rejection
  const addAlice = await jsonFetch(`${baseUrl}/memory`, {
    method: 'POST',
    headers: { 'x-ultron-user-id': 'alice' },
    body: JSON.stringify({ kind: 'decision', title: 'Keep stdlib only', content: 'No extra python deps.' }),
  });
  assert.equal(addAlice.status, 200);

  const bobList = await jsonFetch(`${baseUrl}/memory`, {
    headers: { 'x-ultron-user-id': 'bob' },
  });
  assert.equal(bobList.status, 200);
  assert.equal(bobList.body.entries.length, 0);

  const secretAttempt = await jsonFetch(`${baseUrl}/memory`, {
    method: 'POST',
    headers: { 'x-ultron-user-id': 'alice' },
    body: JSON.stringify({
      kind: 'note',
      title: 'Secret',
      content: `GEMINI_API_KEY=${'AIza' + 'X'.repeat(35)}`,
    }),
  });
  assert.equal(secretAttempt.status, 400);

  // 6. Report & history available
  const report = await jsonFetch(`${baseUrl}/report`);
  assert.equal(report.status, 200);
  assert.equal(report.body.task_id, current.task_id);

  const history = await jsonFetch(`${baseUrl}/history`);
  assert.equal(history.status, 200);
  assert.ok(history.body.history.length >= 1);
});
