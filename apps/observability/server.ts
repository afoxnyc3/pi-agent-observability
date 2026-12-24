/**
 * server.ts — Bun HTTP + SSE + SQLite observability server.
 *
 * Single-file server. Hand-rolled routing. Uses bun:sqlite via db.ts.
 * Serves static UI from apps/observability/public/.
 */

import { Database } from "bun:sqlite";
import * as path from "node:path";
import * as fs from "node:fs";
import { createDb, prepare, toRow, toSessionRow, rowToSession, rowToEvent } from "./db.js";
import { MAX_REQUEST_BYTES } from "../../shared/types.js";
import type { ObsEvent } from "../../shared/types.js";

// ─── Config ─────────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.OBS_PORT ?? "43190", 10);
const HOST = process.env.OBS_HOST ?? "127.0.0.1";
// Resolve database path: if OBS_DB_PATH env is set, use it as is.
// Otherwise, default to the "db/obs.db" directory relative to the project root.
const PROJECT_ROOT = path.resolve(import.meta.dir, "../..");
const DEFAULT_DB_PATH = path.join(PROJECT_ROOT, "db", "obs.db");
const DB_PATH = process.env.OBS_DB_PATH ?? DEFAULT_DB_PATH;

// Ensure parent folder exists (e.g. "db/" directory) before initializing SQLite
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const AUTH_TOKEN = process.env.OBS_AUTH_TOKEN ?? crypto.randomUUID?.() ?? "dev";
const VERSION = "0.1.0";
// Browser-openable UI URL with the token baked in. The UI's API + SSE calls are
// auth-walled, so opening the bare host:port (no ?token=) yields a blank UI.
// Print this so copy/paste straight from the boot banner just works.
const OPEN_URL = `http://${HOST}:${PORT}/?token=${encodeURIComponent(AUTH_TOKEN)}`;

// ─── Init ───────────────────────────────────────────────────────────────────

const db: Database = createDb(DB_PATH);
const q = prepare(db);
const startTime = Date.now();

console.log(`\n  pi-observability server v${VERSION}`);
console.log(`  UI:    ${OPEN_URL}`);
console.log(`  Token: ${AUTH_TOKEN}`);
console.log(`  DB:    ${DB_PATH}\n`);

// ─── SSE subscriber registry ────────────────────────────────────────────────

interface SSESubscriber {
  id: number;
  controller: ReadableStreamDefaultController<Uint8Array>;
  pool?: string;
  tag?: string;
  session_id?: string;
}

let nextSubId = 1;
const subscribers = new Map<number, SSESubscriber>();

function addSubscriber(
  controller: ReadableStreamDefaultController<Uint8Array>,
  pool?: string,
  tag?: string,
  session_id?: string,
): number {
  const id = nextSubId++;
  subscribers.set(id, { id, controller, pool, tag, session_id });
  return id;
}

function removeSubscriber(id: number) {
  subscribers.delete(id);
}

/** Push an SSE-formatted event to one subscriber. Returns false if closed. */
function pushSSE(sub: SSESubscriber, data: string): boolean {
  try {
    sub.controller.enqueue(new TextEncoder().encode(data));
    return true;
  } catch {
    removeSubscriber(sub.id);
    return false;
  }
}

/** Broadcast an event to all SSE subscribers matching the event's pool/tags/session. */
function broadcastEvent(event: ObsEvent) {
  const payload = JSON.stringify(event);
  const frame = `event: event\ndata: ${payload}\n\n`;
  for (const sub of subscribers.values()) {
    if (sub.pool && sub.pool !== event.pool) continue;
    if (sub.tag && (!event.tags || !event.tags.includes(sub.tag))) continue;
    if (sub.session_id && sub.session_id !== event.session_id) continue;
    pushSSE(sub, frame);
  }
}

// Heartbeat every 15s
setInterval(() => {
  const ping = ": ping\n\n";
  for (const sub of subscribers.values()) {
    pushSSE(sub, ping);
  }
}, 15_000);

// ─── Helpers ────────────────────────────────────────────────────────────────

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  });
}

function textResponse(body: string, status: number, contentType: string): Response {
  return new Response(body, {
    status,
    headers: { "content-type": contentType, "access-control-allow-origin": "*" },
  });
}

function readTokenFromQuery(url: URL): string | null {
  return url.searchParams.get("token");
}

