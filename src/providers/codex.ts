import { spawnManaged, timeoutErrorFor } from "../process/run.js";
import { codexProxyBypassEnv } from "../process/codexProxyBypass.js";
import { codexIsolationArgs } from "../process/codexIsolation.js";
import { runAppServerNonStreaming, runAppServerStreaming } from "../process/codexAppServer.js";
import { runCodexToolNonStreaming, runCodexToolStreaming } from "../process/codexToolTurns.js";
import { writeImagesToTempDir } from "../attachments.js";
import { CliExecutionError } from "../errors.js";
import { getSettings } from "../config.js";
import type { CliProvider, RunOptions, RunResult, StreamChunk, Usage } from "./types.js";

const CMD = "codex";

/**
 * Newer codex models (verified live: gpt-5.6-sol on codex-cli 0.157.0 with
 * web search on) can emit more than one agent_message per turn — a short
 * preamble ("I'll verify this against ..."), then a tool call, then the
 * real answer. Every message is kept, joined with this, rather than keeping
 * only the last one: streaming can't know which message is final until the
 * turn ends (exec's JSONL carries no phase marker), and non-streaming
 * matches it so the two modes never disagree. Same separator
 * process/codexAppServer.ts uses. See AGENTS.md's "Multiple agent messages
 * per turn".
 */
const AGENT_MESSAGE_SEPARATOR = "\n\n";

function buildPrompt(opts: RunOptions, imageCount: number): string {
  // codex has no system-prompt flag, so prepend a labeled block instead.
  const parts: string[] = [];
  if (opts.systemPrompt.trim() !== "") {
    parts.push(`System: ${opts.systemPrompt}`);
  }
  parts.push(opts.transcript);
  // `--image` attaches images out-of-band, not at their position in the
  // prompt — the transcript's "[Image N: ...]" labels are the only link
  // between the two, so say how they line up.
  if (imageCount > 0) {
    parts.push(`(The ${imageCount === 1 ? "image is" : `${imageCount} images are`} attached to this message, in the same order as the [Image N] labels above.)`);
  }
  parts.push("Assistant:");
  return parts.join("\n\n");
}

function args(opts: RunOptions, imagePaths: string[]): string[] {
  const argv = [
    "exec",
    buildPrompt(opts, imagePaths.length),
    "--json",
    "--sandbox",
    "read-only",
    "--skip-git-repo-check",
    "--ephemeral",
    // Turns off the operator's ~/.codex plugins/skills/MCP servers/apps, the
    // project AGENTS.md auto-discovery, and codex's own default-on extras
    // (including its default web tool) — see process/codexIsolation.ts. Also
    // where enableWebSearch is applied, as codex's `web_search` mode.
    ...codexIsolationArgs(opts.enableWebSearch),
    // model_reasoning_summary/show_raw_agent_reasoning gate whether codex
    // emits any "reasoning" item at all — verified live that any one or two
    // of these three overrides alone produces nothing, all three together
    // are required. Bundled with reasoningEffort (rather than always-on) so
    // a plain request that never asks for reasoning doesn't pay for the
    // extra reasoning-summary generation/latency by default.
    ...(opts.reasoningEffort
      ? ["-c", `model_reasoning_effort=${opts.reasoningEffort}`, "-c", "model_reasoning_summary=detailed", "-c", "show_raw_agent_reasoning=true"]
      : []),
    // One `--image` per file, not one `--image a b c`: the flag is variadic,
    // so this keeps each value unambiguous. Always our own temp paths (see
    // attachments.ts's writeImagesToTempDir), never client-supplied ones.
    ...imagePaths.flatMap((p) => ["--image", p]),
    "-m",
    opts.cliModel,
    "-C",
    opts.workdir,
  ];
  if (opts.extraFlags) {
    argv.push(...opts.extraFlags);
  }
  return argv;
}

function usageFrom(raw: { input_tokens?: number; output_tokens?: number } | undefined): Usage {
  const promptTokens = raw?.input_tokens ?? 0;
  const completionTokens = raw?.output_tokens ?? 0;
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}

/**
 * Shared JSONL consumption loop. codex uses the identical argv for streaming
 * and non-streaming (no per-mode flag exists) — only how the caller consumes
 * agent_message events differs, so both entry points funnel through this.
 */
async function* consume(opts: RunOptions, imagePaths: string[]): AsyncIterable<
  | { type: "message"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "usage"; usage: Usage }
  | { type: "warning"; message: string }
> {
  const managed = spawnManaged(CMD, args(opts, imagePaths), {
    cwd: opts.workdir,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    env: codexProxyBypassEnv(),
  });

  for await (const line of managed.stdout) {
    if (!line.trim()) continue;
    let evt: any;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }

    if (evt.type === "item.completed" && evt.item?.type === "agent_message") {
      yield { type: "message", text: evt.item.text ?? "" };
    } else if (evt.type === "item.completed" && evt.item?.type === "reasoning") {
      // A short summary, not raw chain-of-thought (codex/GPT-5 don't expose
      // that) — one item per reasoning "chunk" the model produces during the
      // turn, so a turn can yield several of these before its agent_message.
      yield { type: "reasoning", text: evt.item.text ?? "" };
    } else if (evt.type === "item.completed" && evt.item?.type === "error") {
      // Transient warnings (e.g. websocket->HTTPS transport fallback) can
      // appear even on a fully successful run — never treat as fatal alone.
      yield { type: "warning", message: evt.item.message ?? "unknown codex warning" };
    } else if (evt.type === "turn.completed") {
      yield { type: "usage", usage: usageFrom(evt.usage) };
    }
    // thread.started, turn.started: ignore.
  }

  const { code } = await managed.whenExited;
  if (managed.didTimeout()) {
    throw timeoutErrorFor(CMD, opts.timeoutMs);
  }
  if (code !== 0) {
    // Surfaced by callers only if no agent_message was ever seen — a non-zero
    // exit code alone (or non-empty stderr) is not treated as failure when a
    // message did arrive, matching verified codex behavior.
    throw new CliExecutionError(`codex exited with code ${code}: ${managed.stderrTail() || "(no stderr output)"}`);
  }
}

