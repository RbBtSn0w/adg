import { ui, formatColumns, abbrevHome, ellipsizeStart } from "./ui.ts";
import { installedPluginDir } from "../paths.ts";
import { agentsForComponents, getAgent, type AgentSyncResult } from "../agents/index.ts";
import type { ComponentType } from "../types.ts";
import type { ListedPlugin } from "../commands/list.ts";
import type { MarketplaceListGroup, PluginUpdateResult } from "../commands/marketplace.ts";
import type { SkillUpdate } from "../commands/skill-update-report.ts";
import type { AgentStatus } from "../commands/status.ts";
import type { AgentPruneResult } from "../agents/types.ts";
import { pluginState } from "../types.ts";

// ---------------------------------------------------------------------------
// Presentation layer for `adg plugins`. Each function turns command-layer data
// into terminal-ready lines (returned as string[]), so bin/adg.ts only parses
// args, calls a command, prints the lines — and the formatting is unit-testable
// without spawning the CLI. Color mirrors `adg skills list` throughout.
// ---------------------------------------------------------------------------

/** A plugin's components, each expanded to its member names (verbose view). */
export function renderContents(
  contents: Record<string, string[]> | undefined,
  headerIndent: number,
): string[] {
  const out: string[] = [];
  const entries = (Object.entries(contents ?? {}) as [string, string[]][]).filter(
    ([, names]) => names.length > 0,
  );
  for (const [type, names] of entries) {
    const maxColWidth = Math.max(1, ...names.map((n) => n.length));
    out.push(`${" ".repeat(headerIndent)}${ui.name(type)} ${ui.meta(`(${names.length}):`)}`);
    // formatColumns returns one string with embedded newlines; split so `out`
    // stays a flat list of single lines.
    out.push(...formatColumns(names, { indent: headerIndent + 2, maxColWidth }).split("\n"));
  }
  return out;
}

/** Per-agent sync outcomes (enabled/disabled/re-synced), printed generically. */
export function renderAgentReport(agents: AgentSyncResult[] | undefined, verb: string, opts: { retryCommand?: string } = {}): string[] {
  const out: string[] = [];
  for (const r of agents ?? []) {
    const name = getAgent(r.agent)?.displayName ?? r.agent;
    for (const failure of r.failures ?? []) out.push(ui.err(`${name}: ${failure.stage}${failure.plugin ? ` ${failure.plugin}` : ""}: ${failure.message}`));
    const failed = new Set((r.failures ?? []).flatMap((failure) => failure.plugin ? [failure.plugin] : []));
    const uncertain = new Set(r.unverified ?? []);
    const globalFailure = r.failures?.some((failure) => !failure.plugin);
    const completed = (r.verified ?? (globalFailure ? [] : r.affected)).filter((plugin) => !failed.has(plugin) && !uncertain.has(plugin));
    if (completed.length > 0) out.push(`${ui.ok(verb)} in ${ui.name(name)}: ${completed.join(", ")}`);
    if (r.failures?.length || r.unverified?.length) out.push(ui.warn(`runtime synchronization pending in ${name}; run \`${opts.retryCommand ?? `adg plugins sync --target ${r.agent}`}\` to retry.`));
    if (r.unverified?.length) out.push(ui.warn(`installed, recovery unverified in ${name}: ${r.unverified.join(", ")}`));
    if (r.preservedDisabled?.length) out.push(ui.meta(`runtime disabled, preserved in ${name}: ${r.preservedDisabled.join(", ")}; use enable or sync to activate`));
    else if (r.skipped && !(opts.retryCommand && (r.failures?.length || r.unverified?.length)))
      out.push(
        ui.warn(
          `note: \`${r.agent}\` CLI not found — run \`adg plugins link --target ${r.agent}\` after installing it.`,
        ),
      );
  }
  return out;
}

