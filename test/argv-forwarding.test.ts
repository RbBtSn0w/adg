import { test } from "node:test";
import assert from "node:assert/strict";
import { skillsChildArgv, telemetryCommandTarget, telemetryCountsAsOperation } from "../bin/adg.ts";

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