/**
 * Legacy path: spawns a fresh one-shot `codex exec` per request (this has
 * been the only codex behavior until WrapperSettings.codexUseWarmPool was
 * added — see process/codexAppServer.ts for the alternative and AGENTS.md's
 * "Warm codex app-server pool" section for why it's opt-in, not default).
 */
async function runExecNonStreaming(opts: RunOptions, imagePaths: string[]): Promise<RunResult> {
  let sawMessage = false;
  const messageParts: string[] = [];
  const reasoningParts: string[] = [];
  let usage: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let lastWarning: string | undefined;
  let exitError: unknown;

  try {
    for await (const evt of consume(opts, imagePaths)) {
      if (evt.type === "message") {
        sawMessage = true;
        if (evt.text) messageParts.push(evt.text);
      }
      else if (evt.type === "reasoning") reasoningParts.push(evt.text);
      else if (evt.type === "usage") usage = evt.usage;
      else if (evt.type === "warning") lastWarning = evt.message;
    }
  } catch (err) {
    exitError = err;
  }

  if (sawMessage) {
    return { text: messageParts.join(AGENT_MESSAGE_SEPARATOR), reasoningText: reasoningParts.length ? reasoningParts.join("\n\n") : undefined, usage, stopReason: "stop" };
  }
  if (exitError) throw exitError;
  throw new CliExecutionError(lastWarning ?? "codex produced no output");
}

async function* runExecStreaming(opts: RunOptions, imagePaths: string[]): AsyncIterable<StreamChunk> {
  let sawMessage = false;
  let emittedText = false;
  let usage: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let lastWarning: string | undefined;
  let roleSent = false;

  try {
    for await (const evt of consume(opts, imagePaths)) {
      if (evt.type === "message") {
        if (!roleSent) {
          roleSent = true;
          yield { kind: "role" };
        }
        sawMessage = true;
        if (!evt.text) continue;
        // No token-level deltas from codex — emit the whole message as one
        // chunk, separated from any earlier message in this turn.
        yield { kind: "delta", text: emittedText ? AGENT_MESSAGE_SEPARATOR + evt.text : evt.text };
        emittedText = true;
      } else if (evt.type === "reasoning") {
        if (!evt.text) continue; // defensive: skip an empty summary chunk, same as claudePool.ts
        if (!roleSent) {
          roleSent = true;
          yield { kind: "role" };
        }
        // Same "whole chunk, no token deltas" situation as agent_message.
        yield { kind: "reasoning", text: evt.text };
      } else if (evt.type === "usage") {
        usage = evt.usage;
      } else if (evt.type === "warning") {
        lastWarning = evt.message;
      }
    }
  } catch (err) {
    yield { kind: "error", message: err instanceof Error ? err.message : String(err) };
    return;
  }

  if (sawMessage) {
    yield { kind: "done", usage, stopReason: "stop" };
  } else {
    yield { kind: "error", message: lastWarning ?? "codex produced no output" };
  }
}

// Dispatches between the legacy one-shot `codex exec` path (default) and the
// warm `codex app-server` daemon pool (WrapperSettings.codexUseWarmPool,
// opt-in — see process/codexAppServer.ts and AGENTS.md's "Warm codex
// app-server pool" section). Read fresh per request, same "settings read
// live" convention as everywhere else, so flipping the toggle on /settings
// takes effect on the very next request with no restart.
//
// Requests that offer client tools always use the app-server, whatever the
// setting: `codex exec` has no way to hand a tool call back (see
// process/codexToolTurns.ts).
//
// Both paths take images only by file path, so any image attachments are
// written to a private temp dir first and removed once the turn is over.
// PDFs never reach here: neither path has any document input, so
// supportedAttachmentKinds makes chat.ts reject them up front.
export const codexProvider: CliProvider = {
  supportedAttachmentKinds: new Set(["image"]),
  supportsClientTools: true,
  async runNonStreaming(opts: RunOptions): Promise<RunResult> {
    const images = await writeImagesToTempDir(opts.attachments.filter((a) => a.kind === "image"));
    try {
      if (opts.toolExchange) return await runCodexToolNonStreaming(opts, opts.toolExchange, images.paths);
      return await (getSettings().codexUseWarmPool ? runAppServerNonStreaming(opts, images.paths) : runExecNonStreaming(opts, images.paths));
    } finally {
      await images.cleanup();
    }
  },
  async *runStreaming(opts: RunOptions): AsyncIterable<StreamChunk> {
    let images;
    try {
      images = await writeImagesToTempDir(opts.attachments.filter((a) => a.kind === "image"));
    } catch (err) {
      yield { kind: "error", message: err instanceof Error ? err.message : String(err) };
      return;
    }
    try {
      if (opts.toolExchange) yield* runCodexToolStreaming(opts, opts.toolExchange, images.paths);
      else yield* getSettings().codexUseWarmPool ? runAppServerStreaming(opts, images.paths) : runExecStreaming(opts, images.paths);
    } finally {
      await images.cleanup();
    }
  },
};
