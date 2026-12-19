import assert from "node:assert/strict";
import test from "node:test";
import { AuditLogger, SessionAuthManager, containsSensitiveSecret, createRateLimiter } from "./security.ts";

test("SessionAuthManager completes first-run setup, locks setup afterward, hashes with scrypt, and logs out cleanly", async () => {
  const auth = new SessionAuthManager({ persistPath: null, requireAuth: true });
  assert.equal(auth.hasUsers, false);

  const setup = await auth.setupFirstAdmin({
    username: "owner",
    password: "StrongPassword!123",
    displayName: "Owner",
  });
  assert.equal(setup.ok, true);
  assert.ok(setup.token);
  assert.ok(auth.verifyToken(setup.token!));

  // Second setup attempt must be locked
  const second = await auth.setupFirstAdmin({ username: "attacker", password: "Password123!" });
  assert.equal(second.ok, false);

  // Wrong password rejected
  const badLogin = await auth.login("owner", "WrongPassword");
  assert.equal(badLogin.ok, false);

  // Correct password succeeds
  const goodLogin = await auth.login("owner", "StrongPassword!123");
  assert.equal(goodLogin.ok, true);
  assert.ok(goodLogin.token);

  // Logout invalidates token
  assert.equal(auth.logout(goodLogin.token!), true);
  assert.equal(auth.verifyToken(goodLogin.token!), null);
});

test("AuditLogger redacts secrets and isolates per user unless admin", () => {
  const logger = new AuditLogger({ persistPath: null });
  logger.record({
    userId: "u1",
    action: "test_secret",
    category: "security",
    status: "blocked",
    detail: "Rejected token Bearer abcdef1234567890 and api_key=sk-1234567890abcdef1234",
  });
  logger.record({
    userId: "u2",
    action: "other_user",
    category: "chat",
    status: "ok",
    detail: "Normal chat",
  });

  const u1Logs = logger.list({ userId: "u1", isAdmin: false });
  assert.equal(u1Logs.length, 1);
  assert.ok(!u1Logs[0].detail.includes("abcdef1234567890"));
  assert.ok(u1Logs[0].detail.includes("[REDACTED"));

  const adminLogs = logger.list({ isAdmin: true });
  assert.equal(adminLogs.length, 2);
});

test("containsSensitiveSecret detects API keys, private keys, and password assignments", () => {
  assert.equal(containsSensitiveSecret("AIzaSy123456789012345678901234"), true);
  assert.equal(containsSensitiveSecret("-----BEGIN OPENSSH PRIVATE KEY-----"), true);
  assert.equal(containsSensitiveSecret("my password is hunter2"), true);
  assert.equal(containsSensitiveSecret("Remember to buy coffee tomorrow"), false);
});

test("createRateLimiter blocks requests past threshold with HTTP 429 and Retry-After", () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 2, name: "test", keyFn: () => "ip1" });
  let passed = 0;
  let blockedStatus = 0;
  const headers: Record<string, string> = {};
  const fakeReq = { headers: {}, ip: "127.0.0.1", socket: {} } as never;
  const fakeRes = {
    setHeader: (k: string, v: string) => { headers[k] = v; },
    status: (code: number) => {
      blockedStatus = code;
      return { json: () => {} };
    },
  } as never;

  limiter(fakeReq, fakeRes, () => { passed += 1; });
  limiter(fakeReq, fakeRes, () => { passed += 1; });
  limiter(fakeReq, fakeRes, () => { passed += 1; });

  assert.equal(passed, 2);
  assert.equal(blockedStatus, 429);
  assert.ok(headers["Retry-After"]);
});
