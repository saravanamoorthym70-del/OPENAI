#!/usr/bin/env node
/**
 * Automated, Additive, All-or-Nothing NVIDIA NIM Integration Script for ULTRON (v3).
 *
 * Zero external npm dependencies, zero child_process calls, zero git operations.
 *
 * Targets ONLY these 3 integration files inside an existing ULTRON checkout:
 *   1. server/safety.ts          (adds NVIDIA key pattern to redactSecrets)
 *   2. server.ts                 (loads ~/.config/ultron/secrets.env, exposes status metadata,
 *                                 updates /v1/recommended-model to Gemini -> NVIDIA -> Ollama)
 *   3. server/companionRouter.ts (wires complete Gemini -> NVIDIA -> Ollama cascade in
 *                                 getActiveAiProvider and streamConversation while preserving
 *                                 user cancellation and streaming integrity)
 *
 * v3 Security Guarantees:
 * - Rejects symlinked repository roots.
 * - Rejects symlinks on target files and parent directories.
 * - Validates backupRoot and backupDir paths (rejects symlinks, filesystem root,
 *   $HOME itself, or repo root itself as backup dir).
 * - Refuses unsafe rollback manifests (symlinks, missing checksums_before.json,
 *   non-allowlisted paths, duplicate entries, invalid SHA-256, target mismatch).
 * - Verifies SHA-256 of backup copies before restore AND restored target files after restore.
 * - All-or-nothing in-memory patching; zero partial edits on conflict/ambiguity.
 *
 * Usage:
 *   node integrate-nvidia-provider.mjs [target-repo] --dry-run
 *   node integrate-nvidia-provider.mjs [target-repo] --preflight
 *   node integrate-nvidia-provider.mjs [target-repo] --apply
 *   node integrate-nvidia-provider.mjs [target-repo] --rollback [--backup-dir=<path>]
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ALLOWED_TARGETS = new Set([
  "server/safety.ts",
  "server.ts",
  "server/companionRouter.ts",
]);

const SHA256_RE = /^[a-f0-9]{64}$/;

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function isSymlink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  let mode = "dry-run";
  let repoDir = path.join(os.homedir(), "Documents", "OpenUltron-Complete-Source");
  let backupDir = "";
  let allowMissingAdditive = false;

  for (const arg of argv) {
    if (arg === "--dry-run") {
      mode = "dry-run";
    } else if (arg === "--apply") {
      mode = "apply";
    } else if (arg === "--rollback") {
      mode = "rollback";
    } else if (arg === "--preflight") {
      mode = "preflight";
    } else if (arg === "--allow-missing-additive") {
      allowMissingAdditive = true;
    } else if (arg.startsWith("--backup-dir=")) {
      backupDir = arg.slice("--backup-dir=".length);
    } else if (arg.startsWith("--repo-dir=")) {
      repoDir = arg.slice("--repo-dir=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node integrate-nvidia-provider.mjs [target-repo] [--dry-run|--preflight|--apply|--rollback] [--backup-dir=<path>]",
          "Default target-repo: ~/Documents/OpenUltron-Complete-Source",
        ].join("\n"),
      );
      process.exit(0);
    } else if (arg.startsWith("-")) {
      console.error(`[FAIL] Unknown flag: ${arg}`);
      process.exit(2);
    } else {
      repoDir = arg;
    }
  }

  return {
    mode,
    repoDirRaw: repoDir,
    repoDir: path.resolve(repoDir),
    backupRoot: path.resolve(
      process.env.ULTRON_BACKUP_DIR || path.join(os.homedir(), ".ultron-nvidia-migration-backups"),
    ),
    backupDir: backupDir ? path.resolve(backupDir) : "",
    allowMissingAdditive,
  };
}

function validateRepoRoot(repoDir) {
  if (!fs.existsSync(repoDir) && !isSymlink(repoDir)) {
    return { ok: false, error: `Target repository does not exist: ${repoDir}` };
  }
  const st = fs.lstatSync(repoDir);
  if (st.isSymbolicLink()) {
    return { ok: false, error: `Refusing symlinked repository root: ${repoDir}` };
  }
  if (!st.isDirectory()) {
    return { ok: false, error: `Target repository path is not a directory: ${repoDir}` };
  }
  return { ok: true, realTarget: fs.realpathSync(repoDir) };
}

function validateBackupPathSafety(candidatePath, realRepoRoot, label) {
  const resolved = path.resolve(candidatePath);
  const homeDir = path.resolve(process.env.HOME || os.homedir());
  let realHome = homeDir;
  try {
    realHome = fs.realpathSync(homeDir);
  } catch {
    // Keep lexical homeDir
  }

  if (resolved === "/" || resolved === path.dirname(resolved)) {
    return { ok: false, error: `Refusing unsafe ${label} pointing to filesystem root: ${resolved}` };
  }
  if (resolved === homeDir || resolved === realHome) {
    return { ok: false, error: `Refusing unsafe ${label} pointing to user home directory: ${resolved}` };
  }
  if (resolved === realRepoRoot) {
    return { ok: false, error: `Refusing unsafe ${label} pointing to repository root: ${resolved}` };
  }

  // Reject symlinks on the backup path itself and its existing ancestor chain under $HOME
  if (isSymlink(resolved)) {
    return { ok: false, error: `Refusing symlinked ${label}: ${resolved}` };
  }
  const insideHome =
    resolved.startsWith(`${homeDir}${path.sep}`) || resolved.startsWith(`${realHome}${path.sep}`);
  let cur = path.dirname(resolved);
  let steps = 0;
  const maxSteps = insideHome ? 24 : 3;
  while (steps < maxSteps && cur !== path.dirname(cur) && cur !== homeDir && cur !== realHome) {
    if (isSymlink(cur)) {
      return { ok: false, error: `Refusing symlinked ancestor of ${label}: ${cur}` };
    }
    if (fs.existsSync(cur) && !fs.lstatSync(cur).isDirectory()) {
      return { ok: false, error: `Non-directory ancestor of ${label}: ${cur}` };
    }
    cur = path.dirname(cur);
    steps += 1;
  }

  if (fs.existsSync(resolved) && !fs.lstatSync(resolved).isDirectory()) {
    return { ok: false, error: `${label} is not a directory: ${resolved}` };
  }

  return { ok: true, resolved };
}

function checkNoSymlinkPath(repoDir, rel) {
  const parts = rel.split("/").filter(Boolean);
  let cur = repoDir;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    if (fs.existsSync(cur) || isSymlink(cur)) {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        return { ok: false, error: `Refusing symbolic link path: ${cur}` };
      }
      if (i < parts.length - 1 && !st.isDirectory()) {
        return { ok: false, error: `Expected directory along path: ${cur}` };
      }
      if (i === parts.length - 1 && !st.isFile()) {
        return { ok: false, error: `Expected regular file: ${cur}` };
      }
    }
  }
  return { ok: true, full: path.join(repoDir, rel) };
}

function atomicWriteFile(filePath, content, mode) {
  const dir = path.dirname(filePath);
  const tmpName = `.ultron-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

function findMatchingBrace(src, openBraceIdx) {
  let depth = 0;
  let i = openBraceIdx;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function patchSafetyTs(original) {
  const fnAnchor = "export function redactSecrets(input: string): string {";
  const fnCount = countOccurrences(original, fnAnchor);
  if (fnCount !== 1) {
    return {
      status: "conflict",
      reason:
        fnCount === 0
          ? "Missing required function 'export function redactSecrets(input: string): string {'."
          : `Ambiguous redactSecrets anchor (found ${fnCount} occurrences).`,
    };
  }

  const fnStart = original.indexOf(fnAnchor);
  const openBrace = original.indexOf("{", fnStart);
  const closeBrace = findMatchingBrace(original, openBrace);
  if (closeBrace === -1) {
    return { status: "conflict", reason: "Could not locate closing brace of redactSecrets()." };
  }

  const fnBody = original.slice(fnStart, closeBrace + 1);
  if (fnBody.includes("REDACTED_NVIDIA_KEY") || fnBody.includes("nvapi-")) {
    return {
      status: "already_integrated",
      notes: ["redactSecrets() already redacts NVIDIA API keys."],
      patched: original,
    };
  }

  const googleAnchor = `.replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_GOOGLE_KEY]")`;
  const skAnchor = `.replace(/\\bsk-[0-9A-Za-z_-]{16,}\\b/g, "[REDACTED_API_KEY]")`;
  const nvidiaLine = `.replace(/\\bnvapi-[0-9A-Za-z_-]{20,}\\b/gi, "[REDACTED_NVIDIA_KEY]")`;

  let targetAnchor = "";
  if (countOccurrences(fnBody, googleAnchor) === 1) {
    targetAnchor = googleAnchor;
  } else if (countOccurrences(fnBody, skAnchor) === 1) {
    targetAnchor = skAnchor;
  } else {
    return {
      status: "conflict",
      reason:
        "Could not find a unique replacement anchor inside redactSecrets(). Apply snippet #1 manually.",
    };
  }

  const idxInBody = fnBody.indexOf(targetAnchor);
  const lineStart = fnBody.lastIndexOf("\n", idxInBody) + 1;
  const indent = fnBody.slice(lineStart, idxInBody).match(/^[ \t]*/)?.[0] || "    ";
  const newFnBody =
    fnBody.slice(0, idxInBody + targetAnchor.length) +
    `\n${indent}${nvidiaLine}` +
    fnBody.slice(idxInBody + targetAnchor.length);

  const patched = original.slice(0, fnStart) + newFnBody + original.slice(closeBrace + 1);
  return {
    status: "patch_ready",
    notes: ["Adds NVIDIA API key redaction pattern to redactSecrets()."],
    patched,
  };
}

