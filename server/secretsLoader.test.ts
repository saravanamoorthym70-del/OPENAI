import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  _resetSecretsLoaderStateForTest,
  inspectSecretsFileSecurity,
  loadUserSecretsFile,
  parseEnvContent,
} from "./secretsLoader.ts";
import { runProviderHealthCheck } from "./nvidiaHealthCheck.ts";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ultron-secrets-test-"));
}

test("parseEnvContent accepts allowlisted keys, strips quotes/export, ignores unsafe/unknown entries", () => {
  const parsed = parseEnvContent(`
# comment line
export GEMINI_API_KEY="mock-gemini-value"
NVIDIA_API_KEY_1='nvapi-mock-key-one-0000000000001'
NVIDIABuild-Autogen-42=nvapi-mock-key-two-0000000000002
UNKNOWN_VAR=should-be-ignored
NVIDIA_API_KEY_2=$(cat /etc/passwd)
NVIDIA_MODEL=meta/llama-3.3-70b-instruct
OMNIROUTE_URL=http://127.0.0.1:20128
OMNIROUTE_MODEL=ultron-free
OMNIROUTE_MODELS=ultron-free,qwen
OMNIROUTE_API_KEY=omni-mock-key-0001
ULTRON_REASONING_EFFORT=low
`);

  const map = new Map(parsed.entries.map((e) => [e.key, e.value]));
  assert.equal(map.get("GEMINI_API_KEY"), "mock-gemini-value");
  assert.equal(map.get("NVIDIA_API_KEY_1"), "nvapi-mock-key-one-0000000000001");
  assert.equal(map.get("NVIDIABuild-Autogen-42"), "nvapi-mock-key-two-0000000000002");
  assert.equal(map.get("NVIDIA_MODEL"), "meta/llama-3.3-70b-instruct");
  assert.equal(map.get("OMNIROUTE_URL"), "http://127.0.0.1:20128");
  assert.equal(map.get("OMNIROUTE_MODEL"), "ultron-free");
  assert.equal(map.get("OMNIROUTE_MODELS"), "ultron-free,qwen");
  assert.equal(map.get("OMNIROUTE_API_KEY"), "omni-mock-key-0001");
  assert.equal(map.get("ULTRON_REASONING_EFFORT"), "low");
  assert.equal(map.has("UNKNOWN_VAR"), false);
  assert.equal(map.has("NVIDIA_API_KEY_2"), false);
  assert.ok(parsed.ignoredKeys.includes("UNKNOWN_VAR"));
  assert.ok(parsed.ignoredKeys.includes("NVIDIA_API_KEY_2"));
});

