/**
 * Observability dashboard regression tests (real browser, real server).
 * Bug ids refer to docs/RELEASE-EVALUATION.md.
 */
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { assistant, ev, post, sleep, startObs, usage, type Proc } from "./helpers";
import { closeBrowser, HAVE_BROWSER, openObs, until, type Opened } from "./browser";

const suite = HAVE_BROWSER ? describe : describe.skip;
setDefaultTimeout(30_000);

let obs: (Proc & { dbPath: string }) | null = null;
const opened: Opened[] = [];

async function server() {
  obs = await startObs();
  return obs;
}
async function open(hash = "", opts: { token?: string | null; ctx?: any } = {}) {
  const o = await openObs(obs!.url, hash, opts);
  opened.push(o);
  return o;
}
afterEach(async () => {
  for (const o of opened.splice(0)) await o.ctx.close().catch(() => {});
  await obs?.stop();
  obs = null;
});
afterAll(closeBrowser);

const rows = (page: any) => page.locator("#event-view .evt-row");
const sidebarNames = (page: any) => page.locator("#session-list .session-item .name").allInnerTexts();
const pill = (page: any, label: string) =>
  page.evaluate((l: string) => [...document.querySelectorAll("#session-subnav .snav-stat")]
    .find((el) => el.querySelector(".snav-label")?.textContent === l)?.querySelector(".snav-value")?.textContent ?? null, label);
const old = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();

suite("B12 agent-supplied text is never executed", () => {
  const X = (n: number) => `<img src=x onerror="window.__xss=(window.__xss||0)+${n}">`;
  async function seed(url: string) {
    const sid = "xss'\"><img src=x onerror=window.__xss=99>";
    const extra = { agent_name: `agent${X(1)}`, model: `model${X(2)}`, pool: `p${X(4)}`, tags: [X(8)], cwd: `/w/${X(16)}` };
    await post(url, [
      ev(sid, 0, "user_message", { text: `hello ${X(32)}` }, extra),
      ev(sid, 1, "tool_call", { tool_name: `bash${X(64)}`, args: { c: X(128) } }, extra),
      ev(sid, 2, "tool_result", { tool_name: "bash", content_text: X(256), details_summary: { exit_code: X(512) } }, extra),
      ev(sid, 3, "assistant_message", { text: X(1024), stop_reason: X(2048), usage: usage(1, 1, 0.01) }, extra),
      ev(sid, 4, "error", { message: X(4096) }, extra),
      ev(sid, 5, "model_change", { previous_model: X(1), provider: X(2), model: X(4) }, extra),
      ev(sid, 6, "custom", { custom_type: X(8) }, extra),
    ]);
    return sid;
  }
  const clean = async (o: Opened) => {
    await sleep(400); // give a stray onerror handler time to fire
    expect(await o.page.evaluate(() => (window as any).__xss ?? null)).toBeNull();
    expect(await o.page.locator("img[src=x]").count()).toBe(0);
    expect(o.dialogs).toEqual([]);
  };

  test("single view: sidebar, timeline, expanded details, header pills", async () => {
    const s = await server();
    await seed(s.url);
    const o = await open("view=single");
    await o.page.locator("#session-list .session-item").first().click();
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 7);
    await o.page.locator("#btn-expand-all").click();
    await clean(o);
    // The text is still shown, as text.
    expect(await o.page.locator("#event-view").innerText()).toContain("<img src=x");
    // Copy / wrap still work without inline handlers.
    await o.page.locator("#event-view .wrap-btn").first().click();
    expect(await o.page.locator("#event-view .evt-detail pre").first().evaluate((el: HTMLElement) => el.style.whiteSpace)).toBe("pre-wrap");
    expect(o.errors).toEqual([]);
  });

  test("swimlane view, including the lane close button", async () => {
    const s = await server();
    await seed(s.url);
    const o = await open("view=swimlane");
    await o.page.locator("#session-list .session-item .info").first().click();
    await until(o.page, () => document.querySelectorAll(".lane-evt").length === 7);
    await o.page.locator(".lane-evt").first().click();
    await clean(o);
    await o.page.locator(".lane-close").click();
    await until(o.page, () => document.querySelectorAll(".lane-column").length === 0);
    await clean(o);
    expect(o.errors).toEqual([]);
  });

  test("race view and its inspector", async () => {
    const s = await server();
    await seed(s.url);
    const o = await open("view=race");
    await o.page.locator("#session-list .session-item .info").first().click();
    await until(o.page, () => document.querySelectorAll(".race-event").length > 0);
    await o.page.locator(".race-event").last().click();
    await until(o.page, () => document.querySelector("#race-inspector")?.classList.contains("open"));
    await clean(o);
    expect(o.errors).toEqual([]);
  });
});

