import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { ADAPTER_TARGETS } from "../src/adapters/index.ts";
import { installPlugin } from "../src/commands/install.ts";
import { ADG_SCHEMA_VERSION, LOCK_VERSION } from "../src/types.ts";
import { spawnAdg } from "./sandbox-helpers.mjs";
import {
  CACHE_USAGE,
  MARKETPLACE_USAGE,
  PLUGIN_COMMANDS,
  TOP_USAGE,
  parseVerb,
  renderPluginsHelp,
  renderVerbHelp,
  requireSingleTarget,
  resolveComponents,
  resolveScopeDir,
  resolveTargets,
  scopeOf,
} from "../src/cli/index.ts";
import { updateResultCounts } from "../src/cli/handlers.ts";
import { projectStoreIsGlobalTrap, promoteGlobalTrap, runPlugins } from "../src/cli/handlers.ts";

// Usage errors unwind resource owners rather than terminating the process.
function expectFail(fn: () => unknown): void {
  const original = console.error;
  console.error = () => {};
  try { assert.throws(fn, /./); }
  finally { console.error = original; }
}

async function expectFailAsync(fn: () => Promise<unknown>): Promise<void> {
  const original = console.error;
  console.error = () => {};
  try {
    const result = await fn();
    assert.equal((result as { exitCode: number }).exitCode, 1);
  } finally { console.error = original; }
}

test("projectStoreIsGlobalTrap flags only a project scope whose store is the global store", () => {
  // The home==global trap: project scope, but the resolved dirs coincide.
  assert.equal(projectStoreIsGlobalTrap(false, "/h/.agents/plugins", "/h/.agents/plugins"), true);
  // Explicit global is never the trap.
  assert.equal(projectStoreIsGlobalTrap(true, "/h/.agents/plugins", "/h/.agents/plugins"), false);
  // A genuine project store distinct from global is fine.
  assert.equal(projectStoreIsGlobalTrap(false, "/repo/.agents/plugins", "/h/.agents/plugins"), false);
});

test("promoteGlobalTrap promotes a project scope whose store is the global store", () => {
  // Pass the store dirs explicitly so the test is independent of cwd/env: a
  // project store equal to the global store is the home==global trap.
  const origErr = console.error;
  let warned = false;
  console.error = () => {
    warned = true;
  };
  try {
    assert.equal(promoteGlobalTrap(false, "/h/.agents/plugins", "/h/.agents/plugins"), true);
    assert.equal(warned, true, "expected a promotion warning");
    warned = false;
    // Already global, or a distinct project store: no promotion, no warning.
    assert.equal(promoteGlobalTrap(true, "/h/.agents/plugins", "/h/.agents/plugins"), true);
    assert.equal(promoteGlobalTrap(false, "/repo/.agents/plugins", "/h/.agents/plugins"), false);
    assert.equal(warned, false, "did not expect a warning when there is no trap");
  } finally {
    console.error = origErr;
  }
});

test("a mutating verb without a scope flag fails in a non-interactive run", async () => {
  const stdin = process.stdin as { isTTY?: boolean };
  const orig = stdin.isTTY;
  stdin.isTTY = false;
  try {
    await expectFailAsync(() => runPlugins("sync", ["--target", "claude"]));
  } finally {
    stdin.isTTY = orig;
  }
});

test("a mutating verb rejects contradictory --global and --project", async () => {
  await expectFailAsync(() => runPlugins("sync", ["--target", "claude", "--global", "--project"]));
});

test("resolveTargets maps friendly aliases to canonical ids", () => {
  assert.deepEqual(resolveTargets("agy"), ["antigravity"]);
  assert.deepEqual(resolveTargets("gemini"), ["antigravity"]);
  assert.deepEqual(resolveTargets("openai"), ["codex"]);
  assert.deepEqual(resolveTargets("anthropic"), ["claude"]);
});

test("resolveTargets returns every target for undefined / all", () => {
  assert.deepEqual(resolveTargets(undefined), [...ADAPTER_TARGETS]);
  assert.deepEqual(resolveTargets("all"), [...ADAPTER_TARGETS]);
});

test("resolveTargets exits on an unknown target", () => {
  expectFail(() => resolveTargets("nope"));
});

test("requireSingleTarget rejects a missing or 'all' target", () => {
  expectFail(() => requireSingleTarget(undefined, "link"));
  expectFail(() => requireSingleTarget("all", "sync"));
});

