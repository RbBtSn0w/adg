import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ADAPTER_TARGETS, type AdapterTarget } from "../adapters/index.ts";
import { resolveAgents, type Agent, type AgentScope, type AgentSyncResult } from "../agents/index.ts";
import { exposedContents, pluginContents } from "../components.ts";
import { toPosix } from "../fsutil.ts";
import { readLock } from "../lock.ts";
import { readManifest } from "../manifest.ts";
import { discoverPendingMigrations, prepareMigrationTransaction, publishMigrationTransaction } from "../migration-transaction.ts";
import { lockPath, pluginCacheRoot, pluginSourceCacheDir } from "../paths.ts";
import { materializeSource } from "../remote/index.ts";
import { satisfies } from "../semver.ts";
import { preservedSelection, requestedSelectionKnown, sourceCatalogNames, verifiedInstalledPayload } from "../source-history.ts";
import { sourceIntent } from "../source-intent.ts";
import { parseGitHubSource, type GitRunner } from "../sources.ts";
import { withStoreMutex } from "../store-mutex.ts";
import { recordTelemetryEvent } from "../telemetry.ts";
import { COMPONENT_TYPES, resolveSelectionDependencies, type PluginSelection, type SourceIntent } from "../types.ts";
import { discoverPlugins } from "./install/discovery.ts";
import { contentHash, installPlugin } from "./install/install-one.ts";
import { reviewExecutables, verifiedSource, type ReviewUpdate } from "./review-executables.ts";

interface SelectionChange {
  name: string;
  add: string[];
  remove: string[];
  targets: string[];
  fromVersion: string;
  toVersion: string;
  priorSelectionKnown: boolean;
}

interface ReselectOptions {
  pluginsDir: string;
  name: string;
  add: string[];
  replace?: string;
  scope?: AgentScope;
  confirm?: (change: SelectionChange) => Promise<boolean>;
  review?: ReviewUpdate;
  gitRunner?: GitRunner;
  agents?: Agent[];
  activate?: boolean;
}

interface ReselectResult {
  status: "applied" | "unchanged" | "cancelled" | "pending-runtime";
  change: SelectionChange;
  agents: AgentSyncResult[];
  pendingRuntime?: string[];
}

