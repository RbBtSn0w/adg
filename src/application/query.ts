import { lstatSync, statSync, realpathSync, readFileSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { capabilities, type Target } from "../agents/capabilities.ts";
import { exposedContents, pluginContents } from "../components.ts";
import type { ComponentType } from "../types.ts";
import type { Span } from "@opentelemetry/api";
import { computeSkillFolderHash } from "../../vendor/skills/src/skills/hash.ts";
import { sanitizeName } from "../../vendor/skills/src/skills/sanitize.ts";
import { folderHash } from "../hash.ts";
import { readLock, UnsupportedPluginLock } from "../lock.ts";
import { ADG_MANIFEST_PATH, LEGACY_MANIFEST_PATH, readManifest } from "../manifest.ts";
import { effectivePackageFilter } from "../materialize.ts";
import { PROJECTION_DIRS } from "../package.ts";
import { installedPluginDir, lockPath, projectPluginsDir, sourceDirSegment } from "../paths.ts";
import { recordTelemetryEvent } from "../telemetry.ts";
import { resolveSelectionDependencies } from "../types.ts";

export const operations = ["list", "discover", "search", "resolve", "inspect", "check"] as const;
export type Domain = "plugins" | "skills";
export type Request = { domain: Domain; operation: typeof operations[number]; term?: string; target?: Target };
export interface Context {
  cwd: string;
  home: string;
  env: Readonly<NodeJS.ProcessEnv>;
  scope: "global" | "project";
  network: "offline";
  credentials: "none";
  signal?: AbortSignal;
  progress?: (completed: number) => void;
  span?: Span;
}
export interface Item {
  name: string;
  state: "present" | "verified" | "missing" | "modified" | "unknown" | "untracked";
  version?: string;
  supported?: ComponentType[];
  reason?: "placement-unknown" | "link" | "incomplete" | "no-content-hash" | "unreadable";
}
const remedies = {
  partial: "Inspect unreadable entries and retry.",
  failure: "Check lock format and directory permissions.",
  cancelled: "Repeat the query when ready.",
  drift: "Review differences before repairing.",
  "action-required": "Check the scope, target name and available verification evidence.",
  unsupported: "Use a supported local operation and lock schema.",
  retryable: "Retry when the store is available.",
};
export type Status = "success" | keyof typeof remedies;
export function result(request: Request, status: Status, items: Item[]) {
  const phase = request.operation === "check" ? "verify" : "discover";
  return { status, items, diagnostics: status === "success" ? [] : [{
    code: "ADG_" + status.toUpperCase().replaceAll("-", "_"),
    severity: ["drift", "action-required", "cancelled"].includes(status) ? "warning" : "error",
    domain: request.domain, operation: request.operation, phase, category: status,
    retryable: status === "retryable", remediation: remedies[status], context: { count: items.length },
  }] };
}

export function roots(ctx: Context) {
  const base = ctx.env.XDG_STATE_HOME || ctx.home;
  const global = ctx.scope === "global";
  const agents = join(global ? base : ctx.cwd, ".agents");
  return {
    plugins: global ? ctx.env.ADG_PLUGINS_HOME || join(agents, "plugins") : projectPluginsDir(ctx.cwd),
    skills: join(global ? ctx.home : ctx.cwd, ".agents", "skills"),
    skillLock: global ? join(agents, ".skill-lock.json") : join(ctx.cwd, "skills-lock.json"),
  };
}

function children(dir: string, links = false) {
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  return readdirSync(dir, { withFileTypes: true }).filter(e => (e.isDirectory() || (links && e.isSymbolicLink())) && !e.name.startsWith(".")).map(e => e.name);
}

export function safeSegment(value: string) {
  return Boolean(value && !/[/\\:\x00-\x1f\x7f-\x9f]/.test(value) && value !== ".." && value !== ".");
}

// Existence-only probes hide denial and I/O failures as missing manifests.
function hasManifest(dir: string) {
  return [ADG_MANIFEST_PATH, LEGACY_MANIFEST_PATH].some(relative =>
    statSync(join(dir, relative), { throwIfNoEntry: false })?.isFile());
}

type Entry = { name: string; path: string; version?: string; compatible?: (components: ComponentType[]) => ComponentType[]; verify?: () => Promise<boolean> };
function plugins(dir: string): Entry[] {
  const entries: Entry[] = [];
  const stat = lstatSync(lockPath(dir), { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile()) throw Error("Invalid plugin lock");
  for (const [name, row] of Object.entries(readLock(lockPath(dir)).plugins)) {
    const segment = sourceDirSegment(row.origin);
    if (!safeSegment(name) || (segment !== null && !safeSegment(segment))) throw Error("Invalid identity");
    const path = installedPluginDir(dir, name, row.origin);
    entries.push({ name, path, version: row.version, compatible: components => {
      const manifest = readManifest(path);
      const exposed = exposedContents(pluginContents(path, manifest), resolveSelectionDependencies(manifest, row.selection));
      return components.filter(component => exposed[component].length > 0);
    }, verify: async () => {
      const manifest = readManifest(path);
      const selection = resolveSelectionDependencies(manifest, row.selection);
      return folderHash(path, PROJECTION_DIRS, effectivePackageFilter(manifest, selection)) === row.installedHash;
    } });
  }
  return entries;
}

class Unsupported extends Error {}
function skills(dir: string, file: string, global: boolean): Entry[] {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!(stat.isSymbolicLink() ? statSync(file) : stat).isFile()) throw Error("Invalid skills lock");
  const lock = JSON.parse(readFileSync(file, "utf8"));
  if (!(global ? [1, 2, 3] : [1, 2]).includes(lock.version)) throw new Unsupported();
  if (!lock.skills || typeof lock.skills !== "object" || Array.isArray(lock.skills)) throw Error("Invalid map");
  const seen = new Set<string>();
  return Object.entries(lock.skills).map(([name, raw]) => {
    const key = sanitizeName(name);
    if (!name || /[\x00-\x1f\x7f-\x9f]/.test(name) || !safeSegment(key) || seen.has(key) || !raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw Error("Invalid identity");
    }
    seen.add(key);
    const path = join(dir, key);
    const hash = "computedHash" in raw && raw.computedHash;
    return { name, path, verify: !global && lock.version === 2 && typeof hash === "string" && hash
      ? async () => await computeSkillFolderHash(path) === hash : undefined };
  });
}

function discover(dir: string, domain: Domain, known: Entry[]): Item[] {
  const paths = new Set(known.map(row => row.path));
  const items: Item[] = [];
  for (const name of children(dir, domain === "skills")) {
    const path = join(dir, name);
    if (paths.has(path) || !safeSegment(name)) continue;
    try {
      if (domain === "skills") {
        if (lstatSync(path).isSymbolicLink()) items.push({ name, state: "unknown", reason: "link" });
        else if (lstatSync(join(path, "SKILL.md"), { throwIfNoEntry: false })?.isFile()) items.push({ name, state: "untracked" });
      } else if (hasManifest(path)) items.push({ name, state: "untracked" });
      else for (const nested of children(path)) {
        const candidate = join(path, nested);
        if (!safeSegment(nested) || paths.has(candidate)) continue;
        try {
          if (hasManifest(candidate)) items.push({ name: nested, state: "untracked" });
        } catch {
          items.push({ name: nested, state: "unknown", reason: "unreadable" });
        }
      }
    } catch {
      items.push({ name, state: "unknown", reason: "unreadable" });
    }
  }
  return items;
}

/** Local inventory only. No remote freshness, implicit lock upgrade or native activation. */
export async function query(ctx: Context, request: Request) {
  const start = performance.now();
  const items: Item[] = [];
  let target: Awaited<ReturnType<ReturnType<typeof capabilities>>> | undefined;
  const finish = (status: Status) => {
    recordTelemetryEvent("adg.query", { "adg.domain": request.domain, "adg.operation": request.operation,
      "adg.result": status, "adg.count": items.length, "adg.duration_ms": performance.now() - start }, ctx.span);
    return { ...result(request, status, items), ...(target && { agent: target.evidence }) };
  };
  const { domain, operation, term } = request;
  if (ctx.signal?.aborted) return finish("cancelled");
  if (![ctx.cwd, ctx.home, ctx.env.XDG_STATE_HOME, ctx.env.ADG_PLUGINS_HOME].every(p => !p || isAbsolute(p))
    || !ctx.cwd || !ctx.home || (["resolve", "search", "inspect"].includes(operation) && !term)) return finish("action-required");
  try {
    const paths = roots(ctx);
    if (request.target) target = await capabilities(ctx)(request.target);
    const dir = domain === "skills" && target ? target.skillsDir : paths[domain];
    const rows = domain === "plugins" ? plugins(dir) : skills(dir, paths.skillLock, ctx.scope === "global");
    let failed = 0;
    for (const row of rows) {
      if (ctx.signal?.aborted) return finish("cancelled");
      if (term && !(operation === "search" ? row.name.toLowerCase().includes(term.toLowerCase()) : row.name === term)) continue;
      let supported: ComponentType[] | undefined;
      let reason: Item["reason"];
      let state: Item["state"] = "present";
      try {
        let stat = lstatSync(row.path, { throwIfNoEntry: false });
        const perAgent = domain === "skills" && dir !== paths.skills;
        if (perAgent && stat?.isSymbolicLink()) {
          const canonical = join(paths.skills, basename(row.path));
          const original = lstatSync(canonical, { throwIfNoEntry: false });
          if (original?.isDirectory() && realpathSync(row.path) === realpathSync(canonical)) stat = original;
        }
        if (!stat && perAgent) {
          state = "unknown";
          reason = "placement-unknown";
        } else if (!stat) state = "missing";
        else if (stat.isSymbolicLink()) {
          state = "unknown";
          reason = "link";
        } else if (!stat.isDirectory() || (domain === "skills"
          ? !lstatSync(join(row.path, "SKILL.md"), { throwIfNoEntry: false })?.isFile()
          : !hasManifest(row.path))) {
          state = "missing";
          reason = "incomplete";
        }
        else if (operation === "check" || operation === "inspect") {
          if (!row.verify) reason = "no-content-hash";
          state = !row.verify ? "unknown" : await row.verify() ? "verified" : "modified";
        }
        if (target && row.compatible && !reason && state !== "missing") supported = row.compatible(target.evidence.components);
      } catch {
        state = "unknown";
        reason = "unreadable";
        failed++;
      }
      items.push({ name: row.name, state, ...(supported && { supported }), ...(reason && { reason }), ...(typeof row.version === "string" && { version: row.version }) });
      ctx.progress?.(items.length);
    }
    if (ctx.signal?.aborted) return finish("cancelled");
    if (operation === "discover" || operation === "check") {
      for (const item of discover(dir, domain, rows)) {
        if (item.reason === "unreadable") failed++;
        items.push(item);
      }
    }
    if (failed) return finish(failed === items.length ? "failure" : "partial");
    if (!items.length && (operation === "resolve" || operation === "inspect")) return finish("action-required");
    if (operation === "check" || operation === "inspect") {
      if (items.some(i => i.state === "unknown")) return finish("action-required");
      if (items.some(i => i.state !== "verified")) return finish("drift");
    }
    return finish("success");
  } catch (error) {
    if (error instanceof Unsupported || error instanceof UnsupportedPluginLock) return finish("unsupported");
    if (items.length) return finish("partial");
    return finish(["EBUSY", "EMFILE", "ENFILE", "EAGAIN"].includes((error as NodeJS.ErrnoException).code ?? "") ? "retryable" : "failure");
  }
}
