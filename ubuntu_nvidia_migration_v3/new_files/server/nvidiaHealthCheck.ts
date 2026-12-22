/**
 * Local AI Provider Health-Check CLI for ULTRON.
 *
 * Verifies Gemini, NVIDIA NIM (dual-key failover), private secrets-file
 * security (0600 permissions, ownership, non-symlink), .gitignore protection,
 * and optional local Ollama reachability — WITHOUT ever printing, logging, or
 * returning any API key value.
 *
 * Usage:
 *   node --experimental-strip-types server/nvidiaHealthCheck.ts
 *   node --experimental-strip-types server/nvidiaHealthCheck.ts --json
 *   node --experimental-strip-types server/nvidiaHealthCheck.ts --secrets-file ~/.config/ultron/secrets.env
 *   node --experimental-strip-types server/nvidiaHealthCheck.ts --repo-dir ~/Documents/OpenUltron-Complete-Source
 *   node --experimental-strip-types server/nvidiaHealthCheck.ts --live
 *
 * Notes:
 *   - By default, this script performs ZERO outbound network calls to cloud APIs
 *     and clearly marks `liveApiVerified: false`.
 *   - Pass `--live` only on your local Ubuntu machine after adding real keys to
 *     perform a minimal read-only GET /models probe against NVIDIA NIM.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { redactSecrets } from "./safety.ts";
import {
  getCredentialSource,
  loadUserSecretsFile,
  type CredentialSource,
} from "./secretsLoader.ts";
import { getNvidiaStatus, nvidiaProvider } from "./nvidia.ts";

export interface HealthCheckOptions {
  secretsFile?: string;
  repoDir?: string;
  live?: boolean;
  skipOllama?: boolean;
  timeoutMs?: number;
}

export interface LiveProbeResult {
  slot: "primary" | "secondary";
  attempted: boolean;
  ok: boolean;
  statusCode: number | null;
  modelCount: number | null;
  latencyMs: number | null;
  error: string | null;
}

export interface ProviderHealthReport {
  timestamp: string;
  mode: "config-only" | "live-probe";
  liveApiVerified: boolean;
  overallStatus: "ok" | "warning" | "error";
  secretsFile: {
    filePath: string;
    exists: boolean;
    loaded: boolean;
    isSymlink: boolean;
    ownerOk: boolean | null;
    permissionsOk: boolean | null;
    modeOctal: string | null;
    loadedVarCount: number;
    loadedVarNames: string[];
    error: string | null;
  };
  gitignore: {
    checked: boolean;
    path: string;
    coversDotEnv: boolean;
    coversSecretsEnv: boolean;
  };
  providers: {
    activePreference: string;
    resolvedActiveProvider: "gemini" | "nvidia" | "ollama" | "unconfigured";
    gemini: {
      configured: boolean;
      envName: string;
      source: CredentialSource;
    };
    nvidia: {
      configured: boolean;
      endpointValid: boolean;
      endpoint: string | null;
      endpointError: string | null;
      defaultModel: string;
      primaryConfigured: boolean;
      primaryEnvName: string | null;
      primarySource: CredentialSource;
      secondaryConfigured: boolean;
      secondaryEnvName: string | null;
      secondarySource: CredentialSource;
      activeKeySlot: "primary" | "secondary" | "none";
      liveProbes: LiveProbeResult[];
    };
    ollama: {
      checked: boolean;
      reachable: boolean;
      baseUrl: string;
    };
  };
  warnings: string[];
  errors: string[];
}

function checkGitignoreCoverage(repoDir: string): {
  checked: boolean;
  path: string;
  coversDotEnv: boolean;
  coversSecretsEnv: boolean;
} {
  const gitignorePath = path.join(repoDir, ".gitignore");
  if (!fs.existsSync(gitignorePath)) {
    return {
      checked: false,
      path: gitignorePath,
      coversDotEnv: false,
      coversSecretsEnv: false,
    };
  }
  const content = fs.readFileSync(gitignorePath, "utf8");
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

  const coversDotEnv = lines.some((l) => l === ".env" || l === ".env.*" || l === "*.env");
  const coversSecretsEnv = lines.some(
    (l) =>
      l === "secrets.env" ||
      l === "*.secrets.env" ||
      l === "configs/ultron/secrets.env" ||
      l === "*secrets.env",
  );

  return { checked: true, path: gitignorePath, coversDotEnv, coversSecretsEnv };
}

async function probeNvidiaModels(
  slot: "primary" | "secondary",
  apiKey: string,
  endpoint: string,
  timeoutMs: number,
): Promise<LiveProbeResult> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${endpoint}/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "User-Agent": "ULTRON-HealthCheck/1.0",
      },
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return {
        slot,
        attempted: true,
        ok: false,
        statusCode: res.status,
        modelCount: null,
        latencyMs,
        error: redactSecrets(`HTTP ${res.status}: ${text.slice(0, 160)}`),
      };
    }
    const data = (await res.json().catch(() => ({}))) as { data?: unknown[] };
    const modelCount = Array.isArray(data?.data) ? data.data.length : null;
    return {
      slot,
      attempted: true,
      ok: true,
      statusCode: res.status,
      modelCount,
      latencyMs,
      error: null,
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const msg =
      controller.signal.aborted
        ? `Request timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : "Network error";
    return {
      slot,
      attempted: true,
      ok: false,
      statusCode: null,
      modelCount: null,
      latencyMs,
      error: redactSecrets(msg),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function probeOllama(baseUrl: string, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 1500));
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/tags`, {
      method: "GET",
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function runProviderHealthCheck(
  options: HealthCheckOptions = {},
): Promise<ProviderHealthReport> {
  const timeoutMs = options.timeoutMs ?? 8000;
  const repoDir = path.resolve(options.repoDir || process.cwd());
  const warnings: string[] = [];
  const errors: string[] = [];

  const secretsLoad = loadUserSecretsFile({
    filePath: options.secretsFile,
    recordGlobalState: true,
  });

  if (secretsLoad.error) {
    errors.push(secretsLoad.error);
  } else if (!secretsLoad.exists) {
    warnings.push(
      `Private secrets file not found at ${secretsLoad.filePath} (using process environment variables only).`,
    );
  }

  if (secretsLoad.ignoredKeyNames.length > 0) {
    warnings.push(
      `Ignored ${secretsLoad.ignoredKeyNames.length} non-allowlisted or unsafe key name(s) in secrets file: ${secretsLoad.ignoredKeyNames.join(", ")}`,
    );
  }

  const gitignore = checkGitignoreCoverage(repoDir);
  if (gitignore.checked) {
    if (!gitignore.coversDotEnv) {
      warnings.push(`.gitignore in ${repoDir} does not explicitly exclude .env files.`);
    }
    if (!gitignore.coversSecretsEnv) {
      warnings.push(`.gitignore in ${repoDir} does not explicitly exclude secrets.env files.`);
    }
  } else {
    warnings.push(`No .gitignore found at ${gitignore.path}.`);
  }

  const geminiConfigured = Boolean(process.env.GEMINI_API_KEY?.trim());
  const geminiSource = getCredentialSource("GEMINI_API_KEY");

  const primaryCreds = nvidiaProvider.getPrimaryCredentials();
  const secondaryCreds = nvidiaProvider.getSecondaryCredentials();

  if (primaryCreds?.envName === "NVIDIABuild-Autogen-11") {
    warnings.push(
      "Primary NVIDIA key uses hyphenated AI Studio name 'NVIDIABuild-Autogen-11'. For Ubuntu/bash/systemd compatibility, use canonical 'NVIDIA_API_KEY_1' locally.",
    );
  }
  if (secondaryCreds?.envName === "NVIDIABuild-Autogen-42") {
    warnings.push(
      "Secondary NVIDIA key uses hyphenated AI Studio name 'NVIDIABuild-Autogen-42'. For Ubuntu/bash/systemd compatibility, use canonical 'NVIDIA_API_KEY_2' locally.",
    );
  }

  let endpoint: string | null = null;
  let endpointValid = true;
  let endpointError: string | null = null;
  let activeKeySlot: "primary" | "secondary" | "none" = "none";
  let defaultModel = process.env.NVIDIA_MODEL?.trim() || "meta/llama-3.3-70b-instruct";

  try {
    const nv = getNvidiaStatus();
    endpoint = nv.endpoint;
    activeKeySlot = nv.activeKeySlot;
    defaultModel = nv.defaultModel;
  } catch (err) {
    endpointValid = false;
    endpointError = redactSecrets(err instanceof Error ? err.message : "Invalid NVIDIA endpoint");
    errors.push(endpointError);
  }

  const liveProbes: LiveProbeResult[] = [];
  let liveApiVerified = false;
  if (options.live) {
    if (!primaryCreds && !secondaryCreds) {
      warnings.push("Live probe requested, but no NVIDIA API keys are configured.");
    } else if (!endpointValid) {
      errors.push("Live probe skipped because NVIDIA endpoint validation failed.");
    } else {
      if (primaryCreds) {
        const ep1 = nvidiaProvider.getEndpoint("primary");
        liveProbes.push(await probeNvidiaModels("primary", primaryCreds.key, ep1, timeoutMs));
      }
      if (secondaryCreds) {
        const ep2 = nvidiaProvider.getEndpoint("secondary");
        liveProbes.push(await probeNvidiaModels("secondary", secondaryCreds.key, ep2, timeoutMs));
      }
      liveApiVerified = liveProbes.some((p) => p.ok);
      for (const p of liveProbes) {
        if (!p.ok) {
          errors.push(`NVIDIA ${p.slot} live probe failed: ${p.error || "unknown error"}`);
        }
      }
    }
  }

  const ollamaBaseUrl = process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434";
  const ollamaReachable = options.skipOllama ? false : await probeOllama(ollamaBaseUrl, timeoutMs);

  const prefer = process.env.ULTRON_PREFER_PROVIDER?.trim().toLowerCase() || "auto";
  const nvConfigured = primaryCreds !== null || secondaryCreds !== null;
  let resolvedActiveProvider: "gemini" | "nvidia" | "ollama" | "unconfigured" = "unconfigured";

  if (prefer === "nvidia" && nvConfigured && endpointValid) {
    resolvedActiveProvider = "nvidia";
  } else if (geminiConfigured && prefer !== "ollama" && prefer !== "nvidia") {
    resolvedActiveProvider = "gemini";
  } else if (nvConfigured && endpointValid && prefer !== "ollama") {
    resolvedActiveProvider = "nvidia";
  } else if (ollamaReachable) {
    resolvedActiveProvider = "ollama";
  }

  if (!geminiConfigured && !nvConfigured && !ollamaReachable) {
    warnings.push("No AI provider is currently configured (Gemini, NVIDIA NIM, or Ollama).");
  }

  const overallStatus: "ok" | "warning" | "error" =
    errors.length > 0 ? "error" : warnings.length > 0 ? "warning" : "ok";

  return {
    timestamp: new Date().toISOString(),
    mode: options.live ? "live-probe" : "config-only",
    liveApiVerified,
    overallStatus,
    secretsFile: {
      filePath: secretsLoad.filePath,
      exists: secretsLoad.exists,
      loaded: secretsLoad.loaded,
      isSymlink: secretsLoad.isSymlink,
      ownerOk: secretsLoad.ownerOk,
      permissionsOk: secretsLoad.permissionsOk,
      modeOctal: secretsLoad.modeOctal,
      loadedVarCount: secretsLoad.loadedVarNames.length,
      loadedVarNames: secretsLoad.loadedVarNames,
      error: secretsLoad.error,
    },
    gitignore,
    providers: {
      activePreference: prefer,
      resolvedActiveProvider,
      gemini: {
        configured: geminiConfigured,
        envName: "GEMINI_API_KEY",
        source: geminiSource,
      },
      nvidia: {
        configured: nvConfigured,
        endpointValid,
        endpoint,
        endpointError,
        defaultModel,
        primaryConfigured: primaryCreds !== null,
        primaryEnvName: primaryCreds?.envName ?? null,
        primarySource: getCredentialSource(primaryCreds?.envName ?? null),
        secondaryConfigured: secondaryCreds !== null,
        secondaryEnvName: secondaryCreds?.envName ?? null,
        secondarySource: getCredentialSource(secondaryCreds?.envName ?? null),
        activeKeySlot,
        liveProbes,
      },
      ollama: {
        checked: !options.skipOllama,
        reachable: ollamaReachable,
        baseUrl: ollamaBaseUrl,
      },
    },
    warnings,
    errors,
  };
}

function formatHumanReport(report: ProviderHealthReport): string {
  const lines: string[] = [
    "================================================================",
    "ULTRON AI Provider Health Check (Zero Credentials Exposed)",
    "================================================================",
    `Mode               : ${report.mode}`,
    `Overall Status     : ${report.overallStatus.toUpperCase()}`,
    `Active Resolution  : ${report.providers.resolvedActiveProvider} (preference: ${report.providers.activePreference})`,
    `Live API Verified  : ${report.liveApiVerified ? "YES" : "NO (run with --live after adding keys)"}`,
    "",
    "[Secrets File]",
    `  Path             : ${report.secretsFile.filePath}`,
    `  Exists           : ${report.secretsFile.exists ? "yes" : "no"}`,
    `  Permissions      : ${report.secretsFile.modeOctal || "n/a"} (${report.secretsFile.permissionsOk === true ? "PASS 0600-safe" : report.secretsFile.permissionsOk === false ? "FAIL insecure" : "n/a"})`,
    `  Owner Verified   : ${report.secretsFile.ownerOk === true ? "PASS" : report.secretsFile.ownerOk === false ? "FAIL" : "n/a"}`,
    `  Symlink          : ${report.secretsFile.isSymlink ? "FAIL (blocked)" : "no"}`,
    `  Loaded Vars      : ${report.secretsFile.loadedVarCount}${report.secretsFile.loadedVarNames.length > 0 ? ` (${report.secretsFile.loadedVarNames.join(", ")})` : ""}`,
    "",
    "[Git Exclusions]",
    `  .gitignore       : ${report.gitignore.checked ? "found" : "missing"} (${report.gitignore.path})`,
    `  Excludes .env    : ${report.gitignore.coversDotEnv ? "PASS" : "WARN"}`,
    `  Excludes secrets : ${report.gitignore.coversSecretsEnv ? "PASS" : "WARN"}`,
    "",
    "[Providers]",
    `  Gemini (Primary) : ${report.providers.gemini.configured ? "CONFIGURED" : "NOT CONFIGURED"} (var: ${report.providers.gemini.envName}, source: ${report.providers.gemini.source})`,
    `  NVIDIA NIM       : ${report.providers.nvidia.configured ? "CONFIGURED" : "NOT CONFIGURED"} (endpoint: ${report.providers.nvidia.endpoint || "invalid"}, model: ${report.providers.nvidia.defaultModel})`,
    `    Slot 1         : ${report.providers.nvidia.primaryConfigured ? "CONFIGURED" : "NOT CONFIGURED"} (var: ${report.providers.nvidia.primaryEnvName || "none"}, source: ${report.providers.nvidia.primarySource})`,
    `    Slot 2         : ${report.providers.nvidia.secondaryConfigured ? "CONFIGURED" : "NOT CONFIGURED"} (var: ${report.providers.nvidia.secondaryEnvName || "none"}, source: ${report.providers.nvidia.secondarySource})`,
    `  Ollama (Local)   : ${report.providers.ollama.checked ? (report.providers.ollama.reachable ? "REACHABLE" : "OFFLINE") : "SKIPPED"} (${report.providers.ollama.baseUrl})`,
  ];

  if (report.providers.nvidia.liveProbes.length > 0) {
    lines.push("", "[NVIDIA Live Probes]");
    for (const p of report.providers.nvidia.liveProbes) {
      lines.push(
        `  ${p.slot.padEnd(10)} : ${p.ok ? "PASS" : "FAIL"} HTTP=${p.statusCode ?? "n/a"} models=${p.modelCount ?? "n/a"} latency=${p.latencyMs ?? "n/a"}ms${p.error ? ` (${p.error})` : ""}`,
      );
    }
  }

  if (report.warnings.length > 0) {
    lines.push("", "[Warnings]");
    for (const w of report.warnings) lines.push(`  - ${w}`);
  }

  if (report.errors.length > 0) {
    lines.push("", "[Errors]");
    for (const e of report.errors) lines.push(`  - ${e}`);
  }

  lines.push("================================================================");
  return lines.join("\n");
}

function parseCliArgs(argv: string[]): { json: boolean; options: HealthCheckOptions } {
  let json = false;
  const options: HealthCheckOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--live") {
      options.live = true;
    } else if (arg === "--skip-ollama") {
      options.skipOllama = true;
    } else if (arg === "--secrets-file" && argv[i + 1]) {
      options.secretsFile = argv[i + 1];
      i += 1;
    } else if (arg === "--repo-dir" && argv[i + 1]) {
      options.repoDir = argv[i + 1];
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node --experimental-strip-types server/nvidiaHealthCheck.ts [--json] [--live] [--skip-ollama] [--secrets-file <path>] [--repo-dir <path>]",
      );
      process.exit(0);
    }
  }
  return { json, options };
}

const isDirectCli =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectCli) {
  const { json, options } = parseCliArgs(process.argv.slice(2));
  runProviderHealthCheck(options)
    .then((report) => {
      if (json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatHumanReport(report));
      }
      process.exit(report.overallStatus === "error" ? 1 : 0);
    })
    .catch((err) => {
      console.error(redactSecrets(err instanceof Error ? err.message : String(err)));
      process.exit(1);
    });
}
