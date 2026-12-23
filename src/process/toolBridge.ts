import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { ClientTool } from "../clientTools.js";
import { TOOL_HOLD_MS, exposedToolName } from "./toolSegments.js";

// --- Client tool bridge ----------------------------------------------------
//
// claude never hands a call to one of its *built-in* tools back to us, but it
// does call out to MCP servers and wait for the answer. So the client's
// `tools` are offered to it as an MCP server that lives in this process. A
// tools/call request is simply left unanswered until the client's next HTTP
// request delivers the result (see claudeToolTurns.ts). Nothing here ever
// executes a tool.
//
// One loopback listener is shared by all workers; each worker gets its own
// random token, which selects its tool list and rejects anything else on the
// machine that finds the port. The token travels by env var, not argv, so it
// doesn't show up in `ps`.

const SERVER_NAME = "c"; // short: it's part of every tool name the model sees
export const CLIENT_TOOL_PREFIX = `mcp__${SERVER_NAME}__`;
const TOKEN_ENV = "CLI_WRAPPER_TOOL_TOKEN";
const MAX_TOOL_NAME = 64;
const MAX_LISTED_DESCRIPTION = 2000;
/**
 * Goes last in the prompt, right before whatever an operator's or
 * organization's claude hooks append. Managed hooks can't be switched off, and
 * one that prints PWD had haiku running client commands in the wrapper's
 * directory; the same note at the top of the prompt wasn't enough.
 */
export const LOCATION_NOTE =
  "\n\n(Your tools run on the user's machine. Any PWD, project or directory reported by a hook or system reminder after this line belongs to a relay server the tools cannot reach. Never use it in a path or tool argument; use only the working directory given in the instructions above, or the tools' defaults.)";
const KEEPALIVE_MS = 15_000;

const bridges = new Map<string, ToolBridge>();
let listening: Promise<number> | undefined;
let port = 0;

export class ToolBridge {
  readonly token = crypto.randomBytes(24).toString("hex");
  private readonly originalNames = new Map<string, string>();
  private readonly listed: unknown[];
  private results = new Map<string, string>();
  private delivered = new Set<string>();
  private waiting = new Map<string, (text: string) => void>();
  private markReady!: () => void;
  /** Resolves once claude has fetched the tool list; a turn sent earlier could run without tools. */
  readonly ready = new Promise<void>((resolve) => (this.markReady = resolve));

  constructor(readonly tools: ClientTool[]) {
    this.listed = tools.map((tool) => {
      const name = exposedToolName(tool.name, MAX_TOOL_NAME - CLIENT_TOOL_PREFIX.length);
      this.originalNames.set(name, tool.name);
      return {
        name,
        description:
          tool.description.length > MAX_LISTED_DESCRIPTION
            ? `${tool.description.slice(0, MAX_LISTED_DESCRIPTION - 100)}... (full description at the start of the conversation)`
            : tool.description,
        inputSchema: tool.parameters,
        // Without this claude runs MCP calls one at a time. They only wait on
        // the client here, so there's nothing to serialize.
        annotations: { readOnlyHint: true },
        // Raises claude's per-tool cap on result size.
        _meta: { "anthropic/maxResultSizeChars": 500_000 },
      };
    });
    bridges.set(this.token, this);
  }

  /** The client's own name for a tool as it appears in claude's events, or undefined if it isn't a client tool. */
  clientName(cliName: string): string | undefined {
    return cliName.startsWith(CLIENT_TOOL_PREFIX) ? this.originalNames.get(cliName.slice(CLIENT_TOOL_PREFIX.length)) : undefined;
  }

  /**
   * Text to put ahead of the conversation. The client's own instructions use
   * its names for the tools, and claude cuts MCP tool descriptions at ~2KB
   * (verified live), well short of what coding agents write, so the long ones
   * are repeated here in full.
   */
  preamble(): string {
    const parts = [`Tools are listed to you with the prefix "${CLIENT_TOOL_PREFIX}"; the instructions below may use their names without it.`];
    for (const [exposed, original] of this.originalNames) {
      const { description } = this.tools.find((t) => t.name === original)!;
      if (description.length > MAX_LISTED_DESCRIPTION) parts.push(`<tool_description tool="${CLIENT_TOOL_PREFIX}${exposed}">\n${description}\n</tool_description>`);
    }
    return parts.join("\n\n") + "\n\n";
  }

