import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const { tree, verify, compare } = await import("../scripts/" + "skills-governance.mjs");
const manifest = JSON.parse(readFileSync("vendor/skills/inventory.json", "utf8"));
const local = tree("vendor/skills");

test("the reviewed Skills inventory matches the complete shipped tree and harness", () => {
  verify(manifest, local);
  for (const name of ["LICENSE", "package.json", "src/cli.ts", "ThirdPartyNoticeText.txt"]) {
    const copy = { ...local };
    delete copy[name];
    assert.throws(() => verify(manifest, copy), /Inventory drift/);
  }
  assert.throws(() => verify(manifest, { ...local, extra: "unexpected" }), /Inventory drift/);
  const changed = structuredClone(manifest);
  const entry = changed.files["src/cli.ts"];
  delete entry.patch;
  assert.throws(() => verify(changed, local), /Unclassified/);
  changed.files["LICENSE"].patch = "home";
  assert.throws(() => verify(changed, local), /Stale patch/);
  assert.throws(() => verify({ ...manifest, harness: {} }, local), /Missing test adaptation/);
});

test("candidate reports distinguish absorption, deletion and overlapping patches", () => {
  const patched = { upstream: "old", local: "new", patch: "home" };
  const same = { upstream: "old", local: "old" };
  assert.deepEqual(compare({ a: patched, b: same, c: patched, d: same },
    { a: "new", c: "other", d: "updated", e: "new" }).map((row: { change: string }) => row.change),
  ["absorbed", "removed", "overlap", "updated", "added"]);
});
