// Run state for the Steelman product: the in-memory runs, the product events
// they emit (persisted to disk and fanned out to SSE subscribers), and the
// operations that mutate a run. Nothing here knows about pi or HTTP routing.
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { OBS_AUTH_TOKEN, OBS_SERVER_URL, RUNS_DIR } from "./config.ts";
import { cleanRef, type Artifact, type ArtifactKind, type ChatMessage, type ProductEvent, type Reference, type Role, type RunSnapshot } from "../../shared/protocol.ts";

/** A live run: its wire snapshot plus server-only state. */
export interface Run extends RunSnapshot {
  // refs collected before the response they belong to has started streaming;
  // flushed onto the assistant message by appendChat. Not serialized.
  pendingRefs: Reference[];
  events: ProductEvent[];
  agent?: RunAgent;
}

/** Whatever drives a run's conversation; the run only needs to hand it follow-ups. */
export interface RunAgent {
  prompt(message: string): Promise<void>;
}

export const runs = new Map<string, Run>();
const subscribers = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();
const encoder = new TextEncoder();

export function snapshot(run: Run): RunSnapshot {
  const { agent: _agent, events: _events, pendingRefs: _pendingRefs, ...rest } = run;
  return rest;
}

function now() { return new Date().toISOString(); }

export function emit(run: Run, event: ProductEvent) {
  run.updatedAt = now();
  run.events.push(event);
  if (run.events.length > 500) run.events.splice(0, run.events.length - 500);
  persistRun(run);
  const frame = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  for (const sub of subscribers.get(run.id) || []) {
    try { sub.enqueue(encoder.encode(frame)); } catch { /* closed */ }
  }
}

export function setStatus(run: Run, status: Run["status"], message?: string) {
  run.status = status;
  emit(run, { type: "status", status, message });
}

export function appendChat(run: Run, role: Role, textValue: string, pending = false): ChatMessage {
  const message: ChatMessage = { id: randomUUID(), role, text: textValue, ts: now(), pending };
  // Attach any references collected before this response started streaming.
  if (role === "assistant" && run.pendingRefs.length) {
    message.references = run.pendingRefs.splice(0, run.pendingRefs.length);
  }
  run.chat.push(message);
  emit(run, { type: "chat", message });
  return message;
}

export function appendDelta(run: Run, id: string, delta: string) {
  const msg = run.chat.find((m) => m.id === id);
  if (msg) msg.text += delta;
  emit(run, { type: "chat_delta", id, delta });
}

export function addArtifact(run: Run, incoming: Partial<Artifact>): Artifact {
  const ref = cleanRef(incoming.ref || incoming.id || incoming.title || "artifact");
  const artifact: Artifact = {
    id: `${run.id}:${ref}`,
    ref,
    kind: (incoming.kind || "text") as ArtifactKind,
    title: incoming.title || ref,
    summary: incoming.summary || "",
    data: incoming.data ?? null,
    markdown: incoming.markdown || "",
    html: incoming.html || "",
    createdAt: incoming.createdAt || now(),
  };
  const idx = run.artifacts.findIndex((a) => a.ref === ref);
  if (idx >= 0) run.artifacts[idx] = artifact;
  else run.artifacts.push(artifact);
  emit(run, { type: "artifact", artifact });
  return artifact;
}

export function addReferences(run: Run, incoming: Array<Partial<Reference>>): Reference[] {
  const seen = new Set(run.references.map((r) => r.url));
  const fresh: Reference[] = [];
  for (const raw of incoming || []) {
    const url = String(raw?.url || "").trim();
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const ref: Reference = {
      url,
      title: String(raw?.title || url).slice(0, 200),
      source: raw?.source ? String(raw.source) : undefined,
    };
    run.references.push(ref);
    fresh.push(ref);
    if (run.references.length >= 40) break;
  }
  if (!fresh.length) return run.references;

  // Attach to the response currently being written. If the agent researched
  // before it started typing, no assistant message exists yet — buffer the refs
  // and appendChat flushes them onto the message when it's created.
  const current = [...run.chat].reverse().find((m) => m.role === "assistant" && m.pending);
  if (current) {
    current.references = [...(current.references || []), ...fresh];
    emit(run, { type: "message_refs", id: current.id, references: current.references });
  } else {
    run.pendingRefs.push(...fresh);
  }
  return run.references;
}

function persistRun(run: Run) {
  const file = path.join(RUNS_DIR, `${run.id}.json`);
  fs.writeFileSync(file, JSON.stringify(snapshot(run), null, 2));
}

function obsUrlFor(runId: string) {
  const u = new URL(OBS_SERVER_URL);
  if (OBS_AUTH_TOKEN) u.searchParams.set("token", OBS_AUTH_TOKEN);
  const view = process.env.STEELMAN_OBS_VIEW || "single";
  u.hash = new URLSearchParams({ view, pool: "product-steelman", tag: `run-${runId}` }).toString();
  return u.toString();
}

export function createRun(thesis: string): Run {
  const id = randomUUID().slice(0, 12);
  const run: Run = {
    id,
    thesis,
    status: "starting",
    createdAt: now(),
    updatedAt: now(),
    chat: [],
    artifacts: [],
    references: [],
    pendingRefs: [],
    events: [],
    obsUrl: obsUrlFor(id),
  };
  runs.set(id, run);
  appendChat(run, "user", thesis);
  emit(run, { type: "run", run: snapshot(run) });
  emit(run, { type: "obs", obsUrl: run.obsUrl });
  return run;
}

/** SSE response for one run: a snapshot frame, then live product events. */
export function subscribe(run: Run) {
  let controllerRef: ReadableStreamDefaultController<Uint8Array>;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      if (!subscribers.has(run.id)) subscribers.set(run.id, new Set());
      subscribers.get(run.id)!.add(controller);
      // Snapshot is the replay: it contains full chat, artifact, status, and
      // observability-link state. Do not replay historical chat_delta events on
      // reconnect, or the browser would append duplicate text to the snapshot.
      controller.enqueue(encoder.encode(`retry: 2000\nevent: run\ndata: ${JSON.stringify({ type: "run", run: snapshot(run) })}\n\n`));
      heartbeat = setInterval(() => {
        try { controller.enqueue(encoder.encode(": ping\n\n")); }
        catch { subscribers.get(run.id)?.delete(controller); }
      }, 15_000);
    },
    cancel() {
      if (heartbeat) clearInterval(heartbeat);
      subscribers.get(run.id)?.delete(controllerRef);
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
