import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addPlugins } from "../src/commands/install.ts";
import { updatePlugins } from "../src/commands/marketplace.ts";
import { readLock, writeLock } from "../src/lock.ts";
import { installedPluginDir, lockPath } from "../src/paths.ts";
import { renderUpdateReport } from "../src/render/plugins.ts";
import { sourceIntent } from "../src/source-intent.ts";
import type { GitRunner } from "../src/sources.ts";
import { spawnAdg } from "./sandbox-helpers.mjs";

const source = "example/skill-fixture";
const revision = "b".repeat(40);

function fixture(t: { after(cleanup: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "adg-skill-reselection-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const upstream = join(root, "source");
  const pluginsDir = join(root, "install");
  for (const name of ["delivery", "peer"]) {
    mkdirSync(join(upstream, name, ".agents"), { recursive: true });
    writeFileSync(join(upstream, name, ".agents", ".plugin.json"), JSON.stringify({
      schemaVersion: "adg.plugin/v1", name, version: "1.0.0", description: "Synthetic fixture", skills: "./skills/",
      ...(name === "delivery" ? { mcpServers: "./mcp.json" } : {}),
    }));
  }
  const writeMcp = (command: string) => writeFileSync(join(upstream, "delivery", "mcp.json"), JSON.stringify({ mcpServers: { stable: { command } } }));
  writeMcp("synthetic-server");
  const skill = (name: string) => {
    const dir = join(upstream, "delivery", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), ["---", "name: " + name, "description: Fixture skill", "---", ""].join("\n"));
    return dir;
  };
  skill("old-skill");
  const common = skill("keep");
  writeFileSync(join(common, "guide.md"), "before");
  const gitRunner: GitRunner = args => cpSync(upstream, args.at(-1)!, { recursive: true });
  const options = { spec: source, pluginsDir, gitRunner, targets: ["codex"] as ["codex"], agents: [], activate: false };
  const install = () => addPlugins({ ...options, all: true, confirmFull: async () => false,
    selectComponents: async () => ({ components: ["skills", "mcp"], skills: ["keep", "old-skill"], mcp: ["stable"] }) });
  const change = () => {
    rmSync(join(upstream, "delivery", "skills", "old-skill"), { recursive: true });
    skill("new-skill");
    skill("unrelated");
    writeFileSync(join(common, "guide.md"), "after");
  };
  return { pluginsDir, gitRunner, install, change, writeMcp };
}

test("update reports whole-skill content changes and a blocked replacement without applying it", async t => {
  const { install, change, pluginsDir, gitRunner } = fixture(t);
  await install();
  change();
  const report = await updatePlugins({ pluginsDir, gitRunner, revisionResolver: () => revision, activate: false });
  const result = report.remote[0]!;
  assert.ok(result.actionRequired?.length);
  assert.deepEqual(result.skills?.filter(entry => entry.id.startsWith("delivery:")), [
    { id: "delivery:keep", change: "modified", installed: true, selected: true, outcome: "retained" },
    { id: "delivery:new-skill", change: "added", installed: false, selected: false, outcome: "not-selected" },
    { id: "delivery:old-skill", change: "removed", installed: true, selected: true, outcome: "review-required" },
    { id: "delivery:unrelated", change: "added", installed: false, selected: false, outcome: "not-selected" },
  ]);
  assert.match(renderUpdateReport(report, { verbose: true }).join("\n"), /delivery:old-skill.+review required/);
});

test("explicit single-plugin replacement preserves sibling, source subscription and runtime disable", async t => {
  const { install, change, pluginsDir, gitRunner } = fixture(t);
  await install();
  const before = readLock(lockPath(pluginsDir));
  before.plugins.delivery!.runtimeStates = { codex: false };
  writeLock(lockPath(pluginsDir), before);
  change();
  const { reselectPluginSkills } = await import("../src/commands/reselect.ts");
  const opts = { name: "delivery", add: ["new-skill"], replace: "old-skill", pluginsDir, gitRunner, activate: false };
  assert.equal((await reselectPluginSkills({ ...opts, confirm: async () => false })).status, "cancelled");
  assert.deepEqual(readLock(lockPath(pluginsDir)), before);
  assert.equal((await reselectPluginSkills(opts)).status, "applied");
  const after = readLock(lockPath(pluginsDir));
  assert.deepEqual(after.plugins.peer, before.plugins.peer);
  assert.deepEqual(after.plugins.delivery?.runtimeStates, { codex: false });
  assert.deepEqual(after.plugins.delivery?.selection?.mcp, ["stable"]);
  assert.equal(sourceIntent(after, source)?.mode, "all");
  assert.deepEqual(sourceIntent(after, source)?.roots, sourceIntent(before, source)?.roots);
  const installed = installedPluginDir(pluginsDir, "delivery", after.plugins.delivery!.origin);
  for (const skill of ["keep", "new-skill"]) assert.ok(existsSync(join(installed, "skills", skill, "SKILL.md")));
  for (const skill of ["old-skill", "unrelated"]) assert.ok(!existsSync(join(installed, "skills", skill, "SKILL.md")));
  assert.equal((await reselectPluginSkills(opts)).status, "unchanged");
  assert.deepEqual(readLock(lockPath(pluginsDir)), after);
});


test("single-plugin reselection protects checked-out identity, authorizations and newer choices", async t => {
  const { install, change, writeMcp, pluginsDir, gitRunner } = fixture(t);
  await install();
  change();
  const { reselectPluginSkills } = await import("../src/commands/reselect.ts");
  const options = { name: "delivery", add: ["new-skill"], replace: "old-skill", pluginsDir, gitRunner, activate: false };
  const before = readLock(lockPath(pluginsDir));
  await assert.rejects(reselectPluginSkills({ ...options, add: ["nonexistent"] }), /unavailable at the installed source\/ref/);
  writeMcp("synthetic-changed-server");
  await assert.rejects(reselectPluginSkills(options), /Approval required/);
  assert.deepEqual(readLock(lockPath(pluginsDir)), before);
  writeMcp("synthetic-server");
  await assert.rejects(reselectPluginSkills({ ...options, confirm: async () => {
    const concurrent = readLock(lockPath(pluginsDir));
    concurrent.plugins.peer!.state = "disabled";
    writeLock(lockPath(pluginsDir), concurrent);
    return true;
  } }), /selection changed after review/i);
  const after = readLock(lockPath(pluginsDir));
  assert.deepEqual(after.plugins.delivery, before.plugins.delivery);
  assert.equal(after.plugins.peer?.state, "disabled");
});


test("reselect CLI requires an explicit selection and returns the same change in JSON", async t => {
  const root = mkdtempSync(join(tmpdir(), "adg-reselect-cli-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const plugin = join(root, "source");
  const pluginsDir = join(root, "plugins");
  mkdirSync(join(plugin, ".agents"), { recursive: true });
  writeFileSync(join(plugin, ".agents", ".plugin.json"), JSON.stringify({
    schemaVersion: "adg.plugin/v1", name: "example", version: "1.0.0", description: "CLI fixture", skills: "./skills/",
  }));
  for (const name of ["current", "alternative"]) {
    const dir = join(plugin, "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: " + name + "\ndescription: CLI fixture\n---\n");
  }
  await addPlugins({ spec: plugin, pluginsDir, skillsSubset: ["current"], activate: false });
  const before = readLock(lockPath(pluginsDir));
  const state = join(root, "state");
  mkdirSync(join(state, "adg"), { recursive: true });
  writeFileSync(join(state, "adg", "update-check.json"), JSON.stringify({ checkedAt: new Date().toISOString(), latestVersion: "0.0.0" }));
  const run = (...args: string[]) => spawnAdg([
    "plugins", "reselect", "example", "--dir", pluginsDir, "--skill", "alternative", "--replace", "current", "--json", ...args,
  ], {
    isolationRoot: join(root, "isolation"), cwd: root, env: {
      PATH: join(root, "empty-path"), CODEX_HOME: join(root, "no-codex"), CLAUDE_CONFIG_DIR: join(root, "no-claude"),
      XDG_STATE_HOME: state, DISABLE_TELEMETRY: "1",
    },
  }).result;
  const rejected = run();
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Pass --yes/);
  assert.deepEqual(readLock(lockPath(pluginsDir)), before);
  const applied = run("--yes");
  assert.equal(applied.status, 0, applied.stderr + applied.stdout);
  const report = JSON.parse(applied.stdout);
  assert.equal(report.schemaVersion, "adg.plugins.reselect/v1");
  assert.equal(report.status, "applied");
  assert.deepEqual(report.change.add, ["alternative"]);
  assert.deepEqual(report.change.remove, ["current"]);
  assert.deepEqual(readLock(lockPath(pluginsDir)).plugins.example?.selection?.skills, ["alternative"]);
});

test("local plugin rescans report skill bundle changes in the same result format", async t => {
  const root = mkdtempSync(join(tmpdir(), "adg-local-skill-update-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const plugin = join(root, "source");
  const store = join(root, "store");
  const skill = join(plugin, "skills", "local-skill");
  mkdirSync(join(plugin, ".agents"), { recursive: true });
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(plugin, ".agents", ".plugin.json"), JSON.stringify({
    schemaVersion: "adg.plugin/v1", name: "local-plugin", version: "1.0.0", description: "Local fixture", skills: "./skills/",
  }));
  writeFileSync(join(skill, "SKILL.md"), "---\nname: local-skill\ndescription: Local fixture\n---\n");
  await addPlugins({ spec: plugin, pluginsDir: store, activate: false });
  writeFileSync(join(skill, "guide.md"), "Local support file change");
  const result = await updatePlugins({ pluginsDir: store, activate: false });
  assert.deepEqual(result.local.results[0]?.skills, [
    { id: "local-plugin:local-skill", change: "modified", installed: true, selected: true, outcome: "applied" },
  ]);
  assert.match(renderUpdateReport(result, { verbose: true }).join("\n"), /local-plugin:local-skill.+modified/);
});
