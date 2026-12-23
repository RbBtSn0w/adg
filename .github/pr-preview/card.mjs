import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export const CARD_MARKER = '<!-- adg-pr-dev-preview -->';
export const PR_PREVIEW_RELEASE_TAG = 'pr-preview';
export const PREVIEW_ASSET_RE = /^adg-pr-([1-9]\d*)-([a-f0-9]{7})\.tgz$/;

const PR_NUMBER_RE = /^[1-9]\d*$/;
const FULL_SHA_RE = /^[a-f0-9]{40}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

/**
 * Returns the deterministic GitHub Release asset name for a PR head commit.
 * Uses only lowercase alphanumeric, `-`, and `.` (never `+`, which GitHub
 * Releases rewrites in asset URLs).
 */
export function previewAssetName(prNumber, headSha) {
  const pr = String(prNumber);
  if (!PR_NUMBER_RE.test(pr)) {
    throw new Error(`Invalid PR number: ${prNumber}`);
  }
  if (typeof headSha !== 'string' || !FULL_SHA_RE.test(headSha)) {
    throw new Error('Expected a 40-character lowercase hex commit SHA');
  }
  return `adg-pr-${pr}-${headSha.slice(0, 7)}.tgz`;
}

/**
 * Matches only rolling preview tarballs belonging to the exact PR number,
 * protecting other PRs' preview assets and any unrelated release files.
 */
export function isPreviewAssetForPr(assetName, prNumber) {
  if (typeof assetName !== 'string') return false;
  const match = PREVIEW_ASSET_RE.exec(assetName);
  return match !== null && match[1] === String(prNumber);
}

/**
 * Cross-platform SHA-256 verification snippet using explicit `if/else` so a
 * real checksum mismatch from `sha256sum` never falls through into `shasum`.
 */
export function checksumVerifyCommand(checksumFile = 'SHA256SUMS') {
  return `if command -v sha256sum >/dev/null 2>&1; then sha256sum -c ${checksumFile}; else shasum -a 256 -c ${checksumFile}; fi`;
}

function stableRevertLine(stableBaseline) {
  const label = stableBaseline ? `stable (${stableBaseline})` : 'latest stable';
  return [
    `# Switch back to ${label} anytime:`,
    'npm install -g @rbbtsn0w/adg@latest',
  ].join('\n');
}

function commitLink(repository, headSha, serverUrl = 'https://github.com') {
  const shortSha = headSha.slice(0, 7);
  return `[\`${shortSha}\`](${serverUrl}/${repository}/commit/${headSha})`;
}

/**
 * Renders the artifact-only preview panel (used in GitHub Actions Step Summary
 * and as the safe fallback for fork PRs without release-upload permissions).
 */
export function renderArtifactPanel(input) {
  const {
    repository,
    prNumber,
    version,
    headSha,
    stableBaseline,
    runId,
    attempt,
    artifactId,
    artifactName,
    artifactUrl,
    sha256,
    serverUrl = 'https://github.com',
  } = input;

  if (!PR_NUMBER_RE.test(String(prNumber)) || !FULL_SHA_RE.test(headSha)) {
    throw new Error('Invalid PR preview identity');
  }
  if (sha256 && !SHA256_RE.test(sha256)) {
    throw new Error('Invalid SHA-256 digest');
  }

  const verifyCmd = checksumVerifyCommand();
  const lines = [
    '### PR dev preview (build artifact)',
    '',
    `**Not published to npm yet** — test \`${version}\` (commit ${commitLink(repository, headSha, serverUrl)}) locally from the verified CI archive (available for 14 days).`,
    '',
    '#### Quickest way to try (GitHub CLI)',
    '',
    '```bash',
    'preview_dir="$(mktemp -d)" && \\',
    `gh run download ${runId} --repo ${repository} --name ${artifactName} --dir "$preview_dir" && \\`,
    `(cd "$preview_dir" && ${verifyCmd} && npm exec --yes --package=./adg-pr-preview.tgz -- adg --version)`,
    '```',
    '',
    'Replace `--version` with any `adg` arguments you want to test.',
    '',
    '<details>',
    '<summary>Install globally, download ZIP manually, or revert to stable</summary>',
    '',
    `- **Manual ZIP:** [Download the preview ZIP](${artifactUrl}) (available for 14 days), extract it, and run \`${verifyCmd}\` inside the extracted folder.`,
    '- **Install globally from extracted folder:**',
    '',
    '```bash',
    'npm install -g ./adg-pr-preview.tgz',
    'adg --version',
    stableRevertLine(stableBaseline),
    '```',
    '',
    '</details>',
    '',
    '<details>',
    '<summary>Maintainers &amp; build metadata</summary>',
    '',
  ];

  if (stableBaseline) {
    lines.push(
      'Publish this verified build to npm `next`:',
      '',
      '```bash',
      `gh workflow run pr-preview-publish.yml --ref main -f source_run_id=${runId}`,
      '```',
      '',
      `- npm \`latest\` at build time: \`${stableBaseline}\``,
    );
  } else {
    lines.push(
      '- Artifact only: npm `latest` could not be verified at build time. Rerun PR CI before publishing to npm.',
    );
  }

  lines.push(
    `- Commit: \`${headSha}\``,
    `- Run \`${runId}\` · packaging attempt \`${attempt}\` · artifact \`${artifactId}\``,
    `- SHA-256: \`${sha256}\``,
    '',
    '</details>',
  );

  return lines.join('\n');
}

