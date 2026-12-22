import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "./safety.ts";
import { containsSensitiveSecret } from "./security.ts";

export type MemoryCategory =
  | "preferences"
  | "projects"
  | "conversations"
  | "frequent_apps"
  | "task_history"
  | "language";

export const DEFAULT_PROJECT_ID = "global";

export function normalizeProjectId(raw?: unknown): string {
  if (typeof raw !== "string") return DEFAULT_PROJECT_ID;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || DEFAULT_PROJECT_ID;
}

export interface MemoryItem {
  id: string;
  userId: string;
  projectId: string;
  category: MemoryCategory;
  content: string;
  metadata: Record<string, unknown>;
  created_at: number;
}

export interface ConversationTurn {
  role: "user" | "assistant";
  content: string;
  ts: number;
  intent?: string;
}

export interface ConversationRecord {
  id: string;
  userId: string;
  projectId: string;
  title: string;
  language: string;
  turns: ConversationTurn[];
  createdAt: number;
  updatedAt: number;
}

interface UserBucket {
  memories: MemoryItem[];
  conversations: ConversationRecord[];
  preferences: Record<string, string | boolean | number>;
  frequentApps: Record<string, number>;
}

interface PersistedShape {
  version: 1;
  users: Record<string, UserBucket>;
}

const VALID_CATEGORIES = new Set<MemoryCategory>([
  "preferences",
  "projects",
  "conversations",
  "frequent_apps",
  "task_history",
  "language",
]);

function normalizeCategory(raw: unknown): MemoryCategory {
  if (typeof raw === "string" && VALID_CATEGORIES.has(raw as MemoryCategory)) {
    return raw as MemoryCategory;
  }
  return "projects";
}

function emptyBucket(): UserBucket {
  return {
    memories: [],
    conversations: [],
    preferences: { language: "en-IN", memoryEnabled: true, storeConversations: true },
    frequentApps: {},
  };
}

function atomicWriteOwnerOnly(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on filesystems that disallow chmod
  }
}

export class PersistentMemoryStore {
  private readonly persistPath: string | null;
  private data: PersistedShape = { version: 1, users: {} };

  constructor(options?: { persistPath?: string | null }) {
    if (options?.persistPath === null) {
      this.persistPath = null;
    } else if (options?.persistPath) {
      this.persistPath = path.resolve(options.persistPath);
    } else if (process.env.ULTRON_EPHEMERAL_MEMORY === "1") {
      this.persistPath = null;
    } else if (process.env.ULTRON_MEMORY_PATH?.trim()) {
      this.persistPath = path.resolve(process.env.ULTRON_MEMORY_PATH.trim());
    } else {
      this.persistPath = path.join(os.homedir(), ".config", "ultron", "memory-store.json");
    }
    this.load();
  }

  private load(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = fs.readFileSync(this.persistPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedShape>;
      if (parsed && typeof parsed.users === "object" && parsed.users !== null) {
        // Backfill projectId on legacy entries so older stores stay compatible without bleeding.
        for (const bucket of Object.values(parsed.users)) {
          if (Array.isArray(bucket.memories)) {
            bucket.memories = bucket.memories.map((m) => ({
              ...m,
              projectId: normalizeProjectId(m.projectId ?? m.metadata?.projectId),
            }));
          }
          if (Array.isArray(bucket.conversations)) {
            bucket.conversations = bucket.conversations.map((c) => ({
              ...c,
              projectId: normalizeProjectId(c.projectId),
            }));
          }
        }
        this.data = { version: 1, users: parsed.users };
      }
    } catch {
      // Keep clean empty store if corrupt
    }
  }

  private save(): void {
    if (!this.persistPath) return;
    try {
      atomicWriteOwnerOnly(this.persistPath, JSON.stringify(this.data, null, 2));
    } catch {
      // Non-fatal
    }
  }

  private bucketFor(userId: string): UserBucket {
    const safeUser = String(userId || "local-default").trim() || "local-default";
    if (!this.data.users[safeUser]) {
      this.data.users[safeUser] = emptyBucket();
    }
    return this.data.users[safeUser];
  }

  get backendLabel(): string {
    return this.persistPath ? "persistent-json-0600" : "ephemeral-memory";
  }

