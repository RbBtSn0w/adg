# Skills integration and ADG architecture decisions

## What changed on 2026-12-13

ADG tracks the upstream [v1.10.1 release](https://github.com/vercel-labs/skills/releases/tag/v1.10.1)
at `71e158f`. The [range from v1.7.4](https://github.com/vercel-labs/skills/compare/v1.7.4...v1.10.1)
contains 170 commits. The upstream [main snapshot](https://github.com/vercel-labs/skills/compare/v1.10.1...d6a9216cb6f70efaec9906aa923dd4a3d4b1f5a3)
contains 44 more. We took one narrow fix from that range,
[invalid root manifest handling](https://github.com/vercel-labs/skills/pull/3041).
An unreadable, malformed, non-object or out-of-project root package.json now
stops sync before cleanup. A missing manifest retains upstream semantics.
The error omits the JSON payload. Other main-only features below remain proposals.

| User action | Behavior and compatibility |
| --- | --- |
| Add | Glob selectors, local aliases with `--rename`, quiet mode and JSON. A bare domain can trigger HTTPS discovery. Use an explicit relative path for local sources. Grouped selection keeps installed hints. |
| Restore | `install` without a source uses recorded commits when available. A branch may move independently. Failed entries survive and other groups can finish. A successful command does not imply every legacy or download entry has a Git pin. |
| Sync | Workspace and dependency inputs, frozen mode, stale-entry confirmation and ownership checks. Preview with `--dry-run`; `--no-cleanup` preserves stale entries. Explicit yes can authorize cleanup. |
| List and check | Compare actual targets with lock entries. Missing, untracked and modified have different meanings. Check can exit 1 for drift as well as failures. Automation must retain diagnostics. |
| Update | `--source` filters the tracked source. Discovery and verified removal are opt-in flags. Interactive deletion prompts can still appear. Unknown update flags fail. Install and update now share a pipeline. |
| Audit | Public GitHub sources can be queried by upstream name. Unknown and private visibility stay out of audit requests. ADG event opt-out leaves safety checks active. Flagged updates prompt in interactive mode. In v1.10.1 a noninteractive or yes run can proceed after a warning. Audit is advisory and cannot grant plugin execution rights. |

### Migration and recovery

1. Save the current lock and any edited skill directories independently. Record
   the ADG version and whether each target is a copy or link. Source upgrade
   alone writes no user lock.
2. Run `adg skills install --dry-run` and `adg skills check --project` in a
   disposable checkout first. A project v1 hash is converted only after
   verifying installed bytes. Missing or mismatched content gets an empty
   hash in the migration result. Review it before restoring over edits.
3. A writable install can persist v2 and backfill eligible pins. The v2
   SHA-256 input uses UTF-8 byte ordering, framed paths and lengths, and
   normalized text line endings. The global lock remains v3. GitHub subtree
   SHAs are separate from project content hashes. An old global SHA-256
   entry can require a refresh. Never silently mark an unverified checkout
   current by assigning it today's upstream SHA.
4. Review the lock diff. Restore with `adg skills install --frozen-lockfile`
   in a clean checkout and compare the lock bytes and installed files. Frozen
   protects the lock, while installation can still change files. Check for
   missing commits and unavailable credentials independently.
5. To roll back, restore the old CLI, matching saved lock and edited payloads
   together. Reconcile links before reopening the runtime. An old writer may
   mishandle a newer schema. Atomic lock replacement protects a single file,
   not a whole multi-target install.

## Integration boundary today

```text
bin/adg.ts
  plugins -> src/commands -> selection and migration plan -> store -> runtime adapters
  skills  -> one Node child -> vendor/skills/src/cli.ts -> commands
                                                -> add/pipeline -> agents/installer
                                                -> sources, skills, lock, security
                                    internal API -> shared operations
```

The [upstream API](https://github.com/vercel-labs/skills/blob/v1.10.1/docs/api.md)
exports explicit agent, resolve, install, list, remove and search operations.
It does not provide complete update/sync parity. The child isolates process
exit, terminal state, environment, module caches and exporter shutdown.
Nested self-invocation has been removed. The root CLI suppresses its banner
and update notice for quiet and JSON calls. The plugin skill resolver in
`src/skills.ts` still describes manifest exposure. It does not install standalone
skills or own their lock.

ADG keeps its XDG universal path and global lock, filters inherited Git hooks,
scopes explicit API tokens to github.com and falls back to host-specific
`gh api`. Remote repository-root installs copy only SKILL.md. Put required
support files in a named skill subdirectory. Generic Git restore carries
locked subpaths separately; file URLs can carry a commit fragment. The
shared OTel provider receives bounded events and subprocess outcomes. Raw
upstream HTTP event delivery and arbitrary metadata forwarding stay disabled.

## Design rationale and remaining work

The original design below describes the direction beyond the upstream sync.
The implemented local subset and remaining boundaries are documented under
the maintenance procedure, offline queries, recovery and query preferences.
The internal interfaces are not a public SDK.

### 1. Make the fork measurable

Generate a report from the pinned tree, comparing normalized relative paths
and content digests. Classify every difference by owner, upstream reference,
local test and removal condition. Keep dependencies, notices, test harness
and runtime deltas separate. Fail on an unclassified delta or a stale fixture
assumption. Keep the stable release as the default update target. Compare
main separately for narrowly scoped backports.

Prioritize [same-host submodules](https://github.com/vercel-labs/skills/pull/2992)
and [updating existing targets](https://github.com/vercel-labs/skills/pull/2630).
Exercise relative URLs, mixed hosts, nested submodules, missing checkouts,
copies and symlinks. v1.10.1 limits protocols but does not enforce same-host
recursion. Treat an incomplete checkout as insufficient deletion evidence.
Evaluate the main branch's blob hash comparison fix against equivalent Git,
blob and installed folder fixtures before changing any stored hash.

### 2. Add a read-only service boundary first

Introduce an internal skills adapter with list and resolve operations, a
request-scoped cwd, home, host, cancellation signal and progress sink. Use
the named upstream exports behind it. Return normalized facts plus structured
diagnostics. Never import the CLI entry module from library code. Keep the
child as the default until in-process calls can run twice with different
homes, agent markers and token scopes without shared state or exporter
shutdown. Resolve may fetch and must expose its network policy.

Use the existing `src/command-outcome.ts` for exit status. Add an optional
diagnostic code, operation, phase, retryability and a separate drift flag to
an internal result. Render text and versioned JSON from that result. Preserve
existing `add --json` arrays. A check with drift, a refused audit, a network
failure and a cancelled prompt must produce distinguishable results. Gate a
public export on declaration snapshots, package import tests, and a defined
compatibility policy. Roll back by routing reads through the existing child.

### 3. Share planning concepts and keep separate writers

Reuse `src/source-intent.ts`, `src/source-history.ts`, `src/plugin-changes.ts`
and `src/upgrade-plan.ts` as the plugin implementation. Expose a common
read-only comparison with domain, scope, host, source, tracking ref, resolved
commit, original name, installed alias, relative path and target. Tag hashes
by algorithm and purpose. Plugin sourceHash, installedHash, Git tree IDs and
project computedHash cannot be compared across purposes.

| Evidence | Proposed action | Required protection |
| --- | --- | --- |
| Lock and bytes agree | Keep | No write or runtime restart |
| Lock only | Restore | Verify pinned content and current target ownership |
| Files only or ambiguous rename | Report | Require explicit adoption or selection |
| Local edits and upstream drift | Conflict | Preserve edited payload and offer a diff |
| Verified deletion | Propose removal | Check ownership, explicit choice and unchanged preconditions |
| Timeout, auth failure, incomplete tree | Unknown | Preserve payload and receipt, retry that source only |

Fetch independent sources with bounded concurrency. Preserve display order.
Before applying a plan, acquire the relevant store lock and recheck the
snapshot digest, target identity and authorization. Abort stale operations
and replan. Use existing plugin migration transactions and native retries
for plugins. Keep standalone locks under their own file mutex. If both
domains target the same directory, report a conflict before writing. Avoid
nested store locks. A shared report can show partial success without claiming
cross-domain atomicity. Verify with competing writers, interrupted publication,
offline replay and unchanged second runs.

### 4. Defer configuration and runtime convergence until policy is explicit

Upstream main adds [layered YAML](https://github.com/vercel-labs/skills/pull/2980),
lazy agent definitions and optional ignore-file management. Start with a
per-request agent registry that separates detection, supported operations,
canonical paths and runtime activation. Cache scans by real path for the
request lifetime only. Keep plugin adapters responsible for native hooks,
marketplace registrations and repair.

For proposed configuration, show the effective value and its origin. Allow
project defaults for selectors and display. Reserve credential sources,
execution permission, audit bypass, cross-host fetch and destructive cleanup
for trusted user policy and explicit invocation. A project must never escalate
its own permissions. Require explicit opt-in and an exact diff for ignore-file
changes. Test two projects in one process, conflicting user/project settings,
disabled config and an untrusted checkout. Retain the CLI-only path until
those tests pass.

### Verification and rollout criteria

Run root typecheck, build, tests, dependency floors, documentation and isolation
checks, then the upstream compatibility runner and installed tarball smoke.
The runner overlays the fork on the exact public tag in a temporary checkout.
It adapts XDG paths, local Git mirrors, parser and privacy expectations.
It omits upstream bundle tests and two incompatible HTTP/auth assertions.
ADG covers its own archive, no raw HTTP events and private-repository retries.
Keep the upstream result labeled as adapted. Add macOS, Windows and Linux
coverage before claiming platform parity.

Measure cold start, repeated list, no-op check, changed-source fetches and
repair separately on identical fixtures and Node versions. Record median,
p95, subprocess count and bytes fetched. OTel dimensions must remain bounded
by domain, operation, phase, outcome and error category. Never export source
names, URLs, prompts, paths, command text, digests or user-provided metadata.
Advance each stage only after behavior parity, zero unexpected writes, and
repeatable rollback. Release and publication remain separate decisions.

## Maintainer procedure for the next release

Use clean HTTPS clones of the public repository. Fetch tags and origin/main
before comparing. Check the release and its resolved SHA independently.
BASE must be detached at the inventory commit. NEXT is a separate checkout
at the selected stable tag. MAIN is at origin/main.

```sh
npm run skills:vendor -- verify "$BASE"
npm run skills:vendor -- compare "$BASE" main "$MAIN"
npm run skills:vendor -- compare "$BASE" "$TAG" "$NEXT"
npm run skills:vendor -- prepare "$BASE" "$TAG" "$NEXT" "$NEW_DIRECTORY"
```

Review the dependency ranges, MIT grant and notice changes before importing.
Prepare only accepts release tags. It never changes the fork. Review overlaps
even on a clean merge. Resolve delete/modify conflicts explicitly in the
fresh directory. For an absorbed patch, run its regression tests before
removing the rationale. A matching file digest proves byte equivalence only.
For a main-only fix record a separate backport and a retirement test.

After review, replace the runtime tree, adjust provenance, keep the root
dependency floors in sync and refresh inventory.json. Use the exported
`tree(dir, true)` for upstream and `tree(dir)` for local LF-normalized SHA-256
digests. Record null for local additions on the upstream side. Each difference
needs a patch group with a reason, reference, tests and removal condition.
Review the harness digests separately. Keep upstream assertions intact when
adapting fixtures. The update mocks supply the checkout used during install,
and the snapshot test uses a stub tracer so Git can execute. The two policy
exclusions cover unauthenticated 403 handling and the disabled HTTP event
transport. See skills-private-repo and skills-telemetry tests. The npm package
smoke replaces upstream dist tests. Platform-only cases run on their target OS.

Run verify against NEXT, check:vendor-deps, check:vendor-upstream, typecheck,
build and test. Install the packed artifact through check:package-smoke.
Keep the sync and policy changes separately reviewable. Never reuse the
preview as an installed tree.

## Offline application queries

`adg query <plugins|skills> <list|discover|check|inspect|resolve|search>`
provides a separate local view. The last three operations take a name
(search accepts a substring). Project is the default. Use --global for
the user store. --json prints one result, --quiet suppresses rendering
and --verbose includes the count. Examples:

```sh
adg query skills discover --json
adg query plugins inspect demo --global
adg query skills check --project
```

The CLI translates the result to CommandOutcome. Success returns zero,
cancellation returns 130 and other outcomes return one. Read status and
diagnostics for drift, partial evidence, unsupported schemas, action required,
failure and retryable store errors. Progress is separate from the final
result. The internal query function accepts absolute paths, explicit
environment, optional cancellation, progress and caller-owned span. It
does not create a provider, parse CLI arguments or install global handlers.
Each call reads a fresh snapshot. The upstream API still has ambient agent
definitions, process-level state and a different global path contract.

List and resolve read tracked identities. Discover adds untracked directories.
Check verifies managed plugin content and canonical v2 skills. Global Git
tree IDs and legacy skill hashes cannot attest installed bytes. Unknown
evidence requires investigation. Native registration, other agent copies
and remote freshness are outside this view. Existing list, update and
check commands retain their richer runtime and network behavior. No
public SDK, store migration or implicit authorization is introduced.

## Reconciliation and recovery

The existing upgrade planner owns declared source policy, requested roots,
exclusions, historical choices and effective component dependencies.
Source history and the migration transaction retain old owners until
successors verify. Registration planning compares agent observations with
desired state. The native retry journal tracks activation independently.
The offline recovery service only fills a missing canonical payload.

| Evidence | Decision and owner |
| --- | --- |
| Matching installed hash | Keep. Never activate on a payload-only retry. |
| Missing directory and matching backup | Preview restore. No receipt or unknown selection blocks it. |
| New upstream revision | Existing update compares actual content and respects exclusions. |
| Untracked, locally edited, incomplete or linked | Preserve and inspect. No automatic adoption. |
| Rename or relocation | Resolve with source history or skill path matching. Defer ambiguity. |
| Possible removal | Confirm absence in a complete Git tree and verify original content, modes, ownership and current lock before pruning. |
| Incomplete scan, offline, permission or rate limit | Preserve. Retry the affected source. |
| Runtime drift | Inspect status. Explicit sync or registration repair preserves disabled choices. |
| Interrupted migration or native activation | Resume the domain transaction or native retry record. |

A commit pins a checkout. A Git tree identifies a subtree. A v2 Skills hash
describes portable installed content. Plugin sourceHash covers the packaged
source, installedHash the effective selection. Do not compare across these
schemes. The approval digest additionally binds raw receipt bytes, physical
anchor, target, source files and modes. It is a freshness check, not a secret.

```sh
adg recover skills demo --from ./trusted-backup --dry-run --json
adg recover skills demo --from ./trusted-backup --apply "$REVIEWED_ID"
adg recover plugins demo --from ./complete-plugin-source --global
```

Review the path and backup before applying. A project lock alone cannot
prove historical placement. Approving the canonical Skills path makes it
visible to agents and existing links immediately. Copy-only, Eve, legacy
and global Skills receipts without portable evidence are refused. Plugins
require a known enabled selection. Recovery regenerates no projections,
registers no runtime and edits no lock. Inspect `adg plugins status` before
separately authorizing sync. A matching payload says nothing about activation.

```mermaid
flowchart LR
  A[Inspect receipts and target] --> B{Verified backup and absent target}
  B -->|No| C[Keep or preserve]
  B -->|Yes| D[Review path and plan ID]
  D --> E[Acquire ADG mutex and replan]
  E --> F[Stage and verify selected bytes]
  F --> G[Recheck approval and owner]
  G -->|Stale| C
  G -->|Current| H[Rename and report payload result]
```

Skills add, source-based install, remove, find, init and use now reject
an ignored --dry-run flag before execution. Use source-free install or sync
for supported upstream previews. Use recover for an approved backup restore.
Removing --dry-run authorizes an actual operation. Recheck scripts first.

Mutation order is ADG process-identity mutex, then the short Skills
receipt lock at publication. Discovery and independent upstream fetches
inside an update retain their domain concurrency. Preview takes no locks.
Recovery is one object per approval. Stop on cancellation, retain completed
objects and re-preview only unresolved ones. A crash before rename can leave
empty parents or a sibling .adg-recovery-* directory. Inspect it after writers
exit and quarantine only that identified scratch directory. A crash after
rename is recoverable by rechecking the unchanged receipt. Other CLIs and
direct filesystem edits do not participate in the ADG mutex. Stop external
writers during recovery. No guarantee against malicious concurrent filesystem
replacement is implied.

## Query preferences and agent extension

```mermaid
flowchart TD
  C[CLI] --> Q[Local queries]
  C --> R[Recovery]
  C --> P[Plugin commands]
  C --> S[Isolated Skills CLI]
  U[User policy] --> F[Query preferences]
  F --> Q
  Q --> A[Request agent capabilities]
  A --> B[Selected runtime adapter]
  P --> B
  R --> Q
  R --> M[Mutation mutex and domain receipts]
  Q --> L[Read-only stores and content checks]
  S --> V[Vendored install and update pipeline]
```

The registry resolves the intersection of plugin adapters and Skills
identities. Claude maps to claude-code. Codex and Antigravity keep their IDs.
A target selects the Skills directory or the set of exposed plugin components
that the adapter can represent. It never changes the selected plugin store.
Codex native registration is global. A detected marker proves neither runtime
availability nor activation. Use plugins status for live observations.
Shared Skills receipts cannot prove every agent should have a copy. A missing
noncanonical target reports unknown placement. Only a link to the matching
canonical folder is eligible for target verification. Global canonical bytes
live under HOME while the receipt honors XDG_STATE_HOME.

Use `adg config explain --json` to inspect values and sources, and
`adg config validate` to validate enabled inputs. With no files the default
format is text, target none and project input disabled. An optional user
file at `~/.agents/adg.yaml` can contain:

```yaml
allowProject: true
format: text
target: none
```

With that opt-in, `.adg.yaml` in the working directory may supply only
format and target. A later scalar replaces the earlier value. Precedence is
defaults, user, enabled project, ADG_QUERY_FORMAT and ADG_QUERY_TARGET,
then explicit --json, --quiet, --verbose (text) and --target. The user-only
allowProject gate is evaluated before opening a project file. Use target
none to clear an inherited target. These settings affect only query.
A malformed enabled file fails before querying. Invalid keys, duplicate
keys, aliases, custom tags, symlinks and files larger than 16 KiB are rejected.
No .gitignore editing, implicit migration, credential lookup or execution
preferences are supported. Remove the preferences to return to defaults.

To add a shared target, implement the native Agent and adapter, register
the plugin implementation and provide a typed definition in
src/agents/capabilities.ts. Use a lazy loader, explicit home key, both
scope paths and a vendored AgentType. Add tests for the two homes, missing
markers, actual canonical links and supported components. The plugin
registry remains open to independent plugins. Skills-only agents remain
available through the vendored CLI. Detection lives for a single request.
Construct another request after changing a directory, adapter or environment.