function patchServerTs(original) {
  let content = original;
  const notes = [];
  let changed = false;

  const hasNvidiaImport = content.includes("./server/nvidia.ts");
  const hasSecretsImport = content.includes("./server/secretsLoader.ts");
  const hasBootLoad = content.includes("loadUserSecretsFile(");

  if (hasNvidiaImport && hasSecretsImport && hasBootLoad) {
    notes.push("Imports and boot secrets loader already present.");
  } else if (hasNvidiaImport || hasSecretsImport || hasBootLoad) {
    return {
      status: "conflict",
      reason:
        "Partial NVIDIA/secretsLoader import state detected in server.ts. Refusing ambiguous edit.",
    };
  } else {
    const primaryImportAnchor = "import { createEngineeringRuntime } from './server/engineeringRouter.ts';";
    const fallbackImportAnchor = "import { createCompanionRuntime } from './server/companionRouter.ts';";
    let importAnchor = "";
    if (countOccurrences(content, primaryImportAnchor) === 1) {
      importAnchor = primaryImportAnchor;
    } else if (countOccurrences(content, fallbackImportAnchor) === 1) {
      importAnchor = fallbackImportAnchor;
    } else {
      return {
        status: "conflict",
        reason:
          "Could not locate a unique import anchor in server.ts (expected engineeringRouter.ts or companionRouter.ts import).",
      };
    }

    const importBlock = `${importAnchor}
import {
  isNvidiaConfigured,
  getNvidiaStatus,
  createNvidiaChatCompletion,
  streamNvidiaChat,
  DEFAULT_NVIDIA_MODEL,
} from './server/nvidia.ts';
import {
  getSecretsFileStatus,
  loadUserSecretsFile,
} from './server/secretsLoader.ts';

// Load optional user-owned (0600) ~/.config/ultron/secrets.env without overwriting process.env
const bootSecretsLoad = loadUserSecretsFile();
if (bootSecretsLoad.error) {
  console.warn(\`[ULTRON Secrets] \${bootSecretsLoad.error}\`);
} else if (bootSecretsLoad.loadedVarNames.length > 0) {
  console.info(
    \`[ULTRON Secrets] Loaded \${bootSecretsLoad.loadedVarNames.length} variable(s) from private secrets file (\${bootSecretsLoad.modeOctal || '0600'}).\`,
  );
}`;
    content = content.replace(importAnchor, importBlock);
    notes.push("Adds NVIDIA NIM + secretsLoader imports and safe 0600 boot loader.");
    changed = true;
  }

  const statusRouteAnchor = "app.get('/v1/providers/status'";
  const statusCount = countOccurrences(content, statusRouteAnchor);
  if (statusCount > 1) {
    return {
      status: "conflict",
      reason: `Ambiguous /v1/providers/status route (found ${statusCount} occurrences).`,
    };
  }
  if (statusCount === 1) {
    const startIdx = content.indexOf(statusRouteAnchor);
    const openBrace = content.indexOf("{", startIdx);
    const closeBrace = findMatchingBrace(content, openBrace);
    if (closeBrace === -1) {
      return { status: "conflict", reason: "Could not parse /v1/providers/status handler block." };
    }
    const block = content.slice(startIdx, closeBrace + 1);
    if (block.includes("getNvidiaStatus") && block.includes("getSecretsFileStatus")) {
      notes.push("/v1/providers/status already reports NVIDIA & secretsFile metadata.");
    } else if (block.includes("getNvidiaStatus") && !block.includes("getSecretsFileStatus")) {
      const nvLine = "nvidia: nvStatus,";
      if (countOccurrences(block, nvLine) !== 1) {
        return {
          status: "conflict",
          reason:
            "Existing /v1/providers/status has NVIDIA status but lacks a unique anchor to insert secretsFile metadata.",
        };
      }
      const secretsSnippet = `nvidia: nvStatus,
      secretsFile: (() => {
        const sf = getSecretsFileStatus();
        return {
          exists: sf.exists,
          loaded: sf.loaded,
          ownerOk: sf.ownerOk,
          permissionsOk: sf.permissionsOk,
          modeOctal: sf.modeOctal,
          loadedVarCount: sf.loadedVarNames.length,
          loadedVarNames: sf.loadedVarNames,
          error: sf.error,
        };
      })(),`;
      const newBlock = block.replace(nvLine, secretsSnippet);
      content = content.slice(0, startIdx) + newBlock + content.slice(closeBrace + 1);
      notes.push("Adds non-secret secretsFile metadata to /v1/providers/status.");
      changed = true;
    } else {
      return {
        status: "conflict",
        reason:
          "Existing /v1/providers/status does not match expected structure. Update manually per patches/README_INTEGRATION_SNIPPETS.md.",
      };
    }
  } else {
    const modelsRouteAnchor = "  app.get('/v1/models', (_req, res) => {";
    if (countOccurrences(content, modelsRouteAnchor) !== 1) {
      return {
        status: "conflict",
        reason:
          "Missing /v1/providers/status and could not find unique anchor 'app.get(\\'/v1/models\\'' to insert it.",
      };
    }
    const newStatusRoute = `  // Multi-Provider Status (Zero credentials revealed)
  app.get('/v1/providers/status', async (_req, res) => {
    const nvStatus = getNvidiaStatus();
    const activeAi = await companion.getActiveAiProvider();
    res.json({
      activeProvider: activeAi.provider,
      activeModel: activeAi.model,
      gemini: {
        configured: isGeminiConfigured(),
        model: 'gemini-4-hydrogen',
      },
      nvidia: nvStatus,
      secretsFile: (() => {
        const sf = getSecretsFileStatus();
        return {
          exists: sf.exists,
          loaded: sf.loaded,
          ownerOk: sf.ownerOk,
          permissionsOk: sf.permissionsOk,
          modeOctal: sf.modeOctal,
          loadedVarCount: sf.loadedVarNames.length,
          loadedVarNames: sf.loadedVarNames,
          error: sf.error,
        };
      })(),
      ollama: {
        reachable: activeAi.ollamaReachable,
        baseUrl: activeAi.ollamaBaseUrl,
        model: process.env.OLLAMA_MODEL || 'qwen3.5:2b',
      },
    });
  });

`;
    content = content.replace(modelsRouteAnchor, newStatusRoute + modelsRouteAnchor);
    notes.push("Inserts GET /v1/providers/status endpoint (zero credentials exposed).");
    changed = true;
  }

  const recRouteAnchor = "app.get('/v1/recommended-model'";
  const recCount = countOccurrences(content, recRouteAnchor);
  if (recCount !== 1) {
    return {
      status: "conflict",
      reason:
        recCount === 0
          ? "Could not find /v1/recommended-model endpoint in server.ts."
          : `Ambiguous /v1/recommended-model endpoint (found ${recCount} occurrences).`,
    };
  }
  const recStart = content.indexOf(recRouteAnchor);
  const recOpen = content.indexOf("{", recStart);
  const recClose = findMatchingBrace(content, recOpen);
  if (recClose === -1) {
    return { status: "conflict", reason: "Could not parse /v1/recommended-model block." };
  }
  const recEndParen = content.indexOf(");", recClose);
  const recEnd = recEndParen !== -1 ? recEndParen + 2 : recClose + 1;
  const recBlock = content.slice(recStart, recEnd);

  if (
    recBlock.includes("ULTRON_PREFER_PROVIDER") &&
    recBlock.includes("isGeminiConfigured()") &&
    recBlock.includes("isNvidiaConfigured()")
  ) {
    notes.push("/v1/recommended-model already enforces Gemini -> NVIDIA -> default routing.");
  } else {
    const preNvidiaPattern =
      /^app\.get\('\/v1\/recommended-model',\s*\(_req,\s*res\)\s*=>\s*\{\s*res\.json\(\{\s*model:\s*models\[0\]\?\.id\s*\?\?\s*'[^']+',\s*reason:\s*'[^']*',?\s*\}\);\s*\}\);$/;
    if (!preNvidiaPattern.test(recBlock.trim())) {
      return {
        status: "conflict",
        reason:
          "Existing /v1/recommended-model has custom logic and cannot be safely auto-patched. Review patches/README_INTEGRATION_SNIPPETS.md.",
      };
    }
    const newRecBlock = `app.get('/v1/recommended-model', (_req, res) => {
    const prefer = process.env.ULTRON_PREFER_PROVIDER?.trim().toLowerCase();
    if (prefer === 'nvidia' && isNvidiaConfigured()) {
      res.json({
        model: DEFAULT_NVIDIA_MODEL,
        provider: 'nvidia',
        reason: 'NVIDIA NIM selected via ULTRON_PREFER_PROVIDER=nvidia (dual-key failover enabled)',
      });
      return;
    }
    if (isGeminiConfigured() && prefer !== 'ollama' && prefer !== 'nvidia') {
      res.json({
        model: 'gemini-2.5-flash',
        provider: 'gemini',
        reason: 'Gemini preserved as primary multimodal and web-grounded assistant (NVIDIA fallback ready)',
      });
      return;
    }
    if (isNvidiaConfigured() && prefer !== 'ollama') {
      res.json({
        model: DEFAULT_NVIDIA_MODEL,
        provider: 'nvidia',
        reason: 'NVIDIA NIM active fallback with dual-key failover',
      });
      return;
    }
    res.json({
      model: models[0]?.id ?? 'qwen3:8b',
      reason: 'Balanced default for Ultron web preview',
    });
  });`;
    content = content.slice(0, recStart) + newRecBlock + content.slice(recEnd);
    notes.push("Updates /v1/recommended-model to Gemini primary -> NVIDIA fallback -> default.");
    changed = true;
  }

  return {
    status: changed ? "patch_ready" : "already_integrated",
    notes,
    patched: content,
  };
}

