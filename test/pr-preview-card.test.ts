import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const cardModuleUrl = pathToFileURL(resolve(".github/pr-preview/card.mjs")).href;
const card = await import(cardModuleUrl);

const SAMPLE_SHA = "247c4cb891e4efe28327f65c72e6c14c689b6825";
const SAMPLE_SHA256 = "a".repeat(64);
const SAMPLE_ARTIFACT_URL = "https://github.com/RbBtSn0w/adg/actions/runs/50613305869/artifacts/17360728725";
const SAMPLE_DOWNLOAD_URL =
  "https://github.com/RbBtSn0w/adg/releases/download/pr-preview/adg-pr-233-247c4cb.tgz";

test("previewAssetName produces a GitHub-Releases-safe filename without plus signs", () => {
  const name = card.previewAssetName(233, SAMPLE_SHA);
  assert.equal(name, "adg-pr-233-247c4cb.tgz");
  assert.ok(!name.includes("+"));
  assert.match(name, card.PREVIEW_ASSET_RE);
  assert.throws(() => card.previewAssetName(0, SAMPLE_SHA), /Invalid PR number/);
  assert.throws(() => card.previewAssetName("233", "short"), /40-character/);
});

test("isPreviewAssetForPr isolates assets strictly to the owning PR number", () => {
  assert.equal(card.isPreviewAssetForPr("adg-pr-233-247c4cb.tgz", 233), true);
  assert.equal(card.isPreviewAssetForPr("adg-pr-233-247c4cb.tgz", 23), false);
  assert.equal(card.isPreviewAssetForPr("adg-pr-23-247c4cb.tgz", 233), false);
  assert.equal(card.isPreviewAssetForPr("rbbtsn0w-adg-1.1.0.tgz", 233), false);
  assert.equal(card.isPreviewAssetForPr("SHA256SUMS", 233), false);
});

test("checksumVerifyCommand uses explicit if/else without masking sha256sum failures", () => {
  const cmd = card.checksumVerifyCommand();
  assert.match(cmd, /^if command -v sha256sum >\/dev\/null 2>&1; then sha256sum -c SHA256SUMS; else shasum -a 256 -c SHA256SUMS; fi$/);
  assert.doesNotMatch(cmd, /&&.*\|\|/);
});

test("renderDirectPreviewCard puts 1-line npm exec first, revert command visible, and metadata collapsed", () => {
  const body = card.renderDirectPreviewCard({
    repository: "RbBtSn0w/adg",
    prNumber: 233,
    version: "1.1.1-dev.pr233.247c4cb",
    headSha: SAMPLE_SHA,
    stableBaseline: "1.1.0",
    runId: "50613305869",
    attempt: "1",
    artifactId: "17360728725",
    artifactName: `adg-pr-233-${SAMPLE_SHA}-attempt-1`,
    artifactUrl: SAMPLE_ARTIFACT_URL,
    sha256: SAMPLE_SHA256,
    downloadUrl: SAMPLE_DOWNLOAD_URL,
  });

  assert.ok(body.startsWith(`${card.CARD_MARKER}\n<!-- direct-preview:${SAMPLE_SHA} -->`));
  assert.match(body, /### PR dev preview\n/);
  assert.match(body, /Quick try \(zero install\)/);
  assert.ok(body.includes(`npm exec --yes --package=${SAMPLE_DOWNLOAD_URL} -- adg --version`));
  assert.ok(body.includes(`npm install -g ${SAMPLE_DOWNLOAD_URL}`));
  assert.ok(body.includes("npm install -g @rbbtsn0w/adg@latest"));
  assert.match(body, /<details>\n<summary>Verify SHA-256 before running/);
  assert.match(body, /<details>\n<summary>Maintainers &amp; build metadata<\/summary>/);
  assert.ok(body.includes("gh workflow run pr-preview-publish.yml --ref main -f source_run_id=50613305869"));

  // Quick try command must appear before any <details> disclosure section.
  assert.ok(body.indexOf("npm exec --yes --package=") < body.indexOf("<details>"));
});

test("renderArtifactPanel states not published to npm yet and leads with gh run download", () => {
  const panel = card.renderArtifactPanel({
    repository: "RbBtSn0w/adg",
    prNumber: 233,
    version: "1.1.1-dev.pr233.247c4cb",
    headSha: SAMPLE_SHA,
    stableBaseline: "1.1.0",
    runId: "50613305869",
    attempt: "1",
    artifactId: "17360728725",
    artifactName: `adg-pr-233-${SAMPLE_SHA}-attempt-1`,
    artifactUrl: SAMPLE_ARTIFACT_URL,
    sha256: SAMPLE_SHA256,
  });

  assert.match(panel, /### PR dev preview \(build artifact\)/);
  assert.match(panel, /\*\*Not published to npm yet\*\*/);
  assert.ok(panel.includes("gh run download 50613305869 --repo RbBtSn0w/adg"));
  assert.ok(panel.includes("npm install -g @rbbtsn0w/adg@latest"));
  assert.ok(panel.includes(SAMPLE_ARTIFACT_URL));
});

test("renderExpiredPreviewCard marks closed/merged PR previews expired with stable revert command", () => {
  const merged = card.renderExpiredPreviewCard({
    repository: "RbBtSn0w/adg",
    headSha: SAMPLE_SHA,
    merged: true,
  });
  assert.ok(merged.startsWith(`${card.CARD_MARKER}\n<!-- pr-preview-expired -->`));
  assert.match(merged, /### PR dev preview \(expired\)/);
  assert.match(merged, /This PR was merged/);
  assert.ok(merged.includes("npm install -g @rbbtsn0w/adg@latest"));

  const closed = card.renderExpiredPreviewCard({
    repository: "RbBtSn0w/adg",
    headSha: SAMPLE_SHA,
    merged: false,
  });
  assert.match(closed, /This PR was closed/);
});

test("renderReleasedPreviewCard preserves verified marker and includes revert-to-stable command", () => {
  const body = card.renderReleasedPreviewCard({
    repository: "RbBtSn0w/adg",
    version: "1.1.1-dev.pr233.247c4cb",
    headSha: SAMPLE_SHA,
    runId: "50613305869",
    attempt: "1",
    artifactId: "17360728725",
    sha256: SAMPLE_SHA256,
    npmAvailable: true,
    npmNext: true,
    mirrorAvailable: true,
    mirrorNext: true,
  });

  assert.ok(body.startsWith(`${card.CARD_MARKER}\n<!-- verified-registry-preview:${SAMPLE_SHA} -->`));
  assert.match(body, /### PR dev preview \(published to npm\)/);
  assert.ok(body.includes("npx @rbbtsn0w/adg@1.1.1-dev.pr233.247c4cb --version"));
  assert.ok(body.includes("adg update --tag 1.1.1-dev.pr233.247c4cb"));
  assert.ok(body.includes("npm install -g @rbbtsn0w/adg@latest"));
  assert.match(body, /<details>\n<summary>Registry status, `next` channel, and build archive checksum<\/summary>/);
});

test("card.mjs CLI entrypoint renders cards from stdin JSON", () => {
  const res = spawnSync(
    process.execPath,
    [resolve(".github/pr-preview/card.mjs"), "expired"],
    {
      input: JSON.stringify({ repository: "RbBtSn0w/adg", headSha: SAMPLE_SHA, merged: true }),
      encoding: "utf8",
      env: { ...process.env, DO_NOT_TRACK: "1" },
      timeout: 10_000,
    },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /### PR dev preview \(expired\)/);
});
