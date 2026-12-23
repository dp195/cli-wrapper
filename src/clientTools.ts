import crypto from "node:crypto";
import { ValidationError } from "./errors.js";
import type { ChatMessage, ContentPart, PromptSegment } from "./transcript.js";

// Request-side half of client tool calling (ModelMapping.enableClientTools):
// turns an OpenAI request's `tools`/`messages` into what
// process/claudeToolTurns.ts needs to start a turn, or to resume one that is
// paused waiting for this client's tool results. See AGENTS.md's "Client
// tool calling" section.

export interface ClientTool {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON text, exactly as OpenAI's `function.arguments` carries it. */
  arguments: string;
}

export interface ToolExchange {
  tools: ClientTool[];
  /** Digest of every message in this request; stored with a paused turn so the follow-up can prove it continues it. */
  conversationDigest: string;
  /** Extra prompt line standing in for `tool_choice`, which the CLI has no flag for. */
  toolChoiceNote?: string;
  /** Present only if the request ends with an assistant tool-call message followed by nothing but its results. */
  resume?: { prefixDigest: string; results: Map<string, string>; /** The same results by callKey(), for a replay that repeats a call. */ byCall: Map<string, string> };
  /** Present only if the request ends with a plain assistant reply followed by nothing but new user messages. */
  followUp?: { prefixDigest: string; /** The reply as the client has it. */ reply: string; /** Just the new messages, rendered like RunOptions.segments. */ segments: () => PromptSegment[] };
  /** Ids the last assistant message called, whether or not `resume` is set: any turn paused on them is now superseded. */
  lastToolCallIds: string[];
}

function parseTools(raw: unknown): ClientTool[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ValidationError("`tools` must be an array");
  const seen = new Set<string>();
  return raw.map((tool, i) => {
    const fn = tool?.type === "function" ? tool.function : undefined;
    if (!fn || typeof fn.name !== "string" || fn.name === "") {
      throw new ValidationError(`\`tools[${i}]\` must be { type: "function", function: { name, ... } }`);
    }
    if (seen.has(fn.name)) throw new ValidationError(`Duplicate tool name "${fn.name}"`);
    seen.add(fn.name);
    const params = fn.parameters;
    if (params !== undefined && params !== null && (typeof params !== "object" || Array.isArray(params))) {
      throw new ValidationError(`\`tools[${i}].function.parameters\` must be a JSON Schema object`);
    }
    return {
      name: fn.name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: { type: "object", properties: {}, ...params },
    };
  });
}

/**
 * Only the fields that reach the model, in one canonical shape. Clients
 * legitimately resend the same message with cosmetic differences: a string
 * vs. a one-element parts array, or `cache_control` markers that move to a
 * different message on every call.
 */
function normalize(msg: ChatMessage): unknown {
  const content: ContentPart[] = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : (msg.content ?? []);
  return [
    msg.role,
    content.map((p) => (p.type === "text" ? ["text", p.text] : p.type === "image_url" ? ["image", p.image_url?.url] : ["file", p.file?.filename, p.file?.file_data])),
    callsOf(msg).map((c) => [c.id, c.function?.name, c.function?.arguments]),
    msg.tool_call_id ?? null,
  ];
}

function callsOf(msg: ChatMessage | undefined) {
  return Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
}

function digest(messages: ChatMessage[]): string {
  return crypto.createHash("sha256").update(JSON.stringify(messages.map(normalize))).digest("hex");
}

/** Identifies "the same call again", whatever the whitespace in its JSON. */
export function callKey(name: string, args: string): string {
  try {
    return JSON.stringify([name, JSON.parse(args || "{}")]);
  } catch {
    return JSON.stringify([name, args]);
  }
}

/** Returns undefined when the request offers no usable tools, i.e. it's an ordinary chat request. */
export function parseToolExchange(body: { tools?: unknown; tool_choice?: unknown }, messages: ChatMessage[], textOf: (msg: ChatMessage) => string, segmentsOf: (messages: ChatMessage[]) => PromptSegment[]): ToolExchange | undefined {
  const tools = parseTools(body.tools);
  if (tools.length === 0 || body.tool_choice === "none") return undefined;

  const exchange: ToolExchange = { tools, conversationDigest: digest(messages), lastToolCallIds: [] };

  const choice = body.tool_choice as { function?: { name?: unknown } } | string | undefined;
  if (choice === "required") {
    exchange.toolChoiceNote = "(You must respond by calling at least one of the available tools.)";
  } else if (choice && typeof choice === "object" && typeof choice.function?.name === "string") {
    exchange.toolChoiceNote = `(You must respond by calling the "${choice.function.name}" tool.)`;
  }

  const lastAssistant = messages.map((m) => m.role).lastIndexOf("assistant");
  const calls = callsOf(messages[lastAssistant]);
  exchange.lastToolCallIds = calls.map((c) => c.id);
  const tail = messages.slice(lastAssistant + 1);
  if (calls.length > 0 && tail.length > 0 && tail.every((m) => m.role === "tool" && typeof m.tool_call_id === "string")) {
    const results = new Map(tail.map((m) => [m.tool_call_id!, textOf(m)]));
    const byCall = new Map<string, string>();
    for (const c of calls) {
      const result = results.get(c.id);
      if (result !== undefined) byCall.set(callKey(c.function?.name ?? "", c.function?.arguments ?? ""), result);
    }
    exchange.resume = { prefixDigest: digest(messages.slice(0, lastAssistant)), results, byCall };
  }
  if (lastAssistant >= 0 && calls.length === 0 && tail.length > 0 && tail.every((m) => m.role === "user")) {
    exchange.followUp = { prefixDigest: digest(messages.slice(0, lastAssistant)), reply: textOf(messages[lastAssistant]), segments: () => segmentsOf(tail) };
  }
  return exchange;
}
