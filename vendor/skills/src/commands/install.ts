import { existsSync } from 'fs';
import * as p from '@clack/prompts';
import { pc } from '../ui/color.ts';
import { computeSkillFolderHash, getLockedSkillState, readLocalLock, recordEveRelink } from '../lock/local.ts';
import { fetchSources, installFromSource, renameSkill } from './add/pipeline.ts';
import { buildInstallTargets } from './add/targets.ts';
import { runSync, parseSyncOptions } from './sync.ts';
import {
  agents,
  detectInstalledAgents,
  getUniversalAgents,
  isUniversalAgent,
} from '../agents/definitions.ts';
import { diagnostics, formatError } from '../diagnostics.ts';
import { buildLocalUpdateSource, lockedSubpathForUpdate } from './update/source.ts';
import { pinProjectSkillCommits } from './update/update.ts';
import { parseSource } from '../sources/parser.ts';
import { isCI } from '../utils/ci.ts';
import { expectedEveHash, getCanonicalPath, getInstallPath, installSkillForAgent } from '../agents/installer.ts';
import { getLastSelectedAgents } from '../lock/global.ts';
import type { AgentType, Skill } from '../types.ts';

/**
 * The agents a restore installs to, without prompting: `--agent` when given,
 * else the last selection saved by `skills add`, else the agents detected on
 * this machine. Universal agents are always included, so with nothing else the
 * restore only fills `.agents/skills/`.
 */
export async function resolveRestoreAgents(
  requested: string[] | undefined,
  cwd: string
): Promise<AgentType[]> {
  const valid = Object.keys(agents) as AgentType[];
  if (requested?.includes('*')) return valid;
  let chosen: AgentType[];
  if (requested && requested.length > 0) {
    const invalid = requested.filter((a) => !valid.includes(a as AgentType));
    if (invalid.length > 0) throw diagnostics.SKILLS_INVALID_AGENTS({ invalid, valid });
    chosen = requested as AgentType[];
  } else {
    const last = (await getLastSelectedAgents().catch(() => undefined))?.filter((a) =>
      valid.includes(a as AgentType)
    ) as AgentType[] | undefined;
    chosen = last && last.length > 0 ? last : await detectInstalledAgents(cwd);
  }
  return [...new Set([...chosen, ...getUniversalAgents()])];
}

/**
 * Install the skills from the local skills-lock.json that are not already in
 * .agents/skills/ (all of them with --force) into the agents picked by
 * `resolveRestoreAgents`, honouring each entry's recorded `installMode`.
 * Skills already installed only get the agent links they are missing.
 * Groups skills by source and installs each group. A source that cannot be
 * fetched, or no longer has a locked skill, fails only its own entries: the
 * rest are restored, failed entries keep their lock entries unchanged, and the
 * command ends with a summary and exit code 1.
 *
 * node_modules skills are handled via sync.
 */
