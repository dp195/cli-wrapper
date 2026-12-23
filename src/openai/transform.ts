import crypto from "node:crypto";
import type { ToolCall } from "../clientTools.js";
import type { RunResult, StreamChunk, Usage } from "../providers/types.js";
import type { ChatCompletionChunk, ChatCompletionResponse, OpenAIUsage, ToolCallMessage } from "./types.js";

export function newCompletionId(): string {
  return `chatcmpl-${crypto.randomUUID()}`;
}

function toolCallMessage(call: ToolCall): ToolCallMessage {
  return { id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } };
}

function toUsage(usage: Usage): OpenAIUsage {
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    total_tokens: usage.totalTokens,
    ...(usage.cachedPromptTokens !== undefined ? { prompt_tokens_details: { cached_tokens: usage.cachedPromptTokens } } : {}),
  };
}

export function toChatCompletion(result: RunResult, model: string, id: string, created: number): ChatCompletionResponse {
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: result.toolCalls && !result.text ? null : result.text,
          ...(result.reasoningText ? { reasoning_content: result.reasoningText } : {}),
          ...(result.toolCalls ? { tool_calls: result.toolCalls.map(toolCallMessage) } : {}),
        },
        finish_reason: result.stopReason,
      },
    ],
    usage: toUsage(result.usage),
  };
}

/** The extra chunk OpenAI sends after the last one when `stream_options.include_usage` is set. */
export function usageSSELine(usage: Usage, id: string, created: number, model: string): string {
  return sseLine({ id, object: "chat.completion.chunk", created, model, choices: [], usage: toUsage(usage) } satisfies ChatCompletionChunk);
}

function chunk(id: string, created: number, model: string, delta: ChatCompletionChunk["choices"][number]["delta"], finishReason: ChatCompletionChunk["choices"][number]["finish_reason"]): ChatCompletionChunk {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function sseLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export const DONE_LINE = "data: [DONE]\n\n";

/**
 * Converts one provider StreamChunk into zero or more SSE lines. Returns
 * null for a StreamChunk that produces no output on its own (error is
 * handled by the caller, which decides whether to abort before headers are
 * sent or end the stream gracefully after).
 */
export function toSSELine(streamChunk: StreamChunk, id: string, created: number, model: string): string | null {
  switch (streamChunk.kind) {
    case "role":
      return sseLine(chunk(id, created, model, { role: "assistant" }, null));
    case "reasoning":
      return sseLine(chunk(id, created, model, { reasoning_content: streamChunk.text }, null));
    case "delta":
      return sseLine(chunk(id, created, model, { content: streamChunk.text }, null));
    case "tool_calls":
      return sseLine(chunk(id, created, model, { tool_calls: streamChunk.calls.map((c, index) => ({ index, ...toolCallMessage(c) })) }, null));
    case "done":
      return sseLine(chunk(id, created, model, {}, streamChunk.stopReason));
    case "error":
      return null;
  }
}