export function renderUpdateAgentReport(
  agents: AgentSyncResult[],
  opts: { verbose?: boolean; retryCommand?: string; reportedFailures?: string[] } = {},
): string[] {
  if (opts.verbose) return renderAgentReport(agents, "re-synced", { retryCommand: opts.retryCommand ?? "adg plugins update" });
  const out: string[] = [];
  const completed = new Set<string>();
  const targets = new Set<string>();
  const preserved = new Set<string>();
  const reported = new Set(opts.reportedFailures ?? []);
  let needsRetry = false;
  for (const agent of agents) {
    const display = getAgent(agent.agent)?.displayName ?? agent.agent;
    const failed = new Set((agent.failures ?? []).flatMap(failure => failure.plugin ? [failure.plugin] : []));
    const uncertain = new Set(agent.unverified ?? []);
    const globalFailure = agent.failures?.some(failure => !failure.plugin);
    const verified = (agent.verified ?? (globalFailure ? [] : agent.affected))
      .filter(plugin => !failed.has(plugin) && !uncertain.has(plugin));
    if (verified.length) {
      targets.add(display);
      for (const plugin of verified) completed.add(plugin);
    }
    for (const plugin of agent.preservedDisabled ?? []) preserved.add(plugin);
    for (const failure of agent.failures ?? []) {
      if (!reported.has(failure.message)) out.push(ui.err(`${display}${failure.plugin ? ` / ${failure.plugin}` : ""}: ${failure.message}`));
    }
    if (agent.failures?.length || agent.unverified?.length) needsRetry = true;
    if (agent.skipped && !agent.failures?.length) out.push(ui.meta(`${display}: runtime unavailable; installed files retained`));
  }
  if (completed.size) out.unshift(ui.ok(`runtime synchronized: ${completed.size} plugin${completed.size === 1 ? "" : "s"} across ${[...targets].join(", ")}`));
  if (preserved.size) out.push(ui.meta(`runtime disabled, preserved: ${preserved.size} plugin${preserved.size === 1 ? "" : "s"}`));
  if (needsRetry && !reported.size) out.push(ui.warn(`Run \`${opts.retryCommand ?? "adg plugins update"}\` to resume runtime synchronization.`));
  return out;
}

const PATH_MAX = 44;

function pluginLabel(plugin: ListedPlugin): string {
  if (plugin.definition?.kind === "default-dsl/v1" && plugin.resolvedRevision) {
    return `${plugin.name}@0.0.0-git-${plugin.resolvedRevision.slice(0, 6)}`;
  }
  return `${plugin.name}@${plugin.version}`;
}

/** `adg plugins list` — aligned name/path/agents rows, with optional verbose contents. */
export function renderPluginList(
  plugins: ListedPlugin[],
  pluginsDir: string,
  opts: { verbose?: boolean } = {},
): string[] {
  if (plugins.length === 0) return [ui.meta(`no plugins recorded in ${pluginsDir}`)];

  // Pre-compute each plugin's display row so the name/path columns can be
  // aligned across rows (à la `adg skills list`). The `Supports:` column is
  // derived from the exposed component types — which agents can adapt it.
  const rows = plugins.map((p) => {
    const exposed = (Object.entries(p.contents ?? {}) as [string, string[]][]).filter(
      ([, names]) => names.length > 0,
    );
    const types = exposed.map(([type]) => type) as ComponentType[];
    const agents = agentsForComponents(types).map((a) => a.displayName);
    return {
      p,
      label: pluginLabel(p),
      path: abbrevHome(installedPluginDir(pluginsDir, p.name, p.origin)),
      agents: agents.length > 0 ? agents.join(", ") : "—",
      counts: exposed.map(([type, names]) => `${type}: ${names.length}`),
    };
  });
  const nameW = Math.max(...rows.map((r) => r.label.length));
  const pathW = Math.min(PATH_MAX, Math.max(...rows.map((r) => r.path.length)));

  // Color mirrors `adg skills list`: cyan name, dim path / dim "Supports:" label
  // with the agent names left bright, and the provenance/counts line fully
  // dimmed as secondary metadata. Widths are measured on the uncolored strings
  // (above), so wrapping the padded text keeps columns aligned.
  const out: string[] = [];
  const appendRows = (heading: string, group: typeof rows): void => {
    if (group.length === 0) return;
    out.push(ui.name(heading));
    for (const r of group) {
      const partial = r.p.selection ? "  (partial)" : "";
      const name = ui.name(r.label.padEnd(nameW));
      const path = ui.meta(ellipsizeStart(r.path, pathW).padEnd(pathW));
      out.push(`${name}  ${path}  ${ui.meta("Supports:")} ${r.agents}`);
      const provenance = `[${r.p.origin.type}] ${(r.p.installedHash ?? "").slice(0, 19)}${partial}`;
      out.push(ui.meta(`  ${[provenance, ...r.counts].join("   ")}`));
      if (opts.verbose) out.push(...renderContents(r.p.contents, 4));
    }
  };
  appendRows("Enabled", rows.filter((row) => pluginState(row.p) === "enabled"));
  appendRows("Disabled", rows.filter((row) => pluginState(row.p) === "disabled"));
  return out;
}