  store(params: {
    userId: string;
    content: string;
    category?: unknown;
    projectId?: string;
    metadata?: Record<string, unknown>;
    sensitive?: boolean;
  }): { ok: boolean; item?: MemoryItem; error?: string; total?: number } {
    if (params.sensitive) {
      return {
        ok: false,
        error: "Sensitive screen or credential content cannot be stored in long-term memory.",
      };
    }
    const rawContent = String(params.content || "").trim();
    if (!rawContent) {
      return { ok: false, error: "Content is required." };
    }
    if (rawContent.length > 8000) {
      return { ok: false, error: "Memory entry exceeds maximum length (8000 chars)." };
    }
    if (containsSensitiveSecret(rawContent)) {
      return {
        ok: false,
        error: "Rejected: memory entries must not contain passwords, API keys, tokens, or private keys.",
      };
    }
    const bucket = this.bucketFor(params.userId);
    const cleaned = redactSecrets(rawContent);
    const projectId = normalizeProjectId(params.projectId ?? params.metadata?.projectId);
    const safeMetadata =
      params.metadata && typeof params.metadata === "object"
        ? JSON.parse(redactSecrets(JSON.stringify(params.metadata)))
        : {};
    safeMetadata.projectId = projectId;

    const item: MemoryItem = {
      id: `mem_${crypto.randomBytes(6).toString("hex")}`,
      userId: params.userId,
      projectId,
      category: normalizeCategory(params.category ?? params.metadata?.category),
      content: cleaned,
      metadata: safeMetadata,
      created_at: Math.floor(Date.now() / 1000),
    };
    bucket.memories.unshift(item);
    if (bucket.memories.length > 500) bucket.memories.length = 500;
    this.save();
    return { ok: true, item: { ...item }, total: bucket.memories.length };
  }

  list(
    userId: string,
    options?: { category?: MemoryCategory; limit?: number; projectId?: string },
  ): MemoryItem[] {
    const bucket = this.bucketFor(userId);
    const limit = Math.max(1, Math.min(200, options?.limit ?? 100));
    const scopeProject =
      options?.projectId !== undefined ? normalizeProjectId(options.projectId) : undefined;

    const filtered = bucket.memories.filter((m) => {
      if (options?.category && m.category !== options.category) return false;
      if (scopeProject !== undefined && normalizeProjectId(m.projectId) !== scopeProject) {
        return false;
      }
      return true;
    });
    return filtered.slice(0, limit).map((m) => ({ ...m }));
  }

  listProjects(userId: string): Array<{ projectId: string; count: number }> {
    const bucket = this.bucketFor(userId);
    const counts = new Map<string, number>();
    for (const m of bucket.memories) {
      const pid = normalizeProjectId(m.projectId);
      counts.set(pid, (counts.get(pid) ?? 0) + 1);
    }
    for (const c of bucket.conversations) {
      const pid = normalizeProjectId(c.projectId);
      if (!counts.has(pid)) counts.set(pid, 0);
    }
    if (!counts.has(DEFAULT_PROJECT_ID)) counts.set(DEFAULT_PROJECT_ID, 0);
    return Array.from(counts.entries())
      .map(([projectId, count]) => ({ projectId, count }))
      .sort((a, b) =>
        a.projectId === DEFAULT_PROJECT_ID
          ? -1
          : b.projectId === DEFAULT_PROJECT_ID
            ? 1
            : b.count - a.count || a.projectId.localeCompare(b.projectId),
      );
  }

