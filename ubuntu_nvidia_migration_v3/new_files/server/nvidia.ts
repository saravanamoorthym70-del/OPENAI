/**
 * NVIDIA NIM AI Provider Integration for ULTRON (v3 — Hardened Failover).
 *
 * Supports dual-key authentication with automatic failover between Key 1 and Key 2:
 * - Primary Key: NVIDIA_API_KEY_1 (or legacy AI Studio NVIDIABuild-Autogen-11 / NVIDIA_API_KEY)
 * - Secondary Key: NVIDIA_API_KEY_2 (or legacy AI Studio NVIDIABuild-Autogen-42)
 *
 * Security & Reliability Guarantees:
 * - Zero secret leakage: keys are never returned in status, logs, or error messages.
 * - Rate-limit (429), quota (402), 5xx, timeout, network failure, and invalid-response
 *   failover between Primary and Secondary key slots.
 * - User-initiated cancellation (options.signal aborted) ALWAYS propagates immediately
 *   without retrying the secondary slot or masking the cancellation.
 * - Strict response validation for both JSON completions and SSE streams.
 * - HTTPS-only remote endpoints (loopback http:// permitted for local NIM).
 */

import { redactSecrets } from "./safety.ts";

export interface NvidiaProviderStatus {
  configured: boolean;
  primaryConfigured: boolean;
  secondaryConfigured: boolean;
  activeKeySlot: "primary" | "secondary" | "none";
  primaryEnvName: string | null;
  secondaryEnvName: string | null;
  endpoint: string;
  defaultModel: string;
  circuitBreaker: {
    primaryCooling: boolean;
    secondaryCooling: boolean;
    primaryCoolingUntilMs: number | null;
    secondaryCoolingUntilMs: number | null;
    failoverCount: number;
    totalCalls: number;
  };
}

export interface NvidiaChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface NvidiaChatOptions {
  messages: NvidiaChatMessage[];
  model?: string;
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  forceSlot?: "primary" | "secondary";
}

export interface NvidiaChatResult {
  text: string;
  model: string;
  keySlot: "primary" | "secondary";
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export class NvidiaProviderError extends Error {
  public readonly statusCode?: number;
  public readonly keySlot: "primary" | "secondary";
  public readonly isRateLimit: boolean;
  public readonly isTimeout: boolean;
  public readonly isNetworkError: boolean;
  public readonly isInvalidResponse: boolean;
  public readonly isAborted: boolean;
  public readonly retryAfterSec?: number;

  constructor(params: {
    message: string;
    statusCode?: number;
    keySlot: "primary" | "secondary";
    isRateLimit?: boolean;
    isTimeout?: boolean;
    isNetworkError?: boolean;
    isInvalidResponse?: boolean;
    isAborted?: boolean;
    retryAfterSec?: number;
  }) {
    super(redactSecrets(params.message));
    this.name = "NvidiaProviderError";
    this.statusCode = params.statusCode;
    this.keySlot = params.keySlot;
    this.isRateLimit = Boolean(params.isRateLimit);
    this.isTimeout = Boolean(params.isTimeout);
    this.isNetworkError = Boolean(params.isNetworkError);
    this.isInvalidResponse = Boolean(params.isInvalidResponse);
    this.isAborted = Boolean(params.isAborted);
    this.retryAfterSec = params.retryAfterSec;
  }

  public get isFailoverEligible(): boolean {
    if (this.isAborted) return false;
    return Boolean(
      this.isRateLimit ||
        this.isTimeout ||
        this.isNetworkError ||
        this.isInvalidResponse ||
        (this.statusCode !== undefined && (this.statusCode >= 500 || this.statusCode === 402)),
    );
  }
}

const DEFAULT_NVIDIA_ENDPOINT = "https://integrate.api.nvidia.com/v1";
export const DEFAULT_NVIDIA_MODEL = "meta/llama-3.3-70b-instruct";
const COOLDOWN_DURATION_MS = 60_000;

class NvidiaProviderManager {
  private primaryCoolingUntil: number | null = null;
  private secondaryCoolingUntil: number | null = null;
  private currentPreferredSlot: "primary" | "secondary" = "primary";
  private failoverCount = 0;
  private totalCalls = 0;

