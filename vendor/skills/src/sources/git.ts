import { observeCommand } from '../utils/process.ts';
import { simpleGit } from 'simple-git';
import { join, normalize, resolve, sep } from 'path';
import { mkdtemp, mkdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { diagnostics } from '../diagnostics.ts';
import { isGitHubHost } from './github-host.ts';
import { markClone, unmarkClone } from './clone-marker.ts';

const DEFAULT_CLONE_TIMEOUT_MS = 300_000; // 5 minutes
const NETWORK_GIT_PROTOCOLS = 'https:http:ssh:git';
// Top-level clones keep `file` so explicit local sources and user Git config
// (e.g. `url.<base>.insteadOf` pointing at a local mirror) keep working.
// Submodules get it only on explicit caller opt-in and `gh` never does: an
// untrusted repository must not be able to clone local repositories through
// `.gitmodules`.
const TOP_LEVEL_GIT_PROTOCOLS = `${NETWORK_GIT_PROTOCOLS}:file`;
const CLONE_TIMEOUT_MS = (() => {
  const raw = process.env.SKILLS_CLONE_TIMEOUT_MS;
  if (!raw) return DEFAULT_CLONE_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CLONE_TIMEOUT_MS;
})();
const execute = promisify(execFile);
function execFileAsync(
  command: 'git' | 'gh',
  args: string[],
  options: { timeout: number; env: NodeJS.ProcessEnv; encoding?: 'utf8' }
) {
  return observeCommand(command, (started) => {
    const task = execute(command, args, { ...options, encoding: 'utf8' });
    started(task.child?.pid);
    return task;
  });
}

/**
 * Whether a ref is a full 40-character Git commit SHA.
 *
 * Used only to decide whether the commit-SHA fetch fallback is worth attempting
 * after a `--branch` clone fails. The fetch-by-SHA protocol requires the full
 * 40-char SHA; abbreviated SHAs are rejected by the server, so they are not
 * matched here. Branch and tag detection is never inferred from the string:
 * `--branch` is always tried first, so any real branch or tag (including a
 * hex-looking name like "deadbeef" or a 40-char-hex name) resolves correctly
 * before the SHA fallback is ever considered.
 */
export function isCommitSha(ref: string): boolean {
  return /^[0-9a-f]{40}$/i.test(ref);
}

/**
 * Whether a clone or fetch error means the requested ref does not exist as a
 * branch or tag. `git clone --branch <sha>` fails this way because `--branch`
 * only accepts branch or tag names, never a bare commit SHA.
 *
 * These messages come from the git client and the server `upload-pack`, not from
 * the host, so they are identical across GitHub, GitLab, self-hosted git, and
 * `gh` (which wraps git). Verified on git 2.53. The variants cover the different
 * code paths a missing ref can surface through:
 *   - `clone --branch <ref>`            -> "Remote branch <ref> not found in upstream origin"
 *   - GitHub shorthand fetch path       -> "couldn't find remote ref <ref>"
 *   - server-side fetch by SHA rejected -> "upload-pack: not our ref <ref>"
 */
export function isMissingRefError(message: string): boolean {
  return (
    /Remote branch .* not found in upstream origin/i.test(message) ||
    /couldn't find remote ref/i.test(message) ||
    /upload-pack: not our ref/i.test(message)
  );
}

/**
 * Reject clone URLs and refs that Git could parse as options or that carry
 * control characters. Clone arguments also get a `--` separator; this check is
 * the second layer and fails early with a clear error.
 */
function assertSafeGitArg(value: string, label: 'URL' | 'ref', url: string): void {
  if (value === '' || value.startsWith('-') || /[\u0000-\u001f\u007f]/.test(value)) {
    throw diagnostics.SKILLS_GIT_CLONE_FAILED({ url, detail: `Refusing unsafe git ${label}` });
  }
}

/**
 * Clone a repository pinned to a specific commit SHA.
 *
 * `git clone --branch` cannot target a bare SHA, and a `--depth 1` clone does
 * not contain arbitrary commits. Instead, init an empty repo and fetch only the
 * requested commit, then check it out. This requires the server to allow
 * fetching reachable commits by SHA (`uploadpack.allowReachableSHA1InWant`),
 * which GitHub and GitLab.com both enable. If the server rejects it, the caller
 * falls back to the standard error handling.
 */
async function cloneAtSha(
  url: string,
  sha: string,
  tempDir: string,
  extraEnv?: NodeJS.ProcessEnv
): Promise<void> {
  assertSafeGitArg(url, 'URL', url);
  if (!isCommitSha(sha)) {
    throw diagnostics.SKILLS_GIT_CLONE_FAILED({ url, detail: 'Refusing unsafe git ref' });
  }
  const git = createGitClient({ ...extraEnv, GIT_ALLOW_PROTOCOL: TOP_LEVEL_GIT_PROTOCOLS });
  await git.cwd(tempDir);
  await observeCommand('git', () => git.init());
  // `--` keeps the URL from being read as an option; `addRemote` cannot add it.
  await observeCommand('git', () => git.raw(['remote', 'add', '--', 'origin', url]));
  await observeCommand('git', () => git.fetch(['--depth', '1', 'origin', sha]));
  await observeCommand('git', () => git.checkout('FETCH_HEAD'));
}

interface GitHubRepoInfo {
  owner: string;
  repo: string;
  slug: string;
  sshUrl: string;
}

/** GitHub owners cannot start with `-`, and repo names cannot be `.` or `..`. */
function isSafeGitHubName(owner: string, repo: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) && /^(?!\.\.?$)[A-Za-z0-9._-]+$/.test(repo);
}

