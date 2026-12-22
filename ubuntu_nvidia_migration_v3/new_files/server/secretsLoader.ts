/**
 * Secure Local Secrets File Loader for ULTRON (v3 — Hardened).
 *
 * Loads AI provider credentials from either:
 *   1. Standard process environment variables (highest precedence, never overwritten), OR
 *   2. A private, user-owned secrets file (default: ~/.config/ultron/secrets.env,
 *      overridable via ULTRON_SECRETS_FILE).
 *
 * Security Guarantees:
 * - Never executes shell commands (no eval / source / child_process).
 * - Validates EVERY existing parent directory from the secrets file up to the
 *   user's home directory (rejecting symlinks, non-directories, foreign owners,
 *   group/other write access on ancestors, and any group/other access on the
 *   immediate secrets directory).
 * - Rejects symlinks and non-regular files via lstatSync AND opens with
 *   O_NOFOLLOW + O_NONBLOCK, verifying inode/device match via fstatSync to
 *   defend against path-replacement (TOCTOU) races.
 * - Enforces a maximum file size (64 KiB) to prevent memory exhaustion.
 * - Loads ONLY explicitly allowlisted ULTRON AI provider variable names.
 * - Never logs, throws, or returns secret values — metadata contains names & booleans only.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_SECRETS_RELATIVE_PATH = path.join(".config", "ultron", "secrets.env");
const MAX_SECRETS_FILE_BYTES = 64 * 1024;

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
  "OLLAMA_BASE_URL",
  "OLLAMA_MODEL",
];

const ALLOWED_KEY_SET = new Set<string>(ALLOWED_SECRET_KEYS);
const SAFE_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export type CredentialSource = "env" | "secrets_file" | "none";

export interface ParentDirCheck {
  dirPath: string;
  isSymlink: boolean;
  isDirectory: boolean;
  ownerOk: boolean | null;
  permissionsOk: boolean | null;
  modeOctal: string | null;
  isImmediateSecretsDir: boolean;
  error: string | null;
}

export interface SecretsFileLoadResult {
  filePath: string;
  exists: boolean;
  loaded: boolean;
  isSymlink: boolean;
  isRegularFile: boolean;
  ownerOk: boolean | null;
  permissionsOk: boolean | null;
  modeOctal: string | null;
  directorySecurityOk: boolean | null;
  checkedParentDirs: ParentDirCheck[];
  toctouCheckOk: boolean | null;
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

function getEffectiveHomeDir(explicitHomeDir?: string): string {
  const raw = explicitHomeDir?.trim() || process.env.HOME?.trim() || os.homedir();
  return path.resolve(raw);
}

/**
 * Validates EVERY parent directory from the secrets file up to the user's home
 * directory (stopping at homeDir, or validating immediate dir + parent chain
 * up to a safe boundary if the path lies outside homeDir).
 *
 * Rules on POSIX:
 * - No directory in the chain may be a symbolic link.
 * - Every existing entry must be a real directory.
 * - Every directory inside the user's home hierarchy (or the immediate secrets dir)
 *   must be owned by the current UID (or root for system ancestors outside home).
 * - Immediate secrets directory must have zero group/other access (mode 0700 / & 0o077 === 0).
 * - Intermediate parent directories up to $HOME must not be group/world writable (& 0o022 === 0).
 */
