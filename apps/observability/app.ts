/**
 * app.ts — the observability HTTP + SSE application, independent of process
 * boot. `createApp()` takes its collaborators as arguments and returns a
 * fetch handler, so it can be served by Bun.serve (server.ts) or called
 * directly. Hand-rolled routing; all SSE subscriber state is per app instance.
 */

import type { Store } from "./db.js";
import { MAX_REQUEST_BYTES } from "../../shared/types.js";
import type { ObsEvent } from "../../shared/types.js";

export interface AppConfig {
  store: Store;
  /** Bearer / ?token= value required on every non-static route. */
  authToken: string;
  /** Reported by /health and the SSE hello frame. */
  version: string;
  /** Directory the static UI is served from. */
  publicDir: string;
}

export interface App {
  fetch(req: Request): Promise<Response>;
  /** Stop the SSE heartbeat timer. */
  close(): void;
}

interface SSESubscriber {
  id: number;
  controller: ReadableStreamDefaultController<Uint8Array>;
  pool?: string;
  tag?: string;
  session_id?: string;
}

// ─── Stateless helpers ──────────────────────────────────────────────────────

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  });
}

// ─── Request body reader with size cap ─────────────────────────────────────

async function readBody(req: Request): Promise<string> {
  const len = parseInt(req.headers.get("content-length") ?? "0", 10);
  if (len > MAX_REQUEST_BYTES) {
    throw new Error("Payload too large");
  }
  return await req.text();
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

// ─── Routing helpers ────────────────────────────────────────────────────────

/** Match /sessions/<session_id>/events */
function matchSessionEvents(pathname: string): string | null {
  const m = pathname.match(/^\/sessions\/([^/]+)\/events$/);
  return m ? m[1] : null;
}

/** Match /sessions/<session_id>/stats */
function matchSessionStats(pathname: string): string | null {
  const m = pathname.match(/^\/sessions\/([^/]+)\/stats$/);
  return m ? m[1] : null;
}

// ─── App ────────────────────────────────────────────────────────────────────

export function createApp({ store, authToken, version, publicDir }: AppConfig): App {
  const startTime = Date.now();

  // ─── SSE subscriber registry ──────────────────────────────────────────────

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
  const heartbeat = setInterval(() => {
    const ping = ": ping\n\n";
    for (const sub of subscribers.values()) {
      pushSSE(sub, ping);
    }
  }, 15_000);

  function checkAuth(req: Request): boolean {
    // Check Authorization header
    const auth = req.headers.get("authorization");
    if (auth) {
      const parts = auth.split(" ");
      if (parts.length === 2 && parts[0].toLowerCase() === "bearer" && parts[1] === authToken) {
        return true;
      }
      return false;
    }
    // Check ?token= query param
    const url = new URL(req.url);
    const qToken = url.searchParams.get("token");
    if (qToken && qToken === authToken) return true;

    return false;
  }

  /**
   * Ingest a single event: persist it, then broadcast to SSE if it was new.
   * Returns the event_id if ingested, null if duplicate.
   */
  function ingestEvent(event: ObsEvent): string | null {
    if (!store.ingest(event)) return null;
    broadcastEvent(event);
    return event.event_id;
  }

  function serveStatic(pathname: string): Response {
    // Remove leading slash and guard against path traversal
    const safe = pathname.replace(/^\/+/, "").replace(/\.\./g, "");
    const filePath = `${publicDir}/${safe}`;
    const file = Bun.file(filePath);
    const mimeKey = safe.slice(safe.lastIndexOf(".")) || ".html";
    return new Response(file, {
      headers: { "content-type": MIME[mimeKey] ?? "application/octet-stream" },
    });
  }

  // ─── Main handler ─────────────────────────────────────────────────────────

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
        const totals = store.totals();
        return jsonResponse({
          ok: true,
          version: version,
          uptime_s: Math.round((Date.now() - startTime) / 1000),
          events_total: totals.events_total,
          sessions_total: totals.sessions_total,
        });
      } catch (err: any) {
        return jsonResponse({ ok: false, error: err.message }, 500);
      }
    }

    if (pathname === "/favicon.ico") {
      return new Response(null, { status: 204 });
    }

    if (pathname === "/" || pathname === "/index.html") {
      return serveStatic("index.html");
    }

    if (pathname.match(/\.(js|css|svg|png|ico)$/)) {
      return serveStatic(pathname.replace(/^\//, ""));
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

      const events: ObsEvent[] = Array.isArray(parsed) ? parsed : [parsed];
      const ingested: string[] = [];
      const rejected: string[] = [];

      for (const evt of events) {
        if (!evt || typeof evt !== "object" || !evt.event_id || !evt.type) {
          rejected.push(evt?.event_id ?? "unknown");
          continue;
        }
        // Normalize defaults
        evt.pool = evt.pool ?? "default";
        evt.tags = evt.tags ?? [];
        evt.seq = typeof evt.seq === "number" ? evt.seq : 0;
        evt.cwd = evt.cwd ?? "";

        const ingestedId = ingestEvent(evt as ObsEvent);
        if (ingestedId) {
          ingested.push(ingestedId);
        } else {
          rejected.push(evt.event_id);
        }
      }

      return jsonResponse({ ingested: ingested.length, rejected });
    }

    // ── GET /sessions ──────────────────────────────────────────────────────
    if (pathname === "/sessions" && method === "GET") {
      const pool = url.searchParams.get("pool") ?? "";
      const tag = url.searchParams.get("tag") ?? "";
      const since = url.searchParams.get("since") ?? "";
      const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "50", 10), 200);

      try {
        // Filter by `since` in application code (optional low-frequency filter)
        const sessions = store
          .listSessions({ pool, tag, limit })
          .filter((s) => !since || s.last_ts >= since);

        return jsonResponse({ sessions });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ── GET /sessions/:session_id/events ───────────────────────────────────
    const sidEvents = matchSessionEvents(pathname);
    if (sidEvents && method === "GET") {
      const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "200", 10), 1000);
      const beforeSeq = url.searchParams.get("before_seq");
      const sinceSeq = url.searchParams.get("since_seq");
      const type = url.searchParams.get("type") ?? "";

      try {
        const events = sinceSeq !== null
          ? store.eventsSince(sidEvents, { sinceSeq: parseInt(sinceSeq, 10), type, limit })
          : store.eventsBefore(sidEvents, { beforeSeq: beforeSeq ? parseInt(beforeSeq, 10) : null, type, limit });
        return jsonResponse({ events });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ── GET /sessions/:session_id/stats ────────────────────────────────────
    const sidStats = matchSessionStats(pathname);
    if (sidStats && method === "GET") {
      try {
        return jsonResponse(store.sessionStats(sidStats));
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
          const hello = JSON.stringify({ server: "pi-observability", version: version });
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

  return { fetch: handle, close: () => clearInterval(heartbeat) };
}
