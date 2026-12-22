import assert from "node:assert/strict";
import test from "node:test";
import {
  NvidiaProviderError,
  isNvidiaConfigured,
  getNvidiaStatus,
  createNvidiaChatCompletion,
  streamNvidiaChat,
  DEFAULT_NVIDIA_MODEL,
} from "./nvidia.ts";
import { redactSecrets } from "./safety.ts";

// Save original env
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, originalEnv);
  globalThis.fetch = originalFetch;
}

test("NVIDIA Provider key resolution and zero-leakage status", async () => {
  try {
    delete process.env["NVIDIABuild-Autogen-11"];
    delete process.env["NVIDIABuild-Autogen-42"];
    delete process.env["NVIDIA_API_KEY_1"];
    delete process.env["NVIDIA_API_KEY_2"];
    delete process.env["NVIDIA_API_KEY"];

    // 1. Unconfigured state
    const unconfStatus = getNvidiaStatus();
    assert.equal(unconfStatus.configured, false);
    assert.equal(unconfStatus.primaryConfigured, false);
    assert.equal(unconfStatus.secondaryConfigured, false);
    assert.equal(unconfStatus.activeKeySlot, "none");

    // 2. Configure mock keys for both slots
    process.env["NVIDIABuild-Autogen-11"] = "nvapi-mock-primary-test-key-000000000001";
    process.env["NVIDIABuild-Autogen-42"] = "nvapi-mock-secondary-test-key-0000000002";

    assert.equal(isNvidiaConfigured(), true);
    const status = getNvidiaStatus();
    assert.equal(status.configured, true);
    assert.equal(status.primaryConfigured, true);
    assert.equal(status.secondaryConfigured, true);
    assert.equal(status.activeKeySlot, "primary");
    assert.equal(status.primaryEnvName, "NVIDIABuild-Autogen-11");
    assert.equal(status.secondaryEnvName, "NVIDIABuild-Autogen-42");

    // Critical: status must NEVER expose the raw secret
    const serialized = JSON.stringify(status);
    assert.ok(!serialized.includes("nvapi-mock-primary-test-key-000000000001"));
    assert.ok(!serialized.includes("nvapi-mock-secondary-test-key-0000000002"));
  } finally {
    restoreEnv();
  }
});