suite("B13 keyboard shortcuts stay out of text fields", () => {
  test("'/' and '?' can be typed into search and the pool filter", async () => {
    const s = await server();
    await post(s.url, [ev("A", 0, "user_message", { text: "look in /tmp? yes" })]);
    const o = await open("view=single&sid=A");
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 1);
    await o.page.locator("#search-box").click();
    await o.page.keyboard.type("/tmp?");
    expect(await o.page.locator("#search-box").inputValue()).toBe("/tmp?");
    expect(await o.page.locator("#help-overlay.show").count()).toBe(0);
    expect(await rows(o.page).count()).toBe(1);

    await o.page.locator("#search-box").fill("");
    await o.page.locator("#pool-filter").click();
    await o.page.keyboard.type("a/b?");
    expect(await o.page.locator("#pool-filter").inputValue()).toBe("a/b?");
    expect(await o.page.evaluate(() => document.activeElement?.id)).toBe("pool-filter");
    expect(await o.page.locator("#help-overlay.show").count()).toBe(0);
  });

  test("shortcuts still work outside inputs", async () => {
    const s = await server();
    await post(s.url, [ev("A", 0, "user_message", { text: "one" }), ev("A", 1, "user_message", { text: "two" })]);
    const o = await open("view=single&sid=A");
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 2);
    await o.page.locator("#pane-label").click();
    await o.page.keyboard.press("/");
    expect(await o.page.evaluate(() => document.activeElement?.id)).toBe("search-box");
    await o.page.keyboard.press("Escape");
    await o.page.keyboard.press("?");
    expect(await o.page.locator("#help-overlay.show").count()).toBe(1);
  });
});

suite("B14 live stream follows the view", () => {
  test("after viewing one session, swimlane still receives other sessions' events", async () => {
    const s = await server();
    await post(s.url, [ev("A", 0, "user_message", { text: "a0" }), ev("B", 0, "user_message", { text: "b0" })]);
    const o = await open("view=single&sid=A");
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 1);
    await o.page.locator("#btn-swimlane").click();
    await until(o.page, () => document.querySelector("#live-label")?.textContent === "live");
    await post(s.url, [ev("B", 1, "user_message", { text: "b1-live" })]);
    await until(o.page, () => [...document.querySelectorAll(".lane-evt-summary")].some((e) => e.textContent!.includes("b1-live")));
  });

  test("returning to single view narrows the stream again and shows that session's events", async () => {
    const s = await server();
    await post(s.url, [ev("A", 0, "user_message", { text: "a0" })]);
    const o = await open("view=swimlane");
    await until(o.page, () => document.querySelector("#live-label")?.textContent === "live");
    await o.page.locator("#btn-single").click();
    await o.page.locator("#session-list .session-item").first().click();
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 1);
    await until(o.page, () => document.querySelector("#live-label")?.textContent === "live");
    await post(s.url, [ev("A", 1, "user_message", { text: "a1-live" })]);
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 2);
  });
});

