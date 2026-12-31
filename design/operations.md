---
audience: maintainer
last-verified: 2026-09-16 @ 600af419
---

# Operations

Subsystems that are real code but neither a primitive nor an enabler of one.
Each gets one line and a pointer to source, not a design doc. If one grows into
something a primitive depends on, move it to `enablers/` and give it an
`enables:` header.

- **Telemetry**: product telemetry, spooled under the user config dir and sent
  over HTTP. A [named profile](primitives/serve.md#named-profiles) can turn it
  off or name its endpoint. A command only appends its entry to the spool; when the spool has
  entries and no sender holds `sender.lock` there, it starts a detached
  internal sender (`__swamp_telemetry_sender`, spawned as the Litestream
  supervisor is, `src/infrastructure/telemetry/telemetry_sender_process.ts`)
  and exits without waiting (swamp-club#4457). The awaited send cost a
  command up to its 2 s timeout. The sender drains the spool in batches with
  a timeout per request, records the flush result, cleans the spool, and
  then keeps the lock for 30 s, draining entries later commands spool, so a
  burst of commands starts one sender rather than one full swamp process
  each. It exits once that linger passes with nothing new, five minutes after
  it started, or when another sender took the lock; a lock not touched for
  60 s was left by a dead sender and is taken over. After a failed send it
  sends nothing more but keeps the lock for one linger, so an ingest that
  refuses or never answers costs one sender per linger, not one per command
  (swamp-club#4580). A command with no distinct id starts no sender. Each
  entry records the repo id and distinct id of the command that spooled it,
  and the sender sends those, so a sender draining other commands' entries
  never reports them as its own; entries from before that stamp fall back to
  the sender's. A `repoId` written as an expression is never resolved for
  telemetry, since it can name a secret: its entries carry no repo id. It
  reads the auth token again before each send, so a login or logout during the
  linger applies. The sender's own repo id reaches it through its environment,
  never argv, where other users could read it. On Windows a command still sends
  the spool itself at its end, awaited as before: detached processes there are
  untested, and switching Windows over needs the live check run on a Windows
  host (`sendTelemetryAtCommandEnd` in `src/cli/telemetry_end_of_command.ts`).
  `swamp serve` runs its own flush loop
  (`src/serve/telemetry_flush.ts`). Entries carry an `insert_id` for dedup
  and are quarantined after a bounded number of retries. `swamp completions`
  records no event: shell rc files run it at every shell start and its scripts
  call it on every Tab press, so it must not wait on the teardown flush.
  `src/domain/telemetry/`, `src/infrastructure/telemetry/`. The recorded
  command is resolved against the real command tree
  (`src/cli/telemetry_invocation.ts`): every command word is kept in
  `commandPath`, names, ids, queries and types are sent, and filesystem paths,
  input values, option values, access groups and principals, and the
  `data query` predicate are redacted. Error messages keep names but replace
  whole paths with `<PATH>` (`src/domain/telemetry/error_message_redaction.ts`).
  Before any pattern runs, the exact values the invocation redacted (and their
  absolute forms), the working, home and repo directories are removed from the
  message, so a path with a space in it needs no guessing; other redacted
  values are removed as whole words after the path patterns. Those values stay
  in memory and are never recorded. Errors also carry the paths they name as
  marked values (`markErrorPaths` / `errorPaths` in `src/domain/errors.ts`),
  which are removed exactly in the same pass, including those on the `cause`
  chain. Marks survive the places where an error is turned into a string and
  back: workflow `step_failed` events (a domain-internal `errorPaths` field,
  stripped from the published event), libswamp stream errors rebuilt by the
  CLI (`userErrorFromSwampError`), and remote worker results
  (`DispatchResult.errorPaths`, bounded). Runs executed by `swamp serve` have
  no command line, so they depend on these marks. The path patterns remain the
  fallback for text the marks do not cover, such as errors from the runtime or
  third-party libraries.
  `swamp behavior …` and `swamp behaviour …` are recorded in their
  `swamp model …` form (swamp-club#3411): `command`, `subcommand`, `args` and
  `commandPath` are exactly what the `swamp model` spelling records, so
  `behavior run m x` records as `model method run m x`. One command then
  counts the same however it was typed, and analytics keep the names they
  already group by. `commandSpelling` keeps the typed root word, one of
  `model`, `behavior` or `behaviour`. It is a fixed set of command words, so
  it carries no user data. Invocations of other groups, and the entries swamp
  records on its own (workflow steps, serve runs), have no `commandSpelling`.
  The mapping is applied only when the invocation is recorded
  (`toRecordedInvocation`); the auth gate reads the resolution as typed.
  `access integration <verb> <id>` sends its id, since swamp-club already
  knows it from the serve's report; every other `id` argument, such as a
  delegation's, stays redacted. Serve's events add `client` (the kind:
  `integration`, `direct:cli`, `direct:dashboard` or `direct:token`),
  `integrationId` for an integration's requests, and `serveCollectives` (the
  slugs serve allows); a delegation id is never sent
  (`src/serve/telemetry.ts`). Approve, reject, resume, signal and cancel each
  record one event on the node that answers them, with no arguments and with
  a refusal's error code as `errorType` and no message; a bulk cancel is
  `cancel all` with `cancelledCount` (`src/serve/control_telemetry.ts`). An
  integration's or group's behavior is sent by its type, with no error text,
  in method runs and workflow steps once that type is known
  (`src/domain/telemetry/concealed_models.ts`).
- **Tracing**: OpenTelemetry traces and logs, turned on only by `OTEL_*`
  environment variables and passed into dispatch runners.
  `src/infrastructure/tracing/`. A team member's requests to serve's datastore
  API carry a `traceparent`, and a follower re-sends a forwarded request with
  its own. Serve opens a datastore request's span once the caller is
  authenticated, then adopts the caller's trace and parent ids only
  (`adoptAuthenticatedParent`): the sampled flag is replaced by serve's own
  root decision from `OTEL_TRACES_SAMPLER`, so a member can neither force nor
  suppress serve's recording. Authentication runs in its own root span,
  `swamp.serve.datastore.authenticate`, which the request span links to and
  whose time it records as `swamp.serve.auth_ms`. A refused or unauthenticated
  request keeps a root span, as every other HTTP route's does. An error a span
  records through `tracer.ts` is masked by the redactors of the runs in progress.
  Application execution metrics opt in separately with
  `OTEL_METRICS_EXPORTER=otlp`; see the
  [remote telemetry contract](enablers/remote-execution-telemetry.md) for native
  parentage, metric resets and interpretation of incomplete exports, and
  [serve phase telemetry](enablers/serve-phase-telemetry.md) for the phases of
  worker enrollment, worker deletion, run-detail output resolution, output
  retention and access-data polling.
- **Self-update**: version check, integrity check, and OS-scheduled autoupdate
  (launchd / systemd / cron), set up interactively or with
  `--setup-auto --cadence`. With `update.restart-daemons` enabled, a
  background update that installs a new version restarts the running worker,
  serve and serve host daemons in the scheduler's own scope, each draining on
  SIGTERM; launchd kills one still draining after 60 s.
  `src/domain/update/`, `src/infrastructure/update/`.
- **Issues**: `swamp issue` files redacted bug reports to the swamp-club Lab and
  to GitHub via `gh`. `src/domain/issues/`, `src/libswamp/issues/`,
  `src/infrastructure/github/` (the `gh` call).
- **Quest / Genesis Pass**: a read model of the user's swamp-club progression
  ladder, shown by `swamp quest`. `src/domain/quest/genesis_pass.ts`.
- **Invite / recruit link**: `swamp invite link` (and the hidden top-level
  `swamp first-rule`) prints the operative's swamp-club recruit link. The link
  is a server-owned read model, fetched get-or-create. Like Quest, it has no
  CLI-side domain type. `src/libswamp/invite/`,
  `SwampClubClient.fetchRecruitLink`.
- **Summarise**: activity summary across contexts for `swamp summarise`.
  `src/domain/summary/`.
- **Source fetch**: downloads and caches swamp source archives for
  `swamp source`. `src/domain/source/`, `src/infrastructure/source/`.
- **SBOM / license compliance**: CycloneDX generation and FOSSA scanning; see
  [scripts/README.md](../scripts/README.md).
