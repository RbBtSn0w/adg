import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp } from "./helpers.ts";
import { spawnAdg } from "./sandbox-helpers.mjs";
import { capabilities } from "../src/agents/capabilities.ts";
import { resolveConfig } from "../src/application/config.ts";
import { query, type Context } from "../src/application/query.ts";

function make(t: import("node:test").TestContext): Context {
  const base = tmp();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home"), cwd = join(base, "work");
  mkdirSync(join(home, ".agents"), { recursive: true });
  mkdirSync(cwd);
  return { cwd, home, env: {}, scope: "project", network: "offline", credentials: "none" };
}

test("trusted policy controls project input and reports winning layers", t => {
  const ctx = make(t);
  const project = join(ctx.cwd, ".adg.yaml");
  writeFileSync(project, "format: json\ntarget: claude-code");
  assert.equal(resolveConfig(ctx).values.format, "text");
  writeFileSync(join(ctx.home, ".agents/adg.yaml"), "allowProject: true\ntarget: codex");
  assert.equal(resolveConfig(ctx).values.target, "claude");
  ctx.env = { ADG_QUERY_TARGET: "agy" };
  const resolved = resolveConfig(ctx, { format: "text" });
  assert.deepEqual(resolved.sources, { target: "environment", format: "cli", allowProject: "user" });
  assert.equal(resolved.values.target, "antigravity");
  assert.equal(resolveConfig(ctx, { target: "none" }).values.target, "none");
  for (const hostile of ["token: x", "allowProject: true", "cleanup: true", "target: ../../evil",
    "format: text\nformat: quiet", "format: [", "target: &a codex\nformat: *a", "target: !!js/function evil"]) {
    writeFileSync(project, hostile);
    assert.throws(() => resolveConfig(ctx), /project/);
  }
});

test("agent detection is request scoped and target resolution feeds both local domains", async t => {
  const ctx = make(t);
  const read = capabilities(ctx);
  const first = await read("claude");
  assert.equal(first.evidence.detected, false);
  mkdirSync(join(ctx.home, ".claude"));
  assert.equal(await read("claude"), first);
  assert.equal((await capabilities(ctx)("claude")).evidence.detected, true);
  assert.equal((await capabilities(make(t))("claude")).evidence.detected, false);
  const dir = join(ctx.cwd, ".claude/skills/demo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "fixture");
  const skills = await query(ctx, { domain: "skills", operation: "discover", target: "claude" });
  assert.equal(skills.items[0]?.name, "demo");
  const plugins = await query(ctx, { domain: "plugins", operation: "list", target: "codex" });
  assert.equal(plugins.agent?.pluginScope, "global");
  assert.equal(plugins.agent?.activation, "unchecked");
});

test("config inspection and query use identical policy without exposing malformed values", t => {
  const ctx = make(t);
  const user = join(ctx.home, ".agents/adg.yaml");
  const run = (...args: string[]) => spawnAdg(args, { cwd: ctx.cwd, isolationRoot: ctx.home,
    env: { HOME: ctx.home, USERPROFILE: ctx.home, DISABLE_TELEMETRY: "1", ADG_QUERY_FORMAT: "json" } }).result;
  writeFileSync(user, "format: text");
  assert.equal(JSON.parse(run("config", "explain", "--json").stdout).sources.format, "environment");
  assert.equal(JSON.parse(run("query", "plugins", "list").stdout).status, "success");
  writeFileSync(user, "credentials: do-not-leak");
  const bad = run("config", "validate", "--json");
  assert.equal(bad.status, 1);
  assert.doesNotMatch(bad.stderr + bad.stdout, /do-not-leak/);
});

test("global XDG receipt and canonical home payload remain distinct across targets", async t => {
  const ctx = make(t);
  ctx.scope = "global";
  ctx.env = { XDG_STATE_HOME: ctx.cwd };
  mkdirSync(join(ctx.cwd, ".agents"));
  writeFileSync(join(ctx.cwd, ".agents/.skill-lock.json"), '{"version":3,"skills":{"demo":{}}}');
  mkdirSync(join(ctx.home, ".agents/skills/demo"), { recursive: true });
  writeFileSync(join(ctx.home, ".agents/skills/demo/SKILL.md"), "fixture");
  for (const target of [undefined, "codex"] as const) {
    const data = await query(ctx, { domain: "skills", operation: "list", target });
    assert.equal(data.items[0]?.state, "present");
  }
  const other = await query(ctx, { domain: "skills", operation: "list", target: "claude" });
  assert.equal(other.items[0]?.reason, "placement-unknown");
});

test("a Claude link to the matching canonical skill can be verified", async t => {
  const ctx = make(t);
  const { symlinkSync } = await import("node:fs");
  const { computeSkillFolderHash } = await import("../vendor/skills/src/skills/hash.ts");
  const canonical = join(ctx.cwd, ".agents/skills/demo");
  mkdirSync(canonical, { recursive: true });
  writeFileSync(join(canonical, "SKILL.md"), "fixture");
  mkdirSync(join(ctx.cwd, ".claude/skills"), { recursive: true });
  symlinkSync(canonical, join(ctx.cwd, ".claude/skills/demo"), "junction");
  writeFileSync(join(ctx.cwd, "skills-lock.json"), JSON.stringify({
    version: 2, skills: { demo: { computedHash: await computeSkillFolderHash(canonical) } },
  }));
  const data = await query(ctx, { domain: "skills", operation: "check", target: "claude" });
  assert.equal(data.items[0]?.state, "verified");
});

test("targeted plugin inventory handles single-file hooks without treating empty directories as capabilities", async t => {
  const ctx = make(t);
  const { baseManifest } = await import("./helpers.ts");
  const parent = join(ctx.cwd, ".agents/plugins");
  const root = join(parent, "demo");
  mkdirSync(join(root, ".agents"), { recursive: true });
  mkdirSync(join(root, "agents"));
  writeFileSync(join(root, "hooks.json"), "{}");
  writeFileSync(join(root, ".agents/.plugin.json"), JSON.stringify({ ...baseManifest, agents: "./agents/", hooks: "./hooks.json" }));
  writeFileSync(join(parent, ".plugin-lock.json"), JSON.stringify({
    version: 6, plugins: { demo: { origin: { type: "local", path: "fixture" }, version: "1.2.3" } },
  }));
  const result = await query(ctx, { domain: "plugins", operation: "list", target: "claude" });
  assert.deepEqual(result.items[0]?.supported, ["hooks"]);
});
