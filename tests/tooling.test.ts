/**
 * Project tooling regression tests (justfile recipes, helper scripts).
 * Bug ids refer to docs/RELEASE-EVALUATION.md.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { ev, post, REPO, startObs, tmpDir } from "./helpers";

const read = (rel: string) => fs.readFileSync(path.join(REPO, rel), "utf8");
const haveJust = spawnSync("just", ["--version"]).status === 0;

describe("B36 smoke script and server agree on the default token", () => {
  test("scripts/smoke-server.sh defaults to the justfile's token", () => {
    const just = read("justfile").match(/obs_token := env_var_or_default\("OBS_AUTH_TOKEN", "([^"]+)"\)/)![1];
    const smoke = read("scripts/smoke-server.sh").match(/TOK="\$\{OBS_AUTH_TOKEN:-([^}]+)\}"/)![1];
    expect(smoke).toBe(just);
  });
});

describe("B37 agent recipes load the extension whose flags they use", () => {
  const recipes = ["agent", "specagent", "htmlagent", "htmlvspec", "specping", "htmlping", "htmlvping"];

  test.skipIf(!haveJust)("every recipe that passes --o-* also passes -e <extension>", () => {
    for (const name of recipes) {
      const out = spawnSync("just", ["--dry-run", name], { cwd: REPO, encoding: "utf8" });
      const cmd = out.stderr + out.stdout;
      expect(out.status).toBe(0);
      expect(cmd).toContain("--o-name");
      expect(cmd).toMatch(/pi -e "[^"]*extension\/pi-observability\.ts"/);
      expect(cmd).toContain("OBS_AUTH_TOKEN=");
    }
  });

  test("no justfile line runs pi with --o-* flags but without the extension", () => {
    const bad = read("justfile").split("\n").filter((l) => /--o-(name|pool|tag)/.test(l) && /\bpi\b|pi_obs/.test(l) && !/pi_obs|pi -e/.test(l));
    expect(bad).toEqual([]);
  });
});

describe("backup captures a live WAL database", () => {
  test("the backup contains every event even though the server is still running", async () => {
    const obs = await startObs();
    try {
      const batch = [];
      for (let i = 0; i < 500; i++) batch.push(ev("bk", i, "user_message", { text: `m${i}` }));
      expect((await post(obs.url, batch)).json.ingested).toBe(500);

      const out = tmpDir("obs-backup");
      const res = spawnSync("bun", [path.join(REPO, "scripts/backup-db.ts"), obs.dbPath, out], { encoding: "utf8" });
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("500 events");
      const files = fs.readdirSync(out);
      expect(files).toHaveLength(1);
      const db = new Database(path.join(out, files[0]), { readonly: true });
      expect((db.query("SELECT COUNT(*) AS n FROM events").get() as any).n).toBe(500);
      expect((db.query("SELECT COUNT(*) AS n FROM sessions").get() as any).n).toBe(1);
      db.close();
    } finally { await obs.stop(); }
  });

  test("a missing database is an error, not a silent success", () => {
    const res = spawnSync("bun", [path.join(REPO, "scripts/backup-db.ts"), path.join(tmpDir("none"), "missing.db"), tmpDir("out")], { encoding: "utf8" });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("nothing to back up");
  });

  test.skipIf(!haveJust)("`just backup` uses the verified backup script", () => {
    const out = spawnSync("just", ["--dry-run", "backup"], { cwd: REPO, encoding: "utf8" });
    expect(out.stderr + out.stdout).toContain("scripts/backup-db.ts");
  });
});