  search(
    userId: string,
    query: string,
    topK = 5,
    category?: MemoryCategory,
    projectId?: string,
  ): Array<{
    id: string;
    projectId: string;
    category: MemoryCategory;
    content: string;
    score: number;
    metadata: Record<string, unknown>;
    created_at: number;
  }> {
    const bucket = this.bucketFor(userId);
    const q = String(query || "").trim().toLowerCase();
    const terms = q.split(/\s+/).filter((t) => t.length > 1);
    const scopeProject = projectId !== undefined ? normalizeProjectId(projectId) : undefined;

    const pool = bucket.memories.filter((m) => {
      if (category && m.category !== category) return false;
      if (scopeProject !== undefined && normalizeProjectId(m.projectId) !== scopeProject) {
        return false;
      }
      return true;
    });

    const scored = pool
      .map((entry) => {
        if (!q) return { entry, score: 0.7 };
        const hay = `${entry.content} ${entry.category}`.toLowerCase();
        if (hay.includes(q)) return { entry, score: 0.96 };
        if (terms.length === 0) return { entry, score: 0 };
        const matches = terms.filter((t) => hay.includes(t)).length;
        return { entry, score: matches / terms.length };
      })
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || b.entry.created_at - a.entry.created_at)
      .slice(0, Math.max(1, Math.min(25, topK)));

