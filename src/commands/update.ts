import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveAgents, type Agent, type AgentScope, type AgentSyncResult } from "../agents/index.ts";
import { installedPluginDir, lockPath, pluginSourceCacheDir } from "../paths.ts";
import { readLock } from "../lock.ts";
import { installPlugin } from "./install.ts";
import { resolveDefaultDsl } from "../default-dsl.ts";
import { ADG_MANIFEST_PATH, readManifest } from "../manifest.ts";
import { copyPluginDir, writeJson } from "../fsutil.ts";
import type { UpdatePhase } from "../render/progress.ts";
import type { PluginChanges } from "../plugin-changes.ts";
import { pluginState } from "../types.ts";
import { preservedSelection, requestedSelectionKnown, verifiedInstalledSkillNames } from "../source-history.ts";
import { describeSkillUpdate, type SkillUpdate } from "./skill-update-report.ts";

export interface UpdateResult {
  name: string;
  changed: boolean;
  version: string;
  sourceHash: string;
  installedHash: string;
  changes?: PluginChanges;
  skills?: SkillUpdate[];
  runtimeRefreshRequired?: boolean;
}

export interface UpdateOptions {
  resync?: boolean;
  scope?: AgentScope;
  only?: string[];
  agents?: Agent[];
  /** Progress sink; see AddOptions.onProgress. Emitting only, never printing. */
  onProgress?: (phase: UpdatePhase) => void;
}

export interface UpdateLockResult {
  results: UpdateResult[];
  missing: string[];
  agents?: AgentSyncResult[];
}

/**
 * Refresh local sources and repair effective installations from their complete
 * source snapshots. Runtime installations are never treated as upstream input.
 */
export function updateLock(
  pluginsDir: string,
  now: string = new Date().toISOString(),
  opts: UpdateOptions = {},
): UpdateLockResult {
  const snapshot = readLock(lockPath(pluginsDir));
  const only = opts.only ? new Set(opts.only) : undefined;
  const results: UpdateResult[] = [];
  const missing: string[] = [];
  const changedNames: string[] = [];

  const scheduled = Object.keys(snapshot.plugins).filter((name) => !only || only.has(name));
  let localIndex = 0;

  for (const [name, entry] of Object.entries(snapshot.plugins)) {
    if (only && !only.has(name)) continue;
    opts.onProgress?.({ kind: "local", index: ++localIndex, total: scheduled.length, plugin: name });
    const installedDir = installedPluginDir(pluginsDir, name, entry.origin);
    const resolvedSource = entry.origin.type === "local" ? resolve(pluginsDir, entry.origin.path) : undefined;
    const localSource = resolvedSource && resolvedSource !== resolve(installedDir)
      ? resolvedSource
      : undefined;
    const cache = pluginSourceCacheDir(pluginsDir, name);
    const source = localSource && existsSync(localSource) ? localSource : cache;
    if (!existsSync(source)) {
      missing.push(name);
      continue;
    }

    if (entry.definition && localSource && existsSync(join(localSource, ADG_MANIFEST_PATH))) {
      throw new Error(`source definition changed from default DSL to a manifest for "${name}"; re-add or migrate the plugin explicitly`);
    }

    let installSource = source;
    let staging: string | undefined;
    let definition = entry.definition;
    if (!existsSync(join(source, ADG_MANIFEST_PATH))) {
      try {
        const generated = resolveDefaultDsl(source, { name, description: entry.definition?.description ?? name }, {
          ...(entry.origin.type === "github" && entry.resolvedRevision ? { resolvedRevision: entry.resolvedRevision } : {}),
        });
        const authorized = entry.definition?.authorizedComponents;
        const unauthorizedRisk = generated.components.some((component) => (component === "hooks" || component === "mcp") && !authorized?.includes(component));
        if (entry.definition && unauthorizedRisk) {
          throw new Error(`default source exposes an unauthorized hook or MCP component for "${name}"; re-add the plugin with an explicit component selection`);
        }
        if (entry.definition) definition = { ...entry.definition, description: generated.manifest.description, fingerprint: generated.fingerprint };
        staging = mkdtempSync(join(tmpdir(), "adg-default-update-"));
        copyPluginDir(source, staging);
        writeJson(join(staging, ADG_MANIFEST_PATH), generated.manifest);
        installSource = staging;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("no default plugin component")) throw error;
        // Non-plugin local directories continue through the normal manifest path.
      }
    }
    let result;
    let skills: SkillUpdate[] = [];
    try {
      const selection = preservedSelection(pluginsDir, name, entry) ??
        (entry.definition?.authorizedComponents ? { components: entry.definition.authorizedComponents } : undefined);
      skills = describeSkillUpdate({
        store: pluginsDir, name, entry, selection,
        candidate: { dir: installSource, manifest: readManifest(installSource) },
      });
      result = installPlugin({
        source: installSource,
        pluginsDir,
        origin: entry.origin,
        selection,
        selectionKnown: requestedSelectionKnown(entry),
        skipUnchanged: true,
        now,
        definition,
      });
    } finally {
      if (staging) rmSync(staging, { recursive: true, force: true });
    }
    const runtimeRefreshRequired = result.runtimeRefreshRequired ?? result.changed;
    if (runtimeRefreshRequired && pluginState(entry) === "enabled") changedNames.push(name);
    if (skills.length && (result.changed || runtimeRefreshRequired)) {
      const installed = verifiedInstalledSkillNames(pluginsDir, name, { ...entry, installedHash: result.installedHash });
      skills = skills.map(skill => skill.outcome === "not-selected" ? skill : {
        ...skill, installed: installed?.includes(skill.id.slice(name.length + 1)) ?? null,
        outcome: installed ? "applied" : "unknown",
      });
    }
    results.push({
      name,
      changed: result.changed,
      version: result.version,
      sourceHash: result.sourceHash,
      installedHash: result.installedHash,
      ...(skills.length ? { skills } : {}),
      ...(result.changes ? { changes: result.changes } : {}),
      runtimeRefreshRequired,
    });
  }

  const out: UpdateLockResult = { results, missing };
  if (opts.resync && changedNames.length > 0) {
    const ctx = { pluginsDir, plugins: changedNames, scope: opts.scope ?? "project" };
    out.agents = (opts.agents ?? resolveAgents()).map((agent) => {
      opts.onProgress?.({ kind: "activate", agent: agent.id, count: changedNames.length });
      return agent.refresh(ctx);
    });
  }
  return out;
}
