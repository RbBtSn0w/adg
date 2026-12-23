import { TARGET_ALIASES } from "../agents/capabilities.ts";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { ADAPTER_TARGETS, type AdapterTarget } from "../adapters/index.ts";
import { COMPONENT_TYPES, type ComponentType } from "../types.ts";
import type { AgentScope } from "../agents/index.ts";
import type { ScopeInfo } from "../commands/marketplace.ts";
import { globalPluginsDir, projectPluginsDir } from "../paths.ts";
import { ui } from "../render/ui.ts";

// ---------------------------------------------------------------------------
// Single source of truth for flags.
//
// Every flag is declared once here and drives BOTH the argument parser and the
// generated help text, so the two can never drift (the Homebrew `cmd_args`
// idea). A command lists the flag *names* it accepts; parsing and `-h` output
// are both derived from this table.
// ---------------------------------------------------------------------------
export type FlagSpec = {
  type: "string" | "boolean";
  short?: string;
  multiple?: boolean;
  hint?: string; // value placeholder shown in help, e.g. "<dir>"
  help: string; // one-line description
};

export const FLAGS: Record<string, FlagSpec> = {
  // Short flags are first-letter aliases. Where several long flags share a
  // first letter, the highest-frequency one wins the short and the rest stay
  // long-only:  d → dir (not description)   a → all (not author/as)
  //             s → skill (not sparse)      p → plugin (not project/prefix)
  dir: { type: "string", short: "d", hint: "<dir>", help: "install into an explicit directory" },
  global: { type: "boolean", short: "g", help: "use ~/.agents/plugins (across all projects)" },
  project: { type: "boolean", help: "use <repo>/.agents/plugins (default)" },
  target: { type: "string", short: "t", hint: "claude|codex|antigravity|all", help: "runtime(s) to adapt for" },
  all: { type: "boolean", short: "a", help: "select all available plugins" },
  plugin: { type: "string", short: "p", multiple: true, hint: "<name>", help: "select a specific plugin (repeatable)" },
  "no-deps": { type: "boolean", short: "n", help: "don't install dependencies" },
  ref: { type: "string", short: "r", hint: "<ref>", help: "pin a git ref (branch/tag/sha)" },
  sparse: { type: "string", multiple: true, hint: "<path>", help: "sparse-checkout path (repeatable)" },
  "marketplace-name": { type: "string", hint: "<name>", help: "override the marketplace key" },
  force: { type: "boolean", short: "f", help: "skip confirmation / force" },
  description: { type: "string", hint: "<text>", help: "plugin description" },
  author: { type: "string", hint: "<name>", help: "plugin author" },
  type: { type: "string", hint: "plugin|marketplace|all", help: "init: which .agents/ artifact to scaffold (default plugin)" },
  skill: { type: "string", short: "s", multiple: true, hint: "<name>", help: "skill name" },
  replace: { type: "string", hint: "<name>", help: "replace this selected skill with the named skill" },
  yes: { type: "boolean", short: "y", help: "confirm the specified skill selection change" },
  mcp: { type: "string", short: "m", multiple: true, hint: "<name>", help: "MCP server name (add: limit to these)" },
  only: { type: "string", hint: "<types>", help: "limit to these component types (skills,agents,commands,mcp,hooks,apps)" },
  as: { type: "string", hint: "<name>", help: "installed identity for a manifest-free structural source" },
  prefix: { type: "string", hint: "<p>", help: "prefix imported skill names" },
  verbose: { type: "boolean", short: "v", help: "show detailed component and update information" },
  repair: { type: "boolean", help: "repair missing Codex registrations after updating; preserve runtime-disabled plugins" },
  json: { type: "boolean", help: "print stable machine-readable JSON" },
};

export type FlagName = keyof typeof FLAGS;

// Parsed flag values, typed once so every command body reads them correctly.
// At runtime a command only sees the flags it declares; the rest are absent.
export type ParsedValues = {
  dir?: string;
  global?: boolean;
  project?: boolean;
  target?: string;
  all?: boolean;
  plugin?: string[];
  "no-deps"?: boolean;
  ref?: string;
  sparse?: string[];
  "marketplace-name"?: string;
  force?: boolean;
  description?: string;
  author?: string;
  skill?: string[];
  replace?: string;
  yes?: boolean;
  mcp?: string[];
  type?: string;
  as?: string;
  prefix?: string;
  verbose?: boolean;
  only?: string;
  json?: boolean;
  repair?: boolean;
};

