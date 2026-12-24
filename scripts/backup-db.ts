#!/usr/bin/env bun
/**
 * Back up the observability database to backups/obs_backup_<timestamp>.db.
 *
 * The server runs SQLite in WAL mode, so recent events live in obs.db-wal and
 * a plain copy of obs.db can be missing most of the data (or be empty). VACUUM
 * INTO writes a complete, consistent snapshot and is safe while the server is
 * running. The result is verified before success is reported.
 *
 *   bun scripts/backup-db.ts [source.db] [backup-dir]
 */
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const source = path.resolve(root, process.argv[2] ?? process.env.OBS_DB_PATH ?? "db/obs.db");
const outDir = path.resolve(root, process.argv[3] ?? "backups");

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

if (!fs.existsSync(source)) fail(`No database found at ${source}; nothing to back up.`);
fs.mkdirSync(outDir, { recursive: true });

const d = new Date();
const pad = (n: number) => String(n).padStart(2, "0");
const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
let target = path.join(outDir, `obs_backup_${stamp}.db`);
for (let n = 1; fs.existsSync(target); n++) target = path.join(outDir, `obs_backup_${stamp}_${n}.db`);

const count = (db: Database, table: string) => (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

try {
  const src = new Database(source);
  src.exec("PRAGMA busy_timeout = 5000");
  src.query("VACUUM INTO ?").run(target);
  const expected = { events: count(src, "events"), sessions: count(src, "sessions") };
  src.close();

  const copy = new Database(target, { readonly: true });
  const check = (copy.query("PRAGMA integrity_check").get() as Record<string, string>)["integrity_check"];
  const got = { events: count(copy, "events"), sessions: count(copy, "sessions") };
  copy.close();
  // Events can keep arriving during the backup, so the copy may only be behind.
  if (check !== "ok" || got.events > expected.events || got.events < expected.events - 10_000 || (expected.events > 0 && got.events === 0)) {
    fs.rmSync(target, { force: true });
    fail(`Backup verification failed (integrity: ${check}; ${got.events} of ${expected.events} events).`);
  }
  console.log(`✓ Backup created: ${(target.startsWith(root + path.sep) ? path.relative(root, target) : target)} (${got.events.toLocaleString()} events, ${got.sessions.toLocaleString()} sessions)`);
} catch (err) {
  fs.rmSync(target, { force: true });
  fail(`Backup failed: ${(err as Error).message}`);
}
