# Agent Directory Group (ADG)

**One source. Multiple agents.**

Manage AI agent plugins and skills across **Codex, Claude Code, and
Antigravity** from one CLI. Add an existing plugin repository, choose the
runtimes you use, and inspect their state without maintaining a separate
source inventory for each agent.

![ADG installs a skill from superpowers, connects Claude Code, and checks Codex and Claude registration.](website/assets/workflow.gif)

Real CLI output, edited into a 10-second replay; waits condensed.
[Watch with playback controls](website/assets/workflow.mp4) ·
[Static walkthrough](website/assets/workflow-poster.png) ·
[Text transcript](docs/marketing/transcript.md) ·
[Website](https://adg.rbbtsn0w.me/) · [Quick start](#install-and-quick-start)

## Why

- **Keep using existing plugins.** Import repositories with Claude or Codex
  manifests, or a standard skills layout, without rewriting their source.
- **Connect the agents you use.** Manage one source inventory and let ADG
  generate runtime projections and register plugins through native CLIs.
- **Know what is installed.** Inspect source, version, content hashes, and
  runtime drift before deciding what to update.


---

# Install and quick start

Requires Node.js 22.22.2 or later.

Install the CLI once, then run `adg` from anywhere:

```bash
npm install -g @rbbtsn0w/adg          # stable channel
brew tap RbBtSn0w/tap
brew install adg
# or run ad-hoc, no install:
npx @rbbtsn0w/adg --help
```

For an npm installation, `adg update` checks that the installed version is the
one your shell runs on `PATH`.

Try one skill in a project where you want to use both Codex and Claude Code.
Install the corresponding agent CLIs first. Every command below names its
scope explicitly:

```bash
# 1) add just the brainstorming skill and register it with Codex
adg plugins add obra/superpowers --ref main --only skills \
  --skill brainstorming --target codex --project

# 2) connect the same managed plugin to Claude Code
adg plugins link --target claude --project

# 3) check the store against each runtime's native plugin state
adg plugins status --target codex --project
adg plugins status --target claude --project
```

The demo uses ADG 1.0.2 and a fixed upstream revision; its
[capture record](docs/marketing/capture.json) includes exact versions and
commands. A healthy status confirms plugin registration, not that an LLM has
executed the skill. Start a new agent session and verify skill discovery before
relying on it.

For plugins shared across projects, use `--global` consistently instead of
`--project`. To refresh the project store later, run
`adg plugins update --project`, then inspect status again. Read
[update and recovery behavior](docs/plugin-upgrade-migrations.md) before
changing an existing installation. ADG sends anonymous command telemetry by
default; see [what is collected and how to opt out](#telemetry).

Machine consumers can use `adg plugins list --json` and
`adg plugins status --json`; see [docs/cli-json.md](docs/cli-json.md) for the
stable output and exit-code contract.

`adg` is the only command you invoke — no Node build step beyond the global
install. To hack on the CLI itself, see [Developing from source](#developing-from-source).

## Copy-paste prompt for coding agents

Paste the prompt below into Codex, Claude Code, or another coding agent to have
it install ADG, add a plugin source, connect the installed plugins to the active
runtime, and verify the result. Replace the placeholders before sending it.

```text
Set up ADG for this environment and use it to install plugins from
anthropics/knowledge-work-plugins.

Requirements:
1. Inspect the current environment first. If `adg` is unavailable, install the
   stable `@rbbtsn0w/adg` package with an available supported package manager
   (`brew install adg` after `brew tap RbBtSn0w/tap`, or
   `npm install -g @rbbtsn0w/adg`). Do not modify the current project yet.
2. Use the <GLOBAL_OR_PROJECT> scope explicitly on every mutating command:
   `--global` for plugins shared across projects, or `--project` for this
   repository only. Do not rely on interactive prompts.
3. Inspect the source and installed plugin names, then install the requested
   plugins. Use `adg plugins add <OWNER/REPO_OR_LOCAL_PATH> --all
   <SCOPE_FLAG>` unless I list specific plugins or components below.
4. Connect the installed plugins to <codex|claude|antigravity|all> with
   `adg plugins link --target <TARGET> <SCOPE_FLAG>`. Let ADG manage runtime
   projections; do not manually edit or copy files into agent-specific plugin
   directories.
5. Verify the setup with `adg plugins list <SCOPE_FLAG>` and
   `adg plugins status --target <TARGET> <SCOPE_FLAG>`. Report the commands you
   ran, the installed plugin names, and any remaining drift or errors.

Requested plugins/components (optional): <ALL_OR_LIST>
```

For example, replace `<GLOBAL_OR_PROJECT>` with `global`, `<SCOPE_FLAG>` with
`--global`, and `<TARGET>` with `codex` for a personal Codex setup available in
every project.

---

# Works with existing ecosystems

ADG is **not** a new plugin format you have to migrate to. Any repo that already
ships `.claude-plugin/` or `.codex-plugin/` manifests is ingested as-is: on the
way in, `add` discovers each native manifest and **reverse-adapts** it into a
canonical `.agents/.plugin.json` (the inverse of `adapt`), then ADG manages and
re-projects it like any first-party plugin. No fork, no edits upstream.

The two examples below are real, popular repositories — neither is ADG-native.

### Example 1 — `anthropics/knowledge-work-plugins` (a category monorepo)

A marketplace monorepo where each top-level category (`engineering/`,
`marketing/`, `legal/`, …) is its own plugin with a `.claude-plugin/plugin.json`
and a `skills/` tree. Pull the whole thing, or sparse-checkout just the
categories you want:

```bash
# whole marketplace into the global store
adg plugins add anthropics/knowledge-work-plugins --ref main --global

# or fetch only one category from the large monorepo
adg plugins add anthropics/knowledge-work-plugins --ref main --sparse engineering --global

# each category's .claude-plugin manifest is reverse-adapted on import,
# then projected back onto the runtimes you use
adg plugins link --target claude --global   # register and install via the native CLI
adg plugins link --target codex  --global   # register and install via the native CLI
adg plugins list --global
```

### Example 2 — `obra/superpowers` (a single multi-runtime plugin)

A single skills plugin that already ships `.claude-plugin/`, `.codex-plugin/` and
a `skills/` library. Because the native manifests are already present, ADG simply
adopts it — discovery picks up the existing manifest, records provenance and a
content hash in the lock, and from then on it updates like any ADG plugin:

```bash
adg plugins add obra/superpowers --ref main --global

# now under management — same lifecycle as a first-party plugin
adg plugins list --global
adg plugins update --global
adg plugins link --target claude --global
```

### Example 3 — `cloudflare/skills` (auto-discovery and selective installation)

A repository containing skills for the Cloudflare Developer Platform. Although the repository doesn't explicitly declare an MCP configuration in its native `.claude-plugin/plugin.json` manifest, it includes a `.mcp.json` file in its root. ADG auto-discovers this file, allowing you to selectively choose which components, skills, or MCP servers to install:

```bash
# Add the cloudflare plugin globally (interactive guide asks which skills/MCP servers to install)
adg plugins add https://github.com/cloudflare/skills --global

# Or install it non-interactively, limiting to specific skills and MCP servers:
adg plugins add https://github.com/cloudflare/skills --global \
  --skill agents-sdk --skill cloudflare --skill durable-objects \
  --mcp wrangler-mcp --mcp d1-mcp
```

> Both repos are pulled by `owner/repo` shorthand over a shallow clone (sparse
> checkout when `--sparse` is given). Provenance — `{type:"github",repo,ref,path}`
> — plus a `sha256` integrity hash land in `.plugin-lock.json`, so the install is
> reproducible regardless of which ecosystem the plugin originally came from. See
> [Importing existing inventory (via `add`)](#importing-existing-inventory-via-add)
> for the discovery and reverse-adaptation details.

---

# Concepts (common)

These apply the same whether you run a released build or the source tree.

## Two command domains

| Domain | Command | Aligns to |
|--------|---------|-----------|
| **plugins** | `adg plugins <verb>` | native agent plugin flows and an ADG-managed store |
| **skills** | `adg skills <verb>` | [vercel-labs/skills](https://github.com/vercel-labs/skills) — a **vendored fork** (see [vendor/skills](vendor/skills/PROVENANCE.md)) |

For plugins, one universal manifest — `.agents/.plugin.json` — is the source
of truth for authoring. Runtime-specific manifests
(`.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`) are generated from
it, so a plugin is authored once and adapted to each runtime.

**Control plane vs export.** ADG's own management lives in the lock
(`.plugin-lock.json`: provenance, `sha256` integrity, dependencies) — that is the
only file ADG treats as authoritative for installed state. `marketplace.json`
is a thin runtime-facing export in the shape Codex consumes; ADG never manages
plugins through it.

See [docs/authoring.md](docs/authoring.md) to author a plugin, and
[docs/agents-spec.md](docs/agents-spec.md) for the `.agents/` directory spec.

### Local inspection and recovery

Use `adg query skills check --json` for canonical installed content,
`adg query plugins list --target codex` for supported components, and
`adg config explain` for the source of query preferences. These queries
are offline. Remote freshness and native activation require separate checks.
`adg recover skills demo --from ./backup` previews a missing payload restore.
Review the target and visibility before using the returned approval ID.
See [application boundaries and recovery](docs/skills-evolution.md).

## Default plugin layout

A repository without a manifest is also installable when it uses the standard
plugin locations: `skills/<name>/SKILL.md`, `hooks/hooks.json`, or `.mcp.json`.
ADG derives a default manifest from the locations that exist. Add
`.agents/.plugin.json` only when a source needs custom component paths or other
plugin metadata; its `skills`, `hooks`, and `mcpServers` fields override only
their matching defaults, while omitted fields inherit valid standard locations.
For structural sources, `--as` sets a stable installed identity and `--only`
limits both the stored payload and runtime exposure. In non-interactive runs,
discovered hooks or MCP require explicit `--only`. Default DSL applies only to
the source root, not to manifest-free member directories in a monorepo. Each
member of a multi-plugin repository needs either its own `.agents/.plugin.json`
or a native manifest (`.claude-plugin/plugin.json` or
`.codex-plugin/plugin.json`), which ADG reverse-adapts on add. A member with
neither manifest is not discovered. Select members with `--plugin` or `--all`.

## Layout

```
plugins/                       reference plugins + a generated marketplace
├── .plugin-lock.json          lock file (generated)
├── marketplace.json           marketplace listing (generated)
├── asc/                       strict plugin (explicit skills)
└── github-cr/                 non-strict plugin (auto-scanned skills)

schemas/                       JSON Schemas for the three ADG file formats
src/                           CLI library (manifest, hash, adapters, lock, ...)
bin/adg.ts                     CLI entry point
test/                          node:test suite
```

A single plugin directory:

```
asc/
├── .agents/.plugin.json       universal manifest (source of truth)
├── .claude-plugin/plugin.json generated by `adg plugins adapt`
├── .codex-plugin/plugin.json  generated by `adg plugins adapt`
├── skills/<kebab-name>/SKILL.md
├── agents/  commands/  hooks/  apps/  .mcp.json
└── README.md
```

## File formats

| File | Schema | Role |
|------|--------|------|
| `.agents/.plugin.json` | [adg-plugin.schema.json](schemas/adg-plugin.schema.json) (`adg.plugin/v1`) | Universal manifest — source of truth |
| `.plugin-lock.json` | [plugin-lock.schema.json](schemas/plugin-lock.schema.json) (`version: 3`) | **Control plane** — ADG's authoritative state |
| `marketplace.json` | [marketplace.schema.json](schemas/marketplace.schema.json) | **Export** — de-facto catalog for Codex |

The split is deliberate:

- **Lock (control plane, ADG-owned).** Carries provenance (`origin`, a
  discriminated `source` union: `{type:"local",path}` / `{type:"github",repo,ref?,path?}`
  / `{type:"git",url,ref?,path?}`), `sha256` content integrity, resolved
  `version`, and dependencies. Every control operation — `list`, `update`,
  `link`, collision detection, dependency resolution — keys off the lock.
  Installing a same-named plugin from a *different* `origin` is rejected as a
  collision.
- **Marketplace (export, runtime-owned shape).** Written in the de-facto shape
  Codex consumes (`{ name, source: { source, path }, policy, category }`, no
  ADG-specific schema). ADG never reads it as authority — it is regenerated from
  the plugin directories. Integrity/version/provenance deliberately do **not**
  appear here; they live in the lock.

`strict: true` exposes only the manifest's declared skills; `strict: false`
auto-scans the `skills/` directory (Claude "skill-bundle" form). The Codex
manifest always emits an explicit `skills` array.

---

# Commands (common)

The command surface is identical in both modes — **only the launcher differs**:

| Mode | Launcher | Setup |
|------|----------|-------|
| Released build | `adg …` | install the package (see [Install and quick start](#install-and-quick-start)) |
| From source (debug) | `node bin/adg.ts …` | clone + `npm install` (see [Developing from source](#developing-from-source)) |

The examples below use the released `adg` launcher. **When running from source,
replace `adg` with `node bin/adg.ts`** — everything else is the same.

```bash
# scaffold a new plugin under ./plugins/<name>
adg plugins init my-plugin

# generate runtime manifests (claude | codex | all)
adg plugins adapt plugins/my-plugin --target all

# validate manifest + referenced paths
adg plugins validate plugins/my-plugin

# add from a local dir: copy, adapt, hash, update lock + marketplace
adg plugins add plugins/my-plugin --project        # <repo>/.agents/plugins
adg plugins add plugins/my-plugin --global         # ~/.agents/plugins
adg plugins add plugins/asc --dir plugins          # explicit target dir

# add from GitHub (shorthand, @ref, or full URL)
adg plugins add owner/repo --dir plugins
adg plugins add owner/repo@v0.1.0 --plugin asc --dir plugins
adg plugins add https://github.com/owner/repo.git --ref main --dir plugins
adg plugins add plugins/asc --dir plugins --no-deps   # skip transitive deps

# add existing native plugins — Codex/Claude manifests are reverse-adapted into
# .agents/.plugin.json automatically during discovery (no separate `import` verb)
adg plugins add owner/repo --ref main --sparse .agents/plugins --sparse plugins --global
adg plugins add ./some/local/repo --dir plugins
adg plugins import-skills ~/.agents/skills --as asc --prefix asc- --dir plugins

# project installed plugins into a runtime's discovery path (store stays the source of truth)
adg plugins link   --target codex --global          # enable in one agent (regenerate .codex-plugin)
adg plugins link   --target claude --global         # register and install via the native CLI
adg plugins unlink --target antigravity asc         # disable in one agent only (supports agent-only residuals)
adg plugins unlink --target all asc                 # disable in all agents
adg plugins disable --global asc                    # persistently disable everywhere; keep store payload
adg plugins enable --global asc                     # restore from the store in every compatible agent
adg plugins sync   --target antigravity asc         # reconcile one agent to the store (clears residual)
adg plugins sync   --target all --global            # reconcile all agents to the store in one go
adg plugins marketplace sync owner/repo --target all     # same, scoped to a whole source across all agents

# diagnose & maintain
adg plugins status --target antigravity    # live-diff store vs agent (isolates global plugins if project is uninitialized)
adg plugins update --dir plugins           # re-fetch remote sources; rescan local ones in place
adg plugins list --dir plugins             # list locked plugins
adg plugins migrate --dir plugins          # upgrade legacy locks and move flat installs

```

Two layers, with the store as the system of record. `add` / `remove` control the
payload; `enable` / `disable` persist whether a stored plugin should be projected
to any agent. Agents are projections of that desired state: `link` / `unlink`
remain temporary per-agent controls, while `sync` restores the store state.
`remove` deletes from the store and every agent; `disable` keeps the payload,
source, version, and marketplace entry so updates and later re-enabling remain
available.

Disabled plugins stay in their existing on-disk paths. Their lock entry records
`state: "disabled"`; Codex and Claude installations are removed and Antigravity's
discovery manifest/projection is cleared. `update` may refresh a disabled
plugin's payload but never activates it. `list` groups enabled and disabled
entries, and `status` distinguishes intentional disablement from runtime drift.

`adg plugins update -g` updates the global store and follows relocated skills
using ADG's installation history and the current source catalog. Existing
marketplace `renames` entries handle plugin identity changes. If an older update
lost selection history, the same command can recover a verified historical
release and offer restoration candidates whose prior selection is unknown.
The default keeps the current selection; choosing individual candidates starts
with none selected. Deferred recovery is recorded separately from exclusions,
so repeated updates stay quiet. Use the same update command with `--repair` to
reconsider deferred candidates. Publishers use their ordinary
manifests and marketplace. Existing pins, disabled state and component selections are
preserved. An interrupted migration resumes on the next update, including when
the source is offline.

Use `plugins update --verbose` or `--json` to see skill content changes,
selection and review outcomes. An unselected skill can be available from the
source even when the plugin version already matches. Runtime synchronization is
reported separately from the source and store results.

When the publisher documents a replacement, change only the installed plugin's
skill selection:

```sh
adg plugins reselect formatter --skill format-check --replace format-old --global
```

Omit `--replace` to add a skill missing from the current selection. The command
uses the recorded source/ref and preserves the other installed plugins and saved
runtime choices. Interactive use previews the change. Use `--yes` for a fully
specified non-interactive selection. Changes to executable permissions still
require the existing review. If synchronization is pending, run `plugins update`
with the same scope to resume it.

ADG reads existing lock formats 3 through 5 and writes format 6 for recovery
history. Every ADG installation sharing the same store must support format 6;
older clients cannot read a store after it has been upgraded.

`plugins add <source> --all` subscribes to future plugins from that source.
Selecting plugins individually maintains that selection. `plugins update --all`
includes available plugins for this run. Explicit removals remain excluded.
New hook handlers and MCP services require review before activation.
Partial skill choices survive plugin splits and merges, including whole-source
subscriptions and one-time `--all` updates. An unattended update defers unknown
historical choices, reports outstanding permissions and preserves affected
contents. Use `--verbose` for details or `--json` for a structured report;
`deferredRecovery` identifies unknown candidates separately from `notRestored`.
See the [update and recovery behavior](docs/plugin-upgrade-migrations.md).

For the local-directory-source flow into Claude's registry/cache, see
[docs/local-plugin-registration.md](docs/local-plugin-registration.md).

#### On-disk layout

Plugins are grouped on disk by the source they came from. Remote installs nest
under a per-marketplace bucket; local installs stay flat:

```
.agents/plugins/
├── .plugin-lock.json
├── marketplace.json
├── my-local-plugin/              ← local: flat
└── owner__repo/                  ← remote: owner/repo, "/" flattened to "__"
    ├── asc/
    └── github-cr/
```

The plugin **name stays the unique key** across the lock, `marketplace.json`, and
the runtime projections — nesting is organizational only, so two sources still
can't both install a plugin of the same name. `marketplace.json`'s `source.path`
tracks the real on-disk path (e.g. `./owner__repo/asc`), keeping the Codex export
accurate. Run `adg plugins migrate` once to lift an older flat store into this
layout.

### Skills domain

`adg skills <verb>` (add/use/remove/list/find/update/init) is a **vendored fork**
of [vercel-labs/skills](https://github.com/vercel-labs/skills) under
[vendor/skills/](vendor/skills/) — `adg skills` forwards all args to it. Run
`adg skills --help` for its full usage.

The vendored baseline is **v1.10.1**. Run `adg skills install` without a
source to restore the project lock. Use `install --dry-run` for a preview.
Both `install` and `sync` default to frozen lockfiles in CI. A writable
restore can migrate a v1 project lock to v2. Review the diff before sharing it.

`adg skills sync` reads dependency and workspace skills. Use `--dry-run` to
preview, `--copy` for copies, `--no-cleanup` to retain old skills, or
`--no-remote` to skip Git sources in package fields. The experimental command
names remain aliases. Use `check --project` to inspect drift, `update --source`
to narrow the scope, and opt into `--discover` or `--prune` explicitly.
See [compatibility and architecture](docs/skills-evolution.md) and
[vendoring history](vendor/skills/PROVENANCE.md).

> **License.** This fork retains the upstream [MIT license](vendor/skills/LICENSE)
> and [third-party notices](vendor/skills/ThirdPartyNoticeText.txt).

### Install scopes

- `--project` (default) → `<repo>/.agents/plugins`
- `--global` → `~/.agents/plugins`, honoring `ADG_PLUGINS_HOME`, then
  `XDG_STATE_HOME/.agents/plugins`
- `--dir <path>` → an explicit plugins directory

**Safety:** ADG only ever reads and writes the `plugins/` subtree of a scope.
The sibling `~/.agents/AGENTS.md` and `~/.agents/skills/` are never touched.

### Sources & dependencies

`add` accepts a local path or a GitHub source (`owner/repo`,
`owner/repo@ref`, or a `github.com` URL). GitHub sources are shallow-cloned to a
temp dir (with cone-mode sparse checkout when `--sparse` is given); the lock
records the `origin` (`{type:"github",repo,ref,path}`) for reproducibility.

Plugin `dependencies` are resolved against sibling plugins in the same source
tree: install order is a topological sort with semver (`^`, `~`, exact, `*`,
comparators) checks; cycles / missing deps / version conflicts fail fast. Pass
`--no-deps` to install only the requested plugin.

### Importing existing inventory (via `add`)

`add` also brings non-ADG plugins under management. During discovery it scans the
source for `.agents/.plugin.json` (or legacy `.adg-plugin`), `.codex-plugin` or
`.claude-plugin` manifests; native manifests are **reverse-adapted** into a
canonical `.agents/.plugin.json` (the inverse of `adapt`) and installed
normally. `import-skills` wraps a flat
`<name>/SKILL.md` directory (e.g. a pile of global skills) into a single plugin,
optionally filtered by `--prefix`.

### Runtime mapping (`link`)

A single managed store is projected into each runtime's plugin format. Codex
and Claude Code registration uses their native CLIs, which own their respective
registries and caches:

| | Codex (OpenAI) | Claude Code (Anthropic) |
|---|---|---|
| plugin manifest | `.codex-plugin/plugin.json` (generated) | `.claude-plugin/plugin.json` (generated) |
| marketplace source | ADG-generated catalog and configured source root | ADG-generated `.claude-plugin/marketplace.json` |
| native activation | `codex plugin marketplace` and `codex plugin add` | `claude plugin marketplace` and `claude plugin install` |

`link --target codex` and `link --target claude` generate the matching projection,
register the catalog, and activate the installed plugins through the native
CLI. A store-scoped marketplace identity keeps project and explicit stores
distinct from the global store. Native registries and caches can still live
outside the project; `--project` is an installation scope, not a security
sandbox. See [local registration](docs/local-plugin-registration.md) for details
and the [Antigravity specification](docs/agents/antigravity.md) for its separate
projection and discovery model.

---

# Developing from source

For working on the CLI itself, or testing a plugin before release. The CLI runs
directly on the supported Node.js versions above via native TypeScript
type-stripping — **no build step**.

```bash
git clone <this-repo> && cd adg
npm install                   # dev-only: typescript + @types/node

# run any command straight from source (replace `adg` with this prefix)
node bin/adg.ts --help
node bin/adg.ts plugins validate plugins/asc

# quality gates
npm test                      # node --test
npm run typecheck             # tsc --noEmit
npm run check:docs            # internal Markdown links
npm run build
npm run check:package-smoke   # install and exercise the packed CLI
```

Debugging tips:

- **Use a scratch target, not your real environment.** Prefer `--dir /tmp/store`
  over `--global` while iterating, so you never write to `~/.agents/plugins` or
  `~/.claude/skills` by accident:
  ```bash
  node bin/adg.ts plugins add ./some/repo --dir /tmp/adg-store
  node bin/adg.ts plugins list --dir /tmp/adg-store
  ```
- **Refreshing scratch artifacts:** `.plugin-lock.json` and `marketplace.json`
  inside your chosen `--dir` store are generated. Re-sync that store with
  `node bin/adg.ts plugins update --dir /tmp/adg-store`.
- **Inspect generated manifests** inside the scratch store to confirm adaptation
  output without relying on ignored repository-local artifacts.
- GitHub clone/sparse logic is injectable (`gitRunner`) and covered offline by
  the test suite; live network clones are exercised by `import owner/repo`.

## Telemetry

`adg` sends anonymous OpenTelemetry usage spans (command names, outcomes,
timings) to `https://telemetry-gateway.hamiltonsnow.workers.dev/v1/traces`, a
maintainer-run gateway on Cloudflare Workers, by default. A sanitized command
*shape* is included in each span: [`sanitizeArgs`](src/telemetry.ts) keeps
only the top two positions after `adg` — the domain and its verb (e.g. `adg
plugins add [VALUE] [FLAG]`) — redacting everything past that depth (`adg
plugins marketplace list` → `adg plugins marketplace [VALUE]`) as well as
every positional value, including file paths, to `[VALUE]`. The literal
argument values themselves — plugin names, sources, paths — are never
included.

Dev and PR-preview builds (a `-dev.*` prerelease or build metadata such as
`+local`) send the same spans to the development gateway,
`https://telemetry-gateway-development.hamiltonsnow.workers.dev/v1/traces`,
so pre-merge traffic stays out of the production dataset. Published releases,
including `beta` and `rc` prereleases, use the production gateway.
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` and `OTEL_EXPORTER_OTLP_ENDPOINT` still
override either default.

Opt out with any of:

```bash
export DO_NOT_TRACK=1        # community-standard opt-out
export DISABLE_TELEMETRY=1   # adg-specific opt-out
export OTEL_SDK_DISABLED=true
```

See [src/telemetry.ts](src/telemetry.ts) for exactly what's collected and how
it's sanitized.

## Contributing

All feature/fix pull requests target the **`main`** integration branch. See [CONTRIBUTING.md](CONTRIBUTING.md) and
[docs/branching-and-release.md](docs/branching-and-release.md).

## License

MIT
