/**
 * Central runtime configuration, parsed once from environment variables.
 *
 * Safe defaults: read-only, PII redaction on, HTTPS required, bounded output.
 */

export interface AppConfig {
  /** Chatwoot base URL without trailing slash */
  baseUrl: string;
  apiAccessToken?: string;
  email?: string;
  password?: string;
  /** Register write tools (private internal notes only). Default false. */
  enableWrite: boolean;
  /** Redact emails, phone numbers and obvious secrets before output. Default true. */
  redactPii: boolean;
  /** Per-request timeout for Chatwoot API calls, in ms. */
  timeoutMs: number;
  /** Hard cap on characters returned by a single tool call. */
  maxOutputChars: number;
  /** Hard cap on messages fetched per list_messages call. */
  maxMessages: number;
  /** "stdio" (default, launched by the MCP client) or "http" (long-running server). */
  transport: "stdio" | "http";
  /** HTTP mode: listen address. Default 127.0.0.1 (the Docker image sets 0.0.0.0). */
  httpHost: string;
  /** HTTP mode: listen port. */
  httpPort: number;
  /** HTTP mode: bearer token MCP clients must send. Required in HTTP mode. */
  authToken?: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const CONFIG_DEFAULTS = {
  timeoutMs: 15_000,
  maxOutputChars: 50_000,
  maxMessages: 500,
  httpHost: "127.0.0.1",
  httpPort: 3001,
} as const;

/** Minimum length for MCP_AUTH_TOKEN (e.g. `openssl rand -hex 32` gives 64). */
export const MIN_AUTH_TOKEN_LENGTH = 32;

export const CONFIG_BOUNDS = {
  timeoutMs: [1_000, 120_000],
  maxOutputChars: [5_000, 500_000],
  maxMessages: [20, 2_000],
  httpPort: [1, 65_535],
} as const;

type Env = Record<string, string | undefined>;

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  throw new ConfigError(`Invalid boolean value (expected true/false): "${value.slice(0, 20)}"`);
}

function parseIntInRange(
  name: string,
  value: string | undefined,
  fallback: number,
  [min, max]: readonly [number, number]
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max} (got "${value}")`);
  }
  return n;
}

function parseBaseUrl(raw: string | undefined, allowInsecure: boolean): string {
  if (!raw || raw.trim() === "") {
    throw new ConfigError("CHATWOOT_BASE_URL is required");
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConfigError("CHATWOOT_BASE_URL is not a valid URL");
  }
  const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (isLocal || allowInsecure))) {
    throw new ConfigError(
      "CHATWOOT_BASE_URL must use https:// (set CHATWOOT_ALLOW_INSECURE_HTTP=true to override)"
    );
  }
  if (url.username || url.password) {
    throw new ConfigError("CHATWOOT_BASE_URL must not contain credentials");
  }
  return url.toString().replace(/\/+$/, "");
}

/** Parse and validate configuration. Pure: pass env explicitly in tests. */
export function loadConfig(env: Env = process.env): AppConfig {
  const allowInsecure = parseBool(env.CHATWOOT_ALLOW_INSECURE_HTTP, false);
  const baseUrl = parseBaseUrl(env.CHATWOOT_BASE_URL, allowInsecure);

  const apiAccessToken = env.CHATWOOT_API_TOKEN?.trim() || undefined;
  const email = env.CHATWOOT_EMAIL?.trim() || undefined;
  const password = env.CHATWOOT_PASSWORD || undefined;
  if (!apiAccessToken && !email) {
    throw new ConfigError("Either CHATWOOT_API_TOKEN or CHATWOOT_EMAIL must be provided");
  }

  const transportRaw = (env.MCP_TRANSPORT ?? "stdio").trim().toLowerCase() || "stdio";
  if (transportRaw !== "stdio" && transportRaw !== "http") {
    throw new ConfigError('MCP_TRANSPORT must be "stdio" or "http"');
  }
  const transport = transportRaw;

  const authToken = env.MCP_AUTH_TOKEN?.trim() || undefined;
  if (transport === "http") {
    if (!authToken) {
      throw new ConfigError("MCP_AUTH_TOKEN is required when MCP_TRANSPORT=http (generate one with: openssl rand -hex 32)");
    }
    if (authToken.length < MIN_AUTH_TOKEN_LENGTH) {
      throw new ConfigError(`MCP_AUTH_TOKEN must be at least ${MIN_AUTH_TOKEN_LENGTH} characters`);
    }
  }

  return {
    baseUrl,
    apiAccessToken,
    email,
    password,
    enableWrite: parseBool(env.CHATWOOT_ENABLE_WRITE, false),
    redactPii: parseBool(env.CHATWOOT_REDACT_PII, true),
    timeoutMs: parseIntInRange("CHATWOOT_TIMEOUT_MS", env.CHATWOOT_TIMEOUT_MS, CONFIG_DEFAULTS.timeoutMs, CONFIG_BOUNDS.timeoutMs),
    maxOutputChars: parseIntInRange(
      "CHATWOOT_MAX_OUTPUT_CHARS",
      env.CHATWOOT_MAX_OUTPUT_CHARS,
      CONFIG_DEFAULTS.maxOutputChars,
      CONFIG_BOUNDS.maxOutputChars
    ),
    maxMessages: parseIntInRange(
      "CHATWOOT_MAX_MESSAGES",
      env.CHATWOOT_MAX_MESSAGES,
      CONFIG_DEFAULTS.maxMessages,
      CONFIG_BOUNDS.maxMessages
    ),
    transport,
    httpHost: env.MCP_HTTP_HOST?.trim() || CONFIG_DEFAULTS.httpHost,
    httpPort: parseIntInRange("MCP_HTTP_PORT", env.MCP_HTTP_PORT, CONFIG_DEFAULTS.httpPort, CONFIG_BOUNDS.httpPort),
    authToken,
  };
}

let current: AppConfig | null = null;

export function setConfig(config: AppConfig): void {
  current = config;
}

export function getConfig(): AppConfig {
  if (!current) {
    throw new Error("Config not initialized. Call setConfig(loadConfig()) first.");
  }
  return current;
}