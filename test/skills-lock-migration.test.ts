import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp } from "./helpers.ts";
import { spawnAdg } from "./sandbox-helpers.mjs";
import {
  computeLegacySkillFolderHash, computeSkillFolderHash, readLocalLock,
} from "../vendor/skills/src/lock/local.ts";

test("v1 migration verifies installed bytes and does not write during a read", async () => {
  const project = tmp();
  try {
    const dir = join(project, ".agents", "skills", "fixture");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "fixture\r\n");
    const entry = { source: "example/repo", sourceType: "github",
      computedHash: await computeLegacySkillFolderHash(dir) };
    const file = join(project, "skills-lock.json");
    const before = JSON.stringify({ version: 1, skills: { fixture: entry, missing: entry } });
    writeFileSync(file, before);
    const migrated = await readLocalLock(project);
    assert.equal(migrated.version, 2);
    assert.equal(migrated.skills.fixture?.computedHash, await computeSkillFolderHash(dir));
    assert.equal(migrated.skills.missing?.computedHash, "");
    assert.equal(readFileSync(file, "utf8"), before);
    writeFileSync(join(dir, "SKILL.md"), "edited");
    await readLocalLock(project, { persistMigration: true });
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.version, 2);
    assert.equal(saved.skills.fixture.computedHash, "");
    assert.equal(saved.skills.fixture.source, entry.source);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("sync stops before pruning when a root manifest is invalid or escapes the project", () => {
  const root = tmp();
  const project = join(root, "project");
  try {
    const dir = join(project, ".agents", "skills", "fixture");
    mkdirSync(dir, { recursive: true });
    const skill = join(dir, "SKILL.md");
    writeFileSync(skill, "---\nname: fixture\ndescription: Owned\n---\n");
    const file = join(project, "skills-lock.json");
    const before = JSON.stringify({ version: 2, skills: { fixture: {
      sourceType: "node_modules", source: "example", computedHash: "a".repeat(64),
    } } });
    writeFileSync(file, before);
    const manifest = join(project, "package.json");
    for (const input of ['{"fixture-secret":', "[]", "null", "external"]) {
      if (input === "external") {
        if (process.platform === "win32") continue;
        rmSync(manifest);
        writeFileSync(join(root, "outside.json"), "{}");
        symlinkSync(join(root, "outside.json"), manifest);
      } else writeFileSync(manifest, input);
      const { result } = spawnAdg(["skills", "sync", "-y", "--no-frozen-lockfile"], {
        cwd: project, isolationRoot: join(root, "isolation"), timeout: 15000,
      });
      assert.equal(result.status, 1);
      const output = result.stdout + result.stderr;
      assert.match(output, /SKILLS_INVALID_ROOT_PACKAGE_JSON/);
      assert.doesNotMatch(output, /fixture-secret/);
      assert.equal(readFileSync(file, "utf8"), before);
      assert.match(readFileSync(skill, "utf8"), /Owned/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent writable migration cannot replace a newer entry", async () => {
  const { addSkillToLocalLock } = await import("../vendor/skills/src/lock/local.ts");
  const project = tmp();
  try {
    const dir = join(project, ".agents", "skills", "fixture");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "old");
    const entry = { source: "example/repo", sourceType: "github",
      computedHash: await computeLegacySkillFolderHash(dir) };
    writeFileSync(join(project, "skills-lock.json"), JSON.stringify({ version: 1, skills: { fixture: entry } }));
    await Promise.all([readLocalLock(project, { persistMigration: true }),
      addSkillToLocalLock("added", entry, project)]);
    assert.deepEqual(Object.keys((await readLocalLock(project)).skills), ["added", "fixture"]);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("a slow live writer retains the Skills lock past the stale threshold", async () => {
  const { withFileLock } = await import("../vendor/skills/src/lock/file.ts");
  const { utimesSync } = await import("node:fs");
  const project = tmp();
  try {
    const path = join(project, "skills-lock.json");
    let entered = false;
    let second: Promise<void> | undefined;
    await withFileLock(path, () => Error("busy"), async () => {
      utimesSync(path + ".lock", 1, 1);
      second = withFileLock(path, () => Error("busy"), async () => { entered = true; });
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(entered, false);
    });
    await second;
    assert.equal(entered, true);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("Eve removal recognizes transformed copies but preserves edits", async () => {
  const { removeInstalledSkills } = await import("../vendor/skills/src/commands/remove.ts");
  const { existsSync } = await import("node:fs");
  for (const edited of [false, true]) {
    const cwd = tmp();
    try {
      const dir = join(cwd, "agent/skills/demo");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), "transformed");
      const eveHash = await computeSkillFolderHash(dir);
      writeFileSync(join(cwd, "skills-lock.json"), JSON.stringify({ version: 2, skills: {
        demo: { source: "owner/repo", sourceType: "github", computedHash: "original", eveHash },
      } }));
      if (edited) writeFileSync(join(dir, "SKILL.md"), "my edits");
      await removeInstalledSkills(["demo"], { cwd, global: false, targetAgents: ["eve"] });
      assert.equal(existsSync(dir), edited);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
});