export function parseGitHubRepoUrl(url: string): GitHubRepoInfo | null {
  const sshMatch = url.match(/^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (sshMatch && isGitHubHost(sshMatch[1]!)) {
    const host = sshMatch[1]!;
    const owner = sshMatch[2]!;
    const repo = sshMatch[3]!;
    if (!isSafeGitHubName(owner, repo)) return null;
    return {
      owner,
      repo,
      slug: `${owner}/${repo}`,
      sshUrl: `git@${host}:${owner}/${repo}.git`,
    };
  }

  try {
    const parsed = new URL(url);
    if (!isGitHubHost(parsed.host)) return null;

    const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
    if (!match) return null;

    const owner = match[1]!;
    const repo = match[2]!;
    if (!isSafeGitHubName(owner, repo)) return null;
    return {
      owner,
      repo,
      slug: `${owner}/${repo}`,
      sshUrl: `git@${parsed.host}:${owner}/${repo}.git`,
    };
  } catch {
    return null;
  }
}

export function isGitHubHttpsCloneUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && isGitHubHost(parsed.host);
  } catch {
    return false;
  }
}

export function isGitHubSsoAuthError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('saml sso') ||
    lower.includes('enforced sso') ||
    lower.includes('enabled or enforced saml') ||
    lower.includes('re-authorize the oauth application')
  );
}

function isAuthFailure(message: string): boolean {
  return (
    message.includes('Authentication failed') ||
    message.includes('could not read Username') ||
    message.includes('Permission denied') ||
    message.includes('Repository not found') ||
    message.includes('requested URL returned error: 403') ||
    isGitHubSsoAuthError(message)
  );
}

const UNSAFE_INHERITED_GIT_ENV_KEYS = [
  'EDITOR',
  'GIT_ASKPASS',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_SYSTEM',
  'GIT_EDITOR',
  'GIT_EXEC_PATH',
  'GIT_EXTERNAL_DIFF',
  'GIT_PAGER',
  'GIT_PROXY_COMMAND',
  'GIT_SEQUENCE_EDITOR',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_TEMPLATE_DIR',
  'PAGER',
  'PREFIX',
  'SSH_ASKPASS',
] as const;
const UNSAFE_INHERITED_GIT_ENV_KEY_SET = new Set(
  UNSAFE_INHERITED_GIT_ENV_KEYS.map((key) => key.toUpperCase())
);

function createGitEnvironment(extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // ADG patch: hosts such as VS Code inject executable Git helpers (notably
  // GIT_ASKPASS) even when the user has no GitHub account configured.
  // simple-git correctly rejects those inherited hooks as unsafe, but that
  // rejection happened before anonymous public-repository clones could run.
  // Clone from a sanitized copy of the parent environment instead. Normal
  // credential helpers, proxy settings, certificates, and SSH_AUTH_SOCK remain
  // available; only environment entries that can execute or redirect Git are
  // removed. Explicit ADG-controlled overrides are applied afterwards.
  const gitEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(gitEnv)) {
    if (
      /^GIT_CONFIG_(KEY|VALUE)_/i.test(key) ||
      UNSAFE_INHERITED_GIT_ENV_KEY_SET.has(key.toUpperCase())
    ) {
      delete gitEnv[key];
    }
  }

  return {
    ...gitEnv,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: NETWORK_GIT_PROTOCOLS,
    // When git-lfs IS installed, tell it not to download LFS content during
    // checkout. See #952 for context and empirical impact.
    GIT_LFS_SKIP_SMUDGE: '1',
    ...extraEnv,
  };
}

