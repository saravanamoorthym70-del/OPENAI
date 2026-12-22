#!/usr/bin/env node
/**
 * Reproducible Mock Installation, Security, Provider Fallback & Transactional
 * Rollback Test Harness for ULTRON NVIDIA Migration v3.
 *
 * Zero external npm dependencies. Zero real API keys. Zero live network calls.
 * Operates exclusively in temporary directories and cleans up automatically.
 *
 * Usage:
 *   node ./tests/run-v3-test-harness.mjs
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");
const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-v3-harness-"));
let passed = 0;

function sha(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function snapshotDir(dir) {
  const out = {};
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      const rel = path.relative(dir, full);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) out[rel] = `SYMLINK:${fs.readlinkSync(full)}`;
      else if (st.isDirectory()) walk(full);
      else out[rel] = sha(full);
    }
  };
  walk(dir);
  return out;
}

function makeEnv(homeDir, extra = {}) {
  return {
    ...process.env,
    HOME: homeDir,
    ULTRON_BACKUP_DIR: path.join(homeDir, ".ultron-nvidia-migration-backups"),
    ULTRON_SECRETS_FILE: path.join(homeDir, ".config", "ultron", "secrets.env"),
    ...extra,
  };
}

function run(cmd, args, env, expectOk = true) {
  const res = spawnSync(cmd, args, { env, encoding: "utf8" });
  if (expectOk && res.status !== 0) {
    throw new Error(
      `Expected exit 0 from ${cmd} ${args.join(" ")}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
  }
  if (!expectOk && res.status === 0) {
    throw new Error(
      `Expected non-zero exit from ${cmd} ${args.join(" ")}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
  }
  return res;
}

function createMockRepo(baseDir) {
  const repo = path.join(baseDir, "OpenUltron-Complete-Source");
  fs.mkdirSync(path.join(repo, "src/ultron/server"), { recursive: true });
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(repo, "server"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".ultron"), { recursive: true });
  fs.chmodSync(baseDir, 0o700);

  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\ndist/\n");
  fs.writeFileSync(path.join(repo, "src/ultron/server/linux_desktop_control.py"), "# protected python backend\n");
  fs.writeFileSync(path.join(repo, "scripts/start-ultron-linux.sh"), "#!/bin/bash\n# protected\n");
  fs.writeFileSync(path.join(repo, "scripts/start-ultron-unified.sh"), "#!/bin/bash\n# protected\n");
  fs.writeFileSync(path.join(repo, "openultron-ydotoold.service"), "[Unit]\nDescription=protected\n");
  fs.writeFileSync(path.join(repo, "scripts/ultron-health-check.sh"), "#!/bin/bash\n# protected\n");
  fs.writeFileSync(path.join(repo, ".ultron/memory.json"), '{"user":"preserved"}\n');
  fs.writeFileSync(path.join(repo, "agent-pairing.json"), '{"paired":true}\n');
  fs.writeFileSync(path.join(repo, "user-custom-note.txt"), "keep my edits\n");

  fs.writeFileSync(
    path.join(repo, "server/safety.ts"),
    `export function redactSecrets(input: string): string {
  if (!input) return input;
  return input
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_GOOGLE_KEY]")
    .replace(/\\bsk-[0-9A-Za-z_-]{16,}\\b/g, "[REDACTED_API_KEY]");
}
`,
  );

  fs.writeFileSync(
    path.join(repo, "server.ts"),
    `import express from 'express';
import { createCompanionRuntime } from './server/companionRouter.ts';
import { createEngineeringRuntime } from './server/engineeringRouter.ts';

export function buildApp() {
  const app = express();
  const models = [{ id: 'qwen3:8b' }];
  const companion = createCompanionRuntime();

  app.get('/v1/models', (_req, res) => {
    res.json({ object: 'list', data: models });
  });

  app.get('/v1/recommended-model', (_req, res) => {
    res.json({
      model: models[0]?.id ?? 'qwen3:8b',
      reason: 'Balanced default for Ultron web preview',
    });
  });

  return app;
}
`,
  );

  fs.writeFileSync(
    path.join(repo, "server/companionRouter.ts"),
    `import {
  streamCompanionReply,
  checkOllamaStatus,
  isGeminiConfigured,
} from "./gemini.ts";

export interface CompanionRuntime {
  getActiveAiProvider: () => Promise<{
    provider: "gemini" | "ollama" | "unconfigured";
    model: string;
    ollamaReachable: boolean;
    ollamaBaseUrl: string;
  }>;
  streamConversation: (params: {
    messages: Array<{ role: "user" | "assistant"; content: string }>;
    language: string;
    includeScreenContext?: boolean;
    signal?: AbortSignal;
    onDelta: (delta: string) => void;
  }) => Promise<{ provider: "gemini" | "ollama" | "unconfigured"; model: string; interrupted?: boolean }>;
}

export function createCompanionRuntime(): CompanionRuntime {
  const activeControllers = new Set<AbortController>();
  const localAgent = null;
  const deps = { getInterruptGeneration: () => 0 };

  const getActiveAiProvider = async () => {
    const ollamaUrl = process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434";
    const ollamaModel = process.env.OLLAMA_MODEL?.trim() || "qwen3.5:2b";

    if (isGeminiConfigured()) {
      return {
        provider: "gemini" as const,
        model: "gemini-4-hydrogen",
        ollamaReachable: false,
        ollamaBaseUrl: ollamaUrl,
      };
    }

    const ollama = await checkOllamaStatus(ollamaUrl);
    if (ollama.reachable) {
      return {
        provider: "ollama" as const,
        model: ollamaModel,
        ollamaReachable: true,
        ollamaBaseUrl: ollama.baseUrl,
      };
    }

    return {
      provider: "unconfigured" as const,
      model: "none",
      ollamaReachable: false,
      ollamaBaseUrl: ollama.baseUrl,
    };
  };

  const streamConversation: CompanionRuntime["streamConversation"] = async (params) => {
    const startGen = deps.getInterruptGeneration();
    const controller = new AbortController();
    activeControllers.add(controller);
    const ocrText = undefined;
    const accessibilitySummary = undefined;
    try {
      if (isGeminiConfigured()) {
        for await (const chunk of streamCompanionReply({
          messages: params.messages,
          language: params.language,
          ocrText,
          accessibilitySummary,
          localAgentConnected: Boolean(localAgent),
          signal: controller.signal,
        })) {
          if (controller.signal.aborted || deps.getInterruptGeneration() !== startGen) {
            return { provider: "gemini", model: "gemini-4-hydrogen", interrupted: true };
          }
          if (chunk.delta) params.onDelta(chunk.delta);
        }
        return { provider: "gemini", model: "gemini-4-hydrogen" };
      }
      return { provider: "unconfigured", model: "none" };
    } finally {
      activeControllers.delete(controller);
    }
  };

  return { getActiveAiProvider, streamConversation };
}
`,
  );

  return repo;
}

function testCase(name, fn) {
  fn();
  passed += 1;
  console.log(`[PASS ${String(passed).padStart(2, "0")}] ${name}`);
}

try {
  // 1. Package-only verification
  testCase("Package-only verify-nvidia-migration.sh passes", () => {
    const h = path.join(rootTmp, "h1");
    fs.mkdirSync(h, { recursive: true, mode: 0o700 });
    run(path.join(pkgDir, "verify-nvidia-migration.sh"), [], makeEnv(h), true);
  });

  // 2. Unit tests (secretsLoader, nvidia, providerRouting) in isolated layout
  testCase("All mocked Node unit tests pass (secretsLoader, nvidia, providerRouting)", () => {
    const u = path.join(rootTmp, "unit");
    fs.mkdirSync(path.join(u, "server"), { recursive: true, mode: 0o700 });
    fs.cpSync(path.join(pkgDir, "new_files/server"), path.join(u, "server"), { recursive: true });
    fs.writeFileSync(
      path.join(u, "server/safety.ts"),
      `export function redactSecrets(input: string): string {
  return input
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_GOOGLE_KEY]")
    .replace(/\\bnvapi-[0-9A-Za-z_-]{20,}\\b/gi, "[REDACTED_NVIDIA_KEY]");
}
`,
    );
    const res = run(
      "node",
      [
        "--experimental-strip-types",
        "--test",
        path.join(u, "server/secretsLoader.test.ts"),
        path.join(u, "server/nvidia.test.ts"),
        path.join(u, "server/providerRouting.test.ts"),
      ],
      makeEnv(u),
      true,
    );
    assert.match(res.stdout, /# fail 0/);
  });

  // 3-10. Preflight zero-write rejections
  testCase("Installer rejects symlinked ~/.config parent with ZERO writes/backups", () => {
    const h = path.join(rootTmp, "h_sym_cfg");
    fs.mkdirSync(h, { recursive: true, mode: 0o700 });
    const repo = createMockRepo(h);
    const decoy = path.join(rootTmp, "decoy_cfg");
    fs.mkdirSync(decoy, { recursive: true });
    fs.symlinkSync(decoy, path.join(h, ".config"));
    const before = snapshotDir(repo);
    const env = makeEnv(h);
    const res = run(path.join(pkgDir, "install-nvidia-migration.sh"), [repo, "--init-secrets-template"], env, false);
    assert.match(res.stderr, /symlinked secrets directory or parent/);
    assert.deepEqual(snapshotDir(repo), before);
    assert.equal(fs.existsSync(env.ULTRON_BACKUP_DIR), false);
  });

  testCase("Installer rejects symlinked ~/.config/ultron dir with ZERO writes/backups", () => {
    const h = path.join(rootTmp, "h_sym_ultron");
    fs.mkdirSync(path.join(h, ".config"), { recursive: true, mode: 0o700 });
    const repo = createMockRepo(h);
    const decoy = path.join(rootTmp, "decoy_ultron");
    fs.mkdirSync(decoy, { recursive: true });
    fs.symlinkSync(decoy, path.join(h, ".config", "ultron"));
    const before = snapshotDir(repo);
    const env = makeEnv(h);
    const res = run(path.join(pkgDir, "install-nvidia-migration.sh"), [repo, "--init-secrets-template"], env, false);
    assert.match(res.stderr, /symlinked secrets directory or parent/);
    assert.deepEqual(snapshotDir(repo), before);
    assert.equal(fs.existsSync(env.ULTRON_BACKUP_DIR), false);
  });

  testCase("Installer rejects symlinked secrets.env with ZERO writes/backups", () => {
    const h = path.join(rootTmp, "h_sym_secfile");
    fs.mkdirSync(path.join(h, ".config", "ultron"), { recursive: true, mode: 0o700 });
    const repo = createMockRepo(h);
    const real = path.join(rootTmp, "real_sec");
    fs.writeFileSync(real, "X=1\n");
    fs.symlinkSync(real, path.join(h, ".config", "ultron", "secrets.env"));
    const before = snapshotDir(repo);
    const env = makeEnv(h);
    const res = run(path.join(pkgDir, "install-nvidia-migration.sh"), [repo, "--init-secrets-template"], env, false);
    assert.match(res.stderr, /symlinked secrets file/);
    assert.deepEqual(snapshotDir(repo), before);
    assert.equal(fs.existsSync(env.ULTRON_BACKUP_DIR), false);
  });

  testCase("Installer rejects symlinked repository root with ZERO writes/backups", () => {
    const h = path.join(rootTmp, "h_sym_root");
    fs.mkdirSync(h, { recursive: true, mode: 0o700 });
    const realRepo = createMockRepo(h);
    const symRepo = path.join(h, "sym-repo");
    fs.symlinkSync(realRepo, symRepo);
    const before = snapshotDir(realRepo);
    const env = makeEnv(h);
    const res = run(path.join(pkgDir, "install-nvidia-migration.sh"), [symRepo], env, false);
    assert.match(res.stderr, /symlinked target repository root/);
    assert.deepEqual(snapshotDir(realRepo), before);
    assert.equal(fs.existsSync(env.ULTRON_BACKUP_DIR), false);
  });

  testCase("Installer rejects symlinked backup root and unsafe backup root paths", () => {
    const h = path.join(rootTmp, "h_bad_broot");
    fs.mkdirSync(h, { recursive: true, mode: 0o700 });
    const repo = createMockRepo(h);
    const decoy = path.join(rootTmp, "decoy_broot");
    fs.mkdirSync(decoy, { recursive: true });
    const symBroot = path.join(h, "sym-broot");
    fs.symlinkSync(decoy, symBroot);
    const before = snapshotDir(repo);
    const r1 = run(
      path.join(pkgDir, "install-nvidia-migration.sh"),
      [repo],
      makeEnv(h, { ULTRON_BACKUP_DIR: symBroot }),
      false,
    );
    assert.match(r1.stderr, /symlinked backup root/);
    assert.deepEqual(snapshotDir(repo), before);

    const r2 = run(
      path.join(pkgDir, "install-nvidia-migration.sh"),
      [repo],
      makeEnv(h, { ULTRON_BACKUP_DIR: repo }),
      false,
    );
    assert.match(r2.stderr, /unsafe backup root/);
    assert.deepEqual(snapshotDir(repo), before);
  });

  testCase("Installer rejects symlinked .gitignore and repo destination subdirs", () => {
    const h = path.join(rootTmp, "h_sym_gi");
    fs.mkdirSync(h, { recursive: true, mode: 0o700 });
    const repo = createMockRepo(h);
    const realGi = path.join(rootTmp, "real_gi");
    fs.writeFileSync(realGi, "node_modules/\n");
    fs.unlinkSync(path.join(repo, ".gitignore"));
    fs.symlinkSync(realGi, path.join(repo, ".gitignore"));
    const res1 = run(path.join(pkgDir, "install-nvidia-migration.sh"), [repo], makeEnv(h), false);
    assert.match(res1.stderr, /symbolic link \.gitignore/);

    fs.unlinkSync(path.join(repo, ".gitignore"));
    fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
    const decoyScripts = path.join(rootTmp, "decoy_scripts");
    fs.mkdirSync(decoyScripts, { recursive: true });
    fs.rmSync(path.join(repo, "scripts"), { recursive: true, force: true });
    fs.symlinkSync(decoyScripts, path.join(repo, "scripts"));
    const res2 = run(path.join(pkgDir, "install-nvidia-migration.sh"), [repo], makeEnv(h), false);
    assert.match(res2.stderr, /symbolic link directory in target repo/);
  });

  testCase("Installer rejects missing server/safety.ts or missing redactSecrets export", () => {
    const h = path.join(rootTmp, "h_safety");
    fs.mkdirSync(h, { recursive: true, mode: 0o700 });
    const repo = createMockRepo(h);
    fs.unlinkSync(path.join(repo, "server/safety.ts"));
    const r1 = run(path.join(pkgDir, "install-nvidia-migration.sh"), [repo], makeEnv(h), false);
    assert.match(r1.stderr, /Required dependency missing/);

    fs.writeFileSync(path.join(repo, "server/safety.ts"), "export function other() {}\n");
    const r2 = run(path.join(pkgDir, "install-nvidia-migration.sh"), [repo], makeEnv(h), false);
    assert.match(r2.stderr, /does not export redactSecrets/);
  });

  testCase("Installer rejects ambiguous server.ts anchor BEFORE additive writes", () => {
    const h = path.join(rootTmp, "h_ambig");
    fs.mkdirSync(h, { recursive: true, mode: 0o700 });
    const repo = createMockRepo(h);
    fs.appendFileSync(path.join(repo, "server.ts"), "\napp.get('/v1/recommended-model', () => {});\n");
    const before = snapshotDir(repo);
    const env = makeEnv(h);
    const res = run(path.join(pkgDir, "install-nvidia-migration.sh"), [repo, "--apply-integration"], env, false);
    assert.match(res.stderr, /Ambiguous \/v1\/recommended-model/);
    assert.deepEqual(snapshotDir(repo), before);
    assert.equal(fs.existsSync(env.ULTRON_BACKUP_DIR), false);
  });

  // 11. WHOLE-INSTALL TRANSACTIONAL ROLLBACK (failure AFTER additive copy + .gitignore edit!)
  testCase("Transactional rollback restores .gitignore & removes added files when integration fails post-copy", () => {
    const h = path.join(rootTmp, "h_tx_rollback");
    fs.mkdirSync(h, { recursive: true, mode: 0o700 });
    const repo = createMockRepo(h);
    const existingSecretsDir = path.join(h, ".config", "ultron");
    fs.mkdirSync(existingSecretsDir, { recursive: true, mode: 0o700 });
    const existingSecretsFile = path.join(existingSecretsDir, "secrets.env");
    fs.writeFileSync(existingSecretsFile, "# existing user secrets\nGEMINI_API_KEY=\n", { mode: 0o600 });

    const beforeRepo = snapshotDir(repo);
    const beforeSecretsSha = sha(existingSecretsFile);

    // Shim node ONLY for this test so --preflight succeeds, then --apply fails
    // AFTER additive files and .gitignore were written — exercising the real trap rollback!
    const shimDir = path.join(rootTmp, "shim-bin");
    fs.mkdirSync(shimDir, { recursive: true });
    const realNode = process.execPath;
    const shimPath = path.join(shimDir, "node");
    fs.writeFileSync(
      shimPath,
      `#!/usr/bin/env bash
for a in "$@"; do
  if [[ "$a" == "--apply" ]]; then
    echo "[SIMULATED FAILURE] integration apply failed after additive copy" >&2
    exit 42
  fi
done
exec "${realNode}" "$@"
`,
      { mode: 0o755 },
    );

    const env = makeEnv(h, { PATH: `${shimDir}:${process.env.PATH}` });
    const res = run(
      path.join(pkgDir, "install-nvidia-migration.sh"),
      [repo, "--init-secrets-template", "--apply-integration"],
      env,
      false,
    );
    assert.match(res.stderr, /\[ROLLBACK\] Complete/);
    assert.match(res.stderr, /\.gitignore \(sha256 verified\)/);
    assert.deepEqual(snapshotDir(repo), beforeRepo);
    assert.equal(sha(existingSecretsFile), beforeSecretsSha);
  });

  // 12. Standalone integrator safety tests (symlinked repo, bad backup dirs, unsafe manifests)
  testCase("Standalone integrator rejects symlinked repo root, unsafe backup dirs, and tampered/unsafe manifests", () => {
    const h = path.join(rootTmp, "h_int_safety");
    fs.mkdirSync(h, { recursive: true, mode: 0o700 });
    const repo = createMockRepo(h);
    const symRepo = path.join(h, "sym-repo");
    fs.symlinkSync(repo, symRepo);
    const env = makeEnv(h);

    // A. Symlinked repo root
    const rSym = run("node", [path.join(pkgDir, "integrate-nvidia-provider.mjs"), symRepo, "--dry-run"], env, false);
    assert.match(rSym.stderr, /symlinked repository root/);

    // B. Backup root pointing to repo root
    const rBroot = run(
      "node",
      [path.join(pkgDir, "integrate-nvidia-provider.mjs"), repo, "--dry-run"],
      makeEnv(h, { ULTRON_BACKUP_DIR: repo }),
      false,
    );
    assert.match(rBroot.stderr, /unsafe backup root/);

    // C. Apply cleanly so we have a real manifest to tamper copies of
    run("node", [path.join(pkgDir, "integrate-nvidia-provider.mjs"), repo, "--apply", "--allow-missing-additive"], env, true);
    const realIntName = fs.readdirSync(env.ULTRON_BACKUP_DIR).find((n) => n.startsWith("integration-"));
    const realIntDir = path.join(env.ULTRON_BACKUP_DIR, realIntName);

    // D. Missing checksums_before.json rejected
    const badNoSum = path.join(env.ULTRON_BACKUP_DIR, "integration-nosum");
    fs.cpSync(realIntDir, badNoSum, { recursive: true });
    fs.unlinkSync(path.join(badNoSum, "checksums_before.json"));
    const rNoSum = run(
      "node",
      [path.join(pkgDir, "integrate-nvidia-provider.mjs"), repo, "--rollback", `--backup-dir=${badNoSum}`],
      env,
      false,
    );
    assert.match(rNoSum.stderr, /missing .*checksums_before\.json/);

    // E. Tampered backup copy SHA-256 rejected
    const badTamper = path.join(env.ULTRON_BACKUP_DIR, "integration-tamper");
    fs.cpSync(realIntDir, badTamper, { recursive: true });
    fs.appendFileSync(path.join(badTamper, "orig/server/safety.ts"), "\n// tampered\n");
    const rTamper = run(
      "node",
      [path.join(pkgDir, "integrate-nvidia-provider.mjs"), repo, "--rollback", `--backup-dir=${badTamper}`],
      env,
      false,
    );
    assert.match(rTamper.stderr, /checksum mismatch/);

    // F. Non-allowlisted path inside modified_files.txt rejected
    const badAllow = path.join(env.ULTRON_BACKUP_DIR, "integration-nonallow");
    fs.cpSync(realIntDir, badAllow, { recursive: true });
    fs.appendFileSync(path.join(badAllow, "modified_files.txt"), "src/ultron/server/linux_desktop_control.py\n");
    const rAllow = run(
      "node",
      [path.join(pkgDir, "integrate-nvidia-provider.mjs"), repo, "--rollback", `--backup-dir=${badAllow}`],
      env,
      false,
    );
    assert.match(rAllow.stderr, /non-allowlisted/);

    // G. Symlinked manifest file rejected
    const badSymMf = path.join(env.ULTRON_BACKUP_DIR, "integration-symmf");
    fs.cpSync(realIntDir, badSymMf, { recursive: true });
    const decoyMf = path.join(rootTmp, "decoy_mf");
    fs.writeFileSync(decoyMf, "server/safety.ts\n");
    fs.unlinkSync(path.join(badSymMf, "modified_files.txt"));
    fs.symlinkSync(decoyMf, path.join(badSymMf, "modified_files.txt"));
    const rSymMf = run(
      "node",
      [path.join(pkgDir, "integrate-nvidia-provider.mjs"), repo, "--rollback", `--backup-dir=${badSymMf}`],
      env,
      false,
    );
    assert.match(rSymMf.stderr, /symlink detected/);

    // H. Clean rollback still succeeds and verifies checksums
    const rGood = run(
      "node",
      [path.join(pkgDir, "integrate-nvidia-provider.mjs"), repo, "--rollback", `--backup-dir=${realIntDir}`],
      env,
      true,
    );
    assert.match(rGood.stdout, /sha256 verified/);
  });

  // 13. Full happy path: dry-run -> install + 0600 template + integration -> verify -> idempotency -> cross-repo refusal -> full rollback
  testCase("Full happy path: dry-run, install, integration (Gemini->NVIDIA->Ollama), verify, idempotency, rollback", () => {
    const h = path.join(rootTmp, "h_full");
    fs.mkdirSync(h, { recursive: true, mode: 0o700 });
    const repo = createMockRepo(h);
    const otherRepo = createMockRepo(path.join(rootTmp, "other"));
    const origSnap = snapshotDir(repo);
    const env = makeEnv(h);

    run(
      path.join(pkgDir, "install-nvidia-migration.sh"),
      [repo, "--dry-run", "--init-secrets-template", "--apply-integration"],
      env,
      true,
    );
    assert.deepEqual(snapshotDir(repo), origSnap);
    assert.equal(fs.existsSync(env.ULTRON_BACKUP_DIR), false);

    run(
      path.join(pkgDir, "install-nvidia-migration.sh"),
      [repo, "--init-secrets-template", "--apply-integration"],
      env,
      true,
    );
    assert.equal((fs.statSync(path.dirname(env.ULTRON_SECRETS_FILE)).mode & 0o777).toString(8), "700");
    assert.equal((fs.statSync(env.ULTRON_SECRETS_FILE).mode & 0o777).toString(8), "600");

    // Verify protected files untouched
    for (const prot of [
      "src/ultron/server/linux_desktop_control.py",
      "scripts/start-ultron-linux.sh",
      "scripts/start-ultron-unified.sh",
      "openultron-ydotoold.service",
      "scripts/ultron-health-check.sh",
      ".ultron/memory.json",
      "agent-pairing.json",
      "user-custom-note.txt",
    ]) {
      assert.equal(sha(path.join(repo, prot)), origSnap[prot], `Protected file modified: ${prot}`);
    }

    // Verify v3 full cascade markers inside patched files
    const patchedRouter = fs.readFileSync(path.join(repo, "server/companionRouter.ts"), "utf8");
    assert.ok(patchedRouter.includes("catch (geminiErr)"));
    assert.ok(patchedRouter.includes("catch (nvidiaErr)"));
    assert.ok(patchedRouter.includes("yieldedGemini"));
    assert.ok(patchedRouter.includes("yieldedNvidia"));

    // Verify suite inside installed mock repo
    run(path.join(pkgDir, "verify-nvidia-migration.sh"), [repo], env, true);

    // Idempotency & preserve existing secrets.env
    const backupsBefore = fs.readdirSync(env.ULTRON_BACKUP_DIR).sort();
    fs.writeFileSync(env.ULTRON_SECRETS_FILE, "# user custom\nNVIDIA_API_KEY_1=\n", { mode: 0o600 });
    const rerun = run(
      path.join(pkgDir, "install-nvidia-migration.sh"),
      [repo, "--init-secrets-template", "--apply-integration"],
      env,
      true,
    );
    assert.match(rerun.stdout, /PRESERVED/);
    assert.match(rerun.stdout, /already up to date/);
    assert.deepEqual(fs.readdirSync(env.ULTRON_BACKUP_DIR).sort(), backupsBefore);

    // Cross-repo rollback refusal
    run("node", [path.join(pkgDir, "integrate-nvidia-provider.mjs"), otherRepo, "--rollback"], env, false);
    run(path.join(pkgDir, "rollback-nvidia-migration.sh"), [otherRepo], env, false);

    // Full rollback restores EXACT original snapshot & preserves secrets.env
    const intDir = path.join(
      env.ULTRON_BACKUP_DIR,
      backupsBefore.find((n) => n.startsWith("integration-")),
    );
    run(path.join(pkgDir, "rollback-nvidia-migration.sh"), [repo, `--backup-dir=${intDir}`], env, true);
    run(path.join(pkgDir, "rollback-nvidia-migration.sh"), [repo], env, true);
    assert.deepEqual(snapshotDir(repo), origSnap);
    assert.ok(fs.readFileSync(env.ULTRON_SECRETS_FILE, "utf8").includes("# user custom"));
  });

  console.log(`\nALL_V3_HARNESS_TESTS_PASSED: ${passed}/13`);
} finally {
  fs.rmSync(rootTmp, { recursive: true, force: true });
}
