import crypto from "node:crypto";
import { callKey, type ToolCall, type ToolExchange } from "../clientTools.js";
import type { RunOptions, RunResult, StopReason, StreamChunk, Usage } from "../providers/types.js";
import { AsyncEventQueue } from "./asyncEventQueue.js";

// What claudeToolTurns.ts and codexToolTurns.ts share. One CLI turn spans
// several HTTP requests when the model calls the client's tools; the part
// served by one request is a "segment", and between segments the turn is
// "held". See AGENTS.md's "Client tool calling" section.

/** How long a turn may stay paused waiting for the client's results. Expiry isn't an error: the next request replays the history instead. */
export const TOOL_HOLD_MS = 10 * 60 * 1000;

/**
 * How long a finished conversation is kept, waiting for the next user
 * message. Continuing one reads nearly all of it from the prompt cache; a
 * replay reads none on claude and at best part on codex (verified live). claude
 * writes its cache with a 1-hour lifetime, so longer would save nothing.
 */
export const KEEP_MS = 55 * 60 * 1000;

export type SegmentEnd = { usage: Usage; stopReason: StopReason };

export interface Segment {
  emit(chunk: StreamChunk): void;
  resolve(end: SegmentEnd): void;
  reject(err: Error): void;
  completionTokens: number;
}

/** What a paused turn is waiting for. */
export interface HeldCalls {
  callIds: string[];
  conversationDigest: string;
}

type RunSegment = (opts: RunOptions, exchange: ToolExchange, emit: (chunk: StreamChunk) => void) => Promise<SegmentEnd>;

/** Whether this request mentions the held turn's calls at all: if so it either continues that turn or supersedes it. */
export function concernsHeld(held: HeldCalls, exchange: ToolExchange): boolean {
  return held.callIds.some((id) => exchange.lastToolCallIds.includes(id));
}

/** Whether this request is exactly the held conversation plus a result for every call. */
export function continuesHeld(held: HeldCalls, exchange: ToolExchange): boolean {
  const { resume, lastToolCallIds } = exchange;
  return (
    resume !== undefined &&
    resume.prefixDigest === held.conversationDigest &&
    lastToolCallIds.length === held.callIds.length &&
    held.callIds.every((id) => resume.results.has(id))
  );
}

/** A finished conversation: the digest of its last request, and the reply that got. */
export interface FinishedConversation {
  conversationDigest: string;
  reply: string;
}

/** Whether this request is exactly the finished conversation plus new user messages. Clients may trim the reply before sending it back. */
export function continuesFinished(finished: FinishedConversation, { followUp }: ToolExchange): boolean {
  return followUp !== undefined && followUp.prefixDigest === finished.conversationDigest && followUp.reply.trim() === finished.reply.trim();
}

/** Calls the wrapper answers itself instead of passing them to the client. */
export interface CallGuards {
  /**
   * After a replay that ends in tool results: those results, by call. The
   * model sometimes repeats such a call straight away instead of using the
   * result in front of it (verified live, 3 of 8 on haiku), and running a
   * command twice isn't harmless, so the first message's repeats are
   * answered from here. Later ones are taken as deliberate.
   */
  replayed: Map<string, string>;
  /**
   * The wrapper's own working directory as it would appear in a call's JSON,
   * unless the client itself mentioned it. A call using it is certainly a
   * mistake (see LOCATION_NOTE), so it's sent back to the model, not the client.
   */
  foreignDir?: string;
}

export function foreignDirFor(opts: RunOptions): string | undefined {
  if (opts.systemPrompt.includes(opts.workdir) || opts.transcript.includes(opts.workdir)) return undefined;
  return JSON.stringify(opts.workdir).slice(1, -1);
}

/** The answer to a call that must not reach the client, or undefined if it should. */
export function guardedAnswer(call: ToolCall, guards: CallGuards): string | undefined {
  if (guards.foreignDir && call.arguments.includes(guards.foreignDir)) {
    return `Not run: ${guards.foreignDir} is not on the user's machine. Call the tool again with the working directory given in your instructions, or leave the directory out.`;
  }
  return guards.replayed.get(callKey(call.name, call.arguments));
}

/** A client's tool name made safe for a CLI: kept if it already is, otherwise cleaned up and made unique with a hash. */
export function exposedToolName(name: string, maxLength: number): string {
  if (/^[a-zA-Z0-9_-]+$/.test(name) && name.length <= maxLength) return name;
  const hash = crypto.createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `${name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, maxLength - 9)}_${hash}`;
}

export async function* streamSegment(run: RunSegment, opts: RunOptions, exchange: ToolExchange): AsyncIterable<StreamChunk> {
  const queue = new AsyncEventQueue<StreamChunk>();
  queue.push({ kind: "role" });
  run(opts, exchange, (chunk) => queue.push(chunk))
    .then(
      (end) => queue.push({ kind: "done", ...end }),
      (err) => queue.push({ kind: "error", message: err instanceof Error ? err.message : String(err) })
    )
    .finally(() => queue.end());
  yield* queue;
}

export async function collectSegment(run: RunSegment, opts: RunOptions, exchange: ToolExchange): Promise<RunResult> {
  let text = "";
  let reasoningText = "";
  let toolCalls: ToolCall[] | undefined;
  const end = await run(opts, exchange, (chunk) => {
    if (chunk.kind === "delta") text += chunk.text;
    else if (chunk.kind === "reasoning") reasoningText += chunk.text;
    else if (chunk.kind === "tool_calls") toolCalls = chunk.calls;
  });
  return { text, reasoningText: reasoningText || undefined, toolCalls, ...end };
}
