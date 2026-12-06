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

describe("typecheck.sh Pi version floor", () => {
  const fakePi = (version) => {
    const dir = mkdtempSync(join(tmpdir(), "sp-fake-pi-"));
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "index.d.ts"), "export {};\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version }));
    return dir;
  };

  it("prints the resolved version first and fails clearly below 1.8.0", () => {
    const dir = fakePi("1.1.0");
    try {
      const r = sh("typecheck.sh", [], { PI_PKG: dir });
      assert.equal(r.status, 2);
      assert.match(r.stdout.split("\n")[0], /Pi 1\.1\.0 at /);
      assert.match(r.stderr, /1\.1\.0 is older than 1\.8\.0/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts 1.8.0 and later, compared numerically (1.10 is not older than 1.8)", () => {
    // A stub tsc, so this checks only the floor and never type-checks or downloads.
    const bin = mkdtempSync(join(tmpdir(), "sp-fake-tsc-"));
    writeFileSync(join(bin, "tsc"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    try {
    for (const v of ["1.8.0", "1.10.0", "2.0.0"]) {
      const dir = fakePi(v);
      try {
        const r = sh("typecheck.sh", [], { PI_PKG: dir, PATH: `${bin}:${process.env.PATH}` });
        assert.equal(r.status, 0, `${v}: ${r.stderr}`);
        assert.match(r.stdout.split("\n")[0], new RegExp(`Pi ${v.replace(/\./g, "\\.")} at `));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
