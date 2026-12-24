#!/usr/bin/env bun
/**
 * Scripted stand-in for `pi --mode rpc`, used by the Steelman tests.
 *
 * It speaks the same JSONL protocol the real agent does (shapes captured from
 * pi 1.11.0) and picks a scenario from a keyword in the prompt:
 *
 *   NOKEY     prompt rejected up front (response success:false)
 *   FAIL500   every model call fails; three attempts, then auto_retry_end
 *   FLAKY     first model call fails, the retry succeeds
 *   HANG      accepts the prompt and never answers
 *   SLOW<ms>  answers after <ms>
 *   EXIT      process exits (code 3) without answering
 *   MULTI     text, a "research" step that posts sources, then more text
 *   NOSTREAM  whole reply delivered in message_end, no deltas
 *   XSSPROBE  reply containing raw HTML and a link crafted to break out of href
 *   (default) streams "Reply to: <prompt>"
 */
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sessionId = `fake-${process.pid}`;

async function say(text: string, stream = true) {
  out({ type: "message_start", message: { role: "assistant", content: [] } });
  if (stream) {
    for (const part of text.match(/[\s\S]{1,12}/g) ?? []) {
      out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: part } });
    }
  }
  out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
}

function modelError(message: string) {
  out({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: message } });
}

async function postSources(refs: Array<{ url: string; title: string }>) {
  const base = process.env.STEELMAN_APP_URL, run = process.env.STEELMAN_RUN_ID;
  await fetch(`${base}/api/runs/${run}/references`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.STEELMAN_INTERNAL_TOKEN}` },
    body: JSON.stringify({ references: refs }),
  });
}

async function onPrompt(cmd: any) {
  const message = String(cmd.message ?? "");
  if (message.includes("NOKEY")) {
    out({ type: "response", id: cmd.id, command: "prompt", success: false, error: "No API key found for google. Set GEMINI_API_KEY." });
    return;
  }
  out({ type: "response", id: cmd.id, command: "prompt", success: true });
  if (message.includes("EXIT")) process.exit(3);

  if (message.includes("FAIL500")) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      out({ type: "agent_start" });
      modelError("500 Internal Server Error");
      out({ type: "agent_end", messages: [], willRetry: attempt < 3 });
      if (attempt < 3) { out({ type: "auto_retry_start", attempt, maxAttempts: 3, delayMs: 30 }); await sleep(30); }
    }
    out({ type: "auto_retry_end", success: false, attempt: 3, finalError: "500 Internal Server Error" });
    return;
  }
  if (message.includes("FLAKY")) {
    out({ type: "agent_start" });
    modelError("503 overloaded");
    out({ type: "agent_end", messages: [], willRetry: true });
    out({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 150 });
    await sleep(150);
    out({ type: "agent_start" });
    await say("Recovered after a retry.");
    out({ type: "auto_retry_end", success: true, attempt: 1 });
    out({ type: "agent_end", messages: [] });
    return;
  }

  out({ type: "agent_start" });
  if (message.includes("HANG")) return;
  const slow = message.match(/SLOW(\d+)/);
  if (slow) await sleep(Number(slow[1]));

  if (message.includes("MULTI")) {
    await say("Let me research this first.");
    out({ type: "tool_execution_start", toolName: "steelman_research", toolCallId: "t1", args: { query: "q" } });
    await postSources([{ url: "https://example.com/a", title: "Source A" }, { url: "https://example.com/b", title: "Source B" }]);
    out({ type: "tool_execution_end", toolName: "steelman_research", toolCallId: "t1", result: { content: [{ type: "text", text: "2 sources" }] } });
    await say("## Executive summary\n\nThe thesis is weaker than it looks.");
  } else if (message.includes("XSSPROBE")) {
    await say('Before <img src=x onerror="window.__xss=1"> after.\n\n<script>window.__xss=2</script>\n\n'
      + 'A [link](https://example.com/"onmouseover="window.__xss=3"x=") and **bold** and @chart-1.');
  } else if (message.includes("NOSTREAM")) {
    await say("Delivered in one piece.", false);
  } else {
    await say(`Reply to: ${message.slice(0, 60)}`);
  }
  out({ type: "agent_end", messages: [] });
}

let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString();
  let idx: number;
  while ((idx = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    let cmd: any; try { cmd = JSON.parse(line); } catch { continue; }
    if (cmd.type === "get_state") out({ type: "response", id: cmd.id, command: "get_state", success: true, data: { sessionId } });
    else if (cmd.type === "prompt") void onPrompt(cmd);
  }
});
process.stdin.on("end", () => process.exit(0));
