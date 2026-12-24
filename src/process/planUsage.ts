import { spawn } from "node:child_process";
import readline from "node:readline";
import { getSettings } from "../config.js";
import { queryCodex } from "./codexQuery.js";
import { killWithGrace } from "./run.js";

// Feeds the settings page's Usage view: how much of each CLI login's plan
// limits is used. Neither check calls a model. See AGENTS.md's "Plan usage".

export interface UsageLimit {
  label: string;
  usedPercent: number;
  /** Epoch ms. */
  resetsAt?: number;
}

export interface PlanUsage {
  provider: "claude" | "codex";
  plan?: string;
  /** Empty without `error` when the login has no plan limits (e.g. an API key). */
  limits: UsageLimit[];
  checkedAt: number;
  /** Set (with empty `limits`) when the check failed, so the UI can say why. */
  error?: string;
}

type Report = Pick<PlanUsage, "plan" | "limits">;

const CLAUDE_TIMEOUT_MS = 20_000;
const CACHE_TTL_MS = 5 * 60_000;

function queryClaudeUsage(): Promise<any> {
  return new Promise((resolve, reject) => {
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--tools",
      "",
      "--no-session-persistence",
      "--strict-mcp-config",
      "--setting-sources",
      "",
    ];
    const child = spawn("claude", args, { cwd: getSettings().cliWorkdir, shell: false, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {});

    let settled = false;
    let stderrTail = "";
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killWithGrace(child);
      settle();
    };
    const fail = (message: string) => finish(() => reject(new Error(message)));
    const timer = setTimeout(() => fail(`claude usage check timed out after ${CLAUDE_TIMEOUT_MS / 1000}s`), CLAUDE_TIMEOUT_MS);

    child.on("error", (err) => fail(`could not start claude: ${err.message}`));
    // "close", not "exit": stderr may still be arriving at "exit".
    child.on("close", (code) => fail(`claude exited (code ${code}): ${stderrTail.trim() || "(no stderr output)"}`));
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1024);
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.type !== "control_response") return;
      if (msg.response?.subtype !== "success") return fail(`claude usage check failed: ${msg.response?.error ?? "unknown error"}`);
      finish(() => resolve(msg.response.response));
    });

    child.stdin.write(JSON.stringify({ type: "control_request", request_id: "usage", request: { subtype: "get_usage" } }) + "\n");
  });
}

async function claudeUsage(): Promise<Report> {
  const usage = await queryClaudeUsage();
  const windows: [string, any][] = [
    ["5-hour limit", usage?.rate_limits?.five_hour],
    ["Weekly limit", usage?.rate_limits?.seven_day],
    ["Weekly limit (Opus)", usage?.rate_limits?.seven_day_opus],
    ["Weekly limit (Sonnet)", usage?.rate_limits?.seven_day_sonnet],
  ];
  const limits = windows
    .filter(([, w]) => typeof w?.utilization === "number")
    .map(([label, w]) => ({ label, usedPercent: w.utilization, resetsAt: w.resets_at ? Date.parse(w.resets_at) : undefined }));
  // Otherwise a renamed field would look the same as "no plan limits".
  if (usage?.rate_limits_available && !limits.length) throw new Error("claude reported its limits in a format this version doesn't know");
  return { plan: usage?.subscription_type ?? undefined, limits };
}

function windowLabel(minutes: number | null | undefined): string {
  if (!minutes) return "Limit";
  if (minutes === 7 * 24 * 60) return "Weekly limit";
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}-day limit`;
  return minutes % 60 === 0 ? `${minutes / 60}-hour limit` : `${minutes}-minute limit`;
}

async function codexUsage(): Promise<Report> {
  const result = await queryCodex("account/rateLimits/read");
  const main = result?.rateLimits;
  // Some models have a quota of their own, listed here next to the main one.
  const others = Object.values<any>(result?.rateLimitsByLimitId ?? {}).filter((s) => s && s.limitId !== main?.limitId);
  const limits: UsageLimit[] = [];
  for (const snapshot of [main, ...others]) {
    for (const w of [snapshot?.primary, snapshot?.secondary]) {
      if (typeof w?.usedPercent !== "number") continue;
      const suffix = snapshot === main ? "" : ` (${snapshot.limitName ?? snapshot.limitId})`;
      limits.push({
        label: windowLabel(w.windowDurationMins) + suffix,
        usedPercent: w.usedPercent,
        resetsAt: w.resetsAt ? w.resetsAt * 1000 : undefined,
      });
    }
  }
  return { plan: main?.planType ?? undefined, limits };
}

const cache = new Map<string, PlanUsage>();
const inFlight = new Map<string, Promise<PlanUsage>>();

async function check(provider: "claude" | "codex"): Promise<PlanUsage> {
  try {
    const usage = { provider, ...(await (provider === "claude" ? claudeUsage() : codexUsage())), checkedAt: Date.now() };
    cache.set(provider, usage);
    return usage;
  } catch (err) {
    return { provider, limits: [], checkedAt: Date.now(), error: err instanceof Error ? err.message : String(err) };
  }
}

/** Never rejects. Failures aren't cached, and concurrent callers share one process. */
export function getPlanUsage(provider: "claude" | "codex", force = false): Promise<PlanUsage> {
  const cached = cache.get(provider);
  if (!force && cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) return Promise.resolve(cached);
  let pending = inFlight.get(provider);
  if (!pending) {
    pending = check(provider).finally(() => inFlight.delete(provider));
    inFlight.set(provider, pending);
  }
  return pending;
}
