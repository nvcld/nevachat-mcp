import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../../src/server.js";
import type { AppConfig } from "../../src/config.js";

const base: AppConfig = {
  baseUrl: "https://chat.example.com",
  apiAccessToken: "t",
  enableWrite: false,
  redactPii: true,
  timeoutMs: 15000,
  maxOutputChars: 50000,
  maxMessages: 500,
  transport: "stdio",
  httpHost: "127.0.0.1",
  httpPort: 3001,
};

const clients: Client[] = [];

async function listTools(config: AppConfig) {
  const server = buildServer(config);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  clients.push(client);
  await Promise.all([server.connect(st), client.connect(ct)]);
  return (await client.listTools()).tools;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

describe("buildServer", () => {
  it("registers 3 read-only tools when write is disabled", async () => {
    const tools = await listTools(base);
    expect(tools.map((t) => t.name).sort()).toEqual([
      "chatwoot_get_conversation",
      "chatwoot_list_conversations",
      "chatwoot_list_messages",
    ]);
  });

  it("registers 4 tools when write is enabled", async () => {
    const tools = await listTools({ ...base, enableWrite: true });
    expect(tools).toHaveLength(4);
    expect(tools.map((t) => t.name)).toContain("chatwoot_create_message");
  });

  it("create tool exposes no message_type/private and describes private notes", async () => {
    const tools = await listTools({ ...base, enableWrite: true });
    const create = tools.find((t) => t.name === "chatwoot_create_message")!;
    const props = Object.keys((create.inputSchema as any).properties ?? {});
    expect(props).toEqual(expect.arrayContaining(["account_id", "conversation_id", "content"]));
    expect(props).not.toContain("message_type");
    expect(props).not.toContain("private");
    expect(create.description).toMatch(/PRIVATE/);
    expect(create.description).toMatch(/never visible to customers/i);
  });

  it("list_messages exposes optional before cursor", async () => {
    const tools = await listTools(base);
    const lm = tools.find((t) => t.name === "chatwoot_list_messages")!;
    expect(lm.description).toMatch(/next_before/);
  });
});
