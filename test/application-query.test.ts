import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { symlinkSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmp } from "./helpers.ts";
import { query, type Context } from "../src/application/query.ts";
import { spawnAdg } from "./sandbox-helpers.mjs";
import { computeSkillFolderHash } from "../vendor/skills/src/skills/hash.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function context(): Context {
  const cwd = tmp(), home = tmp();
  roots.push(cwd, home);
  return { cwd, home, scope: "project", env: {}, network: "offline", credentials: "none" };
}

test("parallel queries isolate cwd and home without installing a provider or persisting migration", async () => {
  const a = context(), b = context();
  b.scope = "global";
  for (const [root, name] of [[a.cwd, "alpha"], [b.home, "beta"]] as const) {
    const dir = join(root, ".agents/skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "# Fixture");
  }
  const lock = join(a.cwd, "skills-lock.json");
  const bytes = JSON.stringify({ version: 2, skills: { alpha: { computedHash: await computeSkillFolderHash(join(a.cwd, ".agents/skills/alpha")) } } });
  writeFileSync(lock, bytes);
  const run = (ctx: Context) => query(ctx, { domain: "skills", operation: "check" });
  const [one, two] = await Promise.all([run(a), run(b)]);
  assert.deepEqual(one.items.map(i => i.name), ["alpha"]);
  assert.equal(one.status, "success");
  assert.equal(two.status, "drift");
  assert.equal(two.items[0]?.name, "beta");
  assert.equal(readFileSync(lock, "utf8"), bytes);
  const abort = new AbortController();
  abort.abort();
  assert.equal((await run({ ...a, signal: abort.signal })).status, "cancelled");
  writeFileSync(lock, "{private");
  assert.equal((await run(a)).status, "failure");
  assert.equal((await run(b)).status, "drift");
});

test("plugin CLI emits one local query result and rejects ambiguous scope", () => {
  const ctx = context();
  const args = ["query", "plugins", "list", "--json"];
  const run = (opts: string[]) => spawnAdg([...args, ...opts], {
    cwd: ctx.cwd, isolationRoot: ctx.home, env: { DISABLE_TELEMETRY: "1" },
  }).result;
  const result = run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).items, []);
  assert.equal(run(["--global", "--project"]).status, 1);
});

test("lock errors, name resolution, incomplete verification and redacted progress", async () => {
  const ctx = context();
  const dir = join(ctx.cwd, ".agents/plugins");
  mkdirSync(join(dir, "alpha"), { recursive: true });
  mkdirSync(join(dir, "alpha/.agents"));
  writeFileSync(join(dir, "alpha/.agents/.plugin.json"), "{");
  const row = { origin: { type: "local", path: "/private-source" }, version: "1.0.0" };
  writeFileSync(join(dir, ".plugin-lock.json"), JSON.stringify({ version: 6, plugins: { alpha: row, beta: row } }));
  const seen: number[] = [];
  ctx.progress = n => seen.push(n);
  const data = await query(ctx, { domain: "plugins", operation: "check" });
  assert.deepEqual(seen, [1, 2]);
  assert.equal(data.status, "partial");
  assert.equal(data.items[1]?.state, "missing");
  assert.ok(!JSON.stringify(data).includes("private-source"));
  assert.equal((await query(ctx, { domain: "plugins", operation: "resolve", term: "absent" })).status, "action-required");
  assert.equal((await query(ctx, { domain: "plugins", operation: "search", term: "ALP" })).items.length, 1);
  writeFileSync(join(ctx.cwd, "skills-lock.json"), '{"version":999,"skills":{}}');
  assert.equal((await query(ctx, { domain: "skills", operation: "list" })).status, "unsupported");
});

test("canonical links and incomplete directories never masquerade as healthy copies", async () => {
  const ctx = context();
  const dir = join(ctx.cwd, ".agents/skills");
  mkdirSync(join(dir, "empty"), { recursive: true });
  symlinkSync(ctx.home, join(dir, "linked"), "junction");
  symlinkSync(ctx.home, join(dir, "external"), "junction");
  writeFileSync(join(ctx.cwd, "skills-lock.json"), JSON.stringify({ version: 2, skills: { empty: {}, linked: {} } }));
  const data = await query(ctx, { domain: "skills", operation: "check" });
  assert.deepEqual(data.items.map(i => i.reason), ["incomplete", "link", "link"]);
  const controller = new AbortController();
  const stopped = await query({ ...ctx, signal: controller.signal, progress: () => controller.abort() },
    { domain: "skills", operation: "list" });
  assert.equal(stopped.status, "cancelled");
  assert.equal(stopped.items.length, 1);
});