suite("B15 totals stay current", () => {
  test("cost, token and event pills update when a new message arrives", async () => {
    const s = await server();
    await post(s.url, [ev("A", 0, "user_message", { text: "hi" }), assistant("A", 1, 0.01)]);
    const o = await open("view=single&sid=A");
    await until(o.page, () => document.querySelector(".snav-cost")?.textContent === "$0.0100");
    await post(s.url, [assistant("A", 2, 1.5, "big one", usage(2_000_000, 500_000, 1.5))]);
    await until(o.page, () => document.querySelector(".snav-cost")?.textContent === "$1.5100");
    expect(await pill(o.page, "in")).toBe("2.0M"); // B22: millions get their own unit
    expect(await pill(o.page, "out")).toBe("500.5k");
    expect(await pill(o.page, "events")).toBe("3");
    // The sidebar row follows too.
    await until(o.page, () => document.querySelector("#session-list .cost")?.textContent?.startsWith("$1.5100"));
  });

  test("'Errors only' works on a fresh load", async () => {
    const s = await server();
    await post(s.url, [
      ev("ok", 0, "user_message", { text: "fine" }),
      ev("bad", 0, "user_message", { text: "oops" }), ev("bad", 1, "error", { message: "boom" }),
    ]);
    const o = await open("view=single&sort=errors");
    await until(o.page, () => document.querySelectorAll("#session-list .session-item").length === 1);
    expect(await sidebarNames(o.page)).toEqual([expect.stringContaining("agent-bad")]);
  });
});

suite("B16 the open session is never dropped by the sidebar", () => {
  test("a deep link to a session older than the hide-after window opens it", async () => {
    const s = await server();
    await post(s.url, [ev("OLD", 0, "user_message", { text: "from this morning" }, { ts: old(3) })]);
    const o = await open("view=single&sid=OLD");
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 1);
    await sleep(3500); // one full session-list poll
    expect(await rows(o.page).count()).toBe(1);
    expect(o.page.url()).toContain("sid=OLD");
    expect(await o.page.locator("#session-list .session-item.selected").count()).toBe(1);
  });

  test("a deep link to a session beyond the first 100 opens it", async () => {
    const s = await server();
    await post(s.url, [ev("FIRST", 0, "user_message", { text: "the one I want" }, { ts: old(5) })]);
    const batch = [];
    for (let i = 0; i < 120; i++) batch.push(ev(`n${i}`, 0, "user_message", { text: "noise" }));
    await post(s.url, batch);
    const o = await open("view=single&sid=FIRST&hide_after=never");
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 1);
    await until(o.page, () => document.querySelector("#pane-label")?.textContent === "agent-FIRST");
    await sleep(3500);
    expect(o.page.url()).toContain("sid=FIRST");
    expect(await o.page.locator("#session-list .session-item.selected").count()).toBe(1);
  });

  test("a link to a session the server does not know is cleared", async () => {
    await server();
    const o = await open("view=single&sid=NOPE");
    await until(o.page, () => !location.hash.includes("sid="));
    expect(await o.page.locator("#pane-label").innerText()).toBe("Select a session");
  });

  test("session ids with spaces and slashes open (B04)", async () => {
    const s = await server();
    await post(s.url, [ev("my session/1", 0, "user_message", { text: "odd id" })]);
    const o = await open("view=single");
    await o.page.locator("#session-list .session-item").first().click();
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 1);
    await until(o.page, () => document.querySelector("#session-list .cost"));
  });
});

