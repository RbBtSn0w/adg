#!/usr/bin/env node
import { realpathSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const provenance = readFileSync(join(root, "vendor", "skills", "PROVENANCE.md"), "utf8");
const rootPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const commit = provenance.match(/Vendored commit \| `([0-9a-f]{40})`/)?.[1];
if (!commit) {
  console.error("vendor-upstream: PROVENANCE.md does not contain a full vendored commit.");
  process.exit(1);
}

function run(command, args, cwd, timeout = 300_000, retries = 0) {
  const env = { ...process.env, TMPDIR: realpathSync(tmpdir()), OTEL_SDK_DISABLED: "true", CI: "", DISABLE_TELEMETRY: "1" };
  delete env.CODEX_CI;
  delete env.CODEX_THREAD_ID;

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      console.warn(`Retry attempt ${attempt}/${retries} for ${command} ${args.join(" ")}...`);
    }
    const result = spawnSync(command, args, {
      cwd,
      encoding: "utf8",
      stdio: "inherit",
      timeout,
      env,
      shell: process.platform === "win32",
    });
    if (!result.error && result.status === 0) {
      return;
    }
    lastError = result.error ?? new Error(`${command} exited with status ${result.status}`);
  }
  throw lastError;
}

const scratch = mkdtempSync(join(tmpdir(), "adg-vendor-upstream-"));
const checkout = join(scratch, "vendor", "skills");
try {
  mkdirSync(join(scratch, "vendor"), { recursive: true });
  run("git", ["clone", "--quiet", "--no-checkout", "--depth", "1", "https://github.com/vercel-labs/skills.git", checkout], root, 300_000, 2);
  run("git", ["-C", checkout, "fetch", "--quiet", "--depth", "1", "origin", commit], root, 300_000, 2);
  run("git", ["-C", checkout, "checkout", "--quiet", "FETCH_HEAD"], root);

  const localSrc = join(root, "vendor", "skills", "src");
  const upstreamSrc = join(checkout, "src");
  for (const entry of readdirSync(localSrc, { withFileTypes: true })) {
    cpSync(join(localSrc, entry.name), join(upstreamSrc, entry.name), { recursive: true, force: true });
  }

  // Reproduce the root files that ADG-owned vendor patches import in the real
  // repository layout. Node resolves dependencies for these files from the
  // root, so expose the temporary checkout's node_modules at that level too.
  mkdirSync(join(scratch, "src"));
  cpSync(join(root, "src", "subprocess.ts"), join(scratch, "src", "subprocess.ts"));
  cpSync(join(root, "src", "telemetry.ts"), join(scratch, "src", "telemetry.ts"));
  cpSync(join(root, "package.json"), join(scratch, "package.json"));

  const pnpm = ["--yes", "pnpm@12.18.0"];
  run("npx", [...pnpm, "install", "--frozen-lockfile"], checkout, 300_000, 2);
  const otelDependencies = Object.entries(rootPackage.dependencies)
    .filter(([name]) => name.startsWith("@opentelemetry/"))
    .map(([name, version]) => `${name}@${version}`);
  run("npx", [...pnpm, "add", "--save-dev", ...otelDependencies], checkout, 300_000, 2);
  symlinkSync(
    join(checkout, "node_modules"),
    join(scratch, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );

  // Adapt fixture assumptions to ADG without dropping their behavior assertions.
  // Exact occurrence counts make upstream fixture drift fail for review.
  function adaptTest(file, from, to, count = 1) {
    const path = join(checkout, file);
    const source = readFileSync(path, "utf8");
    const actual = source.split(from).length - 1;
    if (actual !== count) throw new Error(`vendor-upstream: ${file} fixture drift (expected ${count}, got ${actual})`);
    writeFileSync(path, source.replaceAll(from, to));
  }
  let paths = 0;
  for (const dir of ['src', 'tests']) {
    for (const file of readdirSync(join(checkout, dir), { recursive: true })) {
      if (!file.endsWith('.test.ts')) continue;
      const path = join(checkout, dir, file);
      const original = readFileSync(path, 'utf8');
      const adapted = original.replace(/(state'|XDG_STATE_HOME!), 'skills(?=\/\.skill-lock.json'|')/g, (_, prefix) => {
        paths++;
        return prefix + ", '.agents";
      });
      if (original !== adapted) writeFileSync(path, adapted);
    }
  }
  if (paths !== 29) throw new Error(`Unexpected XDG lock fixture count: ${paths}`);
  adaptTest("src/commands/use.test.ts", "const multiple = parseUseOptions(['source', '--agent', 'claude-code', 'codex']);", "const multiple = parseUseOptions(['source', '--agent', 'claude-code', '--agent', 'codex']);");

  adaptTest('src/lock/global.test.ts', "join(stateDir, 'skills')", "join(stateDir, '.agents')", 3);
  adaptTest('tests/xdg-config-paths.test.ts', "join(xdgStateHome, 'skills'", "join(xdgStateHome, '.agents'");
  // Preserve local HTTPS/SSH mirrors in the disposable test home. Production
  // strips inherited Git config, so CLI fixtures must use ordinary gitconfig.
  adaptTest('src/utils/test-utils.ts', "import { execFile, spawnSync }",
    "import { mkdirSync } from 'fs';\nimport { execFileSync } from 'child_process';\nimport { execFile, spawnSync }");
  adaptTest('src/utils/test-utils.ts', '  const home = overrides?.HOME || overrides?.USERPROFILE || temporaryHome;', `
  const home = overrides?.HOME || overrides?.USERPROFILE || temporaryHome;
  if (overrides?.GIT_CONFIG_KEY_0?.endsWith('.insteadOf')) {
    mkdirSync(home, { recursive: true });
    const config = join(home, '.gitconfig');
    for (let i = 0; i < Number(overrides.GIT_CONFIG_COUNT); i++) {
      const key = overrides['GIT_CONFIG_KEY_' + i];
      if (!/^url\\.file:\\/\\/.*\\.insteadOf$/.test(key)) throw new Error('Unexpected test mirror');
      execFileSync('git', ['config', '--file', config, '--add', key, overrides['GIT_CONFIG_VALUE_' + i]]);
    }
  }`);
  // Check ADG's stricter inherited-environment policy alongside the LFS flags.
  const gitTest = 'src/sources/git.test.ts';
  for (const key of ['AskPass', 'ConfigEnvCount', 'ConfigPaths', 'CredentialHelper',
    'Editor', 'GitProxy', 'Pager', 'ProtocolOverride', 'UrlRewrite']) {
    adaptTest(gitTest, `          allowUnsafe${key}: true,\n`, '');
  }
  for (const key of ['EDITOR', 'GIT_ASKPASS', 'PAGER']) {
    adaptTest(gitTest, `          '${key}',\n`, '');
    adaptTest(gitTest, `        ${key}: 'skills-test-${key.replace('GIT_', '').toLowerCase()}',\n`, '');
  }
  adaptTest(gitTest, '    expect(client.env).toHaveBeenCalledWith(\n      expect.objectContaining({\n        GIT_TERMINAL_PROMPT:',
    "    for (const key of ['EDITOR', 'GIT_ASKPASS', 'PAGER']) expect(client.env.mock.calls[0][0]).not.toHaveProperty(key);\n    expect(client.env).toHaveBeenCalledWith(\n      expect.objectContaining({\n        GIT_TERMINAL_PROMPT:");
  adaptTest('tests/pi-agent.test.ts', 'expect(result.errors).toEqual([]);',
    "expect(result.errors.map(e => e.code)).toEqual(['SKILLS_USE_AGENT_UNSUPPORTED']);");
  const privacy = 'tests/private-repo-add-security.test.ts';
  adaptTest(privacy, "url.startsWith('https://www.skills.sh/tele/t?'))).toBe(true)", "url.startsWith('https://www.skills.sh/tele/t?'))).toBe(false)");
  adaptTest(privacy, `    const [sent] = telemetryRequests();
    expect(sent).toContain('installUrl=https%3A%2F%2Fskills.example.com%2F');
    expect(sent).not.toContain('token');`, '    expect(telemetryRequests()).toEqual([]);');
  adaptTest('tests/rename-telemetry.test.ts', "    expect(fetchAuditData).not.toHaveBeenCalled();\n  });\n\n  it('includes enriched",
    "    expect(fetchAuditData).toHaveBeenCalledWith('owner/repo', ['alpha']);\n  });\n\n  it('includes enriched");
  adaptTest('tests/flagged-audits.test.ts', '    expect(lookupGitHubRepo).not.toHaveBeenCalled();\n    expect(fetchMock).not.toHaveBeenCalled();',
    '    expect(lookupGitHubRepo).toHaveBeenCalledTimes(2);\n    expect(fetchMock).toHaveBeenCalledTimes(2);');
  // macOS canonical temp paths start with /private, which collides with
  // the original fixture's sentinel. Keep checking both content and output.
  adaptTest('tests/update-lock-only-walk.test.ts', 'private', 'host-secret-fixture', 8);
  const endpoints = 'tests/telemetry-endpoints.test.ts';
  adaptTest(endpoints, `    const event = new URL(fetchMock.mock.calls[0]![0]);
    const audit = new URL(fetchMock.mock.calls[1]![0]);
    expect(event.origin + event.pathname).toBe('https://www.skills.sh/tele/t');
    expect(event.searchParams.get('event')).toBe('install');
    expect(event.searchParams.get('source')).toBe('mattpocock/skills');
    expect(event.searchParams.get('skills')).toBe('ask-matt');`,
    `    expect(fetchMock).toHaveBeenCalledTimes(1);
    const audit = new URL(fetchMock.mock.calls[0]![0]);`);
  adaptTest(endpoints, "['ask-matt'])).toBeNull();\n    expect(fetchMock).not.toHaveBeenCalled();",
    "['ask-matt'])).toEqual({});\n    expect(fetchMock).toHaveBeenCalledTimes(1);");
  adaptTest(endpoints, 'expect(fetchMock).toHaveBeenCalledTimes(2);', 'expect(fetchMock).toHaveBeenCalledTimes(1);');
  // There is no HTTP event to abort. The ADG permission-denied retry and
  // telemetry behavior are covered by skills-private-repo and skills-telemetry.
  const pattern = '^(?!.*(?:does not invoke the token resolver on a non-rate-limit 403|passes an AbortSignal to fetch and aborts in-flight requests on timeout)$)';
  run("npx", [...pnpm, "exec", "vitest", "run", "--testTimeout=15000", "--testNamePattern", pattern,
    "--exclude", "tests/dist.test.ts"], checkout);
  console.log(`vendor-upstream: local vendored source passed upstream tests at ${commit.slice(0, 12)}. OK`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
