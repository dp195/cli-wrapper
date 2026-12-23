import { callKey, type ClientTool, type ToolCall, type ToolExchange } from "../clientTools.js";
import { CliExecutionError } from "../errors.js";
import type { RunOptions, StreamChunk, Usage } from "../providers/types.js";
import {
  AGENT_MESSAGE_SEPARATOR,
  buildTurnInput,
  raceWithTimeoutAndAbort,
  releaseDaemon,
  respond,
  retainDaemon,
  send,
  startEphemeralTurn,
  type Daemon,
  type JsonRpcMessage,
} from "./codexAppServer.js";
import { codexIsolationConfig } from "./codexIsolation.js";
import {
  KEEP_MS,
  TOOL_HOLD_MS,
  collectSegment,
  concernsHeld,
  continuesFinished,
  continuesHeld,
  exposedToolName,
  foreignDirFor,
  guardedAnswer,
  streamSegment,
  type CallGuards,
  type FinishedConversation,
  type HeldCalls,
  type Segment,
  type SegmentEnd,
} from "./toolSegments.js";

// --- codex turns that call the client's tools ------------------------------
//
// The codex counterpart of claudeToolTurns.ts, with the same contract: the
// request ends with `tool_calls` while the turn stays blocked, and the
// client's next request either resumes it or replays the history. Instead of
// an MCP server, the app-server takes the tools directly (`dynamicTools`)
// and sends us an `item/tool/call` request per call, which we leave
// unanswered until the client's result arrives.

/**
 * Keeps the client's tools apart from codex's own. Coding agents offer some
 * under the very same names, notably `apply_patch`.
 */
const NAMESPACE = "client";
const MAX_TOOL_NAME = 48;

/**
 * How a client tool looks inside codex's own script tool. Some clients offer
 * a script tool too (opencode's `execute`), and the model mixes the two up,
 * writing this name in a script the client runs, where it doesn't exist
 * (verified live, 14 of 30 on gpt-6-luna; asking it not to made no difference).
 */
const MISPLACED_NAME = `tools.${NAMESPACE}__`;

/**
 * Nothing in the protocol says "that was the last call of this step", but
 * parallel calls arrive within a few ms of each other. A call that comes
 * later than this isn't lost: it goes out with the next response.
 */
const CALLS_SETTLED_MS = 250;

interface PendingCall {
  rpcId: number;
  call: ToolCall;
}

interface Turn extends CallGuards {
  daemon: Daemon;
  threadId: string;
  turnId: string;
  /** Everything that decides how the thread was set up; a request that differs can't resume it. */
  key: string;
  /** The client's own tool names, by the name codex knows them under. */
  clientNames: Map<string, string>;
  segment: Segment | null;
  /** Calls codex is waiting on, by id. */
  pending: Map<string, PendingCall>;
  settle?: NodeJS.Timeout;
  /** Calls sent back once over MISPLACED_NAME. Repeated unchanged, they're meant as written. */
  sentBack: Set<string>;
  /** Output that arrived while paused, for the next segment. */
  backlog: StreamChunk[];
  promptTokens: number;
  cachedPromptTokens: number;
  lastMessageId?: string;
  wroteText: boolean;
  conversationDigest: string;
  held?: HeldCalls & { timer: NodeJS.Timeout };
}

const heldTurns = new Set<Turn>();

/** A finished turn whose thread is kept, so the next user message can continue it. */
interface KeptThread extends FinishedConversation {
  turn: Turn;
  timer: NodeJS.Timeout;
}

/** Only a thread in a shared daemon, not a process as with claude, so there's room for more. */
const MAX_KEPT = 20;

/** Oldest first. */
const keptThreads = new Set<KeptThread>();

function unkeep(kept: KeptThread): Turn {
  clearTimeout(kept.timer);
  keptThreads.delete(kept);
  return kept.turn;
}

/** Tells codex we're done with a kept thread, so it can unload it. */
function forget(kept: KeptThread): void {
  const { daemon, threadId } = unkeep(kept);
  if (daemon.alive) send(daemon, "thread/unsubscribe", { threadId }).catch(() => {});
}

function keep(turn: Turn, reply: string): void {
  const kept: KeptThread = { turn, reply, conversationDigest: turn.conversationDigest, timer: setTimeout(() => forget(kept), KEEP_MS) };
  keptThreads.add(kept);
  while (keptThreads.size > MAX_KEPT) forget([...keptThreads][0]);
}

