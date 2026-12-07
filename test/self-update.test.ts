import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, normalize } from "node:path";
import { create as createTar } from "tar";
import { spawnAdg } from "./sandbox-helpers.mjs";

const currentVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const previewVersion = "2.3.4-dev.pr210.bbad6c7";

import {
  formatSelfUpdateResult,
  formatSelfUpdateStart,
  PACKAGE_NAME,
  parseSelfUpdateArgs,
  selfUpdateCommand,
  selfUpdateFailureHint,
  selfUpdateHint,
  selfUpdateInvocation,
  selfUpdateTarget,
  SELF_UPDATE_USAGE,
} from "../src/self-update.ts";

function runUpdateFixture({
  activeVersion = "1.0.4",
  installedVersion = "1.0.4",
  installStatus = 0,
  listingStatus = 0,
  nextResponse = JSON.stringify(previewVersion),
  viewStatus = 0,
} = {}, args = ["update"]) {
  const root = mkdtempSync(join(tmpdir(), "adg-self-update-test-"));
  try {
    const fixture = join(root, "fixture.mjs");
    const calls = join(root, "calls.jsonl");
    const state = join(root, "state");
    mkdirSync(join(state, "adg"), { recursive: true });
    writeFileSync(join(state, "adg", "update-check.json"), JSON.stringify({ latestVersion: "0.0.0", checkedAt: new Date().toISOString() }));
    writeFileSync(calls, "");
    writeFileSync(fixture, `
      import { appendFileSync } from "node:fs";
      const [program, ...args] = process.argv.slice(2);
      appendFileSync(process.env.ADG_TEST_CALLS, JSON.stringify([program, ...args]) + "\\n");
      if (program === "adg") console.log(process.env.ADG_TEST_ACTIVE_VERSION);
      else if (args[0] === "install") {
        console.log("changed 33 packages");
        console.error("npm warn example package warning");
        process.exitCode = Number(process.env.ADG_TEST_INSTALL_STATUS);
      } else if (args[0] === "view") {
        console.log(process.env.ADG_TEST_NEXT_RESPONSE);
        process.exitCode = Number(process.env.ADG_TEST_VIEW_STATUS);
      } else if (args[0] === "ls") {
        const status = Number(process.env.ADG_TEST_LISTING_STATUS);
        const listing = { dependencies: { "@rbbtsn0w/adg": { version: process.env.ADG_TEST_INSTALLED_VERSION } } };
        if (status) {
          listing.error = { code: "ELSPROBLEMS" };
          console.error("npm error code ELSPROBLEMS");
        }
        console.log(JSON.stringify(listing));
        process.exitCode = status;
      } else process.exitCode = 2;
    `);
    for (const program of ["npm", "adg"]) {
      if (process.platform === "win32") {
        writeFileSync(join(root, `${program}.cmd`), `@echo off\r\n"%ADG_TEST_NODE%" "%ADG_TEST_FIXTURE%" ${program} %*\r\n`);
      } else {
        writeFileSync(join(root, program), `#!/bin/sh\nexec "$ADG_TEST_NODE" "$ADG_TEST_FIXTURE" ${program} "$@"\n`, { mode: 0o755 });
      }
    }
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
    const { result } = spawnAdg(args, {
      cwd: root,
      isolationRoot: root,
      timeout: 30_000,
      env: {
        [pathKey]: `${root}${delimiter}${process.env[pathKey] ?? ""}`,
        XDG_STATE_HOME: state,
        DISABLE_TELEMETRY: "1",
        ADG_TEST_ACTIVE_VERSION: activeVersion,
        ADG_TEST_INSTALLED_VERSION: installedVersion,
        ADG_TEST_NEXT_RESPONSE: nextResponse,
        ADG_TEST_VIEW_STATUS: String(viewStatus),
        ADG_TEST_INSTALL_STATUS: String(installStatus),
        ADG_TEST_LISTING_STATUS: String(listingStatus),
        ADG_TEST_NODE: process.execPath,
        ADG_TEST_FIXTURE: fixture,
        ADG_TEST_CALLS: calls,
      },
    });
    const commands = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    return { result, commands };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("adg update confirms the installed version on PATH and keeps npm warnings", () => {
  const { result, commands } = runUpdateFixture();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(commands, [
    ["npm", "install", "-g", "@rbbtsn0w/adg@latest", "--no-fund"],
    ["npm", "ls", "--global", "--depth=0", "--json", "@rbbtsn0w/adg"],
    ["adg", "--version"],
  ]);
  assert.match(result.stderr, /Updated ADG .* → 1\.0\.4/);
  assert.match(result.stderr, /npm warn example package warning/);
  assert.doesNotMatch(result.stdout, /changed 33 packages/);
});

test("adg update verifies the executable installed by real npm", { timeout: 45_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "adg-self-update-npm-"));
  try {
    const version = "2.3.4";
    const pkg = join(root, "package");
    const archive = join(root, "ADG update fixture.tgz");
    const prefix = join(root, "global prefix");
    const binDir = process.platform === "win32" ? prefix : join(prefix, "bin");
    const calls = join(root, "version-check.txt");
    const userConfig = join(root, "npmrc");
    mkdirSync(pkg);
    writeFileSync(userConfig, "");
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version, bin: { adg: "adg.cjs" } }));
    writeFileSync(join(pkg, "adg.cjs"), `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.ADG_TEST_VERSION_CHECK, process.argv[2]);\nconsole.log(${JSON.stringify(version)});\n`, { mode: 0o755 });
    await createTar({ cwd: root, file: archive, gzip: true }, ["package"]);

    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
    const npmBinDir = process.env.ADG_TEST_NPM_BIN_DIR;
    const { result } = spawnAdg(["update", "--tag", `file:${archive}`], {
      cwd: root,
      isolationRoot: root,
      timeout: 30_000,
      env: {
        [pathKey]: [binDir, npmBinDir && normalize(npmBinDir), process.env[pathKey]].filter(Boolean).join(delimiter),
        DISABLE_TELEMETRY: "1",
        ADG_TEST_VERSION_CHECK: calls,
        npm_config_prefix: prefix,
        npm_config_userconfig: userConfig,
        npm_config_cache: join(root, "npm-cache"),
        npm_config_offline: "true",
        npm_config_audit: "false",
        npm_config_ignore_scripts: "true",
      },
    });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stderr, /Updated ADG .* → 2\.3\.4/);
    assert.equal(readFileSync(calls, "utf8"), "--version");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("adg update verifies a valid npm listing even when npm reports dependency problems", () => {
  const { result, commands } = runUpdateFixture({ listingStatus: 1 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(commands.at(-1), ["adg", "--version"]);
  assert.match(result.stderr, /npm error code ELSPROBLEMS/);
  assert.match(result.stderr, /Updated ADG .* → 1\.0\.4/);
});

test("adg update reports PATH shadowing after npm installs the target", () => {
  const { result } = runUpdateFixture({ activeVersion: "1.0.3" }, ["update", "--tag", "1.0.4"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Installed ADG 1\.0\.4, but PATH runs 1\.0\.3/);
  assert.doesNotMatch(result.stderr, /Updated ADG/);
});

test("adg update leaves npm diagnostics and its status intact when install fails", () => {
  const { result, commands } = runUpdateFixture({ installStatus: 7 });
  assert.equal(result.status, 7);
  assert.equal(commands.length, 1, "failed installation must not start verification");
  assert.match(result.stderr, /npm warn example package warning/);
  assert.match(result.stderr, /update failed/);
});

for (const flag of ["--dev", "-d"]) {
  test(`adg update ${flag} resolves next and installs the exact preview`, () => {
    const { result, commands } = runUpdateFixture({ activeVersion: previewVersion, installedVersion: previewVersion }, ["update", flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(commands, [
      ["npm", "view", "--global", "@rbbtsn0w/adg@next", "version", "--json", "--prefer-online", "--fetch-retries=0"],
      ["npm", "install", "-g", `@rbbtsn0w/adg@${previewVersion}`, "--no-fund"],
      ["npm", "ls", "--global", "--depth=0", "--json", "@rbbtsn0w/adg"],
      ["adg", "--version"],
    ]);
    assert.match(result.stderr, /Updated ADG .* → 2\.3\.4-dev\.pr210\.bbad6c7/);
  });

  test(`adg update ${flag} --dry-run does not invoke npm or verify PATH`, () => {
    const { result, commands } = runUpdateFixture({}, ["update", "--dry-run", flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(commands, []);
    assert.match(result.stdout, /would resolve @rbbtsn0w\/adg@next/);
  });
}

// (Regression: the PR #210 preview remained on next after a newer stable release.)
test("adg update --dev refuses a stale next tag before installation", () => {
  const stale = `${currentVersion}-dev.pr210.bbad6c7`;
  const { result, commands } = runUpdateFixture({ nextResponse: JSON.stringify(stale) }, ["update", "--dev"]);
  assert.equal(result.status, 1);
  assert.deepEqual(commands.map(([, command]) => command), ["view"]);
  assert.ok(result.stderr.includes(`next points to ADG ${stale}, which is older than ${currentVersion}`), result.stderr);
  assert.match(result.stderr, /PR's preview card/);
});

test("adg update --dev leaves the installed version alone when next cannot be resolved", () => {
  for (const options of [{ viewStatus: 1 }, { nextResponse: '["2.3.4"]' }, { nextResponse: "" }]) {
    const { result, commands } = runUpdateFixture(options, ["update", "--dev"]);
    assert.equal(result.status, 1);
    assert.deepEqual(commands.map(([, command]) => command), ["view"]);
    assert.match(result.stderr, /Could not resolve npm's next tag/);
  }
});

test("adg update --dev reports when npm installed a different version than the resolved preview", () => {
  const { result, commands } = runUpdateFixture({}, ["update", "--dev"]);
  assert.equal(result.status, 1);
  assert.deepEqual(commands.map(([, command]) => command), ["view", "install", "ls"]);
  assert.ok(result.stderr.includes(`npm reports ADG 1.0.4 after installing selected preview ${previewVersion}`));
  assert.doesNotMatch(result.stderr, /Updated ADG/);
});

test("adg update --tag pins a historical preview even when --dev is present", () => {
  const historical = "0.1.0-dev.pr210.bbad6c7";
  const { result, commands } = runUpdateFixture({ activeVersion: historical, installedVersion: historical },
    ["update", "--dev", "--tag", historical]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(commands[0], ["npm", "install", "-g", `@rbbtsn0w/adg@${historical}`, "--no-fund"]);
});

test("parseSelfUpdateArgs defaults to stable update", () => {
  assert.deepEqual(parseSelfUpdateArgs([]), {
    beta: false,
    dev: false,
    tag: undefined,
    dryRun: false,
    help: false,
  });
});

test("parseSelfUpdateArgs accepts beta flags and help", () => {
  assert.deepEqual(parseSelfUpdateArgs(["--beta"]), {
    beta: true,
    dev: false,
    tag: undefined,
    dryRun: false,
    help: false,
  });
  assert.deepEqual(parseSelfUpdateArgs(["-b"]), {
    beta: true,
    dev: false,
    tag: undefined,
    dryRun: false,
    help: false,
  });
  assert.deepEqual(parseSelfUpdateArgs(["--help"]), {
    beta: false,
    dev: false,
    tag: undefined,
    dryRun: false,
    help: true,
  });
});

test("parseSelfUpdateArgs accepts dev, tag, and dry-run flags", () => {
  assert.deepEqual(parseSelfUpdateArgs(["--dev"]), {
    beta: false,
    dev: true,
    tag: undefined,
    dryRun: false,
    help: false,
  });
  assert.deepEqual(parseSelfUpdateArgs(["--tag", "0.8.0-dev.pr42.abcdef1"]), {
    beta: false,
    dev: false,
    tag: "0.8.0-dev.pr42.abcdef1",
    dryRun: false,
    help: false,
  });
  assert.deepEqual(parseSelfUpdateArgs(["-t", "next"]), {
    beta: false,
    dev: false,
    tag: "next",
    dryRun: false,
    help: false,
  });
  assert.deepEqual(parseSelfUpdateArgs(["--tag=canary"]), {
    beta: false,
    dev: false,
    tag: "canary",
    dryRun: false,
    help: false,
  });
  assert.deepEqual(parseSelfUpdateArgs(["--dry-run"]), {
    beta: false,
    dev: false,
    tag: undefined,
    dryRun: true,
    help: false,
  });
});

test("parseSelfUpdateArgs rejects missing tag argument", () => {
  assert.throws(() => parseSelfUpdateArgs(["--tag"]), /requires a version or dist-tag/);
  assert.throws(() => parseSelfUpdateArgs(["--tag", "--dev"]), /requires a version or dist-tag/);
  assert.throws(() => parseSelfUpdateArgs(["--tag="]), /requires a version or dist-tag/);
});

test("parseSelfUpdateArgs rejects unknown flags and positionals", () => {
  assert.throws(() => parseSelfUpdateArgs(["--nope"]), /unknown flag/);
  assert.throws(() => parseSelfUpdateArgs(["beta"]), /takes no positional arguments/);
});

test("selfUpdateTarget chooses npm dist-tags and versions", () => {
  assert.equal(selfUpdateTarget(false), "latest");
  assert.equal(selfUpdateTarget(true), "beta");
  assert.equal(selfUpdateTarget({ beta: true }), "beta");
  assert.equal(selfUpdateTarget({ dev: true }), "next");
  assert.equal(selfUpdateTarget({ tag: "0.8.0-dev.pr1.1234567" }), "0.8.0-dev.pr1.1234567");
  assert.equal(selfUpdateTarget({ tag: "custom-tag", dev: true }), "custom-tag");
});

test("selfUpdateCommand builds the npm install invocation", () => {
  assert.deepEqual(selfUpdateCommand(false), {
    command: "npm",
    args: ["install", "-g", "@rbbtsn0w/adg@latest", "--no-fund"],
  });
  assert.deepEqual(selfUpdateCommand(true), {
    command: "npm",
    args: ["install", "-g", "@rbbtsn0w/adg@beta", "--no-fund"],
  });
  assert.deepEqual(selfUpdateCommand({ dev: true }), {
    command: "npm",
    args: ["install", "-g", "@rbbtsn0w/adg@next", "--no-fund"],
  });
  assert.deepEqual(selfUpdateCommand({ tag: "0.8.0-dev.pr5.fedcba9" }), {
    command: "npm",
    args: ["install", "-g", "@rbbtsn0w/adg@0.8.0-dev.pr5.fedcba9", "--no-fund"],
  });
});

test("Windows uses cmd shims with quoted arguments while other platforms use the executable directly", () => {
  const { command, args } = selfUpdateCommand({ tag: ">=1.0.0 <2.0.0" });
  assert.deepEqual(selfUpdateInvocation(command, args, "win32"), {
    command: "cmd.exe",
    args: ["/d", "/s", "/v:off", "/c", 'npm "install" "-g" "@rbbtsn0w/adg@>=1.0.0 <2.0.0" "--no-fund"'],
    windowsVerbatimArguments: true,
  });
  assert.deepEqual(selfUpdateInvocation("adg", ["--version"], "darwin"), {
    command: "adg", args: ["--version"], windowsVerbatimArguments: false,
  });
  assert.throws(() => selfUpdateInvocation("npm", ["percent%"], "win32"), /unsupported by the Windows command shell/);
});

test("selfUpdateHint maps stable, beta, and dev notices to adg update commands", () => {
  assert.equal(selfUpdateHint("1.0.0"), "adg update");
  assert.equal(selfUpdateHint("1.0.0-beta.2"), "adg update --beta");
  assert.equal(selfUpdateHint("1.0.0-dev.pr4.abcdef0"), "adg update --dev");
  assert.equal(
    selfUpdateHint("1.0.0-alpha.1"),
    "adg update --tag 1.0.0-alpha.1",
  );
});

test("SELF_UPDATE_USAGE documents stable, beta, dev, tag, and dry-run forms", () => {
  assert.match(SELF_UPDATE_USAGE, /adg update/);
  assert.match(SELF_UPDATE_USAGE, /--beta/);
  assert.match(SELF_UPDATE_USAGE, /--dev/);
  assert.match(SELF_UPDATE_USAGE, /adg update -d\b/);
  assert.match(SELF_UPDATE_USAGE, /--tag/);
  assert.match(SELF_UPDATE_USAGE, /--dry-run/);
});

// `adg update` used to print nothing of its own: npm install -g is silent for
// several seconds, so the command named "update" looked hung at t=0.
test("formatSelfUpdateStart states the current version and channel", () => {
  assert.equal(formatSelfUpdateStart("0.7.1", false), "Updating ADG 0.7.1 from latest…");
});

test("formatSelfUpdateStart reflects the beta channel", () => {
  assert.equal(formatSelfUpdateStart("0.7.1", true), "Updating ADG 0.7.1 from beta…");
});

test("formatSelfUpdateResult reports outcome and elapsed time", () => {
  assert.equal(formatSelfUpdateResult(4200, { from: "1.0.3", to: "1.0.4" }), "Updated ADG 1.0.3 → 1.0.4 · 4.2s");
  assert.equal(formatSelfUpdateResult(700, { from: "1.0.4", to: "1.0.4" }), "ADG 1.0.4 is active · 0.7s");
  assert.equal(formatSelfUpdateResult(1500), "update failed · 1.5s");
});

test("selfUpdateFailureHint gives a runnable next step", () => {
  const hint = selfUpdateFailureHint(false);
  assert.match(hint, /npm install -g @rbbtsn0w\/adg@latest/);
  assert.match(hint, /EACCES/);
});
