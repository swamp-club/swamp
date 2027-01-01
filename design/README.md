# Design docs

A doc belongs here only if it describes one of swamp's **six primitives**, or
says which primitive it **enables**. The primitives are the concepts users and
agents work with:

| Primitive      | What it is                                                |
| -------------- | --------------------------------------------------------- |
| **Behaviors**  | A type plus a definition; running a method produces data  |
| **Data**       | Versioned, immutable, queryable artifacts of method runs  |
| **Workflows**  | A DAG of method steps with inputs, triggers and approvals |
| **Vaults**     | Secrets resolved at run time, never frozen into YAML      |
| **Extensions** | Packaged, published behavior types, vaults, datastores…   |
| **Serve**      | A long-running swamp that others run primitives through   |

A subsystem gets a doc under `enablers/` only if it answers "what does this do
so that primitive X works?" and names that primitive in its header. Anything
that can't name a primitive is a runbook, an ops note, or doesn't need a doc
(see [operations.md](./operations.md)). There are no `decisions/`, `proposals/`
or `archive/` folders; git history and the internal dossier hold those.
Rationale that matters goes in a short _Why_ section inside the doc it explains.

## Layout

```
design/
  README.md          this file
  architecture.md    the story across the six primitives, top down
  operations.md      one line each for subsystems that get no design doc
  primitives/        the six primitives — the whole product in six files
  enablers/          subsystems that exist because a primitive needs them
  surfaces/          where primitives live and how they are reached
contributing/        how the binary is built (libswamp, renderers, skill pipeline)
```

Every doc starts with a header:

```yaml
---
audience: operator | extension-author | maintainer | everyone # comma list allowed
enables: [workflows, serve] # enablers only — no primitive, no doc
last-verified: 2026-08-28 @ 4bde205b # date and commit someone checked it
---
```

`last-verified` means a person spot-checked the doc against the code at that
commit. A PR that changes what a subsystem does should bump the date on its
doc.

## Writing style

Write in plain English:

- One idea per sentence. Keep most sentences short.
- No em-dash asides or nested brackets. Give the point its own sentence or cut
  it.
- Say things literally. Avoid metaphors like "dials home" or "for free".
- Say each thing once, in the section that owns it.
- Put source paths at the end of a sentence, not in the middle.
- Don't copy CLI flag lists that `swamp help <command>` already gives.

## Index

### Primitives

| Doc                                      | Notes                                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------------- |
| [behaviors](./primitives/behaviors.md)   |                                                                              |
| [workflows](./primitives/workflows.md)   |                                                                              |
| [vaults](./primitives/vaults.md)         | AWS SM, Azure KV and 1Password are extensions, not built-ins                 |
| [extensions](./primitives/extensions.md) | To be split into authoring (author-facing) and lifecycle (maintainer-facing) |
| [data](./primitives/data.md)             | The record, write path, lifecycle, where it lives                            |
| [serve](./primitives/serve.md)           | Configuration, surface, auth modes, detached runs, triggers, HA, operations  |

### Enablers

