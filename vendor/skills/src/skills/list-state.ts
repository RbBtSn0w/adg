import { getInstallPath, type InstalledSkill } from '../agents/installer.ts';
import { getLockedSkillState } from '../lock/local.ts';
import { sanitizeName } from './sanitize.ts';

export interface ListLockEntry {
  source: string;
  sourceType: string;
  sourceUrl?: string;
  ref?: string;
  commit?: string;
  pluginName?: string;
  computedHash?: string;
  eveHash?: string;
  subagents?: string[];
  skillName?: string;
}

/** The read-only comparison shared by CLI and API listings of one scope. */
export async function getSkillListState(
  installed: InstalledSkill[],
  locked: Record<string, ListLockEntry>,
  cwd: string,
  filterByAgent: boolean
) {
  const entries = Object.entries(locked).filter(
    ([, entry]) => typeof entry?.source === 'string' && typeof entry.sourceType === 'string'
  );
  const byName = new Map(entries);
  const bySanitizedName = new Map(entries.map(([name, entry]) => [sanitizeName(name), entry]));
  const getLockEntry = (name: string) =>
    byName.get(name) ?? bySanitizedName.get(sanitizeName(name));

  // A filtered listing cannot distinguish missing skills from skills hidden by the filter.
  const present = new Set(installed.map((skill) => sanitizeName(skill.name)));
  const missing = filterByAgent ? [] : entries.filter(([name]) => !present.has(sanitizeName(name)));

  const statuses = new Map(
    await Promise.all(
      installed.map(async (skill) => {
        const entry = getLockEntry(skill.name);
        if (!entry) return [skill, 'untracked'] as const;
        if (skill.scope === 'project' && entry.computedHash !== undefined) {
          // A merged listing can include Eve while pointing at a shared directory.
          const eveCopy = entry.eveHash && (
            skill.canonicalPath === getInstallPath(skill.name, 'eve', { cwd }) ||
            (Array.isArray(entry.subagents) && entry.subagents.some(eveSubagent =>
              typeof eveSubagent === 'string' &&
              skill.canonicalPath === getInstallPath(skill.name, 'eve', { cwd, eveSubagent })
            ))
          );
          const state = await getLockedSkillState(
            skill.name,
            { computedHash: eveCopy ? entry.eveHash! : entry.computedHash },
            cwd,
            skill.canonicalPath
          );
          if (state === 'modified') return [skill, 'modified'] as const;
        }
        return [skill, 'tracked'] as const;
      })
    )
  );
  return { getLockEntry, missing, statusOf: (skill: InstalledSkill) => statuses.get(skill)! };
}