function patchCompanionRouterTs(original) {
  let content = original;
  const notes = [];
  let changed = false;

  const hasNvidiaImport = content.includes('./nvidia.ts') || content.includes("./nvidia.ts");
  if (hasNvidiaImport) {
    if (
      !content.includes("isNvidiaConfigured") ||
      !content.includes("getNvidiaStatus") ||
      !content.includes("streamNvidiaChat")
    ) {
      return {
        status: "conflict",
        reason: "Partial ./nvidia.ts import detected in server/companionRouter.ts.",
      };
    }
    notes.push("NVIDIA imports already present.");
  } else {
    const geminiImportEnd = '} from "./gemini.ts";';
    if (countOccurrences(content, geminiImportEnd) !== 1) {
      return {
        status: "conflict",
        reason:
          'Could not locate unique anchor `} from "./gemini.ts";` in server/companionRouter.ts.',
      };
    }
    content = content.replace(
      geminiImportEnd,
      `${geminiImportEnd}\nimport {\n  isNvidiaConfigured,\n  getNvidiaStatus,\n  streamNvidiaChat,\n} from "./nvidia.ts";`,
    );
    notes.push("Adds isNvidiaConfigured, getNvidiaStatus, streamNvidiaChat imports.");
    changed = true;
  }

  const oldUnion = '"gemini" | "ollama" | "unconfigured"';
  const newUnion = '"gemini" | "nvidia" | "ollama" | "unconfigured"';
  const oldUnionCount = countOccurrences(content, oldUnion);
  const newUnionCount = countOccurrences(content, newUnion);
  if (oldUnionCount === 0 && newUnionCount >= 2) {
    notes.push("CompanionRuntime provider union types already include 'nvidia'.");
  } else if (oldUnionCount === 2 && newUnionCount === 0) {
    content = content.split(oldUnion).join(newUnion);
    notes.push("Extends CompanionRuntime provider union types to include 'nvidia'.");
    changed = true;
  } else {
    return {
      status: "conflict",
      reason: `Ambiguous CompanionRuntime provider union types (old=${oldUnionCount}, new=${newUnionCount}).`,
    };
  }

  const activeAnchor = "const getActiveAiProvider = async () => {";
  if (countOccurrences(content, activeAnchor) !== 1) {
    return {
      status: "conflict",
      reason: "Could not locate unique 'const getActiveAiProvider = async () => {' block.",
    };
  }
  const activeStart = content.indexOf(activeAnchor);
  const activeOpen = content.indexOf("{", activeStart);
  const activeClose = findMatchingBrace(content, activeOpen);
  if (activeClose === -1) {
    return { status: "conflict", reason: "Could not parse getActiveAiProvider() body." };
  }
  const activeBody = content.slice(activeStart, activeClose + 1);
  if (
    activeBody.includes("isNvidiaConfigured()") &&
    activeBody.includes("ULTRON_PREFER_PROVIDER") &&
    activeBody.includes("isGeminiConfigured()")
  ) {
    notes.push("getActiveAiProvider() already enforces Gemini -> NVIDIA -> Ollama routing.");
  } else if (activeBody.includes("isNvidiaConfigured()")) {
    return {
      status: "conflict",
      reason: "getActiveAiProvider() has partial/custom NVIDIA logic. Refusing ambiguous edit.",
    };
  } else {
    const geminiCheckAnchor = "    if (isGeminiConfigured()) {";
    const ollamaModelAnchor = '    const ollamaModel = process.env.OLLAMA_MODEL?.trim() || "qwen3.5:2b";';
    if (
      countOccurrences(activeBody, geminiCheckAnchor) !== 1 ||
      countOccurrences(activeBody, ollamaModelAnchor) !== 1
    ) {
      return {
        status: "conflict",
        reason:
          "Could not locate unique anchors inside getActiveAiProvider(). Review patches/README_INTEGRATION_SNIPPETS.md.",
      };
    }

    let newActiveBody = activeBody.replace(
      ollamaModelAnchor,
      `${ollamaModelAnchor}\n    const prefer = process.env.ULTRON_PREFER_PROVIDER?.trim().toLowerCase();`,
    );
    newActiveBody = newActiveBody.replace(
      geminiCheckAnchor,
      `    if (prefer === "nvidia" && isNvidiaConfigured()) {
      const nv = getNvidiaStatus();
      return {
        provider: "nvidia" as const,
        model: nv.defaultModel,
        activeKeySlot: nv.activeKeySlot,
        ollamaReachable: false,
        ollamaBaseUrl: ollamaUrl,
      };
    }

    if (isGeminiConfigured() && prefer !== "ollama" && prefer !== "nvidia") {`,
    );
    const ollamaCheckAnchor = "    const ollama = await checkOllamaStatus(ollamaUrl);";
    if (countOccurrences(newActiveBody, ollamaCheckAnchor) !== 1) {
      return {
        status: "conflict",
        reason: "Could not locate unique Ollama check anchor inside getActiveAiProvider().",
      };
    }
    newActiveBody = newActiveBody.replace(
      ollamaCheckAnchor,
      `    if (isNvidiaConfigured() && prefer !== "ollama") {
      const nv = getNvidiaStatus();
      return {
        provider: "nvidia" as const,
        model: nv.defaultModel,
        activeKeySlot: nv.activeKeySlot,
        ollamaReachable: false,
        ollamaBaseUrl: ollamaUrl,
      };
    }

    ${ollamaCheckAnchor.trim()}`,
    );
    content = content.slice(0, activeStart) + newActiveBody + content.slice(activeClose + 1);
    notes.push("Updates getActiveAiProvider() to Gemini primary -> NVIDIA fallback -> Ollama.");
    changed = true;
  }

  // streamConversation(): full Gemini -> NVIDIA -> Ollama cascade preserving cancellation & streaming
  const streamAnchor = 'const streamConversation: CompanionRuntime["streamConversation"] = async (params) => {';
  if (countOccurrences(content, streamAnchor) !== 1) {
    return {
      status: "conflict",
      reason: "Could not locate unique streamConversation() declaration.",
    };
  }
  const streamStart = content.indexOf(streamAnchor);
  const streamOpen = content.indexOf("{", streamStart);
  const streamClose = findMatchingBrace(content, streamOpen);
  if (streamClose === -1) {
    return { status: "conflict", reason: "Could not parse streamConversation() body." };
  }
  const streamBody = content.slice(streamStart, streamClose + 1);

  if (
    streamBody.includes("streamNvidiaChat(") &&
    streamBody.includes("isGeminiConfigured()") &&
    streamBody.includes("catch (geminiErr)") &&
    streamBody.includes("catch (nvidiaErr)")
  ) {
    notes.push("streamConversation() already enforces full v3 Gemini -> NVIDIA -> Ollama cascade.");
  } else if (streamBody.includes("streamNvidiaChat(")) {
    return {
      status: "conflict",
      reason:
        "streamConversation() already contains NVIDIA code without full v3 Ollama cascade (catch (nvidiaErr)). Review patches/README_INTEGRATION_SNIPPETS.md to upgrade manually.",
    };
  } else {
    const geminiBranchStart = "      if (isGeminiConfigured()) {";
    if (countOccurrences(streamBody, geminiBranchStart) !== 1) {
      return {
        status: "conflict",
        reason: "Could not find unique 'if (isGeminiConfigured()) {' branch in streamConversation().",
      };
    }
    const gbIdx = streamBody.indexOf(geminiBranchStart);
    const gbOpen = streamBody.indexOf("{", gbIdx);
    const gbClose = findMatchingBrace(streamBody, gbOpen);
    if (gbClose === -1) {
      return {
        status: "conflict",
        reason: "Could not parse Gemini branch inside streamConversation().",
      };
    }
    const innerGemini = streamBody.slice(gbOpen + 1, gbClose).trim();
    const replacement = `      const prefer = process.env.ULTRON_PREFER_PROVIDER?.trim().toLowerCase();
      const buildNvidiaSystemPrompt = () =>
        [
          "You are ULTRON, a desktop AI assistant on Ubuntu Linux.",
          params.language === "ta-IN"
            ? "Respond natively in Tamil (தமிழ்)."
            : params.language === "ta-Latn"
              ? "Respond in conversational Tanglish (Tamil written in English script)."
              : "Provide clear, concise, and accurate responses.",
          ocrText ? \`Visible Screen Context:\\n\${ocrText}\` : "",
          accessibilitySummary ? \`Accessibility Tree Context:\\n\${accessibilitySummary}\` : "",
        ]
          .filter(Boolean)
          .join("\\n\\n");

      const tryNvidiaStream = async (): Promise<{
        outcome: "ok" | "interrupted" | "fallback_ollama";
        model: string;
      }> => {
        const nv = getNvidiaStatus();
        let yieldedNvidia = false;
        try {
          for await (const chunk of streamNvidiaChat({
            messages: params.messages.map((m) => ({ role: m.role, content: m.content })),
            systemPrompt: buildNvidiaSystemPrompt(),
            signal: controller.signal,
          })) {
            if (controller.signal.aborted || deps.getInterruptGeneration() !== startGen) {
              return { outcome: "interrupted", model: chunk.model || nv.defaultModel };
            }
            if (chunk.delta) {
              yieldedNvidia = true;
              params.onDelta(chunk.delta);
            }
          }
          return { outcome: "ok", model: nv.defaultModel };
        } catch (nvidiaErr) {
          if (controller.signal.aborted || deps.getInterruptGeneration() !== startGen) {
            return { outcome: "interrupted", model: nv.defaultModel };
          }
          if (!yieldedNvidia) {
            // Cascade to Ollama final fallback when NVIDIA fails before streaming any token
            return { outcome: "fallback_ollama", model: nv.defaultModel };
          }
          throw nvidiaErr;
        }
      };

      // Explicit NVIDIA preference or Gemini unconfigured -> NVIDIA (then Ollama on pre-token failure)
      if ((prefer === "nvidia" || !isGeminiConfigured()) && prefer !== "ollama" && isNvidiaConfigured()) {
        const nvRes = await tryNvidiaStream();
        if (nvRes.outcome === "interrupted") {
          return { provider: "nvidia", model: nvRes.model, interrupted: true };
        }
        if (nvRes.outcome === "ok") {
          return { provider: "nvidia", model: nvRes.model };
        }
      }

      if (isGeminiConfigured() && prefer !== "nvidia" && prefer !== "ollama") {
        let yieldedGemini = false;
        try {
          const guardedOnDelta = (d: string) => {
            if (d) yieldedGemini = true;
            params.onDelta(d);
          };
          const origOnDelta = params.onDelta;
          params.onDelta = guardedOnDelta;
          try {
            ${innerGemini}
          } finally {
            params.onDelta = origOnDelta;
          }
        } catch (geminiErr) {
          if (controller.signal.aborted || deps.getInterruptGeneration() !== startGen) {
            return { provider: "gemini", model: "gemini-4-hydrogen", interrupted: true };
          }
          // Cascade Gemini -> NVIDIA -> Ollama only if no Gemini token was emitted yet
          if (!yieldedGemini && isNvidiaConfigured()) {
            const nvRes = await tryNvidiaStream();
            if (nvRes.outcome === "interrupted") {
              return { provider: "nvidia", model: nvRes.model, interrupted: true };
            }
            if (nvRes.outcome === "ok") {
              return { provider: "nvidia", model: nvRes.model };
            }
          } else if (yieldedGemini) {
            throw geminiErr;
          }
        }
      }`;

    const newStreamBody =
      streamBody.slice(0, gbIdx) + replacement + streamBody.slice(gbClose + 1);
    content = content.slice(0, streamStart) + newStreamBody + content.slice(streamClose + 1);
    notes.push("Adds complete Gemini -> NVIDIA -> Ollama streaming cascade preserving cancellation.");
    changed = true;
  }

  return {
    status: changed ? "patch_ready" : "already_integrated",
    notes,
    patched: content,
  };
}

function makeTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function runRollback(opts, realTarget) {
  const rootCheck = validateBackupPathSafety(opts.backupRoot, realTarget, "backup root");
  if (!rootCheck.ok && !opts.backupDir) {
    console.error(`[FAIL] ${rootCheck.error}`);
    process.exit(1);
  }

  let bDir = opts.backupDir;
  if (!bDir) {
    if (!fs.existsSync(opts.backupRoot)) {
      console.error(`[FAIL] No backup directory found under ${opts.backupRoot}`);
      process.exit(1);
    }
    const entries = fs
      .readdirSync(opts.backupRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith("integration-"))
      .map((e) => e.name)
      .sort();
    if (entries.length === 0) {
      console.error(`[FAIL] No integration-* backup manifests found under ${opts.backupRoot}`);
      process.exit(1);
    }
    bDir = path.join(opts.backupRoot, entries[entries.length - 1]);
  }

  const bDirCheck = validateBackupPathSafety(bDir, realTarget, "backup directory");
  if (!bDirCheck.ok) {
    console.error(`[FAIL] ${bDirCheck.error}`);
    process.exit(1);
  }
  if (!fs.existsSync(bDir) || !fs.lstatSync(bDir).isDirectory()) {
    console.error(`[FAIL] Invalid backup directory: ${bDir}`);
    process.exit(1);
  }

  const targetFile = path.join(bDir, "target_repo.txt");
  const modFile = path.join(bDir, "modified_files.txt");
  const beforeFile = path.join(bDir, "checksums_before.json");
  const origDir = path.join(bDir, "orig");

  for (const req of [targetFile, modFile, beforeFile, origDir]) {
    if (isSymlink(req)) {
      console.error(`[FAIL] Unsafe backup manifest: symlink detected at ${req}`);
      process.exit(1);
    }
    if (!fs.existsSync(req)) {
      console.error(`[FAIL] Unsafe/incomplete backup manifest: missing ${req}`);
      process.exit(1);
    }
  }
  if (!fs.lstatSync(origDir).isDirectory()) {
    console.error(`[FAIL] Unsafe backup manifest: orig is not a directory: ${origDir}`);
    process.exit(1);
  }

  const recordedTargetRaw = fs.readFileSync(targetFile, "utf8").split(/\r?\n/)[0].trim();
  if (!recordedTargetRaw || !fs.existsSync(recordedTargetRaw) || isSymlink(recordedTargetRaw)) {
    console.error(`[FAIL] Recorded target repo missing or unsafe: ${recordedTargetRaw}`);
    process.exit(1);
  }
  const realRecorded = fs.realpathSync(recordedTargetRaw);
  if (realTarget !== realRecorded) {
    console.error(
      `[FAIL] Integration backup target mismatch: belongs to ${realRecorded}, not ${realTarget}`,
    );
    process.exit(1);
  }

  const modList = fs
    .readFileSync(modFile, "utf8")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (modList.length === 0) {
    console.error(`[FAIL] Integration backup manifest has zero recorded files: ${bDir}`);
    process.exit(1);
  }

  let expectedBefore;
  try {
    expectedBefore = JSON.parse(fs.readFileSync(beforeFile, "utf8"));
  } catch {
    console.error(`[FAIL] Unsafe backup manifest: invalid JSON in ${beforeFile}`);
    process.exit(1);
  }
  if (!expectedBefore || typeof expectedBefore !== "object" || Array.isArray(expectedBefore)) {
    console.error(`[FAIL] Unsafe backup manifest: checksums_before.json must be an object.`);
    process.exit(1);
  }

  // Preflight EVERY entry strictly before modifying anything
  const seen = new Set();
  for (const rel of modList) {
    if (seen.has(rel)) {
      console.error(`[FAIL] Unsafe backup manifest: duplicate entry '${rel}'.`);
      process.exit(1);
    }
    seen.add(rel);
    if (rel.startsWith("/") || rel.includes("..") || !ALLOWED_TARGETS.has(rel)) {
      console.error(`[FAIL] Refusing to roll back non-allowlisted or unsafe path: ${rel}`);
      process.exit(1);
    }
    const expHash = expectedBefore[rel];
    if (typeof expHash !== "string" || !SHA256_RE.test(expHash)) {
      console.error(`[FAIL] Unsafe backup manifest: missing/invalid SHA-256 for '${rel}'.`);
      process.exit(1);
    }
    const symCheck = checkNoSymlinkPath(realTarget, rel);
    if (!symCheck.ok) {
      console.error(`[FAIL] ${symCheck.error}`);
      process.exit(1);
    }
    const src = path.join(origDir, rel);
    if (isSymlink(src) || !fs.existsSync(src) || !fs.lstatSync(src).isFile()) {
      console.error(`[FAIL] Missing or unsafe backup copy: ${src}`);
      process.exit(1);
    }
    const origBuf = fs.readFileSync(src);
    if (sha256Hex(origBuf) !== expHash) {
      console.error(`[FAIL] Backup checksum mismatch for ${rel}; refusing corrupted manifest.`);
      process.exit(1);
    }
  }

  // Apply restore and verify post-restore checksums
  for (const rel of modList) {
    const src = path.join(origDir, rel);
    const dst = path.join(realTarget, rel);
    const origBuf = fs.readFileSync(src);
    const mode = fs.existsSync(dst) ? fs.statSync(dst).mode & 0o777 : 0o644;
    atomicWriteFile(dst, origBuf.toString("utf8"), mode);
    const restoredHash = sha256Hex(fs.readFileSync(dst));
    if (restoredHash !== expectedBefore[rel]) {
      console.error(`[CRITICAL] Post-restore checksum mismatch on ${rel}!`);
      process.exit(1);
    }
    console.log(`[RESTORED] ${rel} (sha256 verified)`);
  }

  console.log("[PASS] Integration rollback complete. All restored file checksums verified.");
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const repoCheck = validateRepoRoot(opts.repoDir);
  if (!repoCheck.ok) {
    console.error(`[FAIL] ${repoCheck.error}`);
    process.exit(1);
  }
  const realTarget = repoCheck.realTarget;

  if (opts.mode === "rollback") {
    runRollback(opts, realTarget);
    return;
  }

  const backupRootCheck = validateBackupPathSafety(opts.backupRoot, realTarget, "backup root");
  if (!backupRootCheck.ok) {
    console.error(`[FAIL] ${backupRootCheck.error}`);
    process.exit(1);
  }

  console.log("================================================================");
  console.log("ULTRON Automated NVIDIA Provider Integrator (v3)");
  console.log(`Target repo : ${realTarget}`);
  console.log(`Mode        : ${opts.mode}`);
  console.log("================================================================");

  const errors = [];
  const plan = [
    { rel: "server/safety.ts", patchFn: patchSafetyTs },
    { rel: "server.ts", patchFn: patchServerTs },
    { rel: "server/companionRouter.ts", patchFn: patchCompanionRouterTs },
  ];

  if (!opts.allowMissingAdditive && (opts.mode === "apply" || opts.mode === "preflight")) {
    for (const dep of ["server/nvidia.ts", "server/secretsLoader.ts"]) {
      const depPath = path.join(realTarget, dep);
      if (!fs.existsSync(depPath) || isSymlink(depPath)) {
        errors.push(
          `Missing or unsafe additive dependency: ${dep}. Run install-nvidia-migration.sh first.`,
        );
      }
    }
  }

  const results = [];
  for (const item of plan) {
    const symCheck = checkNoSymlinkPath(realTarget, item.rel);
    if (!symCheck.ok) {
      errors.push(symCheck.error);
      continue;
    }
    if (!fs.existsSync(symCheck.full)) {
      errors.push(`Missing required target file: ${item.rel}`);
      continue;
    }
    const origBuf = fs.readFileSync(symCheck.full);
    const origText = origBuf.toString("utf8");
    const mode = fs.statSync(symCheck.full).mode & 0o777;
    const outcome = item.patchFn(origText);
    results.push({
      rel: item.rel,
      full: symCheck.full,
      mode,
      origBuf,
      origText,
      outcome,
    });
    if (outcome.status === "conflict") {
      errors.push(`${item.rel}: ${outcome.reason}`);
    } else if (outcome.status === "already_integrated") {
      console.log(`[UNCHANGED] ${item.rel} (already integrated)`);
      for (const n of outcome.notes) console.log(`  - ${n}`);
    } else {
      console.log(`[PATCH-READY] ${item.rel}`);
      for (const n of outcome.notes) console.log(`  + ${n}`);
    }
  }

  if (errors.length > 0) {
    console.error("");
    console.error("[ABORT] Integration refused (all-or-nothing: ZERO files were modified):");
    for (const e of errors) console.error(`  - ${e}`);
    console.error("Fallback: review patches/README_INTEGRATION_SNIPPETS.md for manual instructions.");
    process.exit(1);
  }

  const toWrite = results.filter((r) => r.outcome.status === "patch_ready");
  if (toWrite.length === 0) {
    console.log("[PASS] All integration points are already up to date. Zero backups or writes needed.");
    return;
  }

  if (opts.mode === "dry-run" || opts.mode === "preflight") {
    console.log(
      `[${opts.mode.toUpperCase()}] ${toWrite.length} file(s) ready for safe additive integration. No files were written.`,
    );
    return;
  }

  let backupDir = path.join(opts.backupRoot, `integration-${makeTimestamp()}`);
  if (fs.existsSync(backupDir)) {
    backupDir = `${backupDir}-${process.pid}`;
  }
  const bCheck = validateBackupPathSafety(backupDir, realTarget, "backup directory");
  if (!bCheck.ok) {
    console.error(`[FAIL] ${bCheck.error}`);
    process.exit(1);
  }
  const origDir = path.join(backupDir, "orig");
  fs.mkdirSync(origDir, { recursive: true, mode: 0o700 });

  const checksumsBefore = {};
  const checksumsAfter = {};
  const modifiedRels = [];

  for (const r of toWrite) {
    const bDest = path.join(origDir, r.rel);
    fs.mkdirSync(path.dirname(bDest), { recursive: true, mode: 0o700 });
    fs.writeFileSync(bDest, r.origBuf, { mode: r.mode });
    const verifyBuf = fs.readFileSync(bDest);
    if (sha256Hex(verifyBuf) !== sha256Hex(r.origBuf)) {
      console.error(`[FAIL] Backup verification failed for ${r.rel}. Zero target files modified.`);
      process.exit(1);
    }
    checksumsBefore[r.rel] = sha256Hex(r.origBuf);
    checksumsAfter[r.rel] = sha256Hex(Buffer.from(r.outcome.patched, "utf8"));
    modifiedRels.push(r.rel);
  }

  fs.writeFileSync(path.join(backupDir, "target_repo.txt"), `${realTarget}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(backupDir, "modified_files.txt"), `${modifiedRels.join("\n")}\n`, {
    mode: 0o600,
  });
  fs.writeFileSync(
    path.join(backupDir, "checksums_before.json"),
    `${JSON.stringify(checksumsBefore, null, 2)}\n`,
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(backupDir, "checksums_after.json"),
    `${JSON.stringify(checksumsAfter, null, 2)}\n`,
    { mode: 0o600 },
  );

  const writtenSoFar = [];
  try {
    for (const r of toWrite) {
      atomicWriteFile(r.full, r.outcome.patched, r.mode);
      writtenSoFar.push(r);
      console.log(`[PATCHED] ${r.rel}`);
    }
  } catch (err) {
    console.error(
      `[FAIL] Write error during integration: ${err instanceof Error ? err.message : String(err)}`,
    );
    for (const w of writtenSoFar) {
      try {
        atomicWriteFile(w.full, w.origBuf.toString("utf8"), w.mode);
        console.error(`[ROLLED BACK] ${w.rel}`);
      } catch (rbErr) {
        console.error(
          `[CRITICAL] Rollback error on ${w.rel}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
        );
      }
    }
    process.exit(1);
  }

  const safetyNow = fs.readFileSync(path.join(realTarget, "server/safety.ts"), "utf8");
  const serverNow = fs.readFileSync(path.join(realTarget, "server.ts"), "utf8");
  const routerNow = fs.readFileSync(path.join(realTarget, "server/companionRouter.ts"), "utf8");
  const checksOk =
    safetyNow.includes("REDACTED_NVIDIA_KEY") &&
    serverNow.includes("loadUserSecretsFile()") &&
    serverNow.includes("/v1/providers/status") &&
    serverNow.includes("ULTRON_PREFER_PROVIDER") &&
    routerNow.includes("streamNvidiaChat(") &&
    routerNow.includes("isGeminiConfigured()") &&
    routerNow.includes("catch (geminiErr)") &&
    routerNow.includes("catch (nvidiaErr)");

  if (!checksOk) {
    console.error("[FAIL] Post-patch routing verification failed; rolling back immediately.");
    for (const w of writtenSoFar) {
      atomicWriteFile(w.full, w.origBuf.toString("utf8"), w.mode);
    }
    process.exit(1);
  }

  console.log("================================================================");
  console.log(`[PASS] Automated v3 integration complete (${toWrite.length} file(s) updated).`);
  console.log("Routing verified : Gemini (primary) -> NVIDIA NIM (fallback) -> Ollama (final)");
  console.log(`Backup manifest  : ${backupDir}`);
  console.log(
    `Rollback command : node integrate-nvidia-provider.mjs "${realTarget}" --rollback --backup-dir="${backupDir}"`,
  );
  console.log("================================================================");
}

main();