/**
 * Renders the primary PR comment card backed by a direct, unauthenticated
 * HTTPS tarball URL on the rolling `pr-preview` pre-release.
 */
export function renderDirectPreviewCard(input) {
  const {
    repository,
    prNumber,
    version,
    headSha,
    stableBaseline,
    runId,
    attempt,
    artifactId,
    artifactName,
    artifactUrl,
    sha256,
    downloadUrl,
    serverUrl = 'https://github.com',
  } = input;

  if (!PR_NUMBER_RE.test(String(prNumber)) || !FULL_SHA_RE.test(headSha)) {
    throw new Error('Invalid PR preview identity');
  }
  if (!SHA256_RE.test(sha256)) {
    throw new Error('Invalid SHA-256 digest');
  }

  const verifyCmd = checksumVerifyCommand();
  const lines = [
    CARD_MARKER,
    `<!-- direct-preview:${headSha} -->`,
    '### PR dev preview',
    '',
    `Ready to test \`${version}\` (commit ${commitLink(repository, headSha, serverUrl)}) — direct tarball, no npm login or ZIP extraction needed.`,
    '',
    '#### Quick try (zero install)',
    '',
    '```bash',
    `npm exec --yes --package=${downloadUrl} -- adg --version`,
    '```',
    '',
    'Replace `--version` with any `adg` arguments you want to test.',
    '',
    '#### Install globally (and revert when done)',
    '',
    '```bash',
    `npm install -g ${downloadUrl}`,
    stableRevertLine(stableBaseline),
    '```',
    '',
    '<details>',
    '<summary>Verify SHA-256 before running · Offline ZIP &amp; GitHub CLI fallback</summary>',
    '',
    'Download from GitHub Actions and verify `SHA256SUMS` before executing:',
    '',
    '```bash',
    'preview_dir="$(mktemp -d)" && \\',
    `gh run download ${runId} --repo ${repository} --name ${artifactName} --dir "$preview_dir" && \\`,
    `(cd "$preview_dir" && ${verifyCmd} && npm exec --yes --package=./adg-pr-preview.tgz -- adg --version)`,
    '```',
    '',
    `Or [download the preview ZIP](${artifactUrl}) manually (available for 14 days).`,
    '',
    '</details>',
    '',
    '<details>',
    '<summary>Maintainers &amp; build metadata</summary>',
    '',
  ];

  if (stableBaseline) {
    lines.push(
      'Publish this verified build to npm `next`:',
      '',
      '```bash',
      `gh workflow run pr-preview-publish.yml --ref main -f source_run_id=${runId}`,
      '```',
      '',
      `- npm \`latest\` at build time: \`${stableBaseline}\``,
    );
  } else {
    lines.push(
      '- npm `latest` could not be verified at build time. Rerun PR CI before publishing to npm.',
    );
  }

  lines.push(
    `- Commit: \`${headSha}\``,
    `- Run \`${runId}\` · packaging attempt \`${attempt}\` · artifact \`${artifactId}\``,
    `- SHA-256: \`${sha256}\``,
    '',
    '</details>',
  );

  return lines.join('\n');
}

/**
 * Renders the expired sticky comment state after a PR is closed or merged.
 */
export function renderExpiredPreviewCard(input) {
  const {
    repository,
    headSha,
    merged = false,
    serverUrl = 'https://github.com',
  } = input;

  const stateText = merged ? 'merged' : 'closed';
  const commitPart = headSha && FULL_SHA_RE.test(headSha)
    ? ` (last head commit ${commitLink(repository, headSha, serverUrl)})`
    : '';

  return [
    CARD_MARKER,
    '<!-- pr-preview-expired -->',
    '### PR dev preview (expired)',
    '',
    `This PR was ${stateText}${commitPart} and its rolling preview tarball has been removed.`,
    '',
    'To switch back to the latest stable release:',
    '',
    '```bash',
    'npm install -g @rbbtsn0w/adg@latest',
    '```',
  ].join('\n');
}

/**
 * Renders the registry-published preview card used by `pr-preview-publish.yml`.
 */
