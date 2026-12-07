import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { skillsChildArgv, telemetryCommandTarget, telemetryCountsAsOperation } from "../bin/adg.ts";
import { selfCliArgv } from "../vendor/skills/src/self-cli.ts";
import { resolveSelfCliEntry } from "../vendor/skills/src/update.ts";

/**
 * Re-invoking a `.ts` entry under Node must forward `process.execArgv` so the
 * child inherits flags like --experimental-strip-types (required to run TS
 * directly on Node 22.6–23.5). Two entry points do this re-invocation — the
 * `adg skills` bridge (skillsChildArgv) and the skills self-update
 * (selfCliArgv) — and both must place execArgv before the entry and its args.
 */

// (Regression: PR #1 review thread, commit bdd5d6c, T1–T3.)
test("skillsChildArgv: prepends execArgv before the entry and args", () => {
  assert.deepEqual(
    skillsChildArgv("/x/cli.ts", ["add", "foo"], ["--experimental-strip-types"]),
    ["--experimental-strip-types", "/x/cli.ts", "add", "foo"]
  );
});

test("skillsChildArgv: an empty execArgv leaves entry and args first", () => {
  assert.deepEqual(skillsChildArgv("/x/cli.ts", ["list"], []), ["/x/cli.ts", "list"]);
});

test("telemetryCommandTarget canonicalizes supported aliases", () => {
  assert.equal(telemetryCommandTarget("anthropic"), "claude");
  assert.equal(telemetryCommandTarget("openai"), "codex");
  assert.equal(telemetryCommandTarget("agy"), "antigravity");
  assert.equal(telemetryCommandTarget("gemini"), "antigravity");
  assert.equal(telemetryCommandTarget("all"), "all");
  assert.equal(telemetryCommandTarget("unknown"), "none");
  assert.equal(telemetryCommandTarget(undefined), "none");
});

test("product activity counts actual commands, excluding help and previews", () => {
  const operations = [
    ["plugins", "list"],
    ["plugin", "rm", "example"],
    ["plugins", "marketplace", "list"],
    ["plugins", "cache", "status"],
    ["skills", "ls"],
    ["skill", "use", "example"],
    ["update", "--dev"],
    ["update", "-d"],
  ];
  const nonOperations = [
    ["plugins"],
    ["plugins", "list", "--help"],
    ["plugins", "unknown"],
    ["plugins", "marketplace"],
    ["plugins", "cache", "status", "-h"],
    ["skills", "--version"],
    ["skills", "update", "--help"],
    ["skills", "unknown"],
    ["update", "--dry-run"],
    ["update", "-d", "--dry-run"],
    ["update", "--help"],
    ["update", "--tag"],
  ];
  for (const args of operations) assert.equal(telemetryCountsAsOperation(args), true, args.join(" "));
  for (const args of nonOperations) assert.equal(telemetryCountsAsOperation(args), false, args.join(" "));
});

test("selfCliArgv: forwards execArgv for the global-update invocation", () => {
  assert.deepEqual(
    selfCliArgv("/c/cli.ts", ["add", "url", "-g", "-y"], ["--experimental-strip-types"]),
    ["--experimental-strip-types", "/c/cli.ts", "add", "url", "-g", "-y"]
  );
});

test("selfCliArgv: forwards multiple Node flags for the project-update invocation", () => {
  assert.deepEqual(
    selfCliArgv("/c/cli.ts", ["add", "url", "--skill", "s", "-y"], ["--a", "--b"]),
    ["--a", "--b", "/c/cli.ts", "add", "url", "--skill", "s", "-y"]
  );
});

test("selfCliArgv: empty execArgv keeps the cli entry first", () => {
  assert.deepEqual(selfCliArgv("/c/cli.ts", ["add", "url", "-g", "-y"], []), [
    "/c/cli.ts",
    "add",
    "url",
    "-g",
    "-y",
  ]);
});

test("resolveSelfCliEntry: source layout re-invokes the TypeScript ADG entrypoint", () => {
  const root = mkdtempSync(join(tmpdir(), "adg-source-entry-"));
  try {
    const moduleDir = join(root, "vendor", "skills", "src");
    const sourceEntry = join(root, "bin", "adg.ts");

    assert.equal(
      resolveSelfCliEntry(moduleDir, (path) => path === sourceEntry),
      sourceEntry
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveSelfCliEntry: published dist layout re-invokes dist/bin/adg.js once", () => {
  const root = mkdtempSync(join(tmpdir(), "adg-dist-entry-"));
  try {
    const moduleDir = join(root, "dist", "vendor", "skills", "src");
    const distEntry = join(root, "dist", "bin", "adg.js");

    assert.equal(resolveSelfCliEntry(moduleDir, () => false), distEntry);
    assert.ok(!distEntry.includes(`${join("dist", "dist")}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