test("requireSingleTarget returns the one resolved target", () => {
  assert.equal(requireSingleTarget("agy", "link"), "antigravity");
  assert.equal(requireSingleTarget("claude", "sync"), "claude");
});

test("resolveComponents parses, trims, and validates a --only list", () => {
  assert.equal(resolveComponents(undefined), undefined);
  assert.deepEqual(resolveComponents("skills, commands"), ["skills", "commands"]);
});

test("resolveComponents exits on an unknown component type", () => {
  expectFail(() => resolveComponents("skills,bogus"));
});

test("plugins add rejects the removed --path flag", () => {
  expectFail(() => parseVerb("add", PLUGIN_COMMANDS.add!.flags, ["--path", "plugins/demo"]));
});

test("scopeOf maps --global to user, else project", () => {
  assert.equal(scopeOf({ global: true }), "user");
  assert.equal(scopeOf({}), "project");
});

test("resolveScopeDir prefers an explicit --dir", () => {
  assert.equal(resolveScopeDir({ dir: "some/dir" }), resolve("some/dir"));
});

test("parseVerb splits declared flags from positionals", () => {
  const { values, positionals } = parseVerb("add", PLUGIN_COMMANDS.add!.flags, [
    "owner/repo",
    "--all",
    "--target",
    "codex",
  ]);
  assert.equal(positionals[0], "owner/repo");
  assert.equal(values.all, true);
  assert.equal(values.target, "codex");
});

test("parseVerb accepts --json only for commands that declare it", () => {
  assert.equal(parseVerb("list", PLUGIN_COMMANDS.list!.flags, ["--json"]).values.json, true);
  assert.equal(parseVerb("status", PLUGIN_COMMANDS.status!.flags, ["--json"]).values.json, true);
  assert.equal(parseVerb("add", PLUGIN_COMMANDS.add!.flags, ["owner/repo", "--json"]).values.json, true);
  assert.equal(parseVerb("update", PLUGIN_COMMANDS.update!.flags, ["--json"]).values.json, true);
  expectFail(() => parseVerb("remove", PLUGIN_COMMANDS.remove!.flags, ["old", "--json"]));
});

test("renderPluginsHelp lists every command and tags the start verb", () => {
  const help = renderPluginsHelp();
  for (const name of Object.keys(PLUGIN_COMMANDS)) assert.ok(help.includes(name), `missing ${name}`);
  assert.match(help, /add .*← start here/);
});

test("renderVerbHelp shows the synopsis, flags, and examples for a verb", () => {
  const help = renderVerbHelp("add");
  assert.match(help, /adg plugins add <source>/);
  assert.match(help, /Flags:/);
  assert.match(help, /Examples:/);
});

test("plugins add describes --as as a structural source identity", () => {
  const text = renderVerbHelp("add");
  assert.match(text, /installed identity for a manifest-free structural source/);
});

