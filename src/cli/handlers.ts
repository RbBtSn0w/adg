import { confirm, isCancel } from "@clack/prompts";
import { reselectPluginSkills } from "../commands/reselect.ts";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { addPlugins } from "../commands/install.ts";
import { listPlugins } from "../commands/list.ts";
import { importSkills } from "../commands/import.ts";
import { linkPlugins } from "../commands/link.ts";
import { unlinkPlugins } from "../commands/unlink.ts";
import { syncPlugins } from "../commands/sync.ts";
import { removePlugin } from "../commands/remove.ts";
import { disablePlugins, enablePlugins } from "../commands/state.ts";
import { migrateLayout } from "../commands/migrate.ts";
import { cleanPluginCache, pluginCacheStatus, prunePluginCache, restorePluginCache } from "../commands/cache.ts";
import { marketplaceList, marketplaceRemove, marketplaceSync, updatePlugins, type PluginUpdateResult, type ScopeInfo } from "../commands/marketplace.ts";
import { confirmFullInstall, selectComponentsInteractive } from "../commands/select-components.ts";
import { FOLLOW_ALL_PLUGINS, selectPluginsInteractive } from "../commands/select-plugins.ts";
import { selectTargetsInteractive } from "../commands/select-agents.ts";
import { selectScopeInteractive, selectUpdateScopeInteractive, type UpdateScope } from "../commands/select-scope.ts";
import { globalPluginsDir, projectPluginsDir, lockPath } from "../paths.ts";
import { getAgent, type AgentScope, type AgentSyncResult } from "../agents/index.ts";
import type { AdapterTarget } from "../adapters/index.ts";
import { ui } from "../render/ui.ts";
import { createProgress, formatUpdateSummary } from "../render/progress.ts";
import {
  marketplaceListCounts,
  renderAgentReport,
  renderMarketplaceList,
  renderUpdateReport,
  renderUpdateAgentReport,
} from "../render/plugins.ts";
import {
  CACHE_USAGE,
  MARKETPLACE_USAGE,
  PLUGIN_ALIASES,
  PLUGIN_COMMANDS,
  SCOPE,
  fail,
  parseVerb,
  renderPluginsHelp,
  renderVerbHelp,
  requireSingleTarget,
  resolveComponents,
  resolveScopeDir,
  resolveTargets,
  scopeOf,
  wantsHelp,
  type ParsedValues,
  type PluginCommand,
  CliUsageError,
} from "./index.ts";
import { handleCorePluginVerb } from "./core-plugin-handlers.ts";
import { commandOutcome, mergeCommandOutcomes, agentCommandOutcome, type CommandOutcome } from "../command-outcome.ts";
import { recordTelemetryEvent } from "../telemetry.ts";

import { withStoreMutex } from "../store-mutex.ts";
import { discoverPendingMigrations } from "../migration-transaction.ts";
import { UpdateCancelled } from "../commands/source-upgrade.ts";
import { reviewUpdate } from "./review-update.ts";

/** Pending transactions own the selected store until update resumes them. */
function assertNoPendingMigration(pluginsDir: string): void {
  if (discoverPendingMigrations(pluginsDir).length) {
    throw new Error("A plugin migration is pending. Run `adg plugins update` with the same scope to resume it before making other changes.");
  }
}

interface UpdateScopeTarget {
  dir: string;
  agentScope: AgentScope;
  label: string;
  /** Section heading printed before this scope's report (only set for "both"). */
  heading?: string;
}

export function updateResultCounts(result: PluginUpdateResult): { succeeded: number; failed: number } {
  const failedRemote = result.remote.filter((source) => source.failed !== undefined || Boolean(source.missingUpstream?.length || source.actionRequired?.length || source.pendingRuntime?.length)).length;
  // Replayed source diagnostics already account for their native failures.
  const sourceMessages = new Set(result.remote.flatMap(source => source.pendingRuntime ?? []));
  const runtimeFailures = new Set(result.agents.flatMap(agent => (agent.failures ?? [])
    .filter(failure => !sourceMessages.has(failure.message))
    .map(failure => JSON.stringify([agent.agent, failure.plugin ?? null, failure.plugin ? null : failure.stage]))));
  const sourceReportedPlugins = new Set(result.agents.flatMap(agent => (agent.failures ?? [])
    .filter(failure => failure.plugin && sourceMessages.has(failure.message))
    .map(failure => JSON.stringify([agent.agent, failure.plugin, null]))));
  for (const agent of result.agents) {
    if (agent.skipped) continue;
    for (const plugin of agent.unverified ?? []) {
      const key = JSON.stringify([agent.agent, plugin, null]);
      if (!sourceReportedPlugins.has(key)) runtimeFailures.add(key);
    }
  }
  return {
    succeeded:
      result.remote.length - failedRemote +
      result.local.results.length,
    failed: failedRemote + result.local.missing.length + runtimeFailures.size,
  };
}

