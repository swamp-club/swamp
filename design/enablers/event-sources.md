---
audience: maintainer, extension-author
enables: [extensions, serve]
last-verified: 2026-12-29 @ 9f57805d3
---

# Event sources

An event source is an extension that watches an external system and emits its
events to swamp. `swamp serve` runs the sources its `serve.yaml` names and sends
each event as a workflow signal. The external system is told the event was taken
only once swamp holds it: the run the event started is recorded and, where the
datastore replicates, in the bucket.

## Contents

- [The contract](#the-contract)
- [What a host owes a source](#what-a-host-owes-a-source)
- [Where a source runs](#where-a-source-runs)
- [Configuring sources in serve](#configuring-sources-in-serve)
- [From event to signal](#from-event-to-signal)
- [When an event counts as taken](#when-an-event-counts-as-taken)
- [Running, stopping and reloading](#running-stopping-and-reloading)
- [What is reported](#what-is-reported)
- [Limits](#limits)
- [The extension kind](#the-extension-kind)
- [Conformance](#conformance)
- [Not in scope](#not-in-scope)
- [Domain model](#domain-model)

## The contract

`create(config)` returns an object with one method, `run({ emit, signal })`.

| Rule                                            | Why                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------- |
| `emit` resolves once swamp is responsible       | The source may acknowledge upstream only then, so a crash loses no event        |
| After a rejected `emit`, never acknowledge      | The external system still holds the event and delivers it again                  |
| An event's `id` is the same on every delivery   | Delivery is at least once; a repeat is recognised by its `id` alone             |
| One `emit` at a time; a second rejects          | Order is kept, and a slow host holds the source back without a buffer           |
| `signal` aborting rejects a pending `emit`      | A source awaiting `emit` would otherwise never see that it must stop            |
| `run` returns soon after `signal` aborts        | A reload or shutdown waits for it                                               |
| `body` is plain JSON, `attributes` are strings  | Both are stored and compared outside the process that produced them             |
| An error marked `stopSource: true` is final     | Starting again cannot help, and each try may cost the upstream a delivery       |

The external system keeps the position. A source has no checkpoint of its own, so
it needs an upstream that redelivers what was not acknowledged.

`stopSource` is a property and not an error class, since an extension is bundled
and shares no class with swamp. It is for a problem that only an operator can
fix, never for a lost connection. `isStopSourceError` reads it on the error
itself, not on its `cause`.

## What a host owes a source

- Run only types `evaluateExtensionTypeTrust` accepts, as for audit sinks and
  webhooks. The registry entry carries the `origin` that rule reads; an entry
  without one counts as pulled.
- Validate `config` with `configSchema` and pass `create` the parsed result.
- Start `run` again when it ends before `signal` aborts, unless its error is
  marked `stopSource`.
- Reject an `emit` it cannot take responsibility for.

## Where a source runs

In the serve process, not in a Worker, unless `serve.yaml` places it on a remote
worker. Clients for external systems hold sockets
and native handles that a Worker would only move, and a Worker is no security
boundary: a trusted extension's code already runs in serve. The cost is that a
source which blocks the event loop slows everything serve does, which the author
documentation says plainly.

### On a worker

An entry with `target`, `labels` or `platform` runs on a remote worker, for an
upstream that serve cannot reach. `swamp worker connect` declares that it can run
one; an older worker does not, and is never chosen.

```yaml
event-sources:
  - name: line-7
    type: "@acme/mqtt"
    labels: { site: plant-7 }
    signal: { workflow: inspect, key: reading }
```

- **Choosing.** `chooseSourceWorker` takes a connected worker that is neither
  unverified nor draining and meets the placement: the one with the fewest
  sources, then by name. `labels` and `platform` must all match, as on a step.
  `target` stands in for both and is the worker's name only. A step's target also
  matches an instance id, but the worker sends that itself.
- **One place at a time.** `SourcePlacements` chooses and reserves in one turn. A
  run that ended without the worker's answer (a cut connection, a stop it did not
  confirm) holds the source back, wherever it is placed next, until the same
  worker process answers `worker.source.settled` or 60 s have passed. By then a
  live worker has noticed the cut and killed the process. A worker cut off for its
  token leaves no hold, since nothing it still sends counts.
- **Moving.** A source moves only when its run ends. After a crash or an error the
  worker it failed on comes last, and is used again when no other matches. A
  worker that left or drained is not marked so. A better worker that appears moves
  nothing.
- **Waiting.** With no worker, or while held, the source is `unplaced`: it looks
  again every second, reads no secret, and counts no restart.

| What happens                                 | What the source does                                                       |
| -------------------------------------------- | -------------------------------------------------------------------------- |
| The control connection drops                 | Starts on a matching worker once the old one is back and says it ended, or after 60 s |
| The worker drains                            | Starts elsewhere once the worker has answered that it ended                 |
| Its child process crashes                    | Starts again after the usual wait; serve and the worker's other work go on   |
| It throws an error marked `stopSource`       | Stops, and is not tried on another worker                                    |
| The worker's token is revoked or expires     | Ends at once and starts on another worker                                    |
| Serve restarts or loses the lead             | The connection drops, and the new leader starts it                           |
| `swamp serve reload` changes entry or code   | The old code must have returned first, as for a source in serve              |

The split is at the `EventSource` port. `EventSourceRunner` drives a
`WorkerEventSource`, which is an `EventSource` like any other; its `run` starts
the extension's source in a child process on the worker and returns or throws
when that ends. Everything that decides (`EventSourceHost`, the runner, the
emitter, the mapping) stays in serve and does not know the difference, and an
extension does not change.

- **An emit is answered only once serve took the event.** The child's `emit`
  resolves when serve's own `emit` did, so an acknowledgement upstream still
  means that swamp holds the event. The call has no deadline, since a
  `trigger.signal` can hold an event for as long as a run takes.
- **Serve decides what an emit is for.** `SourceRuns` holds a record per run. An
  emit counts only while that record is open, from the worker and on the
  connection the run was given to, and the source's name comes from the record.
- **An event that cannot travel stops the source.** The child checks the event
  before JSON could change it (a `Date`, `NaN`), and one over the 64 MiB frame
  limit is refused where it was emitted. Serve gets the event's `id` and the
  problem as a `RefusedEvent`, which the emitter treats as any event out of form.
- **Config is read in serve, at each start**, and checked there against
  `configSchema`. The values go to the child over the data plane; the worker
  parses them again, since a parsed value need not survive JSON.
- **A lost worker ends the run.** The run is not resumed on a new connection as a
  dispatch is: its upstream redelivers. The runner's usual wait applies, and
  starts over after a run of 5 min or more, so rare cuts do not add up.
- **The environment is the worker's own**, without swamp's credentials. Serve's
  is not shipped, so an `@env=` reference is read in serve.

What a source may be told to do, how it is ended and what its credential opens
are in [remote execution](remote-execution.md#event-sources-on-a-worker).

## Configuring sources in serve

`event-sources` in `serve.yaml` is a list:

```yaml
event-sources:
  - name: orders
    type: "@acme/kafka"
    config:
      brokers: ["broker:9092"]
      password: "@vault=ops:kafka"
    signal:
      workflow: fulfil-order
      key: order-event
      filter: >-
        ${{ has(event.body.total) && type(event.body.total) == double &&
        has(event.attributes.orderId) &&
        event.attributes.orderId.matches('^[A-Za-z0-9-]{1,64}$') }}
      scope: "${{ event.attributes.orderId }}"
      payload:
        total: "${{ event.body.total }}"
```

- `name` is part of every event's idempotency key. A renamed source sends events
  that come again as new ones.
- `config` is read as an audit sink's is (`src/serve/extension_config.ts`):
  `@env=`, `@file=` and `@vault=` references at any depth, then the type's
  `configSchema`. It is read each time the source starts, so a rotated secret
  reaches a source when it next starts, not before.
- `target`, `labels` and `platform` place the source on a
  [worker](#on-a-worker). An empty one is refused rather than read as none, which
  would run the source in serve. `@file=` names a file on serve wherever the
  source runs.
- `event-sources-enabled: false` or `--no-event-sources` runs none. There is no
  flag to define one.
- An entry whose form is wrong stops serve from starting and a reload from
  applying. An entry whose type is missing, untrusted or refuses its config stops
  that source alone. `swamp serve check-config` finds both, and a workflow that is
  missing or never takes the key. It warns when no grant file allows the signal;
  stored grants are in the datastore, which it never reads. It also warns when a
  source is placed without a `target` and by no label key in
  `reserved-worker-labels`. Whether a worker will match it cannot tell.

The principal is `service:event-source`. It needs an `allow` for `signal` on the
workflow; the run a signal starts is decided for `service:signal-trigger` as for
any other sender ([access control](access-control.md#service-principals)).

## From event to signal

`EventSignalMapping` turns an event into one signal. Each of `filter`, `scope`
and the values in `payload` is a literal or exactly one expression (`filter` and
`scope` must be an expression), and an expression may read only `event`: `id`,
`body`, `attributes` and `source`. There is no vault, environment or data access,
so an event cannot choose what is read. The rules are those of a lifecycle
trigger's signal, in `src/domain/signal_template.ts`.

An event the filter leaves out is acknowledged and sends nothing. An expression
that fails, such as one that reads a field the event lacks, stops the source; use
`has()` for a field that may be absent. CEL's type names (`double`, `string`, `map`
and so on) may be compared with, since they read nothing; a JSON number is a
`double`. A value that itself holds the `${{`
delimiter is refused and never evaluated.

The idempotency key is a hash of the source's name and the event's `id`. The
signal carries no trigger chain, since what happened outside swamp has none.

## When an event counts as taken

`EventSignalEmitter` sends the signal through `createSignalSender` and
`decideDelivery` reads the answer:

| Answer                                                        | What `emit` does                                               |
| ------------------------------------------------------------- | -------------------------------------------------------------- |
| Woke a waiting run, or is held for one                        | Resolves                                                       |
| Started a run that is recorded, or did so earlier             | Waits until the bucket holds the record, then resolves         |
| Started a run that is not recorded yet                        | Sends again under the same key; stops the source after 10 min  |
| Refused for a reason that may pass (`busy`, `no_open_wait`, …) | Sends again, 250 ms to 30 s apart, for as long as it takes     |
| Refused for any other reason, or one it does not know         | Stops the source; the event is not acknowledged                |

"Recorded" means committed: `isRunCommitted` asks the commit log, not only for
the run's file. The publisher is made before the signal is sent, so a run that
commits under a lost writer lease is never taken for published.

A killed serve leaves the event unacknowledged. The event comes again, finds the
claim its key made, and waits while the signal-start sweep starts the lost run
under the id it was given (`integration/event_source_crash_test.ts`).

## Running, stopping and reloading

`EventSourceHost` holds one `EventSourceRunner` per entry. Sources start once this
serve leads (the check that lets it fire lifecycle triggers), and every event
asks again whether it still does. On a datastore without a leader, every serve
runs every source.

- `run` returning or throwing starts it again after 1 s, up to 5 min apart; the
  wait starts over once an event is delivered.
- An operator's mistake (a refused event, a bad config, an untrusted collective)
  stops the source. `swamp serve reload` starts it again, whether or not its entry
  changed.
- An error marked `stopSource`, from `run` or `create`, stops it in the same way.
  From `run` the code is `source_gave_up`, from `create` in serve
  `not_startable`, as for any other source that cannot be built. The mark counts
  only while the source is wanted: after `signal` aborts, the run just ended.
- The stopped state is this serve's own. A new leader, or another serve on a
  datastore without one, starts the source once and stops it by its own finding.
- A serve reload reads no grants, so a new one in a grant file counts only after
  `swamp access reload`. `foreseenSignalRefusal` asks the policy in force, without
  an audit event, whether the next event would be refused: a start logs it, and a
  reload warns and does not count the source as in force. The source still runs,
  since the grant may come before the event does.
- A reload reconciles sources last, after types, trust, workflows and settings. A
  source with the same entry and the same loaded code keeps running. For any
  other, the old code must have returned before the new code starts, so two never
  read one upstream; a source that ignores `signal` holds up its own replacement
  and nothing else. So does a send already under way, such as one that waits for a
  run's lock: it is not cut short, and its event is not acknowledged.
- Shutdown ends the sources first, before runs drain, and from then on no `emit`
  resolves.

## What is reported

Admin health lists each source with its state, its worker, the time of its last
event, how often it started again, and what it waits for. A source that is
stopped, or has no worker (`unplaced`), makes health `degraded`; `/ready` does
not change. A reload reports an unplaced source as a warning and does not count it
as in force. Starts, stops and refusals are audited
([serve audit](serve-audit.md)), and with `--json` a stop is a line with status
`event_source_stopped`. `swamp worker list` names the sources each worker runs
([remote execution](remote-execution.md#event-sources-on-a-worker)).

Swamp's own words never hold an event's body or attributes, or the config. An
event's `id` is shown, escaped and cut short. An error that the extension raised
is shown as one line without the config's secrets, and may hold whatever its
author put in it. When it stops the source, the JSON line holds it too; audit
never does.

## Limits

- Delivery is at least once. A repeat is recognised only while the first
  delivery's record exists, which for a started run is 7 days after it ends.
- One event at a time per source: one that waits holds up those behind it. On a
  worker each event also costs a round trip to serve.
- A worker that runs a source gets its config, secrets included, and can invent
  events for it, though for no other source. The placement decides who that is,
  and after a failure or a lost connection it may be every worker that matches.
  Use `target`, or a label key in `reserved-worker-labels` that the worker's token
  binds. Whether the collective is trusted is still checked in serve, for every
  event.
- A short network cut restarts a source on a worker.
- A new leader knows of no hold, so it may start a source while a worker that was
  cut off with the old one still ends it. Both read the upstream for that time; no
  event is lost, and a repeat starts nothing.
- Nothing caps how many sources a worker runs, and `--remote-only` is about steps:
  a source without a placement still runs in serve.
- A signal's payload may be 16 KiB. Map the fields the workflow needs, not the
  whole event.
- Anyone who can write to the upstream can send an event that is refused, and so
  stop the source. Filter strictly and leave out what the workflow would refuse:
  `has()` accepts `null` and text, so compare the type too, and match the form of a
  scope.
- A signal held for a wait can lapse after its event was acknowledged. Start runs
  with `trigger.signal` where every event must be worked on.
- A `trigger.signal` without a scope has one run at a time, so the next event waits
  for it to end. Give it a scope.
- On S3 or GCS without format 3, a recorded run is on this machine until the next
  push. Losing the disk before then loses the run of an acknowledged event.
- A workflow that publishes back to the upstream it is started from can loop.
  There is no chain to stop it.
- Changed code of a local extension runs after a restart. A pulled one is
  reloaded.
- Upgrade every serve before adding a grant that names `service:event-source`; an
  older one refuses the principal. An older one also refuses a `version: 2` file
  with `event-sources`. Upgrade them before placing a source, too: an older one
  refuses the fields in a `version: 2` file, and with another version it ignores
  them and runs the source itself.
- An older serve, or an older worker under a newer serve, ignores `stopSource`
  and starts the source again as after any error.

## The extension kind

The manifest key is `eventSources`, the export `eventSource`, and the bundles
land in `event-source-bundles/`. The kind follows audit sinks throughout (see
[extensions](../primitives/extensions.md#vaults-datastores-reports-webhooks-audit-sinks-and-event-sources)),
including the `minSwampVersion` that push requires.

`contentMetadata.eventSources` is sent to the registry only when the extension
has event sources, and the package hash names the kind only then, so every other
extension's push request and hash are what they were.

Startup only indexes these types. `serve reload` loads a pulled type's changed
bundle, as it does for every other kind.

`integration/extension_kind_lists_rules_test.ts` fails when a file that lists
the kinds leaves out event sources.

## Conformance

`assertEventSourceExportConformance` in `packages/testing/` drives a source
against an `EventUpstream` that can publish, count acknowledgements and deliver
again. It runs the source three times:

1. Every `emit` is held, then resolved. An acknowledgement counted before that
   fails, as does a second `emit`.
2. `emit` never resolves and `signal` aborts. `run` must return, and nothing may
   be acknowledged.
3. The upstream delivers again. The event refused in the second run must come
   back with the same `id`.

An acknowledgement is noticed only while `emit` is held, for `settleMs`. A
source that acknowledges early but slower than that passes, so an author with a
slow upstream raises it.

## Not in scope

Providers for real systems, checkpoints for systems that do not redeliver, and
delivering several events of one source at once. For sources on workers: running
one on several workers at once, and moving one to balance the load.

## Domain model

| Name                    | Kind           | Location                    |
| ----------------------- | -------------- | --------------------------- |
| SourceEvent             | Value Object   | `src/domain/event_sources/` |
| EventSource             | Port Interface | `src/domain/event_sources/` |
| EventSourceTypeRegistry | Registry       | `src/domain/event_sources/` |
| eventSourceKindAdapter  | Adapter        | `src/domain/extensions/`    |
| EventSignalMapping      | Value Object   | `src/domain/event_sources/` |
| DeliveryDecision        | Value Object   | `src/domain/event_sources/` |
| EventSourceHost         | Service        | `src/serve/event_sources/`  |
| EventSourceRunner       | Entity         | `src/serve/event_sources/`  |
| EventSignalEmitter      | Service        | `src/serve/event_sources/`  |
| RefusedEvent            | Value Object   | `src/domain/event_sources/` |
| SourcePlacement         | Value Object   | `src/domain/remote/`        |
| chooseSourceWorker      | Domain Service | `src/domain/remote/`        |
| SourcePlacements        | Service        | `src/serve/event_sources/`  |
| WorkerEventSource       | Adapter        | `src/serve/event_sources/`  |
| SourceRuns              | Registry       | `src/serve/`                |
| RunningSources          | Service        | `src/worker/`               |
