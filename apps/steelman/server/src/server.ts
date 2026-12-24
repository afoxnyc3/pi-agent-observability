// HTTP surface of the Steelman server: routing, request parsing, auth for the
// agent-facing internal routes. Run state lives in runs.ts, the pi process in
// pi-agent.ts.
import { HOST, INTERNAL_TOKEN, OBS_SERVER_URL, PORT, STEELMAN_MODEL, STEELMAN_PROVIDER } from "./config.ts";
import { startAgent } from "./pi-agent.ts";
import { addArtifact, addReferences, appendChat, createRun, runs, setStatus, snapshot, subscribe } from "./runs.ts";

function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*", ...extraHeaders },
  });
}

function text(body: string, status = 200, contentType = "text/plain; charset=utf-8") {
  return new Response(body, { status, headers: { "content-type": contentType, "access-control-allow-origin": "*" } });
}

function buildPrompt(thesis: string) {
  return `Investment thesis to steelman against:\n\n${thesis}\n\nDeliver the strongest counterargument. Use research when useful. Create structured artifacts with steelman_emit_artifact and cite them in chat with @refs.`;
}

/** Agent-facing routes are callable only by the pi process we spawned. */
function internalAuthOk(req: Request) {
  const auth = req.headers.get("authorization") || "";
  return !INTERNAL_TOKEN || auth === `Bearer ${INTERNAL_TOKEN}`;
}

async function parseJson(req: Request) {
  const txt = await req.text();
  return txt ? JSON.parse(txt) : {};
}

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const method = req.method.toUpperCase();

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Authorization, Content-Type",
    }});
  }

  if (url.pathname === "/health") return json({ ok: true, app: "steelman", runs: runs.size });

  if (url.pathname === "/api/runs" && method === "POST") {
    const body = await parseJson(req);
    const thesis = String(body.thesis || "").trim();
    if (!thesis) return json({ error: "thesis is required" }, 400);
    const run = createRun(thesis);
    startAgent(run, buildPrompt(thesis));
    return json({ run: snapshot(run) }, 201);
  }

  const runMatch = url.pathname.match(/^\/api\/runs\/([^/]+)$/);
  if (runMatch && method === "GET") {
    const run = runs.get(runMatch[1]);
    if (!run) return json({ error: "run not found" }, 404);
    return json({ run: snapshot(run) });
  }

  const streamMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/stream$/);
  if (streamMatch && method === "GET") {
    const run = runs.get(streamMatch[1]);
    if (!run) return json({ error: "run not found" }, 404);
    return subscribe(run);
  }

  const msgMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/messages$/);
  if (msgMatch && method === "POST") {
    const run = runs.get(msgMatch[1]);
    if (!run) return json({ error: "run not found" }, 404);
    const body = await parseJson(req);
    const message = String(body.message || "").trim();
    if (!message) return json({ error: "message is required" }, 400);
    appendChat(run, "user", message);
    setStatus(run, "running", "Queued follow-up");
    await run.agent?.prompt(message);
    return json({ run: snapshot(run) });
  }

  const artifactMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/artifacts$/);
  if (artifactMatch && method === "POST") {
    if (!internalAuthOk(req)) return json({ error: "unauthorized" }, 401);
    const run = runs.get(artifactMatch[1]);
    if (!run) return json({ error: "run not found" }, 404);
    const body = await parseJson(req);
    const artifact = addArtifact(run, body);
    return json({ artifact }, 201);
  }

  const referenceMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/references$/);
  if (referenceMatch && method === "POST") {
    if (!internalAuthOk(req)) return json({ error: "unauthorized" }, 401);
    const run = runs.get(referenceMatch[1]);
    if (!run) return json({ error: "run not found" }, 404);
    const body = await parseJson(req);
    const incoming = Array.isArray(body) ? body : Array.isArray(body?.references) ? body.references : [body];
    const references = addReferences(run, incoming);
    return json({ references }, 201);
  }

  return text("not found", 404);
}

Bun.serve({
  hostname: HOST,
  port: PORT,
  // Product run streams can be quiet while the agent is thinking/researching.
  // Keep SSE connections alive rather than letting Bun's default 10s idle
  // timeout sever the UI before final artifacts/chat arrive.
  idleTimeout: 255,
  fetch: handle,
});
console.log(`Steelman server listening on http://${HOST}:${PORT}`);
console.log("Mode: pi-rpc");
console.log(`Model: ${STEELMAN_MODEL}${STEELMAN_PROVIDER ? ` (provider=${STEELMAN_PROVIDER})` : ""}`);
console.log(`Observability: ${OBS_SERVER_URL} pool=product-steelman`);
