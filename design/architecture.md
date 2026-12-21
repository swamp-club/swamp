---
audience: everyone
last-verified: 2026-08-28 @ 3d5955a9
---

# Architecture

Swamp is an AI-native automation tool. An agent or a person describes an
external system as a **behavior** and runs its methods to produce versioned
**data**. Methods are wired together into **workflows**, credentials live in
**vaults**, and behavior types are packaged as **extensions**. A team that wants
to share all of this runs a long-lived **serve** instance.

Those six are the primitives. Every other subsystem exists to make one of them
work. This page walks through them in order and links to the doc that owns each
part. See [README.md](./README.md) for the rule and the index.

## The story, top down

**It starts with a behavior.** A behavior has two parts. The _type_ is
TypeScript that talks to something: a shell, AWS, any API. The _definition_ is a
YAML file in `models/` that sets up the type with arguments, inputs and tags.
Running a method on a definition is the basic unit of work in swamp. →
[primitives/behaviors.md](./primitives/behaviors.md). Its enablers are
[expressions](./enablers/expressions.md) (the `${{ }}` CEL syntax any definition
can use) and [inputs](./enablers/inputs.md) (JSON-Schema parameters and how
`--input` reaches them).

**A method run produces data.** Each artifact is addressed by
`(type, model, name, version)`. It never changes once written; a new write adds
a new version. A SQLite catalog indexes it so CEL and the CLI can query it.
Definitions are tracked in git; data lives in the datastore and never is. →
[primitives/data.md](./primitives/data.md). Its enablers are
[data-query](./enablers/data-query.md) (queries and the catalog) and
[datastores](./enablers/datastores.md) (local `.swamp/`, filesystem or S3
backends, sync and locking).

**Workflows wire methods together.** A workflow is a DAG of jobs and steps.
Steps read each other's data through expressions and can fan out with
`forEach`. A step can pause for a human (`manual_approval`) or for a JSON
message (`wait_for_signal`), and a workflow can run on a schedule or from a
webhook. →
[primitives/workflows.md](./primitives/workflows.md).
[run-tracker](./enablers/run-tracker.md) records runs so they can be observed,
and [reports](./enablers/reports.md) analyse them afterwards.

**Secrets are never written into YAML.** A definition refers to
`${{ vault.get(...) }}`. The value is fetched at the last moment, handed to the
method as a sentinel, and scrubbed from every saved log and data file. Fields a
type marks `sensitive` are moved into a vault when written. →
[primitives/vaults.md](./primitives/vaults.md). The `doctor secrets` and
`doctor vaults` checks are covered in
[doctor-secrets](./enablers/doctor-secrets.md) and
[doctor-vaults](./enablers/doctor-vaults.md).

**Types are shared as extensions.** An extension packages behavior types, plus
vault, datastore and report providers, under a `@collective/name` with a CalVer
version. Extensions are published to the swamp-club registry and pulled into
each repo at `.swamp/pulled-extensions/`, or `.swamp/config/pulled-extensions/`
when the datastore manages config (`src/infrastructure/persistence/paths.ts`).
Only the first-party `swamp` collective is trusted by default. →
[primitives/extensions.md](./primitives/extensions.md).

**Serve lets a team share everything.** `swamp serve` is the same binary
opening one listener on one port. Each request, whether a workflow run, a data
query or a vault read, is authenticated (token or OAuth), checked against
grants, and then runs the same application-layer use case the CLI would run
locally. Runs keep going if the client disconnects. Several instances
coordinate only through a shared control-plane store. Steps that need a
particular machine are sent to enrolled workers. → [primitives/serve.md](./primitives/serve.md), with
[remote-execution](./enablers/remote-execution.md) (workers, leases, runners,
the data plane).

## Where all of this lives

A swamp repo is a git repository with a `.swamp.yaml` marker →
[surfaces/repo.md](./surfaces/repo.md). It keeps source of truth apart from
runtime data:

- **Source of truth, tracked in git**: `models/{type}/{name}.yaml`,
  `workflows/workflow-{name}.yaml`, `vaults/{type}/{id}.yaml`, `grants/`. These
  are what an agent edits and a reviewer reads.
- **Runtime data, in the datastore**: the `.swamp/` directory by default, or a
  filesystem path or S3 through a datastore extension. This holds versioned data
  and its catalog, method outputs, workflow runs, `run_tracker.db`, the local
  vault, the extension catalog, pulled extensions and the audit log.
- **Per user**: `~/.config/swamp/` holds swamp-club and serve credentials, the
  cached verification proof the auth gate checks
  ([surfaces/auth-gate.md](./surfaces/auth-gate.md)), the anonymous identity
  and the telemetry spool (`SWAMP_CONFIG_DIR` overrides it;
  `SWAMP_HOME` alone moves it to `$SWAMP_HOME/config`). `~/.swamp/` (or
  `SWAMP_HOME`) holds installed binaries and downloaded source
  (`src/infrastructure/persistence/paths.ts`, `getSwampDataDir`,
  `getSwampConfigDir`). `swamp serve daemon enable` pins both in the service
  definition so the daemon reads the enabling user's credentials, and
  `swamp worker daemon enable` pins the config dir for the same reason. Global
  skills are not swamp's files: they stay in each agent's own skill directory
  under the user's home directory (`GLOBAL_SKILL_DIRS` in
  `src/domain/repo/skill_dirs.ts`) whatever `SWAMP_HOME` says, because that is
  where the agent reads them.

