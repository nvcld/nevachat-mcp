# nevachat-mcp

A [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server, over stdio, that lets AI agents **read** conversations from a self-hosted Chatwoot instance for analysis and summarisation.

This is a Nevacloud fork of [hugoblanc/chatwoot-mcp](https://github.com/hugoblanc/chatwoot-mcp) (MIT), hardened for use with customer data.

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

The image runs the same stdio MCP server as a non-root user, with only production dependencies and the compiled JavaScript inside.

### 1. Build the image

```bash
git clone https://github.com/nvcld/nevachat-mcp.git
cd nevachat-mcp
docker build -t nevachat-mcp:latest .
```

### 2. Create an env file

Keep it outside the repository and readable only by you:

```bash
install -m 600 /dev/null ~/.config/nevachat-mcp.env
```

Add the configuration to that file (all variables from [Configuration](#configuration) work):

```bash
CHATWOOT_BASE_URL=https://chat.example.com
CHATWOOT_API_TOKEN=your-agent-api-token
```

Write values **without quotes**. `docker run --env-file` passes quotes through literally, so `CHATWOOT_BASE_URL="https://..."` would fail URL validation.

### 3. Point your MCP client at the container

```json
{
  "mcpServers": {
    "nevachat": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm",
        "--env-file", "/home/you/.config/nevachat-mcp.env",
        "--read-only", "--tmpfs", "/tmp",
        "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges",
        "--memory", "256m",
        "nevachat-mcp:latest"
      ]
    }
  }
}
```

- `-i` is required: MCP talks over stdin/stdout. Do **not** add `-t`, because a TTY corrupts the protocol stream.
- `--rm` removes the container when the client disconnects. The client starts a fresh container for each session.
- `--read-only`, `--cap-drop ALL`, `no-new-privileges` and `--memory` are optional hardening. The server needs no writable filesystem when using `CHATWOOT_API_TOKEN`. With email/password login the JWT cache cannot be saved on a read-only filesystem, so it logs in again on each start.
- Use an absolute path for `--env-file`; MCP clients usually don't expand `~`.

### Chatwoot on the same host

Inside the container, `localhost` is the container itself, not the host. Use Chatwoot's public `https://` URL. If Chatwoot is only reachable locally, add `"--network", "host"` (Linux only) to the args and use `http://127.0.0.1:<port>`; plain http is accepted only for localhost.

### Updating

```bash
git pull
docker build -t nevachat-mcp:latest .
```

New MCP sessions pick up the new image; running sessions keep the old one until they restart.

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

Booleans accept `1/true/yes/on` and `0/false/no/off`.

### MCP client configuration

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

### Self-hosted behind nginx

The token is sent in the `api_access_token` header, which contains underscores. nginx drops such headers by default, which shows up as 401 errors. Add to the relevant `server` block:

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
