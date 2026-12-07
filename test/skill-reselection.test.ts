import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { registerAgent, resolveAgents, type Agent, type AgentScope } from "../src/agents/index.ts";
import { addPlugins } from "../src/commands/install.ts";
import { updatePlugins } from "../src/commands/marketplace.ts";
import { readLock, writeLock } from "../src/lock.ts";
import { installedPluginDir, lockPath } from "../src/paths.ts";
import { renderUpdateReport } from "../src/render/plugins.ts";
import { sourceIntent } from "../src/source-intent.ts";
import type { GitRunner } from "../src/sources.ts";
import { initTestGitRepo } from "./helpers.ts";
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
  return { pluginsDir, gitRunner, install, change, writeMcp, options, upstream };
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


test("ordinary update reconciles a followed source after reselection advances its only installed plugin", async t => {
  const { install, change, pluginsDir, gitRunner, upstream } = fixture(t);
  const peer = join(upstream, "peer");
  rmSync(peer, { recursive: true });
  initTestGitRepo(upstream);
  const git = (...args: string[]) => execFileSync("git", ["-C", upstream, ...args], { encoding: "utf8" }).trim();
  const commit = (message: string) => {
    git("add", "--all");
    git("-c", "core.hooksPath=" + join(upstream, ".git", "no-hooks"), "commit", "--quiet", "--no-gpg-sign", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const initialRevision = commit("Initial fixture");
  await install();
  const before = readLock(lockPath(pluginsDir));
  assert.deepEqual(Object.keys(before.plugins), ["delivery"]);
  assert.equal(before.plugins.delivery?.resolvedRevision, initialRevision);
  assert.equal(sourceIntent(before, source)?.mode, "all");

  change();
  mkdirSync(join(peer, ".agents"), { recursive: true });
  writeFileSync(join(peer, ".agents", ".plugin.json"), JSON.stringify({
    schemaVersion: "adg.plugin/v1", name: "peer", version: "1.0.0", description: "New sibling",
  }));
  mkdirSync(join(peer, "skills", "peer-skill"), { recursive: true });
  writeFileSync(join(peer, "skills", "peer-skill", "SKILL.md"), "---\nname: peer-skill\ndescription: Fixture skill\n---\n");
  const currentRevision = commit("Add replacement skill and a sibling plugin");
  const { reselectPluginSkills } = await import("../src/commands/reselect.ts");
  const reselected = await reselectPluginSkills({
    name: "delivery", add: ["new-skill"], replace: "old-skill", pluginsDir, gitRunner, activate: false,
  });
  assert.equal(reselected.status, "applied");
  const after = readLock(lockPath(pluginsDir));
  assert.deepEqual(Object.keys(after.plugins), ["delivery"]);
  assert.equal(after.plugins.delivery?.resolvedRevision, currentRevision);

  const options = { pluginsDir, gitRunner, revisionResolver: () => currentRevision, activate: false };
  const updated = await updatePlugins(options);
  assert.deepEqual(updated.remote[0]?.updated, ["peer"]);
  const reconciled = readLock(lockPath(pluginsDir));
  assert.deepEqual(reconciled.plugins.delivery?.selection?.skills, ["keep", "new-skill"]);
  assert.equal(reconciled.plugins.peer?.resolvedRevision, currentRevision);
  const repeated = await updatePlugins({ ...options, gitRunner: () => { assert.fail("A reconciled revision should not fetch again"); } });
  assert.deepEqual(repeated.remote[0]?.unchanged, ["delivery", "peer"]);
});


test("reselect enables only the requested skill when the saved selection excludes skills", async t => {
  const { pluginsDir, gitRunner, options } = fixture(t);
  await addPlugins({ ...options, plugins: ["delivery"], only: ["mcp"] });
  const { reselectPluginSkills } = await import("../src/commands/reselect.ts");
  const result = await reselectPluginSkills({ name: "delivery", add: ["keep"], pluginsDir, gitRunner, activate: false });
  assert.deepEqual(result.change.add, ["keep"]);
  const lock = readLock(lockPath(pluginsDir));
  assert.deepEqual(lock.plugins.delivery?.selection?.skills, ["keep"]);
  assert.ok(lock.plugins.delivery?.selection?.components.includes("mcp"));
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

test("a pending local reselection owns its payload until runtime synchronization completes", async t => {
  const root = mkdtempSync(join(tmpdir(), "adg-local-reselection-retry-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const store = join(root, "store");
  const addLocal = async (name: string) => {
    const plugin = join(root, name);
    mkdirSync(join(plugin, ".agents"), { recursive: true });
    writeFileSync(join(plugin, ".agents", ".plugin.json"), JSON.stringify({
      schemaVersion: "adg.plugin/v1", name, version: "1.0.0", description: "Local fixture",
    }));
    for (const member of ["first", "second"]) {
      const skill = join(plugin, "skills", member);
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, "SKILL.md"), "---\nname: " + member + "\ndescription: Test skill\n---\n");
    }
    await addPlugins({ spec: plugin, pluginsDir: store, skillsSubset: ["first"], activate: false });
    return plugin;
  };
  const source = await addLocal("delivery");
  const peer = await addLocal("peer");
  const initial = readLock(lockPath(store));
  initial.plugins.delivery!.selectionKnown = false;
  writeLock(lockPath(store), initial);

  let ready = false;
  const installed = new Set<string>();
  const sync: Agent["activate"] = ({ plugins }) => {
    if (!ready) return { agent: "fixture", affected: [], skipped: false,
      failures: [{ stage: "install", errorType: "TEST", message: "fixture runtime outage" }] };
    plugins.forEach(name => installed.add(name));
    return { agent: "fixture", affected: plugins, skipped: false };
  };
  const agent: Agent = {
    id: "fixture", displayName: "Fixture", adaptTarget: "claude", available: () => true, detect: () => true,
    inspectPlugins: () => [...installed].map(name => ({ id: name, name, installed: true, enabled: true })),
    listInstalled: () => [...installed], activate: sync, refresh: sync,
    deactivate: () => { throw new Error("Unexpected retirement"); },
  };
  const { reselectPluginSkills } = await import("../src/commands/reselect.ts");
  const options = { pluginsDir: store, agents: [agent], activate: true };
  const change = await reselectPluginSkills({ ...options, name: "delivery", add: ["second"] });
  assert.equal(change.status, "pending-runtime");
  const before = readLock(lockPath(store));
  writeFileSync(join(source, "skills", "second", "guide.md"), "Delivery source changed during outage");
  writeFileSync(join(peer, "skills", "first", "guide.md"), "Peer source changed during outage");

  const still = await updatePlugins(options);
  assert.ok(still.remote[0]?.pendingRuntime?.length);
  assert.deepEqual(still.local.results.map(result => result.name), ["peer"]);
  assert.deepEqual(readLock(lockPath(store)).plugins.delivery, before.plugins.delivery);

  ready = true;
  const resumed = await updatePlugins(options);
  assert.equal(resumed.remote[0]?.resumed, true, JSON.stringify(resumed.remote[0]));
  assert.ok(resumed.local.results.find(result => result.name === "delivery")?.changed);
  assert.notEqual(readLock(lockPath(store)).plugins.delivery?.sourceHash, before.plugins.delivery?.sourceHash);
});

test("local update reports installed skill files after restoring unchanged source bytes", async t => {
  const root = mkdtempSync(join(tmpdir(), "adg-local-skill-repair-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const plugin = join(root, "source");
  const store = join(root, "store");
  mkdirSync(join(plugin, ".agents"), { recursive: true });
  mkdirSync(join(plugin, "skills", "real"), { recursive: true });
  mkdirSync(join(plugin, "skills", "ghost"), { recursive: true });
  writeFileSync(join(plugin, "skills", "ghost", "guide.md"), "Support files only");
  writeFileSync(join(plugin, ".agents", ".plugin.json"), JSON.stringify({
    schemaVersion: "adg.plugin/v1", name: "example", version: "1.0.0", description: "Fixture",
    skills: ["./skills/real", "./skills/ghost"],
  }));
  writeFileSync(join(plugin, "skills", "real", "SKILL.md"), "---\nname: real\ndescription: A real skill\n---\n");
  await addPlugins({ spec: plugin, pluginsDir: store, activate: false });
  const first = await updatePlugins({ pluginsDir: store, activate: false });
  assert.equal(first.local.results[0]?.skills?.find(skill => skill.id === "example:ghost")?.installed, false);

  const entry = readLock(lockPath(store)).plugins.example!;
  const installed = installedPluginDir(store, "example", entry.origin);
  writeFileSync(join(installed, "skills", "real", "SKILL.md"), "Damaged installation");
  const refreshed = (await updatePlugins({ pluginsDir: store, activate: false })).local.results[0]!;
  assert.equal(refreshed.changed, false);
  assert.equal(refreshed.runtimeRefreshRequired, true);
  assert.ok(refreshed.skills?.some(skill => skill.id === "example:real" && skill.installed === true && skill.outcome === "applied"));
  assert.equal(refreshed.skills?.find(skill => skill.id === "example:ghost")?.installed, false);
});

test("remote updates do not count a declared directory without SKILL.md as installed", async t => {
  const { pluginsDir, gitRunner, options, upstream } = fixture(t);
  await addPlugins({ ...options, plugins: ["delivery"], only: ["skills"] });
  const plugin = join(upstream, "delivery");
  mkdirSync(join(plugin, "skills", "ghost"));
  writeFileSync(join(plugin, "skills", "ghost", "guide.md"), "Support files only");
  writeFileSync(join(plugin, ".agents", ".plugin.json"), JSON.stringify({
    schemaVersion: "adg.plugin/v1", name: "delivery", version: "2.0.0", description: "Fixture",
    skills: ["./skills/keep", "./skills/old-skill", "./skills/ghost"],
  }));
  const result = (await updatePlugins({ pluginsDir, gitRunner, revisionResolver: () => revision, activate: false })).remote[0]!;
  assert.deepEqual(result.updated, ["delivery"]);
  assert.equal(result.skills?.find(skill => skill.id === "delivery:ghost")?.installed, false);
});


test("pending reselection prints a usable update command for a custom user-scoped store", async t => {
  const root = mkdtempSync(join(tmpdir(), "adg-reselect-retry-help-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plugin = join(root, "source");
  const store = join(root, "custom store's plugins");
  mkdirSync(join(plugin, ".agents"), { recursive: true });
  writeFileSync(join(plugin, ".agents", ".plugin.json"), JSON.stringify({
    schemaVersion: "adg.plugin/v1", name: "example", version: "1.0.0", description: "CLI fixture",
  }));
  for (const member of ["first", "second"]) {
    const dir = join(plugin, "skills", member);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: " + member + "\ndescription: Test skill\n---\n");
  }
  await addPlugins({ spec: plugin, pluginsDir: store, skillsSubset: ["first"], activate: false });
  const original = resolveAgents();
  t.after(() => original.forEach(registerAgent));
  let ready = false;
  const scopes: AgentScope[] = [];
  for (const agent of original) {
    const installed = new Set<string>();
    const sync: Agent["activate"] = ({ plugins, scope }) => {
      scopes.push(scope);
      if (!ready) return { agent: agent.id, affected: [], skipped: false,
        failures: [{ stage: "install", errorType: "TEST", message: "Runtime unavailable" }] };
      plugins.forEach(name => installed.add(name));
      return { agent: agent.id, affected: plugins, skipped: false };
    };
    registerAgent({ id: agent.id, displayName: agent.displayName, adaptTarget: agent.adaptTarget,
      detect: () => agent.id === "claude", available: () => agent.id === "claude",
      inspectPlugins: () => [...installed].map(name => ({ id: name, name, installed: true, enabled: true })),
      listInstalled: () => [...installed], activate: sync, refresh: sync, deactivate: sync });
  }
  const { runPlugins } = await import("../src/cli/handlers.ts");
  const output: string[] = [];
  const originalLog = console.log;
  console.log = (...values) => output.push(values.join(" "));
  try {
    const flags = ["--dir", store, "--global"];
    const pending = await runPlugins("reselect", ["example", "--skill", "second", "--yes", ...flags]);
    assert.notEqual(pending.exitCode, 0);
    const rendered = stripVTControlCharacters(output.join("\n"));
    assert.match(rendered, /Runtime synchronization pending/i);
    assert.ok(rendered.includes("adg plugins update --dir '" + store.replaceAll("'", "'\\''") + "' --global"));
    assert.doesNotMatch(rendered, /adg plugins (sync|link)/);
    ready = true;
    const recovered = await runPlugins("update", ["--json", ...flags]);
    assert.equal(recovered.exitCode, 0, output.join("\n"));
    assert.ok(scopes.length >= 2 && scopes.every(scope => scope === "user"));
  } finally {
    console.log = originalLog;
  }
});