// Scope flags recur on almost every command; name the group once.
export const SCOPE = ["project", "global", "dir"] as const satisfies readonly FlagName[];

export function optionsFor(names: readonly string[]): Record<string, { type: "string" | "boolean"; short?: string; multiple?: boolean }> {
  const out: Record<string, { type: "string" | "boolean"; short?: string; multiple?: boolean }> = {};
  for (const n of names) {
    const f = FLAGS[n as FlagName]!;
    out[n] = { type: f.type, ...(f.short ? { short: f.short } : {}), ...(f.multiple ? { multiple: true } : {}) };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Command table for `adg plugins`.
//
// `summary` feeds the L1 overview (`adg plugins -h`); the rest feeds each
// command's own L2 help (`adg plugins <verb> -h`). `flags` are FLAGS keys.
// ---------------------------------------------------------------------------
export type PluginCommand = {
  summary: string;
  synopsis: string;
  positional?: string;
  blurb?: string;
  flags: readonly FlagName[];
  examples?: readonly string[];
  start?: boolean; // tag with "← start here" in the overview
  delegated?: boolean; // handles its own sub-help (marketplace/cache)
};

export const PLUGIN_COMMANDS: Record<string, PluginCommand> = {
  add: {
    summary: "install plugins from a source",
    synopsis: "adg plugins add <source>",
    positional: "<source> = <local-dir> | <owner/repo[@ref]> | <github-url>",
    blurb:
      "In a terminal, add guides you through:  scope → plugins → agents → what to install.\n" +
      "By default it installs everything; choose 'No, let me choose' to pick components,\n" +
      "or pass the flags below to skip any prompt (e.g. for scripts/CI).\n" +
      "Choose 'Follow all plugins' or pass --all to subscribe to future additions.\n" +
      "Selecting every plugin manually keeps a selected-plugin subscription.",
    flags: ["all", "plugin", "only", "skill", "mcp", "target", "no-deps", "ref", "sparse", "marketplace-name", "as", "verbose", "json", ...SCOPE],
    examples: [
      "adg plugins add owner/repo                 # guided",
      "adg plugins add owner/repo --all --global  # all plugins, global, non-interactive",
      "adg plugins add owner/repo --only skills   # expose only the skills",
      "adg plugins add owner/repo --skill brainstorming --skill writing-plans",
      "adg plugins add owner/repo --mcp server-name",
    ],
    start: true,
  },
  list: {
    summary: "list installed plugins",
    synopsis: "adg plugins list",
    blurb: "Each plugin shows what it contains and compatible agent runtimes (Supports).\nAdd --verbose to expand every component (skills, agents, commands, …) to its member names.\nFor active projection status in each agent, use `adg plugins status`.",
    flags: ["verbose", "json", ...SCOPE],
  },
  status: {
    summary: "show store-vs-agent drift per runtime",
    synopsis: "adg plugins status [--target claude|codex|antigravity]",
    blurb: "Query each agent's CLI live and diff it against the store: what's in\nsync, missing (needs `link`/`sync`), or present in the agent only. Each drift\nrow carries the command that repairs it. Inspects the active scope (--global →\nuser, else project). Name-level only — run `sync` if unsure.",
    flags: ["target", "json", ...SCOPE],
  },
  prune: {
    summary: "remove stale agent-side registrations for deleted plugin directories",
    synopsis: "adg plugins prune [--target claude|codex|antigravity]",
    blurb:
      "Scans each agent's own marketplace/cache registry for ADG-owned entries\n" +
      "(`adg` / `adg-<hash>`) whose plugin directory no longer exists on disk —\n" +
      "a deleted project, or a test sandbox that leaked into the real agent config —\n" +
      "and removes them via that agent's own CLI. Never touches a marketplace ADG\n" +
      "didn't create, and never one whose directory still exists. Unscoped: checks\n" +
      "every registration the agent knows about, not just the active project/global store.",
    flags: ["target", "json"],
  },
  update: {
    summary: "update installed plugins and report skill changes",
    synopsis: "adg plugins update [<source>]",
    positional: "<source>  limit to one source key from `adg plugins marketplace list` (default: all)",
    blurb:
      "Re-fetches every remote source and refreshes the plugins installed from it,\n" +
      "reporting what changed, what's unchanged, what's missing upstream, and what's\n" +
      "newly available (--all includes these once). Local-source plugins are\n" +
      "rescanned in place. ADG follows verified skill relocations and existing\n" +
      "marketplace renames. Missing upstream plugins are retained and can be\n" +
      "reviewed in this update. Skill choices and disabled state are preserved\n" +
      "before old owners are retired.\n" +
      "In a terminal, it asks whether to update project, global,\n" +
      "or both; pass a scope flag to skip the prompt.\n\n" +
      "Historical skill restoration is separate from following future plugins.\n" +
      "Use --verbose to see skill changes and selection outcomes. Use --json for machine-readable results.\n" +
      "To add or replace a skill in one installed plugin, see adg plugins reselect --help.",
    flags: ["all", "repair", "verbose", "json", ...SCOPE],
    examples: [
      "adg plugins update --global --repair    # explicitly restore missing Codex registrations",
      "adg plugins update                      # guided: project / global / both",
      "adg plugins update --global --verbose   # show skill changes in the global store",
      "adg plugins update owner/repo           # just one source",
      "adg plugins update owner/repo --all     # include current additions once",
    ],
  },
  reselect: {
    summary: "add or replace skills in one installed plugin",
    synopsis: "adg plugins reselect <plugin> --skill <skill> [--replace <old-skill>]",
    positional: "<plugin>  an installed plugin name (see `adg plugins list`)",
    blurb: "Use the installed source/ref and preserve other plugins, settings and runtime choices.\n"
      + "Repeat --skill to add multiple skills. To replace a selected skill, use --replace with one --skill.\n"
      + "Review and confirm the change in a terminal. In non-interactive runs,\n"
      + "pass --yes and choose --global, --project, or --dir.",
    flags: ["skill", "replace", "yes", "json", ...SCOPE],
    examples: [
      "adg plugins reselect formatter --skill format-check --global",
      "adg plugins reselect formatter --skill format-check --replace format-old --global",
    ],
  },
  remove: {
    summary: "uninstall a plugin",
    synopsis: "adg plugins remove <name>",
    positional: "<name>  an installed plugin name (see `adg plugins list`)",
    flags: ["force", ...SCOPE],
  },
  disable: {
    summary: "disable plugins across every runtime (store kept)",
    synopsis: "adg plugins disable <name...>",
    positional: "<name...>  installed plugin names (see `adg plugins list`)",
    blurb: "Keep plugin payloads in the ADG store while removing their projections\nfrom every registered agent. Disabled state survives update and sync.",
    flags: [...SCOPE],
  },
  enable: {
    summary: "enable stored plugins across every runtime",
    synopsis: "adg plugins enable <name...>",
    positional: "<name...>  installed plugin names (see `adg plugins list`)",
    blurb: "Restore disabled plugins and their dependencies from the ADG store,\nregenerate projections, and activate them in every compatible agent.",
    flags: [...SCOPE],
  },
  init: {
    summary: "scaffold a new plugin or marketplace (.agents/ only)",
    synopsis: "adg plugins init <name> [--type plugin|marketplace|all]",
    positional: "<name>  directory name for the new plugin/marketplace",
    flags: ["dir", "description", "author", "skill", "type"],
  },
  adapt: {
    summary: "regenerate Claude/Codex manifests from .agents/.plugin.json",
    synopsis: "adg plugins adapt [<dir>]",
    positional: "<dir>  plugin directory (default: current directory)",
    flags: ["target"],
  },
  validate: {
    summary: "check a directory is a valid ADG plugin",
    synopsis: "adg plugins validate [<dir>]",
    positional: "<dir>  plugin directory (default: current directory)",
    flags: [],
  },
  inspect: {
    summary: "inspect a plugin source without installing it",
    synopsis: "adg plugins inspect [<source>] [--ref <ref>]",
    positional: "<source>  local directory or owner/repo[@ref] (default: current directory)",
    flags: ["json", "ref"],
  },
  "import-skills": {
    summary: "wrap an existing skills/ dir as a plugin",
    synopsis: "adg plugins import-skills <skills-dir> --as <name>",
    positional: "<skills-dir>  a directory of SKILL.md folders",
    flags: ["as", "prefix", "description", ...SCOPE],
  },
  link: {
    summary: "link installed plugins into a runtime",
    synopsis: "adg plugins link --target claude|codex|antigravity [name...]",
    positional: "[name...]  installed plugin names to link (default: all)",
    blurb: "Project the store into one agent: (re)generate its manifests and enable\nthe plugins via that agent's CLI. The store is unchanged. The inverse is\n`adg plugins unlink`; to force an agent to match the store, use `adg plugins sync`.",
    flags: ["target", ...SCOPE],
  },
  unlink: {
    summary: "unlink plugins from a runtime (store kept)",
    synopsis: "adg plugins unlink --target claude|codex|antigravity [name...]",
    positional: "[name...]  installed plugin names to unlink (default: all)",
    blurb: "Disable the plugins in one agent without removing them from the store —\nthe per-agent inverse of `link`. Run `adg plugins status` to inspect runtime\nprojections. To delete from the store and every agent at once, use `adg plugins remove`.",
    flags: ["target", ...SCOPE],
    examples: [
      "adg plugins unlink --target antigravity asc   # drop asc from agy only",
      "adg plugins unlink --target codex             # unlink everything from codex",
    ],
  },
  sync: {
    summary: "reconcile a runtime's plugins with the store",
    synopsis: "adg plugins sync --target claude|codex|antigravity [name...]",
    positional: "[name...]  installed plugin names to sync (default: all)",
    blurb: "Make one agent's copy match the store: regenerate manifests and re-import,\nclearing components that were dropped since the last sync. Use this to repair\ndrift (e.g. residual skills). Only store-known plugins are touched.",
    flags: ["target", ...SCOPE],
    examples: [
      "adg plugins sync --target antigravity asc   # clear agy residual for asc",
      "adg plugins sync --target claude            # re-sync every plugin into Claude",
    ],
  },
  migrate: {
    summary: "upgrade legacy locks and move flat installs",
    synopsis: "adg plugins migrate",
    flags: [...SCOPE],
  },
  marketplace: {
    summary: "view installed plugins grouped by source",
    synopsis: "adg plugins marketplace <list|sync|upgrade|remove>",
    flags: [],
    delegated: true,
  },
  cache: {
    summary: "inspect and garbage-collect source snapshots",
    synopsis: "adg plugins cache <status|prune|clean>",
    flags: [],
    delegated: true,
  },
};

// Aliases tolerated for plugin verbs.
export const PLUGIN_ALIASES: Record<string, string> = { rm: "remove", mp: "marketplace" };

// Canonical top-level domains and delegated subcommands (single source of truth
// for CLI routing, telemetry operation classification, and `ADG_SAFE_POSITIONALS`).
export const TOP_LEVEL_DOMAINS = [
  "config",
  "recover",
  "query",
  "plugins",
  "plugin",
  "skills",
  "skill",
  "update",
] as const;

export const MARKETPLACE_SUBCOMMANDS = ["list", "upgrade", "remove", "rm", "sync"] as const;
export const CACHE_SUBCOMMANDS = ["status", "prune", "clean", "restore"] as const;

// The skills subcommands are dispatched in the vendored CLI subprocess.
export const SKILLS_OPERATIONS = new Set([
  "find", "search", "f", "s", "init", "experimental_install", "i", "install", "a", "add", "use",
  "remove", "rm", "r", "sync", "experimental_sync", "list", "ls", "check", "update", "upgrade",
]);

// ---------------------------------------------------------------------------
// Help rendering (all generated from the tables above).
// ---------------------------------------------------------------------------
export const TOP_USAGE = `adg — Agent Directory Group toolkit

Group scattered skills and plugins, by source, into versioned and reproducible
plugin sets — and adapt each to both Claude and Codex runtimes from one manifest.

Quick start:
  adg plugins add <owner/repo>     install plugins from a source (guided in a terminal)
  adg plugins list                 see what's installed
  adg config explain               explain offline query preferences
  adg recover --help               preview restoring a missing payload
  adg query skills check           verify local canonical skills offline
  adg update                       upgrade the ADG CLI itself

Two domains:
  adg plugins <verb>    manage plugins   (run \`adg plugins -h\`)
  adg skills  <verb>    manage skills    (run \`adg skills -h\`)

Concepts & architecture: see README.md and docs/agents-spec.md`;

export const MARKETPLACE_USAGE = `adg plugins marketplace — view installed plugins by source, and re-sync

A marketplace is just your installed plugins grouped by where they came from
(no separate registry). You add sources with \`adg plugins add\`; these commands
look back over what you installed.

Commands:
  adg plugins marketplace list [--verbose] [--global | --project | --dir <dir>]
        Group local installation records by source and show their ADG state.
        --verbose expands each plugin to its components (skills, agents, commands, …).
  adg plugins marketplace remove <source> [--force] [--global | --project | --dir <dir>]
        Uninstall every plugin that came from <source>.
  adg plugins marketplace sync <source> --target <agent> [--global | --project | --dir <dir>]
        Reconcile one agent's copy of every plugin from <source> with the store
        (the source-scoped twin of \`adg plugins sync\`).
  adg plugins marketplace upgrade …   (deprecated → use \`adg plugins update\`)
        Kept as an alias. To pull upstream changes, prefer \`adg plugins update\`.

<source> is a key from \`marketplace list\` (e.g. owner/repo).`;

export const CACHE_USAGE = `adg plugins cache — inspect and garbage-collect complete source snapshots

Commands:
  adg plugins cache status [--global | --project | --dir <dir>]
        Show cached snapshots, byte sizes, and orphan state.
  adg plugins cache prune [--global | --project | --dir <dir>]
        Delete snapshots that have no corresponding lock entry.
  adg plugins cache restore [name...] [--global | --project | --dir <dir>]
        Restore missing snapshots from a verified legacy cache, local source, or
        the exact remote revision recorded in the lock.
  adg plugins cache clean --force [--global | --project | --dir <dir>]
        Delete every source snapshot for the selected store. A later update or
        add may be required before link/sync can rebuild remote plugins.`;

export function flagLabel(name: FlagName): string {
  const f = FLAGS[name]!;
  const lead = f.short ? `-${f.short}, --${name}` : `    --${name}`;
  return f.hint ? `${lead} ${f.hint}` : lead;
}

export function renderFlags(names: readonly FlagName[]): string {
  if (names.length === 0) return "";
  const labels = names.map(flagLabel);
  const width = Math.max(...labels.map((l) => l.length));
  const lines = names.map((n, i) => `  ${labels[i]!.padEnd(width)}  ${FLAGS[n]!.help}`);
  return `Flags:\n${lines.join("\n")}`;
}

/** L1: `adg plugins -h` — overview of the domain and a one-line verb list. */
export function renderPluginsHelp(): string {
  const names = Object.keys(PLUGIN_COMMANDS);
  const width = Math.max(...names.map((n) => n.length));
  const rows = names.map((n) => {
    const cmd = PLUGIN_COMMANDS[n]!;
    const tag = cmd.start ? "   ← start here" : "";
    return `  ${n.padEnd(width)}  ${cmd.summary}${tag}`;
  });
  return `adg plugins — manage agent plugins

A plugin bundles skills/agents/commands, installed from a source (a local dir, or
a GitHub repo holding one plugin or many). Authored once in .agents/.plugin.json,
then adapted to Claude and Codex automatically.

Commands  (run \`adg plugins <verb> -h\` for details & flags):
${rows.join("\n")}

Scope (most commands):  --project (default) | --global | --dir <dir>
  --global honors XDG_STATE_HOME / ADG_PLUGINS_HOME. Only the plugins/ subtree is
  touched; AGENTS.md and skills/ are never modified.
  Mutating verbs ask project/global in a terminal when no scope flag is given.
  In non-interactive runs, sync, link, unlink, enable, disable, remove,
  reselect, migrate, and import-skills require an explicit scope. Add and update
  choose a default scope. A project store that resolves to the global path
  is auto-promoted to global.`;
}

/** L2: `adg plugins <verb> -h` — just this command's region. */
export function renderVerbHelp(name: string): string {
  const cmd = PLUGIN_COMMANDS[name]!;
  const parts: string[] = [`adg plugins ${name} — ${cmd.summary}`, "", cmd.synopsis];
  if (cmd.positional) parts.push(`  ${cmd.positional}`);
  if (cmd.blurb) parts.push("", cmd.blurb);
  const flags = renderFlags(cmd.flags);
  if (flags) parts.push("", flags);
  if (cmd.examples) parts.push("", "Examples:", ...cmd.examples.map((e) => `  ${e}`));
  return parts.join("\n");
}

export function wantsHelp(args: string[]): boolean {
  return args.includes("-h") || args.includes("--help");
}

export class CliUsageError extends Error {}

/** Report invalid usage; the dispatcher returns failure after releasing resources. */
export function fail(msg: string): never {
  console.error(`${ui.err("error:")} ${msg}\n`);
  console.error(TOP_USAGE);
  throw new CliUsageError(msg);
}

export function resolveScopeDir(values: ParsedValues): string {
  if (typeof values.dir === "string") return resolve(values.dir);
  return values.global ? globalPluginsDir() : projectPluginsDir();
}

/** Describe the active scope so "source not found" errors can name where they looked. */
export function scopeInfo(values: ParsedValues): ScopeInfo {
  const label = typeof values.dir === "string" ? resolve(values.dir) : values.global ? "global" : "project";
  return { label, globalDir: globalPluginsDir() };
}

/** Map the active scope to an agent install scope (global → user, else project). */
export function scopeOf(values: ParsedValues): AgentScope {
  return values.global ? "user" : "project";
}

/** Friendly `--target` aliases mapped onto canonical adapter target ids. */
export { TARGET_ALIASES };

export function resolveTargets(target: string | undefined | null): AdapterTarget[] {
  if (!target || target === "all") return [...ADAPTER_TARGETS];
  const t = TARGET_ALIASES[target] ?? target;
  if ((ADAPTER_TARGETS as readonly string[]).includes(t)) return [t as AdapterTarget];
  fail(`invalid --target "${target}" (expected ${[...ADAPTER_TARGETS, "all"].join("|")})`);
}

/** A single-agent projection verb (link/unlink/sync) needs exactly one --target. */
export function requireSingleTarget(target: string | undefined, verb: string): AdapterTarget {
  if (target === undefined || target === "all") {
    fail(`plugins ${verb} requires a single --target (${ADAPTER_TARGETS.join("|")})`);
  }
  return resolveTargets(target)[0]!; // validates + maps aliases (agy → antigravity); always non-empty
}

/** Parse a `--only skills,commands` list into validated component types. */
export function resolveComponents(only: string | undefined): ComponentType[] | undefined {
  if (only === undefined) return undefined;
  const parts = only.split(",").map((s) => s.trim()).filter(Boolean);
  const bad = parts.filter((p) => !(COMPONENT_TYPES as readonly string[]).includes(p));
  if (bad.length > 0) fail(`invalid --only "${bad.join(", ")}" (expected ${COMPONENT_TYPES.join("|")})`);
  return parts as ComponentType[];
}

/**
 * Parse a verb's args against only the flags it declares. An unknown flag (or a
 * malformed value) prints that command's own help — so `-h` and a typo lead to
 * the same place. Returns parsed values + positionals.
 */
export function parseVerb(name: string, flags: readonly FlagName[], rest: string[]): { values: ParsedValues; positionals: string[] } {
  try {
    const { values, positionals } = parseArgs({ args: rest, options: optionsFor(flags), allowPositionals: true });
    return { values: values as ParsedValues, positionals };
  } catch (err) {
    console.error(`${ui.err("error:")} ${err instanceof Error ? err.message : String(err)}\n`);
    console.error(renderVerbHelp(name));
    throw new CliUsageError(err instanceof Error ? err.message : String(err));
  }
}
