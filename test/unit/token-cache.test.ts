import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";

const tokens = { uid: "a@b.c", client: "c", accessToken: "t", expiry: String(Math.floor(Date.now() / 1000) + 3600) };

describe("token cache", () => {
  let home: string;
  let oldHome: string | undefined;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "nevachat-home-"));
    oldHome = process.env.HOME;
    process.env.HOME = home; // os.homedir() reads HOME on POSIX; module resolves paths per call
  });

  afterEach(async () => {
    process.env.HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  });

  it("writes dir 0700 and file 0600, round-trips, leaves no temp files", async () => {
    const { saveTokens, loadTokens } = await import("../../src/services/token-cache.js");
    await saveTokens("https://x.example", "a@b.c", tokens);
    const dir = path.join(home, ".chatwoot-mcp");
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(path.join(dir, "tokens.json"))).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(dir)).toEqual(["tokens.json"]);
    expect(await loadTokens("https://x.example", "a@b.c")).toEqual(tokens);
    expect(await loadTokens("https://other.example", "a@b.c")).toBeNull();
  });

  it("tightens permissions of pre-existing files", async () => {
    const { saveTokens } = await import("../../src/services/token-cache.js");
    const dir = path.join(home, ".chatwoot-mcp");
    await fs.mkdir(dir, { mode: 0o755 });
    await fs.writeFile(path.join(dir, "tokens.json"), "{}", { mode: 0o644 });
    await saveTokens("https://x.example", "a@b.c", tokens);
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(path.join(dir, "tokens.json"))).mode & 0o777).toBe(0o600);
  });

  it("chmods an existing loose file on load", async () => {
    const { loadTokens } = await import("../../src/services/token-cache.js");
    const dir = path.join(home, ".chatwoot-mcp");
    await fs.mkdir(dir, { mode: 0o755 });
    const file = path.join(dir, "tokens.json");
    await fs.writeFile(file, JSON.stringify({ baseUrl: "u", email: "e", tokens }), { mode: 0o644 });
    await loadTokens("u", "e");
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });
});
