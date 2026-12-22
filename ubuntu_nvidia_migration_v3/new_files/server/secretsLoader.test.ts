import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  _resetSecretsLoaderStateForTest,
  inspectParentDirectoriesSecurity,
  inspectSecretsFileSecurity,
  loadUserSecretsFile,
  parseEnvContent,
} from "./secretsLoader.ts";
import { runProviderHealthCheck } from "./nvidiaHealthCheck.ts";

function makeTempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-secrets-v3-"));
  fs.chmodSync(d, 0o700);
  return d;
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
`);

  const map = new Map(parsed.entries.map((e) => [e.key, e.value]));
  assert.equal(map.get("GEMINI_API_KEY"), "mock-gemini-value");
  assert.equal(map.get("NVIDIA_API_KEY_1"), "nvapi-mock-key-one-0000000000001");
  assert.equal(map.get("NVIDIABuild-Autogen-42"), "nvapi-mock-key-two-0000000000002");
  assert.equal(map.get("NVIDIA_MODEL"), "meta/llama-3.3-70b-instruct");
  assert.equal(map.has("UNKNOWN_VAR"), false);
  assert.equal(map.has("NVIDIA_API_KEY_2"), false);
  assert.ok(parsed.ignoredKeys.includes("UNKNOWN_VAR"));
  assert.ok(parsed.ignoredKeys.includes("NVIDIA_API_KEY_2"));
});

test("loadUserSecretsFile enforces 0600 file perms, 0700 dir perms, rejects symlinks & respects env precedence", () => {
  const home = makeTempDir();
  try {
    _resetSecretsLoaderStateForTest();
    const cfgDir = path.join(home, ".config");
    const ultronDir = path.join(cfgDir, "ultron");
    fs.mkdirSync(ultronDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(cfgDir, 0o755);
    fs.chmodSync(ultronDir, 0o700);

    // 1. Insecure 0644 file permissions must be refused
    const insecureFile = path.join(ultronDir, "insecure.env");
    fs.writeFileSync(insecureFile, "NVIDIA_API_KEY_1=nvapi-mock-insecure-000000000001\n", { mode: 0o644 });
    fs.chmodSync(insecureFile, 0o644);
    const insecureEnv: NodeJS.ProcessEnv = {};
    const insecureRes = loadUserSecretsFile({ filePath: insecureFile, targetEnv: insecureEnv, homeDir: home });
    assert.equal(insecureRes.loaded, false);
    assert.equal(insecureRes.permissionsOk, false);
    assert.ok(insecureRes.error?.includes("chmod 600"));
    assert.equal(insecureEnv.NVIDIA_API_KEY_1, undefined);

    // 2. Symlink file must be refused even if target is 0600
    const safeFile = path.join(ultronDir, "secrets.env");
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

    const linkFile = path.join(ultronDir, "link.env");
    fs.symlinkSync(safeFile, linkFile);
    const linkCheck = inspectSecretsFileSecurity(linkFile, { homeDir: home });
    assert.equal(linkCheck.isSymlink, true);
    assert.ok(linkCheck.error?.includes("symbolic link"));

    // 3. Oversized file (> 64 KiB) must be refused
    const bigFile = path.join(ultronDir, "big.env");
    fs.writeFileSync(bigFile, "# " + "a".repeat(70 * 1024), { mode: 0o600 });
    fs.chmodSync(bigFile, 0o600);
    const bigRes = loadUserSecretsFile({ filePath: bigFile, targetEnv: {}, homeDir: home });
    assert.equal(bigRes.loaded, false);
    assert.ok(bigRes.error?.includes("maximum size"));

    // 4. Valid 0700 dir + 0600 file loads cleanly without overwriting pre-existing env vars
    const targetEnv: NodeJS.ProcessEnv = {
      GEMINI_API_KEY: "mock-gemini-from-env",
    };
    const okRes = loadUserSecretsFile({
      filePath: safeFile,
      targetEnv,
      recordGlobalState: false,
      homeDir: home,
    });
    assert.equal(okRes.loaded, true);
    assert.equal(okRes.permissionsOk, true);
    assert.equal(okRes.ownerOk, true);
    assert.equal(okRes.directorySecurityOk, true);
    assert.equal(okRes.toctouCheckOk, true);
    assert.ok(okRes.checkedParentDirs.length >= 3); // ultron, .config, home
    assert.equal(okRes.modeOctal, "0600");
    assert.equal(targetEnv.GEMINI_API_KEY, "mock-gemini-from-env");
    assert.equal(targetEnv.NVIDIA_API_KEY_1, "nvapi-mock-primary-from-file-0001");
    assert.equal(targetEnv.NVIDIA_API_KEY_2, "nvapi-mock-secondary-from-file-02");
    assert.ok(okRes.skippedExistingEnvNames.includes("GEMINI_API_KEY"));
    assert.ok(!JSON.stringify(okRes).includes("nvapi-mock-primary-from-file-0001"));
    assert.ok(!JSON.stringify(okRes).includes("mock-gemini-from-env"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("inspectParentDirectoriesSecurity rejects symlinked dirs, loose secrets dir mode, and group/world-writable ancestors", () => {
  const home = makeTempDir();
  const decoy = makeTempDir();
  try {
    // A. Symlinked immediate secrets dir (~/.config/ultron)
    const cfgA = path.join(home, ".config");
    fs.mkdirSync(cfgA, { recursive: true, mode: 0o700 });
    fs.symlinkSync(decoy, path.join(cfgA, "ultron"));
    const resA = inspectParentDirectoriesSecurity(path.join(cfgA, "ultron", "secrets.env"), { homeDir: home });
    assert.equal(resA.ok, false);
    assert.ok(resA.error?.includes("symbolic link"));
    fs.unlinkSync(path.join(cfgA, "ultron"));

    // B. Insecure immediate secrets dir mode (0755 instead of 0700)
    const ultronDir = path.join(cfgA, "ultron");
    fs.mkdirSync(ultronDir, { mode: 0o755 });
    fs.chmodSync(ultronDir, 0o755);
    const sFile = path.join(ultronDir, "secrets.env");
    fs.writeFileSync(sFile, "NVIDIA_API_KEY_1=nvapi-mock-dir-check-0000000001\n", { mode: 0o600 });
    const resB = loadUserSecretsFile({ filePath: sFile, targetEnv: {}, homeDir: home });
    assert.equal(resB.loaded, false);
    assert.equal(resB.directorySecurityOk, false);
    assert.ok(resB.error?.includes("chmod 700"));

    // C. Group/world-writable intermediate ancestor (~/.config mode 0775)
    fs.chmodSync(ultronDir, 0o700);
    fs.chmodSync(cfgA, 0o775);
    const resC = loadUserSecretsFile({ filePath: sFile, targetEnv: {}, homeDir: home });
    assert.equal(resC.loaded, false);
    assert.equal(resC.directorySecurityOk, false);
    assert.ok(resC.error?.includes("group/world writable"));

    // D. Symlinked ancestor directory (~/.config)
    const home2 = makeTempDir();
    try {
      fs.symlinkSync(decoy, path.join(home2, ".config"));
      const resD = inspectParentDirectoriesSecurity(path.join(home2, ".config", "ultron", "secrets.env"), {
        homeDir: home2,
      });
      assert.equal(resD.ok, false);
      assert.ok(resD.error?.includes("symbolic link"));
    } finally {
      fs.rmSync(home2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(decoy, { recursive: true, force: true });
  }
});

test("runProviderHealthCheck verifies config, preserves Gemini primary, and never reveals secrets", async () => {
  const dir = makeTempDir();
  const prevEnv = { ...process.env };
  const prevHome = process.env.HOME;
  try {
    _resetSecretsLoaderStateForTest();
    process.env.HOME = dir;
    delete process.env.GEMINI_API_KEY;
    delete process.env["NVIDIABuild-Autogen-11"];
    delete process.env["NVIDIABuild-Autogen-42"];
    delete process.env.NVIDIA_API_KEY_1;
    delete process.env.NVIDIA_API_KEY_2;
    delete process.env.NVIDIA_API_KEY;
    delete process.env.ULTRON_PREFER_PROVIDER;

    fs.writeFileSync(path.join(dir, ".gitignore"), ".env\nsecrets.env\n", "utf8");
    const ultronDir = path.join(dir, ".config", "ultron");
    fs.mkdirSync(ultronDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(dir, ".config"), 0o700);
    fs.chmodSync(ultronDir, 0o700);
    const secretsFile = path.join(ultronDir, "secrets.env");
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
    process.env.HOME = prevHome;
    for (const key of Object.keys(process.env)) {
      if (!(key in prevEnv)) delete process.env[key];
    }
    Object.assign(process.env, prevEnv);
    _resetSecretsLoaderStateForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
