import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const GET = vi.fn();
vi.mock("../../src/services/chatwoot-client.js", () => ({
  getClient: () => ({ GET }),
}));

import { createHttpServer, isAuthorized, MAX_BODY_BYTES, MAX_CONCURRENT_REQUESTS } from "../../src/http.js";
import net from "node:net";
import { loadConfig, setConfig, ConfigError } from "../../src/config.js";

const TOKEN = "a".repeat(64);
const env = {
  CHATWOOT_BASE_URL: "https://chat.example.com",
  CHATWOOT_API_TOKEN: "t",
  MCP_TRANSPORT: "http",
  MCP_AUTH_TOKEN: TOKEN,
};

let server: http.Server;
let base: string;

beforeAll(async () => {
  const config = loadConfig(env);
  setConfig(config);
  server = createHttpServer(config);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

const initBody = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
};

function post(body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("config for http transport", () => {
  it("requires a long enough MCP_AUTH_TOKEN in http mode", () => {
    expect(() => loadConfig({ ...env, MCP_AUTH_TOKEN: undefined })).toThrow(ConfigError);
    expect(() => loadConfig({ ...env, MCP_AUTH_TOKEN: "short" })).toThrow(/at least 32/);
  });

  it("defaults to stdio and localhost:3001", () => {
    const c = loadConfig({ CHATWOOT_BASE_URL: env.CHATWOOT_BASE_URL, CHATWOOT_API_TOKEN: "t" });
    expect(c.transport).toBe("stdio");
    expect(c.httpHost).toBe("127.0.0.1");
    expect(c.httpPort).toBe(3001);
  });

  it("rejects unknown transports", () => {
    expect(() => loadConfig({ ...env, MCP_TRANSPORT: "sse" })).toThrow(ConfigError);
  });
});

describe("isAuthorized", () => {
  it("accepts only the exact bearer token", () => {
    expect(isAuthorized(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(isAuthorized(`bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(isAuthorized(undefined, TOKEN)).toBe(false);
    expect(isAuthorized(TOKEN, TOKEN)).toBe(false);
    expect(isAuthorized(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(isAuthorized("Bearer ", TOKEN)).toBe(false);
    expect(isAuthorized(`Basic ${TOKEN}`, TOKEN)).toBe(false);
  });
});

describe("http server", () => {
  it("serves /healthz without auth and without data", async () => {
    const r = await fetch(`${base}/healthz`);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("ok");
  });

  it("rejects /mcp without or with a wrong token", async () => {
    expect((await post(initBody)).status).toBe(401);
    const wrong = await post(initBody, { authorization: `Bearer ${"b".repeat(64)}` });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("checks auth before anything else (no method/body info leaks)", async () => {
    const r = await fetch(`${base}/mcp`, { method: "GET" });
    expect(r.status).toBe(401);
  });

  it("returns 405 for GET/DELETE with a valid token (stateless mode)", async () => {
    for (const method of ["GET", "DELETE"]) {
      const r = await fetch(`${base}/mcp`, { method, headers: { authorization: `Bearer ${TOKEN}` } });
      expect(r.status).toBe(405);
    }
  });

  it("returns 400 on invalid JSON and 413 on oversized bodies", async () => {
    const auth = { authorization: `Bearer ${TOKEN}` };
    expect((await post("{not json", auth)).status).toBe(400);
    expect((await post("x".repeat(MAX_BODY_BYTES + 10), auth)).status).toBe(413);
  });

  it("delivers a 413 for an oversized chunked body (no content-length)", async () => {
    const port = (server.address() as AddressInfo).port;
    const response = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(port, "127.0.0.1", () => {
        sock.write(
          "POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n" +
            `Authorization: Bearer ${TOKEN}\r\nTransfer-Encoding: chunked\r\n\r\n`
        );
        const chunk = "x".repeat(500_000);
        for (let i = 0; i < 3; i++) sock.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`);
        sock.write("0\r\n\r\n");
      });
      let data = "";
      sock.on("data", (d) => (data += d));
      sock.on("close", () => resolve(data));
      sock.on("error", reject);
      setTimeout(() => sock.destroy(), 3000);
    });
    expect(response).toMatch(/^HTTP\/1\.1 413/);
  });

  it("limits concurrent authenticated requests; unauthenticated ones don't use slots", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    GET.mockImplementation(async () => {
      await gate;
      return { data: { payload: [] }, error: undefined, response: new Response(null, { status: 200 }) };
    });
    const call = (id: number, auth = true) =>
      post(
        { jsonrpc: "2.0", id, method: "tools/call", params: { name: "chatwoot_list_messages", arguments: { account_id: 1, conversation_id: 7 } } },
        auth ? { authorization: `Bearer ${TOKEN}` } : {}
      );

    // unauthenticated flood first: all 401, none should hold a slot
    const unauth = await Promise.all(Array.from({ length: 50 }, (_, i) => call(1000 + i, false)));
    expect(unauth.every((r) => r.status === 401)).toBe(true);

    const pending = Array.from({ length: MAX_CONCURRENT_REQUESTS }, (_, i) => call(i + 1));
    await new Promise((r) => setTimeout(r, 300)); // let them all reach the gate
    const extra = await call(999);
    expect(extra.status).toBe(503);
    expect(extra.headers.get("retry-after")).toBe("1");

    release();
    const done = await Promise.all(pending);
    expect(done.every((r) => r.status === 200)).toBe(true);
    // slots freed again
    expect((await call(2000)).status).toBe(200);
  });

  it("404s unknown paths", async () => {
    expect((await fetch(`${base}/`)).status).toBe(404);
  });

  it("works end to end with the real MCP HTTP client", async () => {
    GET.mockImplementation(async (_path: string, opts: { params?: { query?: { before?: number } } }) => ({
      data: {
        payload: opts?.params?.query?.before
          ? [] // older page: nothing more
          : [{ id: 1, content: "hello, mail me at a@b.co", message_type: 0, created_at: 1, sender: { name: "C", type: "contact" } }],
      },
      error: undefined,
      response: new Response(null, { status: 200 }),
    }));

    const client = new Client({ name: "http-test", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
      })
    );
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(["chatwoot_list_conversations", "chatwoot_get_conversation", "chatwoot_list_messages"]);

    const res = await client.callTool({
      name: "chatwoot_list_messages",
      arguments: { account_id: 1, conversation_id: 7 },
    });
    const text = (res.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("untrusted");
    expect(text).not.toContain("a@b.co");
    await client.close();
  });
});
