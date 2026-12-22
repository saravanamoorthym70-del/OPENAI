/**
 * Mocked Provider Routing & Complete Fallback Verification Suite (v3).
 *
 * Tests Gemini -> NVIDIA (Slot 1 -> Slot 2) -> Ollama -> unconfigured across
 * 429, 5xx, timeout, network error, invalid JSON/SSE responses, and user abort
 * WITHOUT making real API calls or reading real credentials.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  NvidiaProviderError,
  _resetNvidiaProviderForTest,
  createNvidiaChatCompletion,
  getNvidiaStatus,
  isNvidiaConfigured,
  streamNvidiaChat,
} from "./nvidia.ts";
import { _resetSecretsLoaderStateForTest } from "./secretsLoader.ts";

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

function resetAll() {
  for (const k of Object.keys(process.env)) {
    if (!(k in originalEnv)) delete process.env[k];
  }
  Object.assign(process.env, originalEnv);
  delete process.env["NVIDIABuild-Autogen-11"];
  delete process.env["NVIDIABuild-Autogen-42"];
  delete process.env.NVIDIA_API_KEY;
  delete process.env.NVIDIA_API_KEY_1;
  delete process.env.NVIDIA_API_KEY_2;
  globalThis.fetch = originalFetch;
  _resetSecretsLoaderStateForTest();
  _resetNvidiaProviderForTest();
}

function setCanonicalMockKeys() {
  process.env.NVIDIA_API_KEY_1 = "nvapi-mock-v3-slot-1-00000000000001";
  process.env.NVIDIA_API_KEY_2 = "nvapi-mock-v3-slot-2-00000000000002";
}

function makeSseResponse(lines: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(line + "\n"));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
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

async function runFullStreamCascade(params: {
  prefer?: string;
  geminiConfigured: boolean;
  geminiFn: (signal: AbortSignal) => AsyncGenerator<string>;
  nvidiaConfigured: boolean;
  ollamaFn: (signal: AbortSignal) => AsyncGenerator<string> | null;
  signal: AbortSignal;
  onDelta: (d: string) => void;
}): Promise<{ provider: "gemini" | "nvidia" | "ollama" | "unconfigured"; interrupted?: boolean }> {
  const tryNvidia = async () => {
    let yielded = false;
    try {
      for await (const chunk of streamNvidiaChat({
        messages: [{ role: "user", content: "ping" }],
        signal: params.signal,
        timeoutMs: 50,
      })) {
        if (params.signal.aborted) {
          return { outcome: "interrupted" as const };
        }
        if (chunk.delta) {
          yielded = true;
          params.onDelta(chunk.delta);
        }
      }
      return { outcome: "ok" as const };
    } catch (err) {
      if (params.signal.aborted || (err instanceof NvidiaProviderError && err.isAborted)) {
        return { outcome: "interrupted" as const };
      }
      if (!yielded) return { outcome: "fallback_ollama" as const };
      throw err;
    }
  };

  if ((params.prefer === "nvidia" || !params.geminiConfigured) && params.nvidiaConfigured) {
    const res = await tryNvidia();
    if (res.outcome === "interrupted") return { provider: "nvidia", interrupted: true };
    if (res.outcome === "ok") return { provider: "nvidia" };
  }

  if (params.geminiConfigured && params.prefer !== "nvidia" && params.prefer !== "ollama") {
    let yieldedGemini = false;
    try {
      for await (const delta of params.geminiFn(params.signal)) {
        if (params.signal.aborted) return { provider: "gemini", interrupted: true };
        yieldedGemini = true;
        params.onDelta(delta);
      }
      return { provider: "gemini" };
    } catch {
      if (params.signal.aborted) return { provider: "gemini", interrupted: true };
      if (!yieldedGemini && params.nvidiaConfigured) {
        const res = await tryNvidia();
        if (res.outcome === "interrupted") return { provider: "nvidia", interrupted: true };
        if (res.outcome === "ok") return { provider: "nvidia" };
      } else if (yieldedGemini) {
        throw new Error("Stream interrupted mid-response");
      }
    }
  }

  const ollamaGen = params.ollamaFn(params.signal);
  if (ollamaGen) {
    for await (const delta of ollamaGen) {
      if (params.signal.aborted) return { provider: "ollama", interrupted: true };
      params.onDelta(delta);
    }
    return { provider: "ollama" };
  }
  return { provider: "unconfigured" };
}

test("Canonical Ubuntu names NVIDIA_API_KEY_1 and NVIDIA_API_KEY_2 are preferred and never leak", () => {
  try {
    resetAll();
    setCanonicalMockKeys();
    assert.equal(isNvidiaConfigured(), true);
    const st = getNvidiaStatus();
    assert.equal(st.primaryEnvName, "NVIDIA_API_KEY_1");
    assert.equal(st.secondaryEnvName, "NVIDIA_API_KEY_2");
    assert.equal(st.activeKeySlot, "primary");
    assert.ok(!JSON.stringify(st).includes("nvapi-mock-v3-slot-1"));
    assert.ok(!JSON.stringify(st).includes("nvapi-mock-v3-slot-2"));
  } finally {
    resetAll();
  }
});

test("Routing order preserves Gemini primary -> NVIDIA fallback -> Ollama -> unconfigured", () => {
  assert.equal(resolveProviderOrder({ geminiConfigured: true, nvidiaConfigured: true, ollamaReachable: true }), "gemini");
  assert.equal(resolveProviderOrder({ geminiConfigured: false, nvidiaConfigured: true, ollamaReachable: true }), "nvidia");
  assert.equal(resolveProviderOrder({ geminiConfigured: false, nvidiaConfigured: false, ollamaReachable: true }), "ollama");
  assert.equal(resolveProviderOrder({ geminiConfigured: false, nvidiaConfigured: false, ollamaReachable: false }), "unconfigured");
  assert.equal(resolveProviderOrder({ geminiConfigured: true, nvidiaConfigured: true, ollamaReachable: true, prefer: "nvidia" }), "nvidia");
  assert.equal(resolveProviderOrder({ geminiConfigured: true, nvidiaConfigured: true, ollamaReachable: true, prefer: "ollama" }), "ollama");
});

test("Non-streaming NVIDIA failover handles 429, 503, timeout, network failure, invalid JSON, and invalid schema", async () => {
  const cases: Array<{
    name: string;
    failFn: (init?: RequestInit) => Promise<Response>;
  }> = [
    { name: "429 rate limit", failFn: async () => new Response("rate limit", { status: 429 }) },
    { name: "503 server error", failFn: async () => new Response("bad gateway", { status: 503 }) },
    {
      name: "timeout",
      failFn: async (init) =>
        new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    },
    { name: "network failure", failFn: async () => Promise.reject(new TypeError("ECONNRESET")) },
    { name: "invalid JSON", failFn: async () => new Response("{not-json", { status: 200 }) },
    {
      name: "invalid schema (missing choices)",
      failFn: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    },
  ];

  for (const c of cases) {
    try {
      resetAll();
      setCanonicalMockKeys();
      let calls = 0;
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        calls += 1;
        const auth = String((init?.headers as Record<string, string>)?.Authorization || "");
        if (auth.includes("v3-slot-1")) return c.failFn(init);
        return new Response(
          JSON.stringify({
            model: "meta/llama-3.3-70b-instruct",
            choices: [{ message: { content: `ok:${c.name}` } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const res = await createNvidiaChatCompletion({
        messages: [{ role: "user", content: "ping" }],
        timeoutMs: 30,
      });
      assert.equal(calls, 2, `Expected Slot 1 -> Slot 2 failover for ${c.name}`);
      assert.equal(res.keySlot, "secondary", c.name);
      assert.equal(res.text, `ok:${c.name}`, c.name);
    } finally {
      resetAll();
    }
  }
});

test("Streaming NVIDIA failover handles 429, 500, timeout, network, non-SSE JSON, malformed SSE, and error payload", async () => {
  const cases: Array<{
    name: string;
    failFn: (init?: RequestInit) => Promise<Response>;
  }> = [
    { name: "429", failFn: async () => new Response("limit", { status: 429 }) },
    { name: "500", failFn: async () => new Response("err", { status: 500 }) },
    {
      name: "timeout",
      failFn: async (init) =>
        new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    },
    { name: "network error", failFn: async () => Promise.reject(new TypeError("fetch failed")) },
    {
      name: "non-SSE JSON body",
      failFn: async () => new Response(JSON.stringify({ error: "oops" }), { status: 200, headers: { "Content-Type": "application/json" } }),
    },
    {
      name: "malformed SSE frames",
      failFn: async () => makeSseResponse(["data: {broken", "data: [DONE]"]),
    },
    {
      name: "SSE error payload",
      failFn: async () => makeSseResponse(['data: {"error":{"message":"upstream failure"}}', "data: [DONE]"]),
    },
  ];

  for (const c of cases) {
    try {
      resetAll();
      setCanonicalMockKeys();
      let calls = 0;
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        calls += 1;
        const auth = String((init?.headers as Record<string, string>)?.Authorization || "");
        if (auth.includes("v3-slot-1")) return c.failFn(init);
        return makeSseResponse([
          'data: {"model":"meta/llama-3.3-70b-instruct","choices":[{"delta":{"content":"hello "}}]}',
          'data: {"model":"meta/llama-3.3-70b-instruct","choices":[{"delta":{"content":"slot2"}}]}',
          "data: [DONE]",
        ]);
      }) as typeof fetch;

      let out = "";
      let lastSlot = "";
      for await (const chunk of streamNvidiaChat({
        messages: [{ role: "user", content: "ping" }],
        timeoutMs: 30,
      })) {
        out += chunk.delta;
        lastSlot = chunk.keySlot;
      }
      assert.equal(calls, 2, c.name);
      assert.equal(lastSlot, "secondary", c.name);
      assert.equal(out, "hello slot2", c.name);
    } finally {
      resetAll();
    }
  }
});

test("User cancellation aborts immediately without retrying Slot 2 (non-streaming & streaming)", async () => {
  try {
    resetAll();
    setCanonicalMockKeys();
    const ac = new AbortController();
    let calls = 0;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      return new Promise<Response>((_res, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        setTimeout(() => ac.abort(), 10);
      });
    }) as typeof fetch;

    await assert.rejects(
      () => createNvidiaChatCompletion({ messages: [{ role: "user", content: "hi" }], signal: ac.signal, timeoutMs: 2000 }),
      (err: unknown) => err instanceof NvidiaProviderError && err.isAborted === true,
    );
    assert.equal(calls, 1);

    // Streaming cancellation mid-stream
    resetAll();
    setCanonicalMockKeys();
    const ac2 = new AbortController();
    let sCalls = 0;
    globalThis.fetch = (async () => {
      sCalls += 1;
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"part1"}}]}',
        'data: {"choices":[{"delta":{"content":"part2"}}]}',
        "data: [DONE]",
      ]);
    }) as typeof fetch;

    let deltas = "";
    await assert.rejects(
      async () => {
        for await (const ch of streamNvidiaChat({ messages: [{ role: "user", content: "hi" }], signal: ac2.signal })) {
          deltas += ch.delta;
          ac2.abort();
        }
      },
      (err: unknown) => err instanceof NvidiaProviderError && err.isAborted === true,
    );
    assert.equal(sCalls, 1);
    assert.equal(deltas, "part1");
  } finally {
    resetAll();
  }
});

test("Full cascade: Gemini -> NVIDIA (both slots fail) -> Ollama final fallback, preserving cancellation", async () => {
  try {
    resetAll();
    setCanonicalMockKeys();
    // Both NVIDIA slots fail with 503
    globalThis.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;

    const deltas: string[] = [];
    const ac = new AbortController();
    const res = await runFullStreamCascade({
      geminiConfigured: true,
      geminiFn: async function* () {
        throw new Error("gemini 429");
      },
      nvidiaConfigured: true,
      ollamaFn: function () {
        return (async function* () {
          yield "from-";
          yield "ollama";
        })();
      },
      signal: ac.signal,
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(res.provider, "ollama");
    assert.equal(deltas.join(""), "from-ollama");

    // Verify user abort stops cascade before Ollama runs
    resetAll();
    setCanonicalMockKeys();
    let ollamaCalled = false;
    const acAbort = new AbortController();
    acAbort.abort();
    const abortRes = await runFullStreamCascade({
      geminiConfigured: true,
      geminiFn: async function* () {
        throw new Error("aborted");
      },
      nvidiaConfigured: true,
      ollamaFn: function () {
        ollamaCalled = true;
        return null;
      },
      signal: acAbort.signal,
      onDelta: () => {},
    });
    assert.equal(abortRes.interrupted, true);
    assert.equal(ollamaCalled, false);
  } finally {
    resetAll();
  }
});
