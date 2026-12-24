// Process-wide configuration for the Steelman server, resolved once from env.
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const ROOT = path.resolve(import.meta.dir, "../../../..");
export const APP_ROOT = path.resolve(import.meta.dir, "../..");
export const PORT = Number(process.env.STEELMAN_PORT || 45210);
export const HOST = process.env.STEELMAN_HOST || "127.0.0.1";
export const BASE_URL = process.env.STEELMAN_APP_URL || `http://${HOST}:${PORT}`;
export const INTERNAL_TOKEN = process.env.STEELMAN_INTERNAL_TOKEN || randomUUID();
export const OBS_SERVER_URL = process.env.OBS_SERVER_URL || "http://127.0.0.1:43190";
export const OBS_AUTH_TOKEN = process.env.OBS_AUTH_TOKEN || "";
// Default the product agent to Gemini 3.5 Flash on Google. Override via env.
export const STEELMAN_MODEL = process.env.STEELMAN_AGENT_MODEL || "gemini-3.5-flash";
export const STEELMAN_PROVIDER = process.env.STEELMAN_AGENT_MODEL_PROVIDER || "google";
export const RUNS_DIR = path.join(APP_ROOT, "storage", "runs");
export const SESSION_DIR = path.join(APP_ROOT, ".sessions");

fs.mkdirSync(RUNS_DIR, { recursive: true });
fs.mkdirSync(SESSION_DIR, { recursive: true });
