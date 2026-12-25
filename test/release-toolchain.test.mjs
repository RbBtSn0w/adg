import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import test from 'node:test';
import { parse } from 'yaml';
import { checkLockedRuntime } from '../scripts/check-release-toolchain.mjs';
import { evaluateToolchainPins } from '../scripts/check-release-toolchain-updates.mjs';

const installed = { version: '26.0.1', engines: { node: '>=26.13' } };
const fixture = { nodePin: '26.13.1', node: '26.13.1', npmPin: '12.2.2', npm: '12.2.2',
  lock: { packages: { 'node_modules/semantic-release': installed } }, installed };
test('release Node, npm, version and engine must agree with exact checked-in metadata', () => {
  assert.equal(checkLockedRuntime(fixture), installed);
  for (const [delta, expected] of [
    [{ nodePin: '26' }, /exact version/],
    [{ npmPin: '^12.2.2' }, /exact version/],
    [{ node: '24.22.3' }, /26.0.1 requires Node >=26.13; found Node 24.22.3/],
    [{ npm: '12.2.1' }, /npm pin drift/],
    [{ lock: {} }, /missing from package-lock/],
    [{ lock: { packages: { 'node_modules/semantic-release': { version: '26.0.1' } } } }, /Node requirement is missing/],
    [{ installed: { ...installed, version: '25.0.9' } }, /CLI lock drift/],
    [{ installed: { ...installed, engines: { node: '>=24' } } }, /engine metadata drift/],
  ]) assert.throws(() => checkLockedRuntime({ ...fixture, ...delta }), expected);
});

test('read-only gate and stable workflow use the same install action without skipping relevant PRs', () => {
  const read = name => parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
  const ci = read('ci');
  const gate = ci.jobs['release-toolchain'];
  assert.equal(gate.name, 'Release toolchain');
  assert.equal(gate.if, undefined);
  assert.deepEqual(gate.permissions, { contents: 'read' });
  assert.equal(gate.steps[0].with['persist-credentials'], false);
  assert.equal(ci.on.pull_request.paths, undefined);
  assert.deepEqual(ci.on.merge_group.types, ['checks_requested']);
  const shared = './.github/actions/release-toolchain';
  for (const job of [gate, ...['verify', 'release', 'recover'].map(name => read('release').jobs[name])]) {
    assert.equal(job.steps.filter(step => step.uses === shared).length, 1);
  }
});

