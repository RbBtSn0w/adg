import { createHash } from "node:crypto";
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { parse, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { withFileLock } from "../../vendor/skills/src/lock/file.ts";
import { computeSkillFolderHash, isExcluded } from "../../vendor/skills/src/skills/hash.ts";
import { sanitizeName } from "../../vendor/skills/src/skills/sanitize.ts";
import { contentHash } from "../commands/install/install-one.ts";
import { folderHash } from "../hash.ts";
import { parseLock } from "../lock.ts";
import { readManifest } from "../manifest.ts";
import { effectivePackageFilter, materializePlugin } from "../materialize.ts";
import { PROJECTION_DIRS } from "../package.ts";
import { lockPath, pluginDir, sourceDirSegment } from "../paths.ts";
import { withStoreMutex } from "../store-mutex.ts";
import { recordTelemetryEvent } from "../telemetry.ts";
import { resolveSelectionDependencies } from "../types.ts";
import { query, roots, safeSegment, type Context, type Domain } from "./query.ts";

export interface RecoveryRequest { domain: Domain; name: string; source: string }
type Decision = "keep" | "preserve" | "restore";
interface Plan {
  id: string;
  domain: Domain;
  name: string;
  scope: Context["scope"];
  action: Decision;
  reason: string;
  writes: string[];
  requiresApproval: boolean;
  recovery: string;
  visibility: string;
  temporary: string[];
}

function contains(parent: string, child: string) {
  const rel = relative(parent, child);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

// Store roots can both be absent. Keep conservative collision checks there.
function storeOverlap(a: string, b: string) {
  const left = a.toLowerCase(), right = b.toLowerCase();
  return contains(left, right) || contains(right, left);
}

// Resolve the existing prefix on the actual volume, including case and symlink aliases.
function physicalPath(path: string): string {
  let prefix = resolve(path);
  while (!lstatSync(prefix, { throwIfNoEntry: false })) {
    const parent = dirname(prefix);
    if (parent === prefix) throw Error("No filesystem anchor");
    prefix = parent;
  }
  return resolve(realpathSync.native(prefix), relative(prefix, path));
}

// Only the private staging tree may need write access after copying a read-only backup.
function clearStaging(path: string) {
  function unlock(dir: string) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory()) return;
    if ((stat.mode & 0o700) !== 0o700) chmodSync(dir, (stat.mode & 0o777) | 0o700);
    for (const child of readdirSync(dir, { withFileTypes: true })) {
      if (child.isDirectory()) unlock(join(dir, child.name));
    }
  }
  unlock(path);
  rmSync(path, { recursive: true, force: true });
}

// Canonicalize the trusted request anchors (macOS /var and /tmp alias /private).
// Reject links below the anchor, even when the last path component is absent.
function checkStore(ctx: Context, root: string) {
  const anchor = [ctx.cwd, ctx.home].find(base => contains(base, root));
  if (anchor) {
    directoryChain(resolve(anchor), resolve(root));
    return resolve(realpathSync(anchor), relative(anchor, root));
  }
  directoryChain(parse(root).root, resolve(root));
  return resolve(root);
}

function directoryChain(root: string, path: string) {
  let current = path;
  while (true) {
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw Error("Unsafe ancestor");
    if (current === root) return;
    if (dirname(current) === current) throw Error("Outside managed root");
    current = dirname(current);
  }
}

// Bind approval to raw bytes and modes, including files omitted from domain hashes.
function fingerprint(source: string, skill: boolean) {
  const digest = createHash("sha256");
  function visit(path: string) {
    const stat = lstatSync(path);
    const name = relative(source, path);
    digest.update(JSON.stringify([name, stat.mode & 0o7777, stat.isFile() ? stat.size : 0, stat.isFile()]));
    if (stat.isFile()) digest.update(readFileSync(path));
    else if (stat.isDirectory()) {
      for (const entry of readdirSync(path, { withFileTypes: true }).sort((a,b) => a.name < b.name ? -1 : 1)) {
        if (skill && isExcluded(entry.name, entry.isDirectory())) throw Error("Unmanaged file");
        visit(join(path, entry.name));
      }
    } else throw Error("Links and special files require manual review");
  }
  visit(source);
  return digest.digest("hex");
}