function createGitClient(extraEnv?: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = {
    ...createGitEnvironment(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: NETWORK_GIT_PROTOCOLS,
    // When git-lfs IS installed, tell it not to download LFS content
    // during checkout. See #952 for context and empirical impact.
    GIT_LFS_SKIP_SMUDGE: '1',
    // isMissingRefError and isAuthFailure match git's English messages. A
    // translated git (e.g. LANG=de_DE.UTF-8) would skip the commit-SHA and
    // auth fallbacks, so force untranslated output. LC_ALL=C also overrides
    // LANGUAGE and LC_MESSAGES. See #2505.
    LC_ALL: 'C',
    ...extraEnv,
  };

  const git = simpleGit({
    timeout: { block: CLONE_TIMEOUT_MS },
    // When git-lfs is NOT installed, GIT_LFS_SKIP_SMUDGE has no effect —
    // git sees `filter=lfs` in .gitattributes, tries to run
    // `git-lfs filter-process`, and aborts the checkout with:
    //   git-lfs filter-process: git-lfs: command not found
    //   fatal: the remote end hung up unexpectedly
    //   warning: Clone succeeded, but checkout failed.
    // Overriding filter.lfs.* at the command level disables the filter
    // entirely for this clone, so checkout succeeds regardless of whether
    // git-lfs is installed. LFS-tracked files are left as ~130-byte
    // pointer files, which the skills installer doesn't read anyway
    // (skills are plain text — HTML/MD/JSON — never LFS-tracked).
    //
    // Reported downstream: heygen-com/hyperframes#407.
    //
    // Windows checks a path against MAX_PATH (260 chars) unless long paths are
    // enabled. Git opts in per-invocation with core.longpaths, and the option
    // has to reach every command that writes the working tree: CLONE checks
    // out in-process, while the commit-SHA fallback checks out FETCH_HEAD in a
    // separate invocation. Setting it here covers both because simple-git
    // prefixes every command with the instance config.
    //
    // Reported downstream: vercel-labs/skills#2613.
    config: [
      'filter.lfs.required=false',
      'filter.lfs.smudge=',
      'filter.lfs.clean=',
      'filter.lfs.process=',
      'core.longpaths=true',
    ],
    // Only the fixed LFS overrides and BatchMode fallback need exceptions.
    allowConfig: [
      'filter.lfs.required',
      'filter.lfs.smudge',
      'filter.lfs.clean',
      'filter.lfs.process',
      'core.longpaths',
    ],
    allowEnvironment: [
      'GIT_TERMINAL_PROMPT',
      'GIT_ALLOW_PROTOCOL',
      'GIT_LFS_SKIP_SMUDGE',
      'GIT_SSH_COMMAND',
      'GIT_CONFIG_NOSYSTEM',
    ],
    unsafe: {
      allowUnsafeFilter: true,
      allowUnsafeSshCommand: true,
    },
  });

  git.env(env);

  return git;
}

async function resetTempDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  await mkdir(dir, { recursive: true });
}

/**
 * Whether the caller's own environment opts in to `file:` transport with
 * `protocol.file.allow=always` (via GIT_CONFIG_COUNT/KEY/VALUE or
 * GIT_CONFIG_PARAMETERS). Only that exact opt-in counts.
 */
function hasExplicitFileProtocolOptIn(env: NodeJS.ProcessEnv): boolean {
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10);
  if (Number.isFinite(count)) {
    for (let i = 0; i < Math.min(count, 1000); i++) {
      if (
        env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase() === 'protocol.file.allow' &&
        env[`GIT_CONFIG_VALUE_${i}`]?.toLowerCase() === 'always'
      ) {
        return true;
      }
    }
  }
  return /(?:^|')protocol\.file\.allow=always(?:'|$)/i.test(env.GIT_CONFIG_PARAMETERS ?? '');
}

