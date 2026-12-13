import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initTestGitRepo, tmp } from "./helpers.ts";
import { spawnAdg } from "./sandbox-helpers.mjs";

test("skills add --json emits one JSON value and installs locally through ADG", () => {
  const project = tmp();
  try {
    const source = join(project, "source");
    mkdirSync(source);
    writeFileSync(join(source, "SKILL.md"),
      "---\nname: json-fixture\ndescription: JSON install fixture\n---\n\n# Fixture\n");
    const { result } = spawnAdg(["skills", "add", source,
      "--json", "-y", "--agent", "codex"], {
      cwd: project,
      isolationRoot: join(project, "isolation"),
      env: { DISABLE_TELEMETRY: "1" },
      timeout: 30_000,
    });

    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /\x1b\[/);
    const output = JSON.parse(result.stdout);
    assert.ok(Array.isArray(output));
    assert.equal(output.length, 1);
    assert.match(readFileSync(join(project, ".agents", "skills", "json-fixture", "SKILL.md"),
      "utf8"), /# Fixture/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("remote root skills retain the single-file boundary and skip unchanged updates", () => {
  const project = tmp();
  const source = tmp();
  try {
    initTestGitRepo(source);
    writeFileSync(join(source, "SKILL.md"),
      "---\nname: root-fixture\ndescription: Remote root fixture\n---\n\n# Root\n");
    writeFileSync(join(source, "unrelated.txt"), "Not part of the installed root skill\n");
    execFileSync("git", ["-C", source, "add", "."]);
    execFileSync("git", ["-C", source, "commit", "-qm", "test: add root fixture"]);
    const run = (args: string[]) => spawnAdg(["skills", ...args], {
      cwd: project,
      isolationRoot: join(project, "isolation"),
      env: { DISABLE_TELEMETRY: "1" },
      timeout: 30_000,
    }).result;
    const added = run(["add", pathToFileURL(source).href, "--json", "-y", "--agent", "codex"]);
    assert.equal(added.status, 0, added.stderr);
    assert.equal(existsSync(join(project, ".agents", "skills", "root-fixture", "unrelated.txt")), false);

    const updated = run(["update", "--project", "-y"]);
    assert.equal(updated.status, 0, updated.stderr);
    assert.match(updated.stdout, /All project skills are up to date/);
    assert.doesNotMatch(updated.stdout, /Updating root-fixture/);
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  }
});

test("frozen restore replays the locked Git revision and keeps lock bytes unchanged", () => {
  const project = tmp();
  const repo = tmp();
  try {
    initTestGitRepo(repo);
    const folder = join(repo, "skills", "pinned");
    mkdirSync(folder, { recursive: true });
    const publishFixture = (body: string) => {
      writeFileSync(join(folder, "SKILL.md"), `---\nname: pinned\ndescription: Fixture\n---\n${body}\n`);
      execFileSync("git", ["-C", repo, "add", "."]);
      execFileSync("git", ["-C", repo, "commit", "-qm", "test: change fixture"]);
    };
    const run = (...args: string[]) => spawnAdg(["skills", ...args], {
      cwd: project, isolationRoot: join(project, "isolation"),
      // Node 23 and early 24 warn for the source runner before the CLI starts.
      env: { DISABLE_TELEMETRY: "1", NODE_OPTIONS: "--disable-warning=ExperimentalWarning" }, timeout: 30000,
    }).result;
    publishFixture("first");
    const added = run("add", pathToFileURL(repo).href, "--quiet", "-y", "-a", "codex");
    assert.equal(added.status, 0, added.stderr);
    assert.equal(added.stdout.trim(), "");
    assert.equal(added.stderr.trim(), "");
    const file = join(project, "skills-lock.json");
    const lock = readFileSync(file, "utf8");
    assert.equal(JSON.parse(lock).skills.pinned.commit,
      execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());
    publishFixture("second");
    const installed = join(project, ".agents", "skills", "pinned");
    rmSync(installed, { recursive: true });
    const restored = run("install", "--frozen-lockfile", "-a", "codex");
    assert.equal(restored.status, 0, restored.stdout + restored.stderr);
    assert.match(readFileSync(join(installed, "SKILL.md"), "utf8"), /first/);
    assert.equal(readFileSync(file, "utf8"), lock);
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("use requires separate OpenClaw consent even with audit bypass", () => {
  const project = tmp();
  try {
    const { result } = spawnAdg(["skills", "use", "OpenClaw/fixture", "--bypass-audit"], {
      cwd: project, isolationRoot: join(project, "isolation"), timeout: 10000,
      env: { PATH: project, DISABLE_TELEMETRY: "1" },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--dangerously-accept-openclaw-risks/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("Eve restore keeps locked subagents on fetch and relink without adding the root", () => {
  const project = tmp(), repo = tmp();
  try {
    initTestGitRepo(repo);
    const folder = join(repo, "skills/demo");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "SKILL.md"), "---\nname: demo\ndescription: Fixture\nallowed-tools: Read\n---\n# Demo\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "test: Eve fixture"]);
    const run = (...args: string[]) => {
      const { result } = spawnAdg(["skills", ...args], {
        cwd: project, isolationRoot: join(project, "sandbox"), timeout: 30000,
        env: { HOME: project, USERPROFILE: project, DISABLE_TELEMETRY: "1" },
      });
      assert.equal(result.status, 0, result.stderr + result.stdout);
    };
    const sub = join(project, "agent/subagents/research/skills/demo");
    mkdirSync(join(project, "agent/subagents/research"), { recursive: true });
    run("add", pathToFileURL(repo).href, "--agent", "eve", "--subagent", "research", "-y");
    const lock = join(project, "skills-lock.json");
    const entry = () => JSON.parse(readFileSync(lock, "utf8")).skills.demo;
    assert.deepEqual(entry().subagents, ["research"]);
    assert.ok(existsSync(join(sub, "SKILL.md")));
    for (const [frozen, fetch] of [[true, true], [false, true], [true, false]]) {
      rmSync(sub, { recursive: true });
      if (fetch) {
        rmSync(join(project, ".agents/skills/demo"), { recursive: true, force: true });
      }
      const before = readFileSync(lock);
      run("install", "--agent", "eve", frozen ? "--frozen-lockfile" : "--no-frozen-lockfile");
      assert.ok(existsSync(join(sub, "SKILL.md")));
      assert.ok(!existsSync(join(project, "agent/skills/demo")));
      assert.deepEqual(entry().subagents, ["research"]);
      if (frozen) assert.deepEqual(readFileSync(lock), before);
    }
    assert.ok(entry().eveHash);
    run("remove", "demo", "--agent", "eve", "-y");
    assert.ok(!existsSync(sub));
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("case-only aliases survive both frozen and writable restoration", () => {
  const project = tmp(), repo = tmp();
  try {
    initTestGitRepo(repo);
    mkdirSync(join(repo, "skills/demo"), { recursive: true });
    writeFileSync(join(repo, "skills/demo/SKILL.md"), "---\nname: Demo\ndescription: Fixture\n---\n# Demo\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "test: case alias"]);
    const run = (...args: string[]) => {
      const { result } = spawnAdg(["skills", ...args, "--agent", "codex", "-y"], {
        cwd: project, isolationRoot: join(project, "sandbox"), timeout: 30000,
        env: { HOME: project, USERPROFILE: project, DISABLE_TELEMETRY: "1" },
      });
      assert.equal(result.status, 0, result.stderr + result.stdout);
    };
    run("add", pathToFileURL(repo).href, "--rename", "demo");
    const folder = join(project, ".agents/skills/demo");
    for (const flag of ["--frozen-lockfile", "--no-frozen-lockfile"]) {
      rmSync(folder, { recursive: true });
      run("install", flag);
      const { skills } = JSON.parse(readFileSync(join(project, "skills-lock.json"), "utf8"));
      assert.deepEqual(Object.keys(skills), ["demo"]);
      assert.equal(skills.demo.skillName, "Demo");
      assert.match(readFileSync(join(folder, "SKILL.md"), "utf8"), /^name: demo$/m);
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a downloaded Eve update refreshes transformed receipts for removal", async () => {
  const project = tmp();
  try {
    const url = "https://downloads.example.com/demo/SKILL.md";
    const mock = join(project, "download.mjs");
    writeFileSync(mock, `
      globalThis.fetch = async url => String(url) === ${JSON.stringify(url)}
        ? new Response("---\\nname: demo\\ndescription: Fixture\\nallowed-tools: Read\\n---\\nUpdated\\n")
        : new Response(null, { status: 404 });
    `);
    const folder = join(project, "agent/skills/demo");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "SKILL.md"), "---\nname: demo\ndescription: Fixture\n---\nprevious");
    writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { eve: "*" } }));
    const lock = join(project, "skills-lock.json");
    writeFileSync(lock, JSON.stringify({ version: 2, skills: { demo: {
      source: url, sourceUrl: url, sourceType: "download", subagents: [""], installMode: "copy", computedHash: "old", eveHash: "previous",
    } } }));
    const run = (...args: string[]) => {
      const { result } = spawnAdg(["skills", ...args], {
        cwd: project, isolationRoot: join(project, "sandbox"), timeout: 30000,
        env: { HOME: project, USERPROFILE: project, DISABLE_TELEMETRY: "1",
          NODE_OPTIONS: "--import=" + pathToFileURL(mock).href },
      });
      assert.equal(result.status, 0, result.stderr + result.stdout);
    };
    run("update", "-p", "-y");
    assert.match(readFileSync(join(folder, "SKILL.md"), "utf8"), /Updated/);
    const { computeSkillFolderHash } = await import("../vendor/skills/src/skills/hash.ts");
    const entry = JSON.parse(readFileSync(lock, "utf8")).skills.demo;
    assert.equal(entry.eveHash, await computeSkillFolderHash(folder));
    assert.notEqual(entry.eveHash, entry.computedHash);
    run("remove", "demo", "--agent", "eve", "-y");
    assert.equal(existsSync(folder), false);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("well-known Eve installs retain portable hashes across frozen restore", async () => {
  const project = tmp();
  try {
    const mock = join(project, "well-known.mjs");
    const content = "---\nname: demo\ndescription: Fixture\nallowed-tools: Read\n---\nBody\n";
    writeFileSync(mock, `
      globalThis.fetch = async url => {
        const path = new URL(url).pathname;
        if (path === "/.well-known/skills/index.json") return Response.json({
          skills: [{ name: "demo", description: "Fixture", files: ["SKILL.md"] }]
        });
        if (path === "/.well-known/skills/demo/SKILL.md") return new Response(${JSON.stringify(content)});
        return new Response(null, { status: 404 });
      };
    `);
    const run = (...args: string[]) => {
      const { result } = spawnAdg(["skills", ...args, "--agent", "eve", "-y"], {
        cwd: project, isolationRoot: join(project, "sandbox"), timeout: 30000,
        env: { HOME: project, USERPROFILE: project, DISABLE_TELEMETRY: "1",
          NODE_OPTIONS: "--import=" + pathToFileURL(mock).href },
      });
      assert.equal(result.status, 0, result.stderr + result.stdout);
    };
    run("add", "https://skills.example.com");
    const path = join(project, "agent/skills/demo");
    const { hashSkillFiles, computeSkillFolderHash } = await import("../vendor/skills/src/skills/hash.ts");
    const lock = join(project, "skills-lock.json");
    const before = readFileSync(lock, "utf8");
    const entry = JSON.parse(before).skills.demo;
    assert.equal(entry.computedHash, hashSkillFiles([{ path: "SKILL.md", content }]));
    assert.equal(entry.eveHash, await computeSkillFolderHash(path));
    rmSync(path, { recursive: true });
    run("install", "--frozen-lockfile");
    assert.equal(readFileSync(lock, "utf8"), before);
    assert.equal(await computeSkillFolderHash(path), entry.eveHash);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

function withGitSkills(run: (project: string, url: string, add: (name: string) => void,
  cli: (...args: string[]) => void) => void) {
  const project = tmp(), repo = tmp();
  try {
    initTestGitRepo(repo);
    const add = (name: string) => {
      const folder = join(repo, "skills", name);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture\nallowed-tools: Read\n---\nBody\n`);
      execFileSync("git", ["-C", repo, "add", "."]);
      execFileSync("git", ["-C", repo, "commit", "-qm", "test: fixture"]);
    };
    const cli = (...args: string[]) => {
      const { result } = spawnAdg(["skills", ...args, "-y"], {
        cwd: project, isolationRoot: join(project, "sandbox"), timeout: 30000,
        env: { HOME: project, USERPROFILE: project, DISABLE_TELEMETRY: "1" },
      });
      assert.equal(result.status, 0, result.stderr + result.stdout);
    };
    run(project, pathToFileURL(repo).href, add, cli);
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
}

test("pinned sync only reinstalls the requested subset of a shared source", () => {
  withGitSkills((project, source, add, cli) => {
    add("foo");
    add("bar");
    const declare = (skills: string[]) => writeFileSync(join(project, "package.json"),
      JSON.stringify({ name: "fixture", skills: [{ source, skills }] }));
    declare(["foo", "bar"]);
    cli("sync", "-a", "codex", "--no-frozen-lockfile");
    const root = join(project, ".agents/skills");
    const lock = join(project, "skills-lock.json");
    const before = readFileSync(lock);
    declare(["foo"]);
    rmSync(join(root, "foo"), { recursive: true });
    const bar = join(root, "bar/SKILL.md");
    writeFileSync(bar, "local edits");
    cli("sync", "-a", "codex", "--no-cleanup", "--frozen-lockfile");
    assert.ok(existsSync(join(root, "foo/SKILL.md")));
    assert.equal(readFileSync(bar, "utf8"), "local edits");
    assert.deepEqual(readFileSync(lock), before);
  });
});

test("discovered Git skills record the transformed Eve copy for removal", () => {
  withGitSkills((project, source, add, cli) => {
    add("foo");
    mkdirSync(join(project, "agent/subagents/research"), { recursive: true });
    writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { eve: "*" } }));
    cli("add", source, "--agent", "eve", "--subagent", "research");
    add("bar");
    cli("update", "-p", "--discover");
    const folder = join(project, "agent/subagents/research/skills/bar");
    assert.ok(existsSync(join(folder, "SKILL.md")));
    const entry = JSON.parse(readFileSync(join(project, "skills-lock.json"), "utf8")).skills.bar;
    assert.ok(entry.eveHash);
    assert.notEqual(entry.eveHash, entry.computedHash);
    cli("remove", "bar", "--agent", "eve");
    assert.ok(!existsSync(folder));
  });
});

test("Eve relinks remain removable without mutating frozen locks or adopting edits", () => {
  withGitSkills((project, source, add, cli) => {
    add("demo");
    cli("add", source, "--agent", "codex");
    const lock = join(project, "skills-lock.json");
    const before = readFileSync(lock);
    const folder = join(project, "agent/skills/demo");
    cli("install", "--agent", "eve", "--frozen-lockfile");
    assert.deepEqual(readFileSync(lock), before);
    assert.ok(existsSync(join(folder, "SKILL.md")));
    cli("remove", "demo", "--agent", "eve");
    assert.ok(!existsSync(folder));

    cli("add", source, "--agent", "codex");
    cli("install", "--agent", "eve", "--no-frozen-lockfile");
    const entry = JSON.parse(readFileSync(lock, "utf8")).skills.demo;
    assert.ok(entry.eveHash && entry.eveHash !== entry.computedHash);
    const file = join(folder, "SKILL.md");
    writeFileSync(file, readFileSync(file, "utf8") + "\nEdited\n");
    cli("remove", "demo", "--agent", "eve");
    assert.match(readFileSync(file, "utf8"), /Edited/);
  });
});

test("writable restore retains sync ownership", () => {
  withGitSkills((project, source, add, cli) => {
    add("demo");
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "fixture", skills: [source] }));
    cli("sync", "-a", "codex", "--no-frozen-lockfile");
    const owner = () => JSON.parse(readFileSync(join(project, "skills-lock.json"), "utf8")).skills.demo.via;
    const before = owner();
    assert.ok(before);
    rmSync(join(project, ".agents/skills/demo"), { recursive: true });
    cli("install", "-a", "codex", "--no-frozen-lockfile");
    assert.equal(owner(), before);
  });
});

test("sync prunes only unchanged cached Eve copies", () => {
  withGitSkills((project, source, add, cli) => {
    add("demo");
    add("edited");
    const declare = (skills: string[]) => writeFileSync(join(project, "package.json"),
      JSON.stringify({ name: "fixture", skills }));
    declare([source]);
    cli("sync", "-a", "codex", "--no-frozen-lockfile");
    cli("sync", "-a", "eve", "--frozen-lockfile");
    const folder = join(project, "agent/skills");
    assert.ok(existsSync(join(folder, "demo/SKILL.md")));
    const edited = join(folder, "edited/SKILL.md");
    writeFileSync(edited, "local");
    declare([]);
    cli("sync", "-a", "eve", "--no-frozen-lockfile");
    assert.ok(!existsSync(join(folder, "demo")));
    assert.equal(readFileSync(edited, "utf8"), "local");
  });
});

for (const gitlab of [true, false]) test(gitlab ? "GitLab receipt restores its locked folder" :
  "Git update preserves the installed name across upstream name drift", () => {
  withGitSkills((project, source, add, cli) => {
    add("demo");
    cli("add", source, "-a", "codex");
    const repo = fileURLToPath(source);
    const lock = join(project, "skills-lock.json");
    const original = readFileSync(lock);
    const installed = join(project, ".agents/skills/demo");
    const path = join(repo, gitlab ? "" : "skills/demo", "SKILL.md");
    writeFileSync(path, `---\nname: ${gitlab ? "demo" : "other"}\ndescription: Changed\n---\nChanged\n`);
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "test: change source"]);
    if (gitlab) {
      const data = JSON.parse(original.toString());
      data.skills.demo.sourceType = "gitlab";
      data.skills.demo.commit = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      writeFileSync(lock, JSON.stringify(data));
      rmSync(installed, { recursive: true });
      cli("install", "-a", "codex", "--frozen-lockfile");
    } else {
      cli("update", "-p", "--discover");
      assert.ok(!existsSync(join(project, ".agents/skills/other")));
      const after = readFileSync(lock);
      const entries = JSON.parse(after.toString()).skills;
      assert.deepEqual(Object.keys(entries), ["demo"]);
      assert.equal(entries.demo.skillName, "other");
      const updated = readFileSync(join(installed, "SKILL.md"), "utf8");
      assert.match(updated, /name: demo/);
      assert.match(updated, /Changed/);
      rmSync(installed, { recursive: true });
      cli("install", "-a", "codex", "--frozen-lockfile");
      assert.deepEqual(readFileSync(lock), after);
      assert.equal(readFileSync(join(installed, "SKILL.md"), "utf8"), updated);
      return;
    }
    assert.match(readFileSync(join(installed, "SKILL.md"), "utf8"), /Body/);
  });
});

test("list verifies the Eve receipt only at Eve targets", async () => {
  const { getSkillListState } = await import("../vendor/skills/src/skills/list-state.ts");
  const { computeSkillFolderHash } = await import("../vendor/skills/src/skills/hash.ts");
  const cwd = tmp();
  try {
    const eve = join(cwd, "agent/skills/demo");
    const sub = join(cwd, "agent/subagents/helper/skills/demo");
    const shared = join(cwd, ".agents/skills/demo");
    for (const folder of [eve, sub, shared]) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "SKILL.md"), "transformed");
    }
    const demo = { source: "fixture", sourceType: "git", computedHash: "portable",
      eveHash: await computeSkillFolderHash(eve), subagents: ["helper"] };
    const status = async (path: string) => {
      const item = { name: "demo", description: "", path, canonicalPath: path,
        scope: "project" as const, agents: ["eve" as const] };
      return (await getSkillListState([item], { demo }, cwd, false)).statusOf(item);
    };
    assert.equal(await status(eve), "tracked");
    assert.equal(await status(sub), "tracked");
    assert.equal(await status(shared), "modified");
    writeFileSync(join(eve, "SKILL.md"), "edited");
    assert.equal(await status(eve), "modified");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
