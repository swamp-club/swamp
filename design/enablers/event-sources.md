---
audience: maintainer, extension-author
enables: [extensions, serve]
last-verified: 2026-12-28 @ 0b2b64b9a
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

The external system keeps the position. A source has no checkpoint of its own, so
it needs an upstream that redelivers what was not acknowledged.

## What a host owes a source

- Run only types `evaluateExtensionTypeTrust` accepts, as for audit sinks and
  webhooks. The registry entry carries the `origin` that rule reads; an entry
  without one counts as pulled.
- Validate `config` with `configSchema` and pass `create` the parsed result.
- Start `run` again when it ends before `signal` aborts.
- Reject an `emit` it cannot take responsibility for.

## Where a source runs

In the serve process, not in a Worker. Clients for external systems hold sockets
and native handles that a Worker would only move, and a Worker is no security
boundary: a trusted extension's code already runs in serve. The cost is that a
source which blocks the event loop slows everything serve does, which the author
documentation says plainly.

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
- `event-sources-enabled: false` or `--no-event-sources` runs none. There is no
  flag to define one.
- An entry whose form is wrong stops serve from starting and a reload from
  applying. An entry whose type is missing, untrusted or refuses its config stops
  that source alone. `swamp serve check-config` finds both, and a workflow that is
  missing or never takes the key. It warns when no grant file allows the signal;
  stored grants are in the datastore, which it never reads.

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

Admin health lists each source with its state, the time of its last event, how
often it started again, and what it waits for. A stopped source makes health
`degraded`; `/ready` does not change. Starts, stops and refusals are audited
([serve audit](serve-audit.md)), and with `--json` a stop is a line with status
`event_source_stopped`.

Swamp's own words never hold an event's body or attributes, or the config. An
event's `id` is shown, escaped and cut short. An error that the extension raised
is shown as one line without the config's secrets, and may hold whatever its
author put in it.

## Limits

- Delivery is at least once. A repeat is recognised only while the first
  delivery's record exists, which for a started run is 7 days after it ends.
- One event at a time per source: one that waits holds up those behind it.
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
  with `event-sources`.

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
delivering several events of one source at once.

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
