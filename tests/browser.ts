/**
 * Browser driver for the UI regression suites.
 *
 * Playwright is not a dependency of this repo (the UI ships no build step), so
 * it is resolved from wherever the machine has it: the repo, NODE_PATH, or the
 * global npm root. When it cannot be found the UI suites are skipped, not
 * failed, and say so.
 */
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
import * as path from "node:path";
import { sleep, TOKEN } from "./helpers";

function loadPlaywright(): any | null {
  const roots = [import.meta.dir, ...(process.env.NODE_PATH ?? "").split(path.delimiter).filter(Boolean)];
  try { roots.push(execSync("npm root -g", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim()); } catch { /* no npm */ }
  roots.push("/opt/node-tools/node_modules");
  for (const root of roots) {
    try { return createRequire(path.join(root, "/"))("playwright"); } catch { /* next */ }
  }
  return null;
}

const pw = loadPlaywright();
export const HAVE_BROWSER = !!pw;
if (!pw) console.warn("[tests] playwright not found: UI suites skipped (npm i -g playwright to enable)");

let shared: any = null;
export async function launch() {
  // bun kills child processes when a test times out, so relaunch if needed.
  if (!shared?.isConnected()) shared = await pw.chromium.launch();
  return shared;
}
export async function closeBrowser() {
  await shared?.close();
  shared = null;
}

export interface Opened { page: any; ctx: any; errors: string[]; dialogs: string[] }

/** Open a page in a fresh context (clean localStorage), recording JS errors and dialogs. */
export async function openPage(url: string, opts: { ctx?: any } = {}): Promise<Opened> {
  const browser = await launch();
  const ctx = opts.ctx ?? await browser.newContext({ viewport: { width: 1500, height: 900 } });
  const page = await ctx.newPage();
  const errors: string[] = [];
  const dialogs: string[] = [];
  page.on("pageerror", (e: Error) => errors.push(String(e)));
  page.on("dialog", (d: any) => { dialogs.push(d.message()); d.dismiss().catch(() => {}); });
  await page.goto(url);
  return { page, ctx, errors, dialogs };
}

/** Open the observability dashboard. */
export function openObs(base: string, hash = "", opts: { token?: string | null; ctx?: any } = {}) {
  const token = opts.token === undefined ? TOKEN : opts.token;
  return openPage(`${base}/${token ? `?token=${token}` : ""}${hash ? `#${hash}` : ""}`, opts);
}

/** Poll a page predicate until it is truthy. */
export async function until(page: any, fn: string | ((arg: any) => unknown), arg?: unknown, timeout = 6000) {
  const end = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < end) {
    try { last = await page.evaluate(fn, arg); if (last) return last; } catch (e) { last = e; }
    await sleep(50);
  }
  throw new Error(`page condition not met in ${timeout}ms (last: ${String(last)}): ${String(fn).slice(0, 200)}`);
}
