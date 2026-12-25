// Drives one run through a `pi --mode rpc` child process: spawns it with the
// observability + product extensions and translates its JSONL event stream
// into run mutations.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { APP_ROOT, BASE_URL, INTERNAL_TOKEN, OBS_AUTH_TOKEN, OBS_SERVER_URL, ROOT, SESSION_DIR, STEELMAN_MODEL, STEELMAN_PROVIDER } from "./config.ts";
import { appendChat, appendDelta, emit, setStatus, type Run, type RunAgent } from "./runs.ts";

export function startAgent(run: Run, prompt: string) {
  const agent = new PiRpcAgent(run);
  run.agent = agent;
  agent.start().then(() => agent.prompt(prompt)).catch((err) => {
    run.error = err?.message || String(err);
    appendChat(run, "system", `Agent failed to start: ${run.error}`);
    setStatus(run, "error", run.error);
  });
}

class JsonlReader {
  private buffer = "";
  constructor(private onLine: (line: string) => void) {}
  push(chunk: Buffer | string) {
    this.buffer += chunk.toString();
    while (true) {
      const idx = this.buffer.indexOf("\n");
      if (idx === -1) break;
      let line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim()) this.onLine(line);
    }
  }
}

class PiRpcAgent implements RunAgent {
  private proc?: ChildProcessWithoutNullStreams;
  private currentAssistantId?: string;
  private started = false;

  constructor(private run: Run) {}

  async start() {
    const obsExt = path.join(ROOT, "extension", "pi-observability.ts");
    const productExt = path.join(APP_ROOT, "extension", "steelman-product.ts");
    const args = [
      "--mode", "rpc",
      "--session-dir", SESSION_DIR,
      "--no-builtin-tools",
      "-e", obsExt,
      "-e", productExt,
      "--o-pool", "product-steelman",
      "--o-tag", `product,steelman,run-${this.run.id}`,
      "--o-name", `steelman-${this.run.id}`,
    ];
    if (STEELMAN_PROVIDER) args.push("--provider", STEELMAN_PROVIDER);
    if (STEELMAN_MODEL) args.push("--model", STEELMAN_MODEL);

    const env = {
      ...process.env,
      OBS_SERVER_URL,
      OBS_AUTH_TOKEN,
      STEELMAN_RUN_ID: this.run.id,
      STEELMAN_APP_URL: BASE_URL,
      STEELMAN_INTERNAL_TOKEN: INTERNAL_TOKEN,
      OBS_POOL: "product-steelman",
      OBS_TAG: `product,steelman,run-${this.run.id}`,
      OBS_NAME: `steelman-${this.run.id}`,
      // Isolate jiti caches so concurrent product-agent runs do not contend
      // while compiling the TypeScript extensions.
      JITI_CACHE: "true",
      JITI_CACHE_DIR: path.join("/tmp", `steelman-jiti-${this.run.id}`),
    };

    this.proc = spawn(process.env.STEELMAN_PI_BIN || "pi", args, { cwd: APP_ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
    this.started = true;
    setStatus(this.run, "running", "Pi RPC agent started");

    const timeoutMs = Number(process.env.STEELMAN_AGENT_TIMEOUT_MS || 180_000);
    const timeout = setTimeout(() => {
      if (this.run.status === "running") {
        this.run.error = `Agent timed out after ${Math.round(timeoutMs / 1000)}s`;
        emit(this.run, { type: "error", message: this.run.error });
        setStatus(this.run, "error", this.run.error);
        this.proc?.kill("SIGTERM");
      }
    }, timeoutMs);

    const reader = new JsonlReader((line) => this.handleLine(line));
    this.proc.stdout.on("data", (d) => reader.push(d));
    this.proc.stderr.on("data", (d) => {
      const msg = d.toString().trim();
      if (msg) emit(this.run, { type: "tool", phase: "update", name: "pi-stderr", text: msg.slice(0, 2000) });
    });
    this.proc.on("error", (err) => {
      this.run.error = err.message;
      emit(this.run, { type: "error", message: err.message });
      setStatus(this.run, "error", err.message);
    });
    this.proc.on("close", (code) => {
      clearTimeout(timeout);
      if (this.run.status === "running") setStatus(this.run, code === 0 ? "done" : "error", `Pi exited with code ${code}`);
    });

    this.send({ type: "get_state", id: randomUUID() });
  }

  async prompt(message: string) {
    if (!this.started) await this.start();
    this.currentAssistantId = undefined;
    this.send({ id: randomUUID(), type: "prompt", message, streamingBehavior: "followUp" });
  }

  private send(obj: Record<string, unknown>) {
    this.proc?.stdin.write(JSON.stringify(obj) + "\n");
  }

  private handleLine(line: string) {
    let evt: any;
    try { evt = JSON.parse(line); } catch { return; }

    if (evt.type === "response" && evt.command === "get_state" && evt.data?.sessionId) {
      this.run.piSessionId = evt.data.sessionId;
      emit(this.run, { type: "obs", obsUrl: this.run.obsUrl, piSessionId: this.run.piSessionId });
      return;
    }

    if (evt.type === "extension_ui_request") return;

    if (evt.type === "agent_start") {
      setStatus(this.run, "running", "Analyzing thesis");
      return;
    }
    if (evt.type === "agent_end") {
      const msg = this.currentAssistantId ? this.run.chat.find((m) => m.id === this.currentAssistantId) : undefined;
      if (msg) msg.pending = false;
      setStatus(this.run, "done", "Steelman complete");
      return;
    }
    if (evt.type === "message_update") {
      const delta = evt.assistantMessageEvent;
      if (!delta) return;
      if (delta.type === "text_delta" && delta.delta) {
        if (!this.currentAssistantId) this.currentAssistantId = appendChat(this.run, "assistant", "", true).id;
        appendDelta(this.run, this.currentAssistantId, delta.delta);
      }
      if (delta.type === "thinking_delta" && delta.delta) {
        emit(this.run, { type: "thought_delta", delta: delta.delta });
      }
      return;
    }
    if (evt.type === "message_end" && evt.message?.role === "assistant") {
      const text = extractAssistantText(evt.message);
      if (!this.currentAssistantId && text) appendChat(this.run, "assistant", text);
      const msg = this.currentAssistantId ? this.run.chat.find((m) => m.id === this.currentAssistantId) : undefined;
      if (msg) msg.pending = false;
      return;
    }
    if (evt.type === "tool_execution_start") {
      emit(this.run, { type: "tool", phase: "start", name: evt.toolName, toolCallId: evt.toolCallId, text: JSON.stringify(evt.args || {}) });
      return;
    }
    if (evt.type === "tool_execution_update") {
      emit(this.run, { type: "tool", phase: "update", name: evt.toolName, toolCallId: evt.toolCallId, text: contentText(evt.partialResult?.content) });
      return;
    }
    if (evt.type === "tool_execution_end") {
      emit(this.run, { type: "tool", phase: "end", name: evt.toolName, toolCallId: evt.toolCallId, text: contentText(evt.result?.content), isError: !!evt.isError });
      return;
    }
    if (evt.type === "extension_error") {
      emit(this.run, { type: "error", message: evt.error || "extension error" });
    }
  }
}

function contentText(content: any): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => b?.text || b?.content || "").join("\n").trim();
  return JSON.stringify(content);
}

function extractAssistantText(message: any): string {
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) return message.content.filter((b: any) => b.type === "text").map((b: any) => b.text || "").join("\n").trim();
  return "";
}