export function inspectParentDirectoriesSecurity(
  filePath: string,
  options?: { homeDir?: string; enforceStrictSecretsDirMode?: boolean },
): {
  ok: boolean;
  checkedParentDirs: ParentDirCheck[];
  error: string | null;
} {
  const resolvedFile = path.resolve(filePath);
  const immediateDir = path.dirname(resolvedFile);
  const homeDir = getEffectiveHomeDir(options?.homeDir);
  let realHome = homeDir;
  try {
    realHome = fs.realpathSync(homeDir);
  } catch {
    // Keep lexical homeDir if home does not exist yet
  }

  const strictSecretsDir = options?.enforceStrictSecretsDirMode ?? true;
  const insideHome =
    immediateDir === homeDir ||
    immediateDir.startsWith(`${homeDir}${path.sep}`) ||
    immediateDir === realHome ||
    immediateDir.startsWith(`${realHome}${path.sep}`);

  const checkedParentDirs: ParentDirCheck[] = [];
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;

  let cur = immediateDir;
  let steps = 0;
  const maxSteps = insideHome ? 32 : 8;

  while (steps < maxSteps) {
    const isImmediateSecretsDir = cur === immediateDir;
    const isStopHome = cur === homeDir || cur === realHome;
    const isRoot = cur === path.dirname(cur);

    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        // Non-existent path: caller handles ENOENT on file separately
        if (isStopHome || isRoot) break;
        cur = path.dirname(cur);
        steps += 1;
        continue;
      }
      const rec: ParentDirCheck = {
        dirPath: cur,
        isSymlink: false,
        isDirectory: false,
        ownerOk: false,
        permissionsOk: false,
        modeOctal: null,
        isImmediateSecretsDir,
        error: `Unable to stat parent directory ${cur} (${code || "unknown error"}).`,
      };
      checkedParentDirs.push(rec);
      return { ok: false, checkedParentDirs, error: rec.error };
    }

    if (lstat.isSymbolicLink()) {
      const rec: ParentDirCheck = {
        dirPath: cur,
        isSymlink: true,
        isDirectory: false,
        ownerOk: false,
        permissionsOk: false,
        modeOctal: null,
        isImmediateSecretsDir,
        error: `Refusing secrets path because parent directory is a symbolic link: ${cur}`,
      };
      checkedParentDirs.push(rec);
      return { ok: false, checkedParentDirs, error: rec.error };
    }

    if (!lstat.isDirectory()) {
      const rec: ParentDirCheck = {
        dirPath: cur,
        isSymlink: false,
        isDirectory: false,
        ownerOk: false,
        permissionsOk: false,
        modeOctal: null,
        isImmediateSecretsDir,
        error: `Refusing secrets path because parent entry is not a directory: ${cur}`,
      };
      checkedParentDirs.push(rec);
      return { ok: false, checkedParentDirs, error: rec.error };
    }

    const mode = lstat.mode & 0o777;
    const modeOctal = `0${mode.toString(8).padStart(3, "0")}`;
    let ownerOk: boolean | null = null;
    let permissionsOk: boolean | null = null;
    let dirError: string | null = null;

    if (currentUid !== null) {
      // Immediate secrets dir and directories under $HOME must be owned by current user.
      // Outside $HOME (e.g. /tmp), allow current user or root-owned sticky system dirs.
      const isSticky = (lstat.mode & 0o1000) !== 0;
      if (insideHome || isImmediateSecretsDir) {
        ownerOk = lstat.uid === currentUid;
      } else {
        ownerOk = lstat.uid === currentUid || lstat.uid === 0;
      }

      if (!ownerOk) {
        dirError = `Refusing secrets path because directory ${cur} is owned by uid ${lstat.uid}; expected uid ${currentUid}.`;
      } else if (isImmediateSecretsDir && strictSecretsDir) {
        permissionsOk = (mode & 0o077) === 0;
        if (!permissionsOk) {
          dirError = `Refusing secrets path because secrets directory ${cur} has insecure permissions ${modeOctal}. Run: chmod 700 "${cur}"`;
        }
      } else if (!isRoot && !(isSticky && !insideHome)) {
        // Intermediate parents (including ~/.config and $HOME): forbid group/world write
        permissionsOk = (mode & 0o022) === 0;
        if (!permissionsOk) {
          dirError = `Refusing secrets path because parent directory ${cur} is group/world writable (${modeOctal}). Run: chmod go-w "${cur}"`;
        }
      } else {
        permissionsOk = true;
      }
    }

    const rec: ParentDirCheck = {
      dirPath: cur,
      isSymlink: false,
      isDirectory: true,
      ownerOk,
      permissionsOk,
      modeOctal,
      isImmediateSecretsDir,
      error: dirError,
    };
    checkedParentDirs.push(rec);

    if (dirError) {
      return { ok: false, checkedParentDirs, error: dirError };
    }

    // Stop once we have validated the user's home directory (or filesystem root)
    if (isStopHome || isRoot) break;
    cur = path.dirname(cur);
    steps += 1;
  }

  return { ok: true, checkedParentDirs, error: null };
}

