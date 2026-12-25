# Operations

Running a factory: serve, grants, datastores, remote workers, upgrades, and what
to do when an item is stuck.

## Contents

- Running under serve
- Grants
- Datastores
- Remote workers
- Upgrading
- Troubleshooting

## Running under serve

Run the factory under `swamp serve`, so lifecycle triggers start stages, timers
fire, webhooks reach the source, and schedules run the watcher.

```sh
swamp serve --port 9000 --auth-mode token \
  --webhook "/hooks/issues:intake:@env=HOOK_SECRET:generic:x-signature:sha256="
```

## Grants

Default mode (a workflow's steps aren't checked again):

```sh
# people run your workflows and answer signals
swamp access grant create --subject group:team --allow run --on workflow:acme-*
# an agent may only check or decide, never change settings
swamp access grant create --subject user:bot --allow run \
  --on behavior:acme-42-tests --methods check
# all items at once, by type
swamp access grant create --subject user:bot --allow run \
  --on 'behavior:acme-*' --methods decide \
  --when 'modelType == "@swamp/factory/decider-rules"'
```

- Keep `open`, `repin`, `break`, behavior delete and create for the factory's
  owner.
- `service:lifecycle-trigger` needs `signal` on the stage workflows.
- With `--steps-require-explicit-grant`, whoever runs a workflow also needs
  grants for each step's method, and a signal-started run's steps act as
  `service:signal-trigger`. A decider then also needs `record` on
  `<item>-decision`, `note` and `show` on `<item>`, and the called method on any
  behavior it calls (and its type).
- A local user of the repository bypasses grants; grants protect serve.
- `data:` grants match behavior names, never types: `data:@swamp/factory/*` is
  accepted and `access check` says ALLOW, but it reads nothing. A read-only
  user, for a view app or a watcher's reads, needs the factory's prefix:

  ```sh
  swamp access grant create --subject user:reader --allow read \
    --on 'access:swamp/apps/@local/acme-view'
  swamp access grant create --subject user:reader --allow read \
    --on 'behavior:@swamp/factory/*'
  swamp access grant create --subject user:reader --allow read --on 'data:acme-*'
  swamp access grant create --subject user:reader --allow read \
    --on 'workflow:acme-*'
  swamp access grant create --subject user:reader --allow read \
    --on 'workflow:@swamp/factory/verify'
  ```

  Add `data:lease-acme-*` when leases are named for a resource rather than the
  item.
- While a local serve holds the datastore, `swamp access grant create` and
  `revoke` are refused locally: run them through serve with `--server` and an
  admin's token, or make them before serve starts. Grants changed on disk while
  serve runs need `swamp access reload`.
- `overrideWhen` and every rule on `actor.initiatedBy` need sign-in: people and
  the watcher reach serve with tokens (`--auth-mode token`). Locally you are
  your OS user. Making tokens: [../../serve/guide.md](../../serve/guide.md).

## Datastores

- The local filesystem datastore works with one or more clones.
- **S3 or GCS:**
  - One serve takes in events and delivers outputs, until swamp fixes #6381 (an
    item created in one clone is invisible to another, which can create a second
    one) and #6382 (a killed run's writes aren't visible to other clones before
    it acts outside, so an output can deliver twice).
  - Run long methods through serve; without it, every other write waits for
    them, in every clone.
  - Give the worker an absolute `workspace.path` when several clones share the
    datastore.

## Remote workers

| What                               | On a remote worker                                                                 |
| ---------------------------------- | ---------------------------------------------------------------------------------- |
| Ledgers, deciders, outputs, source | Work. A plan ledger with a `file` refuses `write`, `export` and `repin`.           |
| `checker-command`                  | Needs an absolute `workingDir` on the worker's machine; `expectedFiles` there too. |
| `checker-lens`                     | Refuses, ending as an error.                                                       |
| `worker-agent`                     | Works, with its workspace on that machine.                                         |

- Needs a swamp release with remote `runModel` (20261224.003533.0 or later) and
  a serve that is not `--remote-only`.
- Give each remote step `writes: true`. Update every factory extension first.
- Lifecycle moves never run remotely; keep stage transitions on serve.
- What a remote step saves is by `unknown`, not a verified person.
- On Linux, Claude's sandbox needs `bubblewrap` and `socat`; Codex's needs user
  namespaces, which many containers lack.

## Upgrading

- Update all `@swamp/factory/*` extensions together; ledgers and slots check
  each other's minimum versions (listed in catalog.md).
- Open new items after an upgrade that says so; items already open keep the
  settings they were opened with.
- Changing `noteSources` or a stage's slot settings stops items in flight at
  their next `open`. Keep the old lists until they finish, or repin them.

## Troubleshooting

| Symptom                                      | Cause                                                                                  | Fix                                                                        |
| -------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| A gate refuses                               | A note is missing, stale, not current, or failing                                      | `swamp behavior run <item> show`; for checks, the `outcome` step's outputs |
| `already_open`                               | The settings brought differ from those saved (including an input named like a setting) | Align the stage's settings, or `repin` as the owner                        |
| `lifecycle_transition_lost`                  | A crash inside a transition                                                            | `swamp behavior lifecycle set <item> <state>`                              |
| `note_source_refused`                        | A note from something other than the item's ledgers, or an unlisted type               | List your ledger's type in `noteSources`; rename a reserved name           |
| An item sits in a working state, no run      | The start signal was lost                                                              | The watcher resends; or send the stage's signal by hand                    |
| A stage "succeeded" but the item didn't move | A guard skipped the work, or a verdict was `error`                                     | Read the stage's outputs; the watcher re-enters once                       |
| `needs_person`                               | A decider couldn't decide, disagreed, or was below threshold                           | Override (if `overrideWhen` allows) or advance with `newRound`             |
| `runner_exists`                              | A lens's runner was made by someone else                                               | Delete the runner, or check who made it                                    |
| `lease_lost` / `lease_held`                  | The lease expired and was taken, or another holder has it                              | Wait for `until`, or the owner breaks it (if `breakWhen` allows)           |
| An output is `stuck`                         | A cut-off attempt under `person`, a lost permission, or a deleted webhook              | Fix the cause, then `retry` with the object's `id` or `looked`             |
| "No behavior definition is named …"          | A first run killed before its definition was kept                                      | `swamp data prune --dry-run`, then `swamp data prune`                      |
| A verify run was cut off                     | serve or the CLI died mid-run                                                          | `swamp workflow recover @swamp/factory/verify --server <url>`              |