test('release toolchain entrypoints emit bounded INTERNAL and CLIENT success/failure spans', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'toolchain-span-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pathMarker = 'private-fixture-directory';
  const secret = 'private-fixture-secret';
  const bin = join(cwd, pathMarker);
  mkdirSync(bin);
  const report = join(cwd, 'spans.json');
  const bootstrap = join(cwd, 'capture.cjs');
  const pin = readFileSync(new URL('../.github/actions/release-toolchain/node-version', import.meta.url), 'utf8').trim();
  writeFileSync(bootstrap, `
const req = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});
const {NodeTracerProvider} = req('@opentelemetry/sdk-trace-node');
const {InMemorySpanExporter, SimpleSpanProcessor} = req('@opentelemetry/sdk-trace-base');
const exporter = new InMemorySpanExporter();
new NodeTracerProvider({spanProcessors: [new SimpleSpanProcessor(exporter)]}).register();
// Simulate the configured Node pin for this telemetry test; named CI boots the real pin.
Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(pin)} });
if (process.env.SMOKE_EXECUTABLE) process.execPath = process.env.SMOKE_EXECUTABLE;
process.once('beforeExit', () => {
  const spans = exporter.getFinishedSpans().map(({name, kind, attributes, status, events, parentSpanContext}) =>
    ({name, kind, attributes, status, events, parentSpanId: parentSpanContext?.spanId}));
  require('node:fs').writeFileSync(${JSON.stringify(report)}, JSON.stringify(spans));
});
`);
  const npmPin = readFileSync(new URL('../.github/actions/release-toolchain/npm-version', import.meta.url), 'utf8').trim();
  const stub = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('npm', `printf '%s\\n' '${npmPin}'`);
  stub('npx', `if [ -n "$FAIL_LAUNCHER" ]; then echo '${secret}' >&2; exit 7; fi`);
  stub('git', `echo '${secret}' >&2; exit 9`);
  const capture = (script, extras = {}) => {
    rmSync(report, { force: true });
    const env = {
      ...process.env, ...extras, OTEL_SDK_DISABLED: 'true', PATH: bin + delimiter + process.env.PATH,
      // Ambient telemetry sampling must not override the local in-memory provider.
      OTEL_TRACES_SAMPLER: 'always_on',
    };
    const result = spawnSync(process.execPath, ['--require', bootstrap, resolve('scripts', script), secret], {
      cwd, env, encoding: 'utf8', timeout: 30_000,
    });
    const evidence = readFileSync(report, 'utf8');
    assert.doesNotMatch(evidence, new RegExp(`${secret}|${pathMarker}|process\\.command_args|process\\.executable\\.path`));
    const spans = JSON.parse(evidence);
    assert.ok(spans.filter(span => span.kind === SpanKind.CLIENT).every(span => span.parentSpanId), 'caller spans must be children');
    return { result, spans };
  };
  const assertSpan = (span, name, kind, code, error) => {
    assert.equal(span?.name, name);
    assert.equal(span.kind, kind);
    assert.equal(span.attributes['process.executable.name'], name);
    assert.equal(span.attributes['process.exit.code'], code);
    assert.equal(span.attributes['error.type'], error);
    if (error) assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.deepEqual(span.events, []);
  };
  const check = capture('check-release-toolchain.mjs', { FAIL_LAUNCHER: '1' });
  assert.equal(check.result.status, 1, check.result.stderr);
  assert.match(check.result.stderr, new RegExp(secret), 'diagnostic remains available outside telemetry');
  assertSpan(check.spans.find(s => s.kind === SpanKind.INTERNAL), 'adg-release-toolchain-check', SpanKind.INTERNAL, 1, 'ReleaseToolchainError');
  assertSpan(check.spans.find(s => s.name === 'npm'), 'npm', SpanKind.CLIENT, 0, undefined);
  assertSpan(check.spans.find(s => s.name === 'npx'), 'npx', SpanKind.CLIENT, 7, 'EXIT_CODE_7');

  const smoke = capture('smoke-release-toolchain.mjs');
  assert.equal(smoke.result.status, 1, smoke.result.stderr);
  assertSpan(smoke.spans.find(s => s.kind === SpanKind.INTERNAL), 'adg-release-toolchain-smoke', SpanKind.INTERNAL, 1, 'ReleaseToolchainError');
  assertSpan(smoke.spans.find(s => s.name === 'git'), 'git', SpanKind.CLIENT, 9, 'EXIT_CODE_9');

  stub('git', "printf '%s\\n' 'synthetic-sha'");
  const ok = capture('check-release-toolchain.mjs');
  assert.equal(ok.result.status, 0, ok.result.stderr);
  assertSpan(ok.spans.find(s => s.kind === SpanKind.INTERNAL), 'adg-release-toolchain-check', SpanKind.INTERNAL, 0, undefined);
  assertSpan(ok.spans.find(s => s.name === 'git'), 'git', SpanKind.CLIENT, 0, undefined);

  rmSync(join(bin, 'git'));
  // The smoke fixture uses real Git with a synthetic release launcher here.
  // The named gate separately executes the locked launcher without stubs.
  stub('node', `case "$(git log -1 --format=%s)" in
  fix:*) echo 'The next release version is 1.0.1' ;;
  *) echo 'no relevant changes' ;;
esac`);
  const smokeOk = capture('smoke-release-toolchain.mjs', { SMOKE_EXECUTABLE: join(bin, 'node') });
  assert.equal(smokeOk.result.status, 0, smokeOk.result.stderr);
  assertSpan(smokeOk.spans.find(s => s.kind === SpanKind.INTERNAL), 'adg-release-toolchain-smoke', SpanKind.INTERNAL, 0, undefined);
  const nodeSpans = smokeOk.spans.filter(s => s.name === 'node');
  assert.equal(nodeSpans.length, 2, 'both fixtures must execute the launcher');
  for (const span of nodeSpans) assertSpan(span, 'node', SpanKind.CLIENT, 0, undefined);
});

function resolveDependencyKey(packages, fromKey, depName) {
  let base = fromKey;
  while (true) {
    const candidate = base ? `${base}/node_modules/${depName}` : `node_modules/${depName}`;
    if (Object.hasOwn(packages, candidate)) return candidate;
    const idx = base.lastIndexOf('/node_modules/');
    if (idx !== -1) {
      base = base.slice(0, idx);
    } else if (base) {
      base = '';
    } else {
      return null;
    }
  }
}

