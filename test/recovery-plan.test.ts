import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { spawnAdg } from "./sandbox-helpers.mjs";
import { tmp, scaffoldSource } from "./helpers.ts";
import { planRecovery, applyRecovery } from "../src/application/recovery.ts";
import type { Context } from "../src/application/query.ts";
import { computeSkillFolderHash } from "../vendor/skills/src/skills/hash.ts";
import { installPlugin } from "../src/commands/install/install-one.ts";

async function setup(t: import("node:test").TestContext) {
  const cwd = tmp();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const ctx: Context = { cwd, home: cwd, scope: "project", env: {}, network: "offline", credentials: "none" };
  const source = join(cwd, "backup");
  mkdirSync(source);
  const file = join(source, "SKILL.md");
  writeFileSync(file, "---\nname: demo\ndescription: hi\n---\n");
  const lock = join(cwd, "skills-lock.json");
  const computedHash = await computeSkillFolderHash(source);
  writeFileSync(lock, JSON.stringify({ version: 2, skills: { demo: { source: "fixture", sourceType: "git", computedHash } } }));
  const request = { domain: "skills" as const, name: "demo", source };
  return { ctx, request, lock, file, target: join(cwd, ".agents/skills/demo") };
}

test("preview is read-only, concurrent applications restore once, repeats keep", async t => {
  const { ctx, request, lock, target, file } = await setup(t);
  const original = readFileSync(lock);
  const plan = await planRecovery(ctx, request);
  assert.equal(plan.action, "restore");
  assert.ok(!existsSync(join(ctx.cwd, ".agents")));
  const results = await Promise.all([applyRecovery(ctx, request, plan.id), applyRecovery(ctx, request, plan.id)]);
  assert.equal(results.filter(r => r.status === "restored").length, 1);
  assert.deepEqual(readFileSync(join(target, "SKILL.md")), readFileSync(file));
  assert.deepEqual(readFileSync(lock), original);
  assert.equal((await planRecovery(ctx, request)).action, "keep");
  writeFileSync(join(target, "SKILL.md"), "edited");
  assert.equal((await planRecovery(ctx, request)).action, "preserve");
  assert.equal(readFileSync(join(target, "SKILL.md"), "utf8"), "edited");
});

test("plans reject stale locks, replaced snapshots, conflicting ownership and links", async t => {
  const { ctx, request, lock, target, file } = await setup(t);
  const plan = await planRecovery(ctx, request);
  writeFileSync(lock, readFileSync(lock, "utf8") + "\n");
  assert.equal((await applyRecovery(ctx, request, plan.id)).status, "stale");
  const next = await planRecovery(ctx, request);
  writeFileSync(file, "changed");
  assert.equal((await applyRecovery(ctx, request, next.id)).status, "stale");
  assert.ok(!existsSync(target));
  ctx.env = { ADG_PLUGINS_HOME: join(ctx.home, ".agents/skills") };
  ctx.scope = "global";
  assert.equal((await planRecovery(ctx, request)).action, "preserve");
  ctx.scope = "project";
  symlinkSync(request.source, join(ctx.cwd, ".agents"), "junction");
  assert.equal((await planRecovery(ctx, request)).action, "preserve");
});

test("plugin restore materializes only the locked selection without native activation", async t => {
  const { ctx } = await setup(t);
  const { dir: source } = scaffoldSource(ctx.cwd);
  const pluginsDir = join(ctx.cwd, ".agents/plugins");
  const request = { domain: "plugins" as const, name: "pkgdemo", source };
  const installed = installPlugin({ source, pluginsDir, selection: { components: ["skills"], skills: ["hello"] } });
  const lock = join(pluginsDir, ".plugin-lock.json");
  const original = readFileSync(lock);
  rmSync(installed.installedTo, { recursive: true });
  const plan = await planRecovery(ctx, request);
  assert.equal(plan.action, "restore");
  assert.equal((await applyRecovery(ctx, request, plan.id)).status, "restored");
  assert.equal((await planRecovery(ctx, request)).action, "keep");
  assert.ok(existsSync(join(installed.installedTo, "skills/hello/SKILL.md")));
  assert.deepEqual(readFileSync(lock), original);
});

