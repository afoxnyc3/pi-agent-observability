# Pre-release evaluation

Full-product evaluation of this repository before a major release: every feature exercised as a
user would, each defect reproduced before it was fixed, each fix covered by a regression test that
fails on the pre-fix code and passes on the fixed code.

| | |
|---|---|
| Scope | Observability server, dashboard (single / swimlane / race), Pi extension, Steelman backend and web UI, `just` recipes and helper scripts |
| Data | Synthetic only: 152k events across 300+ sessions (`scripts/seed-synthetic.ts`), one 20,004-event session |
| Agent | Real `pi` 1.11.0 driven against a local mock model; no production systems, no real model providers |
| Passes | 2 of a budget of 5. Pass 1 found the defects below; pass 2 (after fixes) was clean |
| Result | 36 defects fixed, 98 regression tests, 0 failing. 1 claimed defect disproved and reverted. 4 items blocked |

Run the suite with `just test` (or `bun test tests/`). The browser tests need Playwright on the
machine and are skipped, with a notice, when it is absent.

## Inventory

Pass 2 result for each feature after fixes. "Suite" means covered by automated tests; "Live" means
also exercised by hand against running services.

| Area | Feature | Checked | Pass 2 |
|---|---|---|---|
| Server | Event ingest: batches, duplicates, validation, size limit | Suite + live | Clean |
| Server | Session list, filters (`pool`, `tag`, `since`, `limit`), session lookup | Suite + live | Clean |
| Server | Event paging (`since_seq`, `before_seq`), stats | Suite + live at 20k events | Clean |
| Server | Auth (header and `?token=`), static files, unknown routes | Suite + live | Clean |
| Server | Live stream: filters, heartbeat, idle connections | Suite | Clean |
| Server | Opening a database written by the previous version | Suite + live (152k-event DB) | Clean |
| Extension | Event mapping for every lifecycle hook | Suite + real agent | Clean |
| Extension | Batching, retry after server outage, shutdown, resume | Suite + real agent | Clean |
| Dashboard | Sidebar: filters, sort, hide/unhide, age-out, collapse | Suite + live | Clean |
| Dashboard | Single view: timeline, search, type filters, details, keyboard | Suite + live | Clean |
| Dashboard | Swimlane and race views: lanes, auto-add, inspector, live updates | Suite + live (6 live sessions) | Clean |
| Dashboard | Deep links, saved preferences, missing/wrong token | Suite | Clean |
| Dashboard | Long sessions (1,000+ events) | Suite + live | Clean |
| Steelman API | Start run, stream, follow-up, artifacts, sources | Suite + real agent | Clean |
| Steelman API | Failure modes: no key, provider error, retry, timeout, agent exit | Suite + real agent | Clean |
| Steelman web | Thesis form, chat, markdown, artifact views, trace link | Suite + real agent | Clean |
| Tooling | `just all` (start and clean shutdown), agent recipes, smoke script, backup, three-agent fleet script, Steelman validation script, web build | Suite + live | Clean, except blocked items |

## Defects and fixes

Severity: **High** = data loss, wrong results shown as correct, or a security exposure;
**Med** = a feature that does not work; **Low** = confusing or cosmetic.

### Observability server (`tests/obs-server.test.ts`)