function destinations(ctx: Context, request: RecoveryRequest) {
  const paths = roots(ctx);
  const skill = request.domain === "skills";
  const lock = skill ? paths.skillLock : lockPath(paths.plugins);
  const root = paths[request.domain];
  if (!isAbsolute(root) || !isAbsolute(ctx.cwd) || !isAbsolute(ctx.home) ||
    storeOverlap(paths.plugins, paths.skills)) throw Error("Store conflict");
  const a = checkStore(ctx, paths.plugins);
  const b = checkStore(ctx, paths.skills);
  const other = roots({ ...ctx, scope: ctx.scope === "global" ? "project" : "global" });
  const managed = skill ? b : a;
  const opposite = checkStore(ctx, skill ? other.plugins : other.skills);
  if (storeOverlap(a, b) || storeOverlap(managed, opposite)) {
    throw Error("Physical conflict");
  }
  if (!lstatSync(lock).isFile()) throw Error("Invalid lock");
  const bytes = readFileSync(lock);
  const parsed = JSON.parse(bytes.toString());
  const { name } = request;
  if (!safeSegment(name) || name.startsWith(".")) throw Error("Invalid name");
  if (skill) {
    if (ctx.scope !== "project" || parsed.version !== 2 || sanitizeName(name) !== name ||
      !Object.hasOwn(parsed.skills, name) || Object.keys(parsed.skills).filter(k => sanitizeName(k) === name).length !== 1) {
      throw Error("No portable receipt");
    }
    const entry = parsed.skills[name];
    if (entry.subagents || entry.installMode || entry.eveHash || !/^[a-f0-9]{64}$/.test(entry.computedHash)) throw Error("Unsupported placement");
    return { target: join(root, name), lock, bytes, hash: entry.computedHash as string };
  }
  const plugins = parseLock(lock, parsed).plugins;
  const plugin = plugins[name];
  if (!Object.hasOwn(plugins, name) || !plugin || plugin.selectionKnown !== true || (plugin.state !== undefined && plugin.state !== "enabled")) {
    throw Error("Unknown or disabled selection");
  }
  const segment = sourceDirSegment(plugin.origin);
  if (segment !== null && (!safeSegment(segment) || segment.startsWith("."))) throw Error("Invalid source");
  const target = pluginDir(root, name, plugin.origin);
  directoryChain(root, dirname(target));
  if (segment && lstatSync(join(root, name), { throwIfNoEntry: false })) throw Error("Legacy ownership conflict");
  return { target, lock, bytes, plugin, hash: plugin.installedHash };
}

export function planRecovery(ctx: Context, request: RecoveryRequest) {
  return preview(ctx, request);
}

async function preview(ctx: Context, request: RecoveryRequest, expectedCopy?: string): Promise<Plan> {
  const { domain, name, source } = request;
  function finish(action: Decision, reason: string, target?: string, id = ""): Plan {
    recordTelemetryEvent("adg.reconcile", { "adg.domain": domain, "adg.phase": "plan", "adg.result": action }, ctx.span);
    return { domain, name, scope: ctx.scope, action, reason, id, requiresApproval: action === "restore",
      writes: target ? [target] : [],
      temporary: target ? ["missing parents", "sibling .adg-recovery-* staging", "mutation mutex",
        ...(domain === "skills" ? ["skills-lock.json.lock"] : [])] : [],
      visibility: "Creating a canonical payload can immediately expose it to agents and existing links. No native commands run.",
      recovery: "Keep the backup. Recheck this object before retrying. Native state is separate." };
  }
  if (!safeSegment(name) || ctx.signal?.aborted) return finish("preserve", "invalid-or-cancelled");
  try {
    const { target, bytes, plugin, hash } = destinations(ctx, request);
    const evidence = await query(ctx, { domain, operation: "inspect", term: name });
    if (evidence.status === "success") return finish("keep", "verified");
    if (evidence.status !== "drift" || evidence.items[0]?.state !== "missing" ||
      lstatSync(target, { throwIfNoEntry: false })) return finish("preserve", "occupied-or-unverified");
    if (!isAbsolute(source) || contains(source, target) || contains(target, source)) return finish("preserve", "source-conflict");
    const backup = physicalPath(source), destination = physicalPath(target);
    if (contains(backup, destination) || contains(destination, backup)) return finish("preserve", "source-conflict");
    const snapshot = fingerprint(source, !plugin);
    if (expectedCopy && expectedCopy !== snapshot) return finish("preserve", "snapshot-changed");
    const anchor = domain === "skills" ? ctx.cwd : roots(ctx).plugins;
    const owner = lstatSync(anchor, { bigint: true });
    const identity = [realpathSync(anchor), String(owner.dev), String(owner.ino)];
    if (plugin) {
      const manifest = readManifest(source);
      if (manifest.name !== name || manifest.version !== plugin.version || contentHash(source, manifest) !== plugin.sourceHash) {
        return finish("preserve", "source-mismatch");
      }
    } else if (!lstatSync(join(source, "SKILL.md")).isFile() || await computeSkillFolderHash(source) !== hash) {
      return finish("preserve", "content-mismatch");
    }
    const id = createHash("sha256").update(JSON.stringify([domain, name, ctx.scope, realpathSync(source), target, identity, snapshot])).update(bytes).digest("hex");
    return finish("restore", "absent-with-verified-backup", target, id);
  } catch {
    return finish("preserve", "unknown-or-conflicting-evidence");
  }
}