function checkAuth(req: Request): boolean {
  // Check Authorization header
  const auth = req.headers.get("authorization");
  if (auth) {
    const parts = auth.split(" ");
    if (parts.length === 2 && parts[0].toLowerCase() === "bearer" && parts[1] === AUTH_TOKEN) {
      return true;
    }
    return false;
  }
  // Check ?token= query param
  const url = new URL(req.url);
  const qToken = url.searchParams.get("token");
  if (qToken && qToken === AUTH_TOKEN) return true;

  return false;
}

/**
 * Ingest a single event: insert into DB, upsert session, broadcast to SSE.
 * Returns the event_id if ingested, null if duplicate.
 */
function ingestEvent(event: ObsEvent): string | null {
  const row = toRow(event);
  const result = q.insertEvent.run(row);
  const isNew = result.changes > 0;
  // A duplicate (same event_id, or same (session_id, seq)) carries nothing new,
  // so it must not touch the session row: doing so could create a session that
  // owns no events.
  if (isNew) q.upsertSession.run(toSessionRow(event));
  return isNew ? event.event_id : null;
}

// Event types are an open set (new ones ingest without a server change), but
// the name is used as an identifier downstream, so keep it to a safe shape.
const EVENT_TYPE_RE = /^[a-z][a-z0-9_]{0,63}$/;

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const optionalString = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

/**
 * Validate one inbound event and normalize its optional fields. Returns the
 * reason it is unusable, or null when it is safe to store. Nothing reaches
 * SQLite unvalidated: a single malformed event used to fail the whole request
 * with a 500 (leaving the batch half-ingested) or store a row that broke every
 * reader of /sessions.
 */
function normalizeEvent(evt: any): string | null {
  if (!evt || typeof evt !== "object" || Array.isArray(evt)) return "event must be an object";
  if (!isNonEmptyString(evt.event_id)) return "event_id is required";
  if (!isNonEmptyString(evt.type) || !EVENT_TYPE_RE.test(evt.type)) return "type must be a lowercase identifier";
  if (!isNonEmptyString(evt.session_id)) return "session_id is required";
  if (!isNonEmptyString(evt.ts) || Number.isNaN(Date.parse(evt.ts))) return "ts must be an ISO-8601 timestamp";
  if (!Number.isInteger(evt.seq) || evt.seq < 0) return "seq must be a non-negative integer";
  // Sorting and the `since` filter compare timestamps as strings, so store one canonical form.
  evt.ts = new Date(evt.ts).toISOString();
  evt.pool = isNonEmptyString(evt.pool) ? evt.pool : "default";
  evt.tags = Array.isArray(evt.tags) ? evt.tags.filter(isNonEmptyString) : [];
  evt.cwd = typeof evt.cwd === "string" ? evt.cwd : "";
  evt.agent_name = optionalString(evt.agent_name);
  evt.session_file = optionalString(evt.session_file);
  evt.provider = optionalString(evt.provider);
  evt.model = optionalString(evt.model);
  if (evt.payload === undefined || evt.payload === null) evt.payload = {};
  return null;
}