/** Apply an explicit skill delta without reconciling the source's membership. */
export async function reselectPluginSkills(opts: ReselectOptions): Promise<ReselectResult> {
  const { pluginsDir, name } = opts;
  const want = [...new Set(opts.add)];
  if (!want.length || (opts.replace && (want.length !== 1 || want.includes(opts.replace))))
    throw new Error("Select at least one skill. A replacement requires one distinct new skill.");
  const before = readLock(lockPath(pluginsDir));
  const old = Object.hasOwn(before.plugins, name) ? before.plugins[name] : undefined;
  if (!old) throw new Error("Plugin is not installed in the selected scope: " + name);
  const origin = old.origin;
  const source = origin.type === "github" ? origin.repo : origin.type === "git" ? origin.url : "(local)";
  const ref = origin.type === "local" ? undefined : origin.ref;
  const previous = sourceIntent(before, source, ref);
  const intent: SourceIntent = structuredClone(previous ?? {
    source, ref, mode: "selected", roots: Object.entries(before.plugins)
      .filter(([, entry]) => entry.origin.type === origin.type && (
        entry.origin.type === "github" ? entry.origin.repo.toLowerCase() === source.toLowerCase() && entry.origin.ref === ref
          : entry.origin.type === "git" ? entry.origin.url === source && entry.origin.ref === ref : true
      )).map(([plugin]) => plugin),
    excluded: [], appliedMigrations: [],
  });
  const installed = verifiedInstalledPayload(pluginsDir, name, old);
  if (!installed) throw new Error("Cannot verify the installed payload. Repair the installation before changing its selection.");
  const previousContents = pluginContents(installed, readManifest(installed));
  const known = requestedSelectionKnown(old);
  const saved = intent.desiredSelections;
  const policy = saved && Object.hasOwn(saved, name) ? saved[name] ?? undefined : preservedSelection(pluginsDir, name, old);
  const checkout = mkdtempSync(join(tmpdir(), "adg-reselect-"));
  let stage: string | undefined;
  try {
    let revision = old.resolvedRevision;
    let candidateDir: string;
    let targetOrigin = origin;
    if (origin.type === "github" && !old.definition) {
      revision = (await materializeSource({ ...parseGitHubSource(source), ref }, checkout, { runner: opts.gitRunner })).resolvedRevision;
      const discovered = discoverPlugins(checkout).candidates.get(name);
      const declared = sourceCatalogNames(checkout);
      if (!discovered || (declared && !declared.has(name)))
        throw new Error("The source no longer offers this plugin. Use the source update review.");
      candidateDir = discovered.dir;
      targetOrigin = { ...origin, path: toPosix(relative(checkout, candidateDir)) || "." };
    } else {
      const cached = verifiedSource(pluginsDir, name, old);
      if (!cached) throw new Error("This source needs a verified cached plugin. Refresh its payload before changing its selection.");
      candidateDir = cached;
    }
    const manifest = readManifest(candidateDir);
    if (manifest.name !== name) throw new Error("Source plugin identity changed. Use the source update review.");
    const candidate = { dir: candidateDir, manifest };
    const candidateHash = contentHash(candidateDir, manifest);
    const contents = pluginContents(candidateDir, manifest);
    const unavailable = want.filter(skill => !contents.skills.includes(skill));
    if (unavailable.length) throw new Error("Skill unavailable at the installed source/ref: " + unavailable.join(", "));
    const priorSkills = policy?.skills ?? previousContents.skills;
    if (opts.replace && !priorSkills.includes(opts.replace) && want.some(skill => !priorSkills.includes(skill)))
      throw new Error("The old skill is not in the saved selection. Use --skill alone to add an unselected skill.");
    const requestedSkills = [...new Set([...priorSkills.filter(skill => skill !== opts.replace), ...want])].sort();
    const missing = requestedSkills.filter(skill => !contents.skills.includes(skill));
    if (missing.length) throw new Error("Other selected skills are missing from this source: " + missing.join(", "));
    const restrictSkills = policy?.skills !== undefined || (policy && !policy.components.includes("skills"))
      || (opts.replace && contents.skills.includes(opts.replace));
    const skills = restrictSkills ? requestedSkills : undefined;
    const selection: PluginSelection | undefined = policy || skills ? {
      ...policy,
      components: [...new Set([...(policy?.components ?? COMPONENT_TYPES), "skills" as const])],
      ...(skills ? { skills } : {}),
    } : undefined;

    for (const dependency of manifest.dependencies ?? []) {
      const entry = Object.hasOwn(before.plugins, dependency.name) ? before.plugins[dependency.name] : undefined;
      const wrongSource = origin.type === "github" && (
        entry?.origin.type !== "github" || entry.origin.repo.toLowerCase() !== origin.repo.toLowerCase() || entry.origin.ref !== ref
      );
      if (!entry || wrongSource || !satisfies(entry.version, dependency.version) || !verifiedInstalledPayload(pluginsDir, dependency.name, entry))
        throw new Error("This selection requires a change to dependency " + dependency.name + ". Update dependencies separately.");
    }
    for (const [peer, entry] of Object.entries(before.plugins)) {
      const requirement = entry.dependencies?.[name];
      if (peer !== name && requirement && !satisfies(manifest.version, requirement))
        throw new Error("Changing this plugin would break the installed dependency of " + peer + ".");
    }

    const targets = intent.targets?.filter((id): id is AdapterTarget => ADAPTER_TARGETS.includes(id as AdapterTarget));
    const projectionTargets = targets ?? [...ADAPTER_TARGETS];
    const agents = opts.activate === false ? [] : opts.agents ?? resolveAgents(targets).filter(agent =>
      targets !== undefined || agent.detect() || agent.available() || Object.hasOwn(old.runtimeStates ?? {}, agent.id));
    const proposed = exposedContents(contents, resolveSelectionDependencies(manifest, selection));
    const change: SelectionChange = {
      name,
      add: proposed.skills.filter(skill => !previousContents.skills.includes(skill)),
      remove: previousContents.skills.filter(skill => !proposed.skills.includes(skill)),
      targets: agents.map(agent => agent.id),
      fromVersion: old.version,
      toVersion: manifest.version,
      priorSelectionKnown: known,
    };
    const result = (status: ReselectResult["status"]): ReselectResult => {
      recordTelemetryEvent("adg.plugins.reselect", { "outcome": status, "skill.added.count": change.add.length, "skill.removed.count": change.remove.length });
      return { status, change, agents: [] };
    };
    if (want.every(skill => priorSkills.includes(skill) && previousContents.skills.includes(skill))
      && (!opts.replace || (!priorSkills.includes(opts.replace) && !previousContents.skills.includes(opts.replace))))
      return result("unchanged");
    if (opts.confirm && !await opts.confirm(change)) return result("cancelled");

    const permission = await reviewExecutables(pluginsDir, intent, [{ name, candidate, old, selection }], projectionTargets, opts.review);
    if (permission.blockers.length) throw new Error(permission.blockers.join(" "));
    const materializedSelection = permission.selections.get(name) ?? selection;
    const effective = exposedContents(contents, resolveSelectionDependencies(manifest, materializedSelection));
    if (want.some(skill => !effective.skills.includes(skill)) || (opts.replace && effective.skills.includes(opts.replace)))
      throw new Error("The requested selection conflicts with the plugin's required components.");
    for (const component of COMPONENT_TYPES) {
      if (component !== "skills" && previousContents[component].some(member => !effective[component].includes(member)))
        throw new Error("The source would remove an installed " + component + " component. Review the source update separately.");
    }

    stage = mkdtempSync(join(tmpdir(), "adg-reselect-stage-"));
    const built = installPlugin({
      source: candidateDir, pluginsDir: stage, origin: targetOrigin, selection: materializedSelection,
      selectionKnown: known, targets: projectionTargets, definition: old.definition, resolvedRevision: revision,
    });
    if (built.sourceHash !== candidateHash) throw new Error("Candidate changed after review. Retry the selection.");
    const entry = readLock(lockPath(stage)).plugins[name]!;
    entry.installedAt = old.installedAt;
    entry.state = old.state;
    entry.runtimeStates = old.runtimeStates;
    (intent.desiredSelections ??= {})[name] = selection ?? null;
    if (origin.type === "github" && revision && revision !== old.resolvedRevision) intent.reconcilePending = true;
    intent.history = [...(intent.history ?? []).filter(item => item.name !== name), {
      name, origin: entry.origin, version: entry.version, sourceHash: entry.sourceHash, contents,
      selection: entry.selection, selectionKnown: known, evidence: known ? "selection" : "installed",
      effectiveSelection: resolveSelectionDependencies(manifest, entry.selection), state: entry.state,
    }];
    const cacheDir = pluginSourceCacheDir(stage, name);
    const published = await withStoreMutex(pluginsDir, async () => {
      if (!isDeepStrictEqual(before, readLock(lockPath(pluginsDir))) || !verifiedInstalledPayload(pluginsDir, name, old))
        throw new Error("Installed selection changed after review. Retry the selection.");
      if (discoverPendingMigrations(pluginsDir).length)
        throw new Error("Resume the pending plugin update in this scope before changing the selection.");
      const journal = await prepareMigrationTransaction({
        pluginsDir, source, ref, revision: revision ?? candidateHash, scope: opts.scope ?? "project",
        prepared: [{ name, entry, dir: built.installedTo, cacheDir }], retire: [], targets: agents,
        projectionTargets, sourceIntent: intent,
      });
      return await publishMigrationTransaction(journal, { targets: agents });
    });
    return {
      ...result(published.complete ? "applied" : "pending-runtime"),
      agents: published.agents ?? [],
      ...(published.complete ? {} : { pendingRuntime: published.failures.map(failure => failure.message) }),
    };
  } finally {
    if (stage) {
      rmSync(pluginCacheRoot(stage), { recursive: true, force: true });
      rmSync(stage, { recursive: true, force: true });
    }
    rmSync(checkout, { recursive: true, force: true });
  }
}
