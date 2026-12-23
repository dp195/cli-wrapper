import type { ClientTool, ToolCall } from "./clientTools.js";
import type { ChatMessage } from "./transcript.js";
import type { RunResult, StreamChunk } from "./providers/types.js";
import type { TextReplacement } from "./types/config.js";

/**
 * Hides words from the CLIs (WrapperSettings.textReplacements): swaps them in
 * everything a request sends, and swaps the originals back into replies and
 * tool calls. The way back matters because the words also occur in real paths
 * and code, which the client has to be able to use.
 *
 * One per request. It remembers which spelling each stand-in came from.
 */
export class TextReplacer {
  /** Stand-in as sent -> original spelling. */
  private originals = new Map<string, string>();
  private standIns = new Map<string, string>();
  private readonly pattern: RegExp | undefined;
  private readonly replacements: Map<string, string>;

  constructor(rules: TextReplacement[]) {
    this.replacements = new Map(rules.map((r) => [r.find.toLowerCase(), r.replace]));
    if (rules.length > 0) this.pattern = anyOf(rules.map((r) => r.find), "gi");
  }

  hide(text: string): string {
    return this.pattern ? text.replace(this.pattern, (found) => this.standInFor(found)) : text;
  }

  restore(text: string): string {
    return this.originals.size > 0 ? text.replace(anyOf([...this.originals.keys()], "g"), (s) => this.originals.get(s)!) : text;
  }

  private standInFor(found: string): string {
    const known = this.standIns.get(found);
    if (known !== undefined) return known;
    const replacement = this.replacements.get(found.toLowerCase()) ?? "";
    const base =
      found === found.toLowerCase() ? replacement.toLowerCase()
      : found === found.toUpperCase() ? replacement.toUpperCase()
      : replacement.charAt(0).toUpperCase() + replacement.slice(1).toLowerCase();
    // "OpenCode" and "Opencode" need different stand-ins to be told apart later.
    let standIn = base;
    for (let n = 2; this.originals.has(standIn); n++) standIn = `${base}_${n}`;
    this.originals.set(standIn, found);
    this.standIns.set(found, standIn);
    return standIn;
  }

  hideTools(tools: unknown): unknown {
    if (!this.pattern || !Array.isArray(tools)) return tools;
    return tools.map((tool) => {
      const fn = (tool as { function?: Partial<ClientTool> } | null)?.function;
      if (!fn || typeof fn !== "object") return tool;
      return {
        ...tool,
        function: {
          ...fn,
          ...(typeof fn.name === "string" ? { name: this.hide(fn.name) } : {}),
          ...(typeof fn.description === "string" ? { description: this.hide(fn.description) } : {}),
          parameters: mapStrings(fn.parameters, (s) => this.hide(s), true),
        },
      };
    });
  }

  hideToolChoice(choice: unknown): unknown {
    const name = (choice as { function?: { name?: unknown } } | null | undefined)?.function?.name;
    return typeof name === "string" ? { ...(choice as object), function: { name: this.hide(name) } } : choice;
  }

  /** Only text is touched: attachment data and local paths have to stay as they are. */
  hideMessages(messages: ChatMessage[]): ChatMessage[] {
    if (!this.pattern) return messages;
    return messages.map((message) => {
      if (!message || typeof message !== "object") return message;
      const m = { ...message } as Record<string, any>;
      if (typeof m.content === "string") m.content = this.hide(m.content);
      else if (Array.isArray(m.content)) {
        m.content = m.content.map((part) => (typeof part?.text === "string" ? { ...part, text: this.hide(part.text) } : part));
      }
      if (typeof m.name === "string") m.name = this.hide(m.name);
      if (Array.isArray(m.tool_calls)) {
        m.tool_calls = m.tool_calls.map((call) =>
          call?.function
            ? { ...call, function: { ...call.function, ...mapCall(call.function, (s) => this.hide(s)) } }
            : call
        );
      }
      return m as ChatMessage;
    });
  }

  private restoreCalls(calls: ToolCall[]): ToolCall[] {
    return calls.map((call) => ({ ...call, ...mapCall(call, (s) => this.restore(s)) }));
  }

  restoreResult(result: RunResult): RunResult {
    return {
      ...result,
      text: this.restore(result.text),
      ...(result.reasoningText !== undefined ? { reasoningText: this.restore(result.reasoningText) } : {}),
      ...(result.toolCalls ? { toolCalls: this.restoreCalls(result.toolCalls) } : {}),
    };
  }

  /** Text that could be the start of a stand-in is held until the next chunk settles it. */
  async *restoreStream(chunks: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
    if (this.originals.size === 0) {
      yield* chunks;
      return;
    }
    let held: { kind: "delta" | "reasoning"; text: string } | undefined;
    for await (const chunk of chunks) {
      if (chunk.kind === "delta" || chunk.kind === "reasoning") {
        if (held && held.kind !== chunk.kind) {
          yield { kind: held.kind, text: this.restore(held.text) };
          held = undefined;
        }
        const text = (held?.text ?? "") + chunk.text;
        const cut = this.settledLength(text);
        held = cut < text.length ? { kind: chunk.kind, text: text.slice(cut) } : undefined;
        if (cut > 0) yield { kind: chunk.kind, text: this.restore(text.slice(0, cut)) };
        continue;
      }
      if (held) yield { kind: held.kind, text: this.restore(held.text) };
      held = undefined;
      yield chunk.kind === "tool_calls" ? { ...chunk, calls: this.restoreCalls(chunk.calls) } : chunk;
    }
    if (held) yield { kind: held.kind, text: this.restore(held.text) };
  }

  /** How much of `text` can be restored without knowing what follows it. */
  private settledLength(text: string): number {
    const standIns = [...this.originals.keys()];
    const undecided = (tail: string) => standIns.some((s) => s.length > tail.length && s.startsWith(tail));
    let from = 0;
    for (const match of text.matchAll(anyOf(standIns, "g"))) {
      if (undecided(text.slice(match.index))) return match.index; // may be a longer one
      from = match.index + match[0].length;
    }
    for (let i = Math.max(from, text.length - Math.max(...standIns.map((s) => s.length))); i < text.length; i++) {
      if (undecided(text.slice(i))) return i;
    }
    return text.length;
  }
}

/** Longest first, so a word wins over a shorter one it starts with. */
function anyOf(words: string[], flags: string): RegExp {
  const escaped = [...words].sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(escaped.join("|"), flags);
}

/** Arguments are JSON in a string, so they're mapped value by value to keep the escaping right. */
function mapCall(call: { name?: unknown; arguments?: unknown }, map: (s: string) => string): { name: string; arguments: string } {
  const mapped = { ...call } as { name: string; arguments: string };
  if (typeof call.name === "string") mapped.name = map(call.name);
  if (typeof call.arguments === "string") {
    try {
      const before = JSON.parse(call.arguments);
      const after = JSON.stringify(mapStrings(before, map));
      if (after !== JSON.stringify(before)) mapped.arguments = after;
    } catch {
      mapped.arguments = map(call.arguments);
    }
  }
  return mapped;
}

/** Maps every string and object key. In a JSON schema, `type: "string"` and the like are keywords, not text. */
function mapStrings(value: unknown, map: (s: string) => string, isSchema = false): unknown {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, map, isSchema));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => {
      const keyword = isSchema && k === "type" && (typeof v === "string" || Array.isArray(v));
      return [map(k), keyword ? v : mapStrings(v, map, isSchema)];
    })
  );
}