| Doc                                                        | Enables                             | Notes                                                                |
| ---------------------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------- |
| [expressions](./enablers/expressions.md)                   | behaviors, workflows                | CEL surface                                                          |
| [typed-secrets](./enablers/typed-secrets.md)               | behaviors, workflows, vaults, serve | Plan: secrets stay references in CEL; expressions.md is current      |
| [inputs](./enablers/inputs.md)                             | behaviors, workflows                |                                                                      |
| [lifecycles](./enablers/lifecycles.md)                     | behaviors, workflows                | State machines on behavior types: the gate, records, attach, adopt   |
| [lifecycle-timers-triggers](./enablers/lifecycle-timers-triggers.md) | behaviors, serve                    | Proposed: timers and triggers that run lifecycle methods under serve |
| [lifecycle-state-search](./enablers/lifecycle-state-search.md)       | behaviors, serve                    | Proposed: behavior search --state, its read path and cost            |
| [lifecycle-rules-and-events](./enablers/lifecycle-rules-and-events.md) | behaviors, workflows, serve         | Proposed: limits, conditions, signal triggers, reliable triggers, readable lifecycles |
| [signals](./enablers/signals.md)                           | workflows, behaviors, serve         | Proposed: swamp sends signals, a signal starts a workflow, one waiting run per item |
| [event-sources](./enablers/event-sources.md)               | extensions, serve                   | Extensions that emit an external system's events; serve sends each as a workflow signal |
| [input-pinning](./enablers/input-pinning.md)               | workflows                           | Write-once resume inputs, replay runs on the cache's inputs          |
| [data-query](./enablers/data-query.md)                     | data                                | `data query`, catalog                                                |
| [datastores](./enablers/datastores.md)                     | data                                | To be split: operator view / sync contract / locking                 |
| [output-summary-index](./enablers/output-summary-index.md) | behaviors, serve                    | History reads answered from a derived, checkout-local index          |
| [cross-workspace-behavior-search](./enablers/cross-workspace-behavior-search.md) | behaviors, serve                    | `behavior search` across every registered workspace, through an index |
| [cross-workspace-workflow-search](./enablers/cross-workspace-workflow-search.md) | workflows, behaviors, serve         | Proposed: `workflow search` across registered workspaces, with `uses:` |
| [datastore-litestream](./enablers/datastore-litestream.md) | data                                | v3 `commits.db` replication: sidecar, outbox sync rule, fences       |
| [remote-execution](./enablers/remote-execution.md)         | serve                               | Workers, leases, runners, data plane; serve protocol to be extracted |
| [reports](./enablers/reports.md)                           | behaviors, workflows                |                                                                      |
| [run-tracker](./enablers/run-tracker.md)                   | workflows, behaviors                | To fold into a workflow-execution doc                                |
| [doctor-secrets](./enablers/doctor-secrets.md)             | behaviors                           | To fold into behaviors.md operations section                         |
| [doctor-vaults](./enablers/doctor-vaults.md)               | vaults                              | To fold into vaults.md operations section                            |
| [access-control](./enablers/access-control.md)             | serve                               | Principals, grants, subjects, evaluation model, can-i                |
| [serve-audit](./enablers/serve-audit.md)                   | serve                               | Chain-hashed audit events, write-ahead log, `audit.query`            |
| [serve-phase-telemetry](./enablers/serve-phase-telemetry.md) | serve                             | Exported phases of costly serve paths, with APL queries              |
| [serve-federation](./enablers/serve-federation.md)         | serve                               | Experimental: hubs, members, fingerprints, `serve.yaml` version 2    |

### Surfaces

| Doc                                              | Notes                                             |
| ------------------------------------------------ | ------------------------------------------------- |
| [repo](./surfaces/repo.md)                       | `.swamp.yaml` and the `.swamp/` layout            |
| [agent-interface](./surfaces/agent-interface.md) | Global skills; agent.md and audit.md fold in here |
| [agent](./surfaces/agent.md)                     | To fold into agent-interface.md                   |
| [audit](./surfaces/audit.md)                     | Hook command log; to fold into agent-interface.md |
| [audit-doctor](./surfaces/audit-doctor.md)       | To fold into agent-interface.md                   |
| [agent-sessions](./surfaces/agent-sessions.md)   | Agent session record: schema, discovery, versions |
| [swampify](./surfaces/swampify.md)               | Experimental: Swampify contracts and readers      |
| [auth-gate](./surfaces/auth-gate.md)             | Account requirement, signed proofs, fail-open     |
| [inbox](./surfaces/inbox.md)                     | Inbox API contract and how the CLI uses it        |
| [account-notices](./surfaces/account-notices.md) | Trial ending / ended notices from Swamp Club      |
| [start](./surfaces/start.md)                     | Get started: workspaces, tasks, launching agents  |
| [local-dashboard](./surfaces/local-dashboard.md) | The dashboard on local repos, no serve running    |
| [apps](./surfaces/apps.md)                       | Sandboxed React apps inside the dashboard         |
| [dashboard-themes](./surfaces/dashboard-themes.md) | Repo themes, the picker and white-label         |
| [workspace](./surfaces/workspace.md)             | The workspace registry and `swamp workspace`      |
| [serve-workspaces](./surfaces/serve-workspaces.md) | Partly built: one host, a serve per workspace   |
| [workspace-promotion](./surfaces/workspace-promotion.md) | Partly built: sending a workspace to a host |
| [managed-local-serve](./surfaces/managed-local-serve.md) | `swamp serve local up`, `status` and `down`: a repo served as a workspace of the user's host, and its commands sent there |
| [serve-via-host](./surfaces/serve-via-host.md) | Preview: `swamp serve --via-host` runs its repo as a workspace of one persistent host per user, whose root is `host-root` |
| [host-console](./surfaces/host-console.md) | Planned: the root page of a gated serve host, one screen for the host and its workspaces |
| [mcp](./surfaces/mcp.md)                         | Serve's `/mcp`: opt-in, serve tokens or OAuth sign-in, workflow tools |

## Reading order for a new engineer

1. [architecture.md](./architecture.md)
2. `primitives/`, in the order architecture.md covers them: behaviors → data →
   workflows → vaults → extensions → serve
3. [contributing/libswamp.md](../contributing/libswamp.md), the pattern every
   command follows; then `src/cli/commands/data_get.ts` as the example
4. [enablers/remote-execution.md](./enablers/remote-execution.md)
5. `enablers/` as needed, following the `enables:` links from the primitive you
   are working on