function findNestedOverrideMatches(packages, parentKeys, targetName) {
  const visited = new Set(parentKeys);
  const queue = [...parentKeys];
  const matches = new Set();

  while (queue.length > 0) {
    const current = queue.shift();
    const entry = packages[current];
    if (!entry) continue;
    const specKey = entry.link && entry.resolved ? entry.resolved : current;
    const specEntry = packages[specKey];
    if (!specEntry) continue;

    const depNames = new Set([
      ...Object.keys(specEntry.dependencies ?? {}),
      ...Object.keys(specEntry.optionalDependencies ?? {}),
      ...Object.keys(specEntry.peerDependencies ?? {}),
    ]);
    for (const depName of depNames) {
      const resolvedKey =
        resolveDependencyKey(packages, current, depName) ??
        (specKey !== current ? resolveDependencyKey(packages, specKey, depName) : null);
      if (!resolvedKey) continue;
      if (depName === targetName) matches.add(resolvedKey);
      if (!visited.has(resolvedKey)) {
        visited.add(resolvedKey);
        queue.push(resolvedKey);
      }
    }
  }
  return [...matches];
}

function assertOverridesPresent(packages, overrides, parentKeys = null, path = []) {
  const packageKeys = Object.keys(packages);
  for (const [overrideName, overrideValue] of Object.entries(overrides ?? {})) {
    if (overrideName === '.') continue;
    const overridePath = [...path, overrideName];
    const matches = parentKeys === null
      ? packageKeys.filter(
          key => key.endsWith(`/node_modules/${overrideName}`) || key === `node_modules/${overrideName}`,
        )
      : findNestedOverrideMatches(packages, parentKeys, overrideName);
    assert.ok(
      matches.length > 0,
      `package.json override ${JSON.stringify(overridePath.join(' > '))} has no matching entry in package-lock.json`,
    );
    if (overrideValue && typeof overrideValue === 'object' && !Array.isArray(overrideValue)) {
      assertOverridesPresent(packages, overrideValue, matches, overridePath);
    }
  }
}

test('package-lock.json excludes bundled npm CLI and stubs @semantic-release/npm', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const packages = lock.packages ?? {};
  const packageKeys = Object.keys(packages);
  const npmEntries = packageKeys.filter(key => /(^|\/)node_modules\/npm(\/|$)/.test(key));
  assert.deepEqual(npmEntries, [], 'package-lock.json must not re-introduce node_modules/npm');

  const srNpmEntries = packageKeys.filter(key => /(^|\/)node_modules\/@semantic-release\/npm(\/|$)/.test(key));
  assert.deepEqual(srNpmEntries, ['node_modules/@semantic-release/npm']);
  assert.deepEqual(packages['node_modules/@semantic-release/npm'], {
    resolved: 'scripts/stubs/semantic-release-npm',
    link: true,
  });
  const stubEntry = packages['scripts/stubs/semantic-release-npm'];
  assert.ok(stubEntry, 'expected scripts/stubs/semantic-release-npm entry in package-lock.json');
  assert.equal(stubEntry.dependencies, undefined, 'local @semantic-release/npm stub must not declare dependencies');

  const semverEntries = packageKeys.filter(key => /(^|\/)node_modules\/semver$/.test(key));
  assert.ok(semverEntries.length > 0, 'expected at least one semver entry in package-lock.json');
  for (const key of semverEntries) {
    const semverVersion = packages[key]?.version ?? '';
    const match = semverVersion.match(/^(\d+)\.(\d+)\.(\d+)$/);
    assert.ok(match, `expected stable semver version at ${key}, got ${JSON.stringify(semverVersion)}`);
    const [major, minor, patch] = match.slice(1).map(Number);
    assert.ok(
      major > 7 || (major === 7 && (minor > 8 || (minor === 8 && patch >= 6))),
      `${key} must be >=7.8.6, found ${semverVersion}`,
    );
  }

  assertOverridesPresent(packages, pkg.overrides);
  assert.throws(
    () => assertOverridesPresent(packages, { semver: { '.': '^7.8.6', yaml: '^2.9.1' } }),
    /semver > yaml/,
    'dead nested override must be rejected even when target exists elsewhere in package-lock.json',
  );
});

test('@semantic-release/npm local stub fails loudly if any lifecycle hook is invoked', async () => {
  const stub = await import(new URL('../scripts/stubs/semantic-release-npm/index.js', import.meta.url));
  for (const hook of ['verifyConditions', 'prepare', 'publish', 'addChannel']) {
    assert.equal(typeof stub[hook], 'function', `expected ${hook} export`);
    assert.throws(() => stub[hook](), /disabled by the local override/);
  }
});

