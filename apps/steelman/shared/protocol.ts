/**
 * The Steelman product wire contract: the shapes that travel between the
 * product extension (running inside pi), the Steelman server, and the web UI.
 *
 * This is the only place these are declared. The server, the extension, the
 * web app and the validation script all import from here; change a shape here
 * first. Type-only for the web app (nothing here is bundled into it).
 */

// ─── Artifacts ──────────────────────────────────────────────────────────────

export const ARTIFACT_KINDS = ["text", "table", "bar-chart", "pie-chart", "html", "trend", "scorecard", "risk-map"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface Artifact {
  id: string;
  ref: string;
  kind: ArtifactKind;
  title: string;
  summary?: string;
  /** Shape depends on `kind`; interpreted by the renderer for that kind. */
  data?: unknown;
  markdown?: string;
  html?: string;
  createdAt: string;
}

/** Normalise an artifact ref ("@Risk Table!" → "risk-table"). Applied on both ends. */
export function cleanRef(value: string): string {
  return String(value || "artifact").replace(/^@+/, "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "artifact";
}

// ─── Chat ───────────────────────────────────────────────────────────────────

export type Role = "user" | "assistant" | "system";

export interface Reference {
  url: string;
  title: string;
  source?: string;
}

export interface ChatMessage {
  id: string;
  role: Role;
  text: string;
  ts: string;
  pending?: boolean;
  references?: Reference[];
}

// ─── Runs ───────────────────────────────────────────────────────────────────

export type RunStatus = "starting" | "running" | "done" | "error";

/** A run as the server returns it over HTTP, sends it over SSE, and persists it. */
export interface RunSnapshot {
  id: string;
  thesis: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  chat: ChatMessage[];
  artifacts: Artifact[];
  references: Reference[];
  obsUrl: string;
  piSessionId?: string;
  error?: string;
}

// ─── SSE product events (GET /api/runs/:id/stream) ──────────────────────────

export type ProductEvent =
  | { type: "run"; run: RunSnapshot }
  | { type: "chat"; message: ChatMessage }
  | { type: "chat_delta"; id: string; delta: string }
  | { type: "thought_delta"; delta: string }
  | { type: "artifact"; artifact: Artifact }
  | { type: "message_refs"; id: string; references: Reference[] }
  | { type: "status"; status: RunStatus; message?: string }
  | { type: "tool"; phase: "start" | "update" | "end"; name: string; toolCallId?: string; text?: string; isError?: boolean }
  | { type: "obs"; obsUrl: string; piSessionId?: string }
  | { type: "error"; message: string };
