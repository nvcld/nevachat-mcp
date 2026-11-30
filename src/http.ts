/**
 * HTTP transport: MCP Streamable HTTP in stateless JSON mode, protected by a
 * bearer token. Meant to sit behind a reverse proxy (nginx) that adds TLS.
 *
 * Routes:
 *   POST /mcp      MCP JSON-RPC (requires "Authorization: Bearer <MCP_AUTH_TOKEN>")
 *   GET  /healthz  liveness probe, no auth, no data
 *
 * Stateless: every request gets a fresh McpServer + transport, so there are no
 * sessions to lose on restart and no sticky routing needed in the proxy.
 */

import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AppConfig } from "./config.js";
import { buildServer } from "./server.js";

/** Max accepted request body. MCP tool calls here are tiny. */
export const MAX_BODY_BYTES = 1_000_000;

/** Max MCP requests processed at once; beyond this clients get 503. */
export const MAX_CONCURRENT_REQUESTS = 32;

/** Time allowed to receive headers / the full request from the client. */
export const HEADERS_TIMEOUT_MS = 20_000;
export const REQUEST_TIMEOUT_MS = 30_000;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time bearer token check (hashing equalises lengths). */
export function isAuthorized(header: string | undefined, expectedToken: string): boolean {
  if (!header) return false;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match) return false;
  return timingSafeEqual(digest(match[1]), digest(expectedToken));
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function rpcError(res: http.ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null }, headers);
}

class BodyTooLargeError extends Error {}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      reject(new BodyTooLargeError());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return; // keep draining so the 413 response can be delivered
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function handleMcp(config: AppConfig, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!isAuthorized(req.headers.authorization, config.authToken ?? "")) {
    rpcError(res, 401, "Unauthorized", { "www-authenticate": 'Bearer realm="nevachat-mcp"' });
    return;
  }
  if (req.method !== "POST") {
    // Stateless JSON mode: no server-initiated streams (GET) and no sessions (DELETE).
    rpcError(res, 405, "Method not allowed", { allow: "POST" });
    return;
  }

  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      rpcError(res, 413, "Request body too large", { connection: "close" });
    } else {
      sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
    }
    return;
  }

  const server = buildServer(config);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

/** Create (but don't start) the HTTP server. */
export function createHttpServer(config: AppConfig): http.Server {
  if (!config.authToken) {
    throw new Error("MCP_AUTH_TOKEN is required for the HTTP transport");
  }
  let inFlight = 0;
  const server = http.createServer((req, res) => {
    const started = Date.now();
    const path = (req.url ?? "/").split("?")[0];
    res.on("finish", () => {
      // Never log headers: they carry the bearer token.
      console.error(`${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms`);
    });

    if (path === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(req.method === "HEAD" ? undefined : "ok");
      return;
    }
    if (path !== "/mcp") {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    if (!isAuthorized(req.headers.authorization, config.authToken ?? "")) {
      rpcError(res, 401, "Unauthorized", { "www-authenticate": 'Bearer realm="nevachat-mcp"' });
      return;
    }
    // Only authenticated requests count toward the limit, so unauthenticated
    // floods can't lock real agents out.
    if (inFlight >= MAX_CONCURRENT_REQUESTS) {
      rpcError(res, 503, "Server busy, retry later", { "retry-after": "1" });
      return;
    }
    inFlight++;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        inFlight--;
      }
    };
    res.on("close", release);
    handleMcp(config, req, res)
      .catch((error: unknown) => {
        console.error("MCP request failed:", error instanceof Error ? error.message : "unknown error");
        rpcError(res, 500, "Internal server error");
      });
  });
  // Explicit limits so the server is safe even without a proxy in front.
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.on("clientError", (_err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
    else socket.destroy();
  });
  return server;
}

/** Start listening; resolves once the port is bound. */
export async function startHttpServer(config: AppConfig): Promise<http.Server> {
  const server = createHttpServer(config);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.httpPort, config.httpHost, () => resolve());
  });
  return server;
}
