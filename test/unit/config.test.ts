import { describe, it, expect } from "vitest";
import { loadConfig, ConfigError, CONFIG_DEFAULTS } from "../../src/config.js";

const base = { CHATWOOT_BASE_URL: "https://chat.example.com/", CHATWOOT_API_TOKEN: "t" };

describe("loadConfig", () => {
  it("applies safe defaults", () => {
    const c = loadConfig(base);
    expect(c.baseUrl).toBe("https://chat.example.com");
    expect(c.enableWrite).toBe(false);
    expect(c.redactPii).toBe(true);
    expect(c.timeoutMs).toBe(CONFIG_DEFAULTS.timeoutMs);
    expect(c.maxOutputChars).toBe(CONFIG_DEFAULTS.maxOutputChars);
    expect(c.maxMessages).toBe(CONFIG_DEFAULTS.maxMessages);
  });

  it("requires a base URL and some credential", () => {
    expect(() => loadConfig({ CHATWOOT_API_TOKEN: "t" })).toThrow(ConfigError);
    expect(() => loadConfig({ CHATWOOT_BASE_URL: "https://x.com" })).toThrow(ConfigError);
  });

  it("rejects plain http except localhost or explicit override", () => {
    expect(() => loadConfig({ ...base, CHATWOOT_BASE_URL: "http://chat.example.com" })).toThrow(/https/);
    expect(loadConfig({ ...base, CHATWOOT_BASE_URL: "http://127.0.0.1:3000" }).baseUrl).toBe("http://127.0.0.1:3000");
    expect(
      loadConfig({ ...base, CHATWOOT_BASE_URL: "http://chat.lan", CHATWOOT_ALLOW_INSECURE_HTTP: "true" }).baseUrl
    ).toBe("http://chat.lan");
  });

  it("rejects credentials embedded in the URL", () => {
    expect(() => loadConfig({ ...base, CHATWOOT_BASE_URL: "https://u:p@chat.example.com" })).toThrow(ConfigError);
  });

  it("never echoes the raw base URL (may contain credentials) in errors", () => {
    try {
      loadConfig({ ...base, CHATWOOT_BASE_URL: "ht!tp://user:s3cr3t@@bad" });
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).not.toContain("s3cr3t");
    }
  });

  it("parses flags and bounded integers", () => {
    const c = loadConfig({ ...base, CHATWOOT_ENABLE_WRITE: "true", CHATWOOT_REDACT_PII: "false", CHATWOOT_TIMEOUT_MS: "5000" });
    expect(c.enableWrite).toBe(true);
    expect(c.redactPii).toBe(false);
    expect(c.timeoutMs).toBe(5000);
    expect(() => loadConfig({ ...base, CHATWOOT_TIMEOUT_MS: "10" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, CHATWOOT_ENABLE_WRITE: "maybe" })).toThrow(ConfigError);
  });
});