async function initializeSubmodules(repoDir: string, extraEnv?: NodeJS.ProcessEnv): Promise<void> {
  try {
    // An untrusted repository's .gitmodules must not clone local repositories,
    // so `file` is allowed only when the caller explicitly opted in with
    // `protocol.file.allow=always`. Other transports (ext, fd) stay blocked.
    const allowFile = hasExplicitFileProtocolOptIn({ ...process.env, ...extraEnv });
    const git = createGitClient({
      ...extraEnv,
      GIT_ALLOW_PROTOCOL: allowFile ? TOP_LEVEL_GIT_PROTOCOLS : NETWORK_GIT_PROTOCOLS,
    });
    await git.cwd(repoDir);
    await observeCommand('git', () =>
      git.submoduleUpdate(['--init', '--recursive', '--depth', '1'])
    );
  } catch {
    console.warn(
      'Warning: failed to initialize Git submodules; installed skills may be incomplete.'
    );
  }
}

async function tryGhClone(repo: GitHubRepoInfo, tempDir: string, ref?: string): Promise<boolean> {
  let cloneTarget = repo.slug;
  const host = repo.sshUrl.match(/^git@([^:]+):/)?.[1] || 'github.com';

  try {
    const { stdout, stderr } = await execFileAsync('gh', ['auth', 'status', '-h', host], {
      timeout: 5000,
      env: { ...createGitEnvironment(), GIT_TERMINAL_PROMPT: '0' },
    });
    const statusOutput = `${stdout}${stderr}`;
    if (/Git operations protocol:\s+ssh/i.test(statusOutput)) {
      cloneTarget = repo.sshUrl;
    }
  } catch {
    return false;
  }

  const gitFlags = ref ? ['--depth=1', '--branch', ref] : ['--depth=1'];
  await execFileAsync('gh', ['repo', 'clone', cloneTarget, tempDir, '--', ...gitFlags], {
    timeout: CLONE_TIMEOUT_MS,
    env: {
      ...createGitEnvironment(),
      GH_HOST: host,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: NETWORK_GIT_PROTOCOLS,
    },
  });
  return true;
}

function authError(url: string, repo: GitHubRepoInfo | null, message: string, cause: unknown) {
  const host = repo?.sshUrl.match(/^git@([^:]+):/)?.[1] || 'github.com';
  if (repo && isGitHubSsoAuthError(message)) {
    return diagnostics.SKILLS_GIT_SAML_SSO_BLOCKED({ url, sshUrl: repo.sshUrl, host, cause });
  }
  return diagnostics.SKILLS_GIT_AUTH_FAILED({ url, sshUrl: repo?.sshUrl, host, cause });
}

export async function cloneRepo(url: string, ref?: string): Promise<string> {
  const tempDir = await cloneIntoTempDir(url, ref);
  await markClone(tempDir);
  return tempDir;
}

async function cloneIntoTempDir(url: string, ref?: string): Promise<string> {
  if (/^ext::/i.test(url)) {
    throw diagnostics.SKILLS_UNSUPPORTED_GIT_TRANSPORT({ transport: 'ext' });
  }

  assertSafeGitArg(url, 'URL', url);
  if (ref !== undefined) assertSafeGitArg(ref, 'ref', url);

  const tempDir = await mkdtemp(join(tmpdir(), 'skills-'));
  // The trailing `--` ends options so the URL is never parsed as one.
  const cloneOptions = ref ? ['--depth', '1', '--branch', ref, '--'] : ['--depth', '1', '--'];
  const refCanBeSha = !!ref && isCommitSha(ref);
  const repo = parseGitHubRepoUrl(url);

  try {
    await observeCommand('git', () =>
      createGitClient({ GIT_ALLOW_PROTOCOL: TOP_LEVEL_GIT_PROTOCOLS }).clone(
        url,
        tempDir,
        cloneOptions
      )
    );
    await initializeSubmodules(tempDir);
    return tempDir;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // `--branch` cannot target a bare commit SHA. If the ref is a full SHA and
    // the clone failed because the ref was not a branch or tag, retry by
    // fetching the commit directly. This runs only after `--branch` fails, so a
    // real branch or tag (any name) is always resolved first.
    if (refCanBeSha && isMissingRefError(errorMessage)) {
      try {
        await resetTempDir(tempDir);
        await cloneAtSha(url, ref!, tempDir);
        await initializeSubmodules(tempDir);
        return tempDir;
      } catch {
        // Fall through to the standard error handling below.
      }
    }

    const isTimeout = errorMessage.includes('block timeout') || errorMessage.includes('timed out');
    const isAuthError = isAuthFailure(errorMessage);

    if (isTimeout) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      throw diagnostics.SKILLS_GIT_CLONE_TIMEOUT({
        seconds: Math.round(CLONE_TIMEOUT_MS / 1000),
        cause: error,
      });
    }

    if (isAuthError && repo && isGitHubHttpsCloneUrl(url)) {
      try {
        await resetTempDir(tempDir);
        if (await tryGhClone(repo, tempDir, ref)) {
          await initializeSubmodules(tempDir);
          return tempDir;
        }
      } catch {
        // Fall through to SSH retry.
      }

      try {
        await resetTempDir(tempDir);
        const sshEnv = {
          GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
        };
        try {
          await observeCommand('git', () =>
            createGitClient(sshEnv).clone(repo.sshUrl, tempDir, cloneOptions)
          );
          await initializeSubmodules(tempDir, sshEnv);
        } catch (sshError) {
          const sshMessage = sshError instanceof Error ? sshError.message : String(sshError);
          if (refCanBeSha && isMissingRefError(sshMessage)) {
            await resetTempDir(tempDir);
            await cloneAtSha(repo.sshUrl, ref!, tempDir, sshEnv);
            await initializeSubmodules(tempDir, sshEnv);
          } else {
            throw sshError;
          }
        }
        return tempDir;
      } catch {
        // Fall through to the targeted auth error below.
      }
    }

    await rm(tempDir, { recursive: true, force: true }).catch(() => {});

    if (isAuthError) {
      throw authError(url, repo, errorMessage, error);
    }

    throw diagnostics.SKILLS_GIT_CLONE_FAILED({ url, detail: errorMessage, cause: error });
  }
}