test("skill names remain display labels and only sanitized paths address the store", async () => {
  const ctx = context();
  const dir = join(ctx.cwd, ".agents/skills/team-demo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "fixture");
  const file = join(ctx.cwd, "skills-lock.json");
  const inspect = () => query(ctx, { domain: "skills", operation: "list" });
  writeFileSync(file, JSON.stringify({ version: 2, skills: { "Team/Demo": {} } }));
  assert.deepEqual((await inspect()).items, [{ name: "Team/Demo", state: "present" }]);
  writeFileSync(file, JSON.stringify({ version: 2, skills: { "Team/Demo": {}, "team:demo": {} } }));
  assert.equal((await inspect()).status, "failure");
});

test("query follows shared lock files while rejecting non-file destinations", async () => {
  const ctx = context();
  const file = join(ctx.cwd, "skills-lock.json");
  const shared = join(ctx.home, "shared.json");
  writeFileSync(shared, JSON.stringify({ version: 2, skills: { demo: {} } }));
  symlinkSync(shared, file, "file");
  const list = () => query(ctx, { domain: "skills", operation: "list" });
  assert.deepEqual((await list()).items, [{ name: "demo", state: "missing" }]);
  rmSync(shared);
  assert.equal((await list()).status, "failure");
  mkdirSync(shared);
  assert.equal((await list()).status, "failure");
});

test("discovery retains readable siblings on a per-entry error", async t => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("requires Unix permission enforcement");
  const { chmodSync } = await import("node:fs");
  const ctx = context();
  const dir = join(ctx.cwd, ".agents/skills");
  for (const name of ["alpha", "beta", "zeta"]) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "SKILL.md"), "ok");
  }
  chmodSync(join(dir, "beta"), 0);
  try {
    for (const operation of ["discover", "check"] as const) {
      const result = await query(ctx, { domain: "skills", operation });
      assert.equal(result.status, "partial");
      assert.deepEqual(result.items.sort((a, b) => a.name.localeCompare(b.name)), [
        { name: "alpha", state: "untracked" },
        { name: "beta", state: "unknown", reason: "unreadable" },
        { name: "zeta", state: "untracked" },
      ]);
    }
  } finally {
    chmodSync(join(dir, "beta"), 0o700);
  }
});

test("global discovery reads XDG receipts against Home payloads", async () => {
  const ctx = context();
  ctx.scope = "global";
  ctx.env = { XDG_STATE_HOME: ctx.cwd };
  mkdirSync(join(ctx.cwd, ".agents"));
  writeFileSync(join(ctx.cwd, ".agents/.skill-lock.json"), '{"version":3,"skills":{"alpha":{}}}');
  for (const name of ["alpha", "beta"]) {
    const path = join(ctx.home, ".agents/skills", name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), "fixture");
  }
  const data = await query(ctx, { domain: "skills", operation: "discover" });
  assert.deepEqual(data.items, [{ name: "alpha", state: "present" }, { name: "beta", state: "untracked" }]);
});

test("plugin list distinguishes inaccessible manifests from absence", async t => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("requires Unix permission enforcement");
  const { chmodSync } = await import("node:fs");
  const ctx = context();
  const dir = join(ctx.cwd, ".agents/plugins");
  const plugin = join(dir, "alpha");
  mkdirSync(join(plugin, ".agents"), { recursive: true });
  writeFileSync(join(plugin, ".agents/.plugin.json"), "{}");
  const row = { origin: { type: "local", path: "/fixture" }, version: "1.0.0" };
  writeFileSync(join(dir, ".plugin-lock.json"), JSON.stringify({ version: 6, plugins: { alpha: row } }));
  chmodSync(plugin, 0);
  try {
    const data = await query(ctx, { domain: "plugins", operation: "list" });
    assert.equal(data.status, "failure");
    assert.equal(data.items[0]?.reason, "unreadable");
  } finally {
    chmodSync(plugin, 0o700);
  }
});

test("nested plugin errors identify the plugin and preserve readable siblings", async t => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("requires Unix permission enforcement");
  const { chmodSync } = await import("node:fs");
  const ctx = context();
  const group = join(ctx.cwd, ".agents/plugins/owner__repo");
  for (const name of ["alpha", "beta", "zeta"]) {
    mkdirSync(join(group, name, ".agents"), { recursive: true });
    writeFileSync(join(group, name, ".agents/.plugin.json"), "{}");
  }
  chmodSync(join(group, "beta"), 0);
  try {
    for (const operation of ["discover", "check"] as const) {
      const data = await query(ctx, { domain: "plugins", operation });
      assert.equal(data.status, "partial");
      assert.deepEqual(data.items.sort((a, b) => a.name.localeCompare(b.name)), [
        { name: "alpha", state: "untracked" },
        { name: "beta", state: "unknown", reason: "unreadable" },
        { name: "zeta", state: "untracked" },
      ]);
    }
  } finally {
    chmodSync(join(group, "beta"), 0o700);
  }
});
