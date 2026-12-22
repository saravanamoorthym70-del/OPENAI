/**
 * Secure Local Secrets File Loader for ULTRON.
 *
 * Loads AI provider credentials from either:
 *   1. Standard process environment variables (highest precedence, never overwritten), OR
 *   2. A private, user-owned secrets file (default: ~/.config/ultron/secrets.env,
 *      overridable via ULTRON_SECRETS_FILE).
 *
 * Security Guarantees:
 * - Never executes shell commands (no eval / source / child_process).
 * - Refuses symlinks (checked via lstatSync) to prevent symlink redirection attacks.
 * - On POSIX systems (Linux/macOS), requires:
 *     * Current user ownership (stat.uid === process.getuid())
 *     * Restrictive permissions with zero group/other access ((stat.mode & 0o077) === 0, e.g. 0600)
 * - Loads ONLY explicitly allowlisted ULTRON AI provider variable names.
 * - Never logs, throws, or returns secret values — metadata contains names & booleans only.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_SECRETS_RELATIVE_PATH = path.join(".config", "ultron", "secrets.env");

export const ALLOWED_SECRET_KEYS: readonly string[] = [
  "GEMINI_API_KEY",
  "NVIDIABuild-Autogen-11",
  "NVIDIABuild-Autogen-42",
  "NVIDIA_API_KEY_1",
  "NVIDIA_API_KEY_2",
  "NVIDIA_API_KEY",
  "NVIDIA_ENDPOINT_1",
  "NVIDIA_ENDPOINT_2",
  "NVIDIA_BASE_URL",
  "NVIDIA_MODEL",
  "ULTRON_PREFER_PROVIDER",
  "ULTRON_REASONING_EFFORT",
  "OMNIROUTE_URL",
  "OMNIROUTE_MODEL",
  "OMNIROUTE_MODELS",
  "OMNIROUTE_API_KEY",
  "OLLAMA_BASE_URL",
  "OLLAMA_MODEL",
];

const ALLOWED_KEY_SET = new Set<string>(ALLOWED_SECRET_KEYS);
const SAFE_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export type CredentialSource = "env" | "secrets_file" | "none";

export interface SecretsFileLoadResult {
  filePath: string;
  exists: boolean;
  loaded: boolean;
  isSymlink: boolean;
  isRegularFile: boolean;
  ownerOk: boolean | null;
  permissionsOk: boolean | null;
  modeOctal: string | null;
  loadedVarNames: string[];
  skippedExistingEnvNames: string[];
  ignoredKeyNames: string[];
  error: string | null;
}

/** Tracks which keys came from the private secrets file vs pre-existing process.env */
const loadedFromSecretsFile = new Set<string>();
let lastLoadResult: SecretsFileLoadResult | null = null;

export function resolveSecretsFilePath(explicitPath?: string): string {
  const raw = explicitPath?.trim() || process.env.ULTRON_SECRETS_FILE?.trim();
  if (raw) {
    if (raw.startsWith("~/")) {
      return path.join(os.homedir(), raw.slice(2));
    }
    return path.resolve(raw);
  }
  return path.join(os.homedir(), DEFAULT_SECRETS_RELATIVE_PATH);
}

/**
 * Parses KEY=VALUE lines strictly without shell evaluation or interpolation.
 * Supports optional leading `export ` and balanced single/double quotes.
 */
export function parseEnvContent(content: string): {
  entries: Array<{ key: string; value: string }>;
  ignoredKeys: string[];
  malformedLines: number;
} {
  const entries: Array<{ key: string; value: string }> = [];
  const ignoredKeys: string[] = [];
  let malformedLines = 0;

  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const withoutExport = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length).trim()
      : trimmed;

    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) {
      malformedLines += 1;
      continue;
    }

    const key = withoutExport.slice(0, eqIdx).trim();
    if (!SAFE_KEY_PATTERN.test(key)) {
      malformedLines += 1;
      continue;
    }

    if (!ALLOWED_KEY_SET.has(key)) {
      ignoredKeys.push(key);
      continue;
    }

    let rawVal = withoutExport.slice(eqIdx + 1).trim();
    if (
      (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2)
    ) {
      rawVal = rawVal.slice(1, -1);
    }

    // Refuse shell command substitution literals like $(...) or backticks
    if (rawVal.includes("$(") || rawVal.includes("`")) {
      ignoredKeys.push(key);
      continue;
    }

    entries.push({ key, value: rawVal });
  }

  return { entries, ignoredKeys, malformedLines };
}

/**
 * Validates ownership & permissions of a secrets file without reading its contents.
 */