test("NVIDIA Provider non-streaming completion with mocked fetch", async () => {
  try {
    process.env["NVIDIABuild-Autogen-11"] = "nvapi-mock-primary-test-key-000000000001";
    process.env["NVIDIABuild-Autogen-42"] = "nvapi-mock-secondary-test-key-0000000002";

    let interceptedAuth = "";
    let interceptedUrl = "";
    let interceptedBody: any = null;

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      interceptedUrl = String(url);
      const headers = init?.headers as Record<string, string>;
      interceptedAuth = headers?.Authorization || headers?.authorization || "";
      interceptedBody = JSON.parse(String(init?.body || "{}"));

      return new Response(
        JSON.stringify({
          id: "chatcmpl-mock-nv-123",
          object: "chat.completion",
          created: 1700000000,
          model: "meta/llama-3.3-70b-instruct",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Greetings! NVIDIA NIM is functioning normally.",
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 15,
            completion_tokens: 10,
            total_tokens: 25,
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }) as any;

    const result = await createNvidiaChatCompletion({
      messages: [{ role: "user", content: "Test ping" }],
      temperature: 0.5,
      maxTokens: 50,
    });

    assert.equal(result.text, "Greetings! NVIDIA NIM is functioning normally.");
    assert.equal(result.keySlot, "primary");
    assert.equal(result.model, "meta/llama-3.3-70b-instruct");
    assert.equal(result.usage?.total_tokens, 25);
    assert.ok(interceptedUrl.includes("/chat/completions"));
    assert.equal(interceptedAuth, "Bearer nvapi-mock-primary-test-key-000000000001");
    assert.equal(interceptedBody.stream, false);
  } finally {
    restoreEnv();
  }
});

test("NVIDIA Provider automatic failover from Primary to Secondary on HTTP 429 rate limit", async () => {
  try {
    process.env["NVIDIABuild-Autogen-11"] = "nvapi-mock-primary-test-key-000000000001";
    process.env["NVIDIABuild-Autogen-42"] = "nvapi-mock-secondary-test-key-0000000002";

    let primaryCalls = 0;
    let secondaryCalls = 0;

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      const auth = headers?.Authorization || headers?.authorization || "";

      if (auth.includes("nvapi-mock-primary")) {
        primaryCalls++;
        // Return 429 Rate Limit for Primary Key
        return new Response(
          JSON.stringify({ error: { message: "Rate limit exceeded. Quota tier 1 depleted." } }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "30",
            },
          },
        );
      }

      if (auth.includes("nvapi-mock-secondary")) {
        secondaryCalls++;
        // Return 200 OK for Secondary Key
        return new Response(
          JSON.stringify({
            id: "chatcmpl-mock-nv-failover",
            model: DEFAULT_NVIDIA_MODEL,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Successfully recovered via Secondary Key." },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response("Unauthorized", { status: 401 });
    }) as any;

    const result = await createNvidiaChatCompletion({
      messages: [{ role: "user", content: "Test failover" }],
    });

    assert.equal(primaryCalls, 1, "Primary key should have been attempted once and failed with 429");
    assert.equal(secondaryCalls, 1, "Secondary key should have been called and succeeded");
    assert.equal(result.keySlot, "secondary");
    assert.equal(result.text, "Successfully recovered via Secondary Key.");

    // Status now reports circuit breaker state
    const status = getNvidiaStatus();
    assert.equal(status.circuitBreaker.primaryCooling, true);
    assert.equal(status.activeKeySlot, "secondary");
    assert.ok(status.circuitBreaker.failoverCount >= 1);
  } finally {
    restoreEnv();
  }
});

test("NVIDIA Provider throws clean error when all available keys fail without leaking secrets", async () => {
  try {
    process.env["NVIDIABuild-Autogen-11"] = "nvapi-mock-primary-secret-key-1111111111";
    process.env["NVIDIABuild-Autogen-42"] = "nvapi-mock-secondary-secret-key-222222222";

    globalThis.fetch = (async () => {
      return new Response(
        JSON.stringify({
          error: { message: "Internal server error on NVIDIA cluster nvapi-mock-primary-secret-key-1111111111" },
        }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    }) as any;

    await assert.rejects(
      async () => {
        await createNvidiaChatCompletion({
          messages: [{ role: "user", content: "Will fail" }],
        });
      },
      (err: any) => {
        assert.ok(err instanceof NvidiaProviderError);
        // Error message must not contain raw keys
        assert.ok(!err.message.includes("nvapi-mock-primary-secret-key-1111111111"));
        assert.ok(!err.message.includes("nvapi-mock-secondary-secret-key-222222222"));
        return true;
      },
    );
  } finally {
    restoreEnv();
  }
});

test("NVIDIA Provider streaming completion with mocked fetch", async () => {
  try {
    process.env["NVIDIABuild-Autogen-11"] = "nvapi-mock-primary-test-key-000000000001";
    delete process.env["NVIDIABuild-Autogen-42"];

    const ssePayload = [
      'data: {"id":"chatcmpl-stream","choices":[{"delta":{"content":"Hello"}}]}\n\n',
      'data: {"id":"chatcmpl-stream","choices":[{"delta":{"content":" world"}}]}\n\n',
      'data: {"id":"chatcmpl-stream","choices":[{"delta":{"content":" from NVIDIA!"}}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    globalThis.fetch = (async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(ssePayload));
          controller.close();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as any;

    const chunks: string[] = [];
    for await (const chunk of streamNvidiaChat({
      messages: [{ role: "user", content: "Stream test" }],
    })) {
      chunks.push(chunk.delta);
      assert.equal(chunk.keySlot, "primary");
    }

    assert.equal(chunks.join(""), "Hello world from NVIDIA!");
  } finally {
    restoreEnv();
  }
});

test("Safety utility redacts NVIDIA API key tokens", () => {
  const sample = "Error with key nvapi-abc1234567890def1234567890ghi and Bearer test";
  const redacted = redactSecrets(sample);
  assert.ok(!redacted.includes("nvapi-abc1234567890def1234567890ghi"));
  assert.ok(redacted.includes("[REDACTED_NVIDIA_KEY]"));
});

test("NVIDIA Provider endpoint validation rejects insecure remote HTTP and allows HTTPS or loopback", () => {
  try {
    process.env["NVIDIA_API_KEY_1"] = "nvapi-mock-endpoint-check-000000000001";
    process.env.NVIDIA_ENDPOINT_1 = "http://remote.example.com/v1";
    assert.throws(() => getNvidiaStatus(), /Insecure NVIDIA endpoint/);

    process.env.NVIDIA_ENDPOINT_1 = "http://127.0.0.1:8000/v1";
    assert.equal(getNvidiaStatus().endpoint, "http://127.0.0.1:8000/v1");

    process.env.NVIDIA_ENDPOINT_1 = "https://integrate.api.nvidia.com/v1/";
    assert.equal(getNvidiaStatus().endpoint, "https://integrate.api.nvidia.com/v1");
  } finally {
    restoreEnv();
  }
});

test("NVIDIA Provider automatically fails over when configured model returns HTTP 410 Gone (EOL)", async () => {
  try {
    process.env["NVIDIA_API_KEY_1"] = "nvapi-mock-eol-check-000000000001";
    process.env.NVIDIA_MODEL = "meta/llama-3.3-70b-instruct";
    delete process.env["NVIDIABuild-Autogen-11"];
    delete process.env["NVIDIABuild-Autogen-42"];
    delete process.env["NVIDIA_API_KEY_2"];

    const calledModels: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "google/gemma-3-12b-it" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const body = JSON.parse(String(init?.body || "{}"));
      calledModels.push(body.model);
      if (body.model === "meta/llama-3.3-70b-instruct") {
        return new Response(
          JSON.stringify({ status: 410, detail: "Model reached end of life" }),
          { status: 410, headers: { "Content-Type": "application/json" } },
        );
      }
      const ssePayload = `data: {"model":"${body.model}","choices":[{"delta":{"content":"Recovered!"}}]}\n\ndata: [DONE]\n\n`;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(ssePayload));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as any;

    const chunks: string[] = [];
    let resolvedModel = "";
    for await (const chunk of streamNvidiaChat({
      messages: [{ role: "user", content: "Hello" }],
    })) {
      chunks.push(chunk.delta);
      resolvedModel = chunk.model;
    }

    assert.equal(chunks.join(""), "Recovered!");
    assert.equal(calledModels[0], "meta/llama-3.3-70b-instruct");
    assert.equal(resolvedModel, DEFAULT_NVIDIA_MODEL);
    assert.notEqual(resolvedModel, "meta/llama-3.3-70b-instruct");
  } finally {
    restoreEnv();
  }
});
