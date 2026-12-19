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

export interface MemoryItem {
  id: string;
  userId: string;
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
    const item: MemoryItem = {
      id: `mem_${crypto.randomBytes(6).toString("hex")}`,
      userId: params.userId,
      category: normalizeCategory(params.category ?? params.metadata?.category),
      content: cleaned,
      metadata:
        params.metadata && typeof params.metadata === "object"
          ? JSON.parse(redactSecrets(JSON.stringify(params.metadata)))
          : {},
      created_at: Math.floor(Date.now() / 1000),
    };
    bucket.memories.unshift(item);
    if (bucket.memories.length > 500) bucket.memories.length = 500;
    this.save();
    return { ok: true, item: { ...item }, total: bucket.memories.length };
  }

  list(userId: string, options?: { category?: MemoryCategory; limit?: number }): MemoryItem[] {
    const bucket = this.bucketFor(userId);
    const limit = Math.max(1, Math.min(200, options?.limit ?? 100));
    const filtered = options?.category
      ? bucket.memories.filter((m) => m.category === options.category)
      : bucket.memories;
    return filtered.slice(0, limit).map((m) => ({ ...m }));
  }

  search(userId: string, query: string, topK = 5, category?: MemoryCategory): Array<{
    id: string;
    category: MemoryCategory;
    content: string;
    score: number;
    metadata: Record<string, unknown>;
    created_at: number;
  }> {
    const bucket = this.bucketFor(userId);
    const q = String(query || "").trim().toLowerCase();
    const terms = q.split(/\s+/).filter((t) => t.length > 1);
    const pool = category
      ? bucket.memories.filter((m) => m.category === category)
      : bucket.memories;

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
      category: entry.category,
      content: entry.content,
      score: Number(score.toFixed(2)),
      metadata: entry.metadata,
      created_at: entry.created_at,
    }));
  }

  deleteById(userId: string, id: string): boolean {
    const bucket = this.bucketFor(userId);
    const before = bucket.memories.length;
    bucket.memories = bucket.memories.filter((m) => m.id !== id);
    if (bucket.memories.length !== before) {
      this.save();
      return true;
    }
    return false;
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
    const cleanUser = redactSecrets(params.userText).slice(0, 2000);
    const cleanAssistant = redactSecrets(params.assistantText).slice(0, 4000);

    let conv = params.conversationId
      ? bucket.conversations.find((c) => c.id === params.conversationId)
      : undefined;
    if (!conv) {
      conv = {
        id: `conv_${crypto.randomBytes(6).toString("hex")}`,
        userId: params.userId,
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

  listConversations(userId: string): ConversationRecord[] {
    return this.bucketFor(userId).conversations.map((c) => ({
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

  getStats(userId: string): {
    entries: number;
    conversations: number;
    backend: string;
    byCategory: Record<string, number>;
    frequentApps: Array<{ app: string; count: number }>;
    preferences: Record<string, string | boolean | number>;
  } {
    const bucket = this.bucketFor(userId);
    const byCategory: Record<string, number> = {};
    for (const m of bucket.memories) {
      byCategory[m.category] = (byCategory[m.category] ?? 0) + 1;
    }
    const frequentApps = Object.entries(bucket.frequentApps)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([app, count]) => ({ app, count }));
    return {
      entries: bucket.memories.length,
      conversations: bucket.conversations.length,
      backend: this.backendLabel,
      byCategory,
      frequentApps,
      preferences: { ...bucket.preferences },
    };
  }

  exportAll(userId: string): {
    exportedAt: string;
    userId: string;
    memories: MemoryItem[];
    conversations: ConversationRecord[];
    preferences: Record<string, string | boolean | number>;
    frequentApps: Record<string, number>;
  } {
    const bucket = this.bucketFor(userId);
    return {
      exportedAt: new Date().toISOString(),
      userId,
      memories: bucket.memories.map((m) => ({ ...m })),
      conversations: bucket.conversations.map((c) => ({ ...c, turns: [...c.turns] })),
      preferences: { ...bucket.preferences },
      frequentApps: { ...bucket.frequentApps },
    };
  }
}
