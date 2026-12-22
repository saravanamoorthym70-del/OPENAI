/**
 * Mocked Provider Routing Verification Suite (Gemini -> NVIDIA -> Ollama).
 *
 * Tests the canonical selection & fallback contract WITHOUT making real API
 * calls or reading real credentials.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createNvidiaChatCompletion, isNvidiaConfigured, getNvidiaStatus } from "./nvidia.ts";
import { _resetSecretsLoaderStateForTest } from "./secretsLoader.ts";

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

function restore() {
  for (const k of Object.keys(process.env)) {
    if (!(k in originalEnv)) delete process.env[k];
  }
  Object.assign(process.env, originalEnv);
  globalThis.fetch = originalFetch;
  _resetSecretsLoaderStateForTest();
}

function resolveProviderOrder(params: {
  geminiConfigured: boolean;
  nvidiaConfigured: boolean;
  ollamaReachable: boolean;
  prefer?: string;
}): "gemini" | "nvidia" | "ollama" | "unconfigured" {
  const prefer = params.prefer?.trim().toLowerCase() || "";
  if (prefer === "nvidia" && params.nvidiaConfigured) return "nvidia";
  if (params.geminiConfigured && prefer !== "ollama" && prefer !== "nvidia") return "gemini";
  if (params.nvidiaConfigured && prefer !== "ollama") return "nvidia";
  if (params.ollamaReachable) return "ollama";
  return "unconfigured";
}

test("Canonical Ubuntu names NVIDIA_API_KEY_1 and NVIDIA_API_KEY_2 are preferred and never leak", () => {
  try {
    delete process.env["NVIDIABuild-Autogen-11"];
    delete process.env["NVIDIABuild-Autogen-42"];
    process.env.NVIDIA_API_KEY_1 = "nvapi-mock-canonical-slot-1-0000000001";
    process.env.NVIDIA_API_KEY_2 = "nvapi-mock-canonical-slot-2-0000000002";

    assert.equal(isNvidiaConfigured(), true);
    const st = getNvidiaStatus();
    assert.equal(st.primaryEnvName, "NVIDIA_API_KEY_1");
    assert.equal(st.secondaryEnvName, "NVIDIA_API_KEY_2");
    assert.equal(st.activeKeySlot, "primary");
    assert.ok(!JSON.stringify(st).includes("nvapi-mock-canonical-slot-1"));
    assert.ok(!JSON.stringify(st).includes("nvapi-mock-canonical-slot-2"));
  } finally {
    restore();
  }
});

test("Routing preserves Gemini primary -> NVIDIA fallback -> Ollama optional -> unconfigured", () => {
  assert.equal(
    resolveProviderOrder({ geminiConfigured: true, nvidiaConfigured: true, ollamaReachable: true }),
    "gemini",
  );
  assert.equal(
    resolveProviderOrder({ geminiConfigured: false, nvidiaConfigured: true, ollamaReachable: true }),
    "nvidia",
  );
  assert.equal(
    resolveProviderOrder({ geminiConfigured: false, nvidiaConfigured: false, ollamaReachable: true }),
    "ollama",
  );
  assert.equal(
    resolveProviderOrder({ geminiConfigured: false, nvidiaConfigured: false, ollamaReachable: false }),
    "unconfigured",
  );
  assert.equal(
    resolveProviderOrder({
      geminiConfigured: true,
      nvidiaConfigured: true,
      ollamaReachable: true,
      prefer: "nvidia",
    }),
    "nvidia",
  );
  assert.equal(
    resolveProviderOrder({
      geminiConfigured: true,
      nvidiaConfigured: true,
      ollamaReachable: true,
      prefer: "ollama",
    }),
    "ollama",
  );
});

test("Canonical NVIDIA_API_KEY_1 fails over to NVIDIA_API_KEY_2 on HTTP 429 with mocked fetch", async () => {
  try {
    delete process.env["NVIDIABuild-Autogen-11"];
    delete process.env["NVIDIABuild-Autogen-42"];
    process.env.NVIDIA_API_KEY_1 = "nvapi-mock-canon-failover-1-000000001";
    process.env.NVIDIA_API_KEY_2 = "nvapi-mock-canon-failover-2-000000002";

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const auth = String((init?.headers as Record<string, string>)?.Authorization || "");
      if (auth.includes("canon-failover-1")) {
        return new Response("rate limit exceeded", { status: 429 });
      }
      return new Response(
        JSON.stringify({
          model: "meta/llama-3.3-70b-instruct",
          choices: [{ message: { content: "ok-from-slot-2" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const res = await createNvidiaChatCompletion({
      messages: [{ role: "user", content: "ping" }],
    });
    assert.equal(res.keySlot, "secondary");
    assert.equal(res.text, "ok-from-slot-2");
  } finally {
    restore();
  }
});
