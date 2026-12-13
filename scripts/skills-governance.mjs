import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getTracer, shutdownTelemetry } from "../src/telemetry.ts";
import { runSubprocessSync } from "../src/subprocess.ts";

const root = resolve(import.meta.dirname, "..");
const vendor = join(root, "vendor/skills");
const inventory = join(vendor, "inventory.json");
const repository = "https://github.com/vercel-labs/skills";
const kinds = new Set(["product", "security", "compatibility", "storage", "telemetry", "fix", "backport", "test"]);
const read = path => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const hash = path => createHash("sha256").update(read(path)).digest("hex");
const sorted = object => Object.fromEntries(Object.entries(object).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));

export function tree(dir, upstream = false) {
  const result = {};
  function visit(name) {
    const file = join(dir, name);
    const stat = lstatSync(file);
    if (stat.isDirectory()) {
      for (const child of readdirSync(file)) visit(name + "/" + child);
    } else {
      if (!stat.isFile()) throw Error("Unsafe inventory entry: " + name);
      if (upstream && (name.endsWith(".test.ts") || name === "src/utils/test-utils.ts")) return;
      result[name] = hash(file);
    }
  }
  for (const name of ["src", "LICENSE", "ThirdPartyNoticeText.txt", "package.json"]) visit(name);
  return sorted(result);
}

export function verify(manifest, local, upstream, project = root) {
  const errors = [];
  const { files, patches, version, commit } = manifest;
  if (manifest.repository !== repository || !/^[a-f0-9]{40}$/.test(commit)) errors.push("Invalid release identity");
  const provenance = read(join(project, "vendor/skills/PROVENANCE.md"));
  if (!provenance.includes("| Vendored commit | `" + commit + "` (tag `v" + version + "`)")) errors.push("Provenance drift");
  const pkg = JSON.parse(read(join(project, "vendor/skills/package.json")));
  if (pkg.version !== version || pkg.license !== "MIT") errors.push("Release or license drift");
  for (const name of new Set([...Object.keys(files), ...Object.keys(local), ...Object.keys(upstream ?? {})])) {
    const file = files[name];
    if (!file || local[name] !== file.local || (upstream && (upstream[name] ?? null) !== file.upstream)) {
      errors.push("Inventory drift: " + name);
      continue;
    }
    if (file.local !== file.upstream && !file.patch) errors.push("Unclassified: " + name);
    if (file.patch && (!Object.hasOwn(patches, file.patch) || file.local === file.upstream)) errors.push("Stale patch: " + name);
  }
  for (const [id, patch] of Object.entries(patches)) {
    if (!kinds.has(patch.kind) || !patch.reason?.trim() || !patch.removeWhen?.trim() ||
        !patch.reference?.startsWith(repository + "/") || !patch.tests?.length ||
        !patch.tests.every(file => file.startsWith("test/") && existsSync(join(project, file))) ||
        !Object.values(files).some(file => file.patch === id) && id !== "fixtures") errors.push("Invalid patch: " + id);
  }
  if (!patches.fixtures || !manifest.harness["scripts/check-vendor-upstream.mjs"] ||
      !manifest.harness["scripts/vendor-skills-tests.patch"]) errors.push("Missing test adaptation");
  for (const [name, digest] of Object.entries(manifest.harness)) {
    if (hash(join(project, name)) !== digest) errors.push("Unreviewed test adaptation: " + name);
  }
  if (errors.length) throw Error(errors.join("\n"));
}

export function compare(files, next) {
  return [...new Set([...Object.keys(files), ...Object.keys(next)])].sort().flatMap(path => {
    const item = files[path];
    const candidate = next[path] ?? null;
    if (!item) return [{ path, change: "added" }];
    if (candidate === item.upstream) return [];
    const change = candidate === item.local ? "absorbed" : item.patch ? "overlap" :
      candidate === null ? "removed" : "updated";
    return [{ path, change, patch: item.patch }];
  });
}

function git(cwd, ...args) {
  const result = runSubprocessSync("git", args, { cwd, encoding: "utf8", timeout: 30000 }, { captureArgs: false });
  if (result.status !== 0) throw Error("Cannot verify checkout or merge file");
  return result.stdout.trim();
}

