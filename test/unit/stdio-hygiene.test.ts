/**
 * stdout is the MCP JSON-RPC channel: nothing else may be written to it.
 * Regression test for dotenv 17 printing a banner to stdout on startup.
 */
import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(__dirname, "../..");
// Resolve tsx from the repo, not from the child's cwd (a temp dir with no node_modules).
const TSX = pathToFileURL(createRequire(path.join(ROOT, "package.json")).resolve("tsx")).href;

describe("stdio hygiene", () => {
  it("writes nothing to stdout before the client speaks", async () => {
    const child = spawn(process.execPath, ["--import", TSX, path.join(ROOT, "src/index.ts")], {
      cwd: os.tmpdir(), // no .env here
      env: {
        PATH: process.env.PATH,
        HOME: os.tmpdir(),
        CHATWOOT_BASE_URL: "https://chat.example.com",
        CHATWOOT_API_TOKEN: "x",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));

    // Wait until the server reports it is listening (on stderr), then a bit more.
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`server did not start: ${stderr}`)), 15_000);
      child.stderr.on("data", () => {
        if (stderr.includes("running on stdio")) {
          clearTimeout(t);
          setTimeout(resolve, 300);
        }
      });
    });
    child.kill();

    expect(stdout).toBe("");
  }, 20_000);
});