/** Parse an integer query param, falling back to `dflt` and clamping to [min, max]. */
function intParam(raw: string | null, dflt: number, min: number, max: number): number {
  if (raw === null || raw.trim() === "") return dflt;
  const n = Number(raw);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

// ─── Request body reader with size cap ─────────────────────────────────────

async function readBody(req: Request): Promise<string> {
  const len = parseInt(req.headers.get("content-length") ?? "0", 10);
  if (len > MAX_REQUEST_BYTES) {
    throw new Error("Payload too large");
  }
  // Content-Length is optional (chunked uploads), so measure what actually arrived.
  const body = await req.text();
  if (Buffer.byteLength(body, "utf8") > MAX_REQUEST_BYTES) {
    throw new Error("Payload too large");
  }
  return body;
}

// ─── MIME types for static files ────────────────────────────────────────────

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const PUBLIC_DIR = path.join(import.meta.dir, "public");

function serveStatic(pathname: string): Response | null {
  let rel: string;
  try {
    rel = decodeURIComponent(pathname).replace(/^\/+/, "");
  } catch {
    return null;
  }
  // Resolve, then require the result to stay inside public/ and to exist.
  const filePath = path.resolve(PUBLIC_DIR, rel);
  if (rel.includes("\0") || !filePath.startsWith(PUBLIC_DIR + path.sep)) return null;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const mimeKey = path.extname(filePath) || ".html";
  return new Response(Bun.file(filePath), {
    headers: { "content-type": MIME[mimeKey] ?? "application/octet-stream" },
  });
}

// ─── Routing helpers ────────────────────────────────────────────────────────

/** Session ids arrive percent-encoded in the path (they are not always UUIDs). */
function decodeSegment(seg: string): string | null {
  try {
    return decodeURIComponent(seg);
  } catch {
    return null;
  }
}

/** Match /sessions/<session_id>/events */
function matchSessionEvents(pathname: string): string | null {
  const m = pathname.match(/^\/sessions\/([^/]+)\/events$/);
  return m ? decodeSegment(m[1]) : null;
}

/** Match /sessions/<session_id>/stats */
function matchSessionStats(pathname: string): string | null {
  const m = pathname.match(/^\/sessions\/([^/]+)\/stats$/);
  return m ? decodeSegment(m[1]) : null;
}

/** Match /sessions/<session_id> */
function matchSession(pathname: string): string | null {
  const m = pathname.match(/^\/sessions\/([^/]+)$/);
  return m ? decodeSegment(m[1]) : null;
}

// ─── Main handler ───────────────────────────────────────────────────────────

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const pathname = url.pathname;
  const method = req.method.toUpperCase();

  // OPTIONS — CORS preflight
  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "Authorization, Content-Type",
      },
    });
  }

  // ── Unauthenticated routes ─────────────────────────────────────────────
  if (pathname === "/health") {
    if (method !== "GET") return jsonResponse({ error: "method not allowed" }, 405);

    try {
      const totals = q.countTotals.get() as any;
      return jsonResponse({
        ok: true,
        version: VERSION,
        uptime_s: Math.round((Date.now() - startTime) / 1000),
        events_total: totals.events_total ?? 0,
        sessions_total: totals.sessions_total ?? 0,
      });
    } catch (err: any) {
      return jsonResponse({ ok: false, error: err.message }, 500);
    }
  }

  if (pathname === "/favicon.ico") {
    return new Response(null, { status: 204 });
  }

  if (pathname === "/" || pathname === "/index.html") {
    return serveStatic("index.html") ?? textResponse("not found", 404, "text/plain");
  }

  if (pathname.match(/\.(js|css|svg|png|ico)$/)) {
    return serveStatic(pathname) ?? textResponse("not found", 404, "text/plain");
  }

  // ── Auth wall for everything else ──────────────────────────────────────
  if (!checkAuth(req)) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  // ── POST /events ───────────────────────────────────────────────────────
  if (pathname === "/events" && method === "POST") {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err: any) {
      return jsonResponse({ error: err.message }, 413);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      return jsonResponse({ error: "invalid JSON" }, 400);
    }

    const events: any[] = Array.isArray(parsed) ? parsed : [parsed];
    const rejected: string[] = [];
    const reasons: Record<string, string> = {};
    const accepted: ObsEvent[] = [];

    const reject = (evt: any, reason: string) => {
      const id = typeof evt?.event_id === "string" && evt.event_id ? evt.event_id : "unknown";
      rejected.push(id);
      reasons[id] = reason;
    };

    // One transaction per request: a batch is stored (and its sessions updated)
    // atomically, and a storage error can no longer leave it half-ingested.
    try {
      db.transaction(() => {
        for (const evt of events) {
          const invalid = normalizeEvent(evt);
          if (invalid) {
            reject(evt, invalid);
            continue;
          }
          if (ingestEvent(evt as ObsEvent)) accepted.push(evt as ObsEvent);
          else reject(evt, "duplicate event_id or (session_id, seq)");
        }
      })();
    } catch (err: any) {
      console.error("[ingest] storage error:", err?.message ?? err);
      return jsonResponse({ error: "failed to store events" }, 500);
    }

    // Broadcast only after the transaction has committed.
    for (const evt of accepted) broadcastEvent(evt);

    return jsonResponse({ ingested: accepted.length, rejected, reasons });
  }

  // ── GET /sessions ──────────────────────────────────────────────────────
  if (pathname === "/sessions" && method === "GET") {
    const pool = url.searchParams.get("pool") ?? "";
    const tag = url.searchParams.get("tag") ?? "";
    const since = url.searchParams.get("since") ?? "";
    const limit = intParam(url.searchParams.get("limit"), 50, 1, 200);

    try {
      const rows = q.listSessions.all({ $pool: pool, $tag: tag, $limit: limit }) as any[];

      // Filter by `since` in application code (optional low-frequency filter)
      const sessions = rows
        .filter((r) => !since || r.last_ts >= since)
        .map(rowToSession);

      return jsonResponse({ sessions });
    } catch (err: any) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // ── GET /sessions/:session_id/events ───────────────────────────────────
  const sidEvents = matchSessionEvents(pathname);
  if (sidEvents && method === "GET") {
    const limit = intParam(url.searchParams.get("limit"), 200, 1, 1000);
    const beforeSeq = url.searchParams.get("before_seq");
    const sinceSeq = url.searchParams.get("since_seq");
    const type = url.searchParams.get("type") ?? "";

    try {
      if (sinceSeq !== null) {
        // Forward resync: seq > since_seq, ascending
        const rows = q.getSessionEventsSince.all({
          $session_id: sidEvents,
          $limit: limit,
          $since_seq: intParam(sinceSeq, -1, -1, Number.MAX_SAFE_INTEGER),
          $type: type,
        }) as any[];
        return jsonResponse({ events: rows.map(rowToEvent) });
      }

      const rows = q.getSessionEvents.all({
        $session_id: sidEvents,
        $limit: limit,
        $before_seq: beforeSeq ? intParam(beforeSeq, Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER) : null,
        $type: type,
      }) as any[];

      const events = rows.map(rowToEvent);
      // Return in ascending seq order for display
      events.reverse();
      return jsonResponse({ events });
    } catch (err: any) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // ── GET /sessions/:session_id/stats ────────────────────────────────────
  const sidStats = matchSessionStats(pathname);
  if (sidStats && method === "GET") {
    try {
      const row = q.getSessionStats.get({ $session_id: sidStats }) as any;
      const ctx = q.getSessionContext.get({ $session_id: sidStats }) as any;
      return jsonResponse({
        total_tokens: row.total_tokens ?? 0,
        input_tokens: row.input_tokens ?? 0,
        output_tokens: row.output_tokens ?? 0,
        total_cost: row.total_cost ?? 0,
        cache_read_tokens: row.cache_read_tokens ?? 0,
        cache_write_tokens: row.cache_write_tokens ?? 0,
        error_count: row.error_count ?? 0,
        max_seq: (q.maxSeq.get({ $session_id: sidStats }) as any)?.max_seq ?? -1,
        latest_input: ctx?.latest_input ?? null,
        latest_ts: ctx?.latest_ts ?? null,
      });
    } catch (err: any) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // ── GET /sessions/:session_id ──────────────────────────────────────────
  const sidOne = matchSession(pathname);
  if (sidOne && method === "GET") {
    try {
      const row = q.getSession.get({ $session_id: sidOne }) as any;
      if (!row) return jsonResponse({ error: "session not found" }, 404);
      return jsonResponse({ session: rowToSession(row) });
    } catch (err: any) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // ── GET /events/stream (SSE) ──────────────────────────────────────────
  if (pathname === "/events/stream" && method === "GET") {
    const streamPool = url.searchParams.get("pool") ?? undefined;
    const streamTag = url.searchParams.get("tag") ?? undefined;
    const streamSession = url.searchParams.get("session_id") ?? undefined;

    let subId: number;

    const stream = new ReadableStream({
      start(controller) {
        subId = addSubscriber(controller, streamPool, streamTag, streamSession);

        // Initial hello
        const hello = JSON.stringify({ server: "pi-observability", version: VERSION });
        controller.enqueue(new TextEncoder().encode(`retry: 5000\nevent: hello\ndata: ${hello}\n\n`));
      },
      cancel() {
        removeSubscriber(subId!);
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "connection": "keep-alive",
        "access-control-allow-origin": "*",
      },
    });
  }

  // ── 404 ─────────────────────────────────────────────────────────────────
  return jsonResponse({ error: "not found" }, 404);
}

// ─── Boot ───────────────────────────────────────────────────────────────────

Bun.serve({
  port: PORT,
  hostname: HOST,
  // Bun closes idle connections after 10 s by default; SSE heartbeats are 15 s apart.
  idleTimeout: 255,
  maxRequestBodySize: MAX_REQUEST_BYTES,
  // Never fall through to Bun's HTML error page (it prints source and stack).
  development: false,
  fetch: handle,
  error(err) {
    console.error("[server] unhandled error:", err?.message ?? err);
    return jsonResponse({ error: "internal server error" }, 500);
  },
});

console.log(`  Listening on http://${HOST}:${PORT}`);
console.log(`  Open the UI →  ${OPEN_URL}\n`);
