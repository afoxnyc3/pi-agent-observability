/**
 * Steelman backend regression tests. The agent process is tests/fixtures/fake-pi.ts,
 * which replays the real pi RPC event shapes for each failure mode.
 * Bug ids refer to docs/RELEASE-EVALUATION.md.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { sleep, startSteelman, waitFor, type Proc } from "./helpers";

setDefaultTimeout(20_000);

let app: Proc | null = null;
afterEach(async () => { await app?.stop(); app = null; });

const J = { "content-type": "application/json" };
async function api(path: string, body?: unknown, headers: Record<string, string> = J) {
  const res = await fetch(`${app!.url}${path}`, body === undefined ? { headers } : {
    method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, text, json, headers: res.headers };
}
async function start(thesis: string, env: Record<string, string> = {}) {
  app = await startSteelman(env);
  const res = await api("/api/runs", { thesis });
  expect(res.status).toBe(201);
  return res.json.run.id as string;
}
const run = async (id: string) => (await api(`/api/runs/${id}`, undefined, {})).json.run;
const settled = (id: string, timeout = 8000) => waitFor(async () => {
  const r = await run(id);
  return r.status === "done" || r.status === "error" ? r : null;
}, timeout);
const assistantMsgs = (r: any) => r.chat.filter((m: any) => m.role === "assistant");

describe("happy path", () => {
  test("a thesis is answered and a follow-up continues the same run", async () => {
    const id = await start("Tesla will dominate robotaxis");
    let r = await settled(id);
    expect(r.status).toBe("done");
    expect(r.error).toBeUndefined();
    expect(assistantMsgs(r)).toHaveLength(1);
    expect(assistantMsgs(r)[0].text).toContain("Reply to:");
    expect(assistantMsgs(r)[0].pending).toBe(false);
    expect(r.piSessionId).toStartWith("fake-");
    // The observability link opens this run's session directly.
    expect(decodeURIComponent(r.obsUrl)).toContain(`sid=${r.piSessionId}`);

    const f = await api(`/api/runs/${id}/messages`, { message: "and the bear case?" });
    expect(f.status).toBe(200);
    r = await waitFor(async () => { const x = await run(id); return x.status === "done" && assistantMsgs(x).length === 2 ? x : null; });
    expect(assistantMsgs(r)[1].text).toContain("and the bear case?");
  });

  test("non-streaming providers still produce a reply", async () => {
    const id = await start("NOSTREAM please");
    const r = await settled(id);
    expect(r.status).toBe("done");
    expect(assistantMsgs(r)[0].text).toBe("Delivered in one piece.");
  });
});

describe("B24 bad requests are the caller's error, not a crash", () => {
  test("invalid JSON, non-object JSON and missing fields return 400", async () => {
    const id = await start("ok");
    for (const path of ["/api/runs", `/api/runs/${id}/messages`]) {
      for (const body of ["{not json", "[1,2]".replace("[1,2]", "42"), "null"]) {
        const res = await api(path, body);
        expect(res.status).toBe(400);
        expect(res.json?.error).toBeString();
      }
    }
    expect((await api("/api/runs", {})).status).toBe(400);
    expect((await api("/api/runs", { thesis: "   " })).status).toBe(400);
    expect((await api("/api/runs/nope/messages", { message: "x" })).status).toBe(404);
  });
});

describe("B25 a rejected prompt fails the run immediately", () => {
  test("missing API key is reported in seconds, not after the agent timeout", async () => {
    const t0 = Date.now();
    const id = await start("NOKEY thesis", { STEELMAN_AGENT_TIMEOUT_MS: "60000" });
    const r = await settled(id, 5000);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.status).toBe("error");
    expect(r.error).toContain("No API key found");
    expect(r.chat.at(-1)).toMatchObject({ role: "system" });
    expect(r.chat.at(-1).text).toContain("No API key found");
  });
});

describe("B26 model failures are not reported as success", () => {
  test("provider errors on every attempt end the run as failed, with the reason", async () => {
    const id = await start("FAIL500 thesis");
    const seen = new Set<string>();
    const r = await waitFor(async () => {
      const x = await run(id); seen.add(x.status);
      return x.status === "done" || x.status === "error" ? x : null;
    }, 8000, 5);
    expect(r.status).toBe("error");
    expect(r.error).toContain("500 Internal Server Error");
    expect(r.chat.at(-1).role).toBe("system");
    // It never claimed to be finished while retries were still pending.
    expect(seen.has("done")).toBe(false);
    await sleep(300);
    expect((await run(id)).status).toBe("error");
  });

  test("a retry that succeeds ends as done, without flashing done or error in between", async () => {
    const id = await start("FLAKY thesis");
    const seen: string[] = [];
    const r = await waitFor(async () => {
      const x = await run(id); seen.push(x.status);
      return x.status === "done" || x.status === "error" ? x : null;
    }, 8000, 5);
    expect(r.status).toBe("done");
    expect(r.error).toBeUndefined();
    expect(assistantMsgs(r)[0].text).toBe("Recovered after a retry.");
    expect(seen.includes("error")).toBe(false);
    expect(seen.indexOf("done")).toBe(seen.length - 1);
  });

  test("an agent that exits mid-run fails the run", async () => {
    const id = await start("EXIT now");
    const r = await settled(id);
    expect(r.status).toBe("error");
    expect(r.error).toContain("stopped unexpectedly");
  });
});

describe("B27 the time limit applies per prompt", () => {
  test("a follow-up sent late in the session gets the full allowance", async () => {
    const id = await start("quick first answer", { STEELMAN_AGENT_TIMEOUT_MS: "1500" });
    expect((await settled(id)).status).toBe("done");
    await sleep(1000); // 1.0 s of the old process-wide 1.5 s budget is now gone
    const f = await api(`/api/runs/${id}/messages`, { message: "SLOW1000 follow-up" });
    expect(f.status).toBe(200);
    const r = await waitFor(async () => { const x = await run(id); return x.status !== "running" ? x : null; }, 6000);
    expect(r.status).toBe("done");
    expect(assistantMsgs(r)).toHaveLength(2);
  });

  test("a prompt that never answers times out with a clear error", async () => {
    const id = await start("HANG forever", { STEELMAN_AGENT_TIMEOUT_MS: "800" });
    const r = await settled(id, 5000);
    expect(r.status).toBe("error");
    expect(r.error).toBe("Agent timed out after 1s");
  });
});

describe("B28 follow-ups to a dead agent are refused", () => {
  test("409 with an explanation; the run is not left 'running'", async () => {
    const id = await start("HANG forever", { STEELMAN_AGENT_TIMEOUT_MS: "500" });
    await settled(id, 5000);
    await sleep(200); // let the killed process exit
    const before = await run(id);
    const f = await api(`/api/runs/${id}/messages`, { message: "are you there?" });
    expect(f.status).toBe(409);
    expect(f.json.error).toContain("no longer running");
    const after = await run(id);
    expect(after.status).toBe("error");
    expect(after.chat.length).toBe(before.chat.length);
  });
});

describe("B29 multi-step replies", () => {
  test("text from separate model messages is kept apart, and sources attach to the reply that used them", async () => {
    const id = await start("MULTI thesis");
    let r = await settled(id);
    expect(r.status).toBe("done");
    const [reply] = assistantMsgs(r);
    expect(assistantMsgs(r)).toHaveLength(1);
    expect(reply.text).toBe("Let me research this first.\n\n## Executive summary\n\nThe thesis is weaker than it looks.");
    expect(reply.references.map((x: any) => x.url)).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect(reply.pending).toBe(false);

    await api(`/api/runs/${id}/messages`, { message: "plain follow-up" });
    r = await waitFor(async () => { const x = await run(id); return x.status === "done" && assistantMsgs(x).length === 2 ? x : null; });
    expect(assistantMsgs(r)[1].references ?? []).toEqual([]);
  });
});

describe("B30 other websites cannot drive the API", () => {
  test("form-style and foreign-origin posts are refused; the product UI origin is allowed", async () => {
    app = await startSteelman();
    const evil = { origin: "https://evil.example" };
    // A "simple" cross-site POST (no preflight) used to create a run.
    expect((await api("/api/runs", JSON.stringify({ thesis: "spend their budget" }), { "content-type": "text/plain", ...evil })).status).toBe(403);
    expect((await api("/api/runs", JSON.stringify({ thesis: "x" }), { "content-type": "text/plain" })).status).toBe(415);
    const foreign = await api("/api/runs", { thesis: "x" }, { ...J, ...evil });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
    expect((await api("/health", undefined, {})).json.runs).toBe(0);

    const ui = await api("/api/runs", { thesis: "legit" }, { ...J, origin: "http://127.0.0.1:51730" });
    expect(ui.status).toBe(201);
    expect(ui.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:51730");
    // Reads from a foreign page get no CORS grant either.
    const read = await api(`/api/runs/${ui.json.run.id}`, undefined, evil);
    expect(read.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("the artifact and source endpoints still require the internal token", async () => {
    const id = await start("ok");
    expect((await api(`/api/runs/${id}/artifacts`, { ref: "x", title: "X" })).status).toBe(401);
    expect((await api(`/api/runs/${id}/references`, { references: [] })).status).toBe(401);
  });
});
