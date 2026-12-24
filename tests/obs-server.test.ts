/**
 * Observability server API — regression tests.
 * Each test names the bug it pins (see docs/RELEASE-EVALUATION.md).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { assistant, auth, ev, get, post, sleep, startObs, usage, waitFor, type Proc } from "./helpers";

let o: Proc & { dbPath: string };
beforeAll(async () => { o = await startObs(); });
afterAll(async () => { await o.stop(); });

describe("ingest validation (B01)", () => {
  test("one malformed event is rejected alone; the rest of the batch is stored", async () => {
    const good1 = ev("val", 0, "session_start");
    const noTs: any = ev("val", 1, "custom"); delete noTs.ts;
    const good2 = ev("val", 2, "custom");
    const r = await post(o.url, [good1, noTs, good2]);
    expect(r.status).toBe(200);
    expect(r.json.ingested).toBe(2);
    expect(r.json.rejected).toEqual([noTs.event_id]);
    const stored = (await get(o.url, "/sessions/val/events")).json.events.map((e: any) => e.seq);
    expect(stored).toEqual([0, 2]);
  });

  test.each([
    ["missing session_id", (e: any) => { delete e.session_id; }],
    ["empty event_id", (e: any) => { e.event_id = ""; }],
    ["unparseable ts", (e: any) => { e.ts = "yesterday"; }],
    ["negative seq", (e: any) => { e.seq = -1; }],
    ["non-numeric seq", (e: any) => { e.seq = "7"; }],
    ["unsafe type", (e: any) => { e.type = "<img src=x>"; }],
  ])("rejects %s without storing a session", async (_name, mutate) => {
    const sid = `bad-${Math.random().toString(36).slice(2)}`;
    const e: any = ev(sid, 0, "custom"); mutate(e);
    const r = await post(o.url, e);
    expect(r.status).toBe(200);
    expect(r.json.ingested).toBe(0);
    expect(Object.values(r.json.reasons).length).toBe(1);
    const list = (await get(o.url, "/sessions?limit=200")).json.sessions;
    expect(list.every((s: any) => typeof s.session_id === "string" && s.session_id.length > 0)).toBe(true);
    expect(list.some((s: any) => s.session_id === sid)).toBe(false);
  });

  test("non-array tags are normalized so /sessions keeps its contract", async () => {
    await post(o.url, ev("tagstr", 0, "custom", {}, { tags: "oops" }));
    const s = (await get(o.url, "/sessions?limit=200")).json.sessions.find((x: any) => x.session_id === "tagstr");
    expect(Array.isArray(s.tags)).toBe(true);
  });

  test("a duplicate event_id from another session does not create a phantom session", async () => {
    const original = ev("dup-a", 0, "custom");
    await post(o.url, original);
    const r = await post(o.url, { ...original, session_id: "dup-phantom" });
    expect(r.json.rejected).toEqual([original.event_id]);
    expect((await get(o.url, "/sessions/dup-phantom")).status).toBe(404);
  });

  test("duplicates are idempotent and do not bump event_count", async () => {
    const e = ev("idem", 0, "custom");
    await post(o.url, e); await post(o.url, e);
    expect((await get(o.url, "/sessions/idem")).json.session.event_count).toBe(1);
  });
});

describe("error handling (B02, B05)", () => {
  test("missing static asset is a 404, not a 500 with a stack trace", async () => {
    const r = await get(o.url, "/nope.js", {});
    expect(r.status).toBe(404);
    expect(r.text).not.toContain("<html");
  });

  test("static serving cannot leave public/", async () => {
    const res = await fetch(`${o.url}/%2e%2e%2fserver.ts.js`);
    expect(res.status).toBe(404);
  });

  test("bodies over the 4 MiB cap are refused even without Content-Length", async () => {
    const big = JSON.stringify(ev("big", 0, "custom", { blob: "a".repeat(5 * 1024 * 1024) }));
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
    const res = await fetch(`${o.url}/events`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: stream, duplex: "half" } as any);
    expect(res.status).toBe(413);
    expect((await get(o.url, "/sessions/big")).status).toBe(404);
  });

  test("invalid JSON is a 400", async () => {
    expect((await post(o.url, "{nope")).status).toBe(400);
  });
});

describe("query parameters (B03)", () => {
  beforeAll(async () => {
    for (let i = 0; i < 5; i++) await post(o.url, ev(`lim-${i}`, 0, "custom", {}, { pool: "limits", ts: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() }));
    await post(o.url, Array.from({ length: 30 }, (_, i) => ev("many", i, "custom")));
  });

  test.each(["-1", "0", "abc", "1e9", ""])("limit=%s never errors and never exceeds the cap", async (limit) => {
    const s = await get(o.url, `/sessions?pool=limits&limit=${limit}`);
    expect(s.status).toBe(200);
    expect(s.json.sessions.length).toBeGreaterThan(0);
    expect(s.json.sessions.length).toBeLessThanOrEqual(200);
    const e = await get(o.url, `/sessions/many/events?limit=${limit}`);
    expect(e.status).toBe(200);
    expect(e.json.events.length).toBeLessThanOrEqual(1000);
  });

  test("limit=-1 does not disable the limit", async () => {
    expect((await get(o.url, "/sessions?pool=limits&limit=-1")).json.sessions.length).toBe(1);
  });

  test("non-numeric since_seq / before_seq do not error", async () => {
    expect((await get(o.url, "/sessions/many/events?since_seq=abc")).json.events.length).toBe(30);
    expect((await get(o.url, "/sessions/many/events?before_seq=abc")).status).toBe(200);
  });

  test("since filters by last activity", async () => {
    const r = await get(o.url, `/sessions?pool=limits&limit=10&since=${encodeURIComponent("2026-01-04T00:00:00.000Z")}`);
    expect(r.json.sessions.map((s: any) => s.session_id)).toEqual(["lim-4", "lim-3"]);
  });

  test("pagination: before_seq pages backwards, since_seq forwards", async () => {
    const last = (await get(o.url, "/sessions/many/events?limit=10")).json.events.map((e: any) => e.seq);
    expect(last).toEqual([20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    const prev = (await get(o.url, "/sessions/many/events?limit=10&before_seq=20")).json.events.map((e: any) => e.seq);
    expect(prev[0]).toBe(10); expect(prev.at(-1)).toBe(19);
    const fwd = (await get(o.url, "/sessions/many/events?since_seq=27")).json.events.map((e: any) => e.seq);
    expect(fwd).toEqual([28, 29]);
  });
});

describe("session identity (B04, B08, B16)", () => {
  test("session ids that need URL-encoding are reachable", async () => {
    const sid = "my session/1?x";
    await post(o.url, ev(sid, 0, "custom"));
    const enc = encodeURIComponent(sid);
    expect((await get(o.url, `/sessions/${enc}/events`)).json.events.length).toBe(1);
    expect((await get(o.url, `/sessions/${enc}/stats`)).json.max_seq).toBe(0);
    expect((await get(o.url, `/sessions/${enc}`)).json.session.session_id).toBe(sid);
  });

  test("REST replay carries the same identity fields as the live stream", async () => {
    await post(o.url, ev("ident", 0, "custom"));
    const e = (await get(o.url, "/sessions/ident/events")).json.events[0];
    expect(e.cwd).toBe("/work/proj");
    expect(e.agent_name).toBe("agent-ident");
  });

  test("GET /sessions/:id returns one session, 404 when unknown", async () => {
    expect((await get(o.url, "/sessions/ident")).json.session.pool).toBe("p1");
    expect((await get(o.url, "/sessions/does-not-exist")).status).toBe(404);
  });
});

describe("stats (B07, B09)", () => {
  test("totals include cache tokens and the highest stored seq", async () => {
    await post(o.url, [ev("st", 0, "session_start"),
      assistant("st", 1, 0.5, "a", usage(100, 10, 0.5, 300, 40)),
      assistant("st", 2, 0.25, "b", usage(200, 20, 0.25, 700, 0)),
      ev("st", 3, "error", { message: "x", where: "y" })]);
    const s = (await get(o.url, "/sessions/st/stats")).json;
    expect(s).toMatchObject({ input_tokens: 300, output_tokens: 30, total_tokens: 330, total_cost: 0.75,
      cache_read_tokens: 1000, cache_write_tokens: 40, error_count: 1, latest_input: 900, max_seq: 3 });
  });

  test("unknown session reports max_seq -1", async () => {
    expect((await get(o.url, "/sessions/never-seen/stats")).json.max_seq).toBe(-1);
  });
});

describe("auth and routing", () => {
  test("API requires the token; health and UI shell do not", async () => {
    expect((await get(o.url, "/sessions", {})).status).toBe(401);
    expect((await get(o.url, "/sessions", { Authorization: "Bearer wrong" })).status).toBe(401);
    expect((await get(o.url, "/health", {})).json.ok).toBe(true);
    expect((await get(o.url, "/", {})).text).toContain("<title>");
  });
});

describe("live stream", () => {
  async function openStream(query: string) {
    const ctl = new AbortController();
    const res = await fetch(`${o.url}/events/stream?${query}`, { headers: auth, signal: ctl.signal });
    const got: any[] = []; let closed = false;
    (async () => {
      const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read(); if (done) break;
          buf += dec.decode(value, { stream: true });
          let i; while ((i = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, i); buf = buf.slice(i + 2);
            const data = frame.split("\n").find((l) => l.startsWith("data: "));
            if (frame.includes("event: event") && data) got.push(JSON.parse(data.slice(6)));
          }
        }
      } catch { /* aborted */ }
      closed = true;
    })();
    await sleep(100);
    return { got, close: () => ctl.abort(), isClosed: () => closed };
  }

  test("filters by pool, tag and session; rejected events are not broadcast", async () => {
    const byPool = await openStream("pool=sse-a");
    const bySession = await openStream("session_id=sse-2");
    const e1 = ev("sse-1", 0, "custom", {}, { pool: "sse-a" });
    const e2 = ev("sse-2", 0, "custom", {}, { pool: "sse-b" });
    await post(o.url, [e1, e2]);
    await post(o.url, [e1]); // duplicate
    await waitFor(() => byPool.got.length >= 1 && bySession.got.length >= 1);
    await sleep(150);
    expect(byPool.got.map((e) => e.event_id)).toEqual([e1.event_id]);
    expect(bySession.got.map((e) => e.event_id)).toEqual([e2.event_id]);
    byPool.close(); bySession.close();
  });

  test("an idle stream survives longer than Bun's default 10 s idle timeout", async () => {
    const s = await openStream("pool=idle-pool");
    await sleep(12_500);
    expect(s.isClosed()).toBe(false);
    const e = ev("idle-1", 0, "custom", {}, { pool: "idle-pool" });
    await post(o.url, e);
    await waitFor(() => s.got.length === 1);
    s.close();
  }, 20_000);
});

describe("storage upgrades", () => {
  test("rows written by older builds (NULL session id, string tags) no longer break /sessions", async () => {
    await o.stop();
    const db = new Database(o.dbPath);
    db.run("INSERT INTO sessions (session_id, pool, first_ts, last_ts, event_count, tags_json) VALUES (NULL, 'default', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1, '[]')");
    db.run("INSERT INTO sessions (session_id, pool, first_ts, last_ts, event_count, tags_json) VALUES ('legacy-tags', 'default', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1, '\"oops\"')");
    db.close();
    o = await startObs({ dbPath: o.dbPath });
    const list = (await get(o.url, "/sessions?limit=200")).json.sessions;
    expect(list.every((s: any) => typeof s.session_id === "string")).toBe(true);
    expect(list.find((s: any) => s.session_id === "legacy-tags").tags).toEqual([]);
  });
});