function keyOf(opts: RunOptions, tools: ClientTool[]): string {
  return JSON.stringify([opts.cliModel, opts.reasoningEffort, opts.enableWebSearch, tools]);
}

function unhold(turn: Turn): void {
  if (turn.held) clearTimeout(turn.held.timer);
  turn.held = undefined;
  heldTurns.delete(turn);
}

/** Lets go of the daemon. The thread is ephemeral, so there's nothing else to clean up. */
function finish(turn: Turn): void {
  clearTimeout(turn.settle);
  turn.daemon.turnHandlers.delete(turn.threadId);
  releaseDaemon(turn.daemon);
}

/** Drops a paused turn. Only its own thread is affected, not the shared daemon. */
function discard(turn: Turn): void {
  unhold(turn);
  finish(turn);
  if (turn.daemon.alive) send(turn.daemon, "turn/interrupt", { threadId: turn.threadId, turnId: turn.turnId }).catch(() => {});
}

function usageOf(turn: Turn, segment: Segment): Usage {
  return { promptTokens: turn.promptTokens, cachedPromptTokens: turn.cachedPromptTokens, completionTokens: segment.completionTokens, totalTokens: turn.promptTokens + segment.completionTokens };
}

function emit(turn: Turn, chunk: StreamChunk): void {
  if (turn.segment) turn.segment.emit(chunk);
  else turn.backlog.push(chunk);
}

function answer(turn: Turn, id: string, text: string): void {
  const pending = turn.pending.get(id);
  if (!pending) return;
  turn.pending.delete(id);
  respond(turn.daemon, pending.rpcId, { result: { contentItems: [{ type: "inputText", text }], success: true } });
}

/** (Re)starts the wait after which the calls collected so far go to the client. */
function holdOnceSettled(turn: Turn): void {
  clearTimeout(turn.settle);
  turn.settle = setTimeout(() => {
    const { segment } = turn;
    if (!segment || turn.pending.size === 0) return;
    turn.replayed = new Map();
    const calls = [...turn.pending.values()].map((p) => p.call);
    turn.segment = null;
    turn.held = {
      callIds: calls.map((c) => c.id),
      conversationDigest: turn.conversationDigest,
      timer: setTimeout(() => discard(turn), TOOL_HOLD_MS),
    };
    heldTurns.add(turn);
    segment.emit({ kind: "tool_calls", calls });
    segment.resolve({ usage: usageOf(turn, segment), stopReason: "tool_calls" });
  }, CALLS_SETTLED_MS);
}

function onRequest(turn: Turn, msg: JsonRpcMessage): boolean {
  const { params } = msg;
  const name = params?.namespace === NAMESPACE ? turn.clientNames.get(params.tool) : undefined;
  if (msg.method !== "item/tool/call" || name === undefined) return false;
  const call: ToolCall = { id: params.callId, name, arguments: JSON.stringify(params.arguments ?? {}) };
  turn.pending.set(call.id, { rpcId: msg.id!, call });
  const key = callKey(call.name, call.arguments);
  let known = guardedAnswer(call, turn);
  if (known === undefined && call.arguments.includes(MISPLACED_NAME) && !turn.sentBack.has(key)) {
    turn.sentBack.add(key);
    known = `Not run: names starting with "${MISPLACED_NAME}" exist only in your own functions.exec script, not in an argument to "${name}". Call those tools directly from functions.exec instead. If you did mean that text literally, repeat this call unchanged.`;
  }
  if (known !== undefined) {
    answer(turn, call.id, known);
    turn.replayed.delete(key); // a second repeat is deliberate
  } else holdOnceSettled(turn);
  return true;
}