suite("B17 nothing is lost around a reconnect or a slow load", () => {
  test("single view backfills events recorded while the stream was down", async () => {
    const s = await server();
    await post(s.url, [ev("A", 0, "user_message", { text: "before" })]);
    const o = await open("view=single&sid=A");
    await until(o.page, () => document.querySelector("#live-label")?.textContent === "live");
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 1);
    await s.stop();
    await until(o.page, () => document.querySelector("#live-label")?.textContent === "off");
    obs = await startObs({ dbPath: s.dbPath, port: s.port });
    await post(obs.url, [ev("A", 1, "user_message", { text: "during the gap" })]);
    await until(o.page, () => document.querySelector("#live-label")?.textContent === "live", undefined, 15_000);
    await until(o.page, () => [...document.querySelectorAll("#event-view .evt-summary")].some((e) => e.textContent!.includes("during the gap")));
    await post(obs.url, [ev("A", 2, "user_message", { text: "after" })]);
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 3);
  }, 30_000);

  for (const view of ["single", "swimlane", "race"] as const) {
    test(`${view}: a live event that lands while history is loading is kept, with the history`, async () => {
      const s = await server();
      await post(s.url, [ev("A", 0, "user_message", { text: "hist-0" }), ev("A", 1, "user_message", { text: "hist-1" }), ev("B", 0, "user_message", { text: "other" })]);
      const o = await open(`view=${view}&auto_add=0`);
      await until(o.page, () => document.querySelector("#live-label")?.textContent === "live");
      // Hold the history response until after a live event has been delivered.
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      await o.page.route("**/sessions/A/events*", async (route: any) => {
        const resp = await route.fetch();
        await gate;
        await route.fulfill({ response: resp });
      });
      const item = o.page.locator("#session-list .session-item", { hasText: "agent-A" });
      await (view === "single" ? item : item.locator(".info")).click();
      await until(o.page, () => document.querySelector("#live-label")?.textContent === "live");
      await sleep(300);
      await post(s.url, [ev("A", 2, "user_message", { text: "live-2" })]);
      await sleep(400);
      release();
      const sel = view === "single" ? "#event-view .evt-summary" : view === "swimlane" ? ".lane-evt-summary" : ".race-event-summary, .race-turn-collapsed-prompt, .race-turn-prompt";
      await until(o.page, (q: string) => {
        const text = [...document.querySelectorAll(q)].map((e) => e.textContent).join("|");
        return text.includes("hist-0") && text.includes("hist-1") && text.includes("live-2");
      }, sel);
    });
  }
});

suite("B18 filtered timeline is stable under live traffic", () => {
  test("a hidden live event does not collapse open details, and new rows take focus correctly", async () => {
    const s = await server();
    await post(s.url, [
      ev("A", 0, "user_message", { text: "u0" }), ev("A", 1, "tool_call", { tool_name: "bash", args: {} }),
      ev("A", 2, "user_message", { text: "u2" }), ev("A", 3, "tool_call", { tool_name: "bash", args: {} }),
    ]);
    const o = await open("view=single&sid=A");
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 4);
    await o.page.locator("#filter-chips .fchip", { hasText: "user message" }).click();
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 2);
    await rows(o.page).first().click();
    expect(await o.page.locator("#event-view .evt-detail.open").count()).toBe(1);

    await post(s.url, [ev("A", 4, "tool_call", { tool_name: "bash", args: {} })]); // filtered out
    await sleep(600);
    expect(await o.page.locator("#event-view .evt-detail.open").count()).toBe(1);
    expect(await rows(o.page).count()).toBe(2);

    await post(s.url, [ev("A", 5, "user_message", { text: "u5-live" })]); // matches
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 3);
    expect(await o.page.locator("#event-view .evt-detail.open").count()).toBe(1);
    await rows(o.page).nth(2).click();
    expect(await rows(o.page).nth(2).evaluate((el: Element) => el.classList.contains("focused"))).toBe(true);
    expect(await o.page.locator("#event-view .evt-row.focused").count()).toBe(1);
  });
});

suite("B19 hidden sessions stay hidden", () => {
  for (const view of ["swimlane", "race"] as const) {
    test(`${view}: a hidden session's next event does not bring its lane back`, async () => {
      const s = await server();
      await post(s.url, [ev("A", 0, "user_message", { text: "a0" }), ev("B", 0, "user_message", { text: "b0" })]);
      const o = await open(`view=${view}`);
      const lanes = view === "swimlane" ? ".lane-column" : ".race-track";
      await until(o.page, () => document.querySelector("#live-label")?.textContent === "live");
      await post(s.url, [ev("A", 1, "user_message", { text: "a1" }), ev("B", 1, "user_message", { text: "b1" })]);
      await until(o.page, (q: string) => document.querySelectorAll(q).length === 2, lanes);
      await o.page.locator("#session-list .session-item", { hasText: "agent-A" }).locator(".session-hide-btn").click();
      await until(o.page, (q: string) => document.querySelectorAll(q).length === 1, lanes);
      await post(s.url, [ev("A", 2, "user_message", { text: "a2" }), ev("B", 2, "user_message", { text: "b2" })]);
      await sleep(700);
      expect(await o.page.locator(lanes).count()).toBe(1);
      expect(await o.page.locator(`${lanes}[data-sid="B"]`).count()).toBe(1);
    });
  }
});