export async function runInstallFromLock(args: string[]): Promise<void> {
  const cwd = process.cwd();
  const { options: syncOptions } = parseSyncOptions(args);
  const frozen = syncOptions.frozenLockfile ?? isCI();
  const force = args.includes('--force');
  // A v1 lock is rewritten as v2 unless this run must not write the lock
  const lock = await readLocalLock(cwd, { persistMigration: !frozen && !syncOptions.dryRun });
  const skillEntries = Object.entries(lock.skills);

  if (skillEntries.length === 0) {
    if (frozen) {
      p.log.error(
        'Cannot install with --frozen-lockfile because skills-lock.json is absent or has no skills'
      );
      process.exitCode = 1;
      return;
    }
    p.log.warn('No project skills found in skills-lock.json');
    p.log.info(
      `Add project-level skills with ${pc.cyan('npx skills add <package>')} (without ${pc.cyan('-g')})`
    );
    return;
  }

  let targetAgents: AgentType[];
  try {
    targetAgents = await resolveRestoreAgents(syncOptions.agent, cwd);
  } catch (error) {
    p.log.error(formatError(error));
    process.exitCode = 1;
    return;
  }
  const linkedAgents = targetAgents.filter((agent) => !isUniversalAgent(agent));

  // Separate node_modules skills from remote skills
  const nodeModuleSkills: string[] = [];
  const alreadyInstalled: string[] = [];
  // Installed, but the files no longer match the lock; restored over
  const modifiedSkills: string[] = [];
  // Lock entries that could not be restored; their lock entries are left untouched
  const failedSkills: string[] = [];
  // Keyed by source, install mode, download, and pinned ref, so copied skills stay copies
  const bySource = new Map<
    string,
    {
      source: string;
      subagents?: string[];
      subpath?: string;
      via?: string;
      github: boolean;
      /** Set when `source` is pinned to the locked commit: the ref the lock keeps tracking. */
      lockedRef?: { ref?: string };
      copy: boolean;
      download: boolean;
      /** Lock keys: the installed names. */
      skills: string[];
      /** Installed names per lowercased source name; a renamed skill differs from its source name. */
      installNames: Map<string, string[]>;
    }
  >();

  for (const [skillName, entry] of skillEntries) {
    if (entry.sourceType === 'node_modules') {
      nodeModuleSkills.push(skillName);
      continue;
    }

    const subagents = entry.subagents;
    if (subagents !== undefined && (!Array.isArray(subagents) || !subagents.length ||
        subagents.some((s) => typeof s !== 'string' || /[/\\]/.test(s) || s === '.' || s === '..'))) {
      failedSkills.push(skillName);
      continue;
    }
    if (!force) {
      const state = await getLockedSkillState(skillName, entry, cwd);
      if (state === 'tracked') {
        alreadyInstalled.push(skillName);
        continue;
      }
      if (state === 'modified') modifiedSkills.push(skillName);
    }

    // A download is fetched again from its URL as-is; it has no folder or ref to append.
    // A Git source is fetched at its locked commit, so upstream changes cannot break the restore.
    const pinned = entry.sourceType !== 'download' && !!entry.commit;
    const installSource =
      entry.sourceType === 'download'
        ? (entry.sourceUrl ?? null)
        : buildLocalUpdateSource({ ...entry, ref: entry.commit ?? entry.ref });
    if (!installSource) {
      p.log.error(
        formatError(diagnostics.SKILLS_LOCK_MISSING_SOURCE_URL({ skill: pc.cyan(skillName) }))
      );
      failedSkills.push(skillName);
      continue;
    }
    const copy = entry.installMode === 'copy';
    const download = entry.sourceType === 'download';
    // Generic Git URLs cannot encode a folder. Group by the locked folder as
    // well, otherwise a same-name mirror can win during discovery.
    const subpath =      entry.sourceType === 'git' || entry.sourceType === 'gitlab'        ? lockedSubpathForUpdate(entry)        : undefined;
    const key = JSON.stringify([entry.sourceType, entry.via, subpath, copy, installSource, pinned, entry.ref, subagents]);
    const group = bySource.get(key) ?? {
      source: installSource,
      subagents,
      via: entry.via,
      github: entry.sourceType === 'github',
      subpath,
      ...(pinned && { lockedRef: { ref: entry.ref } }),
      copy,
      download,
      skills: [] as string[],
      installNames: new Map<string, string[]>(),
    };
    group.skills.push(skillName);
    const sourceName = (entry.skillName ?? skillName).toLowerCase();
    group.installNames.set(sourceName, [...(group.installNames.get(sourceName) ?? []), skillName]);
    bySource.set(key, group);
  }

  if (alreadyInstalled.length > 0) {
    p.log.info(
      `${pc.cyan(String(alreadyInstalled.length))} skill${alreadyInstalled.length !== 1 ? 's' : ''} already installed ${pc.dim('(use --force to reinstall)')}`
    );
  }

  if (modifiedSkills.length > 0) {
    p.log.warn(
      `${modifiedSkills.map((name) => pc.cyan(name)).join(', ')} ${modifiedSkills.length === 1 ? 'does' : 'do'} not match skills-lock.json; ${syncOptions.dryRun ? 'would restore' : 'restoring'} the locked version`
    );
  }

  const remoteCount = skillEntries.length - nodeModuleSkills.length - alreadyInstalled.length;
  if (remoteCount > 0) {
    p.log.info(
      `${syncOptions.dryRun ? 'Would restore' : 'Restoring'} ${pc.cyan(String(remoteCount))} skill${remoteCount !== 1 ? 's' : ''} from skills-lock.json into ${pc.dim('.agents/skills/')}`
    );
  }
  if (linkedAgents.length > 0 && (remoteCount > 0 || alreadyInstalled.length > 0)) {
    p.log.info(
      `${syncOptions.dryRun ? 'Would link' : 'Linking'} to ${linkedAgents.map((a) => agents[a].displayName).join(', ')}`
    );
  }
  if (syncOptions.dryRun) {
    for (const { source, copy, skills } of bySource.values()) {
      p.log.message(
        `${skills.map((name) => pc.cyan(name)).join(', ')} ${pc.dim(`from ${source}${copy ? ' (copy)' : ''}`)}`
      );
    }
    // Nothing is fetched or installed; node_modules entries below are reported by sync's own dry run.
    bySource.clear();
  } else {
    await linkInstalledSkills(alreadyInstalled, lock, linkedAgents, cwd, frozen);
  }

  // Download every source at once, then install them in order
  const requests = [...bySource.values()].map(
    ({ source, via, lockedRef, copy, download, skills, installNames, github, subpath, subagents }) => ({
      subagents,
      source,
      via,
      lockedRef,
      copy,
      parsed: download
        ? { type: 'download' as const, url: source }
        : {
            ...parseSource(source, github ? { githubHost: 'github.com' } : {}),
            ...(subpath && { subpath }),
          },
      // Fetch renamed skills by the name their source uses
      skills: skills.map((name) => lock.skills[name]?.skillName ?? name),
      lockKeys: skills,
      installNames,
      // A pack or archive can hold its skills at any depth.
      ...(download && { fullDepth: true }),
    })
  );
  const fetched = await fetchSources(requests);
  let restoredCount = 0;
  for (const [
    index,
    { source, via, lockedRef, copy, subagents, skills: sourceNames, lockKeys: skills, installNames },
  ] of requests.entries()) {
    const fetchedSource = fetched[index]!;
    // Fetched at the locked commit; the lock keeps tracking the branch or tag it came from.
    const result = await installFromSource(
      lockedRef
        ? { ...fetchedSource, parsed: { ...fetchedSource.parsed, ref: lockedRef.ref } }
        : fetchedSource,
      {
        skills: sourceNames,
        via,
        // Install each found skill under every name the lock has it as
        ...(skills.some((name) => lock.skills[name]?.skillName) && {
          select: async (found: Skill[]) =>
            found.flatMap((skill) =>
              (installNames.get(skill.name.toLowerCase()) ?? [skill.name]).map((name) =>
                renameSkill(skill, name)
              )
            ),
        }),
        agents: targetAgents,
        subagents,
        ...(copy && { installMode: 'copy' as const }),
        ...(frozen && { frozenLock: lock }),
      }
    );
    if (result.error) {
      p.log.error(
        `Failed to restore ${skills.map((name) => pc.cyan(name)).join(', ')} from ${pc.cyan(source)}: ${result.error}`
      );
      failedSkills.push(...skills);
      continue;
    }
    restoredCount += result.installed.length;
    p.log.success(`Restored ${result.installed.map((name) => pc.cyan(name)).join(', ')}`);
    // A skill renamed or removed upstream is missing from the source
    const installedNames = new Set(result.installed.map((name) => name.toLowerCase()));
    const notFound = skills.filter((name) => !installedNames.has(name.toLowerCase()));
    if (notFound.length > 0) {
      p.log.error(
        `${notFound.map((name) => pc.cyan(name)).join(', ')} not found in ${pc.cyan(source)}`
      );
      failedSkills.push(...notFound);
    }
    for (const failure of result.failed) p.log.error(failure);
    if (result.failed.length > 0) process.exitCode = 1;
  }

  // Restored skills record their commit; also pin installed Git skills an older lock left unpinned
  if (!frozen && !syncOptions.dryRun) {
    try {
      const pinned = await pinProjectSkillCommits(alreadyInstalled, cwd);
      if (pinned > 0) {
        p.log.info(
          `Recorded the installed commit for ${pc.cyan(String(pinned))} skill${pinned !== 1 ? 's' : ''} in skills-lock.json`
        );
      }
    } catch (error) {
      p.log.warn(`Could not record installed commits: ${formatError(error)}`);
    }
  }

  // Handle node_modules skills via sync
  if (nodeModuleSkills.length > 0) {
    p.log.info(
      `${pc.cyan(String(nodeModuleSkills.length))} skill${nodeModuleSkills.length !== 1 ? 's' : ''} from node_modules`
    );
    try {
      await runSync(args, {
        ...syncOptions,
        frozenLockfile: frozen,
        yes: true,
        agent: targetAgents,
      });
    } catch (error) {
      p.log.error(
        `Failed to sync node_modules skills: ${error instanceof Error ? formatError(error) : 'Unknown error'}`
      );
      failedSkills.push(...nodeModuleSkills);
    }
  }

  if (failedSkills.length > 0) {
    const restored =
      restoredCount > 0
        ? `Restored ${restoredCount} skill${restoredCount !== 1 ? 's' : ''}; failed`
        : 'Failed';
    p.log.error(
      `${restored} to restore ${failedSkills.length} skill${failedSkills.length !== 1 ? 's' : ''} from skills-lock.json: ${failedSkills.map((name) => pc.cyan(name)).join(', ')}`
    );
    process.exitCode = 1;
  }
}

