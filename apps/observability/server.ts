/**
 * server.ts — process entry point for the observability server: reads config
 * from env, opens the SQLite store, and serves the app (app.ts) with Bun.
 * Static UI is served from apps/observability/public/.
 */

import * as path from "node:path";
import * as fs from "node:fs";
import { createApp } from "./app.js";
import { openStore } from "./db.js";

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

const store = openStore(DB_PATH);

console.log(`\n  pi-observability server v${VERSION}`);
console.log(`  UI:    ${OPEN_URL}`);
console.log(`  Token: ${AUTH_TOKEN}`);
console.log(`  DB:    ${DB_PATH}\n`);

const app = createApp({
  store,
  authToken: AUTH_TOKEN,
  version: VERSION,
  publicDir: path.join(import.meta.dir, "public"),
});

// ─── Boot ───────────────────────────────────────────────────────────────────

Bun.serve({
  port: PORT,
  hostname: HOST,
  fetch: app.fetch,
});

console.log(`  Listening on http://${HOST}:${PORT}`);
console.log(`  Open the UI →  ${OPEN_URL}\n`);
