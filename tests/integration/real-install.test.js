// An installation for a real office: no demo accounts, ever, and a backup that
// can be made and restored from the command line after the data is lost.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, rmDir, tempDir } from "../helpers/server.js";

test("set up, back up, lose the data, restore", () => {
  const dir = tempDir();
  const safe = tempDir();
  const key = path.join(safe, "data_key");
  fs.writeFileSync(key, "ab".repeat(32));
  const run = (script, args = [], extra = {}) => {
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join("server", script), ...args], {
      cwd: ROOT, encoding: "utf8", timeout: 30_000,
      env: { ...process.env, PORT: "48787", NYAYA_DATA_DIR: dir, NYAYA_DATA_KEY: "", NYAYA_DATA_KEY_FILE: key, NYAYA_BACKUP_DIR: path.join(safe, "backups"), NYAYA_NO_DEMO: "1", NYAYA_BOOTSTRAP_USERS: "", NYAYA_OFFLINE: "1", ...extra },
    });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  try {
    const early = run("index.js");
    assert.equal(early.code, 1, "an empty real installation does not start");
    assert.match(early.out, /There is no office yet/);

    const setup = run("setup.js", ["--office", "Smith & Lee LLP", "--admin", "jsmith", "--name", "J. Smith", "--role", "Partner"]);
    assert.equal(setup.code, 0, setup.out);
    assert.match(setup.out, /Temporary password: \S+/);

    const backup = run("backup.js");
    assert.equal(backup.code, 0, backup.out);
    const [name] = fs.readdirSync(path.join(safe, "backups"));
    const from = path.join(safe, "backups", name);

    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
    const wrong = path.join(safe, "other_key");
    fs.writeFileSync(wrong, "cd".repeat(32));
    assert.equal(run("restore.js", [from], { NYAYA_DATA_KEY_FILE: wrong }).code, 1, "another key opens nothing");
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });

    const back = run("restore.js", [from, "--apply"]);
    assert.equal(back.code, 0, back.out);
    assert.match(back.out, /Audit chain: verified/);
    assert.match(run("setup.js", ["--office", "Smith & Lee LLP", "--admin", "jsmith", "--name", "J. Smith", "--role", "Partner"]).out, /Setup failed/, "the office and account are back");
  } finally { rmDir(dir); rmDir(safe); }
});