function renderSkillReport(out: string[], skills: SkillUpdate[] | undefined, verbose?: boolean): void {
  for (const skill of skills ?? []) {
    if (!verbose && skill.outcome !== "review-required") continue;
    const outcome = skill.outcome.replaceAll("-", " ");
    const from = skill.migratedFrom ? ` (from ${skill.migratedFrom})` : "";
    out.push(ui.meta(`  ${skill.id}: ${skill.change}; ${outcome}${from}`));
  }
  if (skills?.some(skill => skill.outcome === "review-required" || (verbose && skill.outcome === "not-selected")))
    out.push(ui.meta("  For a publisher-documented replacement, see `adg plugins reselect --help`."));
}

/**
 * `adg plugins update` — per-source updated/unchanged/deleted/available lines,
 * plus the local-bucket rescan, in the spirit of `adg skills update`. Returns a
 * one-line "nothing to update" message when no remote source had any change.
 */
export function renderUpdateReport(result: PluginUpdateResult, opts: { verbose?: boolean; retryCommand?: string } = {}): string[] {
  const out: string[] = [];

  const untouched = (source: PluginUpdateResult["remote"][number]) => !source.updated.length && !source.deleted.length
    && !source.failed && !source.actionRequired?.length && !source.pendingRuntime?.length
    && !source.migrated?.length && !source.resumed && !source.restored?.length
    && !source.retained?.length && !source.notRestored?.length && !source.deferredRecovery?.length
    && !source.missingUpstream?.length && !source.available.length;
  const collapsed = !opts.verbose && result.remote.length > 1 ? result.remote.filter(untouched) : [];
  const retry = opts.retryCommand ?? "adg plugins update";
  for (const r of result.remote) {
    if (collapsed.includes(r)) continue;
    const ref = r.ref ? `@${r.ref}` : "";
    const head = `${ui.name(`${r.source}${ref}`)}`;
    const deferredReport = (): void => {
      if (!r.deferredRecovery?.length) return;
      const count = r.deferredRecovery.length;
      out.push(ui.meta(`  historical recovery deferred: ${count} candidate${count === 1 ? "" : "s"} (prior selection unknown)`));
      if (opts.verbose) out.push(ui.meta(`  deferred candidates: ${r.deferredRecovery.join(", ")}`));
      const reconsider = /(?:^|\s)--repair(?:\s|$)/.test(retry) ? retry : `${retry} --repair`;
      out.push(ui.meta(`  Run \`${reconsider}\` in a terminal to reconsider these candidates.`));
    };
    if (r.failed) {
      out.push(`${head} ${ui.err("could not be checked")} ${ui.meta(`— ${r.failed}`)}`);
      deferredReport();
      continue;
    }
    if (r.actionRequired?.length) {
      out.push(`${head}: ${ui.warn("action required; current installation retained")}`);
      for (const message of r.actionRequired) {
        const readable = opts.verbose ? message : message.startsWith("Review state:")
          ? "Choose whether the merged plugin should be enabled or disabled."
          : message.startsWith("Review drop:") ? "Choose whether to keep or remove a skill without a replacement."
          : message.startsWith("Review unmapped:") ? "Choose whether to keep or remove the old plugin without a declared replacement."
          : message.startsWith("Review ")
            ? `Choose whether to restore historical skills${message.includes(": ") ? ` (${message.split(": ").slice(1).join(": ").split(", ").length})` : ""}.`
            : message.replace(/ \(unmapped:[^)]+\)\./g, ".");
        out.push(ui.warn(`  ${readable}`));
      }
      out.push(ui.meta(`  Run \`${retry}\` in a terminal with the same scope and source ref to review.`));
      deferredReport();
      renderSkillReport(out, r.skills, opts.verbose);
      continue;
    }
    if (r.pendingRuntime?.length) {
      out.push(`${head}: ${ui.warn("runtime synchronization pending; existing installation retained")}`);
      for (const message of new Set(r.pendingRuntime)) out.push(ui.warn(`  ${message}`));
      out.push(ui.meta(`  Run \`${retry}\` with the same scope to resume offline.`));
    }
    if (r.resumed) out.push(`${head}: ${ui.ok(r.deferredRecovery?.length ? "runtime synchronization complete" : "recovery complete")}`);
    if (!r.pendingRuntime?.length && r.migrated?.length) {
      const restored = r.restored?.length ? `; restored ${r.restored.length} historical skill${r.restored.length === 1 ? "" : "s"}` : "";
      out.push(`${head}: ${ui.ok(`source migrated${restored}`)}`);
      if (opts.verbose) {
        out.push(ui.meta(`  migrations: ${r.migrated.join(", ")}`));
        if (r.restored?.length) out.push(ui.meta(`  restored: ${r.restored.join(", ")}`));
      }
    }
    if (r.retained?.length) out.push(ui.meta(`  preserved by choice: ${r.retained.join(", ")}`));
    if (r.notRestored?.length) out.push(ui.meta(`  not restored by choice (${r.notRestored.length})${opts.verbose ? `: ${r.notRestored.join(", ")}` : ""}`));
    if (!opts.verbose && r.updated.length > 0) {
      if (!r.migrated?.length || r.pendingRuntime?.length) out.push(`${head}: ${ui.ok(`updated ${r.updated.length} plugin${r.updated.length === 1 ? "" : "s"}`)}`);
    }
    else if (r.updated.length > 0 && r.changes) {
      const versionOnly = r.updated.filter((name) => {
        const change = r.changes!.find((item) => item.name === name);
        return change?.version && !change.content && !change.selection;
      });
      const content = r.updated.filter((name) => !versionOnly.includes(name));
      if (content.length > 0) out.push(`${head}: ${ui.ok(`content/configuration updated ${content.join(", ")}`)}`);
      if (versionOnly.length > 0) out.push(`${head}: ${ui.meta(`version only ${versionOnly.join(", ")} (component files unchanged)`)}`);
    }
    else if (r.updated.length > 0) out.push(`${head}: ${ui.ok(`updated ${r.updated.join(", ")}`)}`);
    else if (r.missingUpstream?.length) out.push(`${head}: ${ui.warn(`update incomplete (${r.unchanged.length} unchanged)`)}`);
    else if (!r.pendingRuntime?.length && !r.migrated?.length && !r.resumed) out.push(`${head}: ${ui.meta(`up to date (${r.unchanged.length})`)}`);

    if (r.deleted.length > 0 && !r.pendingRuntime?.length) {
      out.push(ui.warn(`  retired plugins: ${r.deleted.join(", ")}`));
    }
    if (r.missingUpstream?.length) {
      out.push(ui.warn(`  retained installed plugins missing upstream: ${r.missingUpstream.join(", ")}`));
      out.push(ui.warn(`  Run \`${retry}\` with the same scope in a terminal to keep or remove them.`));
    }
    if (r.available.length > 0) {
      out.push(ui.meta(`  ${r.available.length} more available${opts.verbose ? `: ${r.available.join(", ")}` : ""}; use update --all to include these once, or add <source> --all to follow future plugins`));
    }
    deferredReport();
    renderSkillReport(out, r.skills, opts.verbose);
  }

  if (collapsed.length) {
    const other = result.remote.length > collapsed.length ? " other" : "";
    out.push(ui.meta(`${collapsed.length}${other} source${collapsed.length === 1 ? "" : "s"} up to date`));
  }
  for (const res of result.local.results) {
    const versionOnly = res.changes?.version && !res.changes.content && !res.changes.selection;
    const label = !res.changed ? ui.meta("unchanged") : versionOnly ? ui.meta("version only") : ui.ok("content/configuration updated");
    out.push(`${label} ${ui.name(`${res.name}@${res.version}`)} ${ui.meta("(local)")}`);
    renderSkillReport(out, res.skills, opts.verbose);
  }
  for (const m of result.local.missing) out.push(ui.warn(`  ! missing directory for locked plugin: ${m}`));

  if (out.length === 0) out.push(ui.meta("nothing to update (no installed sources)"));
  return out;
}

