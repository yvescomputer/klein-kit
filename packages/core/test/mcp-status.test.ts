import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { ClaudeSession, type ClaudeProcess } from "../src/providers/claude/protocol.js";
import type { CodexRpcConnection, CodexRpcMessage } from "../src/providers/codex/protocol.js";
import { CodexSession } from "../src/providers/codex/session.js";
import type { ProviderCapabilities } from "../src/types/provider.js";
import type { SessionOptions } from "../src/types/session.js";

const caps: ProviderCapabilities = {
  fileInput: "none",
  imageInput: "none",
  modelDiscovery: "none",
  checklist: "native",
  permissionCallback: "native",
  permissionModes: "native",
  resume: "native",
  subagents: "none",
  reasoningControls: "none",
  usage: "native",
  reasoningStream: "none",
  interrupt: "native",
  mcp: "native",
  midSessionModelChange: "none",
};

const options: SessionOptions = {
  mcpServers: [
    { name: "docs", command: "/nonexistent/server" },
    { name: "web", url: "https://example.com/mcp" },
  ],
};

function fakeCodex(): { connection: CodexRpcConnection; send: (message: CodexRpcMessage) => void } {
  let listener: (message: CodexRpcMessage) => void = () => undefined;
  const connection: CodexRpcConnection = {
    request: async () => ({}),
    notify: () => undefined,
    respond: () => undefined,
    respondError: () => undefined,
    onMessage: (next) => {
      listener = next;
      return () => undefined;
    },
    onInvalidMessage: () => () => undefined,
    onExit: () => () => undefined,
    close: async () => undefined,
  };
  return { connection, send: (message) => listener(message) };
}

function fakeClaude(): { child: ClaudeProcess; stdout: PassThrough } {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout,
    stderr: new PassThrough(),
    killed: false,
    pid: undefined,
    exitCode: null,
    kill: () => true,
  });
  return { child: child as unknown as ClaudeProcess, stdout };
}

describe("MCP startup failures", () => {
  it("reports a Codex server from the options that fails, once", () => {
    const { connection, send } = fakeCodex();
    const session = new CodexSession(caps, options, connection);
    const notices: string[] = [];
    session.on("notice", (event) => notices.push(event.message));
    const status = (name: string, status: string, extra: Record<string, unknown> = {}) =>
      send({ method: "mcpServer/startupStatus/updated", params: { threadId: null, name, status, error: null, failureReason: null, ...extra } });

    status("docs", "starting");
    status("docs", "cancelled");
    status("docs", "failed", { error: "No such file or directory" });
    status("docs", "failed");
    status("web", "failed", { failureReason: "reauthenticationRequired" });
    status("users-own", "failed");

    expect(notices).toEqual([
      'MCP server "docs" failed to start: No such file or directory',
      'MCP server "web" needs you to sign in again',
    ]);
  });

  it("reports a Claude server from the options that fails or needs auth, once", async () => {
    const { child, stdout } = fakeClaude();
    const session = new ClaudeSession(caps, options, child);
    const notices: string[] = [];
    session.on("notice", (event) => notices.push(event.message));
    const init = {
      type: "system",
      subtype: "init",
      session_id: "s1",
      mcp_servers: [
        { name: "docs", status: "failed" },
        { name: "web", status: "needs-auth" },
        { name: "claude.ai Gmail", status: "needs-auth" },
        { name: "fine", status: "connected" },
      ],
    };
    stdout.write(`${JSON.stringify(init)}\n`);
    stdout.write(`${JSON.stringify(init)}\n`);
    await new Promise((resolve) => setImmediate(resolve));

    expect(notices).toEqual(['MCP server "docs" failed to start', 'MCP server "web" needs you to sign in']);
  });
});