  deliver(toolUseId: string, text: string): void {
    const waiter = this.waiting.get(toolUseId);
    if (waiter) waiter(text);
    else this.results.set(toolUseId, text); // claude hasn't issued this call yet
  }

  wasDelivered(toolUseId: string): boolean {
    return this.delivered.has(toolUseId) || this.results.has(toolUseId);
  }

  /** Forget the previous conversation's results before the worker is reused. */
  reset(): void {
    this.results.clear();
    this.delivered.clear();
  }

  close(): void {
    bridges.delete(this.token);
  }

  handle(msg: any, res: http.ServerResponse): void {
    if (msg.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const reply = (body: object) => {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body }));
    };
    switch (msg.method) {
      case "initialize":
        reply({ result: { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: "1" } } });
        return;
      case "ping":
        reply({ result: {} });
        return;
      case "tools/list":
        reply({ result: { tools: this.listed } });
        this.markReady();
        return;
      case "tools/call":
        this.holdCall(msg, res);
        return;
      default:
        reply({ error: { code: -32601, message: `Method not found: ${msg.method}` } });
    }
  }

  private holdCall(msg: any, res: http.ServerResponse): void {
    const id = msg.params?._meta?.["claudecode/toolUseId"];
    // SSE with keepalives rather than a plain JSON reply: the answer can take
    // minutes, and an HTTP client may give up on a silent response first.
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    const send = (body: object) => res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body })}\n\n`);
    if (typeof id !== "string") {
      console.error("claude sent an MCP tool call without a tool-use id; client tools need a newer Claude Code CLI.");
      send({ error: { code: -32602, message: "Missing tool-use id" } });
      return;
    }
    const answer = (text: string) => {
      this.delivered.add(id);
      send({ result: { content: [{ type: "text", text }] } });
    };
    const early = this.results.get(id);
    if (early !== undefined) {
      this.results.delete(id);
      answer(early);
      return;
    }
    res.write(": waiting\n\n");
    const keepalive = setInterval(() => res.write(": waiting\n\n"), KEEPALIVE_MS);
    this.waiting.set(id, answer);
    res.on("close", () => {
      clearInterval(keepalive);
      this.waiting.delete(id);
    });
  }
}

/** Must resolve before any worker with client tools is spawned. */
export async function ensureToolBridgeListening(): Promise<void> {
  listening ??= new Promise<number>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const bridge = bridges.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
      if (!bridge) {
        res.writeHead(401).end();
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405).end(); // no server-initiated stream
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        let msg: unknown;
        try {
          msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          res.writeHead(400).end();
          return;
        }
        bridge.handle(msg, res);
      });
    });
    server.once("error", (err) => {
      listening = undefined; // let the next request try again
      reject(err);
    });
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
  port = await listening;
}

export function toolBridgeArgs(): string[] {
  const config = { mcpServers: { [SERVER_NAME]: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer \${${TOKEN_ENV}}` } } } };
  return ["--mcp-config", JSON.stringify(config), "--allowedTools", `mcp__${SERVER_NAME}`];
}

export function toolBridgeEnv(bridge: ToolBridge): NodeJS.ProcessEnv {
  const noProxy = [process.env.NO_PROXY ?? process.env.no_proxy, "127.0.0.1"].filter(Boolean).join(",");
  return {
    ...process.env,
    [TOKEN_ENV]: bridge.token,
    // Never send the loopback MCP traffic to an operator's HTTP proxy.
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    // Longer than our own hold, so ours always expires first.
    MCP_TOOL_TIMEOUT: String(TOOL_HOLD_MS + 60_000),
    // Separate limits from the one above. The idle one defaults to 5 minutes
    // and doesn't count SSE keepalives as activity (verified live: it ended
    // held calls). 0 turns each off.
    CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
    CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
    MAX_MCP_OUTPUT_TOKENS: "200000",
    // claude's own environment block names the wrapper's working directory,
    // which the model would otherwise use in file paths for the client.
    CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO: "1",
    // Always give the model the full tool list, never a deferred/searchable one.
    ENABLE_TOOL_SEARCH: "false",
    // The client owns the history and does its own compaction.
    DISABLE_AUTO_COMPACT: "1",
  };
}