suite("B20 layout preferences are remembered", () => {
  test("mode and view survive closing and reopening the dashboard", async () => {
    await server();
    const o = await open();
    await o.page.locator("#btn-function").click();
    await o.page.locator("#btn-swimlane").click();
    await o.page.close();
    const again = await open("", { ctx: o.ctx }); // same browser profile, bare URL
    await until(again.page, () => document.body.classList.contains("layout-function"));
    expect(await again.page.locator("#btn-swimlane.active").count()).toBe(1);
    expect(await again.page.locator("#swimlane-container.active").count()).toBe(1);
  });
});

suite("B21 a missing or wrong token is explained", () => {
  for (const [name, token] of [["missing", null], ["wrong", "nope"]] as const) {
    test(`${name} token shows why the list is empty`, async () => {
      await server();
      const o = await open("", { token });
      await until(o.page, () => document.querySelector("#auth-notice"));
      expect(await o.page.locator("#auth-notice").innerText()).toContain("?token=");
      expect(await o.page.locator("#live-label").innerText()).toBe("auth");
    });
  }
});

suite("B22 long sessions", () => {
  test("the timeline says it is partial and pages back through the whole session", async () => {
    const s = await server();
    const all = [];
    for (let i = 0; i < 2300; i++) {
      all.push(i % 10 === 9
        ? assistant("L", i, 0.001, `a${i}`, usage(100, 10, 0.001, 1000, 100))
        : ev("L", i, "user_message", { text: `u${i}` }));
    }
    for (let i = 0; i < all.length; i += 500) await post(s.url, all.slice(i, i + 500));
    const o = await open("view=single&sid=L");
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 1000);
    await until(o.page, () => document.querySelector("#older-events-bar")?.textContent?.includes("latest 1,000 of 2,300"));
    // Cache totals cover the whole session, not just the loaded page (230 messages).
    await until(o.page, () => document.querySelector(".snav-cache-r .snav-value")?.textContent === "230.0k");
    expect(await o.page.locator(".snav-cache-w .snav-value").innerText()).toBe("23.0k");

    await o.page.locator("#older-events-bar").click();
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 2000);
    await o.page.locator("#older-events-bar").click();
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 2300);
    await until(o.page, () => !document.querySelector("#older-events-bar"));
    expect(await rows(o.page).first().locator(".evt-summary").innerText()).toContain("u0");
    // Rows are in order and none is duplicated.
    const seqOk = await o.page.evaluate(() => {
      const ev = (window as any).__OBS_STATE.events;
      return ev.every((e: any, i: number) => e.seq === i);
    });
    expect(seqOk).toBe(true);
  }, 30_000);
});

suite("B23 pasted links", () => {
  test("changing the address bar hash in an open tab opens that session", async () => {
    const s = await server();
    await post(s.url, [ev("A", 0, "user_message", { text: "a0" }), ev("B", 0, "user_message", { text: "b-only" })]);
    const o = await open("view=single&sid=A");
    await until(o.page, () => document.querySelectorAll("#event-view .evt-row").length === 1);
    await o.page.evaluate(() => { location.hash = "#view=single&sid=B"; });
    await until(o.page, () => [...document.querySelectorAll("#event-view .evt-summary")].some((e) => e.textContent!.includes("b-only")));
    expect(await o.page.locator("#pane-label").innerText()).toBe("agent-B");
  });
});