test("CLI requires approval of the same canonical target and rejects copy-only receipts", async t => {
  const { ctx, request, lock, target } = await setup(t);
  const run = (...extra: string[]) => spawnAdg(["recover", "skills", "demo", "--from", request.source, ...extra], {
    cwd: ctx.cwd, isolationRoot: join(ctx.cwd, "sandbox"),
    env: { DISABLE_TELEMETRY: "1", HOME: ctx.home, XDG_STATE_HOME: ctx.home, ADG_PLUGINS_HOME: join(ctx.home, "other") },
  }).result;
  const preview = run("--dry-run", "--json");
  assert.equal(preview.status, 0, preview.stderr);
  const { id, visibility } = JSON.parse(preview.stdout);
  assert.match(visibility, /immediately/);
  assert.equal(run("--apply", "0".repeat(64), "--quiet").status, 1);
  assert.ok(!existsSync(target));
  const cancelled = AbortSignal.abort();
  assert.equal((await applyRecovery({ ...ctx, signal: cancelled }, request, id)).status, "cancelled");
  const applied = run("--apply", id, "--quiet");
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(applied.stdout, "");
  assert.ok(existsSync(target));
  const receipt = JSON.parse(readFileSync(lock, "utf8"));
  receipt.skills.demo.installMode = "copy";
  writeFileSync(lock, JSON.stringify(receipt));
  assert.equal((await planRecovery(ctx, request)).action, "preserve");
});

test("ignored preview flags never authorize an add or removal", async t => {
  const { ctx, request, target } = await setup(t);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "SKILL.md"), readFileSync(join(request.source, "SKILL.md")));
  for (const args of [["remove", "demo"], ["add", request.source], ["install", request.source]]) {
    const result = spawnAdg(["skills", ...args, "--dry-run", "-y", "-a", "codex"], {
      cwd: ctx.cwd, isolationRoot: join(ctx.cwd, "sandbox"),
      env: { HOME: ctx.home, USERPROFILE: ctx.home, DISABLE_TELEMETRY: "1" },
    }).result;
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /--dry-run/);
    assert.ok(existsSync(join(target, "SKILL.md")));
  }
});

test("directory permission changes invalidate approval where modes are supported", async t => {
  const { chmodSync, statSync } = await import("node:fs");
  const { ctx, request } = await setup(t);
  const before = await planRecovery(ctx, request);
  const mode = statSync(request.source).mode;
  chmodSync(request.source, (mode & 0o777) ^ 0o010);
  const after = await planRecovery(ctx, request);
  assert.equal(after.id === before.id, statSync(request.source).mode === mode);
});

test("a distinct case-only backup sibling is eligible on case-sensitive volumes", async t => {
  const { ctx, request, target, file } = await setup(t);
  const source = join(ctx.cwd, ".agents/skills/Demo");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "SKILL.md"), readFileSync(file));
  const plan = await planRecovery(ctx, { ...request, source });
  if (existsSync(target)) {
    assert.equal(plan.action, "keep");
  } else {
    assert.equal(plan.action, "restore");
    assert.equal((await applyRecovery(ctx, { ...request, source }, plan.id)).status, "restored");
  }
  assert.deepEqual(readFileSync(join(source, "SKILL.md")), readFileSync(file));
});

test("plugin recovery cleans read-only staging without changing backup permissions", async t => {
  const { chmodSync, statSync, readdirSync } = await import("node:fs");
  const { ctx } = await setup(t);
  const { dir: source } = scaffoldSource(ctx.cwd);
  const pluginsDir = join(ctx.cwd, ".agents/plugins");
  const request = { domain: "plugins" as const, name: "pkgdemo", source };
  const installed = installPlugin({ source, pluginsDir, selection: { components: ["skills"], skills: ["hello"] } });
  rmSync(installed.installedTo, { recursive: true });
  const restricted = join(source, "skills/hello");
  const mode = statSync(restricted).mode & 0o777;
  const manifest = join(source, ".agents/.plugin.json");
  const original = readFileSync(manifest);
  const manifestMode = statSync(manifest).mode & 0o777;
  chmodSync(manifest, 0o444);
  const readOnlyMode = statSync(manifest).mode & 0o777;
  chmodSync(restricted, 0o555);
  try {
    const before = statSync(restricted).mode;
    const plan = await planRecovery(ctx, request);
    assert.equal(plan.action, "restore");
    assert.equal((await applyRecovery(ctx, request, plan.id)).status, "restored");
    assert.equal(statSync(restricted).mode, before);
    assert.deepEqual(readFileSync(manifest), original);
    assert.equal(statSync(manifest).mode & 0o777, readOnlyMode);
    assert.equal(statSync(join(installed.installedTo, ".agents/.plugin.json")).mode & 0o777, readOnlyMode);
    assert.equal((await planRecovery(ctx, request)).action, "keep");
    assert.ok(!readdirSync(pluginsDir).some(name => name.startsWith(".adg-recovery-")));
  } finally {
    chmodSync(manifest, manifestMode);
    chmodSync(restricted, mode);
    for (const dir of [installed.installedTo, ...readdirSync(pluginsDir)
      .filter(name => name.startsWith(".adg-recovery-")).map(name => join(pluginsDir, name, "source"))]) {
      const path = join(dir, "skills/hello");
      if (existsSync(path)) chmodSync(path, mode);
    }
  }
});
