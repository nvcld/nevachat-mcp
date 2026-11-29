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

  const server = buildServer(config);
  await server.connect(new StdioServerTransport());

  console.error("Chatwoot MCP server running on stdio");
  console.error(`Connected to host: ${new URL(config.baseUrl).host}`);
  console.error(`Write tools: ${config.enableWrite ? "enabled (private notes only)" : "disabled"}`);
}

main().catch((error) => {
  console.error("Server error:", error instanceof Error ? error.message : "unknown error");
  process.exit(1);
});