/**
 * Give already installed skills the agent links they lack: a symlink to the
 * canonical copy, or a copy when the entry was installed with `--copy`. Agent
 * dirs that already hold the skill are left as they are.
 */
async function linkInstalledSkills(
  skillNames: string[],
  lock: Awaited<ReturnType<typeof readLocalLock>>,
  targetAgents: AgentType[],
  cwd: string,
  frozen: boolean
): Promise<void> {
  for (const name of skillNames) {
    const path = getCanonicalPath(name, { cwd });
    const mode = lock.skills[name]?.installMode === 'copy' ? 'copy' : 'symlink';
    const targets = buildInstallTargets(targetAgents, (lock.skills[name]?.subagents ?? ['']).map(s => s || undefined));
    for (const { agent, subagent } of targets) {
      if (existsSync(getInstallPath(name, agent, { cwd, eveSubagent: subagent }))) continue;
      const result = await installSkillForAgent({ name, description: '', path }, agent, {
        cwd,
        eveSubagent: subagent,
        mode,
        createMissingAgentRoot: true,
      });
      const entry = lock.skills[name];
      if (agent === 'eve' && !frozen && result.success && !result.skipped && entry && !entry.eveHash) {
        try {
          const expected = await expectedEveHash(path, entry.computedHash);
          if (expected && expected !== entry.computedHash && expected === await computeSkillFolderHash(result.path)) {
            await recordEveRelink(name, entry, expected, cwd);
            entry.eveHash = expected;
          }
        } catch {
          p.log.error('Could not verify or record the Eve relink. Check the project lock before retrying.');
          process.exitCode = 1;
        }
      }
      if (!result.success) {
        p.log.error(
          `Failed to link ${pc.cyan(name)} to ${agents[agent].displayName}: ${result.error}`
        );
        process.exitCode = 1;
      }
    }
  }
}
