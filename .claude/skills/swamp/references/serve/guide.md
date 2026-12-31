# Swamp Serve & Access Control

Expose a swamp repo over the network with authentication, authorization, and
grant-based access control.

For a team writing one v3 datastore through serve (team mode), see
[team-mode.md](team-mode.md). To join serves to a hub that sees them all (serve
federation), see [federation.md](federation.md). To run several workspaces
behind one address (`swamp serve host`), or serve this repo through a host with
`swamp serve --via-host`, see [host.md](host.md).

## serve.yaml Version 2

Write every new `.swamp/serve.yaml` as version 2: `version: 2` as its first
line. Version 2 means exactly the settings version 1 means; it refuses unknown
keys instead of ignoring them (so a misspelt key fails at startup rather than
being silently dropped), and it is the only version that takes a `federation`
block. A file with no `version` key is version 1, which stays supported.

Before editing an existing version 1 file, move it to version 2:

```bash
swamp serve check-config            # "Ready for version 2", or the keys it would refuse
swamp serve check-config --upgrade  # stamps version: 2, keeping every other line
```

Fix or remove each key `check-config` lists (it suggests the key you probably
meant), then run `--upgrade`. It writes nothing while any key would be refused,
and never deletes a key. For a file swamp cannot write in place (an image, a
ConfigMap, GitOps), `--upgrade --output -` prints the upgraded file and
`--output <path>` writes a copy. Serve reads the change at its next start or
`swamp serve reload`. Deleting the `version: 2` line returns the file to version
1 unchanged.

An environment variable beats `serve.yaml`. Set an on/off variable to `true` or
`false`: serve refuses to start on a word it does not know, such as `yes`, and
names the variable. A blank on/off or numeric variable counts as unset.

## Auth Modes

| Mode    | Flag                | Use case                                       |
| ------- | ------------------- | ---------------------------------------------- |
| `none`  | `--auth-mode none`  | Loopback only, no auth (deprecated)            |
| `token` | `--auth-mode token` | Manual token minting, no swamp-club dependency |
| `oauth` | `--auth-mode oauth` | Users authenticate via swamp-club              |

OAuth mode requires `--allowed-collectives` or `--allowed-users` to control
admission. Use `--admins` to grant admin access to specific principals. Removing
someone from either list and running `swamp serve reload` refuses their login
tokens, integration links and open sessions on the next request or within 30 s.
Adding them back restores the same credentials. Reload applies a new
allowed-user once the name resolves (needs `SWAMP_API_KEY` for a name serve has
not seen) and reports a name that waits; changing `--admins` needs a restart.
Tokens minted with `swamp access token mint` are not subject to admission.

At startup, serve skips any `admins` or `allowed-users` username the provider
does not know and logs an ERROR for it. A name that resolved before keeps its
cached identity (with a WARN) rather than being dropped. It refuses to start if
no admin resolves, or if every allowed-user is unknown and no collectives are
set. A skipped name stays skipped across restarts and unrelated edits; to
re-check it, remove it from the list, restart, then add it back. Run
`swamp serve check-config` (with `--config <path>` or the same auth flags as
`swamp serve`) to check the names before deploying. It exits non-zero on any
unknown name.

```bash
# Token auth
swamp serve --auth-mode token --admins 'user:oauth|user-123'

# OAuth with collective-based admission
swamp serve --auth-mode oauth \
  --allowed-collectives platform-eng \
  --admins 'user:oauth|admin-456'
```

## Grant Model

Grants control what authenticated users can do. Default deny — no matching grant
means denied.

| Concept    | Format                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| Subjects   | `user:<id>`, `group:<name>`, `idp-group:<name>`, `collective:<slug>`, `service:scheduler`, `service:webhook` |
| Effects    | `allow`, `deny` (deny wins)                                                                                  |
| Actions    | `run`, `read`, `write`, `approve`, `signal`, `tag`, `admin`                                                  |
| Resources  | `workflow:@acme/*`, `behavior:hello`, `data:*`, `vault:prod-*`, `workspace:data-*`, `access:*`               |
| Conditions | CEL expressions via `--when 'tags.env == "staging"'`, including `client` and, for `approve`, `run`           |

Admin on `access:*` implies all actions (superuser): a request no grant decides
is allowed for it (the admin fallback). Denies cannot contain it, since it can
mint a token for any principal, reveal any token and revoke its own denies, so
give it only to fully trusted principals; there is no narrower token-management
right.

On a host's root, `workspace:<name>` gates the hosted workspace requests:
`write` to create, `read` to get, `admin` to suspend, resume and delete; `list`
is open. Root admins need no workspace grant.

```bash
swamp access grant create --subject group:data --allow write,admin --on 'workspace:data-*'
```

`behavior:<pattern>` and `model:<pattern>` are the same selector; grants are
stored as `model:`. Audit filters likewise accept `behavior.*` actions (e.g.
`swamp audit log --action behavior.method.run`) and `behavior:` resources, and
match the stored `model.*` / `model:` events. A `behaviour:` selector is
refused.

By default `run` on a workflow covers the whole run: its steps' behaviors and
nested workflows are not checked, so a deny on them (including one for
`service:scheduler` or `service:webhook`) does not stop a run that reaches them.
Start serve with `--steps-require-explicit-grant` (config
`auth.steps-require-explicit-grant`) to judge each step, nested workflow,
`model.method` guard call and `runModel` call against the principal that started
the run, as a direct run is judged; grant `run` on the behaviors your workflows
call. `access check` and `can-i` judge the request only, not the steps a run
reaches.

Scheduled runs act as `service:scheduler` and webhook runs as `service:webhook`
(recorded as the run's `initiatedBy`). Both may `run` any workflow unless a deny
grant matches, so restrict them with deny grants (e.g. `deny run` on
`workflow:deploy` for `service:webhook`). No token can be minted for them.

`approve` decides manual approval gates. By default a `run` grant also permits
`approve`, so any principal that can run a workflow can clear its gates. To stop
an automation principal granted `run` from clearing a gate meant for a person,
start serve with `--approve-requires-explicit-grant` (config
`auth.approve-requires-explicit-grant`): only grants that name `approve` then
count. A deny on `run` still denies `approve`. `swamp access can-i` marks
approvals that come from a `run` grant as `[implied by run]`.

`signal` delivers a signal to a `wait_for_signal` step: a principal with only
`signal` cannot run, approve, resume, read or list. Grant it alone to a callback
system or to a person who answers waits without running the workflow. On a
workflow that declares `trigger.signal`, though, a signal for the trigger key
with no run waiting starts one: it is decided as the service principal
`service:signal-trigger`, which may run any workflow unless a grant denies it,
and attributed to the sender. A deny on `service:signal-trigger` stops those
starts (`start_denied`). A `run` grant also permits `signal` unless serve runs
with `--signal-requires-explicit-grant` (config
`auth.signal-requires-explicit-grant`). A deny on `run` still denies `signal`.

`tag` changes a behavior's or workflow's tags. A `model edit` or `workflow edit`
whose tags differ from the stored ones, or that renames, needs `tag` on the old
name and tags and on the new ones, as well as `write`. Data is judged on its
owner's current tags, so a principal who may retag can satisfy any
tag-conditioned `data:` grant. A `write` grant also permits `tag` unless serve
runs with `--tag-requires-explicit-grant` (config
`auth.tag-requires-explicit-grant`); a deny on `write` still denies `tag`. When
reads depend on a tag condition, turn the setting on and grant `tag` where tags
may change, or deny `tag` to those members. Creating a behavior with tags
(`behavior create --tag`, `--definition-tag`, or a step's `definitionTags`)
counts as retagging an untagged one, so a team that labels its own uses a
condition such as `!("team" in tags) || tags.team == "team-a"`, which also lets
it claim any untagged resource.

## Signals Through Serve

```bash
# CLI, against a server
swamp workflow waits --server wss://...          # needs read on the workflow
swamp workflow waits --pending --server wss://...  # plus signals held for a key
swamp workflow signal <waitId> --payload '{"verdict":"ship"}' --server wss://...
# By key: no wait ID and no read grant needed, only signal on the workflow
swamp workflow signal --workflow <name> --key <key> --payload '{"verdict":"ship"}' --server wss://...

# HTTP, for a system with a token and a wait ID
curl -X POST https://<host>/api/v1/signal/<waitId> \
  -H "Authorization: Bearer <name>.<secret>" \
  -d '{"payload":{"verdict":"ship"}}'

# HTTP by key: the workflow and key go in the body, never the path
curl -X POST https://<host>/api/v1/signal \
  -H "Authorization: Bearer <name>.<secret>" \
  -d '{"workflow":"<name>","key":"<key>","payload":{"verdict":"ship"}}'

# A key whose step sets `scope` is waited for once per item: name the item
curl -X POST https://<host>/api/v1/signal \
  -H "Authorization: Bearer <name>.<secret>" \
  -d '{"workflow":"<name>","key":"<key>","scope":"CHG-1042","payload":{"verdict":"ship"}}'

# A sender that retries adds a key: the retry gets the first receipt back
# with "duplicate": true, and nothing is delivered or held twice
curl -X POST https://<host>/api/v1/signal \
  -H "Authorization: Bearer <name>.<secret>" -H "Idempotency-Key: build-812" \
  -d '{"workflow":"<name>","key":"<key>","payload":{"verdict":"ship"}}'
```

### Acting over HTTP

`POST /api/v1/action` runs workflow actions for an integration: bearer token
only (a person's delegated `swda1.` access token, see Integrations), per-person
rate limit, one JSON reply with a stable `code` on failure.

```bash
curl -X POST https://<host>/api/v1/action \
  -H "Authorization: Bearer <name>.<secret>" -H "Content-Type: application/json" \
  -d '{"type":"workflow.run","payload":{"workflowIdOrName":"<name>","idempotencyKey":"button-812"}}'
# 202 {"data":{"runId":"...","replayed":false}}; a retry with the same key returns
# the same run with replayed true, and other inputs get idempotency_conflict

curl ... -d '{"type":"workflow.history.get","payload":{"runId":"<full id>"}}'
curl ... -d '{"type":"workflow.approvals"}'   # each row's suspendedAt names the attempt
curl ... -d '{"type":"workflow.approve","payload":{"workflowIdOrName":"<name>","runId":"<id>","stepName":"<gate>","suspendedAt":"<from the row>"}}'
```

A success is `{requestId, type, data}`, with the action's result in `data`; a
failure is `{code, message}`, plus `requestId` once the action was dispatched.
`workflow.reject`, `workflow.resume` (runId required, suspended runs only) and
`workflow.signal` work the same way. Resuming someone else's run holds its steps
to your own vault access as well as theirs, and only the person who started the
run or an admin may add `inputs` (otherwise `403 resume_inputs_refused`). A run
still waiting at a gate answers `409 awaiting_approval` with its `gate` (`job`,
`step`): decide that gate instead of resuming. Fields not listed for a type are
refused. A repeated decision gets `already_decided`, a decision for an attempt
since re-opened `gate_reopened`, and a step name in several jobs
`ambiguous_gate` until `jobName` picks one (read the job from status). A paused
run reads `suspended` in status. An approved run continues with `--auto-resume`,
or `autoResume: true` when it has inputs, or a `workflow.resume`; the reply's
`autoResumed` says which. A repeated start is safe only on one node or a team
leader.

`swamp workflow run --server` prints the wait ID and the signal command with
`--server` when the run suspends on a wait, its own or a nested run's, and for a
keyed wait the by-key command too. A nested run's wait is named only to a caller
who may read that workflow, and so is the holder a `wait_key_held` failure
names. The dashboard's Approvals & Signals page lists open, signalled and
expired waits with their keys and by-key commands, and the pending signals held
for a key with the time left. A server older than `--pending` lists no pending
signals, and the command warns.

| HTTP status | Meaning                                                        |
| ----------- | -------------------------------------------------------------- |
| 200         | Delivered; the body carries the receipt                        |
| 202, by key | Held for a wait not yet open (`status: pending`, `heldUntil`)  |
| 202, by key | `status: accepted`: receipt only, to a token without `read`    |
| 404         | No such wait, or the token may not signal it (same answer)     |
| 404, by key | Unknown workflow, undeclared key, or not allowed (same)        |
| 409, by key | `no_open_wait`; compare `lastWait.settledAt` with your attempt |
| 409, by key | `already_pending`: an earlier signal is held for the key       |
| 409, by key | `too_many_pending`: send again once the item's run waits       |
| 400, by key | `scope_mismatch`: scope missing, or sent for an unscoped key   |
| 422         | Payload refused; `errors` lists why and the wait stays open    |
| 409         | Already settled                                                |
| 410         | Expired, or closed before a signal arrived                     |
| 401 / 429   | No valid token / rate limited (plain-text body)                |
| 400 / 413   | Body or `Idempotency-Key` malformed, or `waitId` by key / big  |
| 403 / 503   | `workflow.signal` is admin-only here / audit cannot record     |
| 501 / 500   | Datastore cannot hold waits / stored record unreadable         |

The reply names the workflow, run and step only for a caller who may also `read`
the workflow. The receipt's `submittedBy` is the token's principal. Once a run's
last wait is settled, serve resumes it by itself when the workflow's auto-resume
policy allows (see "Auto-Resume"); otherwise resume it with
`swamp workflow resume`. A 200 means the wait took the signal, not that the run
will use it: a cancel at the same moment still ends the run. More than 50
signals a minute from one address are answered 429; retry. A step's `key`
changed while its wait is open strands that wait for a key-only sender (old key
404, new key 409 with no `lastWait`); someone who may read the workflow signals
it by wait ID.

Upgrade every host on the datastore before creating a grant that names `signal`
or `tag`: an older build drops such a grant whole, with every other action in
it, so a deny on `write,tag` stops denying `write` there. Until every host is
upgraded, keep `signal` and `tag` in grants of their own.

## Optional Webhook Routes

By default serve refuses to start, and a reload changes no route, when any
`webhooks[]` secret in `.swamp/serve.yaml` cannot be read. Mark a route
`optional: true` to have serve skip just that route instead:

```yaml
webhooks:
  - route: /hooks/new-partner
    workflow: partner-intake
    secret: "@vault=webhooks:new-partner"
    optional: true
```

- A skipped route is named in the startup log (`webhook_route_skipped` with
  `--json`), as a reload warning (the reload still exits 0), under
  `webhookSkippedRoutes` in admin health, and as `skipped=` in the
  `webhook.routes.applied` audit event.
- It still holds its path: a route file on the same path stays shadowed.
- Add the secret, then `swamp serve reload`. A route skipped because the vault
  could not answer is retried on every `webhook-routes-poll` tick until it
  loads; without the poll it waits for a reload or restart.
- On a reload, a live optional route keeps serving through a vault outage while
  its entry is unchanged, but is dropped once its key is gone.
- `--webhook` flags and route files have no `optional`; route files are already
  refused one file at a time.

## Refusing Repeated Webhook Deliveries

A signed GitHub, Jira, Linear or generic delivery carries no timestamp, so
anyone who captures one can send it again and start the workflow again. Set
`reject-repeats: true` on a route, in `serve.yaml` or a route file, to refuse a
delivery whose signed body the route already accepted in the last 24 hours:

```yaml
webhooks:
  - route: /hooks/deploy
    workflow: deploy-prod
    secret: "@vault=webhooks:deploy"
    reject-repeats: true
```

- A repeat gets 200 with `status: "duplicate"` and the first run's
  `X-Swamp-Run-Id`, and starts no run.
- A delivery serve refused (401, 413, 503) is not remembered, so the sender's
  retry runs.
- Leave it off for a sender that posts the same body for different events, and
  expect GitHub's Redeliver of an accepted delivery to be refused.
- `--webhook` flags cannot set it.
- A delivery that arrives while a team's leader hands over is not protected
  against a later replay.
- In a team, upgrade every node before adding the key: an older node refuses it
  in a version 2 `serve.yaml`.

## Webhook Route Files

A webhook route can come from a reviewed repo change instead of host config: one
YAML file per route in `webhook-routes/` (`--webhook-routes-dir` to move it),
with the same fields as a `webhooks[]` entry in `.swamp/serve.yaml`.

```yaml
# webhook-routes/github-push.yaml
route: /hooks/github-push
workflow: deploy
secret: "@vault=webhooks:github-push"
scheme: github
```

- The route must sit under `/hooks/`, with segments of letters, digits and
  `-._~` only; the secret must be `@vault=<vault>:<key>`.
- YAML aliases that repeat a mapping, a list or a large string are refused in
  route files; write each value out.
- `swamp serve reload` makes a new or changed file live; deleting the file
  removes the route on the next reload.
- With `webhook-routes-poll: 30s` in `.swamp/serve.yaml` (or
  `--webhook-routes-poll`, `SWAMP_WEBHOOK_ROUTES_POLL`), serve polls the
  directory and a deploy alone makes the change live, once two polls agree (one
  to two intervals). It needs no `--hot-reload`; every serve node polls its own
  checkout.
- A bad file is refused on its own (named in the startup log or reload errors);
  two files claiming one route are both refused. A `serve.yaml` or `--webhook`
  route on the same path wins, and the file route is reported as shadowed.
- On a reload or poll, a file that loaded before keeps its last good route when
  an edit breaks it (bad YAML, a clash, a refused edit) or the directory cannot
  be read; the error lists it as kept. An unchanged file whose vault key is gone
  or whose scheme is no longer trusted is dropped, and so is a deleted file or a
  last good route whose key was revoked. If a vault or scheme lookup is down, an
  unchanged file keeps its live route and a polled file is retried each poll
  until it loads; at startup there is nothing to keep, so it is refused.
- Each reload or poll that changes routes writes a `webhook.routes.applied`
  audit event with `file:<name>` sources; admin health shows refused and kept
  files and the poll state under `webhookRouteFiles`.
- Run `swamp serve check-config` in CI on the PR to catch a bad file before it
  reaches serve. It does not look up vault keys or resolve extension schemes.
- Health and the dashboard show such a route with source `file` and its file
  name. Extensions never contribute routes.

## Event Sources

To start or wake runs from a queue or topic, install an extension that provides
an event source and name it in `.swamp/serve.yaml`:

```yaml
event-sources:
  - name: orders # keep it: a new name sends repeated events as new ones
    type: "@acme/kafka"
    config: { topic: orders, password: "@vault=ops:kafka" }
    signal:
      workflow: fulfil-order
      key: order-event # its trigger.signal key, or a wait_for_signal key
      filter: >-
        ${{ has(event.body.total) && type(event.body.total) == double &&
        has(event.attributes.orderId) &&
        event.attributes.orderId.matches('^[A-Za-z0-9-]{1,64}$') }}
      scope: "${{ event.attributes.orderId }}"
      payload: { total: "${{ event.body.total }}" }
```

- Expressions read only `event` (`id`, `body`, `attributes`, `source`). Each
  value is a literal or one whole expression, never text around one.
- `filter` decides what one bad event can do: it is skipped if the filter leaves
  it out, and stops the source if the workflow then refuses it. `has()` alone
  lets `null` and text through, so check the type and form of each value you
  send: `type(x) == double` for any JSON number, or `string`, `bool`, `list`,
  `map`, and `matches()` for the scope, which must not be empty.
- Outside `--auth-mode none`, allow `service:event-source` to `signal` the
  workflow:
  `swamp access grant create --subject service:event-source --allow signal --on workflow:fulfil-order --server wss://...`.
  After adding it to a grant file, run `swamp access reload --server wss://...`.
- An event is acknowledged upstream once its run is recorded, so none is lost
  and one may come twice; a repeat starts nothing.
- Prefer a workflow with `trigger.signal` and a `scope`. Without a scope one run
  goes at a time.
- An event swamp refuses for good (no grant, a payload the workflow does not
  take, an expression that fails) stops the source. Admin health turns
  `degraded` and names it. Fix the cause, or have `filter` leave the event out,
  then run `swamp serve reload`. That reads no grants: for a missing one, put
  the grant in force first as above. A reload warns of a source whose grant is
  still missing and leaves it out of "Event sources in force".
- A source can also stop itself (code `source_gave_up`) over a problem that only
  you can fix; `lastError` in admin health says what. Fix it, then run
  `swamp serve reload`. Any other error is retried by itself.
- `swamp serve check-config` checks the type, config, workflow and key first,
  and warns when no grant file allows the signal.
  `swamp serve --no-event-sources` runs none; the check still reads them unless
  the file sets `event-sources-enabled: false`.

### On a remote worker

When serve cannot reach the external system, place the source on a
`swamp worker connect` worker that can:

```yaml
event-sources:
  - name: line-7
    type: "@acme/mqtt"
    target: plant-7 # a worker's name, or use labels: / platform: as on a step
    signal: { workflow: inspect, key: reading }
```

- The worker gets the source's config, secrets included, and can invent events
  for it. Use `target`, or a label key listed in `reserved-worker-labels`: a
  worker sets any other label and its platform itself. `check-config` warns, but
  cannot tell whether a worker will match.
- State `unplaced` in admin health means that no connected worker matches, or
  that one was lost and may still run the source; `waitingFor` says which.
  Health is `degraded`, and the source starts by itself: connect or upgrade a
  worker.
- `swamp worker list` names the sources each worker runs (`eventSources` in
  `--json`). They keep a worker without dispatches from its `--idle-timeout`,
  and they move when it drains.
- When its worker drains or loses its token, the source starts on another that
  matches. After a cut connection it first waits for the worker, 60 s at most.
- `@file=` names a file on serve, not on the worker. A source takes no dispatch
  slot, and `--remote-only` does not move one to a worker.
- Upgrade every serve before adding these fields, and each worker that should
  run a source.

To write one, see
[event-source/api.md](../extension/references/event-source/api.md).

## CLI Grant Management

```bash
# Create grants
swamp access grant create --subject user:alice --allow run --on workflow:@acme/*
swamp access grant create --subject group:ops --deny read --on data:@acme/secrets-*
swamp access grant create --subject idp-group:platform-eng \
  --allow run,read --on workflow:@acme/* --when 'tags.env == "staging"' \
  --server wss://swamp.example.com
swamp access grant create --subject collective:acme --allow read --on 'workflow:*'

# List and revoke
swamp access grant list [--server wss://...]
swamp access grant revoke <grant-id> [--server wss://...]

# Rebuild policy snapshot from grants and groups
swamp access reload [--server wss://...]
```

`swamp access policy` is an alias for `swamp access grant`.

Grants from grant files (`grants/`, `--grants-dir`, `--grants-file`), `--admins`
and extensions are refused by `grant revoke` and `grant create`, even for an
`access:*` admin: edit the file or `--admins` instead. A grant created or a
reload run with `--server` is in force when the command returns. Without
`--server`, a checkout that writes a v3 datastore directly is refused while
serve runs, since serve is then its only writer: pass `--server`, or do it
before serve starts. On a v2 datastore a grant created without it reaches a
running serve at its next datastore poll (default 30 s) in either
`--grant-reload` mode. `access reload` without `--server` reloads only the CLI's
own copy.

## Integrations

An integration is an app an admin registers. A person's rights through it are
their grants intersected with its ceiling, which covers `workflow:` resources
with `run`, `read`, `approve` and `signal`, `workspace:` and `data:` resources
with `read` only, and behaviors (`behavior:` or `model:`) with `read` and `run`.
Patterns match names as written, never a behavior's type. Actions match
literally: `run` includes cancelling any run of that workflow, and `run` on a
behavior reaches every method. No entry reaches a vault. swamp-club refuses
consent to an entry kind it does not accept yet.

```bash
# Prints the credential once; only its hash is kept
swamp access integration register slack-bot --name 'Slack bot' \
  --ceiling 'run,read,approve=workflow:@acme/deploy' [--server wss://...]
swamp access integration list [--server wss://...]
swamp access integration show slack-bot [--server wss://...]
swamp access integration ceiling slack-bot --ceiling 'read=workflow:@acme/*' \
  --ceiling 'read=data:team-a-*' --ceiling 'read,run=behavior:team-a-*'
swamp access integration revoke slack-bot
```

Changes apply with no `swamp access reload`. Revoking is final, and the id can't
be used again. Upgrade every serve instance before registering one.
`--require-email-match` lets only the swamp-club account whose email the app
names approve a link.

An app acts as a person only after they link: the app calls
`POST /api/v1/delegations/links` with its credential as the bearer token, shows
the person swamp-club's consent URL, then redeems
`POST
/api/v1/delegations/redeem` for a 1-hour access token and a refresh token
(`/refresh` mints a new access token and keeps the refresh token, so racing
refreshes are harmless; swamp-lib's `SwampIntegrationClient`, `DelegatedTokens`
and `SwampActionClient` wrap these routes). Rights are the person's grants
within the integration's ceiling and what they consented to. A link lasts 30
days. Links need an oauth-mode serve registered with swamp-club, and every serve
node upgraded.

```bash
swamp access delegation list [--integration slack-bot] [--state issued]
swamp access delegation show <id>
swamp access delegation end <id>   # swamp-club is told by the leader
```

`swamp access check --client integration:<id>` judges a request against the
registered ceiling as well as the grants, so it reports a refusal for an id that
isn't registered.

## Declarative Grants

For production deployments, manage grants as YAML files in the `grants/`
directory at the repo root (alongside `models/`, `workflows/`, `vaults/`).

```yaml
# grants/platform-eng.yaml
grants:
  - subject: idp-group:platform-eng
    effect: allow
    actions: [run]
    resource: workflow:@acme/*
  - subject: idp-group:developers
    effect: deny
    actions: [read]
    resource: data:@acme/secrets-*
```

Each entry takes `subject` or a `subjects` list, and `resource` or a `resources`
list (up to 100 each); lists expand to one grant per subject and resource pair:

```yaml
grants:
  - subjects: [user:alice, user:bob]
    effect: allow
    actions: [read, run]
    resources: [workflow:*, behavior:*]
```

`user:<id>` is the principal id (the OAuth `sub`). In OAuth mode, name a user by
username with `username:<name>` (grant files only): serve resolves it once to
the `sub`, pins it, and stores a `user:<sub>` grant, so a renamed or
re-registered name never re-points the grant. A name that does not resolve
rejects the whole file; a name first seen missing stays rejected until removed
from every file. Other auth modes reject `username:`. A running serve looks up
new names only with a collective API key (`SWAMP_API_KEY`); otherwise restart
serve. See `design/enablers/access-control.md` "Usernames in grant files".

Apply with `swamp access reload --server wss://...`. Reload validates all files
first — rejects the entire reload if any file is invalid. The reconciler only
touches `source: file:*` grants; CLI-created grants are independent. Both
`.yaml` and `.yml` are accepted; flat directory only.

## Separation of Duties

Forbid self-approval with a deny, once per subject holding `run`, `approve` or
`admin`. An allow alone is not enough: `run` implies `approve`, and admins fall
back to allowed. There is no wildcard subject. `reject` is decided as `approve`.

```bash
swamp access grant create --subject idp-group:approvers --deny approve \
  --on 'workflow:@acme/*' --when 'principal.sub == run.initiator.sub'
```

`run` is available only on workflow grants with exactly the `approve` action. A
run with no usable initiator fails closed, so finish or cancel such runs first.
A service run has an empty `run.initiator.sub`, so people can approve it.

Refuse an integration with a condition on `client`, written `<kind>:<id>`:

```bash
swamp access grant create --subject group:ops --deny run \
  --on 'workflow:@acme/*' --when 'client == "integration:slack"'
```

- A token with no client reads as `direct:`.
- This refuses tokens issued to that integration, not the person, who can still
  use the CLI. A `direct:` id is not a boundary: a copied token keeps it.
- Client conditions never narrow a run. A vault deny on `client` stops direct
  requests; deny `run` on the workflow to keep an integration out of it.
- Upgrade every serve instance before writing these grants: an older one does
  not enforce the deny.

A condition whose types cannot evaluate is refused when written. A deny whose
condition errors at decision time refuses, and an allow does not match. That
includes reading a tag the resource lacks, so guard a deny meant only for tagged
resources: `"env" in tags && tags.env == "prod"`.

Check a condition locally, since a server reads the client from the caller's own
session:

```bash
swamp access check --subject user:alice --action run \
  --on 'workflow:@acme/deploy' --client integration:slack
```

Add `--field run.initiator.sub=alice` to check a condition on the run.
Self-approval's limits for member-driven runs are in
`design/enablers/access-control.md`.

## Vault Access

Grant vault access on `vault:<name>` (exact or trailing `*`). Conditions can use
`name` and `key` (the secret a request names).

```bash
swamp access grant create --subject group:ops --allow read --on 'vault:prod-*'
swamp access grant create --subject user:contractor --deny read,write --on vault:payroll
```

Grants on `data:vault` or `data:<vault name>` are the older form: they still
admit `vault.*` requests, but do not scope runs. Any deny on `data:vault`,
`data:<name>` or `vault:<name>` refuses every request on that vault — move
existing vault denies to `vault:<name>`.

**Upgrade first.** Write vault grants (and workflows with `vaults:`) only once
every serve replica runs a release that supports them. Older replicas refuse
grant files containing vault grants at startup, silently ignore stored vault
grants — denies included — and strip the run's persisted principal, so resumes
there fail closed.

### Run-time scoping

Vault grants also bound what serve runs can resolve, judged against the
principal that triggered the run (resumes keep that principal, not the
approver):

- No vault grant anywhere in the policy: runs resolve vaults as before.
- A deny-only vault grant blocks just that vault in the principal's runs.
- Any vault **allow** makes that principal default-deny for vaults on every
  action. A bot granted `read` on `vault:roomcontrol` reads `roomcontrol`, and
  its runs are refused `erp` (and every other vault, and every write). Grant
  every vault a principal needs in the same change.
- `data` grants play no part at run time. Reserved `_` vaults are refused to
  every serve run except principals with `admin` on `access:*`.
- A step dispatched to a worker is never given `_token-secrets` or serve's own
  credential keys (`server-token-*`, `worker-token-*`, `oauth-*`), in any vault
  and for any principal, admins included. The step fails with `reserved_secret`
  (HTTP 403). Steps that run on serve's own host are held only to the vault
  rules above.
- `service:scheduler` / `service:webhook` grants scope every scheduled or
  webhook run server-wide; bound one workflow with its `vaults:` list instead.

Refusals fail the step before the method runs and are audited (category
`secrets`, outcome `denied`). `swamp access can-i --on vault:<name>` reports
both the request decision and whether that principal's runs are restricted.

**Sensitive outputs are vault writes.** A scoped principal needs `read` and
`write` on the vault its sensitive outputs land in (usually the default vault).
Keep author secrets out of it: make a dedicated outputs vault the default, or
set a spec `vaultName` / step `dataOutputOverrides`, and grant the bot
`read,write` on that vault.

**Not bounded:** a shell step running a nested `swamp` (reads the local repo
with the run's gate pass) or step code calling provider CLIs with the host's
credentials. Isolate those with a separate orchestrator or separate provider
credentials.

## Groups

```bash
swamp access group create <name>
swamp access group add-member <group> <principal>
swamp access group remove-member <group> <principal>
```

## IdP Group-Based Access Control

IdP groups are group memberships from your identity provider (e.g. Okta) that
flow through swamp-club's SSO integration. They let you write grants against
your existing org structure — no manual group management needed.

### How groups flow

1. User runs `swamp auth server-login` and completes the OAuth device flow
2. swamp-club authenticates the user via SSO and captures their IdP group
   memberships
3. `swamp serve` calls the swamp-club userinfo endpoint and reads the `groups`
   field from the response
4. Groups are stored on the server token and attached to every WebSocket
   connection for that user
5. Grants with `idp-group:<group>` subjects match against these stored groups

### Collectives vs groups

Swamp serve reads two membership lists from swamp-club, for different jobs:

| Concept         | Admission (who can connect) | Grant subject       |
| --------------- | --------------------------- | ------------------- |
| **Collectives** | `--allowed-collectives`     | `collective:<slug>` |
| **Groups**      | _(not used for admission)_  | `idp-group:<name>`  |

Collectives come from the userinfo field specified by `--groups-field` (default:
`collectives`): the swamp-club collectives the user belongs to. A
`collective:<slug>` grant matches every member of that collective, with or
without SSO. The slug is matched exactly, so write it as `swamp auth whoami`
lists it. Admission grants nothing on its own: a member admitted by
`--allowed-collectives` is denied everything until a grant covers them. To give
every member of a collective read access:

```yaml
# grants/acme-team.yaml
grants:
  - subject: collective:acme
    effect: allow
    actions: [read]
    resources: [workflow:*, behavior:*, data:*]
```

Groups come from the `groups` field in the userinfo response, which holds the
IdP groups swamp-club captures through SSO. Without SSO it is empty, and
`idp-group:` grants match nobody. The two lists never stand in for each other:
an `idp-group:<collective-slug>` grant does not match a collective's members,
and a `collective:<name>` grant does not match an IdP group of that name.

A collective cannot be an `--admins` entry; name the admins as users or a local
group. In token mode an `idp-group:` admin matches only on a hosted workspace
whose root signs users in with OAuth, so serve and `serve check-config` warn
about it elsewhere; name token-mode admins as users or a local group. Upgrade
every host on the datastore before creating a `collective:` grant: an older
build cannot read the subject and leaves the grant out, so a `collective:` deny
is not enforced on that host until it is upgraded.

### Background refresh

The server periodically re-fetches userinfo for all active tokens to keep group
memberships current. Users don't need to re-login when their groups change.

```bash
swamp serve --auth-mode oauth \
  --group-refresh-interval 2h \
  --allowed-collectives platform-eng
```

| Flag / env var                 | Default | Description                 |
| ------------------------------ | ------- | --------------------------- |
| `--group-refresh-interval`     | `4h`    | How often to refresh groups |
| `SWAMP_GROUP_REFRESH_INTERVAL` | `4h`    | Env var equivalent          |

Set to `0` to disable refresh. Refresh only runs in `--auth-mode oauth` with a
client secret configured.

### What happens on group removal

When a user is removed from an IdP group, the next refresh cycle detects the
change and updates the server token. Grants matching that group stop applying —
no re-login needed. The change takes effect within the refresh interval (default
4 hours).

### What happens on deprovisioning

When a user is fully deprovisioned from the IdP (account disabled or deleted),
the userinfo endpoint returns a 401. The server:

1. **Revokes the server token** — no new connections can authenticate with it
2. **Closes all active WebSocket connections** for that user (close code `4003`,
   reason `"Session revoked: access removed"`)

This happens on the next refresh cycle. Transient errors (network timeouts,
server errors) do not trigger revocation — existing groups are preserved until
the next successful refresh.

### Dashboard sign-in length

A dashboard sign-in lasts while it is used: it ends after going unused for
`--dashboard-idle-timeout` (env `SWAMP_DASHBOARD_IDLE_TIMEOUT`, config
`auth.dashboard-idle-timeout`; default `24h`, from `1h` to `30d`) and 30 days
after sign-in at the latest. The cookie survives a browser restart; logout ends
the sign-in. A changed timeout applies to sign-ins made after it. Each browser
signs in separately.

### SSO setup

SSO is configured in your swamp-club organization settings. The IdP group
attribute must be mapped so that group memberships appear in the userinfo
response. See your IdP's documentation for attribute mapping (e.g. Okta group
attribute statements).

## Access Checking

```bash
# Admin explain mode — see why a subject is allowed or denied
swamp access check --subject user:alice --action run --on workflow:@acme/deploy

# Deny by type: `--on behavior:<type>` matches behaviors of that type under any name
swamp access grant create --subject user:alice --deny write --on behavior:command/shell
swamp access check --subject user:alice --action write --on behavior:team-x-probe  # DENY if team-x-probe is command/shell

# User self-service — check your own permissions
swamp access can-i --action run --on workflow:@acme/deploy --server wss://...
```

A local `access check` resolves a concrete behavior, data or workflow name from
the repo (its stored type and tags), as serve does. `--field key=value`
overrides a resolved field to simulate a resource or tag that does not exist
yet. Settings a server is started with, such as `--restricted-model-types`, are
only reflected with `--server`.

A request no grant decides, made by a principal holding `admin` on `access:*`,
is reported as `ALLOW (admin fallback)` naming the admin grant
(`adminFallback: true` in JSON), as serve enforces it.

## Token Management

Swamp has two token families — picking the wrong one is a common mistake.

| &nbsp;        | Collective API token                                    | Server access token                 |
| ------------- | ------------------------------------------------------- | ----------------------------------- |
| **Mint with** | `swamp auth token create`                               | `swamp access token mint`           |
| **Format**    | `swamp_org_<hex>`                                       | `<name>.<secret>`                   |
| **Env var**   | `SWAMP_API_KEY` (or `SWAMP_API_KEY_FILE`)               | `SWAMP_SERVER_TOKEN`                |
| **Scopes**    | `serve:*`, `oauth:manage`, …                            | principal-based (no scopes)         |
| **Used by**   | `swamp serve` → swamp-club (features, OAuth client reg) | Clients → a specific serve instance |

A collective token holding `tokens:mint` can create expiring tokens for its own
collective with `swamp auth token create --ttl 30d` (swamp-club caps the expiry
at 90 days), and revoke the tokens it minted with `swamp auth token revoke`.
`revoke` disables a token and keeps it listed; `swamp auth token delete` removes
it and needs a personal login.

To keep the collective API token out of the process env, put it in a file and
pass `swamp serve --club-api-key-file <path>` (also accepted by
`serve check-config`, forwarded by `serve daemon enable`, and given to a host by
`serve host daemon enable`) or set `SWAMP_API_KEY_FILE=<path>`. Precedence is
`--club-api-key-file`, then `SWAMP_API_KEY_FILE`, then `SWAMP_API_KEY`; setting
both env vars is an error. Serve reads the key at startup for OAuth
registration, username lookup and the club heartbeat, so restart it after
rotating the key; other lookups re-read the file.

Every swamp process needs a swamp-club credential to start, except a
`swamp worker connect` that has none: it waits for the pass serve sends when it
enrolls, signed by a swamp-club key, and starts on that. A daemon enabled with
`serve daemon enable`, `serve host daemon enable` or `worker daemon enable`
reads the enabling user's `auth login` credential and cached proof through
`SWAMP_CONFIG_DIR`. Container or CI deployments without that config dir set
`SWAMP_API_KEY` and `SWAMP_SIGNIN_TOKEN` (the signin token lets the process
start while swamp-club is unreachable).

`SWAMP_SERVER_TOKEN` requires `SWAMP_SERVER_URL` (or `SWAMP_SERVE_URL`) to scope
which server the token applies to. Without a server URL, the token is silently
ignored and the client falls back to stored credentials in
`~/.config/swamp/servers.json`. Precedence for the server URL: `--server` flag >
`--profile` > `SWAMP_SERVE_URL` > `SWAMP_SERVER_URL` > `SWAMP_PROFILE` >
`serverAddress` in `.swamp.yaml`.

### Named profiles

Use a profile when someone works with several servers:

```bash
swamp profile set staging --server wss://staging.example.com:9090
swamp profile set prod --server wss://prod.example.com:9090 --usage-telemetry disabled
export SWAMP_PROFILE=staging          # for the shell
swamp auth server-login               # signs in to staging
swamp --profile prod workflow list    # for one command
swamp profile current                 # each setting in effect, and its source
```

- Run `swamp profile current` first when a command reaches the wrong server.
- `--profile` never sends `SWAMP_SERVER_TOKEN`, `SWAMP_SERVER_TOKEN_FILE` or
  `SWAMP_SERVE_EXTRA_HEADERS` to that profile's server. In CI, pair the token
  variable with `SWAMP_PROFILE` instead.
- Suggest `swamp profile set prod --explicit-only` for production: it refuses
  `SWAMP_PROFILE`, so only `--profile prod` reaches that server.
- `profile set` stores a relative path in full. Quote a path that starts with
  `~` to keep `profiles.yaml` usable on another machine.
- An unknown profile fails; the command never runs locally instead.

If you set `SWAMP_API_KEY` where `SWAMP_SERVER_TOKEN` is expected, serve rejects
every connection with:

```
WebSocket auth rejected … "Invalid token format: expected <name>.<secret>"
```

### Server access token commands

```bash
swamp access token mint <name> --principal user:<id>   # secret stored in control-plane vault
swamp access token reveal <name> --yes                 # retrieve the full credential
swamp access token list
swamp access token revoke <name-or-id>
swamp access token rotate <name-or-id>                 # revoke + mint replacement
```

Two definitions can share a token name, mostly in repositories from older
versions. `access token list` then adds `LOGIN` and `ID` columns (`resolution`
and `definitionId` in `--json`):

- `shadowed`: login with the name reaches another definition. Revoke it by its
  ID; it cannot be rotated.
- `orphaned`: the record has no definition, so it cannot log in or be revoked.
  Token GC deletes it after it expires.

By name, `revoke` takes the one active token, and refuses with the IDs when
several are active. `mint` refuses while a shadowed token of the name is active.

Revoking, rotating or expiring a token also ends WebSocket sessions already open
with it, as does a token record being deleted or becoming unreadable. This is
immediate on the instance that ran the revoke or rotate over its WebSocket.
Otherwise a periodic re-check ends them within about 30s of the instance seeing
the change. A revoke run from the CLI straight against the repo, with no serve
instance involved, is seen at once. An HA peer first pulls the change from the
datastore (`--datastore-poll-interval`, default 30s), so allow up to about a
minute there. The socket closes with code `4003` and a reason naming the cause,
or `4002` on expiry. A CLI run cut off with `4003` stops and prints the reason
rather than reconnecting. On `4002` it tries one reconnect, since the same code
ends a session at the 8-hour cap, where reconnecting works; if the token has
expired that reconnect is refused and the CLI reports the expiry reason.
Rotation keeps sessions opened with the new credential. The SSE health stream
(`/api/v1/health/stream`, readable with any valid token, which sees only the
runs, schedules and webhooks it may read; at most 10 open per token) ends the
same way, with a final `session-ended` event carrying the code and reason. With
audit enabled, each closed session records an `auth.session.terminated` event
whose `detail` is the cause: `revoked`, `rotated`, `expired`, `deleted` or
`invalid` (filter with `swamp audit log --action auth.session.terminated`).

A run followed with `--server` also reconnects when the server goes silent
without closing the connection, as behind a VPN or NAT that dropped it. The CLI
takes up to 45s to notice, then prints `Connection dropped, reconnecting`. The
run keeps going meanwhile, and stays attachable for 120s after it ends; past
that, look it up with `swamp run history`.

A running serve deletes revoked tokens at its next token GC sweep. It deletes
expired tokens once a grace period has passed. Deleted tokens drop out of
`access token list`. The sweep runs every `--token-gc-interval` (default `1h`;
`0` disables it), and the grace period is `--token-gc-grace-period` (default
`1h`; `0` deletes at expiry). In `serve.yaml`, quote duration values such as `0`
(`token-gc-interval: "0"`): YAML reads an unquoted `0` as a number, which serve
rejects. A sweep collects at most 100 tokens, so a large backlog, such as the
first sweep after an upgrade, drains over several sweeps.

### Wiring a token into an external secret store

Use `reveal` to pipe the plaintext directly into a secret store without it
touching a terminal:

```bash
swamp access token reveal <name> --repo-dir /repo -y --json \
  | jq -re .token \
  | <store-command>   # e.g. kubectl create secret generic …
```

To deliver a credential to a shared Swamp vault, first mint or rotate the token.
Then, on the serve host, use `vault put` as the `reveal` pipeline's target. This
keeps the full credential out of terminal output:

```bash
swamp access token reveal <name> --repo-dir /repo -y --json \
  | jq -re .token \
  | swamp vault put <vault> server-token-<name> --yes
```

`reveal --json` outputs `{ "name": "…", "token": "…", "expired": false }`. The
pipeline stores the credential under `server-token-<name>` in the destination
vault. It is a copy: the token secret remains in its control-plane vault.

### Minting for a remote serve

`swamp access token mint` stores the token secret in the `_token-secrets`
control-plane vault, never in a user-configured vault. If the control-plane
vault cannot initialize (for example, expired or wrong datastore credentials),
`access token mint`, `rotate` and `reveal`, and `worker token create`, fail with
that underlying error. Fix the datastore access and rerun; do not create a vault
named `_token-secrets`.

By default the key that encrypts `_token-secrets` is stored in the datastore
beside the secrets, so datastore read access can decrypt every token. To keep
the key elsewhere, generate one yourself (`openssl rand -base64 32`), store it
in a user vault whose storage is outside the datastore, and name it in
`serve.yaml`:

```yaml
version: 2
token-secrets:
  vault: prod-secrets
  key: swamp-token-secrets-key
```

Check it with `swamp serve check-config` (it checks the key is usable, not that
it matches a control plane already moved to another key). Then restart all serve
instances together: the first start re-encrypts the existing secrets and removes
the stored key. Local token commands refuse to run until serve has done this,
and afterwards refuse without the block or with a different key. Put the same
block in `.swamp/serve.yaml` on every host that runs the token commands locally,
and rotate tokens minted before the change: older datastore backups still hold
the old key.

To mint for a running serve, go through it with `--server` (admin only):

```bash
swamp access token mint <name> --principal user:<id> --server wss://swamp.example.com
```

The serve accepts the token at once — no restart. Prefer this over minting in a
separate process on the serve host (e.g. `kubectl exec`): with a remote
datastore, a running serve does not pull out-of-process token definitions, so
the token fails until serve restarts.

The mint output does not include the credential. Reveal it through the same
serve (admin only; answered by the leader and audited):

```bash
swamp access token reveal <name> --yes --server wss://swamp.example.com
```

A login token (`oauth-…`, minted by an OAuth or device login) is not revealable
through serve, even by an admin (`token_not_revealable`); revoke it instead.

`swamp worker token create <name> --duration <d> --server <url>` also stores the
secret in `_token-secrets` unless `--vault <name>` names another vault on the
server. `--vault` is for operators and provisioning outside workflows to read
the secret: its key (`worker-token-<name>`) stays reserved, so a dispatched step
cannot read it and a workflow cannot deliver a successor token to a worker.

`--label key=value` on `worker token create` binds labels every enrolled worker
carries. `--reserved-worker-labels` on serve (`reserved-worker-labels:` in
serve.yaml, `SWAMP_RESERVED_WORKER_LABELS`) names keys only a token can supply.
Together they stop a leaked token from enrolling into another fleet. See
[remote execution](../workflow/references/remote-execution.md#containing-a-leaked-token).

## OAuth Login

```bash
# Device grant flow via swamp-club
swamp auth server-login --server wss://swamp.example.com
```

## Remote-Only Mode

Disable local (loopback) execution so every user step must be dispatched to a
remote worker. Steps without placement (`target`, `labels`, or `platform`) fail
immediately instead of running on the orchestrator.

| Flag / env var      | Default | Description                         |
| ------------------- | ------- | ----------------------------------- |
| `--remote-only`     | `false` | Require placement on all user steps |
| `SWAMP_REMOTE_ONLY` | `false` | Env var equivalent                  |

Also settable as `remote-only: true` in the serve config YAML. See the
[remote-execution guide](../workflow/references/remote-execution.md#remote-only-mode)
for the error message, the fix, and the control-plane exemption.

### Alerting when no worker can take a step

`/ready` stays 200 on a remote-only serve with no workers, because workers
connect through the same listener a load balancer routes by `/ready`. To monitor
worker capacity:

- Admin health (`/api/v1/health`) carries a `workers` component, unhealthy and
  `degraded` when fewer workers than required can take a step (1 under
  `--remote-only`, or `--min-workers`).
- Set `--min-workers <n>` (`SWAMP_MIN_WORKERS`, `min-workers:` in YAML;
  reloadable) to serve the unauthenticated `GET /ready/workers`: 503
  `too_few_workers` below the minimum, else 200. Point monitors and updater
  gates at it — never a load balancer, which must keep using `/ready`.

## Heap Pressure

Serve frees an extension version a reload replaced once no run uses it. An
extension can still keep its own old versions, for example with a `setInterval`
at the top level that is never cleared. A serve that reloads one often then runs
out of heap and crashes without a drain.

- Serve logs a warning from 75% of the heap limit. Admin health
  (`/api/v1/health`) turns `degraded` with an unhealthy `heap` component, and
  its `memory` block gives `liveHeapBytes`, `heapLimitBytes` and
  `replacedBundleVersions` to alert on. `/ready` does not change.
- Look for an extension that starts a timer or listener as it loads, and start
  it in the method that needs it instead, clearing it there.
- To free the memory meanwhile, restart serve, or set
  `--restart-on-heap-pressure` (`SWAMP_RESTART_ON_HEAP_PRESSURE`,
  `restart-on-heap-pressure: true` in YAML; reloadable). At 85% serve then
  drains, hands its runs over and exits 75; nodes of a team take turns.
- Set it only where a supervisor restarts serve (`swamp serve daemon`, systemd,
  Kubernetes). Anywhere else serve stays stopped.
- The heap limit has no setting. In a container it is about half the memory
  limit, so raise that.

## Auto-Resume

Serve resumes a suspended run by itself once every approval gate on it is
decided and every `wait_for_signal` step on it has an outcome.

| Flag / env var                  | Default | Description                                          |
| ------------------------------- | ------- | ---------------------------------------------------- |
| `--auto-resume`                 | `false` | Auto-resume workflows that declare no inputs         |
| `SWAMP_AUTO_RESUME`             | `false` | Env var equivalent (serve.yaml: `auto-resume: true`) |
| `--continuation-sweep-interval` | `30s`   | How often serve looks for runs to resume; `0` = off  |
| `--max-signal-wait-timeout`     | `1y`    | Longest `wait_for_signal` timeout this server allows |

A workflow's own `autoResume: true | false` always wins. A workflow that
declares inputs is never covered by the server flag and must set
`autoResume: true` itself, since it may need resume-time `--input`. The approve
response reports `autoResumed: true` when serve resumed the run. When a nested
workflow's run finishes through serve, serve also resumes the parent waiting on
it, under the parent's own policy, if the approver may approve the parent.
Cancelling or rejecting a parent through serve cancels its suspended nested runs
under the caller's grant on the parent; the reply names them only to a caller
who may read their workflow.

The instance that takes the approval or signal that settles a run resumes it at
once. A sweep at boot and every `--continuation-sweep-interval` (env
`SWAMP_CONTINUATION_SWEEP_INTERVAL`) retries a launch that was lost and picks up
runs signalled by a local command. Things to know:

- A local `workflow approve` is picked up by the sweep on a filesystem
  datastore. On S3 or GCS serve does not see it until it restarts: approve with
  `--server`, or resume manually.
- A run with both gates and signal waits is resumed by the sweep, not at once,
  when an approval is what settles it.
- A `signal` or `approve` grant releases the rest of the run. Nothing else is
  authorized at the resume, and no inputs can be supplied.
- A run with a wait still open is not resumed. A wait past its deadline is
  settled as timed out by the sweep and the run resumed, so the step fails with
  `wait_timeout` and its `failed` dependents run with no client action. This
  follows the auto-resume policy, needs the sweep to be running, and reads the
  server's own clock: keep serve hosts' clocks in sync. An approval gate past
  its timeout is not failed this way.
- `--max-signal-wait-timeout` (env `SWAMP_MAX_SIGNAL_WAIT_TIMEOUT`, e.g. `7d`)
  fails a step that asks for a longer wait when it would start waiting. Local
  runs and `workflow validate` do not apply it; waits already open keep their
  deadline.
- A parent waiting on a nested run is not resumed either, except right after its
  child was continued by a caller who may `signal` (or `approve`) the parent. A
  parent whose child the sweep continued, or timed out, stays suspended; serve
  logs the `swamp workflow resume` command for it.
- A run reset by `swamp workflow recover` is never resumed by serve, with no
  event: run `swamp workflow resume` as recover says. A run recovered before the
  upgrade is not protected this way.
- On a filesystem or v3 datastore where serve continues runs automatically, a
  planned restart parks each run between steps (reason `server_restart`, nothing
  `unknown`): no new step starts, running steps finish within
  `--shutdown-drain-timeout`, and the next process continues the run under the
  same id once the old one has exited, unless `autoContinue: false`. A
  `--server` client streaming it reattaches and sees it finish.
- A run a restart, crash or dead peer interrupted is continued by serve itself
  when every cut-off step has a guard and the workflow does not set
  `autoContinue: false` (audit `workflow.auto_continue`). Otherwise it stays
  `interrupted`: the boot log and `workflow.auto_continue_refused` name the
  reason and step, and `swamp workflow recover --server <url>` decides it (needs
  `run` on the workflow; without `--server` it cannot reach a v3 datastore while
  serve runs). A continued webhook run does not count against its route's
  `maxConcurrentRuns`; a continued cron run makes the next fire of its workflow
  skip as an overlap, also after a `serve reload`. A run waiting on an open
  nested run, or whose record was still syncing, is judged again on each
  `--continuation-sweep-interval`. A run someone cancelled is never continued,
  even if serve crashed before the cancel took effect (`cancel_requested`).
  `swamp workflow recover` refuses while a serve with a current heartbeat is
  continuing the same run, and takes over any other holder's claim once it is
  older than five minutes.
- A run that cannot be resumed stays suspended; the audit log has one
  `workflow.auto_resume_skipped` or `workflow.auto_resume_failed` event with the
  reason (`global_cap`, ...). A run whose auto-resume policy is off is left
  alone with no event. A resume that starts and fails is retried with a backoff
  from 30s up to 15m; fix the cause and run `swamp workflow resume` to skip the
  wait. `held_by_local_command` means a local `workflow resume` died before it
  started the run: resume it manually.
- Several serve instances on one datastore resume a run once. On S3 or GCS,
  upgrade every host before relying on the sweep, and expect a run whose
  instance died to wait until an instance restarts.
- On a synced datastore serve resumes a run by itself only if its copy of the
  run record matches the remote one, so a run a peer cancelled is not resumed
  from an old copy. A datastore extension without `fetchContent`
  (`@swamp/s3-datastore` and `@swamp/gcs-datastore` before `2026.10.07.1`)
  cannot be compared: the sweep then runs once at boot (serve logs this), and a
  lost launch or a locally signalled run waits for a restart or a manual resume.
  `run_record_unreadable` in the audit log means the remote could not be read.
- `swamp workflow resume` is refused while a live serve instance is resuming the
  same run. Treat that as already handled. On a filesystem datastore the refusal
  is `is not suspended` instead.
- The first boot after upgrading resumes runs that were already settled and left
  suspended. Set `autoResume: false` on a workflow to keep its runs manual.

## When to Use What

| Scenario                           | Approach                        |
| ---------------------------------- | ------------------------------- |
| A few grants for a small team      | CLI commands                    |
| Policy for a production deployment | `grants/` directory files       |
| Team on swamp-club                 | `--auth-mode oauth`             |
| Air-gapped or no swamp-club        | `--auth-mode token`             |
| Limit which vaults a bot can read  | `allow read vault:<name>`       |
| An existing serve.yaml to edit     | `check-config --upgrade`        |
| See several serves from one place  | [federation.md](federation.md)  |
| Several workspaces at one address  | [host.md](host.md)              |
| Start runs from a queue or topic   | [Event Sources](#event-sources) |
