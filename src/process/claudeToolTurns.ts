import type { ToolCall, ToolExchange } from "../clientTools.js";
import { CliExecutionError } from "../errors.js";
import type { RunOptions, StreamChunk, Usage } from "../providers/types.js";
import {
  acquireWorker,
  buildTurnContent,
  clearConversation,
  finishWorker,
  mapStopReason,
  poolKeyFor,
  raceWithTimeoutAndAbort,
  reclaimSlots,
  retireGracefully,
  sendUserTurn,
  setHeldTurnReclaimer,
  spawnArgsFrom,
  type Worker,
} from "./claudePool.js";
import { LOCATION_NOTE, ensureToolBridgeListening, type ToolBridge } from "./toolBridge.js";
import {
  KEEP_MS,
  TOOL_HOLD_MS,
  collectSegment,
  concernsHeld,
  continuesFinished,
  continuesHeld,
  foreignDirFor,
  guardedAnswer,
  streamSegment,
  type CallGuards,
  type FinishedConversation,
  type HeldCalls,
  type Segment,
  type SegmentEnd,
} from "./toolSegments.js";

// --- claude turns that call the client's tools -----------------------------
//
// One claude turn spans several HTTP requests here. When the model calls
// client tools, the request that was streaming ends with `tool_calls` while
// the claude process stays blocked on the MCP calls (see toolBridge.ts). The
// client's next request carries the results; if it verifiably continues the
// same conversation, the results are delivered and the same process carries
// on with its prompt cache intact. In every other case (expired, server
// restarted, history edited, user message added) the paused process is
// killed and the full history is replayed as text on a clean worker, so
// losing a paused turn only ever costs time.
//
// Once a turn is over its process is kept for a while too, so that the next
// user message can continue the conversation instead of replaying it.

/** Each kept process holds ~300MB, and every subagent a coding agent runs ends as one more finished conversation. */
const MAX_KEPT = 5;

/** claude lists the tools within about a second of starting; much longer means it never connected. */
const TOOLS_READY_MS = 30_000;

interface Turn extends CallGuards {
  worker: Worker;
  bridge: ToolBridge;
  segment: Segment | null;
  /** Client calls in the assistant message currently streaming, by content-block index. */
  calls: Map<number, ToolCall>;
  /** Calls claude answered itself (e.g. failed its own validation) and so never waits on us for. */
  selfAnswered: Set<string>;
  promptTokens: number;
  cachedPromptTokens: number;
  messageStopReason: string | null;
  /** Set while paused. */
  held?: HeldCalls & { timer: NodeJS.Timeout };
  conversationDigest: string;
}

/**
 * A process whose turn is over, kept with its conversation intact so the
 * next user message can be sent on its own. A replay is one new block of
 * text and gets nothing from the prompt cache; this reads nearly all of it.
 */
interface KeptConversation extends FinishedConversation {
  worker: Worker;
  timer: NodeJS.Timeout;
}

/** Oldest first. */
const keptConversations = new Set<KeptConversation>();

function unkeep(kept: KeptConversation): Worker {
  clearTimeout(kept.timer);
  keptConversations.delete(kept);
  return kept.worker;
}

function keep(worker: Worker, conversationDigest: string, reply: string): void {
  const kept: KeptConversation = { worker, conversationDigest, reply, timer: setTimeout(() => retireGracefully(unkeep(kept)), KEEP_MS) };
  keptConversations.add(kept);
  worker.child.once("close", () => unkeep(kept));
  // The pool clears a conversation before reusing its process, so the
  // overflow can go straight back there.
  while (keptConversations.size > MAX_KEPT) finishWorker(unkeep([...keptConversations][0]));
  reclaimSlots(); // a queued request may have been waiting for something reclaimable
}

/** The process already holding this request's conversation up to its new user messages, if there is one. */
function takeKept(exchange: ToolExchange, workerKey: string): Worker | undefined {
  const kept = [...keptConversations].find((k) => k.worker.alive && k.worker.key === workerKey && continuesFinished(k, exchange));
  return kept && unkeep(kept);
}

/** Paused turns in the order they paused. */
const heldTurns = new Set<Turn>();

function unhold(turn: Turn): void {
  if (turn.held) clearTimeout(turn.held.timer);
  turn.held = undefined;
  heldTurns.delete(turn);
}

