import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PersistentMemoryStore } from "./memoryStore.ts";

test("PersistentMemoryStore enforces strict cross-user isolation and persists mode 0600", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-mem-test-"));
  const file = path.join(dir, "memory-store.json");
  try {
    const store1 = new PersistentMemoryStore({ persistPath: file });
    const a = store1.store({ userId: "user_a", category: "projects", content: "User A secret project roadmap" });
    const b = store1.store({ userId: "user_b", category: "preferences", content: "User B prefers Tamil voice" });
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);

    assert.equal(store1.list("user_a").length, 1);
    assert.equal(store1.list("user_b").length, 1);
    assert.equal(store1.search("user_a", "Tamil").length, 0);
    assert.equal(store1.search("user_b", "roadmap").length, 0);
    assert.equal(store1.deleteById("user_a", b.item!.id), false, "User A must not delete User B memory");

    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600, `Expected 0600 permissions, got ${mode.toString(8)}`);

    // Reload from disk verifies persistence
    const store2 = new PersistentMemoryStore({ persistPath: file });
    assert.equal(store2.list("user_a")[0].content, "User A secret project roadmap");
    assert.equal(store2.list("user_b")[0].content, "User B prefers Tamil voice");

    // Clearing User A does not touch User B
    store2.clearAll("user_a");
    assert.equal(store2.list("user_a").length, 0);
    assert.equal(store2.list("user_b").length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PersistentMemoryStore blocks passwords, API keys, and sensitive screen content", () => {
  const store = new PersistentMemoryStore({ persistPath: null });
  const r1 = store.store({ userId: "u1", content: "My api_key=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234" });
  const r2 = store.store({ userId: "u1", content: "password: superSecretValue99" });
  const r3 = store.store({ userId: "u1", content: "Bank balance dialog", sensitive: true });
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  assert.equal(r3.ok, false);
  assert.equal(store.list("u1").length, 0);
});

test("PersistentMemoryStore isolates conversations and respects storeConversations=false", () => {
  const store = new PersistentMemoryStore({ persistPath: null });
  store.recordConversationTurn({
    userId: "alice",
    userText: "Hello Ultron",
    assistantText: "Hello Alice!",
    language: "en-IN",
    intent: "NORMAL_CONVERSATION",
  });
  store.setPreferences("bob", { storeConversations: false });
  const bobConv = store.recordConversationTurn({
    userId: "bob",
    userText: "Private chat",
    assistantText: "Ignored",
    language: "en-IN",
  });
  assert.equal(bobConv, null);
  assert.equal(store.listConversations("alice").length, 1);
  assert.equal(store.listConversations("bob").length, 0);
});