/**
 * `adg plugins status` — per-agent diff of the store against the agent's live
 * plugin list, each drift row tagged with the command that repairs it.
 */
export function renderStatus(statuses: AgentStatus[]): string[] {
  if (statuses.length === 0) return [ui.meta("no agents detected — install an agent CLI, then `adg plugins link`.")];

  const out: string[] = [];
  for (const s of statuses) {
    out.push(ui.name(s.displayName));
    if (!s.queryable) {
      if (s.queryError) {
        out.push(ui.meta("  live state unknown — agent CLI query failed"));
        for (const line of s.queryError.split("\n")) out.push(ui.warn(`  ${line}`));
        if (s.recoveryCommand) out.push(ui.meta(`     → ${s.recoveryCommand}`));
      } else {
        out.push(ui.meta("  live state unknown — agent CLI not available or not queryable"));
      }
      continue;
    }
    out.push(ui.meta(`  in sync (${s.inSync.length})${s.inSync.length ? ": " + s.inSync.join(", ") : ""}`));
    if (s.missing.length > 0) {
      out.push(ui.warn(`  missing (${s.missing.length}): ${s.missing.join(", ")}`));
      out.push(ui.meta(`     → adg plugins sync --target ${s.id} ${s.missing.join(" ")}`));
    }
    if (s.runtimeMissing?.length) out.push(ui.warn(`  registration missing: ${s.runtimeMissing.join(", ")}`));
    if (s.runtimeDisabled?.length) out.push(ui.meta(`  runtime disabled (preserved by update --repair): ${s.runtimeDisabled.join(", ")}`));
    if (s.agentOnly.length > 0) {
      out.push(ui.warn(`  in agent only (${s.agentOnly.length}): ${s.agentOnly.join(", ")}`));
      out.push(ui.meta(`     → if ADG-managed, adg plugins unlink --target ${s.id} <name>  (else ignore)`));
    }
    if (s.disabled.length > 0) {
      out.push(ui.meta(`  disabled (${s.disabled.length}): ${s.disabled.join(", ")}`));
    }
    if (s.unexpectedlyEnabled.length > 0) {
      out.push(ui.warn(`  unexpectedly enabled (${s.unexpectedlyEnabled.length}): ${s.unexpectedlyEnabled.join(", ")}`));
      out.push(ui.meta(`     → adg plugins sync --target ${s.id} ${s.unexpectedlyEnabled.join(" ")}`));
    }
  }

  const totalSync = statuses.reduce((acc, s) => acc + s.inSync.length + s.missing.length, 0);
  const totalAgentOnly = statuses.reduce((acc, s) => acc + s.agentOnly.length, 0);
  if (totalSync === 0 && totalAgentOnly > 0) {
    out.push(ui.meta("tip: project store has no plugins recorded. If you wanted to check global plugins, append --global (-g)"));
  }

  out.push(ui.meta("note: name-level only; content drift isn't shown — run `adg plugins sync` if unsure."));
  return out;
}

