import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import YAML from "yaml";

test("configured semantic-release plugins render notes and preserve release classification", () => {
  const script = `
    import { readFileSync } from 'node:fs';
    import { generateNotes } from '@semantic-release/release-notes-generator';
    import { analyzeCommits } from '@semantic-release/commit-analyzer';
    const config = JSON.parse(readFileSync('.releaserc.json', 'utf8'));
    const plugin = name => config.plugins.find(p => Array.isArray(p) && (p[0] === name || p[0].endsWith(name === '@semantic-release/commit-analyzer' ? '/release-commit-analyzer.mjs' : '/release-notes-generator.mjs')))[1];
    const commits = ['feat: add release example', 'fix: repair release example', 'chore: hidden maintenance example']
      .map((message, i) => ({message, hash: String(i + 1).repeat(40)}));
    const context = {cwd: process.cwd(), env: process.env, commits,
      logger: {log() {}}, options: {repositoryUrl: 'https://github.com/RbBtSn0w/adg.git'},
      lastRelease: {gitTag: '1.0.0'}, nextRelease: {version: '1.1.0', gitTag: '1.1.0'}};
    const notes = await generateNotes(plugin('@semantic-release/release-notes-generator'), context);
    const release = await analyzeCommits(plugin('@semantic-release/commit-analyzer'), context);
    console.log(JSON.stringify({notes, release}));
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  const { notes, release } = JSON.parse(result.stdout);
  assert.match(notes, /Added/);
  assert.match(notes, /Fixed/);
  assert.match(notes, /add release example/);
  assert.match(notes, /repair release example/);
  assert.doesNotMatch(notes, /hidden maintenance example/);
  assert.equal(release, "minor");
});

test("product CI covers each Node runtime boundary with an appropriate npm, independently of release tooling", () => {
  const workflow = readFileSync(resolve(".github/workflows/ci.yml"), "utf8");
  const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { scripts?: Record<string, string>; engines: { node: string } };
  assert.equal(pkg.engines.node, ">=22.22.2");
  const lock = JSON.parse(readFileSync(resolve("package-lock.json"), "utf8"));
  assert.equal(lock.packages[""].engines.node, pkg.engines.node);
  const jobs = YAML.parse(workflow).jobs;
  const matrix = jobs.test.strategy.matrix.include as Array<{
    "node-version": string | number;
    "npm-version"?: string;
    "packed-cli-only"?: boolean;
  }>;
  const versions = new Map(matrix.map(entry => [String(entry["node-version"]), entry]));
  for (const version of ["22.22.2", "23.0.0", "23.11.1", "24.0.0", "24.15.0", "25.0.0", "26.0.0", "26"]) {
    assert.ok(versions.has(version), `product CI must exercise Node ${version}`);
  }
  for (const version of ["23.0.0", "23.11.1", "24.0.0", "25.0.0"]) {
    assert.equal(versions.get(version)?.["npm-version"], "11.17.0");
  }
  assert.deepEqual(matrix.filter(entry => entry["packed-cli-only"]).map(entry => entry["node-version"]), ["23.0.0"]);
  const productTest = jobs.test.steps.find((step: { run?: string }) => step.run === "npm test");
  assert.equal(productTest.if, "matrix.packed-cli-only != true");
  assert.equal(productTest.env.ADG_TEST_NPM_BIN_DIR, "${{ runner.temp }}/release-npm/node_modules/.bin");
  const packedCli = jobs.test.steps.find((step: { name?: string }) => step.name === "Verify packed CLI");
  assert.equal(packedCli.if, "matrix.package-smoke == true || matrix.packed-cli-only == true");
  assert.match(packedCli.run, /node scripts\/check-package-smoke\.mjs /);
  assert.doesNotMatch(packedCli.run, /npm run/);
  const productNpm = jobs.test.steps.find((step: { env?: Record<string, string> }) => step.env?.CI_NPM_VERSION);
  assert.match(productNpm.env.CI_NPM_VERSION, /matrix\.npm-version \|\| '12\.2\.2'/);
  assert.match(productNpm.run, /"npm@\$CI_NPM_VERSION"/);
  const pack = jobs.test.steps.findIndex((step: { name?: string }) => step.name === "Pack CLI");
  assert.ok(pack > 0);
  assert.equal(jobs.test.steps[pack - 1].with["node-version-file"], ".github/actions/release-toolchain/node-version");
  assert.equal(jobs.test.steps[pack + 1].with["node-version"], "${{ matrix.node-version }}");
  for (const file of [".github/workflows/ci.yml", ".github/workflows/pr-commit-semantics.yml"]) {
    const definition = YAML.parse(readFileSync(file, "utf8"));
    for (const [name, job] of Object.entries(definition.jobs) as Array<[string, { steps: Array<{ uses?: string; run?: string; if?: string }> }]>) {
      if (file === ".github/workflows/ci.yml" && name === "test") continue;
      if (!job.steps.some(step => step.uses?.startsWith("actions/setup-node@"))) continue;
      const bootstrap = job.steps.find(step => step.run?.includes("npm@12.2.2"));
      assert.ok(bootstrap, `${file} must select npm 12`);
      assert.equal(bootstrap.if, undefined, "release-adjacent jobs always select pinned npm 12");
      assert.match(bootstrap.run!, /--prefix "\$RUNNER_TEMP\/release-npm"/);
    }
  }
  assert.match(workflow, /npm run check:docs/);
  assert.match(workflow, /npm run test:package/);
  assert.match(workflow, /npm run check:vendor-upstream/);
  assert.doesNotMatch(workflow, /pr-dev-release:|id-token: write|npm publish/);
  assert.ok(pkg.scripts?.["check:docs"]);
  assert.ok(pkg.scripts?.["check:package-smoke"]);
  assert.ok(pkg.scripts?.["check:vendor-upstream"]);
});

test("workflows pin third-party actions to immutable commits", () => {
  for (const file of [
    ".github/workflows/ci.yml",
    ".github/workflows/pr-preview-publish.yml",
    ".github/workflows/pr-preview-cleanup.yml",
    ".github/workflows/release.yml",
    ".github/workflows/pr-commit-semantics.yml",
  ]) {
    const workflow = readFileSync(resolve(file), "utf8");
    const refs = [...workflow.matchAll(/^\s*uses:\s*[^\s@]+@([^\s#]+)/gm)].map((match) => match[1]!);
    assert.ok(refs.length > 0, `${file} should use at least one action`);
    for (const ref of refs) assert.match(ref, /^[0-9a-f]{40}$/, `${file} contains a mutable action ref: ${ref}`);
  }
});

test("PR previews package the exact head after CI and expose only a verification artifact", () => {
  const workflow = YAML.parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  const preview = workflow.jobs["pr-preview"];
  assert.ok(preview, "CI must expose a PR preview package");
  assert.equal(preview.if, "github.event_name == 'pull_request'");
  assert.equal(preview.needs, "test");
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(preview.permissions, undefined);
  const steps = preview.steps;
  const checkout = steps.find((step: { uses?: string }) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with.ref, "${{ github.event.pull_request.head.sha }}");
  assert.equal(checkout.with["persist-credentials"], false);
  assert.equal(preview.defaults.run["working-directory"], checkout.with.path);
  const tools = steps.find((step: { with?: { path?: string } }) => step.with?.path === "preview-tools");
  assert.equal(tools.with.ref, "${{ github.workflow_sha }}");
  assert.equal(tools.with["persist-credentials"], false);
  const pack = steps.findIndex((step: { id?: string }) => step.id === "pack");
  const upload = steps.findIndex((step: { id?: string }) => step.id === "preview");
  assert.ok(pack >= 0 && upload > pack);
  assert.match(steps[pack].run, /git rev-parse HEAD/);
  assert.match(steps[pack].run, /pr-preview\/version\.mjs" prepare/);
  assert.match(steps[pack].run, /npm run test:package/);
  assert.match(steps[pack].run, /shasum -a 256/);
  assert.match(steps[upload].uses, /^actions\/upload-artifact@/);
  assert.equal(steps[upload].with["if-no-files-found"], "error");
  assert.match(steps[upload].with.name, /github.event.pull_request.head.sha/);
  assert.match(steps[upload].with.name, /github.run_attempt/);
  const panel = steps.at(-1).run;
  assert.match(panel, /await import\(pathToFileURL\(process\.env\.CARD_MODULE\)\.href\)/);
  assert.doesNotMatch(panel, /import\s+\{[^}]+\}\s+from\s+process\.argv/);
  assert.match(panel, /card\.mjs"\s+artifact/);
  assert.match(panel, /card\.mjs"\s+direct/);
  assert.match(panel, /GITHUB_STEP_SUMMARY/);
  assert.equal(preview.outputs.direct_card, "${{ steps.summary.outputs.direct_card }}");
  assert.equal(preview.outputs.asset_name, "${{ steps.summary.outputs.asset_name }}");
  assert.equal(preview.outputs.artifact_id, "${{ steps.preview.outputs.artifact-id }}");
  assert.equal(preview.outputs.sha256, "${{ steps.summary.outputs.sha256 }}");
});

test("all preview card writers queue in the same per-PR group without replacing pending jobs", () => {
  const ci = YAML.parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  const publisher = YAML.parse(readFileSync(".github/workflows/pr-preview-publish.yml", "utf8"));
  const cleanup = YAML.parse(readFileSync(".github/workflows/pr-preview-cleanup.yml", "utf8"));
  assert.deepEqual(ci.jobs["pr-preview-comment"].concurrency, {
    group: "adg-preview-card-${{ github.event.pull_request.number }}",
    queue: "max",
  });
  assert.deepEqual(publisher.jobs.announce.concurrency, {
    group: "adg-preview-card-${{ needs.publish.outputs.number }}",
    queue: "max",
  });
  assert.deepEqual(cleanup.jobs.cleanup.concurrency, {
    group: "adg-preview-card-${{ github.event.pull_request.number }}",
    queue: "max",
  });
});

test("PR preview announcements upload verified rolling release assets and update one bot comment", async () => {
  const workflow = YAML.parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  const cardMod = await import(pathToFileURL(resolve(".github/pr-preview/card.mjs")).href);
  const announcement = workflow.jobs["pr-preview-comment"];
  assert.ok(announcement, "CI must announce the preview in the PR conversation");
  assert.equal(announcement.needs, "pr-preview");
  assert.match(announcement.if, /head\.repo\.full_name == github\.repository/);
  assert.deepEqual(announcement.permissions, { actions: "read", contents: "write", "pull-requests": "write" });
  assert.equal(announcement.steps.length, 2);
  assert.equal(
    announcement.steps.some((step: { uses?: string }) => step.uses?.startsWith("actions/checkout@")),
    false,
    "pr-preview-comment must never check out PR code",
  );
  assert.match(announcement.steps[0].uses, /^actions\/download-artifact@/);
  assert.match(announcement.steps[1].uses, /^actions\/github-script@/);
  const script: string = announcement.steps[1].with.script;
  assert.ok(script.includes(cardMod.PREVIEW_ASSET_RE.toString()), "ci.yml assetPattern must stay aligned with card.mjs");
  const run = new Function("require", "github", "context", "core", "process", `return (async () => {${script}\n})();`);

  const dir = mkdtempSync(join(tmpdir(), "adg-preview-comment-"));
  const archiveBytes = Buffer.from("synthetic-tarball-payload");
  const expectedSha256 = createHash("sha256").update(archiveBytes).digest("hex");
  writeFileSync(join(dir, "adg-pr-preview.tgz"), archiveBytes);

  try {
    const sha = "a".repeat(40);
    const assetName = cardMod.previewAssetName(197, sha);
    const marker = cardMod.CARD_MARKER;
    const directCard = `${marker}\n<!-- direct-preview:${sha} -->\n### PR dev preview\n`;
    const bot = { login: "github-actions[bot]" };
    const req = (id: string) => (id === "node:fs" ? { readFileSync } : id === "node:path" ? { join } : id === "node:crypto" ? { createHash } : undefined);

    for (const [head, existing, existingAssets, expectedComment, expectedUpload, expectedDeletes, expectedOps] of [
      [
        sha,
        { id: 9, body: marker, user: { login: "contributor" } },
        [
          { id: 101, name: "adg-pr-197-bbbbbbb.tgz", state: "uploaded", size: 12 },
          { id: 102, name: "adg-pr-19-bbbbbbb.tgz", state: "uploaded", size: 12 },
          { id: 103, name: "unrelated.tar.gz", state: "uploaded", size: 12 },
        ],
        "create",
        true,
        [101],
        ["upload", "delete:101"],
      ],
      [
        sha,
        { id: 9, body: marker, user: bot },
        [{ id: 201, name: assetName, state: "uploaded", size: archiveBytes.length }],
        "update",
        true,
        [201],
        ["delete:201", "upload"],
      ],
      [
        sha,
        { id: 9, body: marker, user: bot },
        [{ id: 202, name: assetName, state: "starter", size: 0 }],
        "update",
        true,
        [202],
        ["delete:202", "upload"],
      ],
      [sha, { id: 9, body: `${marker}\n<!-- verified-registry-preview:${sha} -->`, user: bot }, [], undefined, false, [], []],
      [sha, { id: 9, body: `${marker}\n### PR dev preview (published to npm)\n[commit](/commit/${sha})`, user: bot }, [], undefined, false, [], []],
      [sha, { id: 9, body: `${marker}\n### PR dev preview (published to GitHub Packages)\n[commit](/commit/${sha})`, user: bot }, [], undefined, false, [], []],
      [sha, { id: 9, body: `${marker}\n<!-- verified-registry-preview:${"b".repeat(40)} -->`, user: bot }, [], "update", true, [], ["upload"]],
      ["b".repeat(40), { id: 9, body: marker, user: bot }, [], undefined, false, [], []],
    ] as const) {
      const commentWrites: Array<{ verb: string; body: string; comment_id?: number }> = [];
      const deletedAssets: number[] = [];
      const uploadedAssets: string[] = [];
      const ops: string[] = [];
      const github = {
        paginate: async (method: unknown) => (method === github.rest.repos.listReleaseAssets ? [...existingAssets] : [existing]),
        rest: {
          pulls: { get: async () => ({ data: { state: "open", base: { ref: "main" }, head: { sha: head, repo: { full_name: "example/adg" } } } }) },
          repos: {
            getReleaseByTag: async () => ({ data: { id: 77 } }),
            createRelease: async () => ({ data: { id: 77 } }),
            listReleaseAssets() {},
            deleteReleaseAsset: async ({ asset_id }: { asset_id: number }) => { deletedAssets.push(asset_id); ops.push(`delete:${asset_id}`); },
            uploadReleaseAsset: async ({ name }: { name: string }) => { uploadedAssets.push(name); ops.push("upload"); },
          },
          issues: {
            listComments() {},
            createComment: async (args: { body: string }) => commentWrites.push({ verb: "create", ...args }),
            updateComment: async (args: { body: string; comment_id: number }) => commentWrites.push({ verb: "update", ...args }),
          },
        },
      };
      await run(
        req,
        github,
        { repo: { owner: "example", repo: "adg" }, issue: { number: 197 }, payload: { pull_request: { head: { sha } } } },
        { notice() {} },
        { env: { PREVIEW_DIR: dir, ASSET_NAME: assetName, EXPECTED_SHA256: expectedSha256, DIRECT_CARD: directCard } },
      );
      assert.deepEqual(commentWrites.map(write => write.verb), expectedComment ? [expectedComment] : []);
      assert.equal(uploadedAssets.length, expectedUpload ? 1 : 0);
      assert.deepEqual(deletedAssets, [...expectedDeletes]);
      assert.deepEqual(ops, [...expectedOps]);
      if (expectedComment) assert.equal(commentWrites[0]?.body, directCard.trimEnd());
      if (expectedComment === "update") assert.equal(commentWrites[0]?.comment_id, 9);
    }

    // Concurrent createRelease 422 race falls back to getReleaseByTag.
    {
      let releaseLookups = 0;
      const uploadedAssets: string[] = [];
      const commentWrites: string[] = [];
      const github = {
        paginate: async () => [],
        rest: {
          pulls: { get: async () => ({ data: { state: "open", base: { ref: "main" }, head: { sha, repo: { full_name: "example/adg" } } } }) },
          repos: {
            getReleaseByTag: async () => {
              releaseLookups += 1;
              if (releaseLookups === 1) throw Object.assign(new Error("Not Found"), { status: 404 });
              return { data: { id: 88 } };
            },
            createRelease: async () => { throw Object.assign(new Error("Already exists"), { status: 422 }); },
            listReleaseAssets() {},
            deleteReleaseAsset: async () => {},
            uploadReleaseAsset: async ({ name }: { name: string }) => { uploadedAssets.push(name); },
          },
          issues: {
            listComments() {},
            createComment: async ({ body }: { body: string }) => { commentWrites.push(body); },
            updateComment: async () => {},
          },
        },
      };
      await run(
        req,
        github,
        { repo: { owner: "example", repo: "adg" }, issue: { number: 197 }, payload: { pull_request: { head: { sha } } } },
        { notice() {} },
        { env: { PREVIEW_DIR: dir, ASSET_NAME: assetName, EXPECTED_SHA256: expectedSha256, DIRECT_CARD: directCard } },
      );
      assert.equal(releaseLookups, 2);
      assert.deepEqual(uploadedAssets, [assetName]);
      assert.equal(commentWrites.length, 1);
    }

    // Failed replacement upload leaves previous-head asset and comment untouched.
    {
      const deletedAssets: number[] = [];
      const commentWrites: string[] = [];
      const github = {
        paginate: async (method: unknown) => (
          method === github.rest.repos.listReleaseAssets
            ? [{ id: 101, name: "adg-pr-197-bbbbbbb.tgz", state: "uploaded", size: 12 }]
            : [{ id: 9, body: marker, user: bot }]
        ),
        rest: {
          pulls: { get: async () => ({ data: { state: "open", base: { ref: "main" }, head: { sha, repo: { full_name: "example/adg" } } } }) },
          repos: {
            getReleaseByTag: async () => ({ data: { id: 77 } }),
            createRelease: async () => ({ data: { id: 77 } }),
            listReleaseAssets() {},
            deleteReleaseAsset: async ({ asset_id }: { asset_id: number }) => { deletedAssets.push(asset_id); },
            uploadReleaseAsset: async () => { throw new Error("upload failed"); },
          },
          issues: {
            listComments() {},
            createComment: async ({ body }: { body: string }) => { commentWrites.push(body); },
            updateComment: async ({ body }: { body: string }) => { commentWrites.push(body); },
          },
        },
      };
      await assert.rejects(
        () => run(
          req,
          github,
          { repo: { owner: "example", repo: "adg" }, issue: { number: 197 }, payload: { pull_request: { head: { sha } } } },
          { notice() {} },
          { env: { PREVIEW_DIR: dir, ASSET_NAME: assetName, EXPECTED_SHA256: expectedSha256, DIRECT_CARD: directCard } },
        ),
        /upload failed/,
      );
      assert.deepEqual(deletedAssets, []);
      assert.deepEqual(commentWrites, []);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PR preview cleanup deletes only the closed PR assets and marks the sticky comment expired", async () => {
  const workflow = YAML.parse(readFileSync(".github/workflows/pr-preview-cleanup.yml", "utf8"));
  const cardMod = await import(pathToFileURL(resolve(".github/pr-preview/card.mjs")).href);
  assert.deepEqual(workflow.on, { pull_request: { types: ["closed"] } });
  const job = workflow.jobs.cleanup;
  assert.match(job.if, /head\.repo\.full_name == github\.repository/);
  assert.deepEqual(job.permissions, { contents: "write", "pull-requests": "write" });
  assert.equal(
    job.steps.some((step: { uses?: string }) => step.uses?.startsWith("actions/checkout@")),
    false,
    "cleanup job must not check out PR code",
  );
  const script: string = job.steps[0].with.script;
  assert.ok(script.includes(cardMod.PREVIEW_ASSET_RE.toString()), "cleanup assetPattern must stay aligned with card.mjs");
  const run = new Function("github", "context", "core", `return (async () => {${script}\n})();`);

  const deletedAssets: number[] = [];
  const updatedComments: string[] = [];
  const sha = "c".repeat(40);
  const github = {
    paginate: async (method: unknown) => (
      method === github.rest.repos.listReleaseAssets
        ? [
          { id: 1, name: "adg-pr-233-aaaaaaa.tgz" },
          { id: 2, name: "adg-pr-23-aaaaaaa.tgz" },
          { id: 3, name: "rbbtsn0w-adg-1.1.0.tgz" },
        ]
        : [{ id: 55, user: { login: "github-actions[bot]" }, body: `${cardMod.CARD_MARKER}\n### PR dev preview` }]
    ),
    rest: {
      pulls: {
        get: async () => ({ data: { state: "closed", merged: true, head: { sha } } }),
      },
      repos: {
        getReleaseByTag: async () => ({ data: { id: 77 } }),
        listReleaseAssets() {},
        deleteReleaseAsset: async ({ asset_id }: { asset_id: number }) => { deletedAssets.push(asset_id); },
      },
      issues: {
        listComments() {},
        updateComment: async ({ body }: { body: string }) => { updatedComments.push(body); },
      },
    },
  };
  await run(github, {
    repo: { owner: "example", repo: "adg" },
    payload: { pull_request: { number: 233, merged: true, head: { sha } } },
  }, { notice() {} });
  assert.deepEqual(deletedAssets, [1]);
  assert.equal(updatedComments.length, 1);
  assert.match(updatedComments[0]!, /### PR dev preview \(expired\)/);
  assert.match(updatedComments[0]!, /This PR was merged/);
  assert.ok(updatedComments[0]!.includes("npm install -g @rbbtsn0w/adg@latest"));

  // Reopened PR skips stale closed-event cleanup without deleting assets or expiring comments.
  const reopenedDeletes: number[] = [];
  const reopenedUpdates: string[] = [];
  const reopenedGithub = {
    ...github,
    rest: {
      ...github.rest,
      pulls: { get: async () => ({ data: { state: "open", merged: false, head: { sha } } }) },
      repos: {
        ...github.rest.repos,
        deleteReleaseAsset: async ({ asset_id }: { asset_id: number }) => { reopenedDeletes.push(asset_id); },
      },
      issues: {
        ...github.rest.issues,
        updateComment: async ({ body }: { body: string }) => { reopenedUpdates.push(body); },
      },
    },
  };
  await run(reopenedGithub, {
    repo: { owner: "example", repo: "adg" },
    payload: { pull_request: { number: 233, merged: false, head: { sha } } },
  }, { notice() {} });
  assert.deepEqual(reopenedDeletes, []);
  assert.deepEqual(reopenedUpdates, []);
});

test("the registry preview publisher selects an uploaded artifact after a comment-only rerun", async () => {
  const workflow = YAML.parse(readFileSync(".github/workflows/pr-preview-publish.yml", "utf8"));
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.equal(workflow.on.workflow_dispatch.inputs.source_run_id.required, true);
  assert.deepEqual(workflow.permissions, {});
  const { publish, announce } = workflow.jobs;
  const gate = publish.if.replace(/\s+/g, " ").trim();
  assert.equal(gate, "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && vars.RELEASE_ENABLED == 'true'");
  assert.equal(publish.permissions["id-token"], "write");
  assert.equal(publish.permissions.packages, "write");
  assert.equal(publish.permissions.contents, "read");
  assert.equal(announce.permissions["id-token"], undefined);
  const checkouts = publish.steps.filter((step: { uses?: string }) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkouts.length, 1);
  assert.equal(checkouts[0].with.ref, "${{ github.workflow_sha }}");
  assert.equal(checkouts[0].with.path, "preview-tools");
  assert.equal(checkouts[0].with["persist-credentials"], false);
  const download = publish.steps.find((step: { uses?: string }) => step.uses?.startsWith("actions/download-artifact@"));
  assert.equal(download.with["artifact-ids"], "${{ steps.source.outputs.artifact }}");
  assert.equal(download.with["run-id"], "${{ inputs.source_run_id }}");
  assert.equal(download.with["merge-multiple"], true);
  const sourceStep = publish.steps.find((step: { id?: string }) => step.id === "source");
  assert.equal(sourceStep.env.SOURCE_RUN_ID, "${{ inputs.source_run_id }}");
  const verify = publish.steps.find((step: { id?: string }) => step.id === "verify");
  assert.ok(verify.run.includes('${PR_HEAD:0:7}'));
  assert.match(verify.run, /npm publish "\$archive" --ignore-scripts --access public --tag next --registry "\$registry"/);
  assert.match(verify.run, /registry\.mjs" verify-published "\$registry"/);
  const npm = publish.steps.find((step: { id?: string }) => step.id === "npm");
  const mirror = publish.steps.find((step: { id?: string }) => step.id === "mirror");
  assert.match(npm.run, /https:\/\/registry\.npmjs\.org$/m);
  assert.match(mirror.run, /https:\/\/npm\.pkg\.github\.com$/m);
  assert.equal(npm.env.NODE_AUTH_TOKEN, undefined);
  assert.equal(mirror.env.NODE_AUTH_TOKEN, "${{ github.token }}");
  assert.equal(announce.if, "needs.publish.outputs.npm == 'true' || needs.publish.outputs.github-packages == 'true'");

  const run = new Function("github", "context", "core", "process", `return (async () => {${sourceStep.with.script}\n})();`);
  const sha = "a".repeat(40);
  const artifact = (id: number, attempt: number, expired = false) =>
    ({id, name: `adg-pr-198-${sha}-attempt-${attempt}`, expired});
  const original = artifact(8, 1);
  const rebuilt = artifact(7, 2);
  for (const {artifacts, expected, stale, error} of [
    {artifacts: [original], expected: {number: 198, head: sha, artifact: 8, attempt: 1}},
    {artifacts: [original, rebuilt], expected: {number: 198, head: sha, artifact: 7, attempt: 2}},
    {artifacts: [original, artifact(7, 2, true)], expected: {number: 198, head: sha, artifact: 8, attempt: 1}},
    {artifacts: [original, rebuilt, artifact(9, 2)], error: /ambiguous/},
    {artifacts: [artifact(8, 1, true), artifact(9, 3)], error: /unavailable/},
    {artifacts: [original], stale: true, expected: {}},
  ]) {
    const outputs: Record<string, string | number> = {};
    const github = {
      paginate: async (method: unknown, options: { filter?: string }) => {
        if (method === github.rest.actions.listJobsForWorkflowRun) {
          assert.equal(options.filter, "all");
          return [
            ...[1, 2].map(run_attempt => ({name: "PR dev preview", run_id: 11, run_attempt, conclusion: "success",
              steps: [{name: "Upload verified preview", conclusion: "success"}]})),
            {name: "Announce PR dev preview", run_id: 11, run_attempt: 3, conclusion: "success"},
          ];
        }
        return artifacts;
      },
      rest: {
        actions: {
          getWorkflowRun: async ({run_id}: {run_id: number}) => {
            assert.equal(run_id, 11);
            return {data: {
              id: 11, path: ".github/workflows/ci.yml", event: "pull_request", conclusion: "success", run_attempt: 3,
              repository: {full_name: "example/adg"},
              head_sha: sha, head_repository: {id: 13, full_name: "example/adg"},
              pull_requests: [{number: 198, head: {sha}}],
            }};
          },
          listJobsForWorkflowRun() {},
          listWorkflowRunArtifacts() {},
        },
        pulls: {get: async () => ({data: {
          state: "open", base: {ref: "main", repo: {id: 13}},
          head: {sha: stale ? "b".repeat(40) : sha, repo: {id: 13}},
        }})},
      },
    };
    const resolve = () => run(github, {repo: {owner: "example", repo: "adg"}},
      {notice() {}, setOutput(key: string, value: string | number) { outputs[key] = value; }},
      {env: {SOURCE_RUN_ID: "11"}});
    if (error) await assert.rejects(resolve, error);
    else {
      await resolve();
      assert.deepEqual(outputs, expected);
    }
  }
});

test("the released preview card lists and gives commands for available registries", async () => {
  const workflow = YAML.parse(readFileSync(".github/workflows/pr-preview-publish.yml", "utf8"));
  const script = workflow.jobs.announce.steps[0].with.script;
  const run = new Function("github", "context", "process", `return (async () => {${script}\n})();`);
  const head = "b8c43a6" + "a".repeat(33);
  const version = "0.10.1-dev.pr152.b8c43a6";
  for (const [npm, mirror, stale] of [[true, true, false], [true, false, false], [false, true, false], [false, false, false], [true, true, true]]) {
    const cards: string[] = [];
    const github = {
      paginate: async () => [{ id: 9, user: { login: "github-actions[bot]" }, body: "<!-- adg-pr-dev-preview -->" }],
      rest: {
        pulls: { get: async () => ({ data: { state: "open", base: { ref: "main" }, head: { sha: stale ? "b".repeat(40) : head, repo: { full_name: "example/adg" } } } }) },
        issues: {
          listComments() {},
          updateComment: async ({ body, comment_id }: { body: string; comment_id: number }) => {
            assert.equal(comment_id, 9);
            cards.push(body);
          },
        },
      },
    };
    await run(github, { repo: { owner: "example", repo: "adg" } },
      { env: { PR_NUMBER: "152", PR_HEAD: head, SOURCE_RUN_ID: "11", ARTIFACT_ID: "7", VERSION: version,
        NPM_AVAILABLE: String(npm), MIRROR_AVAILABLE: String(mirror),
        NPM_NEXT: String(npm), MIRROR_NEXT: "false", ATTEMPT: "2", SHA256: "c".repeat(64) } });
    assert.equal(cards.length, (npm || mirror) && !stale ? 1 : 0);
    if (cards.length === 0) continue;
    const card = cards[0]!;
    const expectedHeading = npm
      ? "### PR dev preview (published to npm)"
      : "### PR dev preview (published to GitHub Packages)";
    assert.ok(card.startsWith(`<!-- adg-pr-dev-preview -->\n<!-- verified-registry-preview:${head} -->\n${expectedHeading}\n`),
      "the published preview header should match available registries");
    const tryHeading = "#### Quick try (zero install)";
    const switchHeading = "#### Install globally (and revert when done)";
    const detailsHeading = "<summary>Registry status, `next` channel, and build archive checksum</summary>";
    const tryAt = card.indexOf(tryHeading);
    const switchAt = card.indexOf(switchHeading);
    const detailsAt = card.indexOf(detailsHeading);
    assert.ok(tryAt > 0 && switchAt > tryAt && detailsAt > switchAt,
      "quick try and global install/revert should precede collapsed registry details");
    const spec = `@rbbtsn0w/adg@${version}`;
    const trial = npm
      ? `npx ${spec} --version`
      : `NPM_CONFIG_USERCONFIG="$preview_config" npm exec --package=${spec} -- adg --version`;
    const switchCommand = npm
      ? `adg update --tag ${version}`
      : `NPM_CONFIG_USERCONFIG="$preview_config" npm install -g ${spec}`;
    assert.ok(card.slice(tryAt, switchAt).includes(trial));
    assert.ok(card.slice(switchAt, detailsAt).includes(switchCommand));
    assert.ok(card.slice(switchAt, detailsAt).includes("npm install -g @rbbtsn0w/adg@latest"));
    assert.doesNotMatch(card.slice(0, detailsAt), /adg update --dev|@rbbtsn0w\/adg@next/);
    assert.match(card.slice(detailsAt), /`adg update --dev` follows the shared `next` tag/);
    assert.match(card.slice(detailsAt), /any PR/);
    assert.ok(card.includes("/commit/" + head));
    assert.ok(card.includes("/actions/runs/11/artifacts/7"));
    assert.ok(card.includes(", extract it, and run "));
    assert.ok(card.includes("inside the extracted folder."));
    assert.equal(card.includes("| **npm** |"), npm);
    assert.equal(card.includes("| **GitHub Packages** |"), mirror);
    assert.equal(card.includes(`npx @rbbtsn0w/adg@${version} --version`), npm);
    assert.equal(card.includes(`adg update --tag ${version}`), npm);
    assert.equal(card.includes("`read:packages`"), !npm && mirror);
    assert.equal(card.includes(`<summary>Install this exact version directly with npm</summary>`), npm);
    assert.equal(card.includes("@rbbtsn0w:registry=https://npm.pkg.github.com"), !npm && mirror);
    assert.doesNotMatch(card, /--registry=https:\/\/npm\.pkg\.github\.com/);
    assert.equal(card.includes(`| **npm** | \`${spec}\` | Observed pointing here |`), npm);
    assert.equal(card.includes(`| **GitHub Packages** | \`${spec}\` | Unconfirmed |`), mirror);
    assert.match(card, /packaging attempt `2`/);
    assert.ok(card.includes("c".repeat(64)));
  }
});

test("dependabot targets main and groups dependencies to avoid PR surges", () => {
  const dependabotRaw = readFileSync(resolve(".github/dependabot.yml"), "utf8");
  const dependabot = YAML.parse(dependabotRaw) as {
    updates: Array<{
      "package-ecosystem": string;
      "target-branch": string;
      "open-pull-requests-limit": number;
      schedule: { interval: string; day?: string };
      groups?: Record<string, { patterns: string[] }>;
    }>;
  };

  assert.equal(dependabot.updates.length, 2);

  const npm = dependabot.updates.find((u) => u["package-ecosystem"] === "npm");
  assert.ok(npm, "npm ecosystem entry exists");
  assert.equal(npm["target-branch"], "main");
  assert.equal(npm["open-pull-requests-limit"], 5);
  assert.equal(npm.schedule.interval, "weekly");
  assert.equal(npm.schedule.day, "wednesday");
  assert.ok(npm.groups?.opentelemetry);
  assert.ok(npm.groups?.["semantic-release"]);
  assert.ok(npm.groups?.types);
  assert.ok(npm.groups?.dependencies);

  const actions = dependabot.updates.find((u) => u["package-ecosystem"] === "github-actions");
  assert.ok(actions, "github-actions ecosystem entry exists");
  assert.equal(actions["target-branch"], "main");
  assert.equal(actions["open-pull-requests-limit"], 5);
  assert.equal(actions.schedule.interval, "weekly");
  assert.equal(actions.schedule.day, "wednesday");
  assert.ok(actions.groups?.actions);


});

test("PR target validation uses each stack member's own refs", () => {
  const workflow = readFileSync(resolve(".github/workflows/pr-target.yml"), "utf8");
  assert.match(workflow, /\$\{\{\s*github\.event\.pull_request\.base\.ref\s*\}\}/);
  assert.match(workflow, /\$\{\{\s*github\.event\.pull_request\.head\.ref\s*\}\}/);
  assert.doesNotMatch(workflow, /\$\{\{\s*github\.(?:base_ref|head_ref)\s*\}\}/);
});

test("only a current native stack rooted at main permits an intermediate base", () => {
  const workflow = YAML.parse(readFileSync(resolve(".github/workflows/pr-target.yml"), "utf8"));
  const step = workflow.jobs["check-base-branch"].steps[0];
  const member = {
    base: { ref: "parent" }, head: { ref: "child", sha: "abc" },
    stack: { base: { ref: "main" }, position: 2, size: 3 },
  };
  const run = (response: unknown, base = "parent") => spawnSync(process.execPath, ["-e", `
    globalThis.fetch = async () => {
      if (process.env.BASE === "main") process.exit(2);
      return { ok: true, json: async () => (${JSON.stringify(response)}) };
    };
    ${step.run}
  `], { env: { BASE: base, HEAD: "child", SHA: "abc" }, encoding: "utf8" }).status;
  assert.equal(step.shell, "node {0}");
  assert.equal(run(null, "main"), 0);
  assert.equal(run(member), 0);
  assert.equal(run({ ...member, stack: null }), 1);
  assert.equal(run({ ...member, stack: { ...member.stack, base: { ref: "other" } } }), 1);
  assert.equal(run({ ...member, stack: { ...member.stack, position: 1 } }), 1);
  assert.equal(run({ ...member, head: { ...member.head, sha: "old" } }), 1);
  assert.equal(run(member, "old-parent"), 1);
});

test("maintenance scripts preserve Windows process and filesystem semantics", () => {
  const packageSmoke = readFileSync(resolve("scripts/check-package-smoke.mjs"), "utf8");
  const vendorUpstream = readFileSync(resolve("scripts/check-vendor-upstream.mjs"), "utf8");
  assert.match(packageSmoke, /shell:\s*process\.platform === "win32"/);
  assert.match(packageSmoke, /USERPROFILE:\s*scratch/);
  assert.match(vendorUpstream, /shell:\s*process\.platform === "win32"/);
  assert.match(vendorUpstream, /process\.platform === "win32" \? "junction" : "dir"/);

});