type Applied = "restored" | "stale" | "cancelled" | "failed" | "keep" | "preserve";
export async function applyRecovery(ctx: Context, request: RecoveryRequest, approval: string) {
  const started = performance.now();
  function finish(status: Applied) {
    recordTelemetryEvent("adg.recovery", { "adg.domain": request.domain, "adg.phase": "apply",
      "adg.result": status, "adg.changed_count": Number(status === "restored"),
      "adg.duration_ms": performance.now() - started }, ctx.span);
    return { status, native: "unchecked", projections: request.domain === "plugins" ? (status === "restored" ? "not-generated" : "unchecked") : "not-applicable" };
  }
  if (ctx.signal?.aborted) return finish("cancelled");
  try {
    return await withStoreMutex(roots(ctx).plugins, async () => {
      const execute = async () => {
        const plan = await planRecovery(ctx, request);
        if (ctx.signal?.aborted) return finish("cancelled");
        if (plan.action === "keep") return finish("keep");
        if (!approval || plan.id !== approval) return finish("stale");
        if (plan.action !== "restore") return finish("preserve");
        const { target, plugin, hash, lock, bytes } = destinations(ctx, request);
        const parent = dirname(target);
        mkdirSync(parent, { recursive: true });
        const owner = lstatSync(parent, { bigint: true });
        const staging = mkdtempSync(join(parent, ".adg-recovery-"));
        const payload = join(staging, "payload");
        try {
          const copy = plugin ? join(staging, "source") : payload;
          const expected = fingerprint(request.source, !plugin);
          cpSync(request.source, copy, {
            recursive: true,
            verbatimSymlinks: true,
            // Recheck entry types during traversal. Filtered cp also restores each
            // directory mode after its children, unlike some native recursive copies.
            filter(path) {
              const stat = lstatSync(path);
              if (!stat.isDirectory() && !stat.isFile()) throw Error("Unexpected backup entry");
              return true;
            },
          });
          if (fingerprint(copy, !plugin) !== expected) return finish("stale");
          if (plugin) {
            const manifest = readManifest(copy);
            const selection = resolveSelectionDependencies(manifest, plugin.selection);
            materializePlugin({ source: copy, destination: payload, manifest, selection, build: () => {} });
            if (folderHash(payload, PROJECTION_DIRS, effectivePackageFilter(manifest, selection)) !== hash) return finish("failed");
          } else {
            if (await computeSkillFolderHash(payload) !== hash) return finish("failed");
          }
          const fresh = await preview(ctx, request, expected);
          if (ctx.signal?.aborted) return finish("cancelled");
          if (fresh.id !== approval || lstatSync(target, { throwIfNoEntry: false })) return finish("stale");
          const publish = async () => {
            if (ctx.signal?.aborted) return finish("cancelled");
            const latest = destinations(ctx, request);
            const current = lstatSync(parent, { bigint: true });
            if (current.dev !== owner.dev || current.ino !== owner.ino ||
              latest.target !== target || !latest.bytes.equals(bytes) ||
              lstatSync(target, { throwIfNoEntry: false })) return finish("stale");
            renameSync(payload, target);
            return finish("restored");
          };
          // The short-lived companion lock covers only the final receipt check and rename.
          return await (plugin ? publish() : withFileLock(lock, () => Error("Busy"), publish));
        } finally {
          try {
            clearStaging(staging);
          } catch {
            // A cleanup error cannot undo a committed rename or replace its outcome.
            recordTelemetryEvent("adg.recovery", { "adg.domain": request.domain,
              "adg.phase": "cleanup", "adg.result": "failed" }, ctx.span);
          }
        }
      };
      return execute();
    });
  } catch {
    return finish("failed");
  }
}
