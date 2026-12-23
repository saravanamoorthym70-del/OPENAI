import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  AEI_AGENTS,
  analyzeRepository,
  buildEngineeringPlan,
  diagnoseFailure,
  isProtectedPath,
  runSelectedTests,
  scanContentForSecurity,
  selectTestsForChanges,
} from './aeiEngine.ts';
import { createEngineeringRuntime } from './engineeringRouter.ts';
import { classifyIntent } from './intentRouter.ts';
import { UniversalToolRegistry } from './universalToolRegistry.ts';

function makeTempRepo(): { root: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-aei-'));
  return {
    root,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('AEI Repository Intelligence detects all 8 ecosystems, routes, schemas, cycles, and excludes secrets', () => {
  const { root, cleanup } = makeTempRepo();
  try {
    // TS / React / Node / Express
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { react: '^19.0.0', express: '^5.0.0' }, devDependencies: { vitest: '^2.0.0' } }),
    );
    fs.writeFileSync(path.join(root, 'server.ts'), "import './a';\napp.get('/v1/items', () => {});\nconst k = process.env.MY_APP_FLAG;\n");
    fs.writeFileSync(path.join(root, 'a.ts'), "import './b';\nexport const a = 1;\n");
    fs.writeFileSync(path.join(root, 'b.ts'), "import './a';\nexport const b = 2;\n");
    fs.mkdirSync(path.join(root, 'frontend'), { recursive: true });
    fs.writeFileSync(path.join(root, 'frontend/App.tsx'), "export function App(){ fetch('/v1/items'); return null; }\n");
    // Python
    fs.writeFileSync(path.join(root, 'requirements.txt'), 'fastapi>=0.110\n');
    fs.writeFileSync(path.join(root, 'main.py'), "@app.get('/health')\ndef h(): return {}\n");
    fs.writeFileSync(path.join(root, 'test_main.py'), 'def test_ok(): assert True\n');
    // Rust, Go, Java Spring, C/C++
    fs.writeFileSync(path.join(root, 'Cargo.toml'), '[dependencies]\naxum = "0.7"\n');
    fs.writeFileSync(path.join(root, 'lib.rs'), 'use axum::Router;\n');
    fs.writeFileSync(path.join(root, 'go.mod'), 'module demo\nrequire github.com/gin-gonic/gin v1.9.1\n');
    fs.writeFileSync(path.join(root, 'main.go'), 'package main\n');
    fs.writeFileSync(path.join(root, 'pom.xml'), '<project><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></project>');
    fs.writeFileSync(path.join(root, 'Application.java'), '@GetMapping("/hello")\npublic class Application {}\n');
    fs.writeFileSync(path.join(root, 'CMakeLists.txt'), 'find_package(OpenSSL)\n');
    fs.writeFileSync(path.join(root, 'engine.cpp'), '#include <iostream>\n');
    // SQL Schema + .env.example + REAL .env secret (must NEVER be exposed)
    fs.writeFileSync(path.join(root, 'schema.sql'), 'CREATE TABLE users (id INT);\n');
    fs.writeFileSync(path.join(root, '.env.example'), 'PUBLIC_FLAG=\n');
    fs.writeFileSync(path.join(root, '.env'), 'SUPER_SECRET_SHOULD_NOT_SCAN=do_not_leak_12345\n');
    // Symlink escaping outside workspace (must be ignored)
    const outsideFile = path.join(os.tmpdir(), `ultron-outside-${Date.now()}.txt`);
    fs.writeFileSync(outsideFile, 'outside');
    try {
      fs.symlinkSync(outsideFile, path.join(root, 'escape_link.ts'));
    } catch {
      // Ignore if FS restricts symlinks
    }

    const intel = analyzeRepository(root);
    try { fs.rmSync(outsideFile, { force: true }); } catch { /* ignore */ }

    for (const eco of ['python', 'typescript', 'react', 'nodejs', 'c_cpp', 'java_spring', 'go', 'rust']) {
      assert.ok(intel.ecosystems.includes(eco as any), `Expected ecosystem "${eco}", got ${intel.ecosystems.join(',')}`);
    }
    assert.ok(intel.frameworks.includes('React'));
    assert.ok(intel.frameworks.includes('Express'));
    assert.ok(intel.frameworks.includes('FastAPI'));
    assert.ok(intel.frameworks.includes('Spring Boot'));
    assert.ok(intel.frameworks.includes('Axum'));
    assert.ok(intel.frameworks.includes('Gin'));

    assert.ok(intel.apiRoutes.some((r) => r.path === '/v1/items' && r.framework === 'Express'));
    assert.ok(intel.apiRoutes.some((r) => r.path === '/health' && r.framework === 'FastAPI/Flask'));
    assert.ok(intel.apiRoutes.some((r) => r.path === '/hello' && r.framework === 'Spring Boot'));
    assert.ok(intel.databaseSchemas.some((s) => s.entities.includes('users')));
    assert.ok(intel.frontendBackendLinks.some((l) => l.backend === '/v1/items'));
    assert.ok(intel.dependencyGraph.circularEdges.length >= 1, 'Expected circular edge a.ts <-> b.ts');
    assert.ok(intel.configEnvVars.includes('PUBLIC_FLAG'));
    assert.ok(intel.configEnvVars.includes('MY_APP_FLAG'));
    assert.equal(intel.configEnvVars.includes('SUPER_SECRET_SHOULD_NOT_SCAN'), false);
    assert.equal(JSON.stringify(intel).includes('do_not_leak_12345'), false);
    assert.equal(intel.dependencyGraph.nodes.some((n) => n.id === 'escape_link.ts'), false);
  } finally {
    cleanup();
  }
});