/**
 * Resolve which scope(s) `plugins update` should refresh, mirroring
 * `adg skills update`: an explicit --dir is a single ad-hoc location; otherwise
 * --project/--global (or both) win, a terminal prompts for project/global/both,
 * and a non-interactive run defaults to project when a project lock exists.
 */
async function resolveUpdateScopes(values: ParsedValues): Promise<UpdateScopeTarget[]> {
  if (typeof values.dir === "string") {
    const dir = resolve(values.dir);
    return [{ dir, agentScope: values.global ? "user" : "project", label: dir }];
  }
  const project: UpdateScopeTarget = { dir: projectPluginsDir(), agentScope: "project", label: "project" };
  const global: UpdateScopeTarget = { dir: globalPluginsDir(), agentScope: "user", label: "global" };

  let choice: UpdateScope;
  if (values.global && values.project) choice = "both";
  else if (values.global) choice = "global";
  else if (values.project) choice = "project";
  else if (process.stdin.isTTY && !values.json) choice = await selectUpdateScopeInteractive();
  else choice = existsSync(lockPath(projectPluginsDir())) ? "project" : "global";

  // Home==global trap: a "project" (or "both") scope whose store resolves to the
  // global store would re-pin global plugins to the cwd. Collapse to global.
  // Reuse the dirs already resolved above instead of walking the filesystem again.
  if (choice !== "global" && project.dir === global.dir) {
    console.error(
      ui.warn(
        `note: the project store resolves to the global store (${global.dir}); updating global only so plugins aren't pinned to a project (cwd) scope.`,
      ),
    );
    choice = "global";
  }

  if (choice === "both") {
    return [{ ...project, heading: "Project plugins" }, { ...global, heading: "Global plugins" }];
  }
  return [choice === "global" ? global : project];
}

/** Render an update/upgrade result: per-source changes, then per-agent re-sync. */
function printUpdateReport(result: PluginUpdateResult, verbose = false, retryCommand?: string): void {
  for (const line of renderUpdateReport(result, { verbose, retryCommand })) console.log(line);
  for (const line of renderUpdateAgentReport(result.agents, {
    verbose,
    retryCommand,
    reportedFailures: result.remote.flatMap(source => source.pendingRuntime ?? []),
  })) console.log(line);
}

/** Resolved scope for a mutating verb. */
interface ActionScope {
  pluginsDir: string;
  global: boolean;
  agentScope: AgentScope;
  info: ScopeInfo;
}

/**
 * A "project" store that resolves to the *global* store path is a trap: running
 * a mutating verb there reads the global plugin set but writes the agent install
 * at project scope, pinning it to the cwd (e.g. the home directory). Promote
 * such a case to global. Pure so it is unit-testable.
 */
export function projectStoreIsGlobalTrap(global: boolean, projectDir: string, globalDir: string): boolean {
  return !global && projectDir === globalDir;
}

/**
 * Apply the home==global guard to a chosen scope: a project scope whose store
 * resolves to the global store would pin plugins to the cwd (e.g. the home
 * directory), so warn and promote it to global. Returns the effective global
 * flag. Shared by every scope-resolving verb (add/update plus resolveActionScope)
 * so the guard can't be forgotten on one path. Callers that already resolved the
 * store dirs may pass them in to avoid recomputing the (filesystem-walking)
 * `projectPluginsDir`. Exported for unit testing the promotion side effect.
 */
export function promoteGlobalTrap(
  global: boolean,
  projectDir: string = projectPluginsDir(),
  globalDir: string = globalPluginsDir(),
): boolean {
  if (!projectStoreIsGlobalTrap(global, projectDir, globalDir)) return global;
  console.error(
    ui.warn(
      `note: the project store resolves to the global store (${globalDir}); using --global so plugins aren't pinned to a project (cwd) scope.`,
    ),
  );
  return true;
}

/**
 * Resolve scope for a mutating verb (sync/link/unlink/remove/migrate/…). Unlike
 * the silent `resolveScopeDir`/`scopeOf`, this:
 *   - honors an explicit --dir/--global/--project,
 *   - rejects a contradictory --global + --project (a single-scope projection),
 *   - prompts (project/global) in a terminal when none was given,
 *   - fails in a non-interactive run rather than silently defaulting to project,
 *   - promotes the home==global trap to global with a warning.
 */
async function resolveActionScope(values: ParsedValues, verb: string): Promise<ActionScope> {
  const scope = await resolveActionScopeUnchecked(values, verb);
  assertNoPendingMigration(scope.pluginsDir);
  return scope;
}