test('evaluateToolchainPins compares semver numerically and flags Node security updates', () => {
  const upToDate = evaluateToolchainPins({
    nodePin: '26.13.1',
    npmPin: '12.2.2',
    nodeReleases: [{ version: 'v26.13.1', security: true }, { version: 'v27.0.0', security: true }],
    npmDistTags: { latest: '12.2.2', 'latest-12': '12.2.2' },
  });
  assert.deepEqual(upToDate.node, {
    pin: '26.13.1',
    major: 26,
    latestInMajor: '26.13.1',
    updateAvailable: false,
    securityUpdateAvailable: false,
  });
  assert.equal(upToDate.npm.updateAvailable, false);
  assert.equal(upToDate.npm.inMajorDataAvailable, true);
  assert.equal(upToDate.npm.securityCheckRequired, false);

  const nonSecurityUpdate = evaluateToolchainPins({
    nodePin: '26.9.0',
    npmPin: '12.2.2',
    nodeReleases: [{ version: 'v26.10.0', security: false }],
    npmDistTags: { latest: '12.2.3', 'next-12': '12.2.3' },
  });
  assert.equal(nonSecurityUpdate.node.latestInMajor, '26.10.0');
  assert.equal(nonSecurityUpdate.node.updateAvailable, true);
  assert.equal(nonSecurityUpdate.node.securityUpdateAvailable, false);
  assert.equal(nonSecurityUpdate.npm.latestInMajor, '12.2.3');
  assert.equal(nonSecurityUpdate.npm.inMajorDataAvailable, true);
  assert.equal(nonSecurityUpdate.npm.updateInMajorAvailable, true);
  assert.equal(nonSecurityUpdate.npm.securityCheckRequired, true);

  const securityAndMajorUpdate = evaluateToolchainPins({
    nodePin: '26.13.1',
    npmPin: '12.2.2',
    nodeReleases: [
      { version: 'v26.13.2', security: true },
      { version: 'v26.14.0', security: false },
    ],
    npmDistTags: { latest: '13.0.0', 'latest-12': '12.2.2' },
  });
  assert.equal(securityAndMajorUpdate.node.latestInMajor, '26.14.0');
  assert.equal(securityAndMajorUpdate.node.updateAvailable, true);
  assert.equal(securityAndMajorUpdate.node.securityUpdateAvailable, true);
  assert.equal(securityAndMajorUpdate.npm.latestInMajor, '12.2.2');
  assert.equal(securityAndMajorUpdate.npm.latestOverall, '13.0.0');
  assert.equal(securityAndMajorUpdate.npm.inMajorDataAvailable, true);
  assert.equal(securityAndMajorUpdate.npm.updateInMajorAvailable, false);
  assert.equal(securityAndMajorUpdate.npm.updateAvailable, true);

  const missingInMajorTag = evaluateToolchainPins({
    nodePin: '26.13.1',
    npmPin: '12.2.2',
    nodeReleases: [{ version: 'v26.13.1', security: false }],
    npmDistTags: { latest: '13.0.0' },
  });
  assert.equal(missingInMajorTag.npm.latestInMajor, null);
  assert.equal(missingInMajorTag.npm.latestOverall, '13.0.0');
  assert.equal(missingInMajorTag.npm.inMajorDataAvailable, false);
  assert.equal(missingInMajorTag.npm.updateInMajorAvailable, null);
  assert.equal(missingInMajorTag.npm.updateAvailable, true);
  assert.equal(missingInMajorTag.npm.securityCheckRequired, true);

  const validNode = [{ version: 'v26.13.1', security: false }];
  const validNpm = { latest: '12.2.2' };
  for (const badNode of [{}, [], [{ version: 'v24.0.0', security: false }], [{ version: 'v26.13.1' }]]) {
    assert.throws(
      () => evaluateToolchainPins({ nodePin: '26.13.1', npmPin: '12.2.2', nodeReleases: badNode, npmDistTags: validNpm }),
      /Invalid Node release/,
    );
  }
  for (const badNpm of [null, [], {}, { latest: 'invalid' }, { 'next-11': '11.21.3' }]) {
    assert.throws(
      () => evaluateToolchainPins({ nodePin: '26.13.1', npmPin: '12.2.2', nodeReleases: validNode, npmDistTags: badNpm }),
      /Invalid npm dist-tags/,
    );
  }
});

test('dependabot ignores lock-stepped semantic-release majors and stubbed @semantic-release/npm', () => {
  const dependabot = parse(readFileSync(new URL('../.github/dependabot.yml', import.meta.url), 'utf8'));
  const npm = dependabot.updates.find(u => u['package-ecosystem'] === 'npm');
  assert.ok(npm?.ignore, 'npm dependabot entry must declare ignore rules');
  const findRule = name => npm.ignore.find(rule => rule['dependency-name'] === name);
  assert.deepEqual(findRule('semantic-release')?.['update-types'], ['version-update:semver-major']);
  assert.deepEqual(findRule('@semantic-release/*')?.['update-types'], ['version-update:semver-major']);
  const srNpmRule = findRule('@semantic-release/npm');
  assert.ok(srNpmRule, '@semantic-release/npm must be ignored in dependabot.yml');
  assert.equal(srNpmRule['update-types'], undefined);
});
