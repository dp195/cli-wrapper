import { spawn } from "node:child_process";
import readline from "node:readline";
import { killWithGrace } from "./run.js";
import { codexProxyBypassEnv } from "./codexProxyBypass.js";
import { codexIsolationArgs } from "./codexIsolation.js";

const TIMEOUT_MS = 20_000;

/**
 * Asks a throwaway `codex app-server` one question and returns the result.
 * Not the warm pool's daemon: the pool is opt-in, and the settings page has to
 * work with it off. Rejects with a message fit to show on that page.
 */
export function queryCodex(method: string, params?: object): Promise<any> {
  return new Promise((resolve, reject) => {
    const bypass = codexProxyBypassEnv();
    // Isolation args so this process doesn't start the operator's configured
    // MCP servers/plugins just to answer one request.
    const child = spawn("codex", ["app-server", ...codexIsolationArgs(false)], {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: bypass ? { ...process.env, ...bypass } : undefined,
    });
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
    const timer = setTimeout(() => fail(`codex ${method} timed out after ${TIMEOUT_MS / 1000}s`), TIMEOUT_MS);

    child.on("error", (err) => fail(`could not start codex: ${err.message}`));
    // "close", not "exit": stderr may still be arriving at "exit".
    child.on("close", (code) => fail(`codex app-server exited (code ${code}): ${stderrTail.trim() || "(no stderr output)"}`));
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1024);
    });

    const write = (msg: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id === 1) {
        if (msg.error) return fail(`codex initialize failed: ${msg.error.message ?? JSON.stringify(msg.error)}`);
        // Same handshake as codexAppServer.ts: initialize, then initialized.
        write({ method: "initialized" });
        write({ id: 2, method, ...(params ? { params } : {}) });
      } else if (msg.id === 2) {
        if (msg.error) return fail(`codex ${method} failed: ${msg.error.message ?? JSON.stringify(msg.error)}`);
        finish(() => resolve(msg.result));
      }
    });

    write({ id: 1, method: "initialize", params: { clientInfo: { name: "cli-wrapper", title: "cli-wrapper", version: "1.0.0" } } });
  });
}