/**
 * Resolve the Git tree object for a locked skill path in a cloned repository.
 * This matches the folder SHA returned by GitHub's Trees API.
 */
export async function getGitTreeHash(repoDir: string, skillPath: string): Promise<string | null> {
  const normalizedPath = skillPath.replace(/\\/g, '/');
  const segments = normalizedPath.split('/');
  segments.pop();
  const folderPath = segments.join('/');
  return revParse(repoDir, folderPath ? `HEAD:${folderPath}` : 'HEAD^{tree}');
}

/** The commit checked out in a cloned repository, or null when it cannot be read. */
export function getHeadCommit(repoDir: string): Promise<string | null> {
  return revParse(repoDir, 'HEAD^{commit}');
}

/** A worktree can be incomplete, so verify absence against its Git tree. */
export async function isGitPathMissing(repoDir: string, path: string): Promise<boolean> {
  const parts = path.split('/');
  const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        '-C',
        repoDir,
        '--literal-pathspecs',
        'ls-tree',
        '-z',
        '--full-tree',
        'HEAD',
        '--',
        ...prefixes,
      ],
      {
        encoding: 'utf8',
        timeout: CLONE_TIMEOUT_MS,
        env: { ...createGitEnvironment(), GIT_OPTIONAL_LOCKS: '0' },
      }
    );
    return !stdout.split('\0').some((entry) => {
      const entryPath = entry.slice(entry.indexOf('\t') + 1);
      return (
        entryPath === path ||
        ((entry.startsWith('160000 ') || entry.startsWith('120000 ')) &&
          path.startsWith(`${entryPath}/`))
      );
    });
  } catch {
    return false;
  }
}

async function revParse(repoDir: string, revision: string): Promise<string | null> {
  try {
    const stdout = await observeCommand(
      'git',
      (started) =>
        new Promise<string>((resolve, reject) => {
          const child = execFile(
            'git',
            ['-C', repoDir, 'rev-parse', '--verify', '--end-of-options', revision],
            {
              encoding: 'utf8',
              timeout: CLONE_TIMEOUT_MS,
              env: { ...createGitEnvironment(), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
            },
            (error, output) => {
              if (error) reject(error);
              else resolve(output);
            }
          );
          started(child?.pid);
        })
    );
    const hash = stdout.trim();
    return /^[0-9a-f]{40}$/i.test(hash) ? hash.toLowerCase() : null;
  } catch {
    return null;
  }
}

export async function cleanupTempDir(dir: string): Promise<void> {
  // Validate that the directory path is within tmpdir to prevent deletion of arbitrary paths
  const normalizedDir = normalize(resolve(dir));
  const normalizedTmpDir = normalize(resolve(tmpdir()));

  if (!normalizedDir.startsWith(normalizedTmpDir + sep) && normalizedDir !== normalizedTmpDir) {
    throw diagnostics.SKILLS_CLEANUP_OUTSIDE_TEMP_DIR();
  }

  await unmarkClone(dir);
  await rm(dir, { recursive: true, force: true });
}
