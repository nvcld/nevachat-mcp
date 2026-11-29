/**
 * Token cache to avoid storing passwords
 * Stores JWT tokens in a local file (dir mode 0700, file mode 0600).
 *
 * Paths are resolved on every call from the current home directory, which
 * keeps the module testable by pointing HOME at a temp dir.
 */

import fs from "fs/promises";
import path from "path";
import { homedir } from "os";
import type { ChatwootAuthTokens } from "./chatwoot-auth.js";

function cacheDir(): string {
  return path.join(homedir(), ".chatwoot-mcp");
}

function cacheFile(): string {
  return path.join(cacheDir(), "tokens.json");
}

interface CachedTokens {
  baseUrl: string;
  email: string;
  tokens: ChatwootAuthTokens;
}

/**
 * Save tokens to cache (atomic: write temp file with 0600, then rename)
 */
export async function saveTokens(
  baseUrl: string,
  email: string,
  tokens: ChatwootAuthTokens
): Promise<void> {
  const dir = cacheDir();
  const file = cacheFile();
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.chmod(dir, 0o700);

    const cached: CachedTokens = { baseUrl, email, tokens };
    await fs.writeFile(tmp, JSON.stringify(cached, null, 2), { encoding: "utf-8", mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, file);
    await fs.chmod(file, 0o600);
  } catch (error) {
    await fs.unlink(tmp).catch(() => undefined);
    console.error("Failed to save tokens to cache:", error instanceof Error ? error.message : "unknown error");
  }
}

/**
 * Load tokens from cache
 */
export async function loadTokens(
  baseUrl: string,
  email: string
): Promise<ChatwootAuthTokens | null> {
  try {
    const file = cacheFile();
    const data = await fs.readFile(file, "utf-8");
    // Tighten permissions on files written by older versions
    await fs.chmod(file, 0o600).catch(() => undefined);
    await fs.chmod(cacheDir(), 0o700).catch(() => undefined);
    const cached: CachedTokens = JSON.parse(data);

    // Check if tokens match current config
    if (cached.baseUrl !== baseUrl || cached.email !== email) {
      return null;
    }

    // Check if tokens are expired
    const expiryTimestamp = parseInt(cached.tokens.expiry, 10);
    const now = Math.floor(Date.now() / 1000);

    if (expiryTimestamp <= now) {
      return null; // Expired
    }

    return cached.tokens;
  } catch {
    // Cache doesn't exist or is invalid
    return null;
  }
}

/**
 * Clear token cache
 */
export async function clearTokens(): Promise<void> {
  try {
    await fs.unlink(cacheFile());
  } catch {
    // Ignore if file doesn't exist
  }
}
