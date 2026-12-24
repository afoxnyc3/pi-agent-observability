/**
 * Steelman product UI regression tests: real browser, Vite dev server, real
 * backend, scripted agent (tests/fixtures/fake-pi.ts).
 * Bug ids refer to docs/RELEASE-EVALUATION.md.
 */
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { sleep, startSteelman, startSteelmanWeb, type Proc } from "./helpers";
import { closeBrowser, HAVE_BROWSER, openPage, until, type Opened } from "./browser";

const suite = HAVE_BROWSER ? describe : describe.skip;
setDefaultTimeout(40_000);

let api: Proc | null = null;
let web: Proc | null = null;
const opened: Opened[] = [];

async function boot(thesis: string, env: Record<string, string> = {}) {
  api = await startSteelman(env);
  web = await startSteelmanWeb(api.url);
  const o = await openPage(web.url);
  opened.push(o);
  await o.page.locator("form.thesis textarea").fill(thesis);
  await o.page.locator("form.thesis button").click();
  return o;
}
afterEach(async () => {
  for (const o of opened.splice(0)) await o.ctx.close().catch(() => {});
  await web?.stop(); await api?.stop();
  web = api = null;
});
afterAll(closeBrowser);

const statusIs = (o: Opened, s: string) => until(o.page, (x: string) => document.querySelector(".run-strip .status")?.textContent === x, s, 10_000);

suite("Steelman UI", () => {
  test("a run streams a reply, links to its agent trace, and takes a follow-up (B34)", async () => {
    const o = await boot("Apple wins on-device AI");
    await statusIs(o, "done");
    expect(await o.page.locator(".msg.assistant .md").innerText()).toContain("Reply to:");
    const href = await o.page.locator(".run-strip a.obs-link").getAttribute("href");
    expect(decodeURIComponent(href!)).toMatch(/#.*pool=product-steelman.*sid=fake-\d+/);
    expect(await o.page.locator(".run-strip a.obs-link").getAttribute("target")).toBe("_blank");

    await o.page.locator("form.composer input").fill("what would falsify it?");
    await o.page.locator("form.composer button").click();
    await until(o.page, () => document.querySelectorAll(".msg.assistant").length === 2);
    await statusIs(o, "done");
    expect(o.errors).toEqual([]);
  });

  test("B32 markup in the agent's reply is displayed, not executed", async () => {
    const o = await boot("XSSPROBE thesis");
    await statusIs(o, "done");
    await o.page.locator(".msg.assistant .md a").hover();
    await sleep(400);
    expect(await o.page.evaluate(() => (window as any).__xss ?? null)).toBeNull();
    expect(await o.page.locator(".msg.assistant img, .msg.assistant script").count()).toBe(0);
    expect(await o.page.locator(".msg.assistant .md").innerText()).toContain("<img src=x");
    expect(await o.page.locator(".msg.assistant .md strong").innerText()).toBe("bold");
    expect(await o.page.locator(".msg.assistant button.ref").innerText()).toBe("@chart-1");
    expect(o.dialogs).toEqual([]);
  });

  test("B29 a multi-step reply renders its heading and shows its sources", async () => {
    const o = await boot("MULTI thesis");
    await statusIs(o, "done");
    expect(await o.page.locator(".msg.assistant .md h2").innerText()).toBe("Executive summary");
    expect(await o.page.locator(".msg.assistant .references summary").textContent()).toBe("2 references");
  });

  test("B25/B26 a failed run says why and offers a way forward", async () => {
    const o = await boot("NOKEY thesis", { STEELMAN_AGENT_TIMEOUT_MS: "60000" });
    await statusIs(o, "error");
    expect(await o.page.locator(".msg.system").last().innerText()).toContain("No API key found");
    expect(await o.page.locator(".working").count()).toBe(0);
    await o.page.locator(".run-strip .new-thesis").click();
    await until(o.page, () => !!document.querySelector("form.thesis textarea"));
    expect(await o.page.locator("form.thesis button").isEnabled()).toBe(true);
  });

  test("B33 a follow-up that fails to send does not lock the conversation", async () => {
    const o = await boot("fine thesis");
    await statusIs(o, "done");
    await o.page.route("**/api/runs/*/messages", (r: any) => r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"internal error"}' }));
    await o.page.locator("form.composer input").fill("my question");
    await o.page.locator("form.composer button").click();
    await until(o.page, () => !!document.querySelector(".chat-pane .error"));
    expect(await o.page.locator(".chat-pane .error").innerText()).toContain("not sent");
    expect(await o.page.locator(".run-strip .status").innerText()).toBe("done");
    expect(await o.page.locator("form.composer input").isEnabled()).toBe(true);
    expect(await o.page.locator("form.composer input").inputValue()).toBe("my question");
    expect(await o.page.locator(".working").count()).toBe(0);

    // Once sending works again the same question goes through and the notice clears.
    await o.page.unroute("**/api/runs/*/messages");
    await o.page.locator("form.composer button").click();
    await until(o.page, () => document.querySelectorAll(".msg.assistant").length === 2);
    expect(await o.page.locator(".chat-pane .error").count()).toBe(0);
  });

  test("B28 a follow-up after the agent has stopped explains itself", async () => {
    const o = await boot("HANG thesis", { STEELMAN_AGENT_TIMEOUT_MS: "700" });
    await statusIs(o, "error");
    await sleep(300);
    await o.page.locator("form.composer input").fill("hello?");
    await o.page.locator("form.composer button").click();
    await until(o.page, () => document.querySelector(".chat-pane .error")?.textContent?.includes("no longer running"));
    expect(await o.page.locator(".run-strip .status").innerText()).toBe("error");
    expect(await o.page.locator("form.composer input").isEnabled()).toBe(true);
  });

  test("a backend that is down is reported and the thesis form stays usable", async () => {
    api = await startSteelman();
    web = await startSteelmanWeb("http://127.0.0.1:9"); // nothing listens here
    const o = await openPage(web.url);
    opened.push(o);
    await o.page.locator("form.thesis button").click();
    await until(o.page, () => document.querySelector(".chat-pane .error")?.textContent?.includes("Could not start"));
    expect(await o.page.locator("form.thesis button").isEnabled()).toBe(true);
  });
});