/**
 * Validates parent directory chain, ownership & permissions of a secrets file
 * without reading its contents.
 */
export function inspectSecretsFileSecurity(
  filePath: string,
  options?: { homeDir?: string; enforceStrictSecretsDirMode?: boolean },
): {
  exists: boolean;
  isSymlink: boolean;
  isRegularFile: boolean;
  ownerOk: boolean | null;
  permissionsOk: boolean | null;
  modeOctal: string | null;
  directorySecurityOk: boolean | null;
  checkedParentDirs: ParentDirCheck[];
  error: string | null;
} {
  // Check parent directory hierarchy FIRST so symlinked/unsafe parent dirs are caught
  // even before touching or statting the leaf file.
  const dirCheck = inspectParentDirectoriesSecurity(filePath, options);
  if (!dirCheck.ok) {
    const hasSymlinkParent = dirCheck.checkedParentDirs.some((d) => d.isSymlink);
    return {
      exists: false,
      isSymlink: hasSymlinkParent,
      isRegularFile: false,
      ownerOk: false,
      permissionsOk: false,
      modeOctal: null,
      directorySecurityOk: false,
      checkedParentDirs: dirCheck.checkedParentDirs,
      error: dirCheck.error,
    };
  }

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
        directorySecurityOk: dirCheck.checkedParentDirs.length > 0 ? true : null,
        checkedParentDirs: dirCheck.checkedParentDirs,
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
      directorySecurityOk: dirCheck.checkedParentDirs.length > 0 ? true : null,
      checkedParentDirs: dirCheck.checkedParentDirs,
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
      directorySecurityOk: true,
      checkedParentDirs: dirCheck.checkedParentDirs,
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
      directorySecurityOk: true,
      checkedParentDirs: dirCheck.checkedParentDirs,
      error: "Refusing to load secrets path because it is not a regular file.",
    };
  }

  if (lstat.size > MAX_SECRETS_FILE_BYTES) {
    return {
      exists: true,
      isSymlink: false,
      isRegularFile: true,
      ownerOk: null,
      permissionsOk: null,
      modeOctal: null,
      directorySecurityOk: true,
      checkedParentDirs: dirCheck.checkedParentDirs,
      error: `Refusing to load secrets file exceeding maximum size (${MAX_SECRETS_FILE_BYTES} bytes).`,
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
        directorySecurityOk: true,
        checkedParentDirs: dirCheck.checkedParentDirs,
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
        directorySecurityOk: true,
        checkedParentDirs: dirCheck.checkedParentDirs,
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
    directorySecurityOk: true,
    checkedParentDirs: dirCheck.checkedParentDirs,
    error: null,
  };
}

/**
 * Safely opens and reads a secrets file with O_NOFOLLOW + fstat verification
 * to protect against unsafe path replacement (TOCTOU symlink/rename swaps).
 */
