# nevachat-mcp

A [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server by Nevacloud, over stdio or HTTP, that lets AI agents **read** conversations from a self-hosted Chatwoot instance for analysis and summarisation, hardened for use with customer data.

## Security model

Customer chats are untrusted input and contain personal data. Defaults are conservative:

- **Read-only by default.** Only list/get tools are registered.
- **Writes are opt-in and narrow.** With `CHATWOOT_ENABLE_WRITE=true`, `chatwoot_create_message` is registered, and it can only create **private internal notes**. Public replies and incoming messages are not possible through this server.
- **PII redaction on by default** (`CHATWOOT_REDACT_PII=true`). Best-effort regex matching, applied to message content, sender names, contact and assignee names, labels, and custom attributes (nested values, numeric values and object keys included). Contact email/phone fields are masked outright, and assignee emails are never output. What is caught:
  - emails (bounded local-part/domain lengths)
  - phone numbers starting with `+`, `0` or `62` (separators allowed, trailing period allowed), and bare Indonesian mobiles written with separators such as `812-3456-7890`
  - 16-digit numbers (NIK / card numbers, plain or grouped by 4)
  - `Bearer ...` / `Basic ...` tokens
  - key/value and natural-language secrets such as `password: x`, `api_key=x`, `password is x`, `kata sandi saya adalah x` (also `token`, `pin`, `otp`, `secret`, `private key`)

  **Known gaps** (do not treat output as anonymised): person names are kept unless they contain one of the patterns above; postal addresses; numbers without separators that do not start with `+`/`0`/`62`; secrets phrased differently from the patterns; non-Latin scripts; and text beyond 100,000 characters per field, which is cut before redaction runs.
- **Untrusted-content framing.** Customer text in markdown output is JSON-string-encoded and prefixed with a notice. JSON output (and `structuredContent`) carries the same text in a top-level `notice` field. This reduces the chance of prompt injection but cannot eliminate it. Keep the agent's other tools minimal.
- **Redirects are refused.** Requests use `redirect: "error"`, so an HTTP redirect is never followed (the API token / JWT headers are never forwarded to another location) and is reported as a non-retryable error. Point `CHATWOOT_BASE_URL` at the final URL.
- **Attachments:** URLs are never output.
- **HTTPS required** for `CHATWOOT_BASE_URL` (plain HTTP is accepted only for localhost, or with `CHATWOOT_ALLOW_INSECURE_HTTP=true`).
- **Timeouts and bounded output:** every request has a timeout; GET requests are retried up to 2 times on 429/502/503/504 or network errors (Retry-After honoured, capped at 10 s); non-GET requests are never retried. Output size and message count are capped. `response_format=json` always returns valid JSON: long messages are shortened, the oldest messages are dropped to fit, and if it still cannot fit a small `{truncated, notice, error}` object is returned (use `before` / `next_before` to page).
- **Errors** returned to the model do not include raw upstream response bodies.
- **Token cache:** JWT mode caches tokens in `~/.chatwoot-mcp/tokens.json` (directory 0700, file 0600, written atomically).

### Recommended setup

Create a **dedicated, low-privilege Chatwoot agent account** (not an administrator) assigned only to the inboxes the agent needs to see, and use **its API access token** (`CHATWOOT_API_TOKEN`). Prefer the token over email/password: it needs no password in the environment and can be revoked independently. Chatwoot enforces inbox scoping server-side, so this limits what the server can read regardless of this code.

## Installation (from source)

Requires Node.js 18 or newer (developed on Node 22).

```bash
git clone https://github.com/nvcld/nevachat-mcp.git
cd nevachat-mcp
npm ci --legacy-peer-deps
npm run build
```

`--legacy-peer-deps` was needed in our environment because plain `npm install` crashed with an npm arborist error. The package is marked `private`, so it is not published to npm.

## Installation (Docker)

The container runs an HTTP server on port 3001 (Chatwoot itself usually uses 3000). Put nginx in front for HTTPS; AI agents connect to nginx.

```
AI agent --HTTPS--> nginx --> 127.0.0.1:3001 (container) --> Chatwoot
```

**1. Build**

```bash
git clone https://github.com/nvcld/nevachat-mcp.git
cd nevachat-mcp
docker build -t nevachat-mcp .
```

**2. Create `/etc/nevachat-mcp.env`** (`chmod 600`, values without quotes)

```bash
CHATWOOT_BASE_URL=https://chat.example.com
CHATWOOT_API_TOKEN=your-chatwoot-agent-token
MCP_AUTH_TOKEN=paste-output-of-openssl-rand-hex-32
```

`MCP_AUTH_TOKEN` is the password AI agents must send. Generate it with `openssl rand -hex 32`.

**3. Run**

```bash
docker run -d --name nevachat-mcp --restart unless-stopped \
  -p 127.0.0.1:3001:3001 \
  --env-file /etc/nevachat-mcp.env \
  nevachat-mcp
```

Check it: `curl http://127.0.0.1:3001/healthz` prints `ok`.

`127.0.0.1:` keeps the port reachable only from this host, so traffic must go through nginx.

**4. nginx** (inside your HTTPS `server` block only; never proxy `/mcp` over plain http, the token travels in a header)

```nginx
location = /mcp {
    # Recommended: only known IPs / VPN may reach the endpoint
    allow 203.0.113.10;     # e.g. AI agent server
    allow 10.8.0.0/24;      # e.g. VPN subnet
    deny  all;

    proxy_pass http://127.0.0.1:3001;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_read_timeout 120s;
    client_max_body_size 1m;
}
```

**Restrict by IP.** The endpoint returns customer chat data. The bearer token is the only other protection, so limit `/mcp` to the IPs of your AI agent servers or your VPN subnet with `allow`/`deny` as above (replace the example addresses). Blocked clients get `403` from nginx and never reach the server. If nginx sits behind a CDN or load balancer, configure `set_real_ip_from`/`real_ip_header` first, otherwise `allow` sees the proxy's IP instead of the client's.

**5. Connect your AI agent**

Endpoint `https://your-nginx-host/mcp`, with header `Authorization: Bearer <MCP_AUTH_TOKEN>`. Most MCP clients take something like:

```json
{
  "mcpServers": {
    "nevachat": {
      "url": "https://your-nginx-host/mcp",
      "headers": { "Authorization": "Bearer your-mcp-auth-token" }
    }
  }
}
```

The exact format depends on the client; look for "Streamable HTTP" or "remote MCP server" in its docs.

**Update:** `git pull && docker build -t nevachat-mcp . && docker stop nevachat-mcp && docker rm nevachat-mcp`, then run step 3 again.

**Notes**

- Optional hardening for step 3: add `--read-only --cap-drop ALL --security-opt no-new-privileges --memory 256m`. Works with `CHATWOOT_API_TOKEN`; with email/password login the token cache can't be saved, so it logs in on every start.
- Chatwoot on the same host: inside the container `localhost` is the container, not the host. Use Chatwoot's public `https://` URL.
- Testing with curl: send `Accept: application/json, text/event-stream` and `Content-Type: application/json`, or the MCP layer answers 406/415.
- Anyone who can run `docker inspect` (root, `docker` group) can read both tokens. Rotate `MCP_AUTH_TOKEN` by editing the env file and re-running step 3.
- Limits built in: 1 MB request body, 32 concurrent requests (then `503`), 30s to receive a request. For extra protection add nginx `limit_req` on `/mcp`.
- Prefer stdio in Docker? `docker run -i --rm -e MCP_TRANSPORT=stdio --env-file /etc/nevachat-mcp.env nevachat-mcp` (no `MCP_AUTH_TOKEN` needed).

## Configuration

Environment variables (a `.env` file in the working directory is also loaded; see `.env.example`):

| Variable | Default | Description |
|---|---|---|
| `CHATWOOT_BASE_URL` | required | Chatwoot URL, https required |
| `CHATWOOT_API_TOKEN` | - | API access token (recommended). Either this or `CHATWOOT_EMAIL` is required |
| `CHATWOOT_EMAIL` | - | JWT login email (fallback) |
| `CHATWOOT_PASSWORD` | - | JWT login password (only needed for first login and refresh) |
| `CHATWOOT_ENABLE_WRITE` | `false` | Register `chatwoot_create_message` (private notes only) |
| `CHATWOOT_REDACT_PII` | `true` | Best-effort PII/secret redaction |
| `CHATWOOT_TIMEOUT_MS` | `15000` | Per-request timeout, allowed 1000-120000 |
| `CHATWOOT_MAX_OUTPUT_CHARS` | `50000` | Max characters per tool response, allowed 5000-500000 |
| `CHATWOOT_MAX_MESSAGES` | `500` | Max messages fetched per `chatwoot_list_messages` call, allowed 20-2000 |
| `CHATWOOT_ALLOW_INSECURE_HTTP` | `false` | Allow `http://` for non-local hosts (not recommended) |
| `MCP_TRANSPORT` | `stdio` (`http` in Docker) | `stdio`: launched by the MCP client. `http`: long-running server |
| `MCP_AUTH_TOKEN` | - | Required in `http` mode, at least 32 characters. Clients send `Authorization: Bearer <token>` |
| `MCP_HTTP_HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | `http` mode listen address |
| `MCP_HTTP_PORT` | `3001` | `http` mode listen port |

Booleans accept `1/true/yes/on` and `0/false/no/off`.

### MCP client configuration (stdio, from source)

```json
{
  "mcpServers": {
    "nevachat": {
      "command": "node",
      "args": ["/path/to/nevachat-mcp/dist/index.js"],
      "env": {
        "CHATWOOT_BASE_URL": "https://chat.example.com",
        "CHATWOOT_API_TOKEN": "your-agent-api-token"
      }
    }
  }
}
```

### Chatwoot itself behind nginx

This is about the nginx in front of **Chatwoot**, not the one in front of this server. The Chatwoot token is sent in the `api_access_token` header, which contains underscores. nginx drops such headers by default, which shows up as 401 errors. Add to the relevant `server` block:

```nginx
underscores_in_headers on;
```

## Tools

- `chatwoot_list_conversations` - list conversations with filters (status, assignee, inbox)
- `chatwoot_get_conversation` - details of one conversation
- `chatwoot_list_messages` - messages of a conversation, paged back through the full history up to `CHATWOOT_MAX_MESSAGES`
- `chatwoot_create_message` - only when `CHATWOOT_ENABLE_WRITE=true`; private internal notes only

Check the tool schemas exposed by the server for exact parameters.

## Testing

```bash
npm test                  # unit tests only, no network needed
npm run test:integration  # live test against a real Chatwoot
```

The integration test is skipped unless `CHATWOOT_BASE_URL`, `CHATWOOT_API_TOKEN` and `CHATWOOT_TEST_ACCOUNT_ID` are set.

## Credits and license

Based on [hugoblanc/chatwoot-mcp](https://github.com/hugoblanc/chatwoot-mcp) by Hugo Blanc. Released under the MIT license, as upstream.
