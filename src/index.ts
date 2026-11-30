#!/usr/bin/env node
/**
 * Chatwoot MCP Server (stdio entrypoint)
 */

import dotenv from "dotenv";

// Load environment variables from .env file (for development)
// quiet: dotenv 17 otherwise logs a banner to STDOUT, which corrupts the
// MCP JSON-RPC stream (stdout must carry protocol messages only).
dotenv.config({ quiet: true });

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig, setConfig } from "./config.js";
import { initializeClient } from "./services/chatwoot-client.js";
import { buildServer } from "./server.js";
import { startHttpServer } from "./http.js";

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }
  setConfig(config);

  await initializeClient(config);

  const host = new URL(config.baseUrl).host;
  const writeState = config.enableWrite ? "enabled (private notes only)" : "disabled";

  if (config.transport === "http") {
    const httpServer = await startHttpServer(config);
    console.error(`nevachat-mcp listening on http://${config.httpHost}:${config.httpPort}/mcp`);
    console.error(`Connected to host: ${host}`);
    console.error(`Write tools: ${writeState}`);
    // docker stop sends SIGTERM (then SIGKILL after 10s): stop accepting, let
    // in-flight requests finish, force-close before Docker's deadline.
    const shutdown = () => {
      httpServer.close(() => process.exit(0));
      setTimeout(() => {
        console.error("Shutdown timeout: closing remaining connections");
        httpServer.closeAllConnections();
        process.exit(1);
      }, 8_000).unref();
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    return;
  }

  const server = buildServer(config);
  await server.connect(new StdioServerTransport());

  console.error("Chatwoot MCP server running on stdio");
  console.error(`Connected to host: ${host}`);
  console.error(`Write tools: ${writeState}`);
}

main().catch((error) => {
  console.error("Server error:", error instanceof Error ? error.message : "unknown error");
  process.exit(1);
});
