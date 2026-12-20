# ADG — Cross-Agent Plugin Control Plane

**One plugin lockfile. Every coding agent.**
Cherry-pick skills once. Sync across **Claude Code**, **Codex**, and **Antigravity**.

Stop maintaining fragile symlinks across `.claude/`, `.codex/`, and `.agents/` —
and stop loading entire plugin packs into your context window when you only need
one skill. ADG maintains a single lockfile-backed store (`.plugin-lock.json`)
where you selectively install only the skills, hooks, or MCP servers you want,
then project and register them into each agent runtime.

![ADG installs a skill from superpowers, connects Claude Code, and checks Codex and Claude registration.](website/assets/workflow.gif)

Recorded with ADG 1.0.2 (real CLI output, edited into a 10-second replay; waits condensed).
[Watch with playback controls](website/assets/workflow.mp4) ·
[Static walkthrough](website/assets/workflow-poster.png) ·
[Text transcript](docs/marketing/transcript.md) ·
[Capture record](docs/marketing/capture.json) ·
[Website](https://adg.rbbtsn0w.me/)

## Install and quick start

Requires Node.js 22.22.2 or later. Installs the latest stable release from git
tags (the demo above was recorded with ADG 1.0.2).

```bash
# Try immediately without a global install
npx @rbbtsn0w/adg --help

# Or install the CLI once (latest stable release)
npm install -g @rbbtsn0w/adg
# Homebrew
brew tap RbBtSn0w/tap && brew install adg
```

Try cherry-picking a single skill in a project where you use both Codex and
Claude Code (with their native CLIs installed). Every command names its scope
explicitly:

```bash
# 1) Cherry-pick only the brainstorming skill (no hooks/MCP bloat) and register with Codex
npx @rbbtsn0w/adg plugins add obra/superpowers --ref main \
  --only skills --skill brainstorming --target codex --project

# 2) Project and register the same managed plugin into Claude Code
npx @rbbtsn0w/adg plugins link --target claude --project

# 3) Check managed store vs each runtime's native plugin state
npx @rbbtsn0w/adg plugins status --target codex --project
npx @rbbtsn0w/adg plugins status --target claude --project
```

> If you installed `adg` globally, replace `npx @rbbtsn0w/adg` with `adg`. Use
> `--global` consistently instead of `--project` for a personal store shared
> across repositories. A healthy `status` confirms name-level registration, not
> LLM execution — start a new agent session to confirm skill discovery.

<details>
<summary>Copy-paste prompt for coding agents (read-only inspection first, asks before mutating)</summary>

Paste this prompt into Claude Code, Codex, or another coding agent. Replace the
placeholders before sending it.

```text
Help me set up ADG and install plugins from <OWNER/REPO_OR_LOCAL_PATH>.

Requirements:
1. Read-only inspection first: check whether `adg` is installed (`adg --version`),
   which supported agent CLIs/runtimes are present, and whether `<SCOPE_FLAG>`
   (`--project` or `--global`) already has a managed store (`adg plugins list <SCOPE_FLAG>`).
   Do NOT install packages or modify any files yet.
2. Propose a concise plan listing the exact commands you will run (including
   explicit `--project` or `--global` scope, `--only` / `--skill` filters if any,
   and `--target <codex|claude|antigravity|all>`), then STOP and ask for my
   confirmation before running any mutating command.
3. After I confirm: if `adg` is missing, install the latest stable `@rbbtsn0w/adg`
   (`npm install -g @rbbtsn0w/adg` or `brew tap RbBtSn0w/tap && brew install adg`,
   or run via `npx @rbbtsn0w/adg`).
4. Add only the requested plugins/components and connect them with
   `adg plugins link --target <TARGET> <SCOPE_FLAG>`. Do not manually edit or
   symlink agent-specific plugin directories.
5. Verify with `adg plugins list <SCOPE_FLAG>` and
   `adg plugins status --target <TARGET> <SCOPE_FLAG>`, then report the commands
   run, installed plugin names, and any drift or errors.

Requested scope: <project|global> (<--project|--global>)
Requested target runtime(s): <codex|claude|antigravity|all>
Requested plugins/components: <SPECIFIC_SKILLS_OR_PLUGINS>
```

</details>

## Runtime support

| Runtime | Status | Integration | Supported components | Verification |
|---|---|---|---|---|
| **Codex (OpenAI)** | **GA** | Native CLI registration (`codex plugin`) | `skills`, `hooks`, `mcp` | Verified in live demo capture (`Recorded with ADG 1.0.2`) |
| **Claude Code (Anthropic)** | **GA** | Native CLI registration (`claude plugin`) | `skills`, `agents`, `commands`, `hooks`, `mcp`, `apps` | Verified in live demo capture (`Recorded with ADG 1.0.2`) |
| **Antigravity** | **Preview** | Directory projection (`<ws>/.agents/plugins/<name>` / `~/.gemini/config/plugins/<name>`, no native CLI/marketplace) | `skills`, `agents`, `commands`, `hooks`, `mcp` (no `apps`) | 52 automated unit/integration tests; excluded from live CLI demo capture |

See [docs/local-plugin-registration.md](docs/local-plugin-registration.md) for
Codex/Claude native registry behavior and
[docs/agents/antigravity.md](docs/agents/antigravity.md) for Antigravity
directory projection details and limitations.

## Works with existing ecosystems

ADG is **not** a new format you have to migrate upstream repos to. Repositories
shipping `.claude-plugin/`, `.codex-plugin/`, or a standard `skills/<name>/SKILL.md`
layout are ingested as-is: `adg plugins add` reverse-adapts native manifests
into a canonical `.agents/.plugin.json`, records provenance and a `sha256` hash
in `.plugin-lock.json`, and projects onto the runtimes you choose.

- **Category monorepos** (e.g. `anthropics/knowledge-work-plugins` with `--sparse engineering`)
- **Multi-runtime plugins** (e.g. `obra/superpowers` with `--only skills --skill brainstorming`)
- **Auto-discovered MCP & skills** (e.g. `cloudflare/skills` with `--skill ... --mcp ...`)

See [Works with existing ecosystems](docs/cli-reference.md#works-with-existing-ecosystems)
for full examples.

## Two command domains

| Domain | Command | Role |
|---|---|---|
| **plugins** | `adg plugins <verb>` | **Primary control plane** — lockfile-backed store (`.plugin-lock.json`), selective installs, native registration, and drift checks |
| **skills** | `adg skills <verb>` | **Vendored compatibility/migration layer** — forked from [vercel-labs/skills](https://github.com/vercel-labs/skills) (see [vendor/skills/PROVENANCE.md](vendor/skills/PROVENANCE.md)) |

## Documentation & CLI reference

- **Full CLI reference, lockfile v3–v6, on-disk layout, and developing from source:** [docs/cli-reference.md](docs/cli-reference.md)
- **Machine-readable JSON & exit-code contract:** [docs/cli-json.md](docs/cli-json.md)
- **Update, reselect, and recovery behavior:** [docs/plugin-upgrade-migrations.md](docs/plugin-upgrade-migrations.md)
- **Authoring plugins & `.agents/` spec:** [docs/authoring.md](docs/authoring.md) · [docs/agents-spec.md](docs/agents-spec.md)
- **Skills compatibility & recovery boundaries:** [docs/skills-evolution.md](docs/skills-evolution.md)

## Telemetry

ADG collects **anonymous command shape** telemetry by default (domain, verb,
exit status, and duration) via OpenTelemetry to a maintainer-run Cloudflare
Workers gateway (`https://telemetry-gateway.hamiltonsnow.workers.dev/v1/traces`).
[`sanitizeArgs`](src/telemetry.ts) keeps only the top two command positions
after `adg` — plus a third structural subcommand position for `query` and
`plugins marketplace` / `plugins cache` (e.g. `adg plugins add [VALUE] [FLAG]`,
`adg plugins marketplace list`) — and redacts all literal argument values,
plugin names, repositories, file paths, and flags before export. An explicit
first-run terminal notice informs you when telemetry is active.

Dev and PR-preview builds (`-dev.*` / `+local`) route to the development
gateway; `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT`
override either default.

To **opt out of telemetry**, set any of:

```bash
export DO_NOT_TRACK=1
export DISABLE_TELEMETRY=1
export OTEL_SDK_DISABLED=true
```

These settings disable OpenTelemetry export. Normal CLI operations that need the
network (such as git clones, stale update checks against the npm registry, or
`adg skills add` security audit lookups) still perform their requested network
requests. See [src/telemetry.ts](src/telemetry.ts) for the exact span schema and
sanitization implementation.

## Contributing

All feature and fix pull requests target `main`. See
[CONTRIBUTING.md](CONTRIBUTING.md) and
[docs/branching-and-release.md](docs/branching-and-release.md).

## License

MIT
