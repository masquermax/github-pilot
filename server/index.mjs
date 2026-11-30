#!/usr/bin/env node
/**
 * GitHub Pilot MCP Server entrypoint (zero external dependencies, Node.js 16+).
 */

import { SecretStore } from './lib/secret-store.mjs';
import { ResilientHttpClient } from './lib/http-client.mjs';
import { AuthManager } from './lib/auth.mjs';
import { GitHubClient } from './lib/github-client.mjs';
import { McpStdioServer } from './lib/mcp-protocol.mjs';
import { TOOL_DEFINITIONS, createToolDispatcher } from './lib/tools.mjs';
import { redactSecrets } from './lib/redact.mjs';

function parseCliArgs(argv) {
  const result = { dataDir: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--data-dir' && i + 1 < argv.length) {
      result.dataDir = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('--data-dir=')) {
      result.dataDir = argv[i].slice('--data-dir='.length);
    }
  }
  return result;
}

const cliArgs = parseCliArgs(process.argv.slice(2));
const store = new SecretStore({ dataDir: cliArgs.dataDir });
const http = new ResilientHttpClient();
const auth = new AuthManager({ store, http });
const github = new GitHubClient({ auth, http });

const server = new McpStdioServer({
  name: 'github-pilot',
  version: '1.0.0',
  tools: TOOL_DEFINITIONS,
  callTool: createToolDispatcher({ auth, github }),
});

function shutdown() {
  http.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.stdin.on('end', () => {
  http.close();
});
process.on('uncaughtException', (err) => {
  process.stderr.write(`[github-pilot] Uncaught exception: ${redactSecrets(err?.stack || err?.message)}\n`);
});
process.on('unhandledRejection', (err) => {
  process.stderr.write(`[github-pilot] Unhandled rejection: ${redactSecrets(err?.stack || err?.message || err)}\n`);
});

server.start();
