---
audience: maintainer, extension-author
enables: [extensions, serve]
last-verified: 2026-12-28 @ f1216bdea
---

# Event sources

An event source is an extension that watches an external system and emits its
events to swamp. Swamp can create, check, bundle, publish, pull, load and list
event source types. **Nothing runs them yet**: `serve` has no host for them and
`serve.yaml` no key.

## Contents

- [The contract](#the-contract)
- [What a host owes a source](#what-a-host-owes-a-source)
- [Where a source runs](#where-a-source-runs)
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

Hosting, `serve.yaml` configuration, providers for real systems, and
checkpoints for systems that do not redeliver.

## Domain model

| Name                    | Kind           | Location                    |
| ----------------------- | -------------- | --------------------------- |
| SourceEvent             | Value Object   | `src/domain/event_sources/` |
| EventSource             | Port Interface | `src/domain/event_sources/` |
| EventSourceTypeRegistry | Registry       | `src/domain/event_sources/` |
| eventSourceKindAdapter  | Adapter        | `src/domain/extensions/`    |