/** Drops a paused turn. Its process is mid-turn, so it can't go back in the pool. */
function discard(turn: Turn): void {
  unhold(turn);
  turn.worker.broken = true;
  finishWorker(turn.worker);
}

setHeldTurnReclaimer(() => {
  const kept = [...keptConversations].find((k) => k.worker.alive);
  if (kept) {
    retireGracefully(unkeep(kept));
    return true;
  }
  const [oldest] = heldTurns;
  if (!oldest) return false;
  discard(oldest);
  return true;
});

function hold(turn: Turn, calls: ToolCall[]): void {
  const segment = turn.segment!;
  turn.segment = null;
  turn.held = {
    callIds: calls.map((c) => c.id),
    conversationDigest: turn.conversationDigest,
    timer: setTimeout(() => discard(turn), TOOL_HOLD_MS),
  };
  heldTurns.add(turn);
  segment.emit({ kind: "tool_calls", calls });
  segment.resolve({ usage: usageOf(turn, segment), stopReason: "tool_calls" });
  reclaimSlots(); // a queued request may have been waiting for something reclaimable
}

function usageOf(turn: Turn, segment: Segment): Usage {
  return { promptTokens: turn.promptTokens, cachedPromptTokens: turn.cachedPromptTokens, completionTokens: segment.completionTokens, totalTokens: turn.promptTokens + segment.completionTokens };
}

function onStreamEvent(turn: Turn, evt: any): void {
  const { segment } = turn;
  if (!segment) return;
  switch (evt?.type) {
    case "message_start":
      turn.calls.clear();
      turn.messageStopReason = null;
      return;
    case "content_block_start": {
      const block = evt.content_block;
      const name = block?.type === "tool_use" ? turn.bridge.clientName(block.name) : undefined;
      if (name !== undefined) turn.calls.set(evt.index, { id: block.id, name, arguments: "" });
      return;
    }
    case "content_block_delta": {
      const { delta } = evt;
      if (delta?.type === "text_delta" && delta.text) segment.emit({ kind: "delta", text: delta.text });
      else if (delta?.type === "thinking_delta" && delta.thinking) segment.emit({ kind: "reasoning", text: delta.thinking });
      else if (delta?.type === "input_json_delta") {
        const call = turn.calls.get(evt.index);
        if (call) call.arguments += delta.partial_json ?? "";
      }
      return;
    }
    case "message_delta": {
      turn.messageStopReason = evt.delta?.stop_reason ?? null;
      const u = evt.usage ?? {};
      // The whole context, cached or not: clients like opencode decide when
      // to compact from this number. Latest message, not a sum, since every
      // message in a turn re-reads the same context.
      turn.promptTokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      turn.cachedPromptTokens = u.cache_read_input_tokens ?? 0;
      segment.completionTokens += u.output_tokens ?? 0;
      return;
    }
    case "message_stop": {
      if (turn.messageStopReason !== "tool_use") return;
      const calls = [...turn.calls.values()].filter((c) => {
        if (turn.selfAnswered.has(c.id)) return false;
        const known = guardedAnswer(c, turn);
        if (known === undefined) return true;
        turn.bridge.deliver(c.id, known);
        return false;
      });
      turn.replayed = new Map();
      // None left means claude is handling this step itself (web search, or
      // a call it rejected), or already has every answer, and will carry on.
      if (calls.length > 0) hold(turn, calls.map((c) => ({ ...c, arguments: c.arguments || "{}" })));
      return;
    }
  }
}

function attachHandlers(turn: Turn): void {
  turn.worker.currentTurn = {
    onEvent(evt) {
      if (evt.type === "stream_event") {
        onStreamEvent(turn, evt.event);
      } else if (evt.type === "user" && Array.isArray(evt.message?.content)) {
        for (const block of evt.message.content) {
          if (block?.type !== "tool_result" || turn.bridge.wasDelivered(block.tool_use_id)) continue;
          turn.selfAnswered.add(block.tool_use_id);
          // Already told the client to run this one: claude has moved on
          // without its answer, so this process no longer matches what the
          // client believes. Replay from the client's history instead.
          if (turn.held?.callIds.includes(block.tool_use_id)) {
            discard(turn);
            return;
          }
        }
      } else if (evt.type === "result") {
        turn.worker.currentTurn = null;
        turn.worker.usesRemaining--;
        const { segment } = turn;
        turn.segment = null;
        if (!segment) discard(turn);
        else if (evt.is_error) segment.reject(new CliExecutionError(evt.result || "claude reported an error"));
        else segment.resolve({ usage: usageOf(turn, segment), stopReason: mapStopReason(evt.stop_reason, false) });
      }
    },
    onExit(code, signal) {
      turn.worker.currentTurn = null;
      turn.worker.broken = true;
      unhold(turn);
      turn.segment?.reject(new CliExecutionError(`claude exited unexpectedly (code ${code}, signal ${signal}): ${turn.worker.stderrTail || "(no stderr output)"}`));
      turn.segment = null;
    },
  };
}

