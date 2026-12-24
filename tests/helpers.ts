/**
 * Shared helpers for the regression suite (bun test).
 * Everything runs against throwaway servers on free ports with temp DBs.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";

// TEST_REPO points the suite at another checkout (used to show a test fails on the pre-fix code).
export const REPO = process.env.TEST_REPO ? path.resolve(process.env.TEST_REPO) : path.resolve(import.meta.dir, "..");
export const TOKEN = "test-token";
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

export function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

export async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 5000, stepMs = 25): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(stepMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms${last ? `: ${last}` : ""}`);
}

export interface Proc { url: string; port: number; proc: ChildProcess; log: () => string; stop: () => Promise<void> }

async function boot(cmd: string, args: string[], cwd: string, env: Record<string, string>, port: number): Promise<Proc> {
  const proc = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  proc.stdout!.on("data", (d) => { log += d; });
  proc.stderr!.on("data", (d) => { log += d; });
  const url = `http://127.0.0.1:${port}`;
  await waitFor(async () => (await fetch(`${url}/health`)).ok, 10_000, 50).catch((e) => {
    proc.kill("SIGKILL");
    throw new Error(`server did not become healthy: ${e}\n${log}`);
  });
  return {
    url, port, proc, log: () => log,
    stop: () => new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode) return resolve();
      proc.once("exit", () => resolve());
      proc.kill("SIGTERM");
    }),
  };
}

/** Boot the observability server on a free port with a fresh (or given) DB. */
export async function startObs(opts: { dbPath?: string; port?: number } = {}): Promise<Proc & { dbPath: string }> {
  const port = opts.port ?? (await freePort());
  const dbPath = opts.dbPath ?? path.join(tmpDir("obs-test"), "obs.db");
  const p = await boot("bun", ["server.ts"], path.join(REPO, "apps/observability"), {
    OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_DB_PATH: dbPath,
  }, port);
  return { ...p, dbPath };
}

/** Boot the Steelman backend wired to the scripted fake `pi` (tests/fixtures/fake-pi.ts). */
export async function startSteelman(env: Record<string, string> = {}): Promise<Proc> {
  const port = await freePort();
  return boot("bun", ["src/server.ts"], path.join(REPO, "apps/steelman/server"), {
    STEELMAN_PORT: String(port), STEELMAN_HOST: "127.0.0.1",
    STEELMAN_PI_BIN: path.join(REPO, "tests/fixtures/fake-pi.ts"),
    STEELMAN_RUNS_DIR: tmpDir("steelman-runs"),
    STEELMAN_SESSION_DIR: tmpDir("steelman-sessions"),
    OBS_SERVER_URL: "http://127.0.0.1:1", OBS_AUTH_TOKEN: TOKEN,
    ...env,
  }, port);
}

export const auth = { Authorization: `Bearer ${TOKEN}` };

let counter = 0;
export function ev(sid: string, seq: number, type: string, payload: unknown = {}, extra: Record<string, unknown> = {}) {
  return {
    event_id: `evt-${sid}-${seq}-${++counter}`,
    ts: new Date().toISOString(),
    type, session_id: sid, seq,
    cwd: "/work/proj", pool: "p1", tags: ["t1"], agent_name: `agent-${sid}`,
    provider: "anthropic", model: "claude-sonnet-4-5",
    payload, ...extra,
  };
}

export const usage = (input: number, output: number, cost: number, cacheRead = 0, cacheWrite = 0) =>
  ({ input, output, cache_read: cacheRead, cache_write: cacheWrite, total_tokens: input + output, cost_total: cost });

export function assistant(sid: string, seq: number, cost: number, text = "msg", u = usage(1000, 500, cost)) {
  return ev(sid, seq, "assistant_message", { text, thinking: "", tool_call_ids: [], stop_reason: "stop", usage: u });
}

export async function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${url}/events`, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, text, json };
}

export async function get(url: string, pathAndQuery: string, headers: Record<string, string> = auth) {
  const res = await fetch(`${url}${pathAndQuery}`, { headers });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, text, json, headers: res.headers };
}

/**
 * Minimal stand-in for pi's ExtensionAPI: records handlers and lets a test fire
 * lifecycle events at the extension exactly as pi would.
 */
export function fakePi(flags: Record<string, unknown> = {}) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const entries: Array<{ type: string; data: any }> = [];
  const api: any = {
    registerFlag() {}, registerTool() {},
    getFlag: (name: string) => flags[name],
    on(name: string, fn: (event: any, ctx: any) => any) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    appendEntry(type: string, data: any) { entries.push({ type, data }); },
  };
  const ctx = (sessionId: string) => ({
    cwd: tmpDir("fake-pi-cwd"),
    model: { provider: "mock", id: "mock-1" },
    ui: { notify() {} },
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
  });
  async function fire(name: string, event: any, c: any) {
    for (const fn of handlers.get(name) ?? []) await fn(event, c);
  }
  return { api, ctx, fire, entries };
}

/** Boot the Steelman web UI (Vite dev server) proxying to the given backend. */
export async function startSteelmanWeb(apiUrl: string): Promise<Proc> {
  const port = await freePort();
  const cwd = path.join(REPO, "apps/steelman/web");
  const proc = spawn(path.join(cwd, "node_modules/.bin/vite"), ["--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
    cwd, env: { ...process.env, STEELMAN_API_TARGET: apiUrl }, stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout!.on("data", (d) => { log += d; });
  proc.stderr!.on("data", (d) => { log += d; });
  const url = `http://127.0.0.1:${port}`;
  await waitFor(async () => (await fetch(url)).ok, 20_000, 100).catch((e) => {
    proc.kill("SIGKILL");
    throw new Error(`vite did not start: ${e}\n${log}`);
  });
  return {
    url, port, proc, log: () => log,
    stop: () => new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode) return resolve();
      proc.once("exit", () => resolve());
      proc.kill("SIGTERM");
    }),
  };
}