async function resolveActionScopeUnchecked(values: ParsedValues, verb: string): Promise<ActionScope> {
  if (typeof values.dir === "string") {
    // --dir is an explicit ad-hoc store; --global still selects the user agent
    // scope (matching the old scopeOf behavior), the trap guard doesn't apply.
    const dir = resolve(values.dir);
    const global = Boolean(values.global);
    return { pluginsDir: dir, global, agentScope: global ? "user" : "project", info: { label: dir, globalDir: globalPluginsDir() } };
  }
  if (values.global && values.project) fail(`plugins ${verb} takes only one of --global / --project`);
  let global: boolean;
  if (values.global) global = true;
  else if (values.project) global = false;
  else if (process.stdin.isTTY && !values.json) global = await selectScopeInteractive();
  else fail(`plugins ${verb} needs an explicit scope in a non-interactive run: pass --global or --project`);

  // Resolve the store dirs once (projectPluginsDir walks the filesystem) and
  // reuse them for the trap guard, the store path, and the info label.
  const projectDir = projectPluginsDir();
  const globalDir = globalPluginsDir();
  global = promoteGlobalTrap(global, projectDir, globalDir);
  return {
    pluginsDir: global ? globalDir : projectDir,
    global,
    agentScope: global ? "user" : "project",
    info: { label: global ? "global" : "project", globalDir },
  };
}