function onNotif(turn: Turn, { method, params }: JsonRpcMessage): void {
  switch (method) {
    case "item/agentMessage/delta": {
      if (!params.delta) return;
      const separate = turn.wroteText && params.itemId !== turn.lastMessageId;
      turn.lastMessageId = params.itemId;
      turn.wroteText = true;
      emit(turn, { kind: "delta", text: separate ? AGENT_MESSAGE_SEPARATOR + params.delta : params.delta });
      return;
    }
    case "item/reasoning/summaryTextDelta":
      if (params.delta) emit(turn, { kind: "reasoning", text: params.delta });
      return;
    // Not thread/tokenUsage/updated, which only comes once a step's tool
    // calls have been answered: too late for the response that carries them.
    case "rawResponse/completed": {
      const { usage } = params;
      if (!usage) return;
      turn.promptTokens = usage.inputTokens ?? 0; // latest, not a sum: every step re-reads the same context
      turn.cachedPromptTokens = usage.cachedInputTokens ?? 0;
      if (turn.segment) turn.segment.completionTokens += usage.outputTokens ?? 0;
      return;
    }
    case "turn/completed": {
      const { segment } = turn;
      turn.segment = null;
      // Finished without the results we're holding out for, so it no longer
      // matches what the client believes. Its next request is a replay.
      if (!segment) {
        if (turn.held) discard(turn);
        return;
      }
      if (params.turn.status === "completed") segment.resolve({ usage: usageOf(turn, segment), stopReason: "stop" });
      else segment.reject(new CliExecutionError(params.turn.error?.message ?? `codex turn ended as "${params.turn.status}"`));
      return;
    }
  }
}

type TurnState = Omit<Turn, "daemon" | "threadId" | "turnId" | "key" | "clientNames">;

function freshTurnState(opts: RunOptions, exchange: ToolExchange, segment: Segment): TurnState {
  return {
    segment,
    pending: new Map(),
    sentBack: new Set(),
    backlog: [],
    promptTokens: 0,
    cachedPromptTokens: 0,
    wroteText: false,
    conversationDigest: exchange.conversationDigest,
    replayed: exchange.resume?.byCall ?? new Map(),
    foreignDir: foreignDirFor(opts),
  };
}

function attachHandlers(turn: Turn): void {
  turn.daemon.turnHandlers.set(turn.threadId, {
    onNotif: (msg) => onNotif(turn, msg),
    onRequest: (msg) => onRequest(turn, msg),
    onDaemonDied: (reason) => {
      clearTimeout(turn.settle);
      if (turn.held) discard(turn);
      if (!turn.turnId) return; // still starting: that call fails by itself, and may be followed by a replay
      turn.segment?.reject(new CliExecutionError(reason));
      turn.segment = null;
    },
  });
}

/** Starts a new turn on the thread that already holds this conversation, sending only the new messages. Undefined if there is none. */
async function continueKept(opts: RunOptions, exchange: ToolExchange, imagePaths: string[], key: string, segment: Segment): Promise<Turn | undefined> {
  const kept = [...keptThreads].find((k) => k.turn.daemon.alive && k.turn.key === key && continuesFinished(k, exchange));
  if (!kept) return undefined;
  const { daemon, threadId, clientNames } = unkeep(kept);
  const segments = exchange.followUp!.segments();
  const newImages = segments.filter((s) => s.type === "attachment").length;
  const input = buildTurnInput({ ...opts, systemPrompt: "", segments }, newImages > 0 ? imagePaths.slice(-newImages) : []);
  if (exchange.toolChoiceNote) input.push({ type: "text", text: exchange.toolChoiceNote });
  const turn: Turn = { daemon, threadId, turnId: "", key, clientNames, ...freshTurnState(opts, exchange, segment) };
  retainDaemon(daemon);
  attachHandlers(turn);
  try {
    const started = await send(daemon, "turn/start", { threadId, input, ...(opts.reasoningEffort ? { effort: opts.reasoningEffort, summary: "detailed" } : {}) });
    turn.turnId = started.turn.id;
    return turn;
  } catch {
    finish(turn); // codex no longer has the thread, or its daemon died: replay instead
    return undefined;
  }
}

/** Finds the paused turn this request continues, or discards the one it supersedes. */
function takeHeldTurn(exchange: ToolExchange, key: string): Turn | undefined {
  const turn = [...heldTurns].find((t) => concernsHeld(t.held!, exchange));
  if (!turn) return undefined;
  if (turn.key === key && continuesHeld(turn.held!, exchange)) {
    unhold(turn);
    return turn;
  }
  discard(turn);
  return undefined;
}

