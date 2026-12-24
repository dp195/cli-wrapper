import { queryCodex } from "./codexQuery.js";

// Feeds the settings page's cliModel dropdown. See AGENTS.md's "Model
// discovery" section for what each provider can and can't report.
//
// - codex: the account's real model list, from `codex app-server`'s
//   `model/list` (see codexQuery.ts).
// - claude: no CLI introspection exists, so this is a fixed list of the
//   aliases `claude --help` documents. A full model id also works as
//   cliModel; the settings input stays free-text for that.

export interface DiscoveredModel {
  id: string;
  isDefault?: boolean;
  hidden?: boolean;
  supportedReasoningEfforts?: string[];
}

export interface ModelDiscoveryResult {
  provider: "claude" | "codex";
  /** "cli" = asked the installed CLI; "static" = a hardcoded list. */
  source: "cli" | "static";
  models: DiscoveredModel[];
  /** Set (with an empty `models`) when discovery failed, so the UI can say why. */
  error?: string;
}

const CLAUDE_ALIASES = ["fable", "opus", "sonnet", "haiku"];
// Spawning codex costs seconds, and the settings page asks every time it's
// opened. A model list this stable doesn't need to be fresher than this; the
// UI's refresh button passes `force`.
const CACHE_TTL_MS = 10 * 60_000;

let codexCache: { at: number; result: ModelDiscoveryResult } | undefined;
let codexInFlight: Promise<ModelDiscoveryResult> | undefined;

function claudeModels(): ModelDiscoveryResult {
  return {
    provider: "claude",
    source: "static",
    models: CLAUDE_ALIASES.map((id) => ({ id, supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] })),
  };
}

async function listCodexModels(): Promise<ModelDiscoveryResult> {
  let result: any;
  try {
    result = await queryCodex("model/list", { includeHidden: true });
  } catch (err) {
    return { provider: "codex", source: "cli", models: [], error: err instanceof Error ? err.message : String(err) };
  }
  const data: any[] = Array.isArray(result?.data) ? result.data : [];
  return {
    provider: "codex",
    source: "cli",
    models: data
      .filter((m) => typeof m?.id === "string")
      .map((m) => ({
        id: m.id,
        isDefault: !!m.isDefault,
        hidden: !!m.hidden,
        supportedReasoningEfforts: (m.supportedReasoningEfforts ?? [])
          .map((e: any) => (typeof e === "string" ? e : e?.reasoningEffort))
          .filter((e: unknown): e is string => typeof e === "string"),
      })),
  };
}

/**
 * Failures aren't cached (a codex that wasn't logged in a minute ago may be
 * now), and concurrent callers share one spawn.
 */
async function codexModels(force: boolean): Promise<ModelDiscoveryResult> {
  if (!force && codexCache && Date.now() - codexCache.at < CACHE_TTL_MS) return codexCache.result;
  codexInFlight ??= listCodexModels().finally(() => {
    codexInFlight = undefined;
  });
  const result = await codexInFlight;
  if (!result.error) codexCache = { at: Date.now(), result };
  return result;
}

export function discoverModels(provider: "claude" | "codex", force = false): Promise<ModelDiscoveryResult> {
  return provider === "claude" ? Promise.resolve(claudeModels()) : codexModels(force);
}
