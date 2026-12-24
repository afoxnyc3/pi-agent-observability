/**
 * scripts/seed-synthetic.ts — fill an observability server with synthetic,
 * production-scale telemetry (no real prompts, paths, or keys).
 *
 * Usage:
 *   OBS_AUTH_TOKEN=devtoken bun scripts/seed-synthetic.ts [--sessions 300] [--events 150000]
 *
 * Deterministic for a given --seed, so test runs are comparable.
 */
import * as crypto from "node:crypto";

const URL_ = process.env.OBS_SERVER_URL || "http://127.0.0.1:43190";
const TOK = process.env.OBS_AUTH_TOKEN || "devtoken";
const arg = (name: string, dflt: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : dflt;
};
const SESSIONS = arg("sessions", 300);
const TOTAL_EVENTS = arg("events", 150_000);
let seed = arg("seed", 42);
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)];
const uuid = () => {
  const b = Buffer.alloc(16); for (let i = 0; i < 16; i++) b[i] = Math.floor(rnd() * 256);
  return crypto.createHash("md5").update(b).digest("hex").replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5");
};

const POOLS = ["default", "manual-agent", "integration-v2", "product-steelman", "ci-nightly"];
const MODELS = [["anthropic", "claude-sonnet-4-5"], ["google", "gemini-3.5-flash"], ["openai", "gpt-5"], ["deepseek", "deepseek-v4-flash"]];
const TOOLS = ["bash", "read", "edit", "write", "grep", "steelman_research", "steelman_emit_artifact"];
const WORDS = "alpha beta gamma delta epsilon build test deploy refactor module handler queue stream render".split(" ");
const text = (n: number) => Array.from({ length: n }, () => pick(WORDS)).join(" ");

function sessionEvents(sid: string, count: number, endMs: number, meta: any) {
  const out: any[] = [];
  let seq = 0, turn = 0;
  const startMs = endMs - count * 400;
  const push = (type: string, payload: any) => out.push({
    event_id: uuid(), ts: new Date(startMs + seq * 400).toISOString(), type, session_id: sid, seq: seq++, payload, ...meta,
  });
  push("session_start", { reason: "startup" });
  while (seq < count - 1) {
    if (turn % 4 === 0) { push("agent_start", { prompt: text(8), images_count: 0 }); push("user_message", { text: text(12), images_count: 0 }); }
    push("turn_start", { turn_index: turn });
    const input = 2000 + turn * 350, output = 80 + Math.floor(rnd() * 400);
    const usage = { input, output, cache_read: turn ? input * 3 : 0, cache_write: turn ? 0 : input, total_tokens: input + output, cost_total: +(input * 3e-6 + output * 15e-6).toFixed(6) };
    const tool = pick(TOOLS), cid = `call_${seq}`;
    push("assistant_message", { text: text(20), thinking: "", tool_call_ids: [cid], stop_reason: "toolUse", usage, latency_ms: 900, prefill_ms: 300, generation_ms: 600, output_tps: Math.round(output / 0.6), turn_index: turn });
    push("tool_call", { tool_call_id: cid, tool_name: tool, args: { command: text(4) }, args_truncated: false });
    const isErr = rnd() < 0.04;
    push("tool_result", { tool_call_id: cid, tool_name: tool, content_text: text(30), content_truncated: false, is_error: isErr, details_summary: { exit_code: isErr ? 1 : 0 } });
    if (rnd() < 0.01) push("error", { message: "synthetic failure " + text(3), where: "tool" });
    push("turn_end", { turn_index: turn, usage });
    turn++;
  }
  push("session_shutdown", { reason: "quit" });
  return out;
}

async function post(batch: any[]) {
  const res = await fetch(`${URL_}/events`, { method: "POST", headers: { Authorization: `Bearer ${TOK}`, "Content-Type": "application/json" }, body: JSON.stringify(batch) });
  if (!res.ok) throw new Error(`seed POST failed: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()).ingested as number;
}

const now = Date.now();
let ingested = 0;
const t0 = performance.now();
// A long tail: most sessions are small, a few are very large.
const big = [20_000, 8_000, 5_000];
const rest = Math.max(20, Math.floor((TOTAL_EVENTS - big.reduce((a, b) => a + b, 0)) / Math.max(1, SESSIONS - big.length)));
for (let i = 0; i < SESSIONS; i++) {
  const count = i < big.length ? big[i] : Math.max(12, Math.floor(rest * (0.3 + rnd() * 1.4)));
  const [provider, model] = pick(MODELS);
  const pool = pick(POOLS);
  // Spread activity over three days; the first few sessions are "live".
  const endMs = i < 6 ? now - i * 4000 : now - Math.floor(rnd() * 72 * 3600_000);
  const meta = { cwd: `/work/project-${i % 17}`, pool, tags: [`team-${i % 5}`, i % 3 ? "batch" : "interactive"], agent_name: `agent-${String(i).padStart(3, "0")}`, provider, model };
  const events = sessionEvents(uuid(), count, endMs, meta);
  for (let j = 0; j < events.length; j += 500) ingested += await post(events.slice(j, j + 500));
}
console.log(`seeded ${ingested} events across ${SESSIONS} sessions in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