export function inspectSecretsFileSecurity(filePath: string): {
  exists: boolean;
  isSymlink: boolean;
  isRegularFile: boolean;
  ownerOk: boolean | null;
  permissionsOk: boolean | null;
  modeOctal: string | null;
  error: string | null;
} {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return {
        exists: false,
        isSymlink: false,
        isRegularFile: false,
        ownerOk: null,
        permissionsOk: null,
        modeOctal: null,
        error: null,
      };
    }
    return {
      exists: false,
      isSymlink: false,
      isRegularFile: false,
      ownerOk: null,
      permissionsOk: null,
      modeOctal: null,
      error: `Unable to stat secrets file (${code || "unknown error"}).`,
    };
  }

  if (lstat.isSymbolicLink()) {
    return {
      exists: true,
      isSymlink: true,
      isRegularFile: false,
      ownerOk: false,
      permissionsOk: false,
      modeOctal: null,
      error: "Refusing to load secrets file because it is a symbolic link.",
    };
  }

  if (!lstat.isFile()) {
    return {
      exists: true,
      isSymlink: false,
      isRegularFile: false,
      ownerOk: false,
      permissionsOk: false,
      modeOctal: null,
      error: "Refusing to load secrets path because it is not a regular file.",
    };
  }

  const mode = lstat.mode & 0o777;
  const modeOctal = `0${mode.toString(8).padStart(3, "0")}`;

  let ownerOk: boolean | null = null;
  let permissionsOk: boolean | null = null;

  if (typeof process.getuid === "function") {
    ownerOk = lstat.uid === process.getuid();
    permissionsOk = (mode & 0o077) === 0;

    if (!ownerOk) {
      return {
        exists: true,
        isSymlink: false,
        isRegularFile: true,
        ownerOk: false,
        permissionsOk,
        modeOctal,
        error: `Refusing to load secrets file owned by uid ${lstat.uid}; expected current uid ${process.getuid()}.`,
      };
    }

    if (!permissionsOk) {
      return {
        exists: true,
        isSymlink: false,
        isRegularFile: true,
        ownerOk: true,
        permissionsOk: false,
        modeOctal,
        error: `Refusing to load secrets file with insecure permissions ${modeOctal}. Run: chmod 600 "${filePath}"`,
      };
    }
  }

  return {
    exists: true,
    isSymlink: false,
    isRegularFile: true,
    ownerOk,
    permissionsOk,
    modeOctal,
    error: null,
  };
}

/**
 * Safely loads allowlisted AI provider variables from the private user secrets file
 * into `targetEnv` (defaults to `process.env`) without overwriting existing values.
 */
export function loadUserSecretsFile(options?: {
  filePath?: string;
  targetEnv?: NodeJS.ProcessEnv;
  recordGlobalState?: boolean;
}): SecretsFileLoadResult {
  const filePath = resolveSecretsFilePath(options?.filePath);
  const targetEnv = options?.targetEnv ?? process.env;
  const recordGlobal = options?.recordGlobalState ?? (targetEnv === process.env);

  const sec = inspectSecretsFileSecurity(filePath);
  if (!sec.exists || sec.error) {
    const result: SecretsFileLoadResult = {
      filePath,
      exists: sec.exists,
      loaded: false,
      isSymlink: sec.isSymlink,
      isRegularFile: sec.isRegularFile,
      ownerOk: sec.ownerOk,
      permissionsOk: sec.permissionsOk,
      modeOctal: sec.modeOctal,
      loadedVarNames: [],
      skippedExistingEnvNames: [],
      ignoredKeyNames: [],
      error: sec.error,
    };
    if (recordGlobal) lastLoadResult = result;
    return result;
  }

  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const result: SecretsFileLoadResult = {
      filePath,
      exists: true,
      loaded: false,
      isSymlink: false,
      isRegularFile: true,
      ownerOk: sec.ownerOk,
      permissionsOk: sec.permissionsOk,
      modeOctal: sec.modeOctal,
      loadedVarNames: [],
      skippedExistingEnvNames: [],
      ignoredKeyNames: [],
      error: `Unable to read secrets file (${code || "unknown error"}).`,
    };
    if (recordGlobal) lastLoadResult = result;
    return result;
  }

  const parsed = parseEnvContent(content);
  const loadedVarNames: string[] = [];
  const skippedExistingEnvNames: string[] = [];

  for (const { key, value } of parsed.entries) {
    if (!value) continue; // ignore empty template placeholders
    const existing = targetEnv[key]?.trim();
    if (existing && existing.length > 0) {
      skippedExistingEnvNames.push(key);
      continue;
    }
    targetEnv[key] = value;
    loadedVarNames.push(key);
    if (recordGlobal) loadedFromSecretsFile.add(key);
  }

  const result: SecretsFileLoadResult = {
    filePath,
    exists: true,
    loaded: true,
    isSymlink: false,
    isRegularFile: true,
    ownerOk: sec.ownerOk,
    permissionsOk: sec.permissionsOk,
    modeOctal: sec.modeOctal,
    loadedVarNames,
    skippedExistingEnvNames,
    ignoredKeyNames: parsed.ignoredKeys,
    error: null,
  };
  if (recordGlobal) lastLoadResult = result;
  return result;
}

/**
 * Returns non-secret metadata describing the last secrets-file load attempt.
 */
export function getSecretsFileStatus(): SecretsFileLoadResult {
  if (lastLoadResult) {
    return { ...lastLoadResult };
  }
  const filePath = resolveSecretsFilePath();
  const sec = inspectSecretsFileSecurity(filePath);
  return {
    filePath,
    exists: sec.exists,
    loaded: false,
    isSymlink: sec.isSymlink,
    isRegularFile: sec.isRegularFile,
    ownerOk: sec.ownerOk,
    permissionsOk: sec.permissionsOk,
    modeOctal: sec.modeOctal,
    loadedVarNames: [],
    skippedExistingEnvNames: [],
    ignoredKeyNames: [],
    error: sec.error,
  };
}

/**
 * Returns the source of a credential variable without ever reading or exposing its value.
 */
export function getCredentialSource(envName: string | null): CredentialSource {
  if (!envName) return "none";
  const val = process.env[envName]?.trim();
  if (!val) return "none";
  return loadedFromSecretsFile.has(envName) ? "secrets_file" : "env";
}

/**
 * Resets cached module state (intended for unit tests only).
 */
export function _resetSecretsLoaderStateForTest(): void {
  loadedFromSecretsFile.clear();
  lastLoadResult = null;
}