function quoteShellArg(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function updateScopeFlag(values: ParsedValues, dir: string, agentScope: AgentScope): string {
  if (typeof values.dir === "string") return "--dir " + quoteShellArg(dir) + (agentScope === "user" ? " --global" : "");
  return agentScope === "user" ? "--global" : "--project";
}

function resolveVerbTargets(values: ParsedValues, verb: string): ReturnType<typeof resolveTargets> {
  return values.target === "all"
    ? resolveTargets("all")
    : [requireSingleTarget(values.target, verb)];
}

function printCliUnavailableNote(target: string, message: string): void {
  console.log(ui.warn(`note: \`${target}\` CLI not found — ${message}`));
}

/**
 * Top-level dispatcher for `adg plugins <verb>`: render help, resolve aliases,
 * look the verb up in the command table, then hand off to the per-verb handler
 * (or the marketplace sub-dispatcher). Kept free of `spawnSync` so the whole
 * dispatch surface is unit-testable.
 */
export async function runPlugins(rawVerb: string | undefined, rest: string[]): Promise<CommandOutcome> {
  const verb = rawVerb ? PLUGIN_ALIASES[rawVerb] ?? rawVerb : undefined;
  const readOnly = !verb || ["help", "-h", "--help", "list", "status", "validate", "inspect"].includes(verb)
    || wantsHelp(rest)
    || (verb === "marketplace" && (!rest[0] || ["help", "list"].includes(rest[0])))
    || (verb === "cache" && (!rest[0] || ["help", "status"].includes(rest[0])));
  try {
    if (readOnly) return await dispatchPlugins(rawVerb, rest);
    return await withStoreMutex(projectPluginsDir(), async () => {
      // Prune operates across native registries rather than one chosen store.
      if (verb === "prune") {
        assertNoPendingMigration(projectPluginsDir());
        assertNoPendingMigration(globalPluginsDir());
      }
      return await dispatchPlugins(rawVerb, rest);
    });
  } catch (error) {
    if (error instanceof CliUsageError) return commandOutcome("failure", "user");
    if (!(error instanceof UpdateCancelled)) throw error;
    console.error(ui.warn("Cancelled; no further changes were made."));
    return commandOutcome("cancelled");
  }
}

async function dispatchPlugins(rawVerb: string | undefined, rest: string[]): Promise<CommandOutcome> {
  // `adg plugins` (no verb) or an explicit help request → the L1 overview.
  if (rawVerb === undefined || rawVerb === "-h" || rawVerb === "--help" || rawVerb === "help") {
    console.log(renderPluginsHelp());
    return commandOutcome("success");
  }

  const verb = PLUGIN_ALIASES[rawVerb] ?? rawVerb;
  const cmd = PLUGIN_COMMANDS[verb];
  if (!cmd) {
    console.error(`${ui.err("error:")} unknown plugins subcommand: ${rawVerb}\n`);
    console.error(renderPluginsHelp());
    fail(`unknown plugins subcommand: ${rawVerb}`);
  }

  // `adg plugins <verb> -h` → just this command's help. (marketplace handles
  // its own sub-help, so let it through.)
  if (!cmd.delegated && wantsHelp(rest)) {
    console.log(renderVerbHelp(verb));
    return commandOutcome("success");
  }

  if (verb === "marketplace") {
    return runMarketplace(rest);
  }
  if (verb === "cache") {
    await runCache(rest);
    return commandOutcome("success");
  }
  if (verb === "update") return handleUpdate(rest, cmd);
  return await runPluginsVerb(verb, rest, cmd) ?? commandOutcome("success");
}

function runtimeOutcome(agents: AgentSyncResult[] = []): CommandOutcome {
  return mergeCommandOutcomes(agents.map(agentCommandOutcome));
}

async function handleAdd(rest: string[], cmd: PluginCommand): Promise<CommandOutcome> {
  const { values, positionals } = parseVerb("add", cmd.flags, rest);
  const spec = positionals[0];
  if (!spec) fail("plugins add requires a <plugin-dir | owner/repo[@ref] | github-url>");
  const tty = process.stdin.isTTY && !values.json;
  let global = Boolean(values.global);
  if (!values.dir && values.global === undefined && values.project === undefined && tty) {
    global = await selectScopeInteractive();
  }
  if (!values.dir) global = promoteGlobalTrap(global);
  const pluginsDir = values.dir
    ? resolve(values.dir)
    : global
      ? globalPluginsDir()
      : projectPluginsDir();
  assertNoPendingMigration(pluginsDir);
  let followExplicit = false;
  const only = resolveComponents(values.only);
  const skillsSubset = values.skill && values.skill.length > 0 ? values.skill : undefined;
  const mcpSubset = values.mcp && values.mcp.length > 0 ? values.mcp : undefined;
  const narrowed = only !== undefined || skillsSubset !== undefined || mcpSubset !== undefined;
  const result = await addPlugins({
    spec,
    pluginsDir,
    ref: values.ref,
    sparse: values.sparse,
    all: values.all,
    plugins: values.plugin,
    only,
    skillsSubset,
    mcpSubset,
    withDeps: !values["no-deps"],
    marketplaceName: values["marketplace-name"],
    as: values.as,
    targets: values.target !== undefined ? resolveTargets(values.target) : undefined,
    selectPlugins: tty ? async choices => {
      const selected = await selectPluginsInteractive(choices);
      if (selected.includes(FOLLOW_ALL_PLUGINS)) {
        followExplicit = true;
        return choices.map(choice => choice.name);
      }
      return selected;
    } : undefined,
    get followAllSelected() { return followExplicit; },
    selectTargets: tty && values.target === undefined ? selectTargetsInteractive : undefined,
    confirmFull: tty && !narrowed ? confirmFullInstall : undefined,
    selectComponents: tty && !narrowed ? selectComponentsInteractive : undefined,
    activate: true,
    nonInteractive: !tty,
    scope: global ? "user" : "project",
  });
  const { order, installed, removed, converted, agents } = result;
  if (values.json) {
    console.log(JSON.stringify({ schemaVersion: "adg.plugins.add/v1", ...result }));
    return runtimeOutcome(agents);
  }
  for (const name of converted) console.log(ui.meta(`converted native manifest -> .agents/.plugin.json: ${name}`));
  for (const name of removed) console.log(`${ui.warn("removed")} ${ui.name(name)}`);
  if (values.verbose && order.length > 1) console.log(ui.meta(`install order: ${order.join(" -> ")}`));
  for (const res of installed) {
    console.log(`${ui.ok("added")} ${ui.name(res.name)} ${ui.meta(`-> ${res.installedTo}`)}`);
    if (values.verbose) {
      console.log(ui.meta(`  sourceHash: ${res.sourceHash}`));
      console.log(ui.meta(`  installedHash: ${res.installedHash}`));
      for (const file of res.adapted) console.log(ui.meta(`  adapted: ${file}`));
    }
  }
  for (const line of renderAgentReport(agents, "enabled")) console.log(line);
  return runtimeOutcome(agents);
}

async function handleLink(rest: string[], cmd: PluginCommand): Promise<CommandOutcome> {
  const { values, positionals } = parseVerb("link", cmd.flags, rest);
  const targets = resolveVerbTargets(values, "link");
  const sc = await resolveActionScope(values, "link");
  const names = positionals.length > 0 ? positionals : undefined;
  const outcomes: CommandOutcome[] = [];
  for (const target of targets) {
    const res = linkPlugins({ pluginsDir: sc.pluginsDir, target, global: sc.global, names });
    for (const action of res.actions) {
      console.log(`${action.linkedTo ? ui.ok("linked") : ui.meta("projected")} ${ui.name(action.name)} ${ui.meta(`[${res.target}]`)}${action.linkedTo ? ui.meta(` -> ${action.linkedTo}`) : ""}`);
      for (const file of action.adapted) console.log(ui.meta(`  adapted: ${file}`));
    }
    for (const failure of res.failures ?? []) console.error(`${target}: ${failure.stage}: ${failure.message}`);
    outcomes.push(runtimeOutcome([{ agent: target, affected: res.actions.filter((action) => action.linkedTo).map((action) => action.name), skipped: Boolean(res.cliSkipped), failures: res.failures }]));
    if (res.cliSkipped) printCliUnavailableNote(target, `manifests were generated, but nothing was enabled in ${target}.`);
  }
  return mergeCommandOutcomes(outcomes);
}

async function handleUnlink(rest: string[], cmd: PluginCommand): Promise<void> {
  const { values, positionals } = parseVerb("unlink", cmd.flags, rest);
  const targets = resolveVerbTargets(values, "unlink");
  const sc = await resolveActionScope(values, "unlink");
  const names = positionals.length > 0 ? positionals : undefined;
  let anyUnlinked = false;
  for (const target of targets) {
    const res = unlinkPlugins({ pluginsDir: sc.pluginsDir, target, global: sc.global, names });
    for (const name of res.unlinked) {
      console.log(`${ui.ok("unlinked")} ${ui.name(name)} ${ui.meta(`[${res.target}]`)}`);
      anyUnlinked = true;
    }
    if (res.cliSkipped) {
      printCliUnavailableNote(target, `nothing was unlinked from ${target}.`);
    } else if (res.unlinked.length === 0 && targets.length === 1) {
      console.log(ui.meta(`nothing to unlink from ${target}`));
    }
  }
  if (anyUnlinked) {
    const flag = sc.global ? " -g" : "";
    console.log(ui.meta(`tip: run \`adg plugins status${flag}\` to inspect runtime projection drift`));
  }
}

async function handleSync(rest: string[], cmd: PluginCommand): Promise<CommandOutcome> {
  const { values, positionals } = parseVerb("sync", cmd.flags, rest);
  const targets = resolveVerbTargets(values, "sync");
  const sc = await resolveActionScope(values, "sync");
  const names = positionals.length > 0 ? positionals : undefined;
  const outcomes: CommandOutcome[] = [];
  for (const target of targets) {
    const res = syncPlugins({ pluginsDir: sc.pluginsDir, target, global: sc.global, names });
    for (const action of res.actions) {
      const tail = action.synced ? ui.meta(` -> ${res.target}`) : "";
      console.log(`${action.synced ? ui.ok("synced") : ui.meta("not synced")} ${ui.name(action.name)} ${ui.meta(`[${res.target}]`)}${tail}`);
    }
    for (const failure of res.failures ?? []) console.error(`${target}: ${failure.stage}: ${failure.message}`);
    outcomes.push(runtimeOutcome([{ agent: target, affected: res.actions.filter((action) => action.synced).map((action) => action.name), skipped: Boolean(res.cliSkipped), failures: res.failures }]));
    if (res.cliSkipped) printCliUnavailableNote(target, `manifests were regenerated, but nothing was re-synced in ${target}.`);
  }
  return mergeCommandOutcomes(outcomes);
}

/**
 * Re-fetch every scope in `resolveUpdateScopes(values)` and refresh its
 * installed plugins, with per-scope progress reporting and error handling.
 * Shared by `plugins update` and its deprecated `marketplace upgrade` alias
 * so the two verbs can't drift from each other.
 */
async function runUpdateAcrossScopes(
  values: ParsedValues,
  opts: { source?: string; targets?: AdapterTarget[] },
): Promise<CommandOutcome> {
  let succeeded = 0;
  let failed = 0;
  let cancelled = false;
  const scopes: Array<{ scope: string; result?: PluginUpdateResult; error?: string; cancelled?: boolean }> = [];
  for (const sc of await resolveUpdateScopes(values)) {
    if (sc.heading && !values.json) console.log(`${ui.name(sc.heading)}`);
    const progress = createProgress(values.json ? { stream: { write() {} }, isTTY: false } : {});
    const reportResult = (result: PluginUpdateResult, interrupted = false): void => {
      scopes.push({ scope: sc.label, result, ...(interrupted ? { cancelled: true } : {}) });
      const scopeFlag = updateScopeFlag(values, sc.dir, sc.agentScope);
      const target = typeof values.target === "string" ? values.target : undefined;
      const retryVerb = target ? "marketplace upgrade" : "update";
      const retryCommand = `adg plugins ${retryVerb}${opts.source ? ` ${quoteShellArg(opts.source)}` : ""} ${scopeFlag}${values.all ? " --all" : ""}${values.repair ? " --repair" : ""}${target ? ` --target ${quoteShellArg(target)}` : ""}`;
      const hasCompletedWork = result.remote.length || result.local.results.length || result.local.missing.length || result.agents.length;
      if (!values.json && (!interrupted || hasCompletedWork)) printUpdateReport(result, values.verbose, retryCommand);
      const counts = updateResultCounts(result);
      if (!values.json && (!interrupted || hasCompletedWork)) {
        const awaitingReview = result.remote.filter(source => source.actionRequired?.length).length;
        const summary = formatUpdateSummary({ succeeded: counts.succeeded, failed: counts.failed - awaitingReview }, progress.elapsedMs());
        console.log(`${summary}${awaitingReview ? ui.warn(` · ${awaitingReview} awaiting review`) : ""}`);
      }
      succeeded += counts.succeeded;
      failed += counts.failed;
    };
    try {
      const result = await withStoreMutex(sc.dir, () => updatePlugins({
        pluginsDir: sc.dir,
        source: opts.source,
        all: values.all,
        activate: true,
        repair: values.repair,
        agentScope: sc.agentScope,
        scope: { label: sc.label, globalDir: globalPluginsDir() },
        targets: opts.targets,
        review: process.stdin.isTTY && !values.json ? async review => {
          progress.stop();
          return reviewUpdate(review);
        } : undefined,
        onProgress: values.json ? undefined : phase => progress.update(phase),
      }));
      progress.stop();
      reportResult(result);
    } catch (error) {
      progress.stop();
      if (error instanceof UpdateCancelled) {
        cancelled = true;
        if (error.partial) reportResult(error.partial, true);
        if (!values.json) console.error(ui.warn("Update cancelled; completed changes are kept. Remaining updates were not run."));
        break;
      }
      const message = error instanceof Error ? error.message : String(error);
      scopes.push({ scope: sc.label, error: message });
      if (!values.json) console.error(`${ui.err("error:")} ${message}`);
      failed += 1;
    }
  }
  if (values.json) console.log(JSON.stringify({ schemaVersion: "adg.plugins.update/v1", scopes, summary: { succeeded, failed }, cancelled }));
  if (cancelled) return commandOutcome("cancelled");
  if (failed === 0) return commandOutcome("success");
  return commandOutcome(succeeded > 0 ? "partial" : "failure", "dependency");
}

async function handleUpdate(rest: string[], cmd: PluginCommand): Promise<CommandOutcome> {
  const { values, positionals } = parseVerb("update", cmd.flags, rest);
  // First paint, before the scope prompt and before any lock read, so the run
  // never opens on a blank screen. stderr keeps stdout to the report alone.
  if (!values.json) process.stderr.write(`${ui.title("adg plugins update")}\n`);
  return runUpdateAcrossScopes(values, { source: positionals[0] });
}

async function runPluginsVerb(verb: string, rest: string[], cmd: PluginCommand): Promise<CommandOutcome | void> {
  if (verb === "adapt" || verb === "init") {
    const { values, positionals } = parseVerb(verb, cmd.flags, rest);
    let target = verb === "adapt" ? resolve(positionals[0] ?? process.cwd()) : resolve(values.dir ?? "plugins");
    for (;;) {
      assertNoPendingMigration(target);
      const parent = dirname(target);
      if (parent === target) break;
      target = parent;
    }
  }
  if (await handleCorePluginVerb(verb, rest, cmd)) return;
  switch (verb) {
    case "add": {
      return handleAdd(rest, cmd);
    }
    case "import-skills": {
      const { values, positionals } = parseVerb(verb, cmd.flags, rest);
      const dir = positionals[0];
      if (!dir) fail("plugins import-skills requires a <skills-dir>");
      if (!values.as) fail("plugins import-skills requires --as <plugin-name>");
      const sc = await resolveActionScope(values, "import-skills");
      const res = importSkills({
        skillsDir: resolve(dir),
        as: values.as,
        prefix: values.prefix,
        pluginsDir: sc.pluginsDir,
        description: values.description,
      });
      console.log(`${ui.ok("imported skills into")} ${ui.name(res.name)} ${ui.meta(`-> ${res.installedTo}`)}`);
      return;
    }
    case "link": {
      return handleLink(rest, cmd);
    }
    case "disable":
    case "enable": {
      const { values, positionals } = parseVerb(verb, cmd.flags, rest);
      if (positionals.length === 0) fail(`plugins ${verb} requires at least one <name>`);
      const sc = await resolveActionScope(values, verb);
      const result = verb === "disable"
        ? disablePlugins({ pluginsDir: sc.pluginsDir, names: positionals, scope: sc.agentScope })
        : enablePlugins({ pluginsDir: sc.pluginsDir, names: positionals, scope: sc.agentScope });
      for (const name of result.order) {
        const changed = result.changed.includes(name);
        console.log(`${changed ? ui.ok(verb === "disable" ? "disabled" : "enabled") : ui.meta("already " + result.state)} ${ui.name(name)}`);
      }
      for (const line of renderAgentReport(result.agents, result.state)) console.log(line);
      return runtimeOutcome(result.agents);
    }
    case "unlink": {
      await handleUnlink(rest, cmd);
      return;
    }
    case "sync": {
      return handleSync(rest, cmd);
    }
    case "reselect": {
      const { values, positionals } = parseVerb(verb, cmd.flags, rest);
      const name = positionals[0];
      if (positionals.length !== 1 || !name || !values.skill?.length)
        fail("plugins reselect requires one installed plugin and at least one --skill.");
      if ((!process.stdin.isTTY || values.json) && !values.yes)
        fail("Pass --yes to confirm this skill change outside an interactive terminal.");
      const sc = await resolveActionScope(values, verb);
      const result = await reselectPluginSkills({
        pluginsDir: sc.pluginsDir, name, add: values.skill, replace: values.replace, scope: sc.agentScope,
        review: process.stdin.isTTY && !values.json ? reviewUpdate : undefined,
        confirm: async change => {
          if (!values.json) {
            console.log(change.name + " (" + change.fromVersion + " → " + change.toVersion + ")");
            if (change.add.length) console.log("  Add: " + change.add.join(", "));
            if (change.remove.length) console.log("  Remove: " + change.remove.join(", "));
            console.log("  Runtime targets: " + (change.targets.join(", ") || "none"));
            if (!change.priorSelectionKnown) console.log("  Prior selection unknown; verified installed skills are preserved.");
          }
          if (values.yes) return true;
          const answer = await confirm({ message: "Apply this selection change?", initialValue: false });
          return !isCancel(answer) && answer === true;
        },
      });
      if (values.json) console.log(JSON.stringify({ schemaVersion: "adg.plugins.reselect/v1", ...result }));
      else {
        console.log(ui.meta(result.status === "pending-runtime" ? "Runtime synchronization pending." : "Selection: " + result.status));
        const retryCommand = "adg plugins update " + updateScopeFlag(values, sc.pluginsDir, sc.agentScope);
        const pending = result.status === "pending-runtime";
        if (pending && !result.agents.some(agent => agent.failures?.length || agent.unverified?.length)) {
          console.log(ui.warn("Run " + retryCommand + " to resume."));
        }
        for (const line of renderAgentReport(result.agents, "re-synced", pending ? { retryCommand } : undefined)) console.log(line);
      }
      if (result.status === "cancelled") return commandOutcome("cancelled");
      return result.status === "pending-runtime" ? commandOutcome("failure", "dependency") : runtimeOutcome(result.agents);
    }
    case "update":
      throw new Error("plugins update must be routed by runPlugins");
    case "remove": {
      const { values, positionals } = parseVerb(verb, cmd.flags, rest);
      const name = positionals[0];
      if (!name) fail("plugins remove requires a <name>");
      const sc = await resolveActionScope(values, "remove");
      const res = removePlugin({
        pluginsDir: sc.pluginsDir,
        name,
        force: values.force,
        deactivate: true,
        scope: sc.agentScope,
      });
      if (res.removedDir) console.log(`${ui.ok("removed")} ${ui.name(res.name)} ${ui.meta(`-> ${res.removedDir}`)}`);
      else console.log(`${ui.ok("removed")} ${ui.name(res.name)} ${ui.meta("(no directory on disk)")}`);
      for (const link of res.unlinked) console.log(ui.meta(`  unlinked: ${link}`));
      for (const r of res.agents ?? []) {
        const display = getAgent(r.agent)?.displayName ?? r.agent;
        if (r.affected.length > 0) console.log(ui.meta(`  disabled in ${display}`));
        // CLI absent → the plugin may still be enabled there; surface the precise
        // repair so a store-deleted plugin can't silently linger in that agent.
        else if (r.skipped) {
          console.log(ui.warn(`  ${r.agent} CLI not found — if enabled there, run \`adg plugins unlink --target ${r.agent} ${res.name}\``));
        }
      }
      if (!res.removedFromLock && !res.removedDir) {
        console.log(ui.warn(`  ${res.name} was not recorded in the lock`));
      }
      return;
    }
    case "migrate": {
      const { values } = parseVerb(verb, cmd.flags, rest);
      const sc = await resolveActionScope(values, "migrate");
      const res = migrateLayout(sc.pluginsDir);
      if (res.lockUpgraded) console.log(`${ui.ok("upgraded")} plugin lock to version 3`);
      for (const m of res.moved) console.log(`${ui.ok("moved")} ${ui.name(m.name)}: ${ui.meta(`${m.from} -> ${m.to}`)}`);
      for (const m of res.missing) console.error(ui.warn(`  ! missing directory for locked plugin: ${m}`));
      if (!res.lockUpgraded && res.moved.length === 0) console.log(ui.meta(`nothing to migrate (${res.unchanged.length} already in place)`));
      return;
    }
    // A verb present in PLUGIN_COMMANDS but missing here (other than `marketplace`,
    // routed before this point) is a wiring bug, not user error — fail loudly
    // rather than silently no-op.
    default:
      fail(`unhandled plugins verb: ${verb}`);
  }
}

async function runMarketplace(args: string[]): Promise<CommandOutcome> {
  const [sub, ...rest] = args;
  // `marketplace <sub> -h` → the marketplace help (it documents every sub + flags).
  if (sub !== undefined && wantsHelp(rest)) {
    console.log(MARKETPLACE_USAGE);
    return commandOutcome("success");
  }
  switch (sub) {
    case undefined:
    case "-h":
    case "--help":
    case "help":
      console.log(MARKETPLACE_USAGE);
      return commandOutcome("success");
    case "list": {
      const { values } = parseVerb("marketplace", ["verbose", ...SCOPE], rest);
      const dir = resolveScopeDir(values);
      const groups = marketplaceList({ pluginsDir: dir });
      const scope = typeof values.dir === "string" ? "directory" : values.global ? "global" : "project";
      const scopeLabel = scope === "directory" ? `Directory ${dir}` : scope === "global" ? "Global" : "Project";
      const verbose = Boolean(values.verbose);
      const details = verbose ? new Map(listPlugins(dir).map((p) => [p.name, p])) : undefined;
      for (const line of renderMarketplaceList(groups, { scope: scopeLabel, details })) console.log(line);
      const { sources, installed, enabled, disabled } = marketplaceListCounts(groups);
      recordTelemetryEvent("adg.plugins.marketplace.list", {
        scope, verbose, "source.count": sources, "plugin.installed.count": installed,
        "plugin.enabled.count": enabled, "plugin.disabled.count": disabled,
      });
      return commandOutcome("success");
    }
    case "upgrade": {
      // Deprecated: a thin alias for `adg plugins update`. It calls the same
      // `runUpdateAcrossScopes` helper (scope resolution, progress reporting,
      // and error handling) so the alias can't drift from the verb it aliases.
      // `--target` narrows the runtimes.
      console.error(ui.warn("note: `marketplace upgrade` is a deprecated alias for `adg plugins update`."));
      const { values, positionals } = parseVerb("marketplace", ["all", "repair", "target", "verbose", "json", ...SCOPE], rest);
      const targets = values.target !== undefined ? resolveTargets(values.target) : undefined;
      return runUpdateAcrossScopes(values, { source: positionals[0], targets });
    }
    case "remove":
    case "rm": {
      const { values, positionals } = parseVerb("marketplace", ["force", ...SCOPE], rest);
      const source = positionals[0];
      if (!source) fail("marketplace remove requires a <source>");
      const sc = await resolveActionScope(values, "marketplace remove");
      const res = marketplaceRemove({
        pluginsDir: sc.pluginsDir,
        scope: sc.info,
        agentScope: sc.agentScope,
        source,
        force: values.force,
        deactivate: true,
      });
      console.log(`${ui.ok("removed")} ${res.removed.length} plugin(s) from ${ui.name(res.source)}: ${res.removed.join(", ")}`);
      return commandOutcome("success");
    }
    case "sync": {
      const { values, positionals } = parseVerb("marketplace", ["target", ...SCOPE], rest);
      const source = positionals[0];
      if (!source) fail("marketplace sync requires a <source>");
      const targets = resolveVerbTargets(values, "marketplace sync");
      const sc = await resolveActionScope(values, "marketplace sync");
      for (const target of targets) {
        const res = marketplaceSync({
          pluginsDir: sc.pluginsDir,
          scope: sc.info,
          source,
          target,
          global: sc.global,
        });
        for (const a of res.actions) {
          console.log(`${ui.ok("synced")} ${ui.name(a.name)} ${ui.meta(`[${res.target}]`)}${a.synced ? ui.meta(` -> ${res.target}`) : ""}`);
        }
        if (res.cliSkipped) {
          printCliUnavailableNote(target, `manifests were regenerated, but nothing was re-synced in ${target}.`);
        }
      }
      return commandOutcome("success");
    }
    default: {
      fail(`unknown marketplace subcommand: ${sub}`);
    }
  }
}

async function runCache(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "-h" || sub === "--help" || sub === "help" || wantsHelp(rest)) {
    console.log(CACHE_USAGE);
    return;
  }
  if (sub === "status") {
    const { values } = parseVerb("cache", [...SCOPE], rest);
    const status = pluginCacheStatus(resolveScopeDir(values));
    console.log(ui.meta(status.root));
    if (status.entries.length === 0) console.log(ui.meta("cache is empty"));
    for (const entry of status.entries) {
      const label = entry.orphan ? ui.warn("orphan") : entry.recovery === "present" ? ui.ok("cached") : ui.warn(entry.recovery ?? "cached");
      console.log(`${label} ${ui.name(entry.name)} ${ui.meta(`${entry.bytes} bytes`)}`);
    }
    console.log(ui.meta(`total: ${status.totalBytes} bytes`));
    return;
  }
  if (sub === "prune") {
    const { values } = parseVerb("cache", [...SCOPE], rest);
    const scope = await resolveActionScope(values, "cache prune");
    const removed = prunePluginCache(scope.pluginsDir);
    console.log(removed.length > 0 ? `${ui.ok("pruned")} ${removed.join(", ")}` : ui.meta("no orphan cache snapshots"));
    return;
  }
  if (sub === "clean") {
    const { values } = parseVerb("cache", ["force", ...SCOPE], rest);
    if (!values.force) fail("cache clean requires --force");
    const scope = await resolveActionScope(values, "cache clean");
    cleanPluginCache(scope.pluginsDir);
    console.log(ui.ok("cache cleaned"));
    return;
  }
  if (sub === "restore") {
    const { values, positionals } = parseVerb("cache", [...SCOPE], rest);
    const scope = await resolveActionScope(values, "cache restore");
    const restored = restorePluginCache(scope.pluginsDir, positionals);
    console.log(restored.length > 0 ? `${ui.ok("restored")} ${restored.join(", ")}` : ui.meta("no source snapshots to restore"));
    return;
  }
  fail(`unknown cache subcommand: ${sub}`);
}
