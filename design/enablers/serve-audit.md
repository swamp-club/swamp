---
audience: everyone
enables: [serve]
last-verified: 2026-12-17 @ 9c42db963
---

# Serve Audit

The audit event pipeline for `swamp serve`. It records every handler's
authorization decisions and a success or failure event per operation. Events are
chain-hashed to show tampering, kept durable by a write-ahead log, and queried
with the `audit.query` API and `swamp audit log`.

The CLI audit subsystem (`src/domain/audit/`) is separate: it tracks local
command history. This bounded context (`src/domain/serve_audit/`) covers
server-side events on authenticated WebSocket connections.

## How it works

```
Handler → authorizeOrReject / audited() → AuditEmitter → RingBuffer → [chain hash] → WalSink/StoreSink → AuditStore(s)
```

1. **authorizeOrReject** returns `{ allowed, decision }`. The event keeps the
   `AccessDecision`, so every allow or deny traces to a grant rule. Denials also
   emit an event.
2. **audited()** wraps a handler's `Promise<void>`, emitting success on resolve
   and failure on reject. It re-throws the original error, so handler results
   are unchanged. All 106+ handlers are wrapped.
3. **AuditEmitter** appends events synchronously to a **RingBuffer** (capacity
   10,000). On drain, **AuditChainState** adds integrity fields (sequence,
   SHA-256 digest, version) before sinks see them. Sink errors are logged and
   absorbed; audit never disrupts requests unless fail-secure mode is on. See
   [Delivery to sinks](#delivery-to-sinks).
4. **AuditPolicy** matches ordered rules to pick each event's detail level:
   none, metadata, request or requestResponse. Management-tier events
   (audit.query, audit.verify) default to metadata.
5. **WalSink** appends each batch to a segment file on local disk, and its
   write returns once the append lands. It then delivers segments to
   StoreSink in the background, one at a time and in order, reading each back
   from disk. A slow or hung remote store therefore never holds the audit
   pipeline: later batches keep reaching the WAL and queue behind it. Every
   `flush-interval` (and on flush) a checkpoint on the same queue flushes
   StoreSink and then deletes the segments delivered before it, so the WAL
   holds only events the store has not confirmed. A checkpoint is queued
   behind every segment already on the queue, even when an earlier one is
   still waiting, so a flush that returns in time leaves no delivered segment
   behind. StoreSink's flush waits for
   batch writes already running. A batch that reached some stores but not
   others is retried on each flush for the stores that missed it, under the
   same key so a landed retry never stores it twice; up to 32MB of these are
   held, the oldest dropped for that one store past that. A batch is written
   as one object per date. A date object that no store took, in a batch
   another date of which landed, is retried the same way, and until it lands
   the flush rejects with its sequences as `pending`: the caller keeps those
   segments without sending them again, so the landed date is not stored
   twice and the missed one is not lost. If the retry queue evicts such an
   object, its sequences move to the lost set and the whole segment is sent
   again, which stores its landed date a second time; this needs both a
   batch spanning midnight and a full retry queue. A batch none of which reached
   any store makes the flush reject with its sequences as lost
   (`UnconfirmedEventsError`). Each WAL segment goes into exactly one
   StoreSink batch, so the checkpoint deletes the segments whose sequences
   were confirmed and delivers only the others again at the next checkpoint,
   as it does for a segment whose delivery failed; nothing is stored twice
   and nothing waits for a restart. Before deleting confirmed segments a
   checkpoint records the highest confirmed chain position in
   `chain-state.json` (never moving it backwards, and by writing a temporary
   file and renaming it, so a crash never leaves it half written), because
   startup recovers
   the chain position from the segments on disk or that file; without it a
   crash would restart the chain from an older sequence. The delivery queue holds segment names
   only, and names the WAL size limit has evicted are pruned from it, as is a
   checkpoint left directly behind another. `flush` waits up to 30s for
   queued work before leaving it in the WAL, where it is replayed on the next
   start. At startup the segments a previous session left are put on the same
   delivery queue, ahead of anything written after, and empty ones from a
   partial write are deleted; a segment that cannot be read stays in the WAL
   and the rest are queued without it. Startup does not wait for their
   delivery, and like live segments they are deleted only once a checkpoint
   confirms them. Delivery is at least once: a crash after the store put but
   before the checkpoint deletes the segment, live or replayed, sends it
   again on the next start, so the store holds those events twice;
   `swamp audit verify` accepts exact copies. Max size is
   configurable (default 100MB).
6. **StoreSink** batches events and, on a timer or a full batch, writes
   date-partitioned JSONL (`events/YYYY-MM-DD/<sequence>-<uuid>.jsonl`) to
   every configured **AuditStore** target. `<sequence>` is the highest sequence
   in the object, 16 digits with leading zeros, so a listing shows which object
   is newest (see [Recovering the chain head](#recovering-the-chain-head)).
   Each target can set its own retention (`retention.days`); a target without
   one takes the repository's `.swamp.yaml` `garbageCollection.audit` (else
   `retention`) when `automatic` is on, rounded up to whole days
   (swamp-club#3473). Old date partitions are deleted automatically. The
   repository default is read when serve starts, so a change to it needs a
   restart.
7. **RemoteAuditStore** adapts `ControlPlaneStore` with a key prefix.

## Recovering the chain head

A serve that starts with neither WAL segments nor `chain-state.json`, such as a
container with an empty disk, takes the chain position from its first audit
store before it listens (`recoverChainHead`, swamp-club#6428). It lists the
newest day that has events, up to 14 days back, and reads objects from the
highest sequence in the name downwards until no remaining name is higher than
the best event found. That is normally one read, however many events the day
holds. The name only orders the reads: sequence and digest come from the event.

Objects named `<uuid>.jsonl`, with no sequence, are those written by earlier
versions. Any of them may hold the head, also while a node on an earlier
version still writes to the store, so all of that day's are read, 16 at a time.
Earlier versions read every object of the day whatever its name, so both can
share a store and nothing is migrated.

If a read fails, the chain starts again from sequence 1.

## Verifying forked chains

A store holds a tree of chains, not one chain. A serve continues from the head
it finds, so two serves alive at the same time, in a team or for a moment during
a rolling restart, both write the sequence after that head and fork the chain.
An `instanceId` does not name a chain either: a chain runs through every
instance that continued it.

`audit.verify` therefore links by digest. Every event must follow some event one
sequence lower, whichever serve wrote it, or the seed for sequence 1. The event
format records nothing about chains, so stores written by earlier versions
verify too. The message counts the chains when there are several, and a break
names the instance that wrote the event when several wrote the range.

A chain can begin before the range. When the first event of an instance has no
parent in the range, verify looks for it in earlier days, newest first, up to 90
days back, and reports a break if it is not there. Two cases are left unchecked
instead, are not counted as checked, and are named in the message when there is
more than one: the lowest event of a range that does not start at sequence 1,
and the start of a chain that retention cut.

Retention is taken to have cut a chain only when all of these hold, because the
`instanceId` of an edited event proves nothing:

- No earlier day in reach has events, and the event is on the oldest day in the
  range that has any.
- That day has no sequence 1, which would mean the log is complete.
- Another event follows it.
- No chain ends at a lower sequence before that following event was written. An
  edited or deleted event leaves such an end behind it.

What verify cannot see:

- The last events of a chain can be deleted unnoticed, and each fork has such an
  end.
- On the oldest day left by retention, an edit to the first event of a fork goes
  unnoticed when another chain continues from the same parent, as does an edit
  to one of the unchecked events.
- The digest has no key, so someone who can write to the store can add a chain
  that verifies. The chain count shows it.

The lookback has no cap on what it reads: past a cap, an edited event would have
to be left unchecked. A quiet serve beside a busy one can make a short range read
every day back to the quiet serve's last event.

An untouched log still reads as broken in these cases:

- A serve writes again after more than 90 days, or after retention removed its
  last event, while others kept writing.
- On the oldest day left by retention, a chain ended before a cut chain with
  higher sequences wrote its second event.
- The only event left of a cut chain is on that day.
- A chain started over at sequence 1 on that day, beside a cut chain.

## Delivery to sinks

A sink declares itself `durable` (WalSink, StoreSink) or not (WebSocket,
webhook, syslog). The emitter keeps the durable path independent of every
other sink:

- **Chained once.** Each event gets its HMAC, sequence and digest, and is
  checked against the alert rules, exactly once. The chained form is kept by
  buffer sequence until every sink has it, so a sink that is retried receives
  the same sequence and digest the store recorded.
- **Durable first.** A drain writes the durable sinks in order and waits for
  them. Non-durable sinks deliver on their own and never hold a drain. A failed
  durable write is retried on the next event, on flush, and after a fixed 1s;
  it is never backed off. If durable writes fail for so long that events leave
  the buffer, `swamp audit verify` reports the gap as a broken chain.
- **One sink's lag is its own.** Each sink has its own cursor. A sink more than
  the buffer's capacity behind is moved up to the oldest event still held; the
  events it missed are counted and logged against that sink only. Cursors and
  drop counts are kept per sink, under its name; when several sinks share a
  name (two webhooks on one host), the later ones are told apart as `name#2`,
  `name#3` by their order in the config, and a warning names the collision.
  A sink whose own name looks like a generated key (`x#2`) gets a key of its
  own. Hot-reload hands each cursor to the sink in the same position, so swapping
  two same-named sinks in `serve.yaml` swaps their delivery state, and
  removing one moves the state of those after it up a place.
- **One write at a time.** Every sink, durable or not, has at most one `write`
  in flight. A write that outlives the 30s timeout is not sent again until that
  call settles, so the same events are never written twice. While it is
  outstanding the emitter warns once a minute and keeps counting what the sink
  misses; when it settles, delivery resumes, and a late success counts as
  delivered. A non-durable sink counts the timeout as a failure and backs off;
  a durable sink retries a late failure as soon as it settles.
- **Stalled durable writes and fail-secure.** Because WalSink returns once
  the WAL append lands, a slow remote store does not stall the durable path;
  only a WAL append that hangs (a stuck disk) can. While a durable write is
  outstanding past the timeout, new events are held only in memory. With
  `fail-open: false`, serve rejects requests with `audit_unavailable` until
  the write settles, as it does when the WAL is full; one that never returns
  rejects them until restart. With `fail-open: true` nothing is rejected. At
  shutdown a stalled write — including one that stalls during shutdown's own
  flush — gets up to the sink timeout to settle; if it does not, the events
  after it are written on their own and a warning names the sequence the
  stalled write ends at. With a hung store, shutdown can take the WalSink
  delivery wait (30s) plus up to two sink timeouts. Once WalSink's close has
  stopped waiting, a checkpoint still queued behind the hung store deletes
  nothing, so those segments are replayed on the next start. That
  last write is the one time a sink has two writes open; WalSink appends each
  write to its own segment file, so they do not collide.
- **Backoff.** A failed non-durable write is retried after 1s, doubling per
  failure up to 60s, and reset on success or when hot-reload replaces the
  sink. `flush` and `close` respect it, so events still pending for a sink
  that is backing off at shutdown are not delivered to that sink; they do not
  appear in its drop count.
- **Reload swaps before it closes.** A reload builds the new external sinks,
  flushes the emitter, swaps the sinks, and only then flushes and closes the old
  ones, because a closed sink accepts events and drops them. If any new sink
  cannot be built, those already built are closed and the running ones stay. An
  event whose write is in flight at the swap may reach the destination twice.

## Configuration

Audit is turned on in `serve.yaml`. With no config, nothing changes.

Each store target can use a **dedicated datastore**: its own S3 bucket or
provider, independent of the repo's main datastore. This is recommended, so that
someone with access to the main datastore cannot alter audit data.

```yaml
audit:
  stores:
    - target: security-audit
      type: "@swamp/s3-datastore"
      config:
        bucket: my-audit-bucket
        region: us-east-1
      retention:
        days: 90
  batch-size: 100
  flush-interval: 5s
  fail-open: true
  policy:
    default-level: metadata
    rules:
      - category: secrets
        level: requestResponse
      - tier: management
        level: metadata
  wal:
    directory: .swamp/audit-wal
    max-size: 100MB
```

Config values support `${{ }}` interpolation, the same syntax as datastore
config in `.swamp.yaml` (see
[datastores.md § Config Value Interpolation](datastores.md#config-value-interpolation)).

A store entry without `type` + `config` uses the repo's existing control-plane
store (the shared datastore). That works for development but logs a startup
warning; production should use a dedicated store.

An external sink (`audit.sinks`: webhook, syslog or an extension type) may take a `filter` block
with `categories`, `tier` (`management`, `data` or `all`) and `outcomes`.
Startup and hot-reload warn about each bad value: a filter that is not a
mapping, an unknown key, a list given as a single value, or an unknown
category, tier or outcome. The config still loads, and the sink filters by the
value as written, so a misspelt `tier` still means the sink receives nothing.

A syslog sink's `hostname` is sent as the RFC 5424 HOSTNAME field, `swamp-serve`
when absent. It is taken literally, and a value the field cannot carry refuses
the config: it must be 1 to 255 printable ASCII characters without spaces.

Sinks receive events only while audit is on, which needs at least one entry in
`audit.stores`. `audit.sinks` without stores does nothing.

## Extension sinks

An `audit.sinks` entry whose `type` is `@collective/name` is an extension's
[audit sink type](../primitives/extensions.md#vaults-datastores-reports-webhooks-audit-sinks-and-event-sources):

```yaml
audit:
  sinks:
    - type: "@acme/kafka"
      config:
        topic: audit
        password: "@vault=siem:kafka-password"
      filter:
        tier: all
```

`config` belongs to the extension. serve resolves every `@env=`, `@file=` and
`@vault=` string in it, at any depth, then checks it against the type's
`configSchema`. A setting beside `type`, `config` and `filter` is unknown.

The extension implements `AuditSinkWriter` (`write`, optional `flush` and
`close`), not `AuditSink`. `ExtensionAuditSink` keeps serve's rules outside
third-party code:

- **Never durable.** serve refuses requests while a durable sink is stuck, so
  whatever the extension returns, it is delivered to like a webhook.
- **Its name is its type**, so an extension cannot take another sink's name.
- **Filtered copies.** The filter runs before `write`, an empty batch is never
  written, and events are cloned, so a sink that changes one changes nothing
  another sink or the store receives.
- **Bounded.** `write` has the emitter's 30s timeout. `createSink`, `flush` and
  `close` have 5s each, so a hung sink cannot hold up startup, a reload or
  shutdown. The `signal` passed to `createSink` is aborted when serve is done
  with the sink, whether or not `close` returned.
- **Redacted errors.** Resolved secrets, and the value of every config field the
  sink's schema marks `sensitive`, are removed from every message a sink or its
  schema raises, since a failed `fetch` quotes its URL.
- **Trusted.** The type must be local or from a trusted collective, by the same
  rule as [webhook schemes](../primitives/serve.md). It is checked when
  the sink is built and again on every write against the trust list in force, so
  a sink whose collective leaves the list closes at its next write even when the
  reload that removed it kept the old sinks.

A failed `write` is retried with the same events, so a destination can see an
event twice; its `id` identifies it. A pulled extension updated on a running
serve keeps its old sink code until `swamp serve reload`, which refreshes pulled
types and then builds the sinks again. A reload does not reread a local sink's
source, as with local webhooks; restart serve after editing one.

Events reach every external sink in plain text, `principalUsername`,
`principalEmail` and `sourceIp` included. HMAC, when enabled, covers
`resourceName`, `methodName` and `detail`, never those three.

## What is audited

- **All handlers**: the authorization decision via `authorizeOrReject`, and
  success or failure via the `audited()` wrapper.
- **Chain hashing**: every event has a sequence number and a SHA-256 digest
  that links it to the previous event.
- **Access decisions**: every allow or deny, with the matched grant rule, its
  effect, and the principal's groups at decision time.

## Actor identity

`principalId` holds a user's stable OAuth `sub`. It stays the key that query
filters, alert rules and compliance reports match on. Events caused by a user
can also carry `principalUsername` and `principalEmail` (swamp-club#3076), so
an operator can tell who acted without looking up the sub:

- `principalEmail` and `principalUsername` come from the identity the OAuth
  provider returned at device login (`email` and the optional
  `preferred_username` claim). The login stores them on the server token as
  `oauthIdentity`, which is set only by OAuth login and kept across rotation.
  A token's `principalEmail` is never used: `swamp access token mint` sets it
  to anything the operator types, or to the principal itself.
- When the token has no username, `principalUsername` falls back to the name
  serve knows for the sub (swamp-club#4013). Serve learns names from the
  configuration (`admins`, `allowed-users`, `username:` grant subjects), from
  each OAuth login, from each token whose login recorded `oauthIdentity`
  (read again at startup, newest login first), and from the collective
  refresh, which reads userinfo for the token's own sub. Logins and the refresh
  replace a name; a token only names a user serve has no name for yet, so an
  older token cannot bring back a name from before a rename. A manually minted
  token for a user who has logged in is named that way, though it never gets
  their email.
- `initiatedBy` and access-denied messages name a user the same way:
  `user:<username>` when serve knows the name, `user:<sub>` otherwise.
  `principalId` keeps the sub.
- Each field is present only when known. Worker, service, system and anonymous
  events, and events written before swamp-club#3076, have neither. A user who
  has never done an OAuth login has neither: Swamp Club has no lookup from sub
  to username. An OAuth token minted before swamp-club#3076 has no
  `oauthIdentity`, so its user gets a username after their next login, or the
  next collective refresh, and an email only after they log in again.
- The values are what was true at login. A later rename on the provider
  appears after the user's next login.
- Like `principalId` and `initiatedBy`, they are stored in clear and are not
  covered by HMAC mode. Anyone granted `admin` on `access:audit` can read them.

The client behind a request (see "Clients" in
`design/enablers/access-control.md`) is recorded as `client`, in clear like
`principalId`. It comes only from the authenticated credential, and a follower
forwards that credential, so a forwarded request records what a direct one would.
An event with no caller's credential behind it, such as a scheduled run, a
webhook, a worker's secret load, a login, or serve ending a token's sessions on
its own, has none, and neither does a token
issued before clients.

What a method does through `context.asCaller` is recorded under the person who
started its run, with `agent`, the name of the behavior acting for them, and
`agentRunId`, the run it acted in. That covers its requests, the behaviors it
runs, and what it was refused. A behavior it runs is a `model.method.run` event.
The run's own event has neither, since the person asked for that run.

These fields are added only when set, so the chain digest of an event without
them is unchanged, and the digest covers them when they are set. JSON outputs (`swamp audit log --json`, JSON export,
webhook, store and WebSocket sinks) carry them. Syslog, CEF, CSV export and the
`swamp audit log` table keep their fixed fields for the username and email, but
carry `client`: a `client=` key in syslog, `cs4` with `cs4Label=client` in CEF,
a `client` column after `initiatedBy` in CSV, so consumers must parse CSV by its
header, and a `CLIENT` column in the table. They carry `agent` and `agentRunId`
where an agent acted: under those names in syslog, `cs5` and `cs6` with their
labels in CEF, and a last `AGENT` column in the table, which is there only when a
row has one. CSV has no column for them, so an export where no agent acted keeps
its format: `detail` starts with `agent=` and `agentRunId=`. The dashboard's Activity view
names the actor by username, email, or both, falling back to `initiatedBy`, and
appends `via <client>` for a client that is not `direct:*`; the expanded event
shows any client. Run detail does the same for who started the run and for each
approval or rejection.

### Usernames on runs

An audit event's username lives only in the audit log, so a run record, which
outlives serve's memory, keeps its own copy. When serve starts a run or decides
a gate for a user whose username it knows (the same source as
`principalUsername`, read only from the map's own keys), it records `initiatedByUsername` on the run or
`decidedByUsername` on the decision, beside the id. Authorization, resume and
vault rules read only the id. `swamp workflow history get` names who approved
or rejected each gate, and the dashboard's run detail and pending approvals also
name who started the run (the log-mode `history get` prints no initiator; its
`--json` view carries one). Each prints `user:<username>` when one is recorded
and the recorded principal otherwise, the rule `initiatedBy` follows above;
`principalLabel` in `src/domain/access/principal.ts` holds it, and the
dashboard keeps a copy in `packages/dashboard/src/views/actor_label.ts` that a
test pins to it. So a token whose
id is already the username, a run from before this field, a local
`swamp workflow approve` and a scheduled or webhook run print as they did. The
`--json` view keeps `initiatedBy`, `approvedBy` and `rejectedBy` as ids and adds
`initiatedByUsername`, `approvedByUsername` and `rejectedByUsername` when
recorded. The name is the one serve knew at the start or decision; a later
rename does not change it. No email is recorded.

Unlike `principalUsername`, which needs `admin` on `access:audit`, these names
are readable by anyone who can read the run, and a team-mode member's checkout
holds them for the runs it syncs. A run a member drives never carries one: a
forwarded record cannot add or change either field (see "Run records" in
`design/enablers/datastores.md`).

## Query API

Every `audit.*` request needs `admin` on `access:audit`, except
`audit.unsubscribe`, which only ends the caller's own stream.

- `audit.query`: paginated query filtered by time range, principal, category,
  action, resource and outcome. `actions` takes a set of up to 32 actions and
  matches an event whose action is any of them, read in the model spelling as
  `action` is; the host console's Activity view selects with it. Pages run
  oldest first, and `cursor` continues from the last event of the previous
  page. With `newest`, the reply is the newest events of the window, still
  oldest first, and its `cursor`, set while older events remain, is the
  oldest event of the page; `newest` with that cursor returns the events just
  before it, so a reader pages back from the end of the window and new events
  do not move the pages it has yet to read. The dashboard's Activity history
  asks for `newest` and reads one page; the host console's Activity view
  pages back. Without `since`, the window
  starts at midnight UTC of the previous day. A query keeps at most 50,000
  matching events, the oldest in the window, or with `newest` the newest,
  applying the filters as it reads, so events it leaves out do not use up that
  cap. It stops reading at the first date boundary past 500,000 events read,
  so a narrow filter over a wide window stays bounded. When either limit cuts
  the read, the reply carries `truncated: true` and `total` is a lower bound.
- `audit.verify`: checks chain integrity for a time range and reports broken
  chains or missing events. It checks each batch file as it reads it and keeps
  only the ends of each run of linked events, so a range of any size is checked
  whole. See [Verifying forked chains](#verifying-forked-chains).
- `audit.timeline`: the agent command audit behind `swamp audit --server` (see
  `design/surfaces/audit.md`).

## CLI commands

- `swamp audit log`: query the audit log with `--since`, `--until`,
  `--principal`, `--category`, `--action`, `--outcome`, `--limit`.
- `swamp audit verify`: check chain integrity for a time range.
- `swamp audit log --follow`: print the newest `--limit` events of the window,
  oldest first, then stream new events live until Ctrl+C. It subscribes before
  it reads, so an event is never printed twice. The only events it can miss
  were emitted shortly before the subscription and not yet written to the
  store when the query read it: at most one audit flush interval, 5 seconds by
  default. With `--cursor` it starts from that cursor instead. A serve that
  predates `newest` returns the oldest page, and log mode says so. It is
  recognised by its cursor, which is the last event of the page instead of the
  first; a one-event page cannot tell the two apart and carries no note. In
  JSON mode the output is one event object per line and carries neither note.

## Behavior spelling

Audit events are stored in the model spelling: actions such as
`model.method.run` and resources such as `model:my-vpc`. A filter may use the
behavior spelling instead (swamp-club#3334). `behavior.` at the start of an
action is read as `model.`, and the resource `behavior:<name>` or kind
`behavior` is read as `model`. This applies to `swamp audit log --action`,
`swamp audit export` filters, `audit.query`, `audit.subscribe`, and the
`action` of audit policy rules and alert rules in `serve.yaml`. The filter is
translated before it is matched, so both spellings select the same events.
Stored events and the serve config file are never rewritten. The CLI sends the
model spelling, so an older server still matches it. The translation is in
`src/domain/serve_audit/behavior_spelling.ts`.

## Real-time streaming

`audit.subscribe` streams audit events live on the existing WebSocket. The
server sends matching `audit.event` messages until the connection closes or the
client sends `audit.unsubscribe`.

Filters match `audit.query`: categories, principals, actions, outcomes,
resourceKind. Each connection can hold at most 2 subscriptions. They are
re-authorized every 60 seconds, and a revoked grant ends the stream.

There is no durability guarantee and no replay. Use `audit.query` for missed
events.

## Auth events

The `auth` audit category records OAuth device flow operations. Other categories
go through the `audited()` wrapper on WebSocket handlers; these do not. The HTTP
device auth handler emits them inline (`src/serve/device_auth_handler.ts`) via
`buildAuditEvent` + `emitter.emit`. The device flow runs on the HTTP path before
authentication, so there is no WebSocket or principal yet.

Actions:

- `auth.login.started`: device grant started (anonymous principal)
- `auth.login.completed`: OAuth flow completed and a server token minted
  (success)
- `auth.login.denied`: admission failed or the user denied authorization
- `auth.login.expired`: the device code expired before completion
- `auth.token.used`: a server token passed direct authentication
- `auth.token.not_admitted`: a credential issued to a person was refused
  because the person no longer passes admission. Outcome `denied`; `detail`
  carries the admission reason
- `auth.session.terminated`: the server closed a WebSocket session or SSE
  health stream because the token it was opened with lost its authority.
  `detail` is the cause: `revoked`, `rotated`, `expired`, `deleted`,
  `invalid` (the record no longer parses) or `not-admitted` (the person no
  longer passes admission). `initiatedBy` is the admin who
  revoked or rotated the token, or `system` when the periodic revalidation
  found it. `sourceIp` is the closed session's address. One event is written
  per session closed this way, before it closes; deprovisioning closes a
  principal's sessions and streams without one

`DeviceAuthDeps` carries the `AuditEmitter` and `instanceId`. The serve HTTP
handler resolves `sourceIp` once per request (`requestClientAddress`: behind
`--trust-proxy` the rightmost `X-Forwarded-For` entry after the trusted
proxies) and passes it on. With no `auditEmitter`, the emit helper does nothing.

The `access.token.revoke` WebSocket handler audits token revocation under the
`admin` category.

Successful `auth.token.used` events hold the token name, principal, source IP
and ingress metadata (`mcp` for a request to `/mcp`), never the secret. They are best-effort and cannot
interrupt authentication. Like other events, they record the token's principal
as its kind in `principalKind` and its bare id in `principalId` (a worker token
`worker:build-1` is `principalKind: "worker"`, `principalId: "build-1"`), with
the full principal in `initiatedBy`. Query filters (`swamp audit log` and
`swamp audit export --principal`), alert `match.principal` rules and compliance
report grouping therefore match these events on the bare id, as they do every
other event. Events written before swamp-club#2705 hold `principalKind: "user"`
and the kind-prefixed principal in `principalId` for every token; the audit log
is append-only and hash-chained, so they keep that shape. Token-creation events
use the new token's name as the resource name.

### Delegation events

A link's steps are `auth` events with resource kind `delegation`, the delegation's
ID as the resource name, and a `delegation` field holding that ID (added only when
set, like `client`, so other events keep their digests). The principal is the
linked person once swamp-club has reported them, and the integration before that;
`client` is `integration:<id>`. `detail` holds `outcome=`, swamp-club's `request=`
and `link=` IDs and `external=<platform>/<team>/<user>`, never a token, secret or
consent URL.

- `delegation.link_started`, `delegation.consent_result` (approved, denied,
  refused, expired or not admitted), `delegation.refused` (with the reason),
  `delegation.recorded`
- `delegation.tokens_issued`, `delegation.refreshed`
- `delegation.ended` (with the cause: operator, app_ended, expired, superseded,
  integration_revoked, not_redeemed or replaced; older records may carry
  refresh_reuse),
  `delegation.club_ended`, `delegation.club_end_failed`

`auth.session.terminated` events for a delegation's sessions carry the cause
`delegation-ended`.

## Trigger events

Scheduled and webhook runs act as built-in service principals
(`principalKind: "service"`, `initiatedBy` `service:scheduler` or
`service:webhook`; see [access-control](access-control.md)). They are audited
in the `execution` category, alongside API `workflow.run` events, with the
workflow as the resource:

- `workflow.schedule.fire`: a scheduled run started. Detail carries `run`,
  `fireTime`, `replayed=true` for a fire replayed at boot, and `catchUp=true`
  for a catch-up of a fire missed while serve was down. Source IP is
  `127.0.0.1`.
- `workflow.schedule.missed`: serve found, at startup or on taking the lead,
  scheduled fires it missed while it was down (see Catch-up in
  [workflows](../primitives/workflows.md)). Outcome `failure`, or `success`
  when the latest one was caught up. Detail carries `fireTime` (the latest
  missed slot), `oldestFireTime`, `missed` (the count, `N+` when capped),
  `reason=serve_down` and `caughtUp`.
- `workflow.schedule.skipped`: a fire did not run. `reason=overlap` (previous run
  still in progress; outcome `failure`), `reason=dedup` (another instance
  claimed the fire; outcome `success`) or `reason=paused` (the schedule is
  paused, swamp-club#3522; outcome `success`, detail adds the JSON-quoted
  `pauseReason` and `pausedBy`, and `replayed=true` for a replayed fire). A
  fleet audit shows one fire plus a dedup skip from each other instance per
  tick. The pause and resume requests themselves are audited as `admin`
  requests on the workflow (`workflow.schedule.pause`,
  `workflow.schedule.resume`).
- `workflow.webhook.fire`: a webhook run started. Detail carries `route` and
  `run`; source IP is the sender's (the rightmost `X-Forwarded-For` entry after
  the trusted proxies when `--trust-proxy`).
- `workflow.webhook.rejected`: a delivery was refused before it queued (missing
  header, invalid signature, oversized body, queue full, shutting down, handler
  failure). Outcome `failure`; detail carries `route` and `reason`. Because
  this traffic is unauthenticated, rejections are coalesced per route and reason:
  one event per 60 s window, with `suppressed=<n>` counting those dropped since
  the previous event (`src/serve/webhook_audit_coalescer.ts`).
- `behavior.lifecycle.timer.fire`: a lifecycle timer started a run, as
  `service:lifecycle-timer`, with the behavior as the resource
  (`resourceKind: "model"`). Detail carries `timer`, `in`, `run`,
  `anchorVersion`, `dueAt`, `lateMs` and `runId`. A firing whose method failed
  has outcome `failure` and an `errorCode`, and no `runId` when the run reported
  none. Emitted by the leading serve.
- `behavior.lifecycle.timer.skipped`: a timer firing did not run. Outcome
  `success` for `reason=stale`, `wrong_state`, `claimed` or `paused`, and
  `failure` for `transition_pending`, `too_late` or `remote_unsupported`,
  where a due firing was lost (`src/serve/trigger_audit.ts`).
- `behavior.lifecycle.trigger.fire`: a lifecycle trigger started a run, as
  `service:lifecycle-trigger`, with the behavior as the resource. Detail
  carries `trigger`, `event` (the schedule slot or the source record),
  `run`, `depth` and `runId`. Emitted by the leading serve.
- `behavior.lifecycle.trigger.skipped`: a trigger firing did not run. Outcome
  `success` for `reason=stale`, `wrong_state`, `claimed` or `paused`, and
  `failure` for every other reason, including `claim_failed`,
  `trigger_chain_too_deep`, `trigger_chain_repeated` and the `target_*`
  reasons, where a firing was
  lost.
- `behavior.lifecycle.trigger.signalled`: a trigger sent a workflow signal
  instead of running a method, with the behavior as the resource. Detail carries
  `trigger`, `event`, `workflow`, `key`, `scope`, `outcome` (`accepted`, `held`,
  `started`, `duplicate` or `refused`) and `depth`, and for a refusal its
  `errorCode` and `message`. The payload is never recorded. Outcome `failure`
  only for `refused`. A signal that is sent again after a passing refusal is
  audited here once, with its last outcome.
- `workflow.event_source.start` and `workflow.event_source.stop`: an
  [event source](event-sources.md) began or ended, as `service:event-source`,
  with its workflow as the resource. Detail carries `source` and `type`, and for
  a stop `reason` (`ended`, `returned`, `failed`, `stopped`, or `worker_gone` when
  its worker left or drained), `errorCode` (`source_gave_up` when the source
  itself asked for the stop) and `event`. For a source on a worker
  both carry `worker`. Every reason but `ended` has outcome `failure`.
- `workflow.event_source.refused`: an event was refused for a reason that may
  pass, so its source waits and sends it again; once per event. Detail carries
  `source`, `type`, `errorCode` and `event`, never the
  payload. Each signal a source sends is audited as any other signal is, one
  event per send, so an event that waits has one for every try.
- `behavior.lifecycle.trigger.versions_skipped`: a look found more new
  versions of a behavior's lifecycle record than it offers (the newest 50), so
  the older ones were never offered to its triggers. Outcome `failure`; detail
  carries `from`, `to` and `count`.

A run refused by authorization is an `access` denial (`action: run`, outcome
`denied`, with the decision), like a refused WebSocket request. Audit writes for
triggers never throw into a run or a webhook response. Serve emits them in both
log and `--json` output modes.

Audit queries, alert matches and compliance reports key on `principalId` alone,
so `service:scheduler` and a user named `scheduler` share a bucket there;
filter on `principalKind` to tell them apart.

## Run vault denials

A vault operation refused during a serve run by the run-time vault rule (see
[access-control § Vaults](access-control.md#vaults)) is audited with no
WebSocket behind it, the way trigger denials are: category `secrets`, action
`vault.read` or `vault.write`, outcome `denied`, and a decision carrying
`action` (`read` or `write`), `resourceKind` `vault`, `resourceName` (the
vault), `effect` and `grantId`. The event names the run's triggering principal
and carries the run id in its detail. Denials are deduplicated per run, vault,
key and action, so repeated reads of one refused secret write one event. It
never carries a secret value. Like trigger audit writes, it never throws into
the run. Implementation: `emitRunVaultDenial` in
`src/serve/run_vault_access_policy.ts`.

## Worker secret loads

The worker data plane and capability verbs are not audited, with one
exception: the protected secret load route (`POST /data/secrets`, see
[typed-secrets § 9](typed-secrets.md#9-serve-and-workers)), the first worker
data-plane traffic serve audits. Each request writes one event with no
WebSocket behind it: category `secrets`, action `worker.secrets.load`, stage
`response`, `resourceKind` `dispatch` and `resourceName` the dispatch id,
principal kind `worker` and id the worker name whenever the dispatch credential
verified, whatever else was wrong with the request (`anonymous` when it did
not), outcome `success`, `denied` (an unverified credential, an ended dispatch
or a refused reference) or `failure` (a malformed or oversized request, or a
vault error), the caller's address and a request id serve generates for the
event. Serve never takes that id from the worker: the emitter drops a success
event whose id it has seen denied, so a worker reusing one could otherwise hide
its loads. Its `detail` holds only the refusal code (or `loaded`) and the number
of references requested.

The route passes the same fail-secure gate as every other audited request. When
`failOpen` is off and the WAL is full, has dropped events, or durable delivery
has stalled, it answers 503 (`audit_unavailable`) before any vault read, so it
never serves a value whose event may be lost.

The event carries metadata only, at every detail level: no reference, request
body, response body or value reaches it, whatever the policy picks, and a
`none` rule drops it as for any other event. Implementation: `#audit` in
`src/serve/dispatch_secret_loads.ts`; serve hands the route its emitter through
`DataPlane.setAudit`.

A capability read or `runModel` call a worker makes outside a dispatch
(`readDefinition`, `resolveModel`, `readOutput`, `listVersions` or `runModel`
with no active dispatch, or with several and no `dispatchId`) is refused and writes one event: category `access`,
action `worker.capability.refused`, outcome `denied`, principal kind `worker`
and `resourceKind` `worker`, both naming the worker. The channel carries no
address, so `sourceIp` is `unknown`. Its `detail` holds the verb and the reason.
Implementation: `#auditRefusal` in `src/serve/capability_service.ts`; serve hands
it the emitter through `CapabilityService.setAudit`.

## System events

The `system` audit category records infrastructure lifecycle events with
`principalKind: "system"`:

- `instance.start`: the serve instance started (with version)
- `instance.stop`: graceful shutdown
- `instance.join`: a new peer instance appeared in the cluster
- `instance.leave`: a peer instance left the cluster
- `health.transition`: instance health changed (healthy/degraded/unhealthy)
- `workflow.auto_resume`, `workflow.auto_resume_skipped`,
  `workflow.auto_resume_failed`: serve resumed a suspended run by itself, or
  left it suspended with `reason=`
- `workflow.auto_continue`: serve continued a run a restart, crash or dead
  peer interrupted (`cause=boot|reconciliation|lead`, `interrupted=<reason>`)
- `workflow.auto_continue_refused`: serve left an interrupted run for an
  operator (`reason=`, and `step=` naming the steps it judged), once per
  interruption
- `workflow.auto_continue_failed`: a continuation serve launched failed
  (`code=`); a continuation a peer took first is not reported

System events are always at `metadata` level (management tier).

## Domain model

| Type                    | DDD Building Block | Location                          |
| ----------------------- | ------------------ | --------------------------------- |
| AuditEvent              | Entity             | `src/domain/serve_audit/`         |
| ChainedAuditEvent       | Type Alias         | `src/domain/serve_audit/`         |
| AuditDecision           | Value Object       | `src/domain/serve_audit/`         |
| AuditCategory           | Value Object       | `src/domain/serve_audit/`         |
| AuditStage              | Value Object       | `src/domain/serve_audit/`         |
| AuditOutcome            | Value Object       | `src/domain/serve_audit/`         |
| AuditLevel              | Value Object       | `src/domain/serve_audit/`         |
| AuditPolicyRule         | Value Object       | `src/domain/serve_audit/`         |
| AuditSubscriptionFilter | Value Object       | `src/serve/audit_sinks/`          |
| AuditChainState         | Domain Service     | `src/domain/serve_audit/`         |
| RingBuffer              | Data Structure     | `src/domain/serve_audit/`         |
| AuditEmitter            | Domain Service     | `src/domain/serve_audit/`         |
| AuditPolicy             | Value Object       | `src/domain/serve_audit/`         |
| AuditWal                | Domain Service     | `src/domain/serve_audit/`         |
| AuditQueryService       | Domain Service     | `src/domain/serve_audit/`         |
| AuditSink               | Port Interface     | `src/domain/serve_audit/`         |
| AuditStore              | Port Interface     | `src/domain/serve_audit/`         |
| AuditEventBuilder       | Factory            | `src/domain/serve_audit/`         |
| RemoteAuditStore        | Adapter            | `src/infrastructure/persistence/` |
| StoreSink               | Adapter            | `src/serve/audit_sinks/`          |
| WalSink                 | Adapter            | `src/serve/audit_sinks/`          |
| WebSocketSink           | Adapter            | `src/serve/audit_sinks/`          |
| WebhookSink             | Adapter            | `src/serve/audit_sinks/`          |
| SyslogSink              | Adapter            | `src/serve/audit_sinks/`          |
| CefFormatter            | Domain Service     | `src/serve/audit_sinks/`          |
| AuditHmac               | Domain Service     | `src/domain/serve_audit/`         |
| SinkFilterConfig        | Value Object       | `src/domain/serve_audit/`         |
| HmacContext             | Value Object       | `src/domain/serve_audit/`         |

## Phase 5 (completed)

Alert rules, compliance reports, HMAC key rotation, streaming bulk export, and
hot-reload of external sinks.

| Concept                 | DDD Building Block | Location                          |
| ----------------------- | ------------------ | --------------------------------- |
| HmacKeyRegistry         | Aggregate          | `src/domain/serve_audit/`         |
| HmacKeyVersion          | Value Object       | `src/domain/serve_audit/`         |
| AlertRuleEngine         | Aggregate          | `src/domain/serve_audit/`         |
| AlertRule               | Entity             | `src/domain/serve_audit/`         |
| AlertRuleMatch          | Value Object       | `src/domain/serve_audit/`         |
| AlertThreshold          | Value Object       | `src/domain/serve_audit/`         |
| AlertAction             | Value Object       | `src/domain/serve_audit/`         |
| AuditSinkHotReloader    | Domain Service     | `src/domain/serve_audit/`         |

## Phase 6 (completed)

Extension sinks: see [Extension sinks](#extension-sinks).

| Concept               | DDD Building Block | Location                  |
| --------------------- | ------------------ | ------------------------- |
| AuditSinkWriter       | Port Interface     | `src/domain/serve_audit/` |
| AuditSinkTypeRegistry | Registry           | `src/domain/serve_audit/` |
| ExtensionAuditSink    | Adapter            | `src/serve/audit_sinks/`  |