The main way in is an AI agent. `swamp repo init --tool <agent>`
installs swamp's skills into the agent's global skill directory and registers
per-repo hooks so the agent's commands are audited
(`src/domain/repo/repo_service.ts`) →
[surfaces/agent-interface.md](./surfaces/agent-interface.md).

## One binary, four runtime roles

`swamp` compiles to a single Deno binary, from a code-split `deno bundle` of
`main.ts` with its source maps embedded so stack traces name source files
(`--no-bundle` builds from `main.ts` directly). `scripts/compile.ts` also
embeds a second Deno runtime for bundling extensions, the bundled skills, and
the dashboard build (only if `packages/dashboard/dist` exists at compile time).
Only npm packages reachable from `main.ts` are embedded, and per-target size
limits guard against a jump. The subcommand decides the role:

| Role                     | Runs as                                              | Owns                                                                                             |
| ------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **swamp CLI**            | `swamp <command>` — every user and agent interaction | Nothing durable; writes the repo datastore and `~/.config/swamp`                                 |
| **swamp serve**          | `swamp serve` — one `Deno.serve` listener            | Per-instance registries in memory; the shared datastore, control-plane keys, `.swamp/serve.yaml` |
| **swamp worker connect** | outbound only, no repo                               | A machine id and a content-addressed bundle cache                                                |
| **dispatch runner**      | `swamp worker exec-dispatch`, one child per dispatch | A scratch directory; reaches serve over the HTTP data plane                                      |

The binary also starts itself as helpers: the telemetry sender, the
Litestream supervisor, the bundle probe host and the serve host's log relay.
`main.ts` checks each helper's marker before it loads any of the CLI and loads
only that helper's runner; anything else loads the CLI through one `import()`
of `cli_main.ts`. Each helper gets its temp dir from
`helperProcessEnv` (`src/infrastructure/runtime/helper_process_env.ts`), so the
compiled binary's V8 code cache in the temp dir is written by the CLI, never by
a helper that ran first: a helper loads only its own runner, and the cache is
written once. The helper dir is a private one under the temp dir, or under the
swamp data dir when that one is unusable; only when neither is does a helper
share the CLI's temp dir. The log relay needs one too, because after
`swamp update` swaps the binary, or an attach relaunches a replaced one, the
relay is the new binary's first process; it hands the `swamp serve host` it
starts the host's own temp dir back (`parentTempEnv`).

The CLI and serve are two front ends over the same application layer.
`src/libswamp` has one async-generator use case per verb, and both
`src/cli/commands` and `src/serve/handlers` consume them. That is why nearly
every read and run command works the same with `--server`
(`withRemoteOptions(` in `src/cli/commands`).

Each invocation loads only the top-level command it runs, through its row in
`src/cli/root_routes.ts` (a shell completion callback also loads
`completions`); a new top-level command gets a row there, and startup code never
imports a command module statically. The row also carries the command's short
description and argument syntax, so root help lists every command without
loading any. The `data`, `workflow`, `extension`, `vault` and `datastore`
groups load only the subcommand argv names, through their own tables
(`data_routes.ts`, `workflow_routes.ts`, `extension_routes.ts`,
`vault_routes.ts`, `datastore_routes.ts`); a new subcommand of any of them gets
a row there. `access` and `access token` do the same through `access_routes.ts`.
`serve` does the same through `serve_routes.ts`; only bare `swamp serve`, its
own flags and its own help load `serve.ts`, the server itself.
`behavior`, `model` and `model method` do the same through `model_routes.ts`,
which defines each shared subcommand once and lists it in each spelling's own
order.

The dependency rule is `cli → libswamp → domain ← infrastructure`, never the
reverse. `integration/ddd_layer_rules_test.ts` enforces it for new code and
pins a list of existing `domain → infrastructure` and `serve → cli` imports so
no new ones appear → [contributing/libswamp.md](../contributing/libswamp.md).

Two things new engineers tend to learn the hard way:

- On a v2 datastore, serve instances never talk to each other: HA works only
  through shared control-plane keys, with no gossip and no leader. On a v3
  datastore in team mode, one leader writes, and the others forward writes to
  it and follow its commit feed ([datastores](enablers/datastores.md)).
- Cron scheduling runs inside serve. The launchd/systemd units only keep
  processes alive.

## What swamp deliberately does not do

It never calls an LLM API and knows nothing about CI platforms. Agents drive
swamp; swamp does not host one. Serve can answer MCP clients at `/mcp` when
turned on, as one more way in to the same requests ([mcp](surfaces/mcp.md)). Subsystems that are
real code but neither a primitive nor an enabler (telemetry, tracing,
self-update, issues, quests) get one line each in
[operations.md](./operations.md).