test("loadUserSecretsFile enforces 0600 permissions, rejects symlinks, and respects env precedence", () => {
  const dir = makeTempDir();
  try {
    _resetSecretsLoaderStateForTest();

    // 1. Insecure 0644 permissions must be refused
    const insecureFile = path.join(dir, "insecure.env");
    fs.writeFileSync(insecureFile, "NVIDIA_API_KEY_1=nvapi-mock-insecure-000000000001\n", { mode: 0o644 });
    fs.chmodSync(insecureFile, 0o644);
    const insecureEnv: NodeJS.ProcessEnv = {};
    const insecureRes = loadUserSecretsFile({ filePath: insecureFile, targetEnv: insecureEnv });
    assert.equal(insecureRes.loaded, false);
    assert.equal(insecureRes.permissionsOk, false);
    assert.ok(insecureRes.error?.includes("chmod 600"));
    assert.equal(insecureEnv.NVIDIA_API_KEY_1, undefined);

    // 2. Symlink must be refused even if target is 0600
    const safeFile = path.join(dir, "secrets.env");
    fs.writeFileSync(
      safeFile,
      [
        "GEMINI_API_KEY=mock-gemini-from-file",
        "NVIDIA_API_KEY_1=nvapi-mock-primary-from-file-0001",
        "NVIDIA_API_KEY_2=nvapi-mock-secondary-from-file-02",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    fs.chmodSync(safeFile, 0o600);

    const linkFile = path.join(dir, "link.env");
    fs.symlinkSync(safeFile, linkFile);
    const linkCheck = inspectSecretsFileSecurity(linkFile);
    assert.equal(linkCheck.isSymlink, true);
    assert.ok(linkCheck.error?.includes("symbolic link"));

    // 3. Valid 0600 file loads cleanly without overwriting pre-existing env vars
    const targetEnv: NodeJS.ProcessEnv = {
      GEMINI_API_KEY: "mock-gemini-from-env",
    };
    const okRes = loadUserSecretsFile({ filePath: safeFile, targetEnv, recordGlobalState: false });
    assert.equal(okRes.loaded, true);
    assert.equal(okRes.permissionsOk, true);
    assert.equal(okRes.ownerOk, true);
    assert.equal(okRes.modeOctal, "0600");
    assert.equal(targetEnv.GEMINI_API_KEY, "mock-gemini-from-env");
    assert.equal(targetEnv.NVIDIA_API_KEY_1, "nvapi-mock-primary-from-file-0001");
    assert.equal(targetEnv.NVIDIA_API_KEY_2, "nvapi-mock-secondary-from-file-02");
    assert.ok(okRes.skippedExistingEnvNames.includes("GEMINI_API_KEY"));
    assert.ok(!JSON.stringify(okRes).includes("nvapi-mock-primary-from-file-0001"));
    assert.ok(!JSON.stringify(okRes).includes("mock-gemini-from-env"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runProviderHealthCheck verifies config, preserves Gemini primary, and never reveals secrets", async () => {
  const dir = makeTempDir();
  const prevEnv = { ...process.env };
  try {
    _resetSecretsLoaderStateForTest();
    delete process.env.GEMINI_API_KEY;
    delete process.env["NVIDIABuild-Autogen-11"];
    delete process.env["NVIDIABuild-Autogen-42"];
    delete process.env.NVIDIA_API_KEY_1;
    delete process.env.NVIDIA_API_KEY_2;
    delete process.env.NVIDIA_API_KEY;
    delete process.env.ULTRON_PREFER_PROVIDER;

    fs.writeFileSync(path.join(dir, ".gitignore"), ".env\nsecrets.env\n", "utf8");
    const secretsFile = path.join(dir, "secrets.env");
    fs.writeFileSync(
      secretsFile,
      [
        "GEMINI_API_KEY=mock-gemini-secret-99999999",
        "NVIDIA_API_KEY_1=nvapi-mock-healthcheck-secret-111111",
        "NVIDIA_API_KEY_2=nvapi-mock-healthcheck-secret-222222",
      ].join("\n"),
      { mode: 0o600 },
    );
    fs.chmodSync(secretsFile, 0o600);

    const report = await runProviderHealthCheck({
      secretsFile,
      repoDir: dir,
      skipOllama: true,
      live: false,
    });

    assert.equal(report.overallStatus, "ok");
    assert.equal(report.liveApiVerified, false);
    assert.equal(report.secretsFile.permissionsOk, true);
    assert.equal(report.secretsFile.modeOctal, "0600");
    assert.equal(report.gitignore.coversDotEnv, true);
    assert.equal(report.gitignore.coversSecretsEnv, true);
    assert.equal(report.providers.resolvedActiveProvider, "gemini");
    assert.equal(report.providers.gemini.configured, true);
    assert.equal(report.providers.gemini.source, "secrets_file");
    assert.equal(report.providers.nvidia.primaryConfigured, true);
    assert.equal(report.providers.nvidia.secondaryConfigured, true);
    assert.equal(report.providers.nvidia.primarySource, "secrets_file");

    const serialized = JSON.stringify(report);
    assert.ok(!serialized.includes("mock-gemini-secret-99999999"));
    assert.ok(!serialized.includes("nvapi-mock-healthcheck-secret-111111"));
    assert.ok(!serialized.includes("nvapi-mock-healthcheck-secret-222222"));
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in prevEnv)) delete process.env[key];
    }
    Object.assign(process.env, prevEnv);
    _resetSecretsLoaderStateForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