function readSecretsFileSafely(
  filePath: string,
  expectedOwnerUid: number | null,
): { ok: true; content: string; modeOctal: string } | { ok: false; error: string; isSymlink: boolean } {
  let preStat: fs.Stats;
  try {
    preStat = fs.lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      isSymlink: false,
      error: `Unable to stat secrets file (${code || "unknown error"}).`,
    };
  }

  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    return {
      ok: false,
      isSymlink: preStat.isSymbolicLink(),
      error: "Refusing to open unsafe secrets path (symlink or non-regular file).",
    };
  }

  const openFlags =
    fs.constants.O_RDONLY |
    (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0) |
    (typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0);

  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, openFlags);
    const fstat = fs.fstatSync(fd);

    if (!fstat.isFile()) {
      return { ok: false, isSymlink: false, error: "Refusing non-regular file descriptor." };
    }
    if (fstat.ino !== preStat.ino || fstat.dev !== preStat.dev) {
      return {
        ok: false,
        isSymlink: false,
        error: "Secrets file changed during open (unsafe path replacement detected).",
      };
    }
    if (fstat.size > MAX_SECRETS_FILE_BYTES) {
      return {
        ok: false,
        isSymlink: false,
        error: `Secrets file exceeds maximum size (${MAX_SECRETS_FILE_BYTES} bytes).`,
      };
    }

    const mode = fstat.mode & 0o777;
    const modeOctal = `0${mode.toString(8).padStart(3, "0")}`;
    if (expectedOwnerUid !== null) {
      if (fstat.uid !== expectedOwnerUid) {
        return {
          ok: false,
          isSymlink: false,
          error: `Secrets file owner changed during open (uid ${fstat.uid} != ${expectedOwnerUid}).`,
        };
      }
      if ((mode & 0o077) !== 0) {
        return {
          ok: false,
          isSymlink: false,
          error: `Secrets file permissions became insecure during open (${modeOctal}).`,
        };
      }
    }

    const content = fs.readFileSync(fd, "utf8");
    return { ok: true, content, modeOctal };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      return {
        ok: false,
        isSymlink: true,
        error: "Refusing to open secrets file because O_NOFOLLOW detected a symbolic link.",
      };
    }
    return {
      ok: false,
      isSymlink: false,
      error: `Unable to read secrets file (${code || "unknown error"}).`,
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

/**
 * Safely loads allowlisted AI provider variables from the private user secrets file
 * into `targetEnv` (defaults to `process.env`) without overwriting existing values.
 */
export function loadUserSecretsFile(options?: {
  filePath?: string;
  targetEnv?: NodeJS.ProcessEnv;
  recordGlobalState?: boolean;
  homeDir?: string;
  enforceStrictSecretsDirMode?: boolean;
}): SecretsFileLoadResult {
  const filePath = resolveSecretsFilePath(options?.filePath);
  const targetEnv = options?.targetEnv ?? process.env;
  const recordGlobal = options?.recordGlobalState ?? targetEnv === process.env;

  const sec = inspectSecretsFileSecurity(filePath, {
    homeDir: options?.homeDir,
    enforceStrictSecretsDirMode: options?.enforceStrictSecretsDirMode,
  });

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
      directorySecurityOk: sec.directorySecurityOk,
      checkedParentDirs: sec.checkedParentDirs,
      toctouCheckOk: null,
      loadedVarNames: [],
      skippedExistingEnvNames: [],
      ignoredKeyNames: [],
      error: sec.error,
    };
    if (recordGlobal) lastLoadResult = result;
    return result;
  }

  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
  const readRes = readSecretsFileSafely(filePath, currentUid);
  if (!readRes.ok) {
    const result: SecretsFileLoadResult = {
      filePath,
      exists: true,
      loaded: false,
      isSymlink: readRes.isSymlink,
      isRegularFile: !readRes.isSymlink,
      ownerOk: sec.ownerOk,
      permissionsOk: sec.permissionsOk,
      modeOctal: sec.modeOctal,
      directorySecurityOk: sec.directorySecurityOk,
      checkedParentDirs: sec.checkedParentDirs,
      toctouCheckOk: false,
      loadedVarNames: [],
      skippedExistingEnvNames: [],
      ignoredKeyNames: [],
      error: readRes.error,
    };
    if (recordGlobal) lastLoadResult = result;
    return result;
  }

  const parsed = parseEnvContent(readRes.content);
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
    modeOctal: readRes.modeOctal,
    directorySecurityOk: sec.directorySecurityOk,
    checkedParentDirs: sec.checkedParentDirs,
    toctouCheckOk: true,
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
    directorySecurityOk: sec.directorySecurityOk,
    checkedParentDirs: sec.checkedParentDirs,
    toctouCheckOk: null,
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
