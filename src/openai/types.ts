import type { StopReason } from "../providers/types.js";
import type { ChatMessage } from "../transcript.js";

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  // OpenAI's own chat.completions field name for reasoning models. Only
  // honored if the resolved model mapping has `allowReasoningEffortOverride:
  // true` (see routes/chat.ts) — otherwise ignored like any other
  // unsupported field below, not an error.
  reasoning_effort?: string;
  // Only used if the mapping has `enableClientTools` (see clientTools.ts).
  tools?: unknown;
  tool_choice?: unknown;
  stream_options?: { include_usage?: boolean };
  // Other OpenAI fields (temperature, top_p, max_tokens, etc.) are accepted
  // by Express's JSON body parser but intentionally ignored — unsupported
  // passthroughs, not silently misapplied.
  [key: string]: unknown;
}

export interface ToolCallMessage {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface OpenAIUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
}

export interface ChatCompletionResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: [
    {
      index: 0;
      // reasoning_content: the de facto OpenAI-compatible convention for a
      // model's reasoning/thinking trace (DeepSeek, LiteLLM, Open WebUI,
      // etc. all read this field name) — not an official OpenAI field,
      // since chat.completions has no standard one. Present only when the
      // provider actually captured some (see RunResult.reasoningText).
      message: { role: "assistant"; content: string | null; reasoning_content?: string; tool_calls?: ToolCallMessage[] };
      finish_reason: StopReason;
    },
  ];
  usage: OpenAIUsage;
}

export interface ChatCompletionChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  /** Empty only on the trailing usage chunk (`stream_options.include_usage`). */
  choices: {
    index: 0;
    delta: { role?: "assistant"; content?: string; reasoning_content?: string; tool_calls?: (ToolCallMessage & { index: number })[] };
    finish_reason: StopReason | null;
  }[];
  usage?: OpenAIUsage;
}