export function renderReleasedPreviewCard(input) {
  const {
    repository,
    version,
    headSha,
    runId,
    attempt,
    artifactId,
    sha256,
    npmAvailable,
    npmNext,
    mirrorAvailable,
    mirrorNext,
    serverUrl = 'https://github.com',
  } = input;

  const spec = `@rbbtsn0w/adg@${version}`;
  const root = `${serverUrl}/${repository}`;
  const artifactUrl = `${root}/actions/runs/${runId}/artifacts/${artifactId}`;
  const rows = [];
  if (npmAvailable) {
    rows.push(`| **npm** | \`${spec}\` | ${npmNext ? 'Observed pointing here' : 'Unconfirmed'} |`);
  }
  if (mirrorAvailable) {
    rows.push(`| **GitHub Packages** | \`${spec}\` | ${mirrorNext ? 'Observed pointing here' : 'Unconfirmed'} |`);
  }
  if (rows.length === 0) return '';

  const scopedConfig = 'NPM_CONFIG_USERCONFIG="$preview_config" ';
  const tryCommand = npmAvailable
    ? `npx ${spec} --version`
    : `${scopedConfig}npm exec --package=${spec} -- adg --version`;
  const switchCommand = npmAvailable
    ? `adg update --tag ${version}`
    : `${scopedConfig}npm install -g ${spec}`;

  const lines = [
    CARD_MARKER,
    `<!-- verified-registry-preview:${headSha} -->`,
    '### PR dev preview (published to npm)',
    '',
    `Version \`${version}\` is live for commit ${commitLink(repository, headSha, serverUrl)}.`,
    '',
    '#### Quick try (zero install)',
    '',
  ];

  if (!npmAvailable) {
    lines.push(
      'Set `GH_PACKAGES_TOKEN` to a token with `read:packages`. This temporary config routes `@rbbtsn0w` to GitHub Packages and leaves npmjs as the default registry.',
      '',
      '```bash',
      'preview_config="$(mktemp)"',
      "printf '%s\\n' 'registry=https://registry.npmjs.org' '@rbbtsn0w:registry=https://npm.pkg.github.com' '//npm.pkg.github.com/:_authToken=${GH_PACKAGES_TOKEN}' > \"$preview_config\"",
      '```',
      '',
    );
  }

  lines.push(
    '```bash',
    tryCommand,
    '```',
    '',
    '#### Install globally (and revert when done)',
    '',
    '```bash',
    switchCommand,
    stableRevertLine(undefined),
    '```',
    '',
  );

  if (npmAvailable) {
    lines.push(
      '<details>',
      '<summary>Install this exact version directly with npm</summary>',
      '',
      '```bash',
      `npm install -g ${spec}`,
      '```',
      '',
      '</details>',
      '',
    );
  }

  const verifyCmd = checksumVerifyCommand();
  lines.push(
    '<details>',
    '<summary>Registry status, `next` channel, and build archive checksum</summary>',
    '',
    '`adg update --dev` follows the shared `next` tag on your configured registry. A preview published from any PR can move that tag.',
    '',
    '| Registry | Package / Version | `next` at read-back |',
    '| --- | --- | --- |',
    ...rows,
    '',
    `- PR head commit: [\`${headSha}\`](${root}/commit/${headSha})`,
    `- [Download the verified build archive](${artifactUrl}) (available for 14 days); verify with \`${verifyCmd}\``,
    `- Run \`${runId}\` · packaging attempt \`${attempt}\` · artifact \`${artifactId}\``,
    `- SHA-256: \`${sha256}\``,
    '',
    '</details>',
  );

  return lines.join('\n');
}

async function runCli() {
  const [mode, inputPath] = process.argv.slice(2);
  let telemetry = null;
  try {
    telemetry = await import('../../src/telemetry.ts');
  } catch {
    telemetry = null;
  }

  const execute = () => {
    const raw = inputPath ? readFileSync(inputPath, 'utf8') : readFileSync(0, 'utf8');
    const data = JSON.parse(raw);
    switch (mode) {
      case 'artifact':
        return renderArtifactPanel(data);
      case 'direct':
        return renderDirectPreviewCard(data);
      case 'expired':
        return renderExpiredPreviewCard(data);
      case 'released':
        return renderReleasedPreviewCard(data);
      default:
        throw new Error(`Unknown card render mode: ${mode ?? '(none)'}`);
    }
  };

  if (!telemetry) {
    process.stdout.write(`${execute()}\n`);
    return;
  }

  const {SpanKind, SpanStatusCode} = await import('@opentelemetry/api');
  const tracer = telemetry.getTracer();
  const executableName = 'adg-pr-preview-card';
  await tracer.startActiveSpan(
    executableName,
    {
      kind: SpanKind.INTERNAL,
      attributes: {
        'process.executable.name': executableName,
        'adg.pr_preview.card_mode': mode ?? 'unknown',
      },
    },
    async (span) => {
      try {
        const rendered = execute();
        telemetry.recordTelemetryEvent('adg.pr_preview.card_rendered', {
          'adg.pr_preview.card_mode': mode ?? 'unknown',
        }, span);
        span.setAttribute('process.exit.code', 0);
        span.setStatus({code: SpanStatusCode.OK});
        process.stdout.write(`${rendered}\n`);
      } catch (error) {
        span.setAttribute('process.exit.code', 1);
        span.setAttribute('error.type', error instanceof Error ? error.name : 'Error');
        span.setStatus({code: SpanStatusCode.ERROR});
        throw error;
      } finally {
        span.end();
      }
    },
  );
  await telemetry.shutdownTelemetry();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
