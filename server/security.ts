import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import { redactSecrets } from "./safety.ts";

export interface AuditEntry {
  id: string;
  ts: number;
  userId: string;
  action: string;
  category: "auth" | "memory" | "desktop" | "research" | "developer" | "security" | "chat";
  status: "ok" | "blocked" | "error" | "pending";
  detail: string;
  ip?: string;
}

const SECRET_DETECTION_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_-]{20,}/,
  /\bsk-[0-9A-Za-z_-]{16,}\b/,
  /\bghp_[0-9A-Za-z]{20,}\b/,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/,
  /\b(?:my\s+)?(?:password|passwd|api[\s_-]?key|access[\s_-]?token|secret[\s_-]?key)\s*(?:is|[:=])\s*\S{4,}/i,
];

export function containsSensitiveSecret(input: string): boolean {
  if (!input) return false;
  return SECRET_DETECTION_PATTERNS.some((re) => re.test(input));
}

export class AuditLogger {
  private readonly entries: AuditEntry[] = [];
  private readonly maxEntries = 500;
  private readonly persistPath: string | null;

  constructor(options?: { persistPath?: string | null }) {
    if (options?.persistPath === null || process.env.ULTRON_EPHEMERAL_AUDIT === "1") {
      this.persistPath = null;
    } else if (options?.persistPath) {
      this.persistPath = path.resolve(options.persistPath);
    } else if (process.env.ULTRON_AUDIT_PATH?.trim()) {
      this.persistPath = path.resolve(process.env.ULTRON_AUDIT_PATH.trim());
    } else {
      this.persistPath = path.join(os.homedir(), ".config", "ultron", "audit.jsonl");
    }
  }

  record(entry: Omit<AuditEntry, "id" | "ts">): AuditEntry {
    const clean: AuditEntry = {
      id: `aud_${crypto.randomBytes(6).toString("hex")}`,
      ts: Date.now(),
      userId: entry.userId || "local-default",
      action: String(entry.action).slice(0, 80),
      category: entry.category,
      status: entry.status,
      detail: redactSecrets(String(entry.detail || "")).slice(0, 400),
      ...(entry.ip ? { ip: String(entry.ip).slice(0, 64) } : {}),
    };
    this.entries.unshift(clean);
    if (this.entries.length > this.maxEntries) {
      this.entries.length = this.maxEntries;
    }
    if (this.persistPath) {
      try {
        fs.mkdirSync(path.dirname(this.persistPath), { recursive: true, mode: 0o700 });
        const line = `${JSON.stringify(clean)}\n`;
        const fd = fs.openSync(this.persistPath, "a", 0o600);
        try {
          fs.writeFileSync(fd, line, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        try {
          fs.chmodSync(this.persistPath, 0o600);
        } catch {
          // Ignore on filesystems that disallow chmod
        }
      } catch {
        // Non-fatal: keep in-memory audit ring available
      }
    }
    return clean;
  }

  list(options: { userId?: string; isAdmin?: boolean; limit?: number } = {}): AuditEntry[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const filtered = options.isAdmin
      ? this.entries
      : this.entries.filter((e) => !options.userId || e.userId === options.userId);
    return filtered.slice(0, limit).map((e) => ({ ...e }));
  }
}

interface RateBucket {
  hits: number[];
}

export function createRateLimiter(options: {
  windowMs: number;
  max: number;
  name?: string;
  keyFn?: (req: Request) => string;
}) {
  const buckets = new Map<string, RateBucket>();
  const { windowMs, max, name = "api" } = options;

  const pruneTimer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [k, b] of buckets.entries()) {
      b.hits = b.hits.filter((t) => t > cutoff);
      if (b.hits.length === 0) buckets.delete(k);
    }
  }, Math.max(10_000, windowMs));
  pruneTimer.unref?.();

  return (req: Request, res: Response, next: NextFunction) => {
    const key = options.keyFn
      ? options.keyFn(req)
      : `${(req as AuthedRequest).userId || "anon"}:${req.ip || req.socket.remoteAddress || "local"}`;
    const now = Date.now();
    const cutoff = now - windowMs;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { hits: [] };
      buckets.set(key, bucket);
    }
    bucket.hits = bucket.hits.filter((t) => t > cutoff);
    if (bucket.hits.length >= max) {
      const oldest = bucket.hits[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        detail: `Rate limit exceeded for ${name}. Retry in ${retryAfterSec}s.`,
        retry_after_s: retryAfterSec,
      });
    }
    bucket.hits.push(now);
    next();
  };
}

export interface StoredUserRecord {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "user";
  saltHex: string;
  hashHex: string;
  createdAt: number;
}

interface SessionRecord {
  token: string;
  userId: string;
  username: string;
  displayName: string;
  role: "admin" | "user";
  createdAt: number;
  expiresAt: number;
}