test('AEI Planner generates structured plans across EN/Tamil/Tanglish and flags protected paths', async () => {
  const { root, cleanup } = makeTempRepo();
  try {
    fs.writeFileSync(path.join(root, 'server.ts'), 'export const x = 1;\n');
    fs.mkdirSync(path.join(root, 'src/ultron'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/ultron/core.py'), 'X = 1\n');
    const repo = analyzeRepository(root);

    const apiPlan = await buildEngineeringPlan('Build a REST API for this application', repo, { useAi: false });
    assert.equal(apiPlan.taskType, 'api_development');
    assert.equal(apiPlan.requiresApproval, true);
    assert.ok(apiPlan.steps.length >= 4);
    assert.ok(apiPlan.rollbackStrategy.includes('/v1/engineering/rollback'));

    const tamilPlan = await buildEngineeringPlan('இந்த code-க்கு test cases எழுது', repo, { useAi: false });
    assert.equal(tamilPlan.taskType, 'test_generation');
    assert.equal(tamilPlan.language, 'ta-IN');

    const protPlan = await buildEngineeringPlan('Modify src/ultron/core.py safely', repo, { useAi: false });
    assert.equal(protPlan.riskClassification, 'critical');
    assert.ok(protPlan.securityConsiderations.some((c) => c.includes('PROTECTED PATH')));
  } finally {
    cleanup();
  }
});

test('AEI Debugger distinguishes confirmed vs probable root causes and enforces bounded repair budget', async () => {
  const { root, cleanup } = makeTempRepo();
  try {
    fs.writeFileSync(path.join(root, 'server.ts'), 'import "./helper";\n');
    fs.writeFileSync(path.join(root, 'helper.ts'), 'export const ok = true;\n');
    const repo = analyzeRepository(root);

    const tsErr = await diagnoseFailure(
      "server.ts(1,8): error TS2305: Module './helper' has no exported member 'missing'.",
      repo,
      { attempt: 1, maxAttempts: 3, useAi: false },
    );
    assert.equal(tsErr.confidence, 'confirmed');
    assert.equal(tsErr.targetFile, 'server.ts');
    assert.equal(tsErr.line, 1);
    assert.equal(tsErr.repairBudget.allowRetry, true);

    const esmErr = await diagnoseFailure(
      "SyntaxError: The requested module './permissionManager.ts' does not provide an export named 'TOOL_SCOPE_MAP'",
      repo,
      { attempt: 3, maxAttempts: 3, useAi: false },
    );
    assert.equal(esmErr.confidence, 'confirmed');
    assert.equal(esmErr.errorCategory, 'module_export_mismatch');
    assert.equal(esmErr.repairBudget.allowRetry, false);

    const stackErr = await diagnoseFailure(
      'Error: boom\n    at handler (server.ts:42:10)',
      repo,
      { useAi: false },
    );
    assert.equal(stackErr.confidence, 'probable');
  } finally {
    cleanup();
  }
});

test('AEI Protected paths, security scanner, and sandbox secret stripping enforce hard boundaries', async () => {
  assert.equal(isProtectedPath('src/ultron/engineering/worker.py'), true);
  assert.equal(isProtectedPath('scripts/start-ultron-linux.sh'), true);
  assert.equal(isProtectedPath('openultron-ydotoold.service'), true);
  assert.equal(isProtectedPath('~/.config/ultron/secrets.env'), true);
  assert.equal(isProtectedPath('server/aeiEngine.ts'), false);

  const fakeSecret = 'AIza' + 'A'.repeat(35);
  const scan = scanContentForSecurity(
    [
      { path: 'src/ultron/foo.py', content: 'x = 1' },
      { path: 'app.ts', content: `const key = "${fakeSecret}";\nspawn("ls", [], { shell: true });` },
    ],
    'patch',
  );
  assert.ok(scan.protectedPathsBlocked.includes('src/ultron/foo.py'));
  assert.ok(scan.summary.blocked >= 2);
  assert.equal(JSON.stringify(scan).includes(fakeSecret), false);

  // Verify real sandboxed execution strips secrets from subprocess environment
  const { root, cleanup } = makeTempRepo();
  const prevSecret = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'SHOULD_NEVER_LEAK_TO_SANDBOX';
  try {
    const repo = analyzeRepository(root);
    repo.testSuites.push({
      id: 'env_check',
      name: 'Env Strip Check',
      category: 'security',
      ecosystem: 'nodejs',
      command: [process.execPath, '-e', 'if (process.env.GEMINI_API_KEY) process.exit(9); console.log("# tests 1\\n# pass 1\\n# fail 0");'],
      cwd: '.',
      available: true,
    });
    const run = await runSelectedTests({ workspaceRoot: root, repo, suiteIds: ['env_check'] });
    assert.equal(run.results[0]?.status, 'passed');
    assert.equal(run.sandboxPolicy.secretsStripped, true);
    assert.equal(run.sandboxPolicy.shellFalse, true);
  } finally {
    if (prevSecret === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevSecret;
    cleanup();
  }
});

test('AEI extends centralized /v1/engineering router, UAE registry, and EN/Tamil/Tanglish intent routing', async (t) => {
  // 1. All 7 specialized agents registered
  assert.equal(AEI_AGENTS.length, 7);

  // 2. UAE Registry exposes AEI capabilities
  const registry = new UniversalToolRegistry();
  for (const id of ['eng_analyze_repo', 'eng_plan_task', 'eng_diagnose_failure', 'eng_select_tests', 'eng_security_scan']) {
    assert.ok(registry.resolve(id), `Expected UAE tool ${id}`);
  }

  // 3. Natural-language EN/Tamil/Tanglish engineering requests route cleanly
  for (const phrase of [
    'Ultron, analyze this project.',
    'Find and fix the bug.',
    'Build a REST API for this application.',
    'Write tests for the authentication module.',
    'Explain the project architecture.',
    'Check security vulnerabilities.',
    'இந்த project-ல இருக்கிற errors fix பண்ணு.',
    'இந்த code-க்கு test cases எழுது.',
  ]) {
    const res = classifyIntent(phrase);
    assert.equal(res.intent, 'developer_task', `Expected developer_task for "${phrase}", got ${res.intent}`);
  }

  // 4. Centralized /v1/engineering router serves AEI routes and blocks protected-path edits (403)
  const { root, cleanup } = makeTempRepo();
  fs.writeFileSync(path.join(root, 'index.ts'), 'export const v = 1;\n');
  const stubBridge = {
    call: async () => ({ status: 'idle', task_id: 'idle' }),
    close: () => {},
  };
  const runtime = createEngineeringRuntime({ workspaceRoot: root, bridge: stubBridge });
  const app = express();
  app.use(express.json());
  app.use('/v1/engineering', runtime.router);
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}/v1/engineering`;

  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    cleanup();
  });

  const intel = await (await fetch(`${base}/intelligence?refresh=1`)).json();
  assert.equal(intel.ok, true);
  assert.ok(intel.intelligence.totalFiles >= 1);

  const agents = await (await fetch(`${base}/agents`)).json();
  assert.equal(agents.agents.length, 7);

  const plan = await (
    await fetch(`${base}/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request: 'Explain the project architecture', useAi: false }),
    })
  ).json();
  assert.equal(plan.ok, true);
  assert.equal(plan.plan.taskType, 'documentation');

  const dbg = await (
    await fetch(`${base}/debug`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'index.ts(1,1): error TS1005: Expected semicolon.', useAi: false }),
    })
  ).json();
  assert.equal(dbg.ok, true);
  assert.equal(dbg.diagnosis.confidence, 'confirmed');

  const blocked = await fetch(`${base}/tasks/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      request: 'Edit protected file',
      planned_edits: [{ path: 'src/ultron/engineering/worker.py', content: '# blocked' }],
    }),
  });
  assert.equal(blocked.status, 403);

  const sel = selectTestsForChanges(['frontend/App.tsx'], intel.intelligence);
  assert.ok(Array.isArray(sel));
});