| ID | Sev | What a user saw (reproduction) | Fix |
|---|---|---|---|
| B01 | High | One malformed event in a batch (for example no `ts`) returned an HTML error page; events before it were stored, events after it were lost. An event with no session id created a nameless session that blanked the sidebar and froze the cost display. | Every event is validated and normalised; bad ones are rejected individually with a reason, the rest are stored in one transaction. |
| B02 | Med | Any unknown path (`/nope.js`) returned a 500 page with a stack trace. | Static files resolve only inside `public/`; everything else is a 404. |
| B03 | Med | `?limit=-1` returned every row, bypassing the cap; `?limit=abc` returned a 500. | Numeric parameters are parsed and clamped. |
| B04 | Med | A session id containing a space or slash could be stored but never opened. | Path segments are decoded; the dashboard encodes them. |
| B05 | Med | A request sent without a length header bypassed the 4 MiB body limit. | Limit enforced on the bytes actually read, and by the server itself. |
| B07 | Low | Stats had no cache token totals, so the dashboard summed whatever was on screen. | Stats return cache read/write totals. |
| B08 | Low | Events fetched over REST had an empty working directory and no agent name; the same events over the live stream had both. | Event queries include session identity. |
| B38 | High | The live stream closed after about 10 seconds with no traffic (the server's idle timeout was shorter than its 15-second heartbeat), so quiet dashboards kept dropping to "off". | Idle timeout raised above the heartbeat interval. |

### Extension (`tests/extension.test.ts`)

| ID | Sev | What a user saw (reproduction) | Fix |
|---|---|---|---|
| B09 | High | Resuming a session (`pi -c`) restarted event numbering at 0; the server treated the new events as duplicates and silently dropped the whole resumed turn. | On session start the extension asks the server for the last stored sequence number and continues from it. |
| B10 | High | On exit only the first 50 queued events were sent; with 121 queued, 71 were lost, usually including the shutdown event. | Shutdown drains the whole queue, with a time limit. |
| B11 | High | One event too large for the server (a 5 MB system prompt) was retried forever and blocked every later event. | Batches shrink on "too large"; a single oversized event is dropped and replaced by a visible error event. |

### Dashboard (`tests/obs-ui.test.ts`)

| ID | Sev | What a user saw (reproduction) | Fix |
|---|---|---|---|
| B12 | High | Text written by an agent (message text, model name, tool name, session id) was inserted as HTML and ran as script in all three views. Agents repeat content from web pages, so this was reachable from outside. | All event and session data is escaped; inline click handlers replaced with listeners. |
| B13 | Med | Typing `/` or `?` in the search or pool box triggered shortcuts instead: `/tmp?` became `tmp` and opened the help panel. | Shortcuts are ignored while typing in a field. |
| B14 | High | After opening a session in single view, switching to swimlane showed no live events for any other session. | The stream is re-opened with the right filter when the view changes; one reconnect timer at a time. |
| B15 | Med | Cost, token and event counts froze at their first value. "Errors only" showed nothing on a fresh load. | Stats refresh when a session grows; the error filter waits for stats. |
| B16 | Med | A link to a session older than the hide-after window (30 minutes by default), or beyond the 100 most recent, opened and then closed itself and rewrote the link. | The open session stays listed and is looked up directly; only a session the server does not know is cleared. |
| B17 | High | Events recorded while the live stream was reconnecting never appeared in single view. An event arriving while history was loading was overwritten. | Single view backfills on reconnect; history and live events are merged in all three views. |
| B18 | Med | With a type filter on, any hidden live event collapsed every open detail; clicking a newly arrived row focused nothing. | Hidden events no longer redraw the timeline; focus follows the rows on screen. |
| B19 | Low | A hidden session's lane came straight back on its next event. | Auto-add skips hidden sessions. |
| B20 | Low | Layout mode and view reset on every fresh open. | Both are restored from the browser's saved preferences. |
| B21 | Med | With no token, or a wrong one, the dashboard showed "no sessions" and "off" with no explanation. | A notice explains that a token is needed and how to supply it. |
| B22 | Med | A 20,004-event session showed only the newest 1,000 with no sign that anything was missing; totals covered only those rows; large token counts read as `224621.0k`. | "Showing the latest 1,000 of 20,004" bar with paging; totals come from the server; millions shown as `M`. |
| B23 | Low | Pasting a different dashboard link into an open tab did nothing. | Address-bar changes reload the view. |

### Steelman backend (`tests/steelman-server.test.ts`)

| ID | Sev | What a user saw (reproduction) | Fix |
|---|---|---|---|
| B24 | Low | A malformed request body returned a 500. | 400 with a message. |
| B25 | High | With no API key the agent refused the prompt at once, but the run showed "running" for three minutes before timing out, with no reason given. | A refused prompt fails the run immediately with the agent's message. |
| B26 | High | When the model provider returned errors, the run ended as "done" with no reply and no error, flickering between states during retries. | Retries keep the run "running"; a final failure ends it as "error" with the reason in the chat. |
| B27 | Med | The time limit was counted from process start, so a follow-up sent late was killed seconds in. | The limit applies to each prompt. |
| B28 | Med | A follow-up sent after the agent had stopped was accepted and left the run "running" forever. | Refused with a clear message (409). |
| B29 | Med | Text from separate model steps ran together ("…first.## Executive summary", heading not rendered). Sources were missing from the answer that used them and attached to the next one. | Steps are separated by a paragraph break; the reply stays open until the agent finishes so sources attach to it. |
| B30 | High | Any website open in the user's browser could start runs on the local backend, spending model budget. | Requests must be JSON and come from the product UI's origin; no blanket cross-origin access. |

### Steelman web (`tests/markdown.test.ts`, `tests/steelman-ui.test.ts`)

| ID | Sev | What a user saw (reproduction) | Fix |
|---|---|---|---|
| B32 | High | HTML in the agent's reply ran as script, and a crafted link could add an event handler. The agent's reply is shaped by web pages it reads. | Raw HTML is shown as text; link addresses are escaped. |
| B33 | Med | If a follow-up failed to send, the run showed "running" and the input stayed disabled; a failed start threw an unhandled error. No way back to the thesis form without reloading. | Errors are reported, the question is restored, status is reset; a "New thesis" button was added. |
| B34 | Low | The documented link from a run to its trace in the dashboard did not exist in the UI. | "Agent trace" link added; it opens the run's session directly. |

### Tooling (`tests/tooling.test.ts`)

| ID | Sev | What a user saw (reproduction) | Fix |
|---|---|---|---|
| B36 | Low | `scripts/smoke-server.sh` failed with 401 against a server started with `just obs`: the two had different default tokens. | Same default. |
| B37 | Med | `just specping`, `htmlping`, `htmlvping`, `specagent`, `htmlagent`, `htmlvspec` failed with "Unknown option: --o-name": they used the extension's flags without loading it. | All agent recipes load the extension. |
| B39 | High | `just backup` on a machine without the `sqlite3` tool copied only the main database file and reported success; the backup held 0 of 500 events because recent data lives in a separate write-ahead file. | `scripts/backup-db.ts` takes a consistent snapshot and verifies it before reporting success. Measured: 152,547 events backed up in 1 second with the server running. |

### Evidence that each test detects its defect

Each suite was run against a checkout of the pre-fix code, then against the fixed code.

| Suite | Tests | Pre-fix: failing | Fixed: failing |
|---|---|---|---|
| `obs-server.test.ts` | 32 | 24 | 0 |
| `extension.test.ts` | 10 | 6 | 0 |
| `obs-ui.test.ts` | 25 | 22 | 0 |
| `steelman-server.test.ts` | 13 | 10 | 0 |
| `markdown.test.ts` + `steelman-ui.test.ts` | 12 | 11 | 0 |
| `tooling.test.ts` | 6 | 6 | 0 |

Tests that pass on both are controls (behaviour that already worked and must keep working).

## Reverted and not fixed

| Item | Outcome |
|---|---|
| B06, "`since` filter applied after the row limit" | **Not a defect.** Rows are sorted newest first, so filtering after the limit gives the same result. The change was reverted; a plain `since` test was kept. |
| B31, run state written to disk on every streamed token | **Not verified as a defect**; not measured, not changed. |
| `scripts/validate-swimlane.ts` hangs when the fleet finishes in under 5 seconds | Seen only with the instant mock model (the script starts waiting for the fleet after it has already exited). Not changed. |
| Extension loads the `.env` file from the agent's working directory | Design risk, not a defect: a project's `.env` can redirect telemetry. Not changed; worth a decision. |
| Type errors in `apps/observability/server.ts` | 2 remain (5 before); both predate this work and do not affect behaviour. |

## Blocked

| Item | Why | What it needs |
|---|---|---|
| Runs against real model providers | No provider credentials in the test environment; `just specping` now gets past option parsing and stops at provider sign-in | API keys, then `just validate-steelman` and `just specping` |
| Steelman web research fallback (DuckDuckGo) | Host not reachable from the test environment | Network access, or the `firecrawl` tool |
| `firecrawl` research path | Tool not installed; exercised with a stand-in that returns fixed results | The real tool and its key |
| `scripts/validate-swimlane.ts` stages T2 to T4 | Need the `playwright-cli` tool, not installed. The same behaviours are covered by `tests/obs-ui.test.ts` | Install `playwright-cli` |
