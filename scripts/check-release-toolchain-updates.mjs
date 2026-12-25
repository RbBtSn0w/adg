import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { withReleaseToolchainSpan } from './release-toolchain-telemetry.mjs';

const configDir = new URL('../.github/actions/release-toolchain/', import.meta.url);
const NODE_INDEX_URL = 'https://nodejs.org/dist/index.json';
const NPM_DIST_TAGS_URL = 'https://registry.npmjs.org/-/package/npm/dist-tags';
const FETCH_TIMEOUT_MS = 15_000;

function parseStableSemver(raw) {
  const normalized = String(raw ?? '').trim().replace(/^v/, '');
  const match = normalized.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return null;
  return {
    raw: normalized,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function evaluateToolchainPins({ nodePin, npmPin, nodeReleases, npmDistTags }) {
  const currentNode = parseStableSemver(nodePin);
  if (!currentNode) throw new Error(`Invalid node pin: ${JSON.stringify(nodePin)}`);
  const currentNpm = parseStableSemver(npmPin);
  if (!currentNpm) throw new Error(`Invalid npm pin: ${JSON.stringify(npmPin)}`);

  if (!Array.isArray(nodeReleases)) {
    throw new Error('Invalid Node release index: expected an array');
  }
  const nodeInMajor = nodeReleases
    .filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry))
    .map(entry => ({ parsed: parseStableSemver(entry.version), security: entry.security }))
    .filter(entry => entry.parsed && entry.parsed.major === currentNode.major);
  if (nodeInMajor.length === 0) {
    throw new Error(`Invalid Node release index: no valid releases found for major v${currentNode.major}`);
  }
  for (const entry of nodeInMajor) {
    if (typeof entry.security !== 'boolean') {
      throw new Error(`Invalid Node release metadata for v${entry.parsed.raw}: expected boolean security flag`);
    }
  }

  let latestNodeInMajor = nodeInMajor[0].parsed;
  let securityUpdateAvailable = false;
  for (const entry of nodeInMajor) {
    if (compareSemver(entry.parsed, latestNodeInMajor) > 0) latestNodeInMajor = entry.parsed;
    if (entry.security && compareSemver(entry.parsed, currentNode) > 0) securityUpdateAvailable = true;
  }

  if (!npmDistTags || typeof npmDistTags !== 'object' || Array.isArray(npmDistTags)) {
    throw new Error('Invalid npm dist-tags: expected an object');
  }
  const tags = npmDistTags;
  const latestOverallNpm = parseStableSemver(tags.latest);
  const npmMajorCandidates = [
    tags[`latest-${currentNpm.major}`],
    tags[`next-${currentNpm.major}`],
  ]
    .map(parseStableSemver)
    .filter(parsed => parsed && parsed.major === currentNpm.major);
  if (latestOverallNpm && latestOverallNpm.major === currentNpm.major) {
    npmMajorCandidates.push(latestOverallNpm);
  }
  if (!latestOverallNpm && npmMajorCandidates.length === 0) {
    throw new Error(`Invalid npm dist-tags: no usable version found for latest or major ${currentNpm.major}`);
  }

  const inMajorDataAvailable = npmMajorCandidates.length > 0;
  let latestNpmInMajor = null;
  if (inMajorDataAvailable) {
    latestNpmInMajor = npmMajorCandidates[0];
    for (const candidate of npmMajorCandidates.slice(1)) {
      if (compareSemver(candidate, latestNpmInMajor) > 0) latestNpmInMajor = candidate;
    }
  }

  const npmOverallUpdateAvailable = Boolean(
    latestOverallNpm && compareSemver(latestOverallNpm, currentNpm) > 0,
  );
  const npmMajorUpdateAvailable = inMajorDataAvailable
    ? compareSemver(latestNpmInMajor, currentNpm) > 0
    : null;
  const npmUpdateAvailable = npmMajorUpdateAvailable === true || npmOverallUpdateAvailable;

  return {
    node: {
      pin: currentNode.raw,
      major: currentNode.major,
      latestInMajor: latestNodeInMajor.raw,
      updateAvailable: compareSemver(latestNodeInMajor, currentNode) > 0,
      securityUpdateAvailable,
    },
    npm: {
      pin: currentNpm.raw,
      major: currentNpm.major,
      latestInMajor: latestNpmInMajor?.raw ?? null,
      latestOverall: latestOverallNpm?.raw ?? null,
      inMajorDataAvailable,
      updateAvailable: npmUpdateAvailable,
      updateInMajorAvailable: npmMajorUpdateAvailable,
      // Upstream npm dist-tags do not carry structured CVE flags; inspect release notes when an update exists.
      securityCheckRequired: npmUpdateAvailable,
    },
  };
}

async function fetchJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`);
  return response.json();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const failOnSecurity = process.argv.includes('--fail-on-security');
  await withReleaseToolchainSpan('adg-release-toolchain-updates', async () => {
    const readPin = name => readFileSync(new URL(`${name}-version`, configDir), 'utf8').trim();
    const [nodeReleases, npmDistTags] = await Promise.all([
      fetchJson(NODE_INDEX_URL),
      fetchJson(NPM_DIST_TAGS_URL),
    ]);
    const report = evaluateToolchainPins({
      nodePin: readPin('node'),
      npmPin: readPin('npm'),
      nodeReleases,
      npmDistTags,
    });
    console.log(JSON.stringify(report, null, 2));
    if (failOnSecurity && report.node.securityUpdateAvailable) {
      throw new Error(`Node security update available in v${report.node.major}.x (pinned ${report.node.pin}, latest ${report.node.latestInMajor})`);
    }
  });
}