/** Finds the paused turn this request continues, or discards the one it supersedes. */
function takeHeldTurn(exchange: ToolExchange, workerKey: string): Turn | undefined {
  const turn = [...heldTurns].find((t) => concernsHeld(t.held!, exchange));
  if (!turn) return undefined;
  if (turn.worker.key === workerKey && continuesHeld(turn.held!, exchange)) {
    unhold(turn);
    return turn;
  }
  discard(turn);
  return undefined;
}

function newTurn(worker: Worker, exchange: ToolExchange): Turn {
  return {
    worker,
    bridge: worker.bridge!,
    segment: null,
    calls: new Map(),
    selfAnswered: new Set(),
    replayed: exchange.resume?.byCall ?? new Map(),
    promptTokens: 0,
    cachedPromptTokens: 0,
    messageStopReason: null,
    conversationDigest: exchange.conversationDigest,
  };
}

async function startTurn(opts: RunOptions, exchange: ToolExchange): Promise<Turn> {
  await ensureToolBridgeListening();
  const worker = await acquireWorker(spawnArgsFrom(opts), opts.workdir, opts);
  try {
    const bridge = worker.bridge!;
    await clearConversation(worker, opts);
    bridge.reset();
    await raceWithTimeoutAndAbort(bridge.ready, worker, { ...opts, timeoutMs: Math.min(opts.timeoutMs, TOOLS_READY_MS) });
    return newTurn(worker, exchange);
  } catch (err) {
    worker.broken = true;
    finishWorker(worker);
    throw err;
  }
}

async function runSegment(opts: RunOptions, exchange: ToolExchange, emit: (chunk: StreamChunk) => void): Promise<SegmentEnd> {
  const workerKey = poolKeyFor(spawnArgsFrom(opts));
  const resumed = takeHeldTurn(exchange, workerKey);
  const kept = resumed ? undefined : takeKept(exchange, workerKey);
  const turn = resumed ?? (kept ? newTurn(kept, exchange) : await startTurn(opts, exchange));
  turn.conversationDigest = exchange.conversationDigest;
  turn.foreignDir = foreignDirFor(opts);

  let reply = "";
  const ended = new Promise<SegmentEnd>((resolve, reject) => {
    const emitAndRecord = (chunk: StreamChunk) => {
      if (chunk.kind === "delta") reply += chunk.text;
      emit(chunk);
    };
    turn.segment = { emit: emitAndRecord, resolve, reject, completionTokens: 0 };
  });
  if (resumed) {
    for (const [id, text] of exchange.resume!.results) turn.bridge.deliver(id, text);
  } else {
    attachHandlers(turn);
    const content = buildTurnContent(kept ? { ...opts, systemPrompt: "", segments: exchange.followUp!.segments() } : opts);
    if (!kept) content.unshift({ type: "text", text: turn.bridge.preamble() });
    if (exchange.toolChoiceNote) content.push({ type: "text", text: exchange.toolChoiceNote });
    content.push({ type: "text", text: LOCATION_NOTE });
    sendUserTurn(turn.worker, content);
  }

  let inUse = false;
  try {
    const end = await raceWithTimeoutAndAbort(ended, turn.worker, opts);
    if (end.stopReason === "tool_calls") {
      inUse = true;
    } else if (end.stopReason === "stop" && reply.trim() !== "" && turn.worker.alive) {
      inUse = true;
      keep(turn.worker, exchange.conversationDigest, reply);
    }
    return end;
  } finally {
    if (!inUse) finishWorker(turn.worker);
  }
}

export const runToolStreaming = (opts: RunOptions, exchange: ToolExchange) => streamSegment(runSegment, opts, exchange);
export const runToolNonStreaming = (opts: RunOptions, exchange: ToolExchange) => collectSegment(runSegment, opts, exchange);
