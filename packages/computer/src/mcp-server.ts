// The klein-computer MCP server as a stdio process: MCP JSON-RPC on stdin and
// stdout, every tool call forwarded to Klein over the bridge with the chat's
// token. Exported as "@klein-kit/computer/mcp-server" for Klein's
// computer-mcp.mjs entry, which runs it with Klein's own binary as Node.

import type { Readable, Writable } from "node:stream";
import { BridgeClient } from "./bridge-client.js";
import { BRIDGE_SOCKET_ENV, BRIDGE_TOKEN_ENV, errorResult, LineSplitter, MAX_REQUEST_BYTES, MCP_SERVER_NAME } from "./bridge-protocol.js";
import { McpServer } from "./mcp.js";
import { computerPlatform } from "./platform.js";
import type { ComputerPlatform } from "./platform.js";
import { instructionsFor, toolsFor } from "./tools.js";
import type { ToolDefinition } from "./tools.js";

export { BridgeClient } from "./bridge-client.js";
export { McpServer, MCP_PROTOCOL_VERSIONS } from "./mcp.js";
export { instructionsFor, MAC_SERVER_INSTRUCTIONS, MAC_TOOLS, SERVER_INSTRUCTIONS, toolsFor, TOOLS } from "./tools.js";
export { BRIDGE_SOCKET_ENV, BRIDGE_TOKEN_ENV, errorResult, MCP_SERVER_NAME, textResult } from "./bridge-protocol.js";
export type { ToolResult } from "./bridge-protocol.js";
export type { JsonSchema, ToolDefinition } from "./tools.js";

export interface StdioServerOptions {
  input: Readable;
  output: Writable;
  env: NodeJS.ProcessEnv;
  version: string;
  /** Diagnostics (stderr); stdout carries only protocol messages. */
  log?: (line: string) => void;
  /** Whose tools to offer (default: this OS's; Klein runs on the same machine). */
  platform?: ComputerPlatform;
  /**
   * Another of Klein's servers on the same bridge protocol (the thread
   * tools): its name, tools and instructions, the environment variables its
   * socket and token come in, and what its tools say while Klein is not there.
   */
  server?: {
    name: string;
    instructions?: string;
    tools: readonly ToolDefinition<string>[];
    socketEnv: string;
    tokenEnv: string;
    notRunning: string;
  };
}

/**
 * The longest line read from the agent. A call is held to MAX_REQUEST_BYTES
 * on its way to Klein (BridgeClient refuses a larger one with
 * INVALID_ARGUMENT); this leaves room for the JSON-RPC envelope and for a
 * client that escapes what Klein's JSON would not. A longer line is skipped
 * and answered (McpServer.tooLong).
 */
export const MAX_CLIENT_LINE = 2 * MAX_REQUEST_BYTES;

/**
 * Serves MCP on `input`/`output` until the input ends. Without the bridge
 * variables (started by hand, not by Klein) it still answers, and every tool
 * says Klein is not running.
 */
export function runStdioServer(options: StdioServerOptions): Promise<void> {
  const platform = options.platform ?? computerPlatform() ?? "linux";
  const name = options.server?.name ?? MCP_SERVER_NAME;
  const socketEnv = options.server?.socketEnv ?? BRIDGE_SOCKET_ENV;
  const tokenEnv = options.server?.tokenEnv ?? BRIDGE_TOKEN_ENV;
  const socketPath = options.env[socketEnv];
  const token = options.env[tokenEnv];
  const notRunning = options.server?.notRunning;
  const bridge = socketPath && token ? new BridgeClient({ socketPath, token, ...(notRunning ? { notRunning } : {}) }) : undefined;
  if (!bridge) options.log?.(`${name}: ${socketEnv} or ${tokenEnv} is not set; every tool will fail`);
  const instructions = options.server ? options.server.instructions : instructionsFor(platform);
  const server = new McpServer({
    name,
    version: options.version,
    ...(instructions ? { instructions } : {}),
    tools: options.server?.tools ?? toolsFor(platform),
    call: (tool, args, signal) =>
      bridge
        ? bridge.call(tool, args, signal)
        : Promise.resolve(errorResult("KLEIN_NOT_RUNNING", "this MCP server was not started by Klein, so it has nothing to act on.")),
    send: (message) => options.output.write(`${JSON.stringify(message)}\n`),
  });
  const splitter = new LineSplitter(MAX_CLIENT_LINE, {
    onTooLong: (line) => {
      options.log?.(`${name}: a request longer than ${MAX_CLIENT_LINE} bytes; dropped`);
      server.tooLong(line, MAX_CLIENT_LINE);
    },
  });
  return new Promise((resolve) => {
    options.input.setEncoding("utf8");
    options.input.on("data", (chunk: string) => {
      for (const line of splitter.push(chunk)) void server.receive(line);
    });
    options.input.once("end", () => {
      server.abortAll();
      bridge?.close();
      resolve();
    });
  });
}