export interface AuthedRequest extends Request {
  userId?: string;
  authUser?: {
    id: string;
    username: string;
    displayName: string;
    role: "admin" | "user";
    authenticated: boolean;
  };
}

const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

async function hashPasswordScrypt(password: string, saltHex: string): Promise<string> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, Buffer.from(saltHex, "hex"), 64, (err, derived) => {
      if (err) return reject(err);
      resolve(derived.toString("hex"));
    });
  });
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  try {
    const a = Buffer.from(aHex, "hex");
    const b = Buffer.from(bHex, "hex");
    if (a.length !== b.length || a.length === 0) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function atomicWriteOwnerOnly(filePath: string, data: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, data, "utf8");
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

export function isLoopbackHost(host?: string | null): boolean {
  const normalized = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized) return true;
  if (normalized === "localhost" || normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") {
    return true;
  }
  return /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

export function resolveRequireAuth(options?: {
  host?: string | null;
  requireAuthEnv?: string | null;
}): { required: boolean; reason: string } {
  const envVal = String(options?.requireAuthEnv ?? process.env.ULTRON_REQUIRE_AUTH ?? "").trim();
  if (envVal === "1" || envVal.toLowerCase() === "true") {
    return { required: true, reason: "ULTRON_REQUIRE_AUTH=1" };
  }
  if (envVal === "0" || envVal.toLowerCase() === "false") {
    return { required: false, reason: "ULTRON_REQUIRE_AUTH=0 explicit override" };
  }
  const host = options?.host ?? (process.env.ULTRON_HOST || process.env.HOST || "");
  if (host && !isLoopbackHost(host)) {
    return { required: true, reason: `non-loopback bind (${host})` };
  }
  return { required: false, reason: "loopback local dev default" };
}

export class SessionAuthManager {
  private readonly users = new Map<string, StoredUserRecord>();
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly persistPath: string | null;
  private readonly requireAuth: boolean;
  private readonly authPolicyReason: string;
  private readonly sessionTtlMs: number;
  // Ephemeral signing key generated at boot (never hardcoded)
  private readonly hmacSecret: Buffer;

  constructor(options?: {
    persistPath?: string | null;
    requireAuth?: boolean;
    host?: string;
    sessionTtlMs?: number;
  }) {
    if (options?.requireAuth !== undefined) {
      this.requireAuth = options.requireAuth;
      this.authPolicyReason = "explicit constructor option";
    } else {
      const policy = resolveRequireAuth({ host: options?.host });
      this.requireAuth = policy.required;
      this.authPolicyReason = policy.reason;
    }
    this.sessionTtlMs = options?.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.hmacSecret = process.env.ULTRON_SESSION_SECRET
      ? Buffer.from(process.env.ULTRON_SESSION_SECRET, "utf8")
      : crypto.randomBytes(32);

    if (options?.persistPath === null || process.env.ULTRON_EPHEMERAL_AUTH === "1") {
      this.persistPath = null;
    } else if (options?.persistPath) {
      this.persistPath = path.resolve(options.persistPath);
    } else if (process.env.ULTRON_USERS_PATH?.trim()) {
      this.persistPath = path.resolve(process.env.ULTRON_USERS_PATH.trim());
    } else {
      this.persistPath = path.join(os.homedir(), ".config", "ultron", "users.json");
    }

    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = fs.readFileSync(this.persistPath, "utf8");
      const parsed = JSON.parse(raw) as { users?: StoredUserRecord[] };
      for (const u of parsed.users ?? []) {
        if (u?.id && u?.username && u?.saltHex && u?.hashHex) {
          this.users.set(u.username.toLowerCase(), u);
        }
      }
    } catch {
      // Ignore corrupt file; starts clean in memory
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      const payload = JSON.stringify({ users: Array.from(this.users.values()) }, null, 2);
      atomicWriteOwnerOnly(this.persistPath, payload);
    } catch {
      // Non-fatal
    }
  }

  get hasUsers(): boolean {
    return this.users.size > 0;
  }

  get isAuthRequired(): boolean {
    return this.requireAuth;
  }

  get authReason(): string {
    return this.authPolicyReason;
  }

  get hasAdminPasscodeEnv(): boolean {
    return Boolean(process.env.ULTRON_ADMIN_PASSCODE?.trim());
  }

  getUserCount(): number {
    return this.users.size;
  }

  async createUser(params: {
    username: string;
    password: string;
    displayName?: string;
    role?: "admin" | "user";
  }): Promise<{ ok: boolean; user?: Omit<StoredUserRecord, "saltHex" | "hashHex">; error?: string }> {
    const username = String(params.username || "").trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
      return {
        ok: false,
        error: "Username must be 3–32 characters (letters, digits, '.', '_', '-').",
      };
    }
    const password = String(params.password || "");
    if (password.length < 8 || password.length > 200) {
      return { ok: false, error: "Password must be at least 8 characters." };
    }
    if (this.users.has(username)) {
      return { ok: false, error: "Username is already registered." };
    }
    const saltHex = crypto.randomBytes(16).toString("hex");
    const hashHex = await hashPasswordScrypt(password, saltHex);
    const id = `usr_${crypto.createHmac("sha256", this.hmacSecret).update(`${username}:${Date.now()}`).digest("hex").slice(0, 16)}`;
    const record: StoredUserRecord = {
      id,
      username,
      displayName: String(params.displayName || username).trim().slice(0, 64),
      role: params.role ?? (this.users.size === 0 ? "admin" : "user"),
      saltHex,
      hashHex,
      createdAt: Date.now(),
    };
    this.users.set(username, record);
    this.saveToDisk();
    return {
      ok: true,
      user: {
        id: record.id,
        username: record.username,
        displayName: record.displayName,
        role: record.role,
        createdAt: record.createdAt,
      },
    };
  }

  async setupFirstAdmin(params: {
    username: string;
    password: string;
    displayName?: string;
    envPasscode?: string;
  }): Promise<{ ok: boolean; token?: string; user?: SessionRecord; error?: string }> {
    if (this.users.size > 0) {
      return { ok: false, error: "Initial setup has already been completed and is locked." };
    }
    const requiredPasscode = process.env.ULTRON_ADMIN_PASSCODE?.trim();
    if (requiredPasscode) {
      const provided = String(params.envPasscode || "");
      const a = crypto.createHash("sha256").update(provided).digest();
      const b = crypto.createHash("sha256").update(requiredPasscode).digest();
      if (!crypto.timingSafeEqual(a, b)) {
        return { ok: false, error: "Invalid setup passcode." };
      }
    }
    const created = await this.createUser({
      username: params.username,
      password: params.password,
      displayName: params.displayName,
      role: "admin",
    });
    if (!created.ok || !created.user) {
      return { ok: false, error: created.error };
    }
    const session = this.issueSession(created.user);
    return { ok: true, token: session.token, user: session };
  }

  async login(usernameInput: string, passwordInput: string): Promise<{
    ok: boolean;
    token?: string;
    session?: Omit<SessionRecord, "token">;
    error?: string;
  }> {
    const username = String(usernameInput || "").trim().toLowerCase();
    const record = this.users.get(username);
    if (!record) {
      return { ok: false, error: "Invalid username or password." };
    }
    const computed = await hashPasswordScrypt(String(passwordInput || ""), record.saltHex);
    if (!timingSafeHexEqual(computed, record.hashHex)) {
      return { ok: false, error: "Invalid username or password." };
    }
    const session = this.issueSession(record);
    return {
      ok: true,
      token: session.token,
      session: {
        userId: session.userId,
        username: session.username,
        displayName: session.displayName,
        role: session.role,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
      },
    };
  }

  private issueSession(user: {
    id: string;
    username: string;
    displayName: string;
    role: "admin" | "user";
  }): SessionRecord {
    const token = crypto.randomBytes(32).toString("base64url");
    const now = Date.now();
    const session: SessionRecord = {
      token,
      userId: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      createdAt: now,
      expiresAt: now + this.sessionTtlMs,
    };
    this.sessions.set(token, session);
    return session;
  }

  verifyToken(token: string): SessionRecord | null {
    const s = this.sessions.get(token);
    if (!s) return null;
    if (Date.now() > s.expiresAt) {
      this.sessions.delete(token);
      return null;
    }
    return s;
  }

  logout(token: string): boolean {
    return this.sessions.delete(token);
  }

  middleware = (req: Request, res: Response, next: NextFunction) => {
    const authed = req as AuthedRequest;
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.trim().length > 0) {
      const match = /^Bearer\s+([A-Za-z0-9._~+/-]+=*)$/i.exec(authHeader.trim());
      if (!match) {
        return res.status(401).json({ detail: "Malformed Authorization header." });
      }
      const session = this.verifyToken(match[1]);
      if (!session) {
        return res.status(401).json({ detail: "Session expired or invalid." });
      }
      authed.userId = session.userId;
      authed.authUser = {
        id: session.userId,
        username: session.username,
        displayName: session.displayName,
        role: session.role,
        authenticated: true,
      };
      return next();
    }

    if (this.requireAuth) {
      return res.status(401).json({ detail: "Authentication required." });
    }

    // Single-user loopback default scope (isolated from any named authenticated account)
    authed.userId = "local-default";
    authed.authUser = {
      id: "local-default",
      username: "local-user",
      displayName: "Local Session",
      role: "admin",
      authenticated: false,
    };
    return next();
  };
}