function threadParams(opts: RunOptions, exchange: ToolExchange, exposed: Array<[string, ClientTool]>): Record<string, unknown> {
  const config = codexIsolationConfig(opts.enableWebSearch);
  const notes = [
    `The user's tools are in the "${NAMESPACE}" namespace; the instructions above and earlier messages may use their names without it. ` +
      "They run on the user's machine and are the only way to reach the user's files: codex's own apply_patch tool has no access to them.",
    ...(exchange.toolChoiceNote ? [exchange.toolChoiceNote] : []),
  ];
  return {
    // A real instruction channel. Folded into the user message, as the
    // plain path does, the model took the project folder in it for quoted
    // text and used the wrapper's own instead (verified live).
    developerInstructions: [opts.systemPrompt, ...notes].filter((s) => s.trim() !== "").join("\n\n"),
    dynamicTools: [
      {
        type: "namespace",
        name: NAMESPACE,
        description: "The user's tools",
        tools: exposed.map(([name, tool]) => ({ type: "function", name, description: tool.description, inputSchema: tool.parameters })),
      },
    ],
    // No environment means nothing on this host: codex stops telling the
    // model about the wrapper's own folder, and its apply_patch can't run.
    environments: [],
    experimentalRawEvents: true, // for rawResponse/completed
    config: {
      ...config,
      features: {
        ...(config.features as object),
        shell_tool: false,
        unified_exec: false,
        view_image: false,
        sleep_tool: false,
        // Models call tools from a script codex runs. By default codex stops
        // waiting for it after 30s and the model starts polling, spending
        // tokens the whole time the user is looking at an approval prompt.
        code_mode: { default_exec_yield_time_ms: TOOL_HOLD_MS + 60_000 },
      },
    },
  };
}

async function runSegment(opts: RunOptions, exchange: ToolExchange, imagePaths: string[], emitChunk: (chunk: StreamChunk) => void): Promise<SegmentEnd> {
  const key = keyOf(opts, exchange.tools);
  let reply = "";
  let resolve!: (end: SegmentEnd) => void;
  let reject!: (err: Error) => void;
  const ended = new Promise<SegmentEnd>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  ended.catch(() => {}); // the daemon may die before anything awaits this
  const emitAndRecord = (chunk: StreamChunk) => {
    if (chunk.kind === "delta") reply += chunk.text;
    emitChunk(chunk);
  };
  const segment: Segment = { emit: emitAndRecord, resolve, reject, completionTokens: 0 };

  let turn = takeHeldTurn(exchange, key);
  const resumed = turn !== undefined;
  turn ??= await continueKept(opts, exchange, imagePaths, key, segment);
  if (turn && resumed) {
    turn.segment = segment;
    turn.wroteText = false; // each response's text stands alone
    turn.conversationDigest = exchange.conversationDigest;
    for (const chunk of turn.backlog.splice(0)) segment.emit(chunk);
    for (const [id, text] of exchange.resume!.results) answer(turn, id, text);
    // Calls that came in while paused are the client's to run now.
    if (turn.pending.size > 0) holdOnceSettled(turn);
  } else if (!turn) {
    const exposed = exchange.tools.map((tool): [string, ClientTool] => [exposedToolName(tool.name, MAX_TOOL_NAME), tool]);
    // The system prompt travels as developerInstructions instead.
    let started: Turn | undefined;
    const { turnId } = await startEphemeralTurn({ ...opts, systemPrompt: "" }, imagePaths, threadParams(opts, exchange, exposed), (daemon, threadId) => {
      started = {
        daemon,
        threadId,
        turnId: "",
        key,
        clientNames: new Map(exposed.map(([name, tool]) => [name, tool.name])),
        ...freshTurnState(opts, exchange, segment),
      };
      attachHandlers(started);
    });
    turn = started!;
    turn.turnId = turnId;
  }

  let paused = false;
  let completed = false;
  try {
    const end = await raceWithTimeoutAndAbort(ended, turn.daemon, turn.threadId, turn.turnId, opts);
    paused = end.stopReason === "tool_calls";
    completed = end.stopReason === "stop";
    if (!paused) turn.daemon.turnsServed++;
    return end;
  } finally {
    if (!paused) {
      turn.segment = null;
      finish(turn);
      if (completed && reply.trim() !== "" && turn.daemon.alive) keep(turn, reply);
    }
  }
}

export const runCodexToolStreaming = (opts: RunOptions, exchange: ToolExchange, imagePaths: string[]) =>
  streamSegment((o, e, emitChunk) => runSegment(o, e, imagePaths, emitChunk), opts, exchange);

export const runCodexToolNonStreaming = (opts: RunOptions, exchange: ToolExchange, imagePaths: string[]) =>
  collectSegment((o, e, emitChunk) => runSegment(o, e, imagePaths, emitChunk), opts, exchange);