  public _resetForTest(): void {
    this.primaryCoolingUntil = null;
    this.secondaryCoolingUntil = null;
    this.currentPreferredSlot = "primary";
    this.failoverCount = 0;
    this.totalCalls = 0;
  }

  /**
   * Resolves the Primary key and its environment variable name without revealing the value.
   */
  public getPrimaryCredentials(): { key: string; envName: string } | null {
    const candidates = [
      "NVIDIABuild-Autogen-11",
      "NVIDIA_API_KEY_1",
      "NVIDIA_API_KEY",
    ];
    for (const name of candidates) {
      const val = process.env[name]?.trim();
      if (val && val.length > 0) {
        return { key: val, envName: name };
      }
    }
    return null;
  }

  /**
   * Resolves the Secondary key and its environment variable name without revealing the value.
   */
  public getSecondaryCredentials(): { key: string; envName: string } | null {
    const candidates = [
      "NVIDIABuild-Autogen-42",
      "NVIDIA_API_KEY_2",
    ];
    for (const name of candidates) {
      const val = process.env[name]?.trim();
      if (val && val.length > 0) {
        return { key: val, envName: name };
      }
    }
    return null;
  }

  private sanitizeEndpoint(raw: string): string {
    const cleaned = raw.trim().replace(/\/+$/, "");
    try {
      const parsed = new URL(cleaned);
      const isLoopback =
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "::1";
      if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback)) {
        return cleaned;
      }
      throw new Error(
        `Insecure NVIDIA endpoint protocol (${parsed.protocol}) refused. Use https:// or a loopback http:// local NIM URL.`,
      );
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Insecure NVIDIA endpoint")) {
        throw err;
      }
      throw new Error("Invalid NVIDIA endpoint URL format.");
    }
  }

  public getEndpoint(slot: "primary" | "secondary"): string {
    if (slot === "secondary" && process.env.NVIDIA_ENDPOINT_2?.trim()) {
      return this.sanitizeEndpoint(process.env.NVIDIA_ENDPOINT_2);
    }
    if (process.env.NVIDIA_ENDPOINT_1?.trim()) {
      return this.sanitizeEndpoint(process.env.NVIDIA_ENDPOINT_1);
    }
    if (process.env.NVIDIA_BASE_URL?.trim()) {
      return this.sanitizeEndpoint(process.env.NVIDIA_BASE_URL);
    }
    return DEFAULT_NVIDIA_ENDPOINT;
  }

  public getDefaultModel(): string {
    return process.env.NVIDIA_MODEL?.trim() || DEFAULT_NVIDIA_MODEL;
  }

  public isConfigured(): boolean {
    return this.getPrimaryCredentials() !== null || this.getSecondaryCredentials() !== null;
  }

  public getStatus(): NvidiaProviderStatus {
    const primary = this.getPrimaryCredentials();
    const secondary = this.getSecondaryCredentials();
    const now = Date.now();

    const primaryCooling = this.primaryCoolingUntil !== null && now < this.primaryCoolingUntil;
    const secondaryCooling = this.secondaryCoolingUntil !== null && now < this.secondaryCoolingUntil;

    let activeKeySlot: "primary" | "secondary" | "none" = "none";
    if (primary && !primaryCooling) {
      activeKeySlot = "primary";
    } else if (secondary && !secondaryCooling) {
      activeKeySlot = "secondary";
    } else if (primary) {
      activeKeySlot = "primary";
    } else if (secondary) {
      activeKeySlot = "secondary";
    }

    return {
      configured: primary !== null || secondary !== null,
      primaryConfigured: primary !== null,
      secondaryConfigured: secondary !== null,
      activeKeySlot,
      primaryEnvName: primary?.envName ?? null,
      secondaryEnvName: secondary?.envName ?? null,
      endpoint: this.getEndpoint(activeKeySlot === "secondary" ? "secondary" : "primary"),
      defaultModel: this.getDefaultModel(),
      circuitBreaker: {
        primaryCooling,
        secondaryCooling,
        primaryCoolingUntilMs: primaryCooling ? this.primaryCoolingUntil : null,
        secondaryCoolingUntilMs: secondaryCooling ? this.secondaryCoolingUntil : null,
        failoverCount: this.failoverCount,
        totalCalls: this.totalCalls,
      },
    };
  }

  private markSlotCooling(slot: "primary" | "secondary"): void {
    const until = Date.now() + COOLDOWN_DURATION_MS;
    if (slot === "primary") {
      this.primaryCoolingUntil = until;
      if (this.getSecondaryCredentials()) {
        this.currentPreferredSlot = "secondary";
        this.failoverCount += 1;
      }
    } else {
      this.secondaryCoolingUntil = until;
      if (this.getPrimaryCredentials()) {
        this.currentPreferredSlot = "primary";
        this.failoverCount += 1;
      }
    }
  }

  private clearSlotCooling(slot: "primary" | "secondary"): void {
    if (slot === "primary") {
      this.primaryCoolingUntil = null;
    } else {
      this.secondaryCoolingUntil = null;
    }
  }

  private selectKeySlot(forceSlot?: "primary" | "secondary"): {
    slot: "primary" | "secondary";
    key: string;
    envName: string;
    endpoint: string;
    fallbackSlot: "primary" | "secondary" | null;
  } {
    const primary = this.getPrimaryCredentials();
    const secondary = this.getSecondaryCredentials();

    if (!primary && !secondary) {
      throw new Error(
        "NVIDIA AI Provider is not configured. Set NVIDIA_API_KEY_1 (or NVIDIA_API_KEY_2).",
      );
    }

    if (forceSlot === "primary" && primary) {
      return {
        slot: "primary",
        key: primary.key,
        envName: primary.envName,
        endpoint: this.getEndpoint("primary"),
        fallbackSlot: secondary ? "secondary" : null,
      };
    }
    if (forceSlot === "secondary" && secondary) {
      return {
        slot: "secondary",
        key: secondary.key,
        envName: secondary.envName,
        endpoint: this.getEndpoint("secondary"),
        fallbackSlot: primary ? "primary" : null,
      };
    }

    const now = Date.now();
    const primaryCooling = this.primaryCoolingUntil !== null && now < this.primaryCoolingUntil;
    const secondaryCooling = this.secondaryCoolingUntil !== null && now < this.secondaryCoolingUntil;

    if (this.currentPreferredSlot === "primary") {
      if (primary && !primaryCooling) {
        return {
          slot: "primary",
          key: primary.key,
          envName: primary.envName,
          endpoint: this.getEndpoint("primary"),
          fallbackSlot: secondary && !secondaryCooling ? "secondary" : null,
        };
      }
      if (secondary && !secondaryCooling) {
        return {
          slot: "secondary",
          key: secondary.key,
          envName: secondary.envName,
          endpoint: this.getEndpoint("secondary"),
          fallbackSlot: primary ? "primary" : null,
        };
      }
    } else {
      if (secondary && !secondaryCooling) {
        return {
          slot: "secondary",
          key: secondary.key,
          envName: secondary.envName,
          endpoint: this.getEndpoint("secondary"),
          fallbackSlot: primary && !primaryCooling ? "primary" : null,
        };
      }
      if (primary && !primaryCooling) {
        return {
          slot: "primary",
          key: primary.key,
          envName: primary.envName,
          endpoint: this.getEndpoint("primary"),
          fallbackSlot: secondary ? "secondary" : null,
        };
      }
    }

    if (primary) {
      return {
        slot: "primary",
        key: primary.key,
        envName: primary.envName,
        endpoint: this.getEndpoint("primary"),
        fallbackSlot: secondary ? "secondary" : null,
      };
    }
    return {
      slot: "secondary",
      key: secondary!.key,
      envName: secondary!.envName,
      endpoint: this.getEndpoint("secondary"),
      fallbackSlot: null,
    };
  }

  private buildRequestBody(options: NvidiaChatOptions, stream: boolean) {
    const model = options.model?.trim() || this.getDefaultModel();
    const formattedMessages: Array<{ role: string; content: string }> = [];

    if (options.systemPrompt && options.systemPrompt.trim()) {
      formattedMessages.push({ role: "system", content: options.systemPrompt.trim() });
    }

    for (const m of options.messages) {
      if (typeof m.content === "string" && m.content.trim()) {
        formattedMessages.push({
          role: m.role === "assistant" ? "assistant" : m.role === "system" ? "system" : "user",
          content: m.content,
        });
      }
    }

    return {
      model,
      messages: formattedMessages,
      temperature: options.temperature ?? 0.2,
      max_tokens: options.maxTokens ?? 1024,
      stream,
    };
  }

  /**
   * Execute non-streaming completion with automatic failover to secondary key on
   * 429, quota (402), 5xx, timeout, network failure, or invalid response.
   * Never retries when the caller aborted.
   */
  public async createChatCompletion(options: NvidiaChatOptions): Promise<NvidiaChatResult> {
    const selected = this.selectKeySlot(options.forceSlot);
    this.totalCalls += 1;

    try {
      return await this._executeSingleRequest(selected.slot, selected.key, selected.endpoint, options);
    } catch (err) {
      if (options.signal?.aborted) {
        throw err instanceof NvidiaProviderError && err.isAborted
          ? err
          : new NvidiaProviderError({
              message: "NVIDIA NIM request cancelled by user.",
              keySlot: selected.slot,
              isAborted: true,
            });
      }

      const canFailover = err instanceof NvidiaProviderError && err.isFailoverEligible;
      if (canFailover && selected.fallbackSlot) {
        this.markSlotCooling(selected.slot);
        const fallbackCreds =
          selected.fallbackSlot === "secondary"
            ? this.getSecondaryCredentials()
            : this.getPrimaryCredentials();

        if (fallbackCreds) {
          const fallbackEndpoint = this.getEndpoint(selected.fallbackSlot);
          return await this._executeSingleRequest(
            selected.fallbackSlot,
            fallbackCreds.key,
            fallbackEndpoint,
            options,
          );
        }
      }
      throw err;
    }
  }

  private async _executeSingleRequest(
    slot: "primary" | "secondary",
    apiKey: string,
    endpoint: string,
    options: NvidiaChatOptions,
  ): Promise<NvidiaChatResult> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    const controller = new AbortController();
    const timeoutTimer = setTimeout(() => controller.abort(), timeoutMs);

    const onParentAbort = () => controller.abort();
    if (options.signal?.aborted) {
      clearTimeout(timeoutTimer);
      throw new NvidiaProviderError({
        message: "NVIDIA NIM request cancelled by user.",
        keySlot: slot,
        isAborted: true,
      });
    }
    options.signal?.addEventListener("abort", onParentAbort, { once: true });

    const body = this.buildRequestBody(options, false);

    try {
      const response = await fetch(`${endpoint}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": "ULTRON-Desktop/1.0",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        const retryAfter = Number(response.headers.get("retry-after")) || undefined;
        const isRateLimit = response.status === 429 || /quota|rate limit/i.test(errorText);

        throw new NvidiaProviderError({
          message: `NVIDIA NIM API error (${response.status}): ${redactSecrets(errorText.slice(0, 300))}`,
          statusCode: response.status,
          keySlot: slot,
          isRateLimit,
          retryAfterSec: retryAfter,
        });
      }

      const rawText = await response.text();
      let data: unknown;
      try {
        data = JSON.parse(rawText);
      } catch {
        throw new NvidiaProviderError({
          message: "NVIDIA NIM returned invalid JSON response.",
          keySlot: slot,
          isInvalidResponse: true,
        });
      }

      if (!data || typeof data !== "object" || !Array.isArray((data as { choices?: unknown }).choices)) {
        throw new NvidiaProviderError({
          message: "NVIDIA NIM returned unexpected response schema (missing choices array).",
          keySlot: slot,
          isInvalidResponse: true,
        });
      }

      const parsed = data as {
        choices: Array<{ message?: { content?: unknown } }>;
        usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
        model?: string;
      };
      const firstChoice = parsed.choices[0];
      if (!firstChoice || typeof firstChoice.message?.content !== "string") {
        throw new NvidiaProviderError({
          message: "NVIDIA NIM returned unexpected response schema (missing message content).",
          keySlot: slot,
          isInvalidResponse: true,
        });
      }

      this.clearSlotCooling(slot);
      return {
        text: firstChoice.message.content,
        model: typeof parsed.model === "string" && parsed.model.trim() ? parsed.model : body.model,
        keySlot: slot,
        usage: parsed.usage,
      };
    } catch (err) {
      if (options.signal?.aborted) {
        throw new NvidiaProviderError({
          message: "NVIDIA NIM request cancelled by user.",
          keySlot: slot,
          isAborted: true,
        });
      }
      if (controller.signal.aborted) {
        throw new NvidiaProviderError({
          message: `NVIDIA NIM request timed out after ${timeoutMs}ms (slot: ${slot}).`,
          keySlot: slot,
          isTimeout: true,
        });
      }
      if (err instanceof NvidiaProviderError) throw err;
      throw new NvidiaProviderError({
        message: err instanceof Error ? err.message : "NVIDIA network request failed",
        keySlot: slot,
        isNetworkError: true,
      });
    } finally {
      clearTimeout(timeoutTimer);
      options.signal?.removeEventListener("abort", onParentAbort);
    }
  }

  /**
   * Stream chat completions with automatic failover to secondary key when a
   * transient failure (429, 402, 5xx, timeout, network, invalid response) occurs
   * BEFORE the first chunk is yielded. Never retries on user cancellation.
   */
  public async *streamChat(
    options: NvidiaChatOptions,
  ): AsyncGenerator<{ delta: string; model: string; keySlot: "primary" | "secondary" }, void, unknown> {
    const selected = this.selectKeySlot(options.forceSlot);
    this.totalCalls += 1;

    let yieldedAny = false;
    try {
      for await (const chunk of this._executeStreamRequest(
        selected.slot,
        selected.key,
        selected.endpoint,
        options,
      )) {
        yieldedAny = true;
        yield chunk;
      }
    } catch (err) {
      if (options.signal?.aborted) {
        throw err instanceof NvidiaProviderError && err.isAborted
          ? err
          : new NvidiaProviderError({
              message: "NVIDIA NIM stream cancelled by user.",
              keySlot: selected.slot,
              isAborted: true,
            });
      }

      const canFailover = err instanceof NvidiaProviderError && err.isFailoverEligible;
      if (!yieldedAny && canFailover && selected.fallbackSlot) {
        this.markSlotCooling(selected.slot);
        const fallbackCreds =
          selected.fallbackSlot === "secondary"
            ? this.getSecondaryCredentials()
            : this.getPrimaryCredentials();

        if (fallbackCreds) {
          const fallbackEndpoint = this.getEndpoint(selected.fallbackSlot);
          for await (const chunk of this._executeStreamRequest(
            selected.fallbackSlot,
            fallbackCreds.key,
            fallbackEndpoint,
            options,
          )) {
            yield chunk;
          }
          return;
        }
      }
      throw err;
    }
  }

  private async *_executeStreamRequest(
    slot: "primary" | "secondary",
    apiKey: string,
    endpoint: string,
    options: NvidiaChatOptions,
  ): AsyncGenerator<{ delta: string; model: string; keySlot: "primary" | "secondary" }, void, unknown> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    const controller = new AbortController();
    const timeoutTimer = setTimeout(() => controller.abort(), timeoutMs);

    const onParentAbort = () => controller.abort();
    if (options.signal?.aborted) {
      clearTimeout(timeoutTimer);
      throw new NvidiaProviderError({
        message: "NVIDIA NIM stream cancelled by user.",
        keySlot: slot,
        isAborted: true,
      });
    }
    options.signal?.addEventListener("abort", onParentAbort, { once: true });

    const body = this.buildRequestBody(options, true);
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

    try {
      const response = await fetch(`${endpoint}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": "ULTRON-Desktop/1.0",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        const retryAfter = Number(response.headers.get("retry-after")) || undefined;
        const isRateLimit = response.status === 429 || /quota|rate limit/i.test(errorText);

        throw new NvidiaProviderError({
          message: `NVIDIA NIM streaming error (${response.status}): ${redactSecrets(errorText.slice(0, 300))}`,
          statusCode: response.status,
          keySlot: slot,
          isRateLimit,
          retryAfterSec: retryAfter,
        });
      }

      if (!response.body) {
        throw new NvidiaProviderError({
          message: "NVIDIA NIM response has no readable body.",
          keySlot: slot,
          isInvalidResponse: true,
        });
      }

      const contentType = response.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        const jsonText = await response.text().catch(() => "");
        throw new NvidiaProviderError({
          message: `NVIDIA NIM returned non-streaming JSON payload: ${redactSecrets(jsonText.slice(0, 200))}`,
          keySlot: slot,
          isInvalidResponse: true,
        });
      }

      this.clearSlotCooling(slot);
      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let emittedCount = 0;
      let parseErrors = 0;

      const processLine = (
        rawLine: string,
      ): { delta: string; model: string; keySlot: "primary" | "secondary" } | null => {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith(":") || trimmed === "data: [DONE]") return null;
        if (!trimmed.startsWith("data: ")) return null;
        const jsonStr = trimmed.slice(6);
        let parsed: {
          model?: string;
          error?: { message?: string };
          choices?: Array<{ delta?: { content?: unknown } }>;
        };
        try {
          parsed = JSON.parse(jsonStr);
        } catch {
          parseErrors += 1;
          return null;
        }
        if (parsed && typeof parsed === "object" && parsed.error) {
          throw new NvidiaProviderError({
            message: `NVIDIA NIM stream error payload: ${redactSecrets(String(parsed.error.message || "unknown error"))}`,
            keySlot: slot,
            isInvalidResponse: true,
          });
        }
        const delta = parsed?.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta.length > 0) {
          emittedCount += 1;
          return {
            delta,
            model: typeof parsed.model === "string" && parsed.model.trim() ? parsed.model : body.model,
            keySlot: slot,
          };
        }
        return null;
      };

      while (true) {
        if (options.signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw new NvidiaProviderError({
            message: "NVIDIA NIM stream cancelled by user.",
            keySlot: slot,
            isAborted: true,
          });
        }
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const item = processLine(line);
          if (item) yield item;
        }
      }

      if (buffer.trim()) {
        const item = processLine(buffer);
        if (item) yield item;
      }

      if (emittedCount === 0 && parseErrors > 0) {
        throw new NvidiaProviderError({
          message: "NVIDIA NIM stream contained invalid JSON frames and emitted zero tokens.",
          keySlot: slot,
          isInvalidResponse: true,
        });
      }
    } catch (err) {
      if (reader) {
        await reader.cancel().catch(() => {});
      }
      if (options.signal?.aborted) {
        throw new NvidiaProviderError({
          message: "NVIDIA NIM stream cancelled by user.",
          keySlot: slot,
          isAborted: true,
        });
      }
      if (controller.signal.aborted) {
        throw new NvidiaProviderError({
          message: `NVIDIA NIM streaming request timed out after ${timeoutMs}ms (slot: ${slot}).`,
          keySlot: slot,
          isTimeout: true,
        });
      }
      if (err instanceof NvidiaProviderError) throw err;
      throw new NvidiaProviderError({
        message: err instanceof Error ? err.message : "NVIDIA streaming network failure",
        keySlot: slot,
        isNetworkError: true,
      });
    } finally {
      clearTimeout(timeoutTimer);
      options.signal?.removeEventListener("abort", onParentAbort);
    }
  }
}

export const nvidiaProvider = new NvidiaProviderManager();

export function isNvidiaConfigured(): boolean {
  return nvidiaProvider.isConfigured();
}

export function getNvidiaStatus(): NvidiaProviderStatus {
  return nvidiaProvider.getStatus();
}

export async function createNvidiaChatCompletion(options: NvidiaChatOptions): Promise<NvidiaChatResult> {
  return nvidiaProvider.createChatCompletion(options);
}

export async function* streamNvidiaChat(
  options: NvidiaChatOptions,
): AsyncGenerator<{ delta: string; model: string; keySlot: "primary" | "secondary" }, void, unknown> {
  yield* nvidiaProvider.streamChat(options);
}

export function _resetNvidiaProviderForTest(): void {
  nvidiaProvider._resetForTest();
}