    return scored.map(({ entry, score }) => ({
      id: entry.id,
      projectId: normalizeProjectId(entry.projectId),
      category: entry.category,
      content: entry.content,
      score: Number(score.toFixed(2)),
      metadata: entry.metadata,
      created_at: entry.created_at,
    }));
  }

  deleteById(userId: string, id: string, projectId?: string): boolean {
    const bucket = this.bucketFor(userId);
    const scopeProject = projectId !== undefined ? normalizeProjectId(projectId) : undefined;
    const before = bucket.memories.length;
    bucket.memories = bucket.memories.filter((m) => {
      if (m.id !== id) return true;
      if (scopeProject !== undefined && normalizeProjectId(m.projectId) !== scopeProject) {
        return true;
      }
      return false;
    });
    if (bucket.memories.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  clearProject(
    userId: string,
    projectId: string,
  ): { projectId: string; deletedMemories: number; deletedConversations: number } {
    const targetProject = normalizeProjectId(projectId);
    const bucket = this.bucketFor(userId);
    const beforeMem = bucket.memories.length;
    const beforeConv = bucket.conversations.length;
    bucket.memories = bucket.memories.filter(
      (m) => normalizeProjectId(m.projectId) !== targetProject,
    );
    bucket.conversations = bucket.conversations.filter(
      (c) => normalizeProjectId(c.projectId) !== targetProject,
    );
    const deletedMemories = beforeMem - bucket.memories.length;
    const deletedConversations = beforeConv - bucket.conversations.length;
    if (deletedMemories > 0 || deletedConversations > 0) {
      this.save();
    }
    return { projectId: targetProject, deletedMemories, deletedConversations };
  }

  clearAll(userId: string): { deletedMemories: number; deletedConversations: number } {
    const bucket = this.bucketFor(userId);
    const deletedMemories = bucket.memories.length;
    const deletedConversations = bucket.conversations.length;
    bucket.memories = [];
    bucket.conversations = [];
    bucket.frequentApps = {};
    this.save();
    return { deletedMemories, deletedConversations };
  }

  setPreferences(userId: string, updates: Record<string, unknown>): Record<string, string | boolean | number> {
    const bucket = this.bucketFor(userId);
    for (const [key, val] of Object.entries(updates)) {
      if (!/^[a-zA-Z0-9_]{1,40}$/.test(key)) continue;
      if (typeof val === "string" || typeof val === "boolean" || typeof val === "number") {
        bucket.preferences[key] = typeof val === "string" ? redactSecrets(val).slice(0, 120) : val;
      }
    }
    this.save();
    return { ...bucket.preferences };
  }

  getPreferences(userId: string): Record<string, string | boolean | number> {
    return { ...this.bucketFor(userId).preferences };
  }

  recordFrequentApp(userId: string, app: string): void {
    const safeApp = String(app || "").trim().toLowerCase().slice(0, 48);
    if (!safeApp) return;
    const bucket = this.bucketFor(userId);
    bucket.frequentApps[safeApp] = (bucket.frequentApps[safeApp] ?? 0) + 1;
    this.save();
  }

  recordConversationTurn(params: {
    userId: string;
    projectId?: string;
    conversationId?: string;
    userText: string;
    assistantText: string;
    language: string;
    intent?: string;
  }): ConversationRecord | null {
    const bucket = this.bucketFor(params.userId);
    if (bucket.preferences.storeConversations === false) return null;
    if (containsSensitiveSecret(params.userText)) return null;

    const now = Date.now();
    const projectId = normalizeProjectId(params.projectId);
    const cleanUser = redactSecrets(params.userText).slice(0, 2000);
    const cleanAssistant = redactSecrets(params.assistantText).slice(0, 4000);

    let conv = params.conversationId
      ? bucket.conversations.find((c) => c.id === params.conversationId)
      : undefined;
    if (!conv) {
      conv = {
        id: `conv_${crypto.randomBytes(6).toString("hex")}`,
        userId: params.userId,
        projectId,
        title: cleanUser.slice(0, 60) || "Conversation",
        language: params.language,
        turns: [],
        createdAt: now,
        updatedAt: now,
      };
      bucket.conversations.unshift(conv);
      if (bucket.conversations.length > 50) bucket.conversations.length = 50;
    }
    conv.turns.push({ role: "user", content: cleanUser, ts: now, intent: params.intent });
    conv.turns.push({ role: "assistant", content: cleanAssistant, ts: now });
    if (conv.turns.length > 100) conv.turns = conv.turns.slice(-100);
    conv.updatedAt = now;
    this.save();
    return conv;
  }

  listConversations(userId: string, projectId?: string): ConversationRecord[] {
    const scopeProject = projectId !== undefined ? normalizeProjectId(projectId) : undefined;
    return this.bucketFor(userId).conversations
      .filter((c) => scopeProject === undefined || normalizeProjectId(c.projectId) === scopeProject)
      .map((c) => ({
        ...c,
        turns: c.turns.slice(-6),
      }));
  }

  deleteConversation(userId: string, id: string): boolean {
    const bucket = this.bucketFor(userId);
    const before = bucket.conversations.length;
    bucket.conversations = bucket.conversations.filter((c) => c.id !== id);
    if (bucket.conversations.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  getStats(userId: string, projectId?: string): {
    entries: number;
    conversations: number;
    backend: string;
    projectId: string | null;
    projects: Array<{ projectId: string; count: number }>;
    byCategory: Record<string, number>;
    frequentApps: Array<{ app: string; count: number }>;
    preferences: Record<string, string | boolean | number>;
  } {
    const bucket = this.bucketFor(userId);
    const scopeProject = projectId !== undefined ? normalizeProjectId(projectId) : undefined;
    const memories = scopeProject
      ? bucket.memories.filter((m) => normalizeProjectId(m.projectId) === scopeProject)
      : bucket.memories;
    const conversations = scopeProject
      ? bucket.conversations.filter((c) => normalizeProjectId(c.projectId) === scopeProject)
      : bucket.conversations;

    const byCategory: Record<string, number> = {};
    for (const m of memories) {
      byCategory[m.category] = (byCategory[m.category] ?? 0) + 1;
    }
    const frequentApps = Object.entries(bucket.frequentApps)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([app, count]) => ({ app, count }));
    return {
      entries: memories.length,
      conversations: conversations.length,
      backend: this.backendLabel,
      projectId: scopeProject ?? null,
      projects: this.listProjects(userId),
      byCategory,
      frequentApps,
      preferences: { ...bucket.preferences },
    };
  }

  exportAll(userId: string, projectId?: string): {
    exportedAt: string;
    userId: string;
    projectId: string | null;
    memories: MemoryItem[];
    conversations: ConversationRecord[];
    preferences: Record<string, string | boolean | number>;
    frequentApps: Record<string, number>;
  } {
    const bucket = this.bucketFor(userId);
    const scopeProject = projectId !== undefined ? normalizeProjectId(projectId) : undefined;
    const memories = scopeProject
      ? bucket.memories.filter((m) => normalizeProjectId(m.projectId) === scopeProject)
      : bucket.memories;
    const conversations = scopeProject
      ? bucket.conversations.filter((c) => normalizeProjectId(c.projectId) === scopeProject)
      : bucket.conversations;

    return {
      exportedAt: new Date().toISOString(),
      userId,
      projectId: scopeProject ?? null,
      memories: memories.map((m) => ({ ...m })),
      conversations: conversations.map((c) => ({ ...c, turns: [...c.turns] })),
      preferences: { ...bucket.preferences },
      frequentApps: { ...bucket.frequentApps },
    };
  }
}