const stripAnsi = (s: string) => s.replace(/\x1B\[[0-9;]*m/g, "");

// Capture console.log over an async call, restoring it even on throw.
async function captureLog(fn: () => Promise<unknown>): Promise<string> {
  const orig = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return stripAnsi(lines.join("\n"));
}

function seedPlugin(store: string, name: string): void {
  const src = mkdtempSync(join(tmpdir(), "adg-cli-json-src-"));
  try {
    mkdirSync(join(src, ".agents"), { recursive: true });
    writeFileSync(
      join(src, ".agents", ".plugin.json"),
      JSON.stringify({
        schemaVersion: ADG_SCHEMA_VERSION,
        name,
        version: "1.0.0",
        description: `${name}.`,
        skills: "./skills/",
      }),
    );
    mkdirSync(join(src, "skills", "hello"), { recursive: true });
    writeFileSync(join(src, "skills", "hello", "SKILL.md"), "---\nname: hello\ndescription: hi.\n---\n");
    installPlugin({ source: src, pluginsDir: store, now: "2026-06-11T00:00:00Z" });
  } finally {
    rmSync(src, { recursive: true, force: true });
  }
}

test("runPlugins with no verb prints the L1 overview", async () => {
  const out = await captureLog(() => runPlugins(undefined, []));
  assert.equal(out, renderPluginsHelp());
});

test("top-level usage advertises adg update", () => {
  assert.match(TOP_USAGE, /adg update/);
  assert.match(MARKETPLACE_USAGE, /adg plugins update/);
});

test("runPlugins <verb> -h prints that verb's help", async () => {
  const out = await captureLog(() => runPlugins("add", ["-h"]));
  assert.equal(out, renderVerbHelp("add"));
});

test("plugin help explains how to find skill changes and revise an installed selection", async () => {
  const overview = await captureLog(() => runPlugins("help", []));
  assert.match(overview, /^  update\s+.*report skill changes/m);
  assert.match(overview, /^  reselect\s+add or replace skills in one installed plugin/m);
  assert.match(overview, /reselect, migrate, and import-skills require an explicit scope/);

  const update = await captureLog(() => runPlugins("update", ["--help"]));
  assert.match(update, /--verbose.*skill changes and selection outcomes/);
  assert.match(update, /--json for machine-readable results/);
  assert.match(update, /adg plugins reselect --help/);

  const reselect = await captureLog(() => runPlugins("reselect", ["--help"]));
  assert.match(reselect, /pass --yes and choose --global, --project, or --dir/);
  assert.match(reselect, /^  adg plugins reselect formatter --skill format-check --global$/m);
  assert.match(reselect, /^  adg plugins reselect formatter --skill format-check --replace format-old --global$/m);
  assert.doesNotMatch(reselect, /init: seed one/);
});

test("plugins help exposes store-level enable and disable commands without target flags", () => {
  const disable = renderVerbHelp("disable");
  const enable = renderVerbHelp("enable");
  assert.match(disable, /adg plugins disable <name\.\.\.>/);
  assert.match(enable, /adg plugins enable <name\.\.\.>/);
  assert.doesNotMatch(disable, /--target/);
  assert.doesNotMatch(enable, /--target/);
});

test("runPlugins list --json prints parseable JSON only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adg-cli-json-store-"));
  try {
    seedPlugin(dir, "alpha");
    const out = await captureLog(() => runPlugins("list", ["--dir", dir, "--json"]));
    const parsed = JSON.parse(out) as { pluginsDir: string; plugins: { name: string; counts: { skills: number } }[] };
    assert.equal(parsed.pluginsDir, dir);
    assert.equal(parsed.plugins.length, 1);
    assert.equal(parsed.plugins[0]!.name, "alpha");
    assert.equal(parsed.plugins[0]!.counts.skills, 1);
    assert.ok(!out.includes("Supports:"), "human list columns must not appear in JSON mode");
    assert.ok(!out.includes("Agents:"), "human list columns must not appear in JSON mode");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runPlugins list human mode renders Supports column", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adg-cli-human-store-"));
  try {
    seedPlugin(dir, "alpha");
    const out = await captureLog(() => runPlugins("list", ["--dir", dir]));
    assert.ok(out.includes("Supports:"), "human list renders Supports: column");
    assert.ok(out.includes("Claude Code"), "human list renders compatible agents");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runPlugins unlink outputs tip when a plugin is unlinked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adg-cli-unlink-store-"));
  const geminiDir = mkdtempSync(join(tmpdir(), "adg-gemini-home-"));
  mkdirSync(join(geminiDir, "antigravity-cli"), { recursive: true });
  const prevGeminiHome = process.env.GEMINI_HOME;
  process.env.GEMINI_HOME = geminiDir;
  try {
    seedPlugin(dir, "alpha");
    await captureLog(() => runPlugins("link", ["--dir", dir, "--target", "antigravity", "alpha"]));
    const out = await captureLog(() => runPlugins("unlink", ["--dir", dir, "--target", "antigravity", "alpha"]));
    assert.ok(out.includes("unlinked alpha [antigravity]"), "unlinked message printed");
    assert.ok(out.includes("tip: run `adg plugins status` to inspect runtime projection drift"), "tip printed for project");
  } finally {
    if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = prevGeminiHome;
    rmSync(geminiDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runPlugins unlink outputs tip with -g when unlinking in global scope", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adg-cli-unlink-global-store-"));
  const geminiDir = mkdtempSync(join(tmpdir(), "adg-gemini-home-global-"));
  mkdirSync(join(geminiDir, "antigravity-cli"), { recursive: true });
  const prevGeminiHome = process.env.GEMINI_HOME;
  process.env.GEMINI_HOME = geminiDir;
  try {
    seedPlugin(dir, "alpha");
    await captureLog(() => runPlugins("link", ["--dir", dir, "-g", "--target", "antigravity", "alpha"]));
    const out = await captureLog(() => runPlugins("unlink", ["--dir", dir, "-g", "--target", "antigravity", "alpha"]));
    assert.ok(out.includes("unlinked alpha [antigravity]"), "unlinked message printed");
    assert.ok(out.includes("tip: run `adg plugins status -g` to inspect runtime projection drift"), "tip with -g printed for global");
  } finally {
    if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = prevGeminiHome;
    rmSync(geminiDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runPlugins status --json prints parseable JSON only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adg-cli-json-store-"));
  try {
    const out = await captureLog(() => runPlugins("status", ["--dir", dir, "--target", "codex", "--json"]));
    const parsed = JSON.parse(out) as { pluginsDir: string; scope: string; targets: string[]; statuses: { id: string }[] };
    assert.equal(parsed.pluginsDir, dir);
    assert.equal(parsed.scope, "project");
    assert.deepEqual(parsed.targets, ["codex"]);
    assert.equal(parsed.statuses.length, 1);
    assert.equal(parsed.statuses[0]!.id, "codex");
    assert.ok(!out.includes("name-level only"), "human status note must not appear in JSON mode");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Regression: a delegated verb (marketplace) with `<sub> -h` must show the
// marketplace usage, not error out in the sub-parser. Also exercises the `mp`
// alias and the delegation handoff.
test("runPlugins marketplace <sub> -h prints the marketplace usage", async () => {
  const viaList = await captureLog(() => runPlugins("marketplace", ["list", "-h"]));
  assert.equal(viaList, MARKETPLACE_USAGE);

  const viaAlias = await captureLog(() => runPlugins("mp", ["-h"]));
  assert.equal(viaAlias, MARKETPLACE_USAGE);
});

test("marketplace list reports the selected store and disabled members", () => {
  const root = mkdtempSync(join(tmpdir(), "adg-marketplace-list-"));
  try {
    const store = join(root, ".agents", "plugins");
    mkdirSync(store, { recursive: true });
    const origin = { type: "github", repo: "example/tools" };
    const name = "disabled-marketplace-plugin-with-a-long-name";
    writeFileSync(join(store, ".plugin-lock.json"), JSON.stringify({
      version: LOCK_VERSION,
      plugins: {
        enabled: { origin },
        [name]: { origin: { ...origin, ref: "v1" }, state: "disabled", selection: { skills: ["demo"] } },
        pinned: { origin: { ...origin, repo: "example/pinned", ref: "v2" }, state: "enabled" },
      },
      sources: [{ source: "example/pending", ref: "next", mode: "all", roots: [], excluded: [] }],
    }));
    const skillDir = join(store, "example__tools", name, "skills", "demo");
    const manifestDir = join(store, "example__tools", name, ".agents");
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(manifestDir);
    writeFileSync(join(manifestDir, ".plugin.json"), JSON.stringify({
      schemaVersion: ADG_SCHEMA_VERSION, name, version: "1.0.0", description: "Synthetic plugin", skills: "./skills/",
    }));
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: demo\ndescription: Synthetic skill\n---\n");
    const run = (...args: string[]) => {
      const { result } = spawnAdg(["plugins", "marketplace", "list", ...args], {
        cwd: root, isolationRoot: join(root, "isolation"),
        env: { ADG_PLUGINS_HOME: store, DISABLE_TELEMETRY: "1", NO_COLOR: "1" },
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const totals = "3 sources · 3 installed · 2 enabled · 1 disabled";
    const output = run("-g");
    assert.ok(output.startsWith(`Global · ${totals}\n`), output);
    assert.ok(output.includes("example/tools  (2 installed · 1 disabled)"));
    assert.ok(output.includes("example/pending@next  (0 installed)"));
    assert.ok(output.includes("example/pinned@v2  (1 installed)"));
    assert.ok(output.includes(`${name} [disabled]`));
    assert.ok(run().startsWith(`Project · ${totals}\n`));
    assert.ok(run("--project").startsWith(`Project · ${totals}\n`));
    const verbose = run("--dir", store, "--verbose");
    assert.ok(verbose.startsWith(`Directory ${store} · ${totals}\n`));
    assert.ok(verbose.includes(`${name} [disabled]  (partial)\n    skills (1):\n      demo`), verbose);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runPlugins cache exposes delegated help and status", async () => {
  assert.equal(await captureLog(() => runPlugins("cache", ["status", "-h"])), CACHE_USAGE);
  const dir = mkdtempSync(join(tmpdir(), "adg-cli-cache-"));
  try {
    const out = await captureLog(() => runPlugins("cache", ["status", "--dir", dir]));
    assert.match(out, /cache is empty/);
    assert.match(out, /total: 0 bytes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Capture console.error over an async call, restoring it even on throw.
async function captureError(fn: () => Promise<unknown>): Promise<string> {
  const orig = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    await fn();
  } finally {
    console.error = orig;
  }
  return lines.join("\n");
}

// The deprecated `marketplace upgrade` alias must report a failed re-fetch (here:
// an unknown source) instead of letting `updatePlugins` reject to the top-level
// catch — matching `plugins update`'s per-call error handling.
test("runPlugins marketplace upgrade reports a failed re-fetch without throwing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adg-cli-upgrade-"));
  try {
    let outcome: Awaited<ReturnType<typeof runPlugins>> | undefined;
    const err = await captureError(async () => {
      outcome = await runPlugins("marketplace", ["upgrade", "nope/repo", "--dir", dir]);
    });
    assert.match(err, /no installed source/);
    assert.deepEqual(outcome, {
      kind: "failure",
      exitCode: 1,
      errorCategory: "dependency",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("marketplace upgrade accepts the shared repair flag", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adg-cli-upgrade-repair-"));
  try {
    let outcome: Awaited<ReturnType<typeof runPlugins>> | undefined;
    const err = await captureError(async () => {
      outcome = await runPlugins("marketplace", ["upgrade", "nope/repo", "--repair", "--dir", dir]);
    });
    assert.match(err, /no installed source/);
    assert.equal(outcome?.errorCategory, "dependency");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("runPlugins update returns a non-zero dependency outcome when every scope fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adg-cli-update-outcome-"));
  try {
    let outcome: Awaited<ReturnType<typeof runPlugins>> | undefined;
    const err = await captureError(async () => {
      outcome = await runPlugins("update", ["nope/repo", "--dir", dir]);
    });
    assert.match(err, /no installed source/);
    assert.deepEqual(outcome, {
      kind: "failure",
      exitCode: 1,
      errorCategory: "dependency",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("update result counts per-source failures instead of treating the scope as successful", () => {
  const base = {
    updated: [],
    unchanged: [],
    deleted: [],
    available: [],
  };

  assert.deepEqual(
    updateResultCounts({
      remote: [
        { source: "acme/available", ...base },
        { source: "acme/unavailable", ...base, failed: "network down" },
      ],
      local: { results: [], missing: [] },
      agents: [],
    }),
    { succeeded: 1, failed: 1 },
  );
  assert.deepEqual(
    updateResultCounts({
      remote: [{ source: "acme/unavailable", ...base, failed: "network down" }],
      local: { results: [], missing: [] },
      agents: [],
    }),
    { succeeded: 0, failed: 1 },
  );
  assert.deepEqual(
    updateResultCounts({
      remote: [],
      local: { results: [], missing: ["missing-local"] },
      agents: [],
    }),
    { succeeded: 0, failed: 1 },
  );
  assert.deepEqual(
    updateResultCounts({
      remote: [],
      local: {
        results: [
          {
            name: "available-local",
            changed: false,
            version: "1.0.0",
            sourceHash: "source",
            installedHash: "installed",
          },
        ],
        missing: ["missing-local"],
      },
      agents: [],
    }),
    { succeeded: 1, failed: 1 },
  );
});

test("update summary counts unique runtime failure units across repeated stages and records", () => {
  const failure = { plugin: "demo", stage: "install" as const, errorType: "CLI_FAILURE", message: "failed" };
  assert.deepEqual(updateResultCounts({ remote: [], local: { results: [], missing: [] }, agents: [
    { agent: "codex", affected: [], skipped: false, failures: [failure, failure, { ...failure, stage: "verify" }, { ...failure, plugin: undefined, stage: "inspect" }] },
    { agent: "codex", affected: [], skipped: false, failures: [failure] },
    { agent: "claude", affected: [], skipped: false, failures: [failure] },
  ] }), { succeeded: 0, failed: 3 });
});
