/**
 * Chatwoot API Client
 *
 * Supports both JWT (email/password) and API token authentication.
 * JWT tokens are cached to avoid re-authentication on every request.
 */

import createClient, { type Middleware } from "openapi-fetch";
import type { paths } from "../chatwoot-types.js";
import {
  loginToChatwoot,
  areTokensValid,
  type ChatwootAuthTokens,
  type ChatwootLoginCredentials,
} from "./chatwoot-auth.js";
import { loadTokens, saveTokens } from "./token-cache.js";

export interface ChatwootClientDeps {
  /** Underlying fetch implementation (injectable for tests) */
  fetch?: typeof fetch;
  /** Sleep used for retry backoff (injectable for tests) */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_GET_RETRIES = 2;
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 10_000;
const BASE_BACKOFF_MS = 500;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function retryDelayMs(response: Response | null, attempt: number): number {
  const header = response?.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
    }
  }
  return Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

/** Thrown when Chatwoot answers with a redirect; never retried. */
export class RedirectRefusedError extends Error {
  constructor() {
    super(
      "Chatwoot responded with a redirect, which is refused so credentials are never forwarded. Check CHATWOOT_BASE_URL."
    );
    this.name = "RedirectRefusedError";
  }
}

/** undici reports a refused redirect as TypeError("fetch failed") with cause "unexpected redirect". */
function isRedirectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = (error as { cause?: unknown }).cause;
  const causeMsg = cause instanceof Error ? cause.message : "";
  return /redirect/i.test(causeMsg) || /unexpected redirect/i.test(error.message);
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/**
 * Build a fetch that applies a per-attempt timeout and retries idempotent
 * GET requests on 429/502/503/504 and network errors. Never retries other methods.
 * Timeouts are not retried (they already consumed the full budget).
 */
export function createResilientFetch(
  timeoutMs: number,
  deps: ChatwootClientDeps = {}
): typeof fetch {
  const baseFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const method = (input instanceof Request ? input.method : init?.method ?? "GET").toUpperCase();
    const maxRetries = method === "GET" ? MAX_GET_RETRIES : 0;

    for (let attempt = 0; ; attempt++) {
      // openapi-fetch passes a Request; clone per attempt so the body/state stays reusable.
      // redirect: "error" stops auth headers being forwarded to another location.
      const signal = AbortSignal.timeout(timeoutMs);
      const req =
        input instanceof Request
          ? new Request(input.clone(), { redirect: "error", signal })
          : input;
      const attemptInit: RequestInit = { ...init, redirect: "error", signal };

      let response: Response;
      try {
        response = await baseFetch(req, attemptInit);
      } catch (error) {
        if (isRedirectError(error)) throw new RedirectRefusedError();
        if (attempt < maxRetries && !isTimeoutError(error)) {
          await sleep(retryDelayMs(null, attempt));
          continue;
        }
        throw error;
      }

      if (response.status >= 300 && response.status < 400 && response.headers.has("location")) {
        await response.body?.cancel().catch(() => undefined);
        throw new RedirectRefusedError();
      }

      if (attempt < maxRetries && RETRY_STATUSES.has(response.status)) {
        const delay = retryDelayMs(response, attempt);
        await response.body?.cancel().catch(() => undefined);
        await sleep(delay);
        continue;
      }
      return response;
    }
  };
}

export interface ChatwootClientConfig {
  /** Base URL of your Chatwoot instance */
  baseUrl: string;

  /** Method 1: API Access Token (recommended if available) */
  apiAccessToken?: string;

  /** Method 2: JWT Authentication (fallback) */
  email?: string;
  password?: string;

  /** Per-attempt request timeout in ms (default 15000) */
  timeoutMs?: number;
}

/**
 * Creates a configured Chatwoot API client.
 * Tries API token first, falls back to JWT authentication.
 */
export async function createChatwootClient(
  config: ChatwootClientConfig,
  deps: ChatwootClientDeps = {}
) {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const client = createClient<paths>({
    baseUrl: config.baseUrl,
    fetch: createResilientFetch(timeoutMs, deps),
  });
  const loginOptions = { timeoutMs, fetch: deps.fetch };

  // Method 1: API Access Token (simple, no expiration handling needed)
  if (config.apiAccessToken) {
    console.error("Using API access token authentication");

    const authMiddleware: Middleware = {
      async onRequest({ request }) {
        request.headers.set("api_access_token", config.apiAccessToken!);
        request.headers.set("Content-Type", "application/json");
        return request;
      },
    };

    client.use(authMiddleware);
    return client;
  }

  // Method 2: JWT Authentication (requires email/password)
  if (!config.email) {
    throw new Error(
      "Either apiAccessToken or email must be provided for authentication"
    );
  }

  let tokens: ChatwootAuthTokens | null = null;

  // Try to load tokens from cache first
  tokens = await loadTokens(config.baseUrl, config.email);

  // If no valid cached tokens, login with password
  if (!tokens) {
    if (!config.password) {
      throw new Error(
        "No cached JWT tokens found and no password provided. " +
        "Please provide CHATWOOT_PASSWORD for initial login, or use CHATWOOT_API_TOKEN instead."
      );
    }

    console.error("No cached JWT tokens, logging in...");
    tokens = await loginToChatwoot(config.baseUrl, {
      email: config.email,
      password: config.password,
    }, loginOptions);

    await saveTokens(config.baseUrl, config.email, tokens);
    console.error(
      "JWT tokens cached successfully. " +
      "Consider using CHATWOOT_API_TOKEN to avoid token expiration issues."
    );
  }

  // Add JWT authentication middleware
  const authMiddleware: Middleware = {
    async onRequest({ request }) {
      // Check if tokens are still valid
      if (!areTokensValid(tokens!)) {
        if (!config.password) {
          throw new Error(
            "JWT tokens expired and no password provided for re-authentication. " +
            "Please use CHATWOOT_API_TOKEN instead, or provide CHATWOOT_PASSWORD."
          );
        }

        console.error("JWT tokens expired, re-authenticating...");
        tokens = await loginToChatwoot(config.baseUrl, {
          email: config.email!,
          password: config.password,
        }, loginOptions);

        await saveTokens(config.baseUrl, config.email!, tokens);
      }

      // Add JWT headers
      request.headers.set("uid", tokens!.uid);
      request.headers.set("client", tokens!.client);
      request.headers.set("access-token", tokens!.accessToken);
      request.headers.set("expiry", tokens!.expiry);
      request.headers.set("token-type", "Bearer");
      request.headers.set("Content-Type", "application/json");

      return request;
    },
  };

  client.use(authMiddleware);
  return client;
}

/**
 * Global client instance
 */
let clientInstance: ReturnType<typeof createClient<paths>> | null = null;

export async function initializeClient(config: ChatwootClientConfig) {
  clientInstance = await createChatwootClient(config);
}

export function getClient(): ReturnType<typeof createClient<paths>> {
  if (!clientInstance) {
    throw new Error(
      "Chatwoot client not initialized. Call initializeClient() first."
    );
  }
  return clientInstance;
}
