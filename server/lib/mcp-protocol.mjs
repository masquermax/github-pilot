/**
 * Zero-dependency Model Context Protocol (MCP) stdio JSON-RPC 2.0 server.
 * Implements newline-delimited JSON-RPC framing per the official MCP stdio spec.
 * Never writes diagnostic logs to stdout (stderr only).
 */

import { redactSecrets } from './redact.mjs';

const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];

export class McpStdioServer {
  /**
   * @param {object} options
   * @param {string} options.name
   * @param {string} options.version
   * @param {Array<object>} options.tools
   * @param {(name: string, args: Record<string, any>) => Promise<any>} options.callTool
   * @param {NodeJS.ReadableStream} [options.input]
   * @param {NodeJS.WritableStream} [options.output]
   */
  constructor(options) {
    this.serverInfo = {
      name: options.name,
      version: options.version,
    };
    this.tools = options.tools || [];
    this.callTool = options.callTool;
    this.input = options.input || process.stdin;
    this.output = options.output || process.stdout;
    this._buffer = '';
    this._started = false;
  }

  /**
   * Write a single JSON-RPC 2.0 message to stdout as one newline-terminated line.
   * @param {object} msg
   */
  send(msg) {
    this.output.write(`${JSON.stringify(msg)}\n`);
  }

  /**
   * Process one parsed JSON-RPC 2.0 request/notification object.
   * @param {any} msg
   */
  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      if (msg && msg.id !== undefined) {
        this.send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
        });
      }
      return;
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (typeof method !== 'string') {
      if (!isNotification) {
        this.send({
          jsonrpc: '2.0',
          id,
          error: { code: -32600, message: 'Missing method' },
        });
      }
      return;
    }

    try {
      if (method === 'initialize') {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : '2025-03-26';
        this.send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: this.serverInfo,
          },
        });
        return;
      }

      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return;
      }

      if (method === 'ping') {
        if (!isNotification) {
          this.send({ jsonrpc: '2.0', id, result: {} });
        }
        return;
      }

      if (method === 'tools/list') {
        this.send({
          jsonrpc: '2.0',
          id,
          result: {
            tools: this.tools,
          },
        });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        if (typeof toolName !== 'string' || !this.tools.some((t) => t.name === toolName)) {
          this.send({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown tool: ${String(toolName)}` },
          });
          return;
        }

        try {
          const data = await this.callTool(toolName, toolArgs);
          const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
          this.send({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: redactSecrets(text) }],
              isError: false,
            },
          });
        } catch (toolErr) {
          const errorPayload =
            toolErr && typeof toolErr.toJSON === 'function'
              ? toolErr.toJSON()
              : {
                  error: toolErr?.name || 'Error',
                  code: toolErr?.code || undefined,
                  message: redactSecrets(toolErr?.message || String(toolErr)),
                };
          this.send({
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: redactSecrets(JSON.stringify(errorPayload, null, 2)),
                },
              ],
              isError: true,
            },
          });
        }
        return;
      }

      if (!isNotification) {
        this.send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    } catch (err) {
      if (!isNotification) {
        this.send({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32603,
            message: redactSecrets(err?.message || 'Internal server error'),
          },
        });
      }
    }
  }

  /**
   * Start reading newline-delimited JSON-RPC frames from stdin.
   */
  start() {
    if (this._started) return;
    this._started = true;
    this.input.setEncoding('utf8');

    this.input.on('data', (chunk) => {
      this._buffer += chunk;
      let nlIndex;
      while ((nlIndex = this._buffer.indexOf('\n')) !== -1) {
        const line = this._buffer.slice(0, nlIndex).replace(/\r$/, '').trim();
        this._buffer = this._buffer.slice(nlIndex + 1);
        if (!line) continue;

        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          this.send({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON' },
          });
          continue;
        }
        this.handleMessage(parsed).catch((err) => {
          process.stderr.write(`[github-pilot] Unhandled message error: ${redactSecrets(err?.message)}\n`);
        });
      }
    });
  }
}
