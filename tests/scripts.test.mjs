/**
 * Tests for the shell scripts' argument handling: scripts/sync-upstream.sh and
 * scripts/typecheck.sh. Nothing here writes to skills/ or calls the network.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const sh = (script, args, env = {}) =>
  spawnSync("bash", [join(ROOT, "scripts", script), ...args], { encoding: "utf8", env: { ...process.env, ...env } });

describe("sync-upstream.sh arguments", () => {
  // SUPERPOWERS_SRC is this repository, so a bad argument can never reach GitHub.
  const env = { SUPERPOWERS_SRC: ROOT };

  it("rejects an unknown flag instead of handing it to git", () => {
    for (const flag of ["--chek", "--output=/tmp/x", "-v"]) {
      const r = sh("sync-upstream.sh", [flag], env);
      assert.equal(r.status, 2, flag);
      assert.match(r.stderr, /unknown option/);
      assert.match(r.stderr, /usage/i);
      assert.doesNotMatch(r.stderr, /git archive|error: unknown option '/, "git never saw it");
    }
  });

  it("takes at most one ref", () => {
    const r = sh("sync-upstream.sh", ["--check", "v1", "v2"], env);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /one ref/);
  });

  it("verifies the ref is a commit before using it", () => {
    const r = sh("sync-upstream.sh", ["--check", "sp-no-such-ref"], env);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /not a commit.*sp-no-such-ref/);
  });
});
