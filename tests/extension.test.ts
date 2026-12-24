/**
 * Pi telemetry extension — regression tests. The extension is loaded exactly as
 * pi loads it and driven through a stand-in ExtensionAPI (tests/helpers.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { REPO, TOKEN, fakePi, get, sleep, startObs, waitFor, type Proc } from "./helpers";

const ext = (await import(path.join(REPO, "extension/pi-observability.ts"))).default;

let o: Proc;
beforeAll(async () => { o = await startObs(); });
afterAll(async () => { await o.stop(); });

const events = async (sid: string) => (await get(o.url, `/sessions/${sid}/events?limit=1000`)).json.events as any[];

async function session(sid: string, reason = "startup", url = o.url) {
  const pi = fakePi({ "obs-server-url": url, "obs-token": TOKEN });
  ext(pi.api);
  const ctx = pi.ctx(sid);
  await pi.fire("session_start", { reason }, ctx);
  return { pi, ctx };
}

describe("shutdown drains the queue (B10)", () => {
  test("every queued event is delivered before session_shutdown resolves", async () => {
    const { pi, ctx } = await session("burst");
    for (let i = 0; i < 119; i++) await pi.fire("turn_start", { turnIndex: i }, ctx);
    await pi.fire("session_shutdown", { reason: "quit" }, ctx);
    // No waiting here: `pi -p` exits as soon as the handler returns.
    const stored = await events("burst");
    expect(stored.length).toBe(121);
    expect(stored.at(-1).type).toBe("session_shutdown");
  });

  test("a flush already in flight does not swallow the final events", async () => {
    const { pi, ctx } = await session("inflight");
    for (let i = 0; i < 49; i++) await pi.fire("turn_start", { turnIndex: i }, ctx); // 50 queued → flush starts
    await pi.fire("session_shutdown", { reason: "quit" }, ctx);
    const stored = await events("inflight");
    expect(stored.length).toBe(51);
    expect(stored.some((e) => e.type === "session_shutdown")).toBe(true);
  });

  test("shutdown is bounded when the server is unreachable", async () => {
    const { pi, ctx } = await session("deadserver", "startup", "http://127.0.0.1:9");
    const t0 = Date.now();
    await pi.fire("session_shutdown", { reason: "quit" }, ctx);
    expect(Date.now() - t0).toBeLessThan(6500);
  }, 10_000);
});

describe("seq continues across resume and reload (B09)", () => {
  test.each(["resume", "reload", "startup"])("a second extension instance for the same session (%s) loses nothing", async (reason) => {
    const sid = `again-${reason}`;
    const one = await session(sid);
    await one.pi.fire("turn_start", { turnIndex: 0 }, one.ctx);
    await one.pi.fire("session_shutdown", { reason: "quit" }, one.ctx);
    expect((await events(sid)).length).toBe(3);

    const two = await session(sid, reason);
    await two.pi.fire("turn_start", { turnIndex: 1 }, two.ctx);
    await two.pi.fire("turn_start", { turnIndex: 2 }, two.ctx);
    await two.pi.fire("session_shutdown", { reason: "quit" }, two.ctx);

    const stored = await events(sid);
    expect(stored.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(two.pi.entries.some((e) => e.data.message === "events_rejected")).toBe(false);
  });

  test("a new session still starts at seq 0", async () => {
    const { pi, ctx } = await session("fresh");
    await pi.fire("session_shutdown", { reason: "quit" }, ctx);
    expect((await events("fresh")).map((e) => e.seq)).toEqual([0, 1]);
  });
});

describe("an undeliverable event cannot block the queue (B11)", () => {
  test("an oversized event is dropped with a visible error; later events still arrive", async () => {
    const { pi, ctx } = await session("poison");
    await pi.fire("before_agent_start", { prompt: "x", systemPrompt: "S".repeat(5 * 1024 * 1024) }, ctx);
    await pi.fire("turn_start", { turnIndex: 0 }, ctx);
    await pi.fire("turn_start", { turnIndex: 1 }, ctx);
    await pi.fire("session_shutdown", { reason: "quit" }, ctx);
    const stored = await waitFor(async () => { const e = await events("poison"); return e.length >= 5 ? e : null; }, 8000);
    const types = stored.map((e) => e.type);
    expect(types.filter((t) => t === "turn_start").length).toBe(2);
    expect(types).toContain("session_shutdown");
    expect(stored.find((e) => e.type === "error").payload.message).toContain("oversized");
  }, 15_000);
});

describe("delivery basics", () => {
  test("events queued while the server is down are delivered once it is back", async () => {
    const dbPath = (o as any).dbPath; const port = o.port;
    const { pi, ctx } = await session("retry");
    await sleep(400);
    await o.stop();
    await pi.fire("turn_start", { turnIndex: 0 }, ctx);
    await pi.fire("turn_start", { turnIndex: 1 }, ctx);
    await sleep(600);
    o = await startObs({ dbPath, port });
    const stored = await waitFor(async () => { const e = await events("retry"); return e.length === 3 ? e : null; }, 8000);
    expect(stored.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(pi.entries.some((e) => e.data.message === "post_failed")).toBe(true);
  }, 15_000);

  test("assistant usage, tool calls and results map onto the wire format", async () => {
    const { pi, ctx } = await session("shape");
    await pi.fire("turn_start", { turnIndex: 0 }, ctx);
    await pi.fire("message_end", { message: { role: "assistant", stopReason: "toolUse",
      content: [{ type: "text", text: "hi" }, { type: "toolCall", id: "c1" }],
      usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 1, totalTokens: 12, cost: { total: 0.5 } } } }, ctx);
    await pi.fire("tool_call", { toolCallId: "c1", toolName: "bash", input: { command: "x".repeat(40_000) } }, ctx);
    await pi.fire("tool_result", { toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false, details: { exitCode: 0 } }, ctx);
    await pi.fire("session_shutdown", { reason: "quit" }, ctx);
    const byType = Object.fromEntries((await events("shape")).map((e) => [e.type, e]));
    expect(byType.assistant_message.payload.usage).toEqual({ input: 10, output: 2, cache_read: 5, cache_write: 1, total_tokens: 12, cost_total: 0.5 });
    expect(byType.assistant_message.payload.tool_call_ids).toEqual(["c1"]);
    expect(byType.tool_call.payload.args_truncated).toBe(true);
    expect(byType.tool_result.payload.details_summary).toEqual({ exit_code: 0 });
    expect(byType.session_start.agent_name).toBeUndefined();
    expect(byType.session_start.model).toBe("mock-1");
  });
});
