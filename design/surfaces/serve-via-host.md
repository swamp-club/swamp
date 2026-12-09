---
audience: operator, maintainer
enables: [serve]
last-verified: 2026-12-02 @ e0ddeea8c
---

# Serve via a host

**Status:** Planned. Nothing here is built. This doc covers stage 1 of running
every serve under a [serve host](./serve-workspaces.md#the-host):
`swamp serve --via-host`, behind an experimental gate, proven to behave as plain
`swamp serve` does. [Execution plan](#execution-plan) lists the work.

## Outcome

The command people already run starts a host whose root is the current repo:

```
SWAMP_EXPERIMENTAL_SERVE_VIA_HOST=1 swamp serve --via-host --auth-mode token
```

It takes plain serve's flags and environment, listens at the same address,
prints the same output and exits with the same codes. Nobody who does not set
the gate and the flag sees any change.

The goal beyond this doc is that every serve runs under a host, and that
existing deployments get there by upgrading swamp, without editing their units,
containers or scripts. Later stages are planned on their own once stage 1 is
done. Each of them changes what deployments run without their owners editing
anything, which is only safe once the swap is shown to be invisible. Stage 1
finds the differences while trying the host still costs only one flag.

## An experimental gate

`--via-host` is registered only when `SWAMP_EXPERIMENTAL_SERVE_VIA_HOST=1`. Any
other value, or none, leaves it out of the command tree and the help schema. One
function reads the variable, and a fitness test holds both rules, as
[workspace promotion's gate](./workspace-promotion.md#an-experimental-gate)
does. Every merge ships, and nobody reaches a half-built mode.

## Why a plan

Today's host is not a stand-in for a serve. Moving a deployment onto
`swamp serve host` by hand is a migration:

- **Config is rewritten.** Every serve flag and `SWAMP_SERVE_*` variable moves
  into `serve.yaml`, and the listener settings move into `host.yaml`. The host
  passes its children no serve flags and holds back every name in
  `SERVE_ENV_MAP` except `SWAMP_CA_CERT`. `src/serve/serve_env_map.ts` defines
  the map and `src/serve/host/child_env.ts` applies it.
- **Behavior changes.** The root takes the `workspace.*` requests, lists every
  repo in the user's registry, and loses any route under `/w/`.
- **The service changes.** The `swamp-serve` unit becomes `swamp-serve-host`,
  and one host runs per `SWAMP_HOME`.

The breaks are mostly silent. Take a unit running
`swamp serve --auth-mode token --grants-file grants.yaml` and move it under
today's host. Its root starts with no flags. The auth mode has no environment
variable, so the root falls back to `none`. On a loopback host it then runs
unauthenticated. Behind a proxy the host refuses it and answers 503.
`SWAMP_STEPS_REQUIRE_EXPLICIT_GRANT`, `SWAMP_MAX_CONCURRENT_RUNS` and
`SWAMP_REMOTE_ONLY` are held back too. Authorization loosens, run limits go and
remote-only mode switches off, with no error.

The hold-back is right for what it was built for. One team's environment must
not override another team's `serve.yaml`. Stage 1 keeps it for workspaces and
makes an exception for the root, which is the operator's own repo.

## A host with workspaces off

Stage 1 adds a host mode that behaves like one plain serve. A host started by
`swamp serve --via-host` always runs in it. It has no `host.yaml` key.

- **No lifecycle.** The root starts without `--host-workspaces-dir` and
  `--host-address`, so it takes no `workspace.*` requests.
- **No registry.** The host reads no workspace registry and runs no reconciler
  or roster.
- **`/w/` goes to the root.** Every path is forwarded to the root unchanged, so
  the repo's own routes under `/w/`, such as a webhook route, keep working.
- **State in the repo.** The state folder and its lock live in
  `<root>/.swamp/host/`, as a `HostLayout` rooted there
  (`src/serve/host/host_layout.ts`). Several of these hosts can run under one
  user, each at its own address.
- **Plain serve's auth rule.** Off loopback, a listener needs TLS and an auth
  mode other than `none`. On loopback, any auth mode is allowed, behind a proxy
  or not. That is `assertOffLoopbackSecurity`
  (`src/cli/commands/serve_startup_settings.ts`). The host's stricter rule,
  `noAuthRefusal` in `src/serve/host/host_config.ts`, guards a root that can
  create workspaces and run code in them. This mode cannot.
- **Serve's output.** The host prints serve's banner and listening line in log
  mode, and serve's listening line in `--json` mode. See [Output](#output).

### One exit rule

With workspaces off, when the root exits, the host stops and exits with the
root's exit code and the root's message. This holds at any point, before or
after the root is ready, and for any code. Direct serve has no supervisor, so a
deployment sees the exit it sees today.

Today's supervisor does something different, by design, for workspaces
(`src/domain/serve/managed_serve.ts`):

| Root exit          | Today's host                                                      | Workspaces off               |
| ------------------ | ----------------------------------------------------------------- | ---------------------------- |
| A crash            | Backs off and restarts; `failed` after 5 crashes in 10 minutes    | Exits, same code             |
| 75 before ready    | Backs off and retries, never giving up                            | Exits 75                     |
| 75 after ready     | Restarts after the restart delay                                  | Exits 75                     |
| A bad `serve.yaml` | Crashes on each start, as above, answering 503 while it backs off | Exits, same code and message |

Serve exits 75 when it loses the lead, so its supervisor restarts it as a
follower (`src/cli/commands/serve.ts`). Orchestrators that restart on 75 keep
working because the host passes it through.

## Settings

Plain serve's settings split between the host and its root:

- **The listener goes to the host.** `--host`, `--port`, `--cert-file`,
  `--key-file`, `--address`, `--trust-proxy`, `--trusted-proxy-hops` and
  `--trusted-hosts` become the host's listener, from wherever the operator set
  them: a flag, an environment variable or `serve.yaml`.
- **Everything else goes to the root.** Every other serve flag and every
  `SERVE_ENV_MAP` variable reaches the root child as the operator set it.
- **The root never gets the listener.** The host still starts the root with
  `--host 127.0.0.1`, `--port 0`, its own `--address` and `--trusted-hosts`, and
  `--trust-proxy` with one hop, whatever the operator set: the host hands it
  the one caller address it resolved. It sets `SWAMP_SERVE_CERT_FILE`
  and `SWAMP_SERVE_KEY_FILE` empty (`src/serve/host/serve_process.ts`,
  `src/serve/host/child_env.ts`). The host terminates TLS and polls `/ready`
  over plain loopback HTTP.
- **Workspaces receive none.** A workspace child keeps today's rule.

The exception covers the root of a host started by `swamp serve`, which in stage
1 always has workspaces off. A host with workspaces on keeps today's rule for
its root until a later stage plans otherwise.

The host's listener cannot yet say everything serve's can. It takes one trusted
host, and has no `--reuse-port`. Each gap is added to the listener, or is
reported as a blocker that names its fix.

`ServeLaunchPlan` is the value that holds this split. It is computed from the
flags, the environment and `serve.yaml`, with no I/O, and gives the host's
`HostConfig` plus the root's arguments and environment. Nothing else decides
what the root receives.

## Output

Plain serve in `--json` mode keeps its root logger at `fatal` with no console
sink, so stdout holds only its own events
(`src/infrastructure/logging/logger.ts`). Today's host passes `--json-log-lines`
to every child and relays their log records as `status: "log"` lines
(`src/serve/host/child_log_line.ts`). With workspaces off, the host prints what
plain serve prints, in both modes. The exact contract is settled in
[item 10](#execution-plan).

## Windows

Stage 1 supports Windows. Deno's SIGTERM ends a Windows child outright, so the
host already stops a child there by closing its stdin, which
`--exit-on-stdin-close` turns into a drain
(`src/serve/host/deno_serve_process.ts`). On Windows the host does not listen
for SIGTERM (`src/cli/commands/serve_host.ts`). Windows has no SIGHUP, so
`swamp serve reload` reaches a serve there only with `--server`, and the parity
suite checks it that way. The parity test runs on Linux, macOS and Windows.
`swamp serve host daemon` keeps a host running on Windows as a per-user task
started at sign-in (see **Daemon units** in [serve](../primitives/serve.md)); a
system-wide Windows service is not built yet.

## Proving parity

- **A settings guarantee.** For any flags, environment and `serve.yaml`, the
  host's listener equals the listener direct serve computes, and every other
  field of the root child's effective config equals direct serve's. The root's
  own listener fields are the fixed values in [Settings](#settings) and are not
  compared. This is a property test over `ServeLaunchPlan`.
- **A parity suite.** The same serve client checks run against a direct serve
  and a `--via-host` serve, in this repo and in `swamp-uat`. Every difference is
  fixed, or becomes a named blocker with its fix.

## Decisions

| Decision                                                   | Choice                                                                           | Why                                                                                                                                                                           |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who inherits the operator's flags and `SWAMP_SERVE_*` env? | The root only. Workspace children keep receiving none.                           | The root is the operator's own repo, so no other team's `serve.yaml` is overridden. This narrows a rule in [serve workspaces](./serve-workspaces.md#the-host), which says so. |
| Where does a host with workspaces off keep its state?      | `<root>/.swamp/host/`                                                            | One host per `SWAMP_HOME` would stop a user who runs several serves from moving each one without changing addresses.                                                          |
| Which auth `none` rule applies with workspaces off?        | Plain serve's: refused off loopback, allowed on loopback, behind a proxy or not. | The host's stricter rule guards against creating workspaces and running code in them, which this mode cannot do.                                                              |
| When the root exits 75, does the outer process exit 75?    | Yes, by [one exit rule](#one-exit-rule).                                         | It matches direct serve, so orchestrators that restart on 75 keep working.                                                                                                    |
| What gates the work?                                       | `SWAMP_EXPERIMENTAL_SERVE_VIA_HOST=1`, read in one place, with a fitness test.   | The same pattern as `SWAMP_EXPERIMENTAL_PROMOTION`.                                                                                                                           |

## Execution plan

Each item is one lab issue and one PR. Each leaves `main` working. Early items
add internal pieces nothing calls yet, and the flag lands late, behind the gate.
Items 1, 2 and 3 can start at once. After 3, the host track (4, then 5, 6, 9
and 10) and the settings track (7, then 8) run side by side and meet at 11.

1. **This doc** (swamp-club#5339).
2. **`host.yaml` gets a `version` key** (swamp-club#5341). Optional, read as 1
   when absent. A later version is refused with a message to upgrade swamp
   (`src/serve/host/host_config.ts`). Done when every existing `host.yaml` still
   parses and a version 2 file is refused.
3. **`HostConfig` from a value** (swamp-club#5342). A refactor of
   `host_config.ts` and `serve_host.ts` so a host can start from an in-memory
   config, not only from `host.yaml`. No behavior change. Done when the existing
   host tests pass unchanged.
4. **A host with workspaces off.** An internal option with no `host.yaml` key,
   as [A host with workspaces off](#a-host-with-workspaces-off) describes,
   except `/w/` routing, exits and output. Nothing can start it yet. Done when
   several such hosts run under one user, each with its own lock, and none lists
   a registry entry. After 3.
5. **`/w/` goes to the root.** `workspace_router.ts` forwards every path to the
   root unchanged in this mode. Done when a webhook route under `/w/` answers
   through a workspaces-off host. After 4.
6. **One exit rule.** The host exits with the root's code and message, as
   [One exit rule](#one-exit-rule) describes (`supervisor.ts`). Done when a bad
   `serve.yaml` gives the same message and exit code both ways, and a root exit
   75 is passed through before and after ready. After 4.
7. **`ServeLaunchPlan`.** The value object in [Settings](#settings). Each
   listener gap is added to the listener or reported as a blocker. Nothing calls
   it yet. Done when the settings-guarantee property test passes. After 3.
8. **The root can receive the operator's settings.** `hostChildEnv` and
   `serveChildArgs` gain a root-only way to pass serve flags and `SERVE_ENV_MAP`
   variables (`child_env.ts`, `serve_process.ts`). Only the plan from item 7
   sets it. A fitness rule checks that no workspace child receives them.
   After 7.
9. **Plain serve's auth rule with workspaces off.** Done when the same auth
   configurations start, or are refused, both ways. After 4.
10. **Serve's output with workspaces off.** Serve's banner and listening line in
    log mode, its listening line in `--json` mode, and its filtering of log
    records. Done when the log and JSON output contracts match both ways.
    After 4.
11. **`swamp serve --via-host`**, behind the gate. It wires items 4 to 10
    together through the plan from item 7. A gate fitness test, like
    `integration/workspace_promotion_gate_rules_test.ts`, checks the flag is
    absent with the gate off. The `swamp` skill's serve host reference and
    [serve](../primitives/serve.md) gain the flag here. After 4 to 10.
12. **An in-repo parity test.** Start a direct serve and a `--via-host` serve
    with `startProcessHost`, each in its own `ProcessRuntime`, and run the same
    client checks against both: WebSocket requests, `/api/v1/request`, SSE, the
    worker data plane, webhooks (one under `/w/`), MCP, `/ready`, the dashboard
    cookie and `serve reload`. It runs on Linux, macOS and Windows. Done when
    every difference is fixed or recorded as a named blocker here. After 11.
13. **`swamp-uat` runs the serve journeys both ways**, against the compiled
    binary, checking output and exit codes. After 11 is released.
14. **`host.yaml` out of preview.** Remove the preview wording from
    `swamp serve host --help` and the design docs, and state the compatibility
    policy for `host.yaml` version 1 and the state folder. After 12 and 13 pass,
    with the format unchanged since.

Stage 1 is done when the parity suite passes in both repos, every known
difference is fixed or a named blocker, and `host.yaml` is versioned and out of
preview.

## Open questions

- Should a workspaces-off host get its own `host.yaml` key once stage 1 is done,
  or stay reachable only through `swamp serve`?