/**
 * `adg plugins prune` — per-agent report of ADG-owned registrations removed
 * because their plugin directory no longer exists on disk.
 */
export function renderPrune(results: AgentPruneResult[]): string[] {
  if (results.length === 0) return [ui.meta("no agents detected — nothing to prune.")];

  const out: string[] = [];
  let totalRemoved = 0;
  for (const r of results) {
    const display = getAgent(r.agent)?.displayName ?? r.agent;
    out.push(ui.name(display));
    if (r.skipped) {
      out.push(ui.meta("  skipped — nothing was scanned (agent CLI unavailable or no registry to prune)"));
      continue;
    }
    if (r.removed.length === 0 && r.errors.length === 0) {
      out.push(ui.meta("  nothing stale"));
    }
    for (const entry of r.removed) {
      totalRemoved += 1;
      out.push(`  ${ui.ok("removed")} ${ui.name(entry.name)} ${ui.meta(`(missing: ${entry.path})`)}`);
    }
    for (const error of r.errors) out.push(ui.warn(`  ${error}`));
  }
  // Only claim "found nothing stale" when something was actually checked —
  // an all-skipped run (no agent CLI available) didn't check anything, so
  // saying so would misrepresent "not checked" as "checked and clean".
  const anyChecked = results.some((r) => !r.skipped);
  if (anyChecked && totalRemoved === 0 && results.every((r) => r.errors.length === 0)) {
    out.push(ui.meta("no stale registrations found"));
  }
  return out;
}