function checkout(path, ref) {
  const dir = resolve(path);
  const origin = git(dir, "remote", "get-url", "origin").replace(/\.git$/, "");
  if (origin !== repository || git(dir, "status", "--porcelain", "--untracked-files=all", "--", "src", "package.json", "LICENSE", "ThirdPartyNoticeText.txt")) {
    throw Error("Expected a clean public skills checkout");
  }
  const commit = git(dir, "rev-parse", "HEAD");
  const target = ref === "main" ? "refs/remotes/origin/main" : ref;
  if (commit !== git(dir, "rev-parse", "--verify", target + "^{commit}")) throw Error("Checkout identity mismatch");
  const files = tree(dir, true);
  const pkg = JSON.parse(read(join(dir, "package.json")));
  if (pkg.license !== "MIT" || !read(join(dir, "LICENSE")).includes("MIT License")) throw Error("License review required");
  if (ref.startsWith("v") && ref !== "v" + pkg.version) throw Error("Release mismatch");
  return { files, commit, pkg };
}

// A merge preview is always a new directory. Conflicts remain there for review.
function prepare(base, next, dest, manifest, candidate) {
  mkdirSync(dest);
  const conflicts = [];
  for (const path of new Set([...Object.keys(manifest.files), ...Object.keys(candidate)])) {
    const item = manifest.files[path];
    const before = item?.upstream ?? null;
    const after = candidate[path] ?? null;
    const local = item?.local ?? null;
    const target = join(dest, path);
    let content;
    if (before === after) content = local && read(join(vendor, path));
    else if (local === before || local === after) content = after && read(join(next, path));
    else if (before && local && after) {
      const result = runSubprocessSync("git", ["merge-file", "-p", "-L", "ADG", "-L", "base", "-L", "upstream",
        join(vendor, path), join(base, path), join(next, path)], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, { captureArgs: false });
      if (result.status === null || result.status > 127) throw Error("Merge failed: " + path);
      if (result.status) conflicts.push(path);
      content = result.stdout;
    } else {
      conflicts.push(path);
      continue;
    }
    if (content !== null) {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, { flag: "wx" });
    }
  }
  return conflicts;
}

function run([mode = "verify", base, ref, next, output, ...extra]) {
  const manifest = JSON.parse(read(inventory));
  const local = tree(vendor);
  if (!["verify", "compare", "prepare"].includes(mode) || extra.length ||
      (mode === "verify" ? ref : !base || !next || !/^(main|v\d+\.\d+\.\d+)$/.test(ref) ||
        (mode === "prepare" ? !output || ref === "main" : output))) {
    throw Error("Expected verify [baseline] | compare baseline <vX.Y.Z|main> candidate | prepare baseline vX.Y.Z candidate new-directory");
  }
  const pinned = base && checkout(base, manifest.commit);
  verify(manifest, local, pinned?.files);
  if (mode === "verify") return { version: manifest.version, verified: Object.keys(local).length };
  const candidate = checkout(next, ref);
  const changes = compare(manifest.files, candidate.files);
  const conflicts = output ? prepare(base, next, output, manifest, candidate.files) : [];
  if (conflicts.length) process.exitCode = 1;
  return { ref, commit: candidate.commit, changes, conflicts,
    licenseChanged: changes.some(row => ["LICENSE", "ThirdPartyNoticeText.txt"].includes(row.path)),
    dependencies: { before: pinned.pkg.dependencies, after: candidate.pkg.dependencies } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const span = getTracer().startSpan("adg.skills.governance");
  span.setAttributes({ "process.executable.name": "node", "process.pid": process.pid });
  try {
    const report = run(process.argv.slice(2));
    span.setAttribute("adg.skills.changed_count", report.changes?.length ?? 0);
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    span.setAttribute("process.exit.code", Number(process.exitCode ?? 0));
    if (process.exitCode) span.setAttribute("error.type", "VerificationFailed");
    span.end();
    await shutdownTelemetry();
  }
}
