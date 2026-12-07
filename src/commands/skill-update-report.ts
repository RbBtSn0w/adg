import { basename, dirname, join } from "node:path";
import { exposedContents, pluginContents } from "../components.ts";
import type { PluginCandidate } from "../deps.ts";
import { folderHash } from "../hash.ts";
import { readManifest } from "../manifest.ts";
import { resolveSkillEntries } from "../skills.ts";
import { verifiedInstalledPayload } from "../source-history.ts";
import { resolveSelectionDependencies, type LockEntry, type PluginSelection } from "../types.ts";
import { verifiedSource } from "./review-executables.ts";

export interface SkillUpdate {
  id: string;
  change: "added" | "modified" | "removed" | "unchanged" | "unknown";
  installed: boolean | null;
  /** Whether the skill belongs to the effective selection being considered. */
  selected: boolean | null;
  outcome: "applied" | "retained" | "not-selected" | "review-required" | "unknown";
  migratedFrom?: string;
}

function hashes(candidate: PluginCandidate): Map<string, string | undefined> {
  const declared = candidate.manifest.skills;
  const entries = resolveSkillEntries(candidate.dir, candidate.manifest);
  return new Map(entries.map(({ name, skillMd }, index) => {
    if (!skillMd) return [name, undefined];
    const file = basename(skillMd);
    const standalone = Array.isArray(declared) && join(candidate.dir, declared[index]!) === skillMd;
    return [name, folderHash(dirname(skillMd), [], standalone ? path => path === file : undefined)];
  }));
}

function candidateAt(dir: string): PluginCandidate {
  return { dir, manifest: readManifest(dir) };
}

/** Compare verified source payloads separately from effective installation. */
export function describeSkillUpdate(options: {
  store: string;
  name: string;
  entry?: LockEntry;
  candidate?: PluginCandidate;
  selection?: PluginSelection;
  review?: ReadonlySet<string>;
  candidateUnknown?: boolean;
  /** Already verified by a caller at the installed revision. */
  verifiedBaseline?: string;
}): SkillUpdate[] {
  const { store, name, entry, candidate, selection, review, candidateUnknown } = options;
  const previous = options.verifiedBaseline ?? (entry && !candidateUnknown ? verifiedSource(store, name, entry) : undefined);
  const current = candidate ? hashes(candidate) : new Map<string, string>();
  const prior = previous ? previous === candidate?.dir ? current : hashes(candidateAt(previous))
    : entry ? undefined : new Map<string, string>();
  const installedDir = entry && verifiedInstalledPayload(store, name, entry);
  const installed = installedDir ? pluginContents(installedDir, readManifest(installedDir)).skills : entry ? null : [];
  const desired = candidate
    ? exposedContents(pluginContents(candidate.dir, candidate.manifest), resolveSelectionDependencies(candidate.manifest, selection)).skills
    : [];
  return [...new Set([...(prior?.keys() ?? []), ...current.keys(), ...(installed ?? [])])].sort().flatMap(skill => {
    const id = name + ":" + skill;
    const isInstalled = installed?.includes(skill) ?? null;
    const selected = candidateUnknown ? null : desired.includes(skill);
    const change = candidateUnknown || !prior ? "unknown"
      : !prior.has(skill) ? "added"
      : !current.has(skill) ? "removed"
      : !(prior.get(skill) && current.get(skill)) ? "unknown"
      : prior.get(skill) === current.get(skill) ? "unchanged" : "modified";
    const needsReview = review?.has(id) ?? false;
    // An explicitly selected disappearing skill can still be installed while the
    // source update is blocked. Do not describe it as deselected.
    const effective = needsReview ? isInstalled : selected;
    if (change === "unchanged" && effective && isInstalled && !needsReview) return [];
    const outcome = needsReview ? "review-required"
      : current.has(skill) && effective === false && isInstalled === false ? "not-selected"
      : effective === null || isInstalled === null ? "unknown" : "retained";
    return [{ id, change, installed: isInstalled, selected: effective, outcome }];
  });
}

export function describeCurrentSkills(store: string, name: string, entry: LockEntry): SkillUpdate[] {
  const verified = verifiedSource(store, name, entry);
  return describeSkillUpdate({
    store, name, entry, candidate: verified ? candidateAt(verified) : undefined,
    candidateUnknown: !verified, verifiedBaseline: verified, selection: entry.selection,
  });
}