export function marketplaceListCounts(groups: readonly MarketplaceListGroup[]) {
  let installed = 0;
  let disabled = 0;
  for (const group of groups) {
    installed += group.installed.length;
    disabled += group.disabled.length;
  }
  return { sources: groups.length, installed, enabled: installed - disabled, disabled };
}

/** Render installed plugins grouped by source, with optional component details. */
export function renderMarketplaceList(
  groups: readonly MarketplaceListGroup[],
  opts: { scope: string; details?: ReadonlyMap<string, ListedPlugin>; width?: number },
): string[] {
  const { sources, installed, enabled, disabled } = marketplaceListCounts(groups);
  const sourceLabel = sources === 1 ? "source" : "sources";
  const out = [ui.title(`${opts.scope} · ${sources} ${sourceLabel} · ${installed} installed · ${enabled} enabled · ${disabled} disabled`)];
  if (groups.length === 0) return [...out, "", ui.meta("No plugins installed.")];

  for (const group of groups) {
    const ref = group.ref ? `@${group.ref}` : "";
    const disabledCount = group.disabled.length ? ` · ${group.disabled.length} disabled` : "";
    const tag = group.remote ? "" : ui.warn("  (local — re-run add to update)");
    const disabledNames = new Set(group.disabled);
    const stateSuffix = (name: string) => disabledNames.has(name) ? " [disabled]" : "";
    out.push("", `${ui.name(`${group.source}${ref}`)}  ${ui.meta(`(${group.installed.length} installed${disabledCount})`)}${tag}`);
    if (opts.details) {
      for (const name of group.installed) {
        const p = opts.details.get(name);
        out.push(`  ${ui.name(name)}${stateSuffix(name)}${p?.selection ? ui.meta("  (partial)") : ""}`);
        out.push(...renderContents(p?.contents, 4));
      }
    } else if (group.installed.length > 0) {
      const labels = group.installed.map((name) => name + stateSuffix(name));
      out.push(...formatColumns(labels, { maxColWidth: false, width: opts.width }).split("\n"));
    }
  }
  return out;
}
