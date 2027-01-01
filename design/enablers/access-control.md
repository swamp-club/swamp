---
audience: operator, maintainer
enables: [serve]
last-verified: 2026-11-07 @ 47eafaa7
---

# Access Control

Serve checks every request against an in-memory policy built from grant and
group data. Each check asks: "may this principal perform this action on this
resource?"

The check happens in serve handlers, not the domain layer
(`authorizeOrReject` in `src/serve/handlers/shared.ts`). The domain provides the
decision service and only serve handlers call it. A local `swamp` invocation (no
`--server`) is never subject to grants.

## Principals

A principal is the identity a request or run acts as. There are three kinds:

| Kind      | Format           | Source                                              |
| --------- | ---------------- | --------------------------------------------------- |
| `user`    | `user:<id>`      | OAuth sub claim, or the username on a server token  |
| `worker`  | `worker:<id>`    | Worker enrollment via the `rpc.enroll` frame        |
| `service` | `service:<id>`   | Built in: serve itself, for runs no client started |

Minting a server token rejects any other kind and names the valid ones. A stored
token whose principal does not parse (minted before that check, or hand-edited)
is refused at authentication with `401 invalid-principal`.

### Service principals

Serve starts some runs with no client behind them. Those runs act as a built-in
service principal, recorded as the run's `initiatedBy`:

| Principal                | Runs                                                           |
| ------------------------ | -------------------------------------------------------------- |
| `service:scheduler`      | Cron fires, and fires replayed at boot                         |
| `service:webhook`        | Verified webhook deliveries                                    |
| `service:signal-trigger` | Signals that start a run through a workflow's `trigger.signal` |
| `service:event-source`   | None itself: it sends an event source's events as signals      |

Service principals exist only in-process. Every token mint path (local CLI,
`access.token.mint`, the `swamp/server-token` behavior) refuses a service
principal, and a stored token naming one is refused at authentication with
`401 invalid-principal`, so no caller can act as the scheduler or the webhook
receiver. `--admins` rejects a service principal. A grant or group can still
name one explicitly; do not give it `admin`, since every scheduled or webhook
run would then act with it.

Each run is authorized when it starts executing, so a queued or replayed run is
checked against the current policy (`src/serve/trigger_authorizer.ts`). The
authorizer resolves the configured workflow once and decides on its canonical
name and tags, and the run executes that same workflow. A workflow that does not
resolve is decided on the configured value and fails in execution as before.

Implementation: `src/domain/access/service_principal.ts`.

The principal is resolved once per connection and attached to every request on
that WebSocket. In `none` auth mode there is no principal and no authorization.

Implementation: `src/domain/access/principal.ts`.

### A checked initiator

A run's `initiatedBy` says who started it, and only for a run serve starts is it
serve's own finding. A method learns the difference from
`context.initiatorChecked`, which is present when a request with a user's own
token, one that no app or agent acts through, started exactly this run. `checkedInitiator` in
`src/serve/handlers/shared.ts` decides it, for the four calls that start a
workflow or method run for a client. It is absent for:

- a service or worker principal, and auth mode none;
- a ceilinged caller: an integration, a delegation or an agent acts for the
  person and is not the person;
- a request serve sends for someone, which `dispatchServeRequest` marks. `/mcp`
  takes a person's own token too, so the ceiling alone does not tell;
- a run tagged `swamp.app`. An app uses its viewer's session, and the dashboard's
  broker sets the tag over the app's own value;
- a CLI that another run started, when it sends that run's `lockHolderTokens`. It
  has none to send when the run holds no lock;
- `lastEvaluated`, whose arguments another person may have evaluated.

It does not travel. A nested workflow, a `runModel` or `asCaller` run, and a
method on a worker go without it, and so does every resumed run: a resume runs
the workflow as it is by then, so a step edited in between would run as checked.
Nothing is stored on the run, so there is nothing to forge in a forwarded record.
`InitiatorCheck` is a class, and `buildMethodContext` takes an instance only, so
data shaped like one never counts.

It proves the token, not the person. Whoever may mint tokens can mint one for any
user, and an app that is handed one looks like that user, since its runs carry no
`swamp.app`. Such a token reads `direct:token`, which a method may refuse. Serve
does not refuse it: with auth mode token, everybody may have a minted one.

It trusts installed extensions, which can build a context themselves, and it is
checked once: revoking the token during the run does not take it away.

### A linked initiator

`context.initiatorLinked` is present when an integration started exactly this run
under a delegation that stands. It names the integration, the delegation and when
the person consented, and nothing the app claims of them, such as a chat name.
`linkedInitiator`, beside `checkedInitiator`, decides it for the same four calls.

It is a field of its own because it proves less: that the person linked the app,
not that they clicked. A compromised app can act for everyone linked to it, so a
method has to accept an app on purpose. A method that reads `initiatorChecked`
alone never accepts one, and a run never has both.

It repeats every exclusion of `checkedInitiator` and is absent, too, when:

- the delegation has an `oauth` part. An MCP sign-in is a delegation with an
  integration client as well, but an AI app acts there. Its token is good only at
  `/mcp`, whose requests are marked; the record is asked all the same;
- the directory cannot show the record, or shows another app or person on it.

It travels no further than `initiatorChecked` does. An app can therefore start a
workflow that nests another, which then sees neither field, so a method that must
keep apps out asks for `initiatorChecked` and does not refuse `initiatorLinked`.

It is checked once. An end recorded on another node counts here when this node
next reads the datastore, and one made on swamp-club when the leader next asks,
which it cannot during an outage there.

### Server-token authentication

Server tokens use the `<name>.<secret>` format. To authenticate an HTTP or
WebSocket request, serve resolves only a `swamp/server-token` definition and
reads its `token-main` lifecycle resource and vault secret. It applies the same
lifecycle check and timing-safe comparison as the behavior's `redeem` method,
but read-only: it does not write `lastUsedAt`, run a method, or create a
behavior run. Calling `redeem` directly still updates usage.

The record also names the secret it was minted with, as a SHA-256
`secretFingerprint`. A credential that matches the vault secret but not that
fingerprint is rejected: the record, and so the principal, belongs to a
different mint of the name (swamp-club#2482). See "Tokens" in
`design/primitives/serve.md`.

Implementation: `src/serve/token_auth.ts`,
`src/domain/models/access/server_token_model.ts`.

### Clients

A token records a client, written `<kind>:<id>`, separate from its principal.
"Client" here is not the OAuth client serve registers at swamp-club, nor
swamp-lib's `SwampClient`.

- The **kind** says what serve treats differently. `direct` applies no ceiling.
  `integration` is an app an admin registers, whose rights are the person's
  grants intersected with its ceiling (see
  [Integrations and ceilings](#integrations-and-ceilings)). Only a delegated
  access token carries one (see [Delegations](#delegations)).
- The **id** says which one. Serve's behavior may depend on a client's kind. An
  integration ID is used only as the key to that integration's own record: no code
  compares it with a particular value or treats one ID differently from another.
  A grant condition an operator writes may read it.

| How the token is issued                 | Client             |
| --------------------------------------- | ------------------ |
| `swamp auth login --server`             | `direct:cli`       |
| Dashboard login                         | `direct:dashboard` |
| `swamp access token mint`, or `mint`    | `direct:token`     |
| A link's delegated access token         | `integration:<id>` |

Serve writes the client when it issues the token and only reads it afterwards:
it is not a `mint` argument, nothing in a sign-in request can choose it, and
rotation keeps it. Authentication parses it strictly and refuses a malformed
value with `401 invalid-client`. The stored field stays a loose string, because
listing and GC skip a record that fails to parse and a bad value must not hide a
token from revocation. A token issued before clients has none and reads as
direct with no id. A dashboard session started from a pasted token keeps that
token's client.

The client labels how a token was issued, not what presents it: a copied
`direct:cli` token still reads `direct:cli`, so a `direct` id is not a security
boundary. So a refusal on `client` stops tokens issued to that integration. It
does not stop the app, or the person: they can still act through the CLI, or hand
an app a minted token that reads `direct:token`. To stop the action, deny the
person. Grant conditions read the client (see
[Condition evaluation](#condition-evaluation)). Runs and audit events record it;
see "Actor identity" in `design/enablers/serve-audit.md` and "Run records: the
threat model" below.

Implementation: `src/domain/access/client.ts`.

## Integrations and ceilings

An integration is an app an admin registers with `swamp access integration`. A
token whose client is `integration:<id>` is limited by that integration's ceiling
on every decision, inside `GrantBasedAccessDecisionService`, so handlers change
nothing. Effective rights are the person's grants intersected with the ceiling. A
ceiling can narrow rights and never adds any. An unknown or revoked integration,
or a client that does not parse, is refused.

An integration client acts only under a delegation, a person's consented link to
that integration (see [Delegations](#delegations)). A request with an integration
client and no delegation is refused, so a site that drops the delegation fails
closed. `swamp access check --client integration:<id>` is the one exception: it
explains the integration's own ceiling, through a decision-service option serve
never sets.

Serve reports the integrations it hosts to swamp-club, by id, state and dates
only; see "Operator gate" in [serve](../primitives/serve.md).

A refusal is an explicit deny, named `builtin:integration-ceiling`,
`builtin:integration-unknown` or `builtin:integration-revoked`, never a null. Sites
that fall back to an admin check on a null would otherwise let an admin person
through. The audit event names the principal, the client and that grant.

### The ceiling

```json
{
  "version": 1,
  "ceiling": [
    { "actions": ["approve", "read", "run"], "resource": "workflow:@acme/deploy" }
  ]
}
```

- **Resources:** `workflow:`, `workspace:`, `data:` and behavior selectors, with
  a wildcard only at the end. A behavior entry may be written `behavior:` or
  `model:` and is stored, compared and digested as `model:`. Registering or
  changing a ceiling refuses `vault:` and `access:`. An entry reaches only its
  own kind: `workflow:*` never covers a workspace, data or a behavior.
- **Patterns match names, as written.** A `data:` pattern matches a data item's
  owner name, as a `data:` grant does: the behavior's name, or the workflow's for
  workflow-scope data. A behavior pattern matches the behavior's name only, never
  its type, unlike a grant: `model:@acme/*` covers behaviors named `@acme/...`,
  not instances of an `@acme` type. Patterns are never normalized, so the digest
  is the bytes as written. A ceiling has no conditions and no `methods`.
- **Actions:** only `run`, `read`, `approve` and `signal`. A `workspace:` or
  `data:` entry allows only `read`, a behavior entry only `read` and `run`.
  `write`, `tag` and `admin` are refused: a `write` ceiling could create a
  schedule, a workspace or data that outlives the integration. Adding an action
  later is safe, and removing one is not.
- **swamp-club parses ceilings too.** An app that asks to link with an entry
  swamp-club does not accept is refused (`unsupported_ceiling`), and no
  delegation carries it. swamp-club accepts `data:` and behavior entries from
  swamp-club#5431, and `workspace:` entries from swamp-club#4879.
- **Canonical form:** order and duplicates carry no meaning. Actions are sorted and
  deduped, entries with one resource merge, and entries sort by resource, serialized
  as RFC 8785 JSON. The **ceiling digest** is `sha256:` and the lowercase hex of
  those bytes. swamp-club computes the same one, from the same rules, for what a
  person consents to.
- **A digest only shows a change.** `ceilingWithin(consented, current)` says whether
  a ceiling widened, so a delegation needs a copy of the ceiling a person agreed to.

Implementation: `src/domain/access/ceiling.ts`.

### Actions match literally

A request through an integration needs two things: the ceiling names that exact
action on that workflow, and the person would be allowed it without the integration.

| Person holds    | Ceiling names | Result                                     |
| --------------- | ------------- | ------------------------------------------ |
| `run`           | `run`         | Run is allowed, and approve is refused     |
| `run`           | `approve`     | Approve is allowed, through the person's implied right, unless `--approve-requires-explicit-grant` is on |
| `approve`       | `run`         | Both are refused                           |
| A deny on `run` | `approve`     | Approve is refused                         |

Implications that grants have, such as `run` implying `approve`, never apply to a
ceiling itself, so a ceiling allowing only `run` does not allow approving a gate.

**Admin rights are not available.** Rights a person has only because they are an
admin never pass, since the admin check is decided on `access:*`, which no ceiling
covers. Only their explicit grants on what the ceiling names count. A restricted command needs
that admin check, so `--restricted-commands` keeps a command from every integration
token, even for an admin person.

### What each action allows

| Action    | Allows, on a workflow the ceiling names                                                                                                                        |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`     | Start a run, resume one (including from a job), attach to one, and cancel any run of it; save an evaluation when `read` also allows the evaluate               |
| `read`    | The definition, search, run history and logs, approvals, waits, triggers, schedules, schema, validate, an unsaved evaluate, and that workflow's health entries |
| `approve` | Approve or reject a gate                                                                                                                                       |
| `signal`  | Deliver a signal to a wait, or by key start a run of a workflow that declares `trigger.signal`                                                                 |

**`run` includes cancel.** It reaches any run of the workflow, including another
person's or a scheduled one, and there is no separate action to narrow this.
Cancelling a parent also cancels its suspended children, on workflows the ceiling
does not name. To keep cancel away from integration tokens, list `workflow.cancel`
in `--restricted-commands`.

`read` on a workflow does not reach a run's data: that needs a `data:` entry. On
a workspace the ceiling names, `read` allows `workspace.get` and lets
`workspace.list` name it; the list names nothing the caller could not get.

| Entry                | Allows, where the person's grants also allow it                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read` on `data:`    | Every read decided as data: `data.get` (contents, any version), `data.versions`, `data.list`, `data.search`, `data.query`, reports, data references in run inputs and evaluate, and, beside `read` on the behavior, an output's contents and logs (`model.output.data`, `model.output.logs`) |
| `read` on a behavior | `model.get`, `model.search`, method descriptions, validate, evaluate, `model.output.get` and `search`, method history and its logs, usage, and behavior type lookups     |
| `run` on a behavior  | `model.method.run` on an existing behavior, any method: a ceiling names no method, so it cannot narrow this. Never direct type execution                                   |

A `data:` entry never reaches a vault. A vault request is decided on
`vault:<name>` as well as on `data:vault` and `data:<name>`, no ceiling can name a
vault, and that refusal is a deny, so it wins over the data allow. Evaluate and a run
still resolve the data references a stored definition makes, as its author wrote
them, so a behavior entry without a `data:` entry can surface data that way. A
behavior `run` implies no read, and neither entry reaches `model.create`, `model.edit`,
`model.delete`, a control-plane record (decided as `admin`) or a restricted
behavior type. A run started through a behavior entry uses the vaults its
definition names, as any run does (see below), but its inputs may not: a
`vault.get(...)` in `model.method.run` inputs is refused for an integration or
delegated caller. A definition that builds a vault reference from its inputs
(`vault.get(inputs.vault, inputs.key)`) still hands the choice of secret to anyone
who may run it, integration or not; write definitions that name their secrets.

An integration or delegated caller's run is refused when it names a type or a
definition (`typeArg`, `definitionName`), even when the run would save nothing:
a ceiling names behaviors, never types, so it cannot vouch for the type. A run
that would save its definition needs `write` as well (see
[Actions](#actions)), which no ceiling allows.

### Transports

| Transport                                       | An integration token                                                         |
| ----------------------------------------------- | ---------------------------------------------------------------------------- |
| WebSocket requests                              | Decided on every request. A rule test walks every request type               |
| HTTP read route, action route, cancel, signal   | Decided as the WebSocket is                                                  |
| Admin routes (cluster, config, `/internal/runs`) | Refused, since they need admin                                               |
| `/api/v1/health`                                | Answers any valid token, even with an empty ceiling, showing only what it may read |
| Datastore API, commit feed (`commits.*`)        | Refused and audited: they replicate the repository                           |
| Dashboard session exchange                      | Refused and audited                                                          |

`swamp access check --client integration:<id>` judges a request against the
registered ceiling as serve would, so an unregistered ID reads as refused.

### What a ceiling cannot reach

A ceiling applies where a run starts. Once it has, the run behaves as any run does:
see [Workflow execution context](#workflow-execution-context). A ceiling allowing
`run` should name specific workflows.

- **Steps and child runs** have no ceiling, so a nested workflow runs even if the
  ceiling does not name it. `--steps-require-explicit-grant` judges steps
  against the principal's grants, not its integration ceiling.
- **Vault use during a run** has no ceiling, in line with the rule that client
  conditions never narrow a run. That includes an admin person's reach to reserved
  vaults, if a stored workflow asks for one. Workflow run inputs stay inert, and a
  `vault.get(...)` in behavior run inputs is refused, so an integration token
  cannot name a secret through them.
- **A run already started carries on** after its integration is narrowed or revoked,
  including one suspended at a gate. Resuming one by request needs `run` under the
  caller's own ceiling, so someone else can still resume it, held to their own
  vault access and without adding inputs (see [Run-time rule](#run-time-rule)).
  An automatic resume after a gate needs the deciding token's ceiling to cover
  the parent; otherwise it waits for someone to resume it.

### The record

An integration is a `swamp/integration` control-plane record, in data
`integration-main`, holding its ID, name, credential hash, ceiling and state. It is
a record type of its own rather than a grant row, because a grant with a new
subject kind stops an older serve loading any policy.

- **The ID is final.** Revoking cannot be undone and the ID stays reserved, because
  tokens issued to it would otherwise come back to life. Listing keeps showing it,
  and `model delete`, `data delete` and `data rename` refuse its record. There is no clean-up path
  yet.
- **One record per ID.** The record's definition ID is derived from the integration
  ID, because nothing in storage can refuse a create and a second record would make
  every node refuse the ID. A first register takes that record's model lock before
  it checks the ID is free, in the CLI and in serve's behavior run alike, then pulls
  and checks again under the lock, so overlapping registers serialize and the second
  is refused. Two copies that disagree on the credential hash are refused like copies
  that disagree on the ceiling.
- **Revoked is final.** Register, ceiling changes and revoke each take the record's
  lock and read it fresh, so a register can no longer bring back a revoked ID.
- **The credential** is `swi1.<id>.<64 hex>`, generated by the CLI and shown once at
  registration. Serve and the repository only ever see its SHA-256 hash: a long
  random secret has nothing to guess, so it needs no slow hash. Serve checks it, in
  constant time against the directory's record, on every delegation route. It cannot
  be rotated.
- **`--require-email-match`** makes swamp-club let only the account whose email the
  app names approve a link. Without it, a mismatch is shown on the consent page as a
  warning. An older CLI changing the ceiling rewrites the record without the flag, so
  upgrade the CLI first.
- **Audit:** a registration, ceiling change or revoke through serve is a behavior
  run, audited with the principal, client, state and ceiling digests, never the hash.
- **On a follower** every command is forwarded to the leader, including `list` and
  `show`, so an operator does not read a copy behind a revoke they just made.

### Changes apply without a grant reload

Serve keeps integrations in `IntegrationDirectory`, apart from the policy snapshot,
so `--grant-reload manual` does not hold them and reloading them never publishes held
grant changes. Each decision reads it live.

| Where                                   | A revoke or narrowing applies                                    |
| --------------------------------------- | ---------------------------------------------------------------- |
| The node that took the command          | Before it replies                                                |
| A write forwarded by a follower         | At once, because the leader decides                              |
| A follower's own reads | When its commit feed applies the change. It refuses reads once its copy goes stale |
| A peer on a v2 datastore                | Within `--datastore-poll-interval`, 30 s by default              |
| A local CLI write with no `--server` on a v2 datastore | Within the same interval                          |

- **With the leader gone** and storage reachable, a follower keeps answering reads,
  and no revoke can land meanwhile, because writes need a leader.
- **A request past its check** finishes. Approving or rejecting decides again inside
  the run's claim, so it sees the change.
- **Open sessions:** on each node, revoking or narrowing closes that integration's
  WebSocket and stream sessions with code 4003, and audits it. Widening closes
  nothing. A closed session leaves its runs running.
- **It fails closed.** Until a load has read every record, every integration is
  refused, and only integration tokens feel that: grants and direct tokens are
  untouched, and serve still starts. A record that names itself but cannot be read,
  a ceiling version this build cannot read, or copies of a record that disagree
  refuse that integration. A token for an integration registered a moment ago is
  refused until the record arrives.

### Upgrade first

Upgrade every instance before registering an integration, or before giving one a
ceiling that names a workspace: an older node cannot parse that ceiling and
refuses every request from the integration.

- **An older node ignores these records** when it loads its policy, so it still
  starts. It does not know the type is a control-plane record, though, so on that
  node anyone with `data` or `model` read can see the name, ceiling and hash, and a
  member with write could forge a record a newer node would honour.
- **An older node can't authenticate a delegated token at all:** it splits
  `swda1.<id>.<secret>` at the first dot, looks up a server token named `swda1`, and
  refuses. No server token may take that name, or `swdr1`, `swdx1` or `swi1`. Links
  are refused while any live node lacks support (see
  [The team check](#the-team-check)).

Implementation: `src/domain/access/integration_directory.ts`,
`src/domain/models/access/integration_model.ts`,
`src/domain/access/integration_credential.ts`, `src/cli/commands/access_integration.ts`.
Guards: `integration/serve_integration_ceiling_rules_test.ts` walks every request
type, and `integration/serve_client_rules_test.ts` pins who reads an integration ID.

## Delegations

A delegation is a person's link to an integration: the app acts as that person,
within what they consented to. The app proves which person it means only by its own
claim (a chat platform's user, for instance) and by the person approving on
swamp-club, so a compromised app can act for everyone linked to it, within each
link's ceiling.

### The link

Every route takes the integration's credential as a bearer token, and the leader
decides; a follower checks the credential against its own directory, then forwards
the request unread.

1. **Start**, `POST /api/v1/delegations/links`, with the external identity (platform,
   team, user, display name, workspace, and the email when the integration requires
   a match) and the ceiling the app asks for, which must sit within the
   integration's live ceiling. Serve asks swamp-club's capabilities route, then
   starts the link there, and answers a `pendingId`, a `swdx1.` redeem secret, the
   consent URL to show the person, and how long and how often to poll. A second
   start for the same person replaces the pending one. An app asks for every action
   it needs on each link: a new consent replaces the old one (see
   [Consenting again](#consenting-again)). A start swamp-club won't take answers
   `409 links_require_plan` when its collective has no active trial or paid plan,
   with swamp-club's message cleaned for display; `409 links_not_enabled` when
   swamp-club has no link routes for it; `409 links_require_collective_client`,
   logged as a warning, when swamp-club answers `403 client_not_collective`, since
   links need a client a collective owns and only a serve set up with a collective
   API key registers one; and `502 club_unavailable` when swamp-club can't be
   reached or refuses serve's client any other way. Serve stores nothing for any of
   them and the app's client does not retry them.
2. **Consent** happens on swamp-club. The leader polls it at swamp-club's interval,
   backing off to a minute on errors. On approval it checks the digest swamp-club
   bound the consent to, runs the same admission check as a sign-in, writes the
   person with the record (swamp-club returns them only until the link is
   recorded), and reports the link. A lost acknowledgement is retried, and
   swamp-club answers the same link. A refusal is reported with a reason.
3. **Redeem**, `POST /api/v1/delegations/redeem`, with the `pendingId` and redeem
   secret, answers pending, refused (with its reason) or the tokens, once: issuing is
   a locked change from consented to issued, so racing redeems get one set and the
   rest `already_redeemed`.
4. **Refresh**, `POST /api/v1/delegations/refresh`, mints a new access token and
   keeps the refresh token. A wrong refresh token is refused with a reason and ends
   nothing. A refused refresh answers `401 invalid_grant` with `reason`: `mismatch`,
   `unknown`, `not_issued`, `not_admitted`, `ended`, `expired`, `superseded`,
   `unreadable`, `suspended` or `links_unavailable`; `not_admitted`, `suspended` and
   `links_unavailable` are denials the link recovers from.
5. **End**, `POST /api/v1/delegations/end`, with either token.

Pending links live in the datastore, so a restart or a new leader carries them on.
An approved link serve never reports, swamp-club expires after an hour; a consented
link the app never redeems, serve ends after an hour.

### Tokens

| Token          | Form                     | Life                                  |
| -------------- | ------------------------ | ------------------------------------- |
| Access         | `swda1.<delegation>.<hex>` | 1 hour, capped at the delegation's end |
| Refresh        | `swdr1.<delegation>.<hex>` | Until the delegation ends             |
| Redeem secret  | `swdx1.<delegation>.<hex>` | Until redeemed                        |

Each secret is 256 random bits. Only SHA-256 hashes are stored, compared in constant
time. A delegation lasts 30 days from its latest consent; only a fresh consent on
swamp-club restarts that, and the person links again after it. The current access token and the two before it each work until
they expire, so a follower whose copy is behind still answers and copies of an app
that refresh at once each keep a working token. A node on an older build reads only
the newest two. Links and redeem need every live node to advertise
`delegation-links-3`, and refresh `delegation-links-2`; if one does not, they answer
`team_not_ready` and nothing changes.

A link's refresh token does not rotate; an MCP client's sign-in follows its own
rule (see [OAuth for MCP clients](#oauth-for-mcp-clients)). Every refresh already needs the integration's
credential, so rotation adds little against a stolen refresh token, while rotation
with reuse detection ends a link whenever two copies of an app refresh at once or a
reply is lost, and forces every app to lock around refresh. Serve gives up
detecting a reused refresh token; the pre-pilot security review weighs that.

Tokens appear only in the redeem and refresh responses, sent `no-store`, never in
logs, audit events, `--json` output or records;
`integration/delegation_secret_leak_rules_test.ts` scans for them.

### Effective rights

A delegated access token authenticates as the person (`user:<swamp-club sub>`) with
the integration's client and the delegation's ID. Rights are the person's grants,
intersected with the integration's live ceiling, intersected with the ceiling the
person consented to, all inside `GrantBasedAccessDecisionService`. The refusals are
`builtin:delegation-required` (an integration client with no delegation, or a
delegation without one), `builtin:delegation-ended` and
`builtin:delegation-ceiling`. A refusal by the consented ceiling alone, where grants
would allow it, answers `consent_required` (WebSocket error code, or HTTP 403 with
that code), so the app can ask the person to link again. A refused signal still
reads as no wait at all.

A delegation stands while it is issued, inside its life, not superseded and its
ceiling readable. The newest consent for one person through one integration
supersedes every older one, whatever its own state, so ending the newest never
brings an older one back. The person's collectives and groups are those swamp-club
last reported, at consent and then by the people read.

### Changes apply without a grant reload

`DelegationDirectory` holds delegations apart from the policy, fails closed until
it has read every record, and lets an ended copy win. Delegation writes have their
own commit effect and poller, so a refresh never reloads the policy. When a
delegation stops standing, every node closes its WebSocket and stream sessions with
code 4003; each delegated socket also closes when its access token expires. Token
session revalidation checks a delegation's sessions against the directory, never a
server-token record.

### Runs

A run started with a delegated token records `delegation:<id>` as its token
binding. A newer node checks the delegation on every vault use, so rotating tokens
does not cut a run off; an older node looks up a server token by that name, finds
none, and refuses. Any resume of the run (a gate decision, the sweep, a boot, the
app) is refused before a step runs once the delegation stops standing. A run
already executing carries on. A delegated token can't write a workflow, so it can't
create a trigger or schedule.

### The record

A delegation is a `swamp/delegation` control-plane record, in data
`delegation-main`. Its model has no methods: serve's link service writes it under
the record's model lock, and returns tokens only once the write is pushed (and
replicated on a commit-log datastore). A failed push restores the record and
answers 503, so no token is ever handed out that other nodes would not honour. If
the restore fails too, the app's retry reads as already redeemed or as a reuse.

### Ending

An end applies here at once and records that swamp-club must be told. The leader
calls swamp-club's end with backoff; a link swamp-club no longer knows counts as
ended. A pending end shows in `swamp access delegation show` with its attempts and
last error, is audited, and is logged every hour it stays pending. Expiry,
supersession and revoking the integration end a delegation the same way; a revoke
ends one in any state short of ended, and refuses one still waiting for consent.

### The team check

Every node's heartbeat lists what it supports. Start and redeem need every live node
(a heartbeat neither stopped nor stale) to list `delegation-links-3`, and refresh
`delegation-links-2`, so a rolling upgrade never stops links refreshing; a record
this build can't read counts against. A stale record never blocks, since an
older node refuses delegated tokens anyway. A serve without a remote control plane
writes no heartbeats, so only it counts.

### Keeping in step with swamp-club

The leader alone reads swamp-club, with serve's own client credential and a timeout
on every call; every change is a delegation write, so followers and the leader apply
it through the directory, without a grant reload, and close the delegation's sockets
and streams as an end does.

- **The feed**, `GET /api/v1/serve/links/changes`, every 30 s, page by page until
  `more` is false. Each listed link that names a delegation ends it, with cause
  `disowned`, `plan_lapsed` (the collective's trial or plan ended) or, for any
  other reason, `club_ended`, read from the people read. swamp-club already knows
  these ends, so serve doesn't tell it back. The cursor is stored in a
  `delegation-sync` record beside the delegations, after the page's ends and only
  if it is still the cursor that page was read from, so a new leader carries on from
  it and an end applies once however often it is listed.
- **People**, `POST /api/v1/serve/links/people`, every 5 minutes, 200 links a call:
  `ended` ends the delegation; `suspended` suspends it; `active` lifts that and
  replaces the person's email, username, collectives and groups, so leaving the
  collective refuses the person through admission, and rejoining restores them. A
  link swamp-club leaves out is suspended as `club_unknown`.
- **swamp-club refuses serve's client** (`401 invalid_client` or
  `403 client_not_collective`, and no other 401 or 403): every issued or
  suspended delegation holds the cause `club_client_refused`, logged once with the time they will end. Any accepted call
  lifts it; a rate limit or an outage does not. Past one hour, the access token's
  life, every delegation still suspended for it ends.
- **swamp-club unavailable**: links keep working, new links can't start, and the
  reads back off up to 5 minutes.

A suspended delegation refuses requests, refresh and run resumes, and stands again
only once every cause has cleared. Ended and refused are final: nothing moves a
delegation out of them. An older node can't read the `suspended` phase, so it
refuses such a delegation rather than serve it.

### Consenting again

When the same swamp-club person consents again for the same integration and
external identity, the new consent replaces the delegation's consented ceiling,
wider or narrower, and keeps its ID, so runs bound to it carry on; one waiting on an
action the new consent drops is refused when it resumes. Only a consent swamp-club
approved, whose digest covers the ceiling, changes it. The new link becomes the
delegation's link and the replaced one is ended on swamp-club; a later
`disowned` end of a replaced link still ends the delegation. Redeeming the new link
issues fresh tokens under the existing ID and retires the old ones; until then the
app's old tokens keep working. Like any link, the new one must be redeemed within an
hour, or it lapses and the delegation carries on as it was. A delegation already
superseded is never folded into. A different swamp-club person's consent supersedes
instead. The email is matched against the external identity only at consent.

### Upgrade first

An older node does not know `swamp/delegation` is a control-plane record, so anyone
there with `data` read can see a person's email and external IDs. The hashes are of
no use to them.

Implementation: `src/domain/access/delegation.ts`,
`src/domain/access/delegation_directory.ts`, `src/domain/access/delegated_token.ts`,
`src/domain/models/access/delegation_model.ts`, `src/serve/delegation_routes.ts`,
`src/serve/delegation_link_service.ts`, `src/serve/delegation_store.ts`,
`src/serve/delegated_token_auth.ts`, `src/serve/serve_link_client.ts`,
`src/serve/delegation_capability_check.ts`, `src/serve/delegation_sync_service.ts`.
Guards: `integration/delegation_link_flow_test.ts`,
`integration/delegation_sync_test.ts` and
`integration/delegation_secret_leak_rules_test.ts`.

## OAuth for MCP clients

Hosted MCP clients (Claude, ChatGPT, Gemini) sign in only by OAuth, so a serve
in auth mode `oauth` with `mcp` on is the authorization server for its own
`/mcp`. A sign-in is a delegation started from serve's authorize endpoint
instead of an app's credential, so ceilings, consent on swamp-club, admission,
ending and audit are the delegation rules above.

- **Endpoints.** `/.well-known/oauth-protected-resource` (also under `/mcp`),
  `/.well-known/oauth-authorization-server`, `/oauth/register`,
  `/oauth/authorize`, `/oauth/consent/return`, `/oauth/token` and
  `/oauth/revoke`, answered only with `mcp` on in `oauth` mode. The issuer is
  the serve's origin, taken from the request's Host (and `X-Forwarded-Host` and
  `-Proto` with `--trust-proxy`), and offered only when that host is in
  `--trusted-hosts`, or is a loopback name on a serve listening on loopback:
  the issuer becomes swamp-club's return address, so a caller's Host must never
  choose it. The resource is `<issuer>/mcp`. Under a
  forwarded path prefix (a host's workspace other than the root) nothing is
  offered and `/mcp`'s 401 stays a bare `Bearer`. `serve check-config` warns when
  no trusted host is set and serve binds off loopback or trusts a proxy.
- **Clients.** Only an app on the allowlist, `mcp-oauth.clients` in
  `serve.yaml`, may sign in. There is no default: with no list, or an empty
  one, no app may, and serve says so at startup and at a reload that changes `mcp`
  or `mcp-oauth` (not in a host's `/w/` workspaces, which offer no OAuth). `serve check-config` says so
  whenever `mcp` is on in auth mode `oauth`. An entry matches a client ID metadata document URL
  (`client-ids`, fetched only when listed: 5 s, 64 KiB, no redirects, cached
  up to 24 h), the redirects a dynamic registration asks for (`redirect-uris`;
  `*` is one path segment, a final `**` any number, a loopback `http` redirect
  any port), or a pre-registered `client-id`, confidential when it has a
  `client-secret-hash`; its client ID is its only way in, so it takes no
  dynamic registrations. Registration stores nothing: the client ID names its
  entry.
- **Built-in entries, and what each trusts.** `- builtin: <name>` lists one.
  - `claude`: Claude's callback `https://claude.ai/api/mcp/auth_callback` (and
    `claude.com`) and its metadata document. Every Claude account shares them,
    so listing Claude trusts any Claude user's sign-in; the member's consent
    and grants are the only further control.
  - `claude-code` and `codex`: their metadata documents
    (`https://claude.ai/oauth/claude-code-client-metadata`,
    `https://chatgpt.com/oauth/codex/client.json`), each naming loopback
    redirects and shared by every install.
  - `antigravity`: Antigravity's metadata document
    (`https://antigravity.google/oauth/client-metadata.json`), which names the
    redirect `https://antigravity.google/oauth-callback`. Every install shares
    it, so listing Antigravity trusts any Antigravity user's sign-in; the
    member's consent and grants are the only further control.
  - `chatgpt`: the fixed redirect
    `https://chatgpt.com/connector_platform_oauth_redirect` and document
    `https://chatgpt.com/oauth/client.json`, shared by every ChatGPT
    workspace. ChatGPT uses these for any server that identifies its issuer
    (RFC 9207), which serve always does. Its per-connector forms
    (`https://chatgpt.com/connector/oauth/<id>` and
    `https://chatgpt.com/oauth/<id>/client.json`) name the connector that gets
    the code, so they are trusted only as listed: `redirect-uris` on the
    `builtin: chatgpt` line takes exact connector redirects, copied from the
    MCP server's page in ChatGPT, and each admits its matching document
    (refused if that document is another built-in's, as `codex` would be).
  - `gemini`: only the redirects listed in `redirect-uris` on its line, which
    it requires. Each is an exact
    `https://oauth-redirect.googleusercontent.com/r/<id>` or `/a/<id>` URL as
    Gemini shows it; the segment names whose Gemini gets the code, so there is
    no wildcard form. Gemini registers by DCR. Gemini's consumer custom
    connectors instead take a client ID and secret entered by hand and a
    redirect per member; list those as an operator entry with `client-id`,
    `client-secret-hash` and each member's exact redirect (20 at most).
    Gemini Enterprise is an operator entry too, redirecting to
    `https://vertexaisearch.cloud.google.com/oauth-redirect`.
  - `local`: any loopback redirect on any port, for the MCP Inspector, VS Code
    and other clients on the member's own computer.

  Any other key on a `builtin` line is refused. An operator-written `*`
  outside a loopback redirect trusts every value of that segment, which may
  name another tenant's app; serve warns about each one at startup, at a reload
  that changes `mcp-oauth`, and in `serve check-config`.
- **One integration per app.** An entry's sign-ins are held to integration
  `mcp-<entry>`, which serve creates on first use with the entry's `ceiling`, or
  `mcp-oauth.default-ceiling` (every workflow action on `workflow:*`, which
  covers every MCP tool, read and write), marked as its own. An operator's
  integration under that ID is never taken over. Revoking the integration stops
  the app. Each sign-in asks for the entry's ceiling as the allowlist has it
  now; one wider than the integration's is refused until the operator widens
  the integration. An entry's `ceiling` and `default-ceiling` take `workflow:`,
  `data:` and behavior entries. To let MCP apps read data, add
  `read=data:<pattern>` there, run `swamp access integration ceiling
  mcp-<entry>` to widen the integration, and have members sign in again, since
  a wider ceiling needs their consent.
- **Changing an entry reaches existing sign-ins.** Every request is held to
  both the sign-in's ceiling and the integration's live one. So when a reload
  narrows an entry's `ceiling` or `default-ceiling`, serve narrows integration
  `mcp-<entry>` to what both allow (`integration.mcp_narrowed`), and every
  existing sign-in sees only that at its next request. Serve does the same at
  startup, whether or not `/mcp` is on. Each refresh also narrows the sign-in's
  own ceiling for good, and writes the integration's narrowing if a reload
  failed to. Serve never widens: widening an entry changes neither the
  integration nor any sign-in, and new sign-ins are refused until the operator
  runs `swamp access integration ceiling`. Removing an entry refuses its
  refreshes (`client_not_allowed`), and its access tokens at `/mcp` with the
  same 401 an ended sign-in gets. The same holds when the entry stays but no
  longer admits how a sign-in was made: the redirect a registered or
  pre-registered client signed in with, or the document URL of a metadata
  document client. The sign-ins are not ended, so listing the
  entry again restores them. In a team only the leader writes the integration
  (at a reload, at startup and on taking the lead), and followers take it by
  replication. Each node checks removal against its own `serve.yaml`, so a
  follower that still lists the entry answers that app's reads until its
  access token expires (an hour). One limit: when what both ceilings allow
  needs more than a ceiling's 100 entries, serve can't write it to the
  integration. It logs an error at each attempt, and an existing sign-in is
  narrowed to the entry's ceiling only at its next refresh, so its current
  access token keeps the wider ceiling for up to an hour.
- **One delegation per sign-in.** The external identity is platform `mcp`, the
  integration, and a random user, so two devices or two members never replace
  each other's sign-in.
- **Authorize.** PKCE `S256` is required. A client or redirect that is not
  allowed gets a page, never a redirect. A malformed request after that
  redirects back with the error and `iss`; a refusal the member should read (a
  rate limit, an unready team, a revoked app, swamp-club refusing the link) is a
  page whose Back returns the error. Serve starts the link with a `returnTo` of
  `<issuer>/oauth/consent/return`, sets a per-sign-in HttpOnly `SameSite=Lax`
  cookie (`__Host-` over https) whose hash it keeps, and answers a page naming
  the app, its redirect host and the ceiling (warning when the redirect is
  local) with a link to swamp-club's consent in the same tab. It needs
  swamp-club's `return-to` link feature and refuses MCP sign-in plainly without
  it. At most 10 sign-ins start per address a minute, and 200 wait per app,
  apart from credential links; a waiting one ends when its consent expires.
- **The return.** swamp-club sends the approver's browser back with
  `link_request`, `outcome` and a one-time `return_token`. The code leaves serve
  only here, by redirect to the app, and only to a browser that both carries
  that sign-in's cookie (it started the sign-in) and brings a token swamp-club
  redeems, server to server, for the person it then reports (it approved).
  A return to a sign-in whose code already went out (Back, a reload, history)
  changes nothing. Without the cookie, the sign-in is refused and ended only
  when the visit brings a fresh token swamp-club confirms (an approval landed in
  another device or browser), and the page says to start again in the same
  browser; a request id alone ends nothing. A bad token from the starting
  browser ends it. A denial returns `access_denied`, and ends the sign-in only
  from the browser that started it. An MCP sign-in is never recorded from the
  consent poll alone: it stays waiting until its approver returns. A used token
  is accepted only as serve's own earlier redemption.
- **Tokens.** The code exchange checks the client, redirect, resource and
  verifier, once: a spent code ends the delegation. Tokens are the delegation's
  `swda1`/`swdr1` (an hour; the delegation's life). A public client's refresh
  token rotates and any earlier one, presented again, ends the delegation; a
  confidential client's does not. `/oauth/revoke` ends it. A sign-in's access
  token carries its resource, and only `/mcp` passes one to authentication, so
  every other transport refuses it.
  Refused codes and refresh tokens are limited per sign-in (5 a minute, the
  delegation id read from the token, at each address; see **Addresses**), so
  bad tokens from a shared egress address never refuse another member's. An id
  the leader's loaded directory doesn't hold (forged, pruned, or not yet read)
  shares one limit per address, and the store still decides every exchange.
- **Team and pruning.** Authorize and token need every live node to advertise
  `delegation-oauth-1`. The leader deletes an ended sign-in 24 hours after it
  ended when nobody consented, else 30 days, once swamp-club has heard of the
  end; credential links are never deleted.
- **Audit.** `delegation.oauth_*` events (including `oauth_approved_elsewhere`
  and `oauth_return_refused`) name the member, `integration:mcp-<entry>`
  and the OAuth `client_id`; every `/mcp` call is audited as the member with that
  client. An app refused before a sign-in exists is logged and audited as
  `mcp_oauth.register_refused` or `mcp_oauth.authorize_refused` with its
  `client_id` and `redirect_uri`, so an operator can tell what to allow, at most
  10 per address a minute, counted apart from sign-ins. Each value in `detail`
  is percent-encoded, so caller text can't add a pair.
- **Addresses.** Every per-address limit here counts an IPv4 address, or an
  IPv6 address by its /64, since one host holds a whole /64; audit and logs
  keep the full address.

Implementation: `src/domain/access/mcp_oauth_client_policy.ts`,
`src/serve/mcp/oauth/`, `src/serve/delegation_link_starter.ts`,
`src/serve/integration_store.ts`. Guards: `integration/mcp_oauth_flow_test.ts`,
`integration/mcp_oauth_audience_rules_test.ts`.

## Admission

Before authorization, an admission gate decides who may connect at all. In
OAuth mode the operator must configure at least one of:

- `--allowed-collectives`: the user must belong to one of these collectives,
  checked against the collectives the IdP reports in userinfo. swamp-club
  leaves personal collectives out, so a personal collective admits no one; its
  owner is admitted with `--allowed-users`. `serve check-config` warns about
  every allowed collective that is a personal one; serve warns at startup only
  when the owner is a configured admin, since it makes no lookups of its own.
- `--allowed-users`: the user's OAuth sub must be in this list.

If neither is set, the server refuses to start rather than admit anyone.

Admission is checked when a person signs in with device login and when they
consent to an integration link. swamp-club lets only members of the serve's
collective decide its links, so `--allowed-users` admits a non-member to device
login but never through a link. It is checked again, against the lists in force
and the credential's recorded collectives, every time a credential issued to a
person is used:

- a login-issued server token (one with an OAuth identity, or an older one with
  a stored OAuth access token) or a delegated access token, when presented;
- a delegated refresh token, before a new access token is issued;
- a token or delegation a run acts under, before auto-resume and on each run
  vault access check;
- an open WebSocket session or health stream, by the session revalidation pass
  every 30 s, which closes it with code 4003 and cause `not-admitted`.

A credential that fails is refused with reason `not-admitted` and audited as
`auth.token.not_admitted`. When serve cannot read whether an older token came
from a login, it refuses that use with reason `vault-error` until it can; a
token with an OAuth identity, or one not issued to a person, never needs the
read. This is a denial, not a revocation: nothing is
written, each serve instance applies its own lists, and adding the person back
restores the same credential without a new login or consent. Tokens minted with
`swamp access token mint` are outside admission. A delegation's collectives
are those swamp-club last reported, refreshed by the people read every 5 minutes
(see [Keeping in step with swamp-club](#keeping-in-step-with-swamp-club)), and a
change that drops admission closes the delegation's sessions at once; removing
them from the lists takes effect at once.

The lists change with `swamp serve reload` as well as at startup
(`src/serve/serve_access_list_reload.ts`). Removing a name or collective always
applies. A new allowed-user applies once it resolves, from the stored name map
or, for a name never recorded, through the club API key; without one, or when
the lookup fails, that name waits and is retried on every reload, and the
reload reports it. A list that removals and waiting names leave empty, with no
collectives, holds only the admins' resolved ids (or, with no admins, an entry
that matches no one), so admission stays closed rather than opening to
everyone, and an admin can still fix the file and reload remotely. A file that
empties both lists is refused, as at startup. Admins are not reloaded: changing
`--admins` needs a restart. Each instance applies the lists it reloaded, so in
a team a removed person is admitted by an instance until that instance
reloads.

Implementation: `src/domain/access/admission.ts`,
`src/serve/token_admission.ts`.

## Subjects

A grant targets a _subject_, not a principal. There are five subject kinds:

| Kind         | Format              | Matches when                                            |
| ------------ | ------------------- | ------------------------------------------------------- |
| `user`       | `user:<name>`       | The principal is `user:<name>`                          |
| `group`      | `group:<name>`      | The principal is in the named local group               |
| `idp-group`  | `idp-group:<name>`  | The principal's IdP group claims include the group      |
| `collective` | `collective:<slug>` | The principal's swamp-club collectives include the slug |
| `service`    | `service:<name>`    | The principal is the built-in `service:<name>`          |

IdP groups and collectives are separate lists from the OAuth userinfo response
(`groups` and the `--groups-field` field) and never stand in for each other: a
team without SSO has no IdP groups, so it grants its members by `collective:`.
OAuth logins carry both lists. A no-auth session, a worker token and the
built-in service principals carry neither. A collective cannot be a serve admin
(`--admins`), though a grant may still name a collective.

### Minted tokens borrow memberships

A token an admin mints for a member (`swamp access token mint`, principal
`user:<sub>`, no login behind it) carries no lists of its own. In OAuth mode it
borrows what the member's own sign-ins on this serve say now. The source is the
member's standing serve link, an MCP sign-in or a delegation. Without one, it is
their newest active login token. Serve never merges two sources, so an
out-of-date one cannot add access. Authentication, a run's vault checks and
decisions taken after a session ends all read the borrowed lists, so
connections, runs started with the token, HTTP and `/mcp` all see them. A pass
every 30 seconds updates sessions the token already holds open, and ends a
stream whose lists changed.

A change on swamp-club reaches the token within the window its source has. A
link is re-read every 5 minutes. A login is re-read every
`--group-refresh-interval` (4 hours by default, and never when it is 0). Serve
adds up to 30 seconds of caching, and up to 30 seconds more for an open
session. While swamp-club is unreachable, the token keeps what the sign-in
keeps.

When the member has no live sign-in, the token carries no collectives or IdP
groups, so no `collective:` or `idp-group:` grant allows it anything. The lists
the member's latest ended sign-in held still count for denies, and only for
denies, so a deny written for a collective keeps refusing. Sign-ins that ended
at the same moment all count, their lists merged: they only reach denies, so
merging can refuse more but never allow more. Live sources are still never
merged. A serve that restarted counts them again once the token next
authenticates. They last as long as that record does. An ended MCP sign-in is
deleted after 30 days, or after 24 hours if nobody approved it. Login token and
integration delegation records are kept. A member who never signed in or linked
on this serve gives serve nothing to borrow, and collective or IdP-group denies
do not reach their minted token. A token minted for a principal that is not the
member's swamp-club sub borrows nothing. In token mode a minted token carries
nothing, as before.

Implementation: `src/domain/access/member_memberships.ts` (which source wins)
and `src/serve/member_membership_index.ts`.

In OAuth mode a grant file can also write `username:<name>`, which serve
resolves to `user:<sub>`; see [Usernames in grant files](#usernames-in-grant-files).

### Local groups

Local groups are `swamp/group` behavior instances, each with a name and a list
of principal members. The `PolicySnapshot` indexes groups by principal, so
resolving subjects is a single map lookup.

### Subject resolution

For each request, the decision service builds the principal's subject list:

1. `<kind>:<id>`: the principal itself.
2. `group:<name>`: every local group the principal belongs to.
3. `idp-group:<name>`: every IdP group claim carried on the connection.
4. `collective:<slug>`: every collective carried on the connection.

Every grant whose subject is in this list is a candidate.

Implementation: `src/domain/access/subject.ts`,
`src/domain/models/access/group_model.ts`.

## Grants

A grant allows or denies an action on a resource for a subject. Grants are
stored as `swamp/grant` behavior instances with state `active` or `revoked`.

### Schema

| Field       | Type                  | Description                                    |
| ----------- | --------------------- | ---------------------------------------------- |
| `id`        | string                | Unique grant identifier                        |
| `subject`   | string                | Target subject (`user:adam`, `group:ops`)      |
| `effect`    | `allow` \| `deny`     | Whether the grant permits or blocks            |
| `actions`   | `Action[]`            | One or more of `run`, `read`, `write`, `admin` |
| `resource`  | string                | Resource selector (`workflow:@acme/*`)         |
| `condition` | string (optional)     | CEL over resource fields and principal context |
| `methods`   | string[] (optional)   | Limit to these methods (omit for all; see [Method scope](#method-scope)) |
| `state`     | `active` \| `revoked` | Only `active` grants are evaluated             |
| `source`    | string                | Where the grant came from (see below)          |
| `createdBy` | `Principal` | Run initiator for method-created grants |

Serve takes the creator from the authenticated run, including workflow steps
and nested invocations. When a worker runs the step, serve sets the creator
from the active dispatch as it saves the grant. The local access command
records `user:local`.
Older clients may still send `createdBy`. The method ignores it, and revocation
preserves the recorded creator.

### Grant sources

| Source             | Meaning                                         |
| ------------------ | ----------------------------------------------- |
| `method`           | Created via `swamp access grant create`         |
| `config`           | Loaded from server configuration at startup     |
| `file:<filename>`  | Reconciled from a grants file: the bare filename for the repository `grants/` directory, `grants-dir/<filename>` for `--grants-dir` files, `grants-file` for the `--grants-file` file |
| `extension:<name>` | Bundled with an extension                       |

Only `method` grants are created or changed by a caller. The grant behavior's
`create` refuses any other source and its `revoke` refuses a stored grant of
any other source, naming the file, `--admins` or extension to change instead,
locally, with `--server` and through serve. A commit forwarded to serve on a
`swamp/grant` record may only add a version: removals, renames and the
`grant.*` intents are refused (`grant-history-append-only`), and the new version
is judged against the stored one by the same rule, which never lets the latest
marker move back or a stored version be rewritten. Serve's own `data.delete`,
`data.rename` and `model.delete` requests refuse a grant record the same way
(`grantHistoryRefusal` in `src/serve/handlers/resource_resolution.ts`): a
grant is revoked, never deleted. Serve's own grant-file
reconcile and admin materialization write through their stores and are not
affected. So a principal holding `admin` on `access:*` cannot lift a deny its
operator put in a grants file or remove a configured admin. The rule binds
callers of serve; whoever can write the datastore directly is the operator.
A `method` grant has at most two versions, created and
revoked, so data GC after a grant method run never removes one.

Implementation: `managedGrantChangeRefusal` in
`src/domain/access/grant_source.ts`, `src/domain/models/access/grant_model.ts`,
`checkCommitBindings` in `src/domain/datastore_v3/commit_authorization.ts`,
`src/serve/forwarded_data_content.ts`.

### Grant files

Operators can declare grants in YAML files in the repository's `grants/`
directory, and in one additional directory set with `--grants-dir`. A
`--grants-dir` that is the repository `grants/` directory itself is read once,
from `grants/`, so each file keeps a single source. A relative `--grants-dir`
or `--grants-file` resolves against the repository directory, whether it comes
from the flag, `SWAMP_GRANTS_DIR`/`SWAMP_GRANTS_FILE` or `.swamp/serve.yaml`, so
the same configuration loads the same grants wherever serve is started. Each
file contains:

```yaml
grants:
  - subject: "user:adam"
    effect: allow
    actions: [run, read]
    resource: "workflow:@acme/*"
  - subject: "group:ops"
    effect: allow
    actions: [run, read, write]
    resource: "model:*"
    condition: 'tags.env == "staging"'
  - subject: "user:monitor"
    effect: allow
    actions: [run]
    resource: "model:@acme/my-model"
    methods: [read, list]
```

Each entry sets exactly one of `resource` (a string) or `resources` (an array of
strings). `resources` is shorthand that expands into one grant per string, with
all other fields identical:

```yaml
grants:
  - subject: "idp-group:my-team"
    effect: allow
    actions: [run]
    resources:
      - "workflow:@acme/create-thing"
      - "workflow:@acme/connect-thing"
```

This equals two entries, each with `resource:`. It expands at parse time, so
the domain model, reconciler and evaluation engine only see single-resource
grants. Setting both `resource` and `resources` is an error. `resources` takes
up to 100 entries.

In the same way, each entry sets exactly one of `subject` (a string) or
`subjects` (an array of strings). `subjects` expands into one grant per subject,
so a team that shares access needs one entry instead of a copy per person:

```yaml
grants:
  - subjects:
      - "user:alice"
      - "user:bob"
      - "user:carol"
    effect: allow
    actions: [read, write, run]
    resources: ["workflow:*", "model:*"]
```

An entry with both arrays expands into one grant per subject and resource pair,
six here. Setting both `subject` and `subjects` is an error, a subject listed
twice rejects the entry, and `subjects` takes up to 100 entries. Each invalid
subject is reported, and each invalid resource or condition once, not once per
subject. As with any grant file error, the whole file is rejected: serve refuses
to start, `swamp access reload` rejects the reload, and the directory poller
keeps the file's stored grants. No valid subject from a partly invalid list is
applied. Because the expanded grants are identical, rewriting repeated
single-subject entries as one `subjects` entry changes no grants on reload. A
`subjects` list keeps membership in the reviewed file; a `group:` subject keeps
it in the datastore, managed with `swamp access group`.

#### Usernames in grant files

In OAuth mode a grant file can name a user by username instead of by OAuth
subject (`sub`), with `username:<name>`:

```yaml
grants:
  - subjects: [username:alice, username:bob]
    effect: allow
    actions: [read, run]
    resource: workflow:*
```

`username:` is not a subject kind. It exists only in grant files: serve resolves
the name to its `sub` and stores an ordinary `user:<sub>` grant, so matching
stays on the `sub` and the grants API never accepts `username:`. `user:<x>`
keeps meaning the principal id `<x>`; a value is a username only when it is
written as `username:`. With `--auth-mode token` a user principal already is
its username, so write `user:<name>`; any mode other than `oauth` rejects a file
that names `username:`. Names are looked up with the provider's
`/api/auth/resolve-user` endpoint.

A username can be renamed, and after an account is deleted its name can be
registered by someone else. A grant matched on the name at request time would
then apply to a different person, so a name is resolved once and pinned, in the
`oauth-resolved-grant-usernames` key of the `_token-secrets` vault (apart from
the admin and allowed-user resolutions):

- A pinned name is never looked up again. A grant follows the account, not the
  name: after a rename the grant still applies to the account, and whoever
  registers a freed name inherits neither its allows nor its denies. Changing
  the file to the account's new name changes no grant, since both resolve to
  the same `sub`.
- A name the provider reports as not found is recorded with the time it was
  first seen missing and is never looked up again, so a typo cannot be claimed
  by whoever registers it later. Its file is rejected until the name is removed
  or changed. A file with a name that does not resolve is rejected whole, as
  with any invalid subject, so a deny is never silently dropped.
- Any other lookup failure (provider unreachable) records nothing; the name is
  looked up again when the grant file changes, on `swamp access reload`, or
  when serve restarts.
- A record is forgotten only when no grant file names it and every grant source
  loaded, so a file held back for an error keeps the pins of its names. To
  re-point a name, or to retry one first seen missing, remove it from every
  file, reload, then add it back.
- A `username:` entry and a `user:` entry, or two usernames, that resolve to the
  same grant are a duplicate and reject the file.

Serve startup looks new names up with the token it uses for new admin names:
the collective API key (`SWAMP_API_KEY` or `--club-api-key-file`), else a
device grant, which a serve run by a process manager cannot complete. A name a
startup records as missing stays recorded even though startup refuses. While
serve runs, the auto-reload and `swamp access reload` look new names up only
with the collective API key. Without one, a file naming a new username is held
back with its stored grants unchanged until serve restarts; the auto-reload
tries it again only when the file changes. One load looks up at most 200 new
names, four at a time, within 60 seconds; past the cap the files naming them
are rejected. Pinned names need no provider, so an outage never touches them.
Peer instances share the vault: each load reads the pins again, so a name a
peer pinned is not looked up a second time, and each write merges with what a
peer stored since, keeping the peer's record for a name both recorded.

`--admins` and `--allowed-users` names in OAuth mode are pinned the same way,
in the `oauth-resolved-admins` key (`src/serve/oauth_access_list_resolution.ts`):
a resolved name is never looked up again, and a name the provider reports as not
found stays skipped until it is removed from the list. A reload keeps the map
in step with the file, as startup does: a removed name's records go, and admin
records stay. Startup looks up only names with no record, so it needs a credential that can call
`/api/auth/resolve-user` (a login token, or a collective API token with
`oauth:manage`) only when a name is added; a refused lookup names that scope.
An entry must be a plain username: admins, allowed-users and not-found records
share that one key's map, so an entry containing a colon after the optional
`user:` prefix (`allowed:bob`, `group:eng`) could spell another entry's record.
It is skipped with an ERROR, without a lookup, and records nothing.

Planned, not built: startup, reload and grant files all take the lookup
credential from one rule, a collective key, else the operator's stored login,
each only when it belongs to the workspace's `oauth-provider`
([one approval for OAuth](../surfaces/serve-workspaces.md#one-approval-for-oauth)),
so a reload resolves a new name with the login where today only the key can.
With neither usable, startup still falls to a device grant and a reload or
grant file still holds the name back until a restart.

`swamp access grant list` shows the username beside the `sub`, and audit
records name an actor resolved this way by username;
`swamp access can-i` reports the matching grant as `user:<sub>`.
`swamp serve check-config` looks every name up afresh and cannot read the pins,
so a name serve recorded as missing can show as resolved there.

The `GrantFileReconciler` syncs file grants into behavior data, creating,
updating or revoking them as files change. The `file:<filename>` source
separates them from method-created grants during reconciliation.

The source of a `--grants-dir` or `--grants-file` grant does not depend on
where the file is mounted. Serve instances that share a datastore can mount
the same files at different paths; with the path in the source, each instance
reconciled the other's grants as grants of a file it no longer had and revoked
them, deny grants included, until the other instance recreated them. Neither
form can equal a repository `grants/` file name, which has no slash and ends in
`.yaml` or `.yml`. A `--grants-file` that is also in the `--grants-dir` is
stored under both sources, with the same grants.

Grants stored before this change carry the absolute path of their file. No
instance loads that source any more, so the first reconcile after an upgrade
revokes them and creates the same grants under the new source, in one sync
unit. The datastore push is not atomic across files, so a peer that pulls
mid-push can briefly see the revoke before the create. Until every instance on
a datastore is upgraded, older instances still store and revoke by absolute
path.

Instances that share a datastore must load the same grant files. An instance
without a `--grants-dir`, or with different files in it, revokes the other
instance's `grants-dir/` grants, as it does for repository `grants/` files it
does not have.

Removing an admin from `auth.admins` applies on `swamp serve reload`; adding
one needs a restart. The revocation runs where grant writes lead. So that it
survives a change of leader, `materializeAdmins` compares each admin grant's
stored write time with when this instance last read its admin config (startup
or a reload that applied `auth.admins`): it neither reactivates a grant
revoked after that read nor revokes one written after it. A node that took
the lead without reloading keeps a removal another node made, and does not
revoke an admin a newer restart added. A restart reads the config afresh and
applies its list as before. The comparison uses each writer's clock.

Reconcile treats every stored copy of a grant as the same grant. Serve
instances that start against one datastore can each store a copy of a file
grant or `--admins` grant. An entry removed from a file, or an admin removed
from `--admins`, has every copy revoked.

For a file grant still in its file, reconcile keeps the active copy with the
lowest behavior id and revokes the others. The order does not depend on local
state, so no peer ever revokes the lowest active copy it can see, and at least
one copy stays active while peers sync. Admin grants for admins still in
`--admins` are left as they are, duplicates included: their definitions share a
name-derived path, so peers cannot agree on a copy to keep until they sync. A
wrong pick could revoke the last active copy, and an active duplicate does no
harm. When every copy is revoked and the admin is added back, the copy backed
by the stored definition is reactivated.

Startup and `--grant-reload auto` push their grant writes to the datastore, as
`access reload` does, inside the exclusive sync gate
(`src/serve/grant_write_tracking.ts`).

Under `--grant-reload auto`, the poller does what a restart would do with the
same files. Where startup refuses to start, the source keeps its stored grants
unchanged and the error is logged: a file with a YAML or schema error, an
unreadable file, and a missing or unreadable `--grants-file` or `--grants-dir`
(for example an unmounted volume). An emptied file in the repository `grants/`
directory is a schema error, so it keeps its grants too. Other files still
reconcile. Where startup accepts the input, its grants are revoked: a deleted
file and a missing repository `grants/` directory at once, and an emptied
`--grants-file` or `--grants-dir` file once two consecutive polls have read it
as empty. A rewrite in place reads as empty between its truncate and its write,
and a single such read must not drop a deny. So revoking an emptied file can
take up to two poll intervals. A node with no running poller, in manual reload
mode, revokes it on the one reconcile it runs on taking the lead. A takeover's
reconcile counts as a poll, so at a takeover the two reads can fall close
together. Replace grant files atomically: a partial write that happens to parse reconciles as what it
contains.

Implementation: `src/domain/access/grant_file.ts`,
`src/domain/access/grant_file_reconciler.ts`.

### Resource selectors

A resource selector has the form `<kind>:<pattern>`:

| Kind       | What it gates                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflow` | `workflow.run`, `workflow.status`                                                                                                           |
| `model`    | `model.method.run`, `model.create`                                                                                                          |
| `data`     | `data.get`, `data.query`                                                                                                                    |
| `access`   | Grant and group management, and the records the control plane stores as behavior data (see [Control-plane records](#control-plane-records)) |
| `vault`    | `vault.*` requests, and vault operations during serve runs (see [Vaults](#vaults))                                                          |
| `workspace` | The `workspace.*` requests on a host's root (see [serve workspaces](../surfaces/serve-workspaces.md#lifecycle))                             |
| `workspace-log` | `workspace.log` on a host console's root, with `read` (see [host console](../surfaces/host-console.md#reading-a-workspaces-log))       |

A `workspace` or `workspace-log` pattern is a workspace name, a prefix of one
ending in `*`, or `*`; anything no workspace could be named is refused when the
grant is written. Upgrade every node before writing either grant: an older node
refuses it as an unknown kind. A `workspace` grant never reaches a log, whatever
its actions, since the log carries the child's stderr.

Patterns support a trailing `*` wildcard:

- `@acme/*` matches `@acme/deploy`, `@acme/build`
- `@acme/deploy` matches only `@acme/deploy` (exact)
- `*` matches everything

`behavior` is an exact synonym of the `model` kind (swamp-club#3334).
`behavior:@acme/*` and `model:@acme/*` are one selector, in a grant file, in
`swamp access grant`, `access check` and `access can-i`, and in a request.
The selector is read as `model:` when it is parsed, before any comparison or
authorization, so a grant is always stored as `model:`. One grant file entry
that lists both spellings of a selector is a duplicate. Any other kind,
including `behaviour` and plurals, is refused, so a misspelled deny fails at
load instead of matching nothing. The parser is
`src/domain/access/resource_selector.ts`.

#### Behavior resource dual-identity matching

For `model` resources, grants match **both** the instance name and the extension
type. A grant on `model:@xero/segment/*` matches any instance whose type is
under `@xero/segment/`, such as `segment-test-audiences` with type
`@xero/segment/audience`. The name is checked first. If it does not match, the
type from the behavior's definition is checked as a fallback. This holds on
every evaluation path: `decide()`, `explain()`, and `filterByResources` for
collection operations.

#### Type spellings

Types are stored in one spelling: lowercase, with `::`, `.` and whitespace
folded to `/`, and an extension type's leading `@` kept (`AWS::EC2::VPC` is
stored as `aws/ec2/vpc`). A selector can name a type in another spelling, and
how it matches depends on the grant's effect (swamp-club#3130):

- **A deny matches its type in any spelling.** `deny model:@Acme/*`,
  `deny model:acme/*` and `deny model:AWS::EC2::*` cover `@acme/...` and
  `aws/ec2/...` types, and for a pattern written as a type path (with a `/`
  or `::`) a leading `@` is ignored on either side, as
  `restricted-model-types` compares types. A pattern without one (`a*`,
  `prod-*`, `web.prod`) may be written for behavior names, so it keeps its `@`
  as written and never reaches `@` types; it still folds case and
  separators, so `deny model:web.prod` also covers the type `web/prod`. The
  same holds for an `access:` deny on a control-plane record
  (`access:@swamp/grant` covers `swamp/grant`).
  Only the type comparison folds: instance names still match as written,
  though a deny written for mixed-case legacy names (`deny model:Prod-*`)
  now also covers types spelled `prod-...`. A pattern that is only `@` before
  its wildcard (`@*`) keeps its written meaning, so it never grows to every
  type.
- **An allow matches only as written.** Folding it would widen what it
  grants, so a misspelled allow matches no type, as before.

Every non-canonical spelling is reported with the canonical one, except that a
finding never tells an admin to respell a pattern that may name behavior names
(that would drop them); it says what the grant matches instead: as a warning
when a grant is created (the selector may also name instance names, so it is
never refused), once per grant when serve loads its policy, and by `swamp serve
check-config` for grant files. A grant condition is not rewritten: comparing
`modelType` (or an access resource's `name`) with a string literal no type is
spelled as is refused when the grant is created, and reported as a warning for
stored and file grants, which keep loading — a grant-file error stops serve
starting. Literals tested with `startsWith`, `endsWith` or `contains` are folded
the same way, so `modelType.contains(".")` or `modelType.endsWith("Probe")` is
refused too: no stored type contains a `.` or an uppercase letter. A bare
literal (`exp/probe`) is a valid spelling of a bare type, so it is not reported,
and does not match `@exp/probe`.

Implementation: `src/domain/access/resource_selector.ts`,
`src/domain/access/grant_based_access_decision_service.ts`,
`src/domain/access/grant_spelling.ts`.

#### Requests by id match the resource's name

Selectors match names, never ids. A request may name a behavior or workflow by
name or by UUID, so serve resolves it first and authorizes the resource it
resolves to: its canonical name and full fields (`modelType` and tags for a
behavior, `ns` and tags for its data, tags for a workflow). A request by the
UUID of `prod-db` is therefore denied by `deny model:prod-*` just as a request
by name is. The operation then acts on exactly that resource: it is handed the
resolved id and the authorized name, and accepts only a resource with both. Ids
alone are not enough — a resource may be named with another's UUID, and a copied
file keeps its id — so neither can redirect the action.

- A string that matches nothing is authorized as sent. The operation then
  reports its usual not-found, and can only ever act on a resource whose id is
  that exact string.
- A workflow file that fails to parse is authorized on the name the file
  declares, since operations such as validate still find it. Its tags cannot
  be read, so rules conditioned on tags do not match it; name selectors do.
- A failed lookup fails the request, after the raw string is authorized so a
  refused caller learns nothing more. It is never treated as "not found".
- Run cancel and attach authorize the resource the run was started on. Serve
  records its canonical name and id when the run starts, and resolves it by id
  when a cancel or attach arrives, so a rename during the run cannot redirect
  the check. Webhook-triggered runs do the same. Records from older instances,
  which carry only a name, resolve that name.
- Following a run (`run.attach`) needs `run` on that resource. Who started the
  run, or resumed it, needs nothing more. Anyone else also needs `read` on the
  workflow for a workflow run, as its logs do once it ends, or `admin` for a
  method run, whose events carry all it returned to its caller. A resumed run
  keeps its starter (`ActiveRun.startedBy`), since serve continues some runs
  under no one, but only when serve recorded that starter itself
  (`isServeDrivenRun`). A nested run's id is decided as its parent's.
- A behavior is reported with the type its definition file declares, whether it
  is found by name or by id, so authorization and execution always see the
  same type.

Reads of a method output or a workflow run (`model.output.get`, `.data`,
`.logs`, `model.method.history.get` and `.logs`, `workflow.history.get` and
`.logs`) take an output or run id prefix — 3+ hex characters, matched across
every behavior or workflow before any name — or a behavior or workflow name or
id, which reads its latest output or run. Serve resolves the argument to the
output or run the read will return, authorizes its owners, and hands the read
that same resolved output or run, so nothing is looked up again after the check
(swamp-club#2673):

- An output is authorized on every definition declaring its behavior id. Ids
  are not unique, and a copied definition shares the original's outputs and
  data, so a deny on any of them refuses the read. Definitions of
  unregistered types and auto-definitions count.
- A run is authorized on the workflow recorded on it, by its recorded name.
  When no workflow still has both the recorded name and id — the workflow
  was renamed, or only a copy sharing its id remains — the workflow now
  found by that id is authorized too. A run's recorded name identifies its
  workflow exactly, unlike an output, whose data every copy shares.
- A read by behavior or workflow name authorizes that behavior or workflow and
  the owners of the latest output or run it returns.
- An output whose behavior was deleted is authorized on its behavior id; a run
  whose workflow was deleted, on its recorded workflow name (without tags).
- A prefix matching several outputs or runs is authorized on the owners of
  each match, looked up once per behavior or recorded workflow. The ambiguity
  error lists only the matches whose owners the caller may all read. Each
  distinct owner is decided and audited once, however many matches share
  it, so the audit log grows with the owners involved, not with the size of
  the history. When none is readable, the read is
  refused as a unique prefix of the first match would be (swamp-club#2743).
  Without enforcement, serve lists every match, as the CLI does.
- A prefix matching nothing is authorized as sent.
- `model.output.data` and `model.output.logs` return data artifact content, so
  they also need a `data` read on the owning behaviors, as `data.get` does
  (swamp-club#2739). The other five return output or run metadata or the run
  log file and need only the `model` or `workflow` read.

`data.get` and `data.list` scoped to a workflow (`workflowName`, optionally
`runId`) read a run's data, which reveals the run and its steps, so they need
`read` on the workflow — resolved as above — before any run is looked up: a
missing run, a pending run or a run id reaches only a caller who may read that
workflow's history (swamp-club#2603). `data.get` then authorizes `data` read on
every owner of the item it will return and reads exactly that item: the
workflow by id and name, the run, the owner and the version it authorized
(`resolveWorkflowData` and `expectedOwner` in libswamp). Data a workflow owns
itself, such as workflow-scope report output, is named by its workflow — in
`data.get`, `data.list` and `data.search` alike — and authorized as `data` on
the workflow's name and tags.

`data.get`, `data.versions` and `data.list` for a behavior name that no
definition holds read the owner its data records, the way `data.query` judges an
orphaned item: owners are looked up in the catalog, those the caller may not
read are dropped before anything is reported, and the one left is authorized
with `data` read on its recorded name and type (`CanonicalResources.dataOwners`)
and is exactly the owner libswamp reads. A name recorded under several readable
owners is refused with their ids; none readable falls back to authorizing the
name as sent, which then reports not found. A read can reach any version of the
owner's data, so the owner is readable only when every name any of its data
versions was recorded under is readable (a behavior renamed before deletion
wrote under each). This fails closed where `data.query`, which judges each item
on its own name, would show part of the data. The read is audited under the
owner's recorded names.

The response audit event of a request authorized this way records the name the
request resolved to, not the id the client sent (a request by a behavior's UUID
is audited under the behavior's name); a string that matched nothing is recorded
as sent. A workflow-scoped `data.get` is audited under the names of the item's
owners, joined with ", " when there are several. The resolved name replaces the
sent identifier only when the event audits the same kind of resource: a
`run.attach`, audited as the run, keeps the run id. Denials already carry the
resolved resource.

Direct type execution (`model.method.run` with a type and a definition name)
acts on the definition `definitionName` names, which a request may set apart
from `modelIdOrName`. That definition is authorized too, by its canonical name
and fields (or, before it exists, by the name to be created with the named
type), after the requested behavior and the type; it is the one locked, recorded
for cancel and attach, and audited. The run is handed that definition's id and
fails if the name resolves to anything else by then (renamed in, or deleted).
The exception is a name no definition had at the check: if a concurrent run
created it since, the run adopts it when the caller may run that definition,
judged the same way (swamp-club#2672). Because
a direct run can rewrite an existing definition's global arguments, it takes
that definition's behavior lock whatever the method's kind. Vaults are
authorized by name as described in [Vaults](#vaults).

Implementation: `src/serve/handlers/resource_resolution.ts`. Guards:
`integration/serve_id_deny_conformance_test.ts`, which covers every request
type that names a resource, and
`integration/serve_canonical_authorization_rules_test.ts`.

### Actions

| Action    | Typical operations                                                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`     | Execute a workflow or method (implies `approve` and `signal`)                                                                                                                               |
| `read`    | Query data, view definitions, list resources                                                                                                                                                |
| `write`   | Create or update behaviors, definitions, data (implies `tag`)                                                                                                                               |
| `approve` | Approve or reject a workflow manual-approval gate                                                                                                                                           |
| `signal`  | Deliver a signal to a `wait_for_signal` step of a workflow, or start a run of a workflow that declares `trigger.signal` with it                                                             |
| `tag`     | Change a behavior's or workflow's tags, in addition to `write` on it                                                                                                                        |
| `admin`   | Manage grants, groups, tokens, restricted behaviors (`--restricted-model-types`, matched in any spelling: a leading `@` is ignored; see below), and any operation on a control-plane record |

Listing token metadata and workers needs only `read`: see
[Access resources](#access-resources).

**Renaming through an edit**: `model.edit` and `workflow.edit` refuse content
whose `name` differs from the stored one unless the request sets
`allowRename`, and refuse a name another behavior or workflow holds even then
(swamp-club#3302). `allowRename` states the client's intent and grants
nothing: the edited name is still authorized as below.

**Running a type directly**: `model.method.run` with a type and a definition
name needs `run` on the requested name, the type and the definition. When the
run would create that definition, change its stored global arguments, or use
others than a definition in `models/` holds for that run only, it also needs
`write` on the definition, decided as `model.create` and
`model.edit` are (`admin` on `access:*` for a restricted or control-plane
type). The check is made where the definition is saved or the arguments are laid
over it (`authorizeRunOnlyArgs`), so a run that adopts an existing definition
unchanged needs only `run`, and a definition a
concurrent run created is judged as it is found. A refusal fails the run with
code `unauthorized` and nothing saved.

**Saving an evaluation**: `model.evaluate` saves the evaluated definition a
`--last-evaluated` run replays only for a caller who may `run` the behavior,
not one who needs `write`. Every run saves that evaluation as well, from the
stored definition and current data, so the caller supplies none of its content
and an evaluate saves nothing a run of the same behavior would not.

**Restricted behavior types**: a behavior whose stored type is listed in
`--restricted-model-types` needs `admin` on `access:*` to be created, run,
edited (including a rename or retag) or deleted, by id or by name, for its
data to be deleted or renamed, and for a workflow step that runs it to be
added or changed (swamp-club#3129, swamp-club#3131). Reading it stays open to
`read`. `data.gc`, `data.prune` and `run.gc` are unchanged: they apply
retention across the repository rather than acting on one behavior. Data a
restricted behavior's arguments read from other behaviors is not covered
(swamp-club#3171).

**`run` implies `approve`**: a grant with `actions: [run]` also passes `approve`
checks, so existing `run` grants can still approve. To allow approval without
execution, use `actions: [approve]` alone.

**Requiring an explicit `approve` grant** (opt-in): `swamp serve
--approve-requires-explicit-grant` stops an allow grant on `run` from passing
`approve`. The config key is `auth.approve-requires-explicit-grant` and the env
var is `SWAMP_APPROVE_REQUIRES_EXPLICIT_GRANT`. With it on, an automation
principal granted `run` cannot clear a gate meant for a person. It is off by
default. A deny on `run` always denies
`approve`, setting or not, so turning it on can only narrow access. Like other
`auth.*` settings it is per process; every replica behind a load balancer must
share it.

**`signal` is its own action, and `run` implies it** (swamp-club#3094). A grant
with `actions: [signal]` lets its holder deliver a signal to a wait on the
workflows it covers and do nothing else there: it cannot approve, resume, read
or list, and it starts a run only where the workflow declares `trigger.signal`
(below). That suits a callback identity, or a person who answers a wait
without being able to run the workflow. A grant with `actions: [run]` also
passes `signal` checks, for the reason it passes `approve`: whoever may start
the workflow gains little from answering its waits. `approve` does not imply
`signal`, and `signal` implies nothing.

A holder of `signal` alone cannot list waits, so it signals a wait it was told
the ID of, or names the workflow and a key a `wait_for_signal` step declares
(swamp-club#3211). By key the request names the workflow, and it is resolved
and authorized like any request that names one, before anything about the key
is read. Key claims are kept per workflow ID, which a copied file shares, so the
caller needs `signal` on every workflow with that ID; the wait the key resolves
to is then authorized as a wait named by ID is. A key with a `scope` is not
divided by it: `signal` on the workflow covers every scope. A refused caller gets the answer
an unknown workflow or key gets. See
"Signal" in [serve](../primitives/serve.md).

On a workflow that declares `trigger.signal`, a signal by key that finds no run
of its item to wake starts one, so `signal` alone can start that workflow. The
author consents by declaring the trigger, as with a webhook route, and the
sender reaches only what it maps. The run is attributed to the sender and
decided for `service:signal-trigger`, like `service:webhook` allowed unless a
grant denies it: an operator stops signals starting a workflow with a deny on
that principal, and the signal is refused `start_denied`. See "A signal that
starts a run" in [serve](../primitives/serve.md).

**Requiring an explicit `signal` grant** (opt-in): `swamp serve
--signal-requires-explicit-grant` (config key
`auth.signal-requires-explicit-grant`, env var
`SWAMP_SIGNAL_REQUIRES_EXPLICIT_GRANT`) stops an allow grant on `run` from
passing `signal`. It is independent of the `approve` setting, off by default and
per process. A deny on `run` always denies `signal`, setting or not, so a
principal under a deny on `run` cannot signal even with an explicit `signal`
allow, and turning the setting on can only narrow access.

**Do not store a grant that names `signal` while an older build shares the
datastore.** A build from before this action cannot parse such a grant, and
`PolicySnapshotLoader` in builds before swamp-club#3386 skips a stored grant
that fails schema validation without a warning. The whole grant is lost to that
build, not only its `signal`: an allow for `signal, read` no longer grants
`read`, and a deny for `run, signal` no longer denies `run`, so the older build
allows what the grant was written to stop. Rolling back to an older build has
the same effect on grants made meanwhile. A declarative grant file fails closed
instead: the older build refuses to start on it. From swamp-club#3386 on, a
build that cannot validate a stored grant or group treats it as unrecognised
(item 5 of the PolicySnapshot lifecycle below): it refuses to start on it, and
once running it keeps a deny it read earlier. Upgrade every host that reads the
datastore before the first grant naming `signal` is created.

**`tag` is its own action, and `write` implies it** (swamp-club#3085). A
behavior's or workflow's tags are what a condition such as
`tags.team == "team-a"` reads, for the behavior or workflow itself and for the
data it owns, which is judged on its owner's current tags. Whoever may change
those tags may therefore move a resource into or out of every grant that reads
them, including a `data:` read grant. So a `model.edit` or `workflow.edit` whose
saved tags differ from the stored ones needs `tag` as well as `write`: on the
resource as it was (its name and prior tags), so a member cannot move it out of
a tag their grants depend on, and on the resource as the edit leaves it, so they
cannot move it in. A rename counts as a retag and needs `tag` on the old name
and the new one: a `tag` grant scoped by name would otherwise be reached by
renaming a resource into its pattern first and retagging it after. An edit that
changes neither tags nor name needs no `tag`. A restricted or control-plane behavior is edited as admin, which covers
its tags.

Creating a behavior with tags (`model.create` with `tags`, a direct type
execution with `definitionTags`) is judged as an edit that adds them to an
untagged behavior: `write` on the behavior with its new tags, and `tag` on it
both without and with them. So creation is no way around the check above, and a
create that sets no tags needs no `tag`. A direct run is decided on the tags it
would create with. An existing behavior is never retagged by a create or a run.
`workflow.create` always creates an untagged workflow.

**Creating a workflow from a draft** (`workflow.create_from_draft`, sent by
`workflow create --from`) saves content in one step, so it is judged as
`workflow.create` followed by an edit from a workflow with no steps. In order:
`write` on the name, untagged; then the draft is parsed, with its name and id
already replaced; then, when it has tags, `write` and `tag` with them as above;
then whether the name is taken; then the run retention, each expression and each
step (`authorizeNewWorkflow`). A caller without `write` therefore gets the same
answer for a free name, a taken one and a broken draft. It also means that
someone whose `write` depends on a tag can't create the workflow, even when the
draft has that tag, as with `workflow.create`. The workflow that is checked is
the one that is saved. The warnings are not sent, and neither is the fact that
somebody reviewed it: the review protects the person who runs the command, and
serve relies only on its own checks. Running the method that drafts it is a
separate request, which needs `read` and `run` on the behavior.

A workflow step's `definitionTags` are the author's to declare, so
`workflow.edit` judges them when it adds or changes them: literal tags as above,
computed ones by `tag` on every behavior, since their value is known only when
the step runs. The check applies even when the behavior already exists, since
the step would tag it if it were deleted. While it does not exist, `run` must
allow it both untagged and with the literal tags, so the tags an author picks
never satisfy a grant on their own. Under `--steps-require-explicit-grant` the run's principal is
judged as well, so a run whose step, or a method's `runModel` call, creates a
tagged behavior needs `tag` on it besides `run`. If another caller creates the
behavior after that check, or deletes it, the run is judged again on what it is
about to run or create. Without that setting only the author is judged, so
computed tags that read run inputs are the runner's choice.

The prior tags are both the ones the edit loaded and the ones stored when it
saves, read again just before the save: an edit carrying tags it loaded before
someone else's retag would otherwise put the old tags back without a `tag`
check. When the stored resource is no longer found under the name and id the
edit loaded, the edit is judged a retag. The window between that read and the
save remains, as for every edit (edits take no lock).

By default a grant with `actions: [write]` also passes `tag` checks, so existing
grants keep their meaning. That leaves a tag-conditioned read grant open to
anyone who may write the resources it covers. Close it either way:

- **Require an explicit `tag` grant** (opt-in): `swamp serve
  --tag-requires-explicit-grant` (config key
  `auth.tag-requires-explicit-grant`, env var
  `SWAMP_TAG_REQUIRES_EXPLICIT_GRANT`) stops an allow grant on `write` from
  passing `tag`. It is independent of the `approve` and `signal` settings, off
  by default and per process. A deny on `write` always denies `tag`, setting or
  not, so turning it on can only narrow access. Grant `tag` where tags may
  change, scoped by a condition when needed; a name pattern also works, since
  a rename needs `tag` too.
- **Deny `tag`** without the setting: a deny grant on `tag` for the members
  whose reads depend on tags overrides the `tag` their `write` implies.

A self-service team that may label its own resources needs a `tag` grant whose
condition holds both before and after the change. Because a new resource counts
as untagged before it is created, `tags.team == "team-a"` alone does not let a member tag a new
behavior into team-a; `!("team" in tags) || tags.team == "team-a"` does, and
lets them claim any resource without a `team` tag. Keep data other teams must
not read away from untagged owners.

A data resource takes its owner's current name as well as its tags, so a `data:`
grant scoped by name has the same exposure: with `read` on `data:team-a-*` and
`write` on `model:*`, renaming another team's behavior to `team-a-x` exposes its
data. This predates the `tag` action. Since a rename needs `tag`, either way of
closing the retag above closes it too; without one, scope data reads by tag
conditions only together with one of them.

**Do not store a grant that names `tag` while an older build shares the
datastore**, for the reason given for `signal` above: a build from before this
action skips the whole grant, and every other action in it goes with it. A deny
on `write, tag` no longer denies `write` there, so the older build lets the
member edit what the grant was written to stop. Upgrade every host first, and
until then keep `tag` in a grant entry of its own, a deny above all.

An `AccessDecision` whose grant passed `approve` or `signal` only through `run`
carries `impliedBy: "run"`, and one that passed `tag` only through `write`
carries `impliedBy: "write"`. `swamp access check` and `swamp access can-i` show
them as `[implied by run]` and `[implied by write]`, and `can-i` without an
action lists an implied `approve` row and an implied `signal` row per `run`
grant, and an implied `tag` row per `write` grant. The server's `access.check`
and `access.can-i` responses report the policies as
`approveRequiresExplicitGrant`, `signalRequiresExplicitGrant` and
`tagRequiresExplicitGrant`.

Implementation: `src/domain/access/action.ts`,
`src/domain/access/grant_based_access_decision_service.ts`
(`runImpliesApprove`, `runImpliesSignal` and `writeImpliesTag` options,
`actionsCoveredBy`), `tagsChanged` in `src/domain/access/access_resources.ts`,
and `authorizeRetag` in `src/serve/handlers/shared.ts`, called from the
`model.edit` and `workflow.edit` handlers, and `creationTagResources` beside it
for creates, workflow steps and the step policy.

### Access resources

The `access` kind names the server's own control plane. Each name is one
resource, so a grant can hand out one right without `access:*`:

| Resource                                  | `read`                                                                           | `admin`                                            |
| ----------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------- |
| `access:*`                                | Every `read` below                                                               | Everything, and the fallback when no grant matches |
| `access:grant`, `access:group`            | `access.grant.list`, `access.group.list`                                         | —                                                  |
| `access:token`                            | `access.token.list`: name, principal, state, expiry and last use, never a secret | —                                                  |
| `access:worker`                           | `worker.list`, and the workers in `/api/v1/health`                               | —                                                  |
| `access:audit`                            | —                                                                                | `audit.*` requests                                 |
| `access:swamp/app-approval`               | The whole app catalog in `app.list`, read-only                                   | `app.approve`, `app.revoke`                        |
| `access:swamp/apps/<name>`                | List and open that app                                                           | —                                                  |
| `access:swamp/federation`                 | List and get members                                                             | Join tokens and member removal                     |
| `access:swamp/extension-update`           | —                                                                                | `extension.update` without `admin` on `model`      |
| `access:swamp/worker-token-rotate/<name>` | —                                                                                | `worker.token.rotate` of that token                |
| `access:swamp/repo-files`                 | `file.read`, `file.list`: any repository file outside the fixed exclusions       | —                                                  |
| `access:swamp/<record type>`              | Decided as `admin`                                                               | That control-plane record type                     |

Minting, revealing and revoking tokens, rotating server tokens,
`worker.queue.list`, `worker.lease.list` and `worker.token.list` stay on
`admin` on `access:*`: queued dispatches and leases name workflows and
behaviors the reader may not read, and worker tokens carry where their secrets
are kept.

Rotating one worker token through `worker.token.rotate` is `admin` on
`access:swamp/worker-token-rotate/<name>`, so a scheduled rotation needs no
`access:*`; a selector ending in `*` covers a prefix of names. The reply
carries the successor credential, so the grant is the power to enroll a worker
under that name: scope it to the tokens the job owns. The grant reaches no
other request. Reveal, revoke, mint, list and running the `rotate` method as a
behavior stay on `access:*`; a checkout rotating without `--server` writes
storage itself or, in team mode, is decided as `admin` on the
`swamp/enrollment-token` record. A caller that loses the reply either reveals
with `access:*` or rotates again, retiring the original token at once. An
`access:*` grant matches the resource, since `*` matches every access name, so
only a deny on the resource refuses an `access:*` admin; a wider grant such as
`admin` on `access:swamp/*` reaches it too. No ceiling can name the `access`
kind, so an integration or delegated token never rotates through it, and
`--restricted-commands` still applies first. The token name is the definition
name the rotation looks up, matched exactly. A grant of `read` on
`access:*` reaches token metadata and workers as well as grants and groups. A
deny of `read` on `access:worker` hides workers from an `access:*` admin in
`/api/v1/health` too, as it does from `worker.list`.

`admin` does not imply `read` on the same resource. A manager on
`access:swamp/app-approval` sees the catalog because `app.list` checks `admin`
there first, not through `read`.

`access:swamp/extension-update` updates extensions the lockfile already lists,
then reloads as any update does. An extension the lockfile no longer lists when
the install takes its lock, or a new version that declares a dependency the
lockfile does not list, is refused before anything is written, so the grant
never adds an extension; `extension.pull`, `install` and `rm` keep `admin` on
`model`. An update still runs the publisher's new code in serve, so the grant is
as trusted as the code it installs. It is a separate resource from `model`: a
deny of `admin` on `model` does not cancel it.

Implementation: `TOKEN_LIST_RESOURCE`, `WORKER_INVENTORY_RESOURCE` and
`workerTokenRotateResource` in `src/domain/access/access_resources.ts`,
`EXTENSION_UPDATE_RESOURCE` in `src/serve/handlers/admin_handlers.ts`,
`refuseUnlockedInstalls` in `src/libswamp/extensions/pull.ts`. Guard:
`integration/serve_read_only_inventory_test.ts`.

## Grant evaluation model

The `GrantBasedAccessDecisionService` runs the evaluation. For a (principal,
action, resource) triple:

1. **Resolve subjects**: the principal itself, local groups, IdP groups.
2. **Collect candidates**: every grant whose subject is in the list.
3. **Filter**: keep grants matching the resource selector, the action and,
   when the grant has a `methods` list, the request's method (see
   [Method scope](#method-scope)). Implied actions count:
   `run` implies `approve` and `signal`, and `write` implies `tag`, each except
   for allow grants when the server requires an explicit grant for that action.
4. **Partition**: split into deny and allow grants.
5. **Evaluate denies first**: check each deny's condition, if any. The first
   matching deny wins and the request is rejected.
6. **Evaluate allows**: check each allow's condition, if any. The first matching
   allow wins and the request proceeds.
7. **Service trigger defaults**: a `service` principal asking to `run` a
   `workflow` is allowed (decision grant id `builtin:service-trigger-default`).
   `service:lifecycle-timer` and `service:lifecycle-trigger` asking to `run` a
   behavior's method are allowed too (`builtin:lifecycle-timer-default`,
   `builtin:lifecycle-trigger-default`), so lifecycle timers and triggers fire
   with no grant (`src/domain/access/lifecycle_timer_default_grant.ts`). An
   admin-only type is judged as `admin` on `access`, which none of these
   defaults covers. They cover no other action or resource kind, so they never
   imply `approve` or `signal`: a lifecycle trigger that sends a signal needs an
   `allow` for `signal` on that workflow to `service:lifecycle-trigger`, and an
   event source one to `service:event-source`. A
   matching deny in step 5 overrides each.
8. **No match**: if an `admin` grant on `access:*` matches, the request proceeds
   (admin fallback). Otherwise it is denied by default.

**Admin on `access:*` is root.** It is the grant `--admins` creates, and the
admin fallback lets it run workflows, run any behavior including a
`command/shell` behavior with a command it chooses, and read data and vaults.
Explicit denies narrow it on the resources they name but cannot contain it: it
can mint a token for any principal, reveal any token and create or revoke
`method` grants, its own denies included. Only grants from grant files and
`--admins` are out of its reach (see [Grant sources](#grant-sources)). Give it
only to principals trusted with everything. `explain()` reports the fallback
exactly when `decide()` finds no grant, as a decision on the admin grant marked
`adminFallback` (`adminFallbackDecision` in
`src/domain/access/access_decision_service.ts`, which serve's own fallback
uses), so `swamp access check` and `swamp access can-i` show what serve
enforces.

**Deny-first**: a deny always beats an allow for the same subject, action and
resource. There is no other priority or ordering.

**Service trigger default**: the default is computed, not stored, so no grant
reconcile, reload or fleet version skew can remove it, and existing schedules and
webhooks keep running when authorization is added. `explain` and
`swamp access check --subject service:<id>` report it. To restrict trigger runs, add
deny grants: `deny run workflow:deploy` for `service:webhook` stops one
workflow, and a conditioned deny such as
`deny run workflow:* when name != "nightly"` for `service:scheduler` allows
only the named workflows.

A deny whose condition cannot be evaluated (for example a `tags.<key>` the
workflow does not have) refuses, so a broken restriction fails closed. Write tag
conditions defensively, e.g. `!("trigger" in tags) || tags.trigger != "webhook"`. In a mixed-version
fleet, instances older than the service principal skip `service:` grants when
loading policy; they also do not authorize trigger runs.

### Method scope

A grant's `methods` list scopes it to requests that name one of those methods.
An allow with a `methods` list matches only a request whose method is in the
list; a request that names no method is not admitted by it. A deny with a
`methods` list refuses a request whose method is in the list, and every request
that names no method, so a scoped deny cannot be stepped around by a request
that names none. A grant without `methods`, or with an empty list, is unscoped.

Which requests name a method:

- **Behaviors**: a method run, its cancel and attach, `model.method.describe`,
  and reads of what one run produced (`model.output.get`, `.data`, `.logs`,
  `model.method.history.get`, `.logs`, and output, history and usage search
  items). `model.get`, create, edit, delete, retag, validate and evaluate name
  none, so a scoped allow on a behavior does not let its holder read or change
  the definition.
- **Vaults**: every vault request names its verb, the request type without
  `vault.`: `get`, `describe`, `inspect`, `list-keys`, `read-secret`,
  `audit-trail`, `search`, `put`, `delete`, `annotate`, `create`, `edit`
  (rename and repair included) and `migrate`. Vault operations in a serve run
  use `get`, `list-keys`, `put`, `delete`, `annotate`, `describe` (annotation
  and refresh-hook reads) and `edit` (refresh-hook changes), so a `put`-only
  grant never sets a refresh hook.
- **Access**: a run of a control-plane or admin-only behavior names its method,
  so `allow admin access:* methods: [create]` admits running the grant
  behavior's `create` and nothing else; admin checks that are not a method run
  (restricted commands, the admin fallback) name none.
- **Workflows and data** never name a method.

Datastore commits that a run saves (`data.save`, `data.append`, `output.save`)
and partition uploads name no method, but any method a scoped run allow covers
could have made them, so they are decided as any method
(`AccessResource.anyMethod`, set only in
`src/domain/datastore_v3/commit_authorization.ts`): a scoped run allow admits
them. A scoped deny still refuses them, because the commit cannot show which
method ran; a member's local run is not authorized by serve, so the commit is
the only point where the deny applies. A behavior with a scoped deny for a
member therefore takes no data or output commits from that member's runs.

`swamp access grant create` refuses `methods` on a workflow or data grant and a
vault method that is not a vault verb. A grant file or stored grant with them
still loads, with a warning, and its allow matches nothing.

### Condition evaluation

Grant conditions are CEL expressions evaluated in the sealed grant-condition
environment (see `design/enablers/expressions.md`, surface 3). Variables by
resource kind:

| Resource kind | Available fields                                             |
| ------------- | ------------------------------------------------------------ |
| `workflow`    | `name`, `tags`, `collective`, `run` (approve only)           |
| `model`       | `name`, `modelType`, `tags`, `collective`, `methodName`      |
| `data`        | `name`, `ns`, `tags`, `owner`                                |
| `access`      | `name`                                                       |
| `vault`       | `name`, `key`                                                |
| `workspace`   | `name`                                                       |
| `workspace-log` | `name`                                                     |

Every kind can also use `client`, `principal.sub`, `principal.groups` and
`principal.collectives`.

The same variable list (`src/domain/access/condition_fields.ts`) serves grant
validation and the runtime evaluator. `methodName` is a request field: only
method requests (a method run, its cancel and attach, output and method-run
items) carry it, and a request without one evaluates it as `""`, so a condition
on it simply does not match. A vault's `key` is a request field too: the
secret a request names (`put`, `read-secret`, `delete`, ...), `""` on one that
names none. `collective` and `owner` are declared but serve does not supply them
yet: a deny that references them refuses every request of its kind, an allow
never matches, and loading the policy logs a warning naming each such grant.

`client` is a request field holding the token's `<kind>:<id>`. A token with no
client reads as `direct:`, so `client.startsWith("direct:")` holds for it and
`client != "integration:slack"` does not refuse it. Unlike a resource field it
decides on kind-level checks and operations over every resource. Writing a grant
refuses a literal no token can hold, and warns on a literal `direct:` id, since a
direct id is not a boundary. Type and schema endpoints only look for an allow, so
a client deny does not hide type definitions. Client conditions never narrow a
run: `run` on a workflow or behavior delegates use of what it touches, so inside
a run `client` reads as `direct:`. To keep an integration out of a workflow, deny
`run` on it. A vault deny on the client stops direct requests only. That leaves
one known limit: a secret an integration names in behavior inputs resolves in the
run, so a client deny does not stop it until caller inputs act as the caller
(swamp-club#4479). A vault allow on the client warns when written: it limits the
subject's runs like any vault allow, and a condition requiring an integration
never matches there.

`run` describes the run an `approve` decision acts on, and covers `reject`, which
is decided as `approve`: `run.initiator.kind`, `run.initiator.id`,
`run.initiator.sub` and `run.serveDriven`. A user's `sub` is their id, so it
compares directly with `principal.sub`. A service run's `sub` is empty, since no
person started it and no principal's id is empty, so anyone with `approve` can
decide it. A run with no usable initiator (none recorded, `ghost`, or text that
does not parse) has no `run` at all, so a deny needing it refuses and an allow
needing it does not match. A grant naming `run` on any other action is refused
when written, because no other decision can supply it, including `[run]` and
`[approve, read]`. So is a path `run` does not have, such as
`run.initiatr.sub`, and a condition whose types cannot evaluate (see below). A
stored grant that reaches a node anyway warns at load and decides by the rules
here.

**Missing fields fail closed** (swamp-club#2675). Serve authorizes every
resource with all of its resource fields — `tags` is `{}` and `ns` is `""` when
the resource has none, and `name` is always the resource name. A condition that
references a resource field the resource does not carry cannot be evaluated: a
deny that needs it refuses, and an allow that needs it does not match. The check
is structural — the fields a condition references are read from its parsed
expression — never inferred from an error message.

**A condition that errors fails closed.** Authorization does not read an error as
no match: a deny whose condition errors at decision time refuses, whatever allow
applies, and an allow whose condition errors does not match, so it grants
nothing. `access check` and `access can-i` report the same. An unmatched request
can still reach the admin fallback.

This covers reading a tag the resource does not have. A deny on `tags.env ==
"prod"` refuses `prod` resources and every resource with no `env` tag, in reads
and listings too. A resource being created has no tags, so such a deny on `write`
refuses creating one. A vault request is decided as a data resource with no tags,
so such a data deny also refuses that subject's vault requests, `vault.search`
included. To apply a deny only to resources carrying the tag, guard it: `"env" in
tags && tags.env == "prod"`, or `has(tags.env) && ...`.

A check on a resource kind as a whole (`kindResource`: type and schema
endpoints, extensions, datastores) touches no resource, so a condition on
resource fields decides nothing there; it is not an error.

**Types are checked when a condition is written.** A condition is checked against
declared types, without evaluating it, so a part a decision would skip is checked
too: `run.initiator.kind`, `.id` and `.sub`, `principal.sub`, `client` and tag
values are strings, `run.serveDriven` is a bool, and `principal.groups` and
`principal.collectives` are lists of strings. `principal.email` is never supplied.
A condition fails the check if its types cannot evaluate, or if it gives anything
but true or false. One naming `run` or `client` also fails on `dyn()`, and on
converting a `run` or `client` value with `int`, `uint`, `double`, `bool`,
`timestamp` or `duration`.

| Where the condition is                     | Names `run` or `client`                               | Names neither                                |
| ------------------------------------------ | ----------------------------------------------------- | -------------------------------------------- |
| `access grant create`, `@swamp/grant` create | Refused                                               | Refused                                      |
| Grant file                                 | Refused: the whole file, as any grant file error      | Warning from `serve check-config`; it loads  |
| Stored grant                               | Warning when serve loads it; decides as evaluated     | Warning when serve loads it; decides as evaluated |

A stored grant is never rewritten or dropped. The warning appears once per grant
per serve process, and again after a restart or when the grant changes, in the
serve log only. Fix a grant written by a method by revoking it and writing it
again, and one from a file by editing the file. A deny reading a tag with no guard
warns at `access grant create`, from `serve check-config` for a grant file, and
when serve loads it, and is never refused for that. That warning looks for
an `in` or `has` on the same tag anywhere in the condition, so it does not prove
the guard is in the right place.

The check cannot catch everything, and a condition that passes is not proven to
decide as intended:

- A wrong-typed stored condition can evaluate to false rather than erroring, such
  as a comparison of different types. As a deny it never fires, and `access check`
  reports allow with no mention of it. The load warning is the only signal.
- Failures that depend on values still pass, and refuse at decision time as a
  deny: a division by zero, an index out of range, a converted tag, a value
  converted after `cel.bind` renamed it, or a tag no guard covers.
- A comparison of `run.initiator` with a map type-checks, and matches only a map
  holding all three of its keys.
- An admin's direct commit of a grant record to the datastore, such as from an
  older CLI, is not validated when it lands. The load warning reports it.

Check what a condition does on a real resource with `access check` before relying
on it.

Each request has an **aggregate condition budget** of 100 CEL evaluations. If it
runs out, the request is denied whatever grants remain.

Implementation: `src/domain/access/grant_based_access_decision_service.ts`,
`src/domain/access/policy_snapshot.ts`.

### Who can cancel a run

A cancel of one workflow run, by `swamp workflow cancel --run --server`
(`POST /api/v1/cancel/workflow-run/<id>`) or the `workflow.cancel` request the
dashboard uses, needs `run` on the run's workflow, for any run of it: there is no
per-run ownership, and a person with `approve` could end the run by rejecting it
anyway. It is decided on the workflow of what would be aborted, not on a stored
record while something holds that run id. A condition cannot narrow it, since `run`
is not available to a `run` decision. To keep cancel admin-only, list
`workflow.cancel` in `--restricted-commands`, which binds both routes. `deny run`
also stops a cancel, but stops starting the workflow too.

A refused caller, a missing run, a finished run and another workflow's run get the
same not-found reply, on each route. Cancelling a parent also cancels the suspended
children it waited on, on workflows where the caller holds no grant; the reply names
a child only to a reader of its workflow. The audit log records the caller on the
parent's event and names them in the reason of each child's system event.

What stays different, and why:

| Route                                       | Needs                                                  | Why                                                       |
| ------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------- |
| `POST /api/v1/cancel` (bulk)                | `admin` on `access:*`                                  | It reaches every run                                      |
| `POST /api/v1/cancel/method-run/<id>`       | `admin` on `access:*`                                  | No CLI uses it; the WebSocket `cancel` takes `run`        |
| `POST /api/v1/cancel/workflow-run/<id>`     | `admin` on `access:*`, or `run` on the run's workflow  | An admin denied `run` keeps it, as before this rule       |
| `workflow.cancel`                           | `run` on the run's workflow                            | An admin denied `run` is refused, as `run` decides here   |

A follower authenticates a per-run cancel and forwards it with the caller's own
credentials, so the leader decides and records it, on its policy and records.

### Datastore maintenance requests

`datastore.claim`, `datastore.release` and `datastore.history.compact` (`swamp
datastore compact --history --server`) need `admin` on `access:*`. Serve decides
this before any other work, so a refused history compaction never waits on the
maintenance timer. A follower forwards each one to the leader with the caller's
credentials. The audit log records a history compaction as resource kind
`datastore`, name `history`.

`datastore.log` (`swamp datastore log --server`) also needs `admin` on
`access:*`: a commit names subjects a member's data-read grants may not cover,
and the listing does not filter by them. A follower forwards it to the leader,
and the audit log records it as resource kind `datastore`, name `log`.

### Separation of duties

To forbid self-approval, write a `deny`, once for each subject that holds `run`,
`approve` or `admin`:

```yaml
- subject: "group:approvers"
  effect: deny
  actions: [approve]
  resource: "workflow:@acme/*"
  condition: "principal.sub == run.initiator.sub"
- subject: "user:3f2a9c1e"
  effect: deny
  actions: [approve]
  resource: "workflow:@acme/*"
  condition: "principal.sub == run.initiator.sub"
```

Prefer people or local groups here. A deny written for an `idp-group:` or
`collective:` subject also covers a token minted for a member, but only once the
member has signed in or linked on this serve (see
[Minted tokens borrow memberships](#minted-tokens-borrow-memberships)). A member
who never has can still approve their own run with that token. A person or a
local group matches every token the member holds. In OAuth mode a grant file can
name the person as `username:<name>`; see
[Usernames in grant files](#usernames-in-grant-files).

An `allow` conditioned on the initiator is not enough. `run` implies `approve`
unless serve requires an explicit grant, and an unmatched request still reaches
the admin fallback. A deny only binds the subjects it names: there is no wildcard
subject.

A person refused on their own run sees that they are denied `approve`, and the
audit event names the grant and the client. The gate keeps waiting, for someone
else to decide, and the person can still cancel the run with `run` (see "Who can
cancel a run"). Finish or cancel suspended runs with no usable initiator before
writing such a deny: nobody it covers can decide them, and anyone with `run` on
the workflow can cancel them.

**Approve and reject decide twice.** Before any run is read, `run` is pending: a
deny on it waits and an allow on it counts as possible, so a caller with no right
to decide gets the same reply whether or not the run exists, and no run is read.
Then, inside the run's claim and before anything is written, the decision is made
on the record it will act on. A caller holding only a run-conditional allow can
therefore tell refused from not found; they hold `approve` on that workflow.

`access.can-i`, `access.check` and `workflow.approvals` follow the same split.
An explanation that names no run marks each decision needing one `dependsOn`, and
`workflow.approvals` sets `canDecide` per run, with
`canDecideReason: grant-condition` when the caller could decide other runs of the
workflow but not this one. It also sets `canCancel` and `canResume` per row and on
`parentRun`, unaudited, and `swamp workflow approvals` offers only the commands
those allow. `canCancel` answers for `swamp workflow cancel --server`.

**What self-approval guarantees:**

| Run                                     | Guarantee                                                                                                                                          |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Serve-driven                            | Holds: the initiator is the authenticated principal                                                                                                |
| Member-driven, written since #4454      | The initiator is checked, but a gate never binds the runner against their will (see the threat model): a modified CLI skips it                    |
| Child of a member-driven run            | Can be misattributed: any caller with `run` on an active parent's workflow can write a child naming the parent's initiator, and then approve it    |
| Recorded before #4454                   | Self-reported, and cannot be told apart from a checked one                                                                                         |
| No usable initiator                     | Fails closed                                                                                                                                       |
| Older CLI during an upgrade window      | Not weakened: serve refuses the record and the work is run again                                                                                   |
| `auth: none`                            | None: grants are never consulted, and `decidedBy` comes from the client                                                                            |

An operator who needs more can add `|| !run.serveDriven` to the deny. Only serve
can set what `serveDriven` reads, so a member's record cannot claim it. This also
refuses legitimate approvals of member-driven runs.

**Upgrade first.** Write a grant naming `client` or `run` only once every serve
instance runs a release that supports them. An older instance treats such a deny
as undecided, so it does not fire and any allow still applies, and it refuses to
load such an entry from a grant file. Approve is decided on the leader, so an
older leader misses self-approval; reads are decided where they arrive, so an
older follower misses client denies on reads. Do not downgrade while such a grant
exists.

Failing closed on a condition that errors takes effect per instance, so a mixed
fleet decides differently until every instance is upgraded: an older one skips the
deny, a newer one refuses. Before upgrading, run `swamp serve check-config` with
the new binary, since a grant file holding a refused condition stops serve
starting. Review deny grants that read a tag and guard any that should not apply
to untagged resources. A stored grant's warnings appear only once a new instance
has loaded it, so `access grant list` is the way to find them beforehand. An older
CLI and an older serve together still accept what this release refuses, so upgrade
serve before relying on the refusal.

Review stored denies on `admin` too. One whose condition always errors, such as one
reading `principal.email`, did nothing before and now refuses its subjects `admin`,
including the access to revoke it. If those subjects hold every admin, nobody can
revoke it through serve, so fix it before upgrading.

The read-access fingerprint changes with this rule, so a member's local copy of a
serve datastore resets once on the first command after the upgrade, and copies
filtered under the old rule do not keep what a deny now refuses. While instances of
both versions answer, the fingerprint differs between them; the reset cooldown
limits how often a copy rebuilds.

Implementation: `withRunCondition` and `withRunPending` in
`src/domain/access/access_resources.ts`, `AccessResource.pending` in
`src/domain/access/access_decision_service.ts`, and `runDecisionGuard` in
`src/serve/handlers/workflow_handlers.ts`.

## PolicySnapshot lifecycle

The `PolicySnapshot` is the in-memory aggregate of all active grants and groups.
It loads at serve startup and is rebuilt when grant or group behavior data
changes.

1. **Initial load**: `PolicySnapshotLoader.load()` reads every `swamp/grant` and
   `swamp/group` data record from the repository.
2. **Auto-rebuild**: the loader subscribes to `ModelCreated`, `ModelUpdated`,
   `DefinitionCreated` and `DefinitionUpdated`. When a grant or group behavior
   changes, it rebuilds after a 500 ms debounce.
3. **Peer changes**: an `AccessDataPoller` reloads, in either reload mode,
   when another process changed `data/swamp/grant` or `data/swamp/group`. It
   checks every `--datastore-poll-interval` (default 30 s)
   (`src/serve/access_data_poller.ts`). With a remote datastore it pulls those
   directories and reloads when the pull changed anything. On a v2 filesystem
   datastore, where serve instances share the files and nothing is pulled, it
   fingerprints the record directories instead
   (`src/serve/filesystem_access_data_change_source.ts`, swamp-club#3371). Only
   `grant-main` and `group-main` are watched, the data the loader reads. A
   record whose new versions are all ones the instance's own `ModelUpdated`
   events named (`dataVersions`) is its own write and stays staged in manual
   mode, as a pull never returns the puller's own writes. Every method run
   publishes that event, and so do serve's own access writes: an
   `access reload`, the boot reconcile, the grants auto-reload, admin grant
   materialization and delegation records (swamp-club#4767). Versions are
   reserved with an exclusive directory create, so an event can never name a
   version a peer wrote. Anything else, including a local CLI write, is a
   peer change, so a grant written by `swamp access grant create` without
   `--server` reaches a running serve at its next poll in both
   `--grant-reload` modes (a direct write to a v3 datastore is refused while
   serve runs); one written with `--server`, or an
   `access reload --server`, is in force when the command returns, and
   `access reload` without `--server` reloads only the CLI's own snapshot.
   A peer change refreshes only the catalog rows of the types the
   poller watches (`DataQueryService.refreshTypes`), never the whole data
   catalog; a refresh that fails falls back to invalidating the catalog. Serve
   holds a v3 datastore's writer lease for its whole life, so no other process
   writes it, and it runs no poller.
4. **Team followers** (swamp-club#4496): a follower enforces the policy its
   leader enforces, not one it builds from the latest grants. After every
   build, and after a reload changes `run-implies-approve`,
   `run-implies-signal` or `write-implies-tag`, a v3 leader's
   `PolicyReleasePublisher` writes the grants and groups it enforces, with
   those settings, to the serve-only `swamp/policy-release` record, once per
   change of lease fence or content (`src/serve/policy_release_publisher.ts`).
   A follower enforces a release only from a commit with no principal under
   the current leader's fence, so a forged one is never applied; until it has
   one from the current leader (an older leader in a rolling upgrade, or a new
   leader's first release not landed yet) it rebuilds on each grant or group
   commit as before, after first adopting the head release if it now matches
   (one refused before the follower knew its leader's fence). While it follows releases, a grant or group commit is
   applied fail-safe (`narrowedPolicy` in `src/domain/access/policy_release.ts`):
   an allow holds only if it is unchanged in both the release and the latest
   grants, every deny from either holds, and group members narrow for the
   allows naming the group while its denies follow every member either side
   had (a worker, which no grant can name, keeps the release's membership). A
   release is itself narrowed against the latest grants when it is applied, so
   one built before a revoke never brings the revoked grant back. So a revoke, a new deny or a removed member applies at once even if the
   leader's release write is stuck, and a widening waits for the release; a
   held narrowing makes a follower stricter than its leader until then. Other
   control-plane commits (workers, leases, tokens) never rebuild a policy.
   What follows from this:
   - under `--grant-reload manual` only the grant and group writes serve runs
     itself are held (its grant-file reconciles); a forwarded member commit
     rebuilds the leader's policy at once, which also releases its own held
     writes, and so does a run of the grant or group behavior through serve
     (`swamp access grant create`/`revoke`, group commands, with `--server`):
     serve rebuilds before it answers the run, and a failed rebuild fails it,
     so a grant reported created is in force (on a follower the run narrows the
     leader's release, and a widening waits for the leader's next release);
   - a follower lags its leader by the time to apply the release commit, and a
     follower's own `--grant-reload` has no effect on what it enforces;
   - a takeover releases held changes, as a leader restart does: the new
     leader reconciles grant files and builds from the latest grants.
5. **OAuth group refresh**: a `CollectiveRefreshService` re-fetches each
   logged-in user's collectives every `--group-refresh-interval`
   (`src/serve/collective_refresh_service.ts`); the next session revalidation
   pass closes connections whose admission lapsed (see [Admission](#admission)). It applies a userinfo answer
   only when its subject matches the token's principal; otherwise it keeps the
   token's snapshot and logs a warning.
6. **Unreadable records** (swamp-club#3386): a grant or group record that exists
   but cannot be read (a directory or file this process may not read, such as
   one a peer wrote with a restrictive umask or another uid) or whose JSON does
   not parse never vanishes silently. `findAllForType` reports each data name it
   skips, or the model directory when it cannot list it, and still returns the
   model's other data. The loader treats a skipped model directory, or its
   `grant-main` or `group-main`, like a content read that failed. Other data a
   grant or group model keeps, such as a method-summary report, is not access
   data: one that fails neither fails the record nor is named in its fix.

   The first build of a loader has no earlier version to fall back on, so it
   fails closed: it throws `UnreadableAccessRecordsError`, and serve refuses to
   start, as do `swamp access reload` and `swamp access check`. Serve's boot
   reconcilers of file and admin grants run before that build and read every
   stored grant's `grant-main` (`readStoredGrants`,
   `src/domain/access/stored_grant_reader.ts`), never the other data a grant
   model keeps. Reconciling without a grant they cannot load could duplicate or
   orphan it, so one that cannot be read, is corrupt or fails validation, or
   whose model directory cannot be listed, makes them throw the same error
   before they write anything. A record that cannot be loaded may be a deny, and
   the loader cannot tell. The error lists each record with its fix:
   - corrupt (its JSON or metadata does not parse, or its `metadata.yaml` is
     empty): it never loads by itself, so the error names the command that
     removes it, `swamp data delete <model-id> grant-main -y` (`group-main` for
     a group). An orphaned record (`@swamp/grant`, `@swamp/group`) has no
     definition that command can reach, so the error names its directory,
     `data/@swamp/grant/<model-id>`, instead;
   - unrecognised (it parses, but its grant, group or metadata fails this
     build's validation): a newer swamp may have written it, so the error says
     to upgrade first and only otherwise to remove it;
   - unreadable (reading it failed: a filesystem error such as
     `PermissionDenied`, any error from a remote read, or content or
     `metadata.yaml` gone missing from a record read before): give the process
     read access and retry. A record never read whose content or metadata is
     missing is mid-write and skipped, as before.

   A record is classed by where it failed, not by its error's class: a remote
   read that fails with a parse error is still unreadable, since the next read
   may succeed.

   This applies to allows too, so a datastore with one damaged record of any
   kind stops these commands until it is fixed, where earlier releases skipped
   it.

   Every later build succeeds:
   - a grant whose last-known version, read by an earlier build of this process,
     was an active deny stays in force (fail closed);
   - any other grant is left out. Leaving out an allow is fail safe. A deny that
     appeared after the first build and was never read cannot be enforced, and
     the error log says so;
   - a group keeps its last-known members, so deny grants on it still apply, and
     allow grants to the group are suspended, so a member removed in the version
     that cannot be read gets no allow through the group. Allow conditions that
     test membership of the group still see the last-known members. A group
     never read is left out.

   Each record is logged at error once, with its fix when it is corrupt or
   unrecognised, at debug while it stays the same, and at info once it reads
   again. A record stays the same while its outcome and error class do, so an
   error message that varies (a remote request id) does not repeat the error
   line. `PolicySnapshotLoader.unreadable` lists the records the last successful
   build could not read, whoever ran it (the boot load, an auto-mode rebuild,
   the reload endpoint, the poller). The poller rebuilds every cycle while that
   list holds an unreadable record, because the filesystem change source cannot
   see a file turning readable again (a mode change moves only its ctime) and a
   remote datastore's read can fail for one cycle. A corrupt or unrecognised
   record is not retried: it never reads by itself, and the write that fixes it
   is a change. A record read before whose content stays missing is retried
   every cycle until it is removed. A rebuild that finds the same unreadable
   records and loads the same grants and groups as the last one logs its
   snapshot line at debug and skips the unsupplied-field warnings; one that
   loads a peer's change logs and warns as usual. The change source fingerprints
   each directory or entry it cannot read as its error and keeps walking
   everything beside it, so an unreadable old version never hides a new version
   of the record, and every other record is still compared. A build that throws
   (a grant or group type directory, canonical or orphaned, that cannot be
   listed) keeps the previous snapshot and last-known records. Builds run one at
   a time, whoever asks for them, so an older build never commits over a newer
   one; a read that never returns therefore holds every later build, the
   poller's and the reload endpoint's included. The poller logs a failed cycle
   at warning, and from the third consecutive failure on at error, saying other
   processes' grant and revoke changes are not being applied; it logs recovery
   at info.

The `GrantBasedAccessDecisionService` picks up a rebuilt snapshot on the next
request. There is no per-request locking or snapshot versioning.

Implementation: `src/domain/access/policy_snapshot_loader.ts`.

## Collection operations and grant-scoped filtering

Single-resource operations (`model.get`, `workflow.run`, `data.get`) authorize
against the named resource, for example `model:@acme/deploy`. Collection
operations (`model.search`, `workflow.search`, `data.search`, `data.query`, and
their history, output and approval variants) return many results and cannot
name one up front.

These handlers run the query, then keep only the items the caller may read. Each
item is judged on the resources that own it now, looked up by id rather than by
the name recorded when it was written, with every resource field present
(`CanonicalResources`): a behavior item on its definition, an output or method
run on every behavior declaring its behavior id (a copy shares its outputs and
data) together with the method it ran, a data item on every owning behavior —
or, for workflow-scope data, its workflow — and a run or approval on its
workflow. An item with several owners is kept only when all of them are allowed.
With `model:@acme/*`, `behavior search` shows only matching behaviors. With
`model:*` it shows everything. With no `read` grant for the kind, the request is
refused.

Serve finds an id's owners through a definition index it keeps between requests
(`DefinitionIdIndex`, swamp-club#3968), instead of reading every definition,
auto-definitions included, on each request. The index records which file
declares which id and which name, and for each regular file the name, type and
tags naming and authorizing read of it. A direct-type workflow step in serve looks its
definition name up across every type in the same index (swamp-club#4037), so a
step whose definition does not exist yet does not read every definition to find
that out. A workflow step by name, a direct-type step's access check, a
`modelMethod` call in a guard or assert, and the check whether a step's
definition is an auto-definition read the same index, in serve and in the CLI's
`workflow run` and `workflow resume`, which keep an index of their own for the
command (swamp-club#5611); serve's other lookups by name still read the
definitions themselves. A
definition file serve cannot read fails those steps' lookups, as it fails the
owner check, until it is fixed or removed. Each request first checks the stat of
every definition directory. A directory whose stat moved, or was less than 2 s
old when it was last listed, is listed again. The listing stats its files and
reads only those whose own stat moved (or was that recent when read), except a
regular file named after the name it declares (`<name>.yaml`, as a save names a
definition whose name is filename-safe) whose stat was settled: that file is kept without a stat (swamp-club#4307),
so a write costs a stat of the files it added, not of every file beside them.
Deciding when a stat is taken keeps a write that lands in the same clock tick as
a listing from hiding behind a stat that only later looks old. The request then stats each owner's file, and
reads it only when that stat moved, was less than 2 s old, reports neither a
ctime nor an inode, or the file is a symlink (swamp-club#4231). A rewrite moves the stat's mtime, ctime, size or inode,
so owners are judged on the names and tags stored now. Creating, removing or renaming a definition file moves its
directory's stat, so a new or removed file is seen by the next request, whichever
process wrote it. swamp's saves and a v3 datastore's pulls replace a file by
renaming a new one over it, and a datastore extension's pull creates one. A kept
file replaced under its own name is seen by a lookup of the id or name it
declared before, which reads it, and by the next lookup by id that finds nothing,
which first stats every kept file; otherwise shortly after 30 s, since a
request at least 30 s after the last such pass starts a sweep that stats every
kept file. The sweep runs apart from requests, one at a time, and a request
does not wait for it. A lookup by name or id outside an owner lookup (a
workflow step's definition, `findById`, `model.get`) does not relist an
auto-definition directory of at least 1,000 files and no subdirectories that
was listed less than 30 s before (swamp-club#5551): it reads the files it finds
at lookup, as always, and a miss decides without a relist where it can. A name
that is filename-safe is looked for only as `<name>.yaml` in each such
directory, the file a save writes it to; any other name, and a lookup by id
that finds nothing, relists every directory that moved and looks again. So for
up to 30 s such a lookup may not see, in such a directory, a definition saved
in a file not named after its name, a new subdirectory, or a new copy of a name
or id it already finds elsewhere. An owner lookup is never deferred: an item
with several owners is kept only when all are allowed, so it relists every
directory that moved before it answers. A definition serve itself saves through
its definition repository, or through the auto-definition repository a
workflow step or a method run creates a direct-type definition with, is added
to the index as it is saved (or, if that directory is being listed, once the
listing commits), so the lookup after the save finds it without a relist. A file that failed to
parse, a file a lookup found rewritten, and a
symlinked definition (whose target may sit in another directory) are stat'ed on
every request, so changes to them made in place are seen too. Two changes wait.
A kept file replaced to declare an id another file declares, or a name it is not
stored under, waits up to 30 s. A regular file that declares an id, overwritten
in place to declare another (by hand, or by a datastore extension that
overwrites files in place), waits for its directory's next change and then up to
30 s, or for a lookup of the id it declared. Until then the file is not an owner
of its new id, which fails open: a deny that this copy
would bring, by its name or its tags, does not apply. Making that change needs
write access to the definitions, which can change any owner's file itself, so
it grants nothing more. A filesystem that does not update directory mtimes
would hide new files until serve restarts; no supported datastore is known to.
Outside serve (the CLI, tests) each request still scans.

A `*` resource name never matches a name-scoped deny, so no request over many
resources is authorized as `*` (swamp-club#2675):

- `model.validate`, `workflow.validate` and `workflow.evaluate` without a name
  run only over the behaviors or workflows the caller may read. A workflow file
  that fails to parse is judged on the name it declares with no tags, since its
  tags cannot be read, so a tag-conditioned deny does not hide it.
  `model.evaluate` without a name evaluates every behavior, since evaluation
  orders them all in one dependency graph, but returns only the readable ones,
  each judged on its stored definition before evaluation, as a named
  `model.evaluate` is (swamp-club#4090): a tag can hold an expression.
- `model.evaluate` and `workflow.evaluate` are admitted on `read` but save an
  evaluation only when the caller may `run` the behavior or workflow, as the
  runs that write the same files are decided (swamp-club#3940): `admin` for a
  restricted or control-plane behavior type. With or without a name, the
  decision is made on the stored definition, before evaluation. A
  `--last-evaluated` run replays the saved file, and a workflow's records the
  inputs it was evaluated with, so a reader could otherwise choose what a
  runner executes. A reader gets the evaluation back with `saved: false` and no
  `outputPath`. Evaluate has no method, so a `run` grant conditioned on
  `methodName` does not let it save. A file saved before this rule records no
  producer and is not told apart: a run without `--last-evaluated`, or an
  evaluate by a caller who may run, rewrites it.
- `data.query` drops unreadable records inside the query, before the limit,
  `limited` and any `select` projection are computed.
- Reports are data: `report.get` and `report.search` cover only reports whose
  owner the caller may read as `data`, and a named `--model` or `--workflow` is
  authorized first. The ambiguity error of `report.get` lists only readable
  owners.
- `vault.audit-trail` without a vault, and `vault.search`, keep only the
  vaults the caller may read under the request rule in [Vaults](#vaults); the
  limit applies after filtering.
- `data.gc`, `data.prune`, `run.gc` and `summarise` reach every resource and
  cannot be narrowed, so they need the action on every resource of each kind
  they touch: any deny grant that applies to the caller for the kind and action
  refuses them, whatever its pattern or `methods` list, unless its condition
  reads only the principal and does not hold for this caller (`decideAll`);
  the refusal names the grant and says when it is conditional.

`access.can-i` and `access.check` explain a decision the way a request would
make it: a concrete behavior, data or workflow name is resolved to the resource
it names with all of its fields; a pattern with a wildcard names no single
resource and is explained as a check on the kind, where conditions on resource
fields decide nothing.

Endpoints that return only type definitions or schemas (`model.type.search`,
`model.type.describe`, `workflow.schema`, `report.type.search`,
`report.describe`, `vault.type.search`) need at least one `read` grant for the
kind, or check the kind itself, and do not filter per item. For the vault
endpoints a `read` grant on `data` or on `vault` counts.

Implementation: `filterByResources`, `resourceDecider`, `authorizeAnyOrReject`
and `authorizeAllOrReject` in `src/serve/handlers/shared.ts`;
`CanonicalResources` in `src/serve/handlers/resource_resolution.ts`. Guards:
`integration/serve_condition_fields_conformance_test.ts`, which classifies every
request type, and the `*` rule in
`integration/serve_canonical_authorization_rules_test.ts`.

## Control-plane records

The control plane stores its own records as behavior data beside user behaviors:
`swamp/grant`, `swamp/group`, `swamp/server-token` and `swamp/integration` for
access control, and
`swamp/enrollment-token`, `swamp/worker`, `swamp/step-lease`,
`swamp/pending-dispatch` and `swamp/fleet-probe` for the worker fleet
(`CONTROL_PLANE_MODEL_TYPES`). They are never user data. A grant record is the
policy itself, a token record names its principal, expiry and the vault key
holding its secret, and a group record lists its members (swamp-club#2756).

- **Owned by the access kind.** Serve authorizes any behavior or data resource
  of a control-plane type as the access resource named by its normalized type,
  `access:swamp/grant` for example, not as `model:<name>` or `data:<name>`. The
  resource name is the type, so selectors match it; its fields are the record's
  own (`name`, `modelType`, `tags` of its behavior), so a condition naming one
  grant or token still decides on that record. `modelAccessResource` and
  `CanonicalResources` make that mapping, so it holds on every path that goes
  through them: `data.get`, `data.list`, `data.versions`, `data.delete`,
  `data.rename`, `data.search`, `data.query`, reports, workflow-history step
  data, `model.get`, `model.edit` (before and after the edit), `model.output.*`
  and `model.method.history.*`. An owner no longer found is judged on its
  recorded type — a data item's or output's owner, and the behavior of a run
  whose cancel or attach arrives after its definition was deleted (the run
  records its behavior type) — and method run and create gate every
  control-plane type as admin.
- **Forwarded commits.** Serve's datastore API (team mode, swamp-club#3915)
  decides every op on a control-plane behavior, and every control-plane
  intent (`grant.*`, `token.*`, …), as `admin` on the record, including a
  grant written as plain data. A key that lands in a control-plane behavior's
  paths under another behavior's intent is refused whoever sends it, and a
  landed control-plane commit reloads the policy snapshot. Every other
  forwarded write is decided as serve's handlers decide the same write, its
  content checked as theirs is (swamp-club#3922). See "Team mode: serve's
  datastore API" in `design/enablers/datastores.md`.
- **Run control.** `approve`, `reject` and `signal` are decided only by serve's
  handlers, which authorise the caller and record the decision. A forwarded run
  record may carry a decision serve holds and never makes one, so holding
  `approve` or `signal` lets no record carry a decision (swamp-club#4245). A
  serve-mode checkout sends these commands to the handlers, and `cancel --run` of
  a run it does not drive. See "Run records: the threat model" below.
- **Decided as admin.** The decision service decides every action on a
  control-plane record as `admin`, whatever the request asked for
  (`isControlPlaneRecordResource`). So `read`, `write` or `run` on `data:*` or
  `model:*` never reaches these records: single-resource requests are refused,
  naming `admin` on `access:swamp/<type>`, and collections leave the records
  out. `admin` on `access:*` reaches them. A narrower grant such as `admin`
  on `access:swamp/*` or `access:swamp/grant` reaches them on single-record
  reads and writes, but not everywhere: `model.method.run` and `model.create`
  on a control-plane type check `admin` on `access:*` itself, and the
  collection requests (`data.search`, `data.query`) first need some `read`
  grant on `data`, so such a caller also needs one to see records in a
  collection. Where a record is recorded under a control-plane type, its
  access record is always among its owners, even when a user definition now
  shares its id. The full type is the
  resource name so it can never collide with `access:grant` and
  `access:group`, which `access.grant.list` and `access.group.list` still
  authorize as `read`.
- **Not addressable from expressions.** The CEL data namespace passes the
  control-plane types, bare and `@`-prefixed as they can be stored
  (`CONTROL_PLANE_STORED_TYPES`), to `DataQueryService` as `excludeModelTypes`, which
  drops them in SQL before the predicate, the limit or a `select` projection
  runs, so no predicate reaches them. `model.<name>` and its orphan-data
  fallback skip them. `workers.connected()` keeps its own read of worker
  state. This holds wherever expressions are evaluated, locally too.
- **Existence is not hidden.** A caller asking `data.get` for a control-plane
  behavior's name is refused, where a name that matches nothing reports not
  found, so the caller learns that the name exists. Name and tag denies behave
  the same way, and control-plane names cannot be listed without admin.

Operations over every resource (`data.gc`, `data.prune`, `run.gc`,
`summarise`) are decided per kind and are unchanged. Prune treats
control-plane records as always live, gc only trims old versions, and
`summarise` shows metadata, which needs no more than read.

Implementation: `src/domain/models/control_plane_types.ts`,
`src/domain/access/control_plane_records.ts`,
`src/domain/access/grant_based_access_decision_service.ts`,
`src/serve/handlers/resource_resolution.ts`,
`src/domain/data/data_query_service.ts` (`excludeModelTypes`),
`src/domain/expressions/model_resolver.ts`. Guard:
`integration/control_plane_types_rules_test.ts` fails when a built-in
`swamp/*` behavior type is missing from the list.

## Vaults

A vault is a resource of its own kind, `vault:<name>` (swamp-club#2676). The
pattern matches the vault's name with the usual selector rules, so
`vault:prod-*` covers `prod-db` and `prod-api` and nothing else. Conditions see
`name` and the request field `key` (see
[Condition evaluation](#condition-evaluation)).

Vault access is decided at two points, by two rules. A `vault.*` request needs
an allow, as every request does. A vault operation inside a serve run is
allowed until the triggering principal is scoped, because runs read vaults
unchecked before the vault kind existed and making them default-deny would
break every existing run.

|                    | Request rule (`vault.*` requests)                                          | Run-time rule (vault operations in a serve run)                                         |
| ------------------ | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Refused by         | a deny for the action on `data:vault`, `data:<name>` or `vault:<name>`     | a reserved vault, unless `admin` on `access:*`; a deny for the action on `vault:<name>` |
| Admitted by        | the check that predates the vault kind, or an allow on `vault:<name>`¹     | anything, until the principal holds a vault allow; then only an allow on `vault:<name>` |
| No matching grant  | refused                                                                    | allowed, unless the principal is vault-scoped                                           |
| `data` grants      | count                                                                      | play no part                                                                            |

¹ Not for `put` with refresh options, which only the older check admits (see
[Request rule](#request-rule)).

### Request rule

Every vault request is authorized on `vault:<name>` with its own action:
`get`, `describe`, `inspect`, `list-keys`, `read-secret` and `audit-trail` are
`read`; `put`, `delete`, `annotate`, `create` and `edit` (rename and repair
included) are `write`; `put` with refresh options and `migrate` are `admin`.
Each request also names its verb, which a vault grant's `methods` list matches
(see [Method scope](#method-scope)). For a vault named N:

1. A deny for the action that matches `data:vault`, `data:N` or `vault:N`
   refuses.
2. Otherwise the check that predates the vault kind runs unchanged:
   `data:vault`, the vault's own name under `data`, or `admin` on `model` for
   `migrate`, admin fallback included. If it allows, the request proceeds.
3. Otherwise an allow for the action on `vault:N` admits it — except `put`
   with refresh options, which only step 2 admits: a refresh hook is a shell
   command serve runs on its host on later reads, so it needs `admin` on
   `data:vault`, never just `admin` on one vault.
4. Otherwise the request gets the same refusal as before the vault kind.

A refused caller is refused before any vault is looked up. `vault.get` and
`vault.describe` authorize the name or id as sent, then resolve it and act
only on the vault they authorized; a vault whose id or name differs by then is
not found. `vault.search` and `vault.audit-trail` without a vault keep each
vault the rule above would allow, and admit a caller whose only read grants
are vault grants. A vault grant never reaches another vault, and a `read`
grant never allows a `write`.

Implementation: `authorizeVaultOrReject`, `admitVaultListingOrReject` and
`vaultListingDecider` in `src/serve/handlers/shared.ts`;
`src/serve/handlers/vault_handlers.ts`.

### Run-time rule

During a serve run every vault operation is judged against the principal that
triggered the run: `vault.get(...)` expressions in definitions, workflows and
method inputs, method code using `context.vaultService`, sensitive outputs and
their read-back, and data queries that resolve vault references. `get`, `list`,
annotation and refresh-hook reads are `read`; `put`, `delete`, and annotation
and refresh-hook changes are `write`. Each is also judged with its vault verb
(see [Method scope](#method-scope)). For vault N and action A:

1. **Reserved vaults** (`_`-prefixed, such as `_token-secrets`) are refused in
   every serve run unless the principal holds `admin` on `access:*`, whatever
   other grants exist. No run needs them; before this rule any run, including
   a run-only caller's method inputs, could read `_token-secrets`. A dispatched
   step is refused `_token-secrets` even for an admin, by the dispatch denylist
   that runs before vault scope (see
   [remote-execution](remote-execution.md)).
2. **Inert without vault grants.** While the policy holds no grant of the
   vault kind, the operation is allowed, so a deployment without vault grants
   resolves vaults exactly as before.
3. **Deny.** A vault deny for A that matches N refuses.
4. **Scoped.** If any vault allow, for any action, applies to the principal —
   directly, through a local group or through an IdP group — the principal is
   vault-scoped for every action: the operation is allowed only when an allow
   for A matches N.
5. Otherwise the operation is allowed.

So a deny-only grant blocks just the denied vault, and a principal granted
`read` on `vault:roomcontrol` can read only `roomcontrol` in its runs, and
write nowhere. A principal holding `admin` on `access:*` is never scoped by
step 4 and is still refused by an explicit vault deny. `data` grants play no
part at run time: `deny read data:prod-db` does not stop a run reading the
vault `prod-db`.

Writing the first vault grant activates the rule for the whole server.
Principals with only deny grants lose the denied vaults; a principal given any
vault allow becomes default-deny for vaults, so a CI token granted one vault
loses every other vault it used. Grant every vault such a principal needs in
the same change.

A refusal happens before the provider is touched. It fails the step with a
message naming the vault and the principal, never a value, and is audited as a
`secrets` denial (see `design/enablers/serve-audit.md`).

**Decision inputs.** The policy is read on every operation, so grant reloads
and revocations apply mid-run. The principal's memberships are captured once
at run start: a server-token principal from its token record, re-validated
behind a short cache, so a revoked token's runs lose vault access within that
time rather than at once; an OAuth principal with its session's IdP groups and
collectives, so group changes apply from its next run; a service principal
with local groups only, as trigger authorization does.

**Resumes.** A workflow run persists its triggering principal (kind, id and
token binding) and that membership snapshot. Every resume — approve-then-resume,
a parent's auto-resume, detached or attached — is scoped by the persisted
principal and snapshot, never widened by the approver or the resumer. Anyone
with `run` may still resume another person's run, but a resume a caller asks
for is also held to that caller's own vault access, so a vault is used only if
both the person who started the run and the resumer may use it; an access
admin resuming keeps exactly the run's scope, and a starter resuming their own
run is also held to their current session's memberships. A child run started during such a
resume still records the run's principal. Only the person who started the run,
or an access admin, may add inputs on resume: inputs are write-once and later
continuations act on them with the starter's access, so anyone else sending
inputs is refused (`resumeRefusal: inputs_refused`, 403 `resume_inputs_refused`
on the action route) before anything runs. A resume of a run still waiting at
an approval gate is refused the same way (`resumeRefusal: awaiting_approval`,
409 `awaiting_approval` with the gate's job and step), since only a decision
moves it on. A delegated caller counts as the
person, and an admin acting through an integration is not an admin here.
Serve's own continuations (after an approval or a signal, by the sweep, and of
a parent after its child) add no inputs and stay held to the run's principal
alone. A run triggered from a server-token session
stays bound to that token: live and on resume, the token record is
re-validated, so once the token is revoked, re-minted or deleted every vault
operation is refused while the policy holds any vault grant. Expiry alone does
not cut a run off, since it was authorized when it started; token GC deletes
an expired token after its grace period (one hour by default), and from then
on it is refused. A run started from an OAuth session records no token
binding: its short-lived login token is never re-checked, and the run keeps
the identity and memberships captured at its start. The memberships are always
the persisted snapshot. A resumed run with no persisted snapshot
(started on an older release, or saved by an older replica, which strips the
field) refuses every vault operation once the policy holds any vault grant,
and logs why; with no vault grant it runs as before. Resume or cancel
suspended runs from older releases before writing the first vault grant.
Method runs are never resumed.

**Trigger principals.** Scheduled runs act as `service:scheduler` and webhook
runs as `service:webhook`, so a vault grant on either scopes every scheduled or
webhook run on the server. To bound one workflow, use its `vaults:` list.

**Workflow `vaults:` list.** A workflow may declare the most vaults any of its
runs may read or write. It applies to local runs too, nested workflows
intersect with their parent's list, and it is checked alongside the principal
rule, so either can refuse. A run records the list in force at run start, and
a resume is held to that recorded list and the workflow's current one, so an
edit to the workflow can narrow a suspended run but never widen it. See
`design/primitives/workflows.md`.

**Sensitive outputs** get no exemption. Storing a sensitive field and every
read-back of its reference are vault operations on the vault the field lands
in (field `vaultName`, a step's `dataOutputOverrides` `vaultName`, the spec's
`vaultName`, `defaultVault`, then the first user vault), so a scoped principal
needs `read` and `write` on that vault. Because a refused store would land after
the method's side effects, a mutating method with sensitive outputs has every
target vault decided for both actions before it runs, and is refused up front
with a message naming the vault and one fix: list the vault in the workflow's
`vaults:` list when that list refused, otherwise change the principal's
`vault:<name>` grants — or point the output at a vault it may use. Grant
conditions on `key` are honoured when the value is stored: the store decides
every field with the key it is stored under before storing any of them, so a
refusal leaves no field's value behind. The up-front check decides with a
field's own `vaultKey` when it sets one; a key generated at write time (from
the instance name) is not known yet, so the up-front check refuses only what
it can decide without the key and leaves a refusal that depends on a `key`
condition to the store. Keep author secrets out of the
default vault: make a dedicated outputs vault the default, or route outputs
with a spec `vaultName` or a step's `dataOutputOverrides`, and grant scoped
principals `read` and `write` on it. Granting a default vault that also holds
author secrets reopens them.

**Workers.** Secret reads and writes a worker makes for a dispatched step are
held to the dispatching run's scope (see
`design/enablers/remote-execution.md`).

**What it does not bound.** A shell step that runs a nested `swamp` reads the
local repository with the run's gate pass, and step code that calls a
provider's CLI uses the host's credentials; neither is bounded by vault
grants. Where a principal must not reach a vault, isolate it with a separate
orchestrator or separate provider credentials per trust boundary. Local CLI
runs are bounded only by a workflow's `vaults:` list.

Implementation: `src/domain/vaults/run_vault_access.ts` (the run's scope,
entered on `AsyncLocalStorage` and checked by `VaultService` on every
per-vault method), `src/domain/models/sensitive_output_vault.ts` (the one
target-vault resolver), `src/serve/run_vault_access_policy.ts`.

### Definitions only an admin writes

A behavior type can declare `definedBy: "admin"`. Its definitions may name
secrets that the people who run it may not read, so serve treats them
differently from others in three ways.

- **Writing.** Creating, editing, deleting, pushing, or saving one through a
  direct run needs `admin` on `access:*`. Running one stays an ordinary `run`
  grant.
- **Approval.** Once an admin's write of one is saved, serve records a digest of
  its content in the control-plane store. A run is refused with `definition_not_approved`
  when the content differs from the last one recorded, whatever changed it: a
  file edited by hand, an older release, a push made before the type was
  installed. Only the last recorded content counts, so **an admin who restores
  an earlier definition must save it again through serve**. An installed type's
  own upgrade of an approved definition stays approved.
  Creating and editing record it before the write is replicated, so a write that
  is then lost leaves the earlier definition refused until an admin saves it,
  never an unapproved one running.
- **Secrets.** The secrets named in its global arguments resolve by that
  approval, not by the vault grants of whoever runs it. A workflow's `vaults:`
  list still applies, and a run whose starter can no longer be identified, such
  as one whose token was revoked, is refused them. An approval never opens a
  reserved vault to someone who is not an access admin.

Deleting one through serve removes its approval, so an identical copy put back
later does not run until an admin saves it. If its approval was left behind, a
push that puts it back by someone who is not an admin removes it. A change saved
while the type cannot be loaded, whoever makes it, also ends the last approval.

A type that is loaded and does not declare it is ordinary: writing its
definitions never uses these records. While a type cannot be loaded, serve
cannot tell, so an edit or delete by request is refused, with nothing changed,
if the store cannot be reached. Any other value of `definedBy` is ignored with a
warning.

Grants protect serve only: someone who can write the repository's files directly
can remove a definition without serve, which leaves its approval in place, and
put the same content back.

The approval covers a secret, never a run. It holds only for a `vault.get` whose
vault and key are written out in the approved global arguments, and only for the
argument it is written in. Everything else in the run is read as whoever runs it:

- a `vault.get` in a run's inputs, a step's inputs or a `runModel` argument, even
  one naming the same secret, so a runner cannot have the secret put where they
  can read it back
- a `vault.get` that takes its vault or key from an input, or shares its argument
  with any other expression
- a `vault.get` in a method argument, since a runner may set the arguments next
  to it and so choose where the secret is sent
- every secret of a step placed on a remote worker

Someone who holds no vault allow may name any vault in their own run, so the
approval would protect nothing from them. Reading an approved secret for such a
person is refused with `vault_access_not_set_up`, naming the person and the
grant that fixes it. Any vault allow does, on any vault, held directly or
through a group; a deny alone does not, and an admin is never refused. A
scheduled or webhook run is held to it as its service principal is, and a run
resumed by someone else as both people are. A run that reads no approved secret
is unaffected.

A run never creates one or changes its global arguments, through `runModel` or a
workflow step, whoever started it: nobody would have approved the result.

A run from the last evaluated definition is refused, and so is a `runModel`
call, a direct run or a step that uses other global arguments, an admin's own
included: neither is the content an admin saved.
The rule is looked up once for each write, so its check and its record agree
even when the type loads in between, and the record checks again that the writer
is an admin.

A serve with no authentication, and the CLI on a local repo, have no principal
to hold the run to and check nothing.

Implementation: `src/domain/models/definition_approval.ts`,
`src/serve/definition_approval_store.ts`, `src/serve/admin_defined_types.ts`.

### Explaining vault decisions

`access.can-i` and `access.check` resolve a concrete `vault:<name>` to the
vault and explain it with its fields; a wildcard is explained as a check on
the kind. For a concrete vault they also report the run-time decision for that
principal: whether vault operations in its runs are restricted, and by which
grant. On a trigger principal they note that its scope applies to every
scheduled or webhook run. The run-time decision uses the same memberships as
the request explanation: the caller's own session for a self-check; for another
subject (`access.check` with a different `subject`), only the IdP groups and
collectives the request supplies in its `groups` and `collectives` fields.
Without supplied groups or collectives the server knows none for another user,
so the reason names the memberships that are not included, and an `idp-group:`
or `collective:` grant through them is not reflected.

### Compatibility

- **Changed: data denies on vaults.** A deny on `data:vault` or
  `data:<vault name>` now refuses every request on the vault, whichever name
  the request was checked under before. Move vault denies to `vault:<name>`;
  a `data` deny has no effect on runs.
- **Changed: reserved vaults.** Serve runs can no longer read
  reserved vaults, except for principals with `admin` on `access:*`.
- **Upgrade first.** Write vault grants, or workflows that set `vaults:`, only
  once every serve replica on the datastore runs a release that supports them.
  An older replica refuses to start on a grant file holding a vault grant,
  silently ignores stored vault grants (denies included, so it enforces none of
  them), rejects a workflow file that sets `vaults:`, and strips the persisted
  triggering principal from runs it saves, which makes their resumes fail
  closed once vault grants exist.
- Grant files written before this release cannot contain vault grants, so for
  them the only request-time change is the data-deny tightening above, and the
  run-time rule stays inert.

## Workflow execution context

On a `workflow.run` request, the handler checks that the principal has `run` on
`workflow:<name>`. If so, the workflow runs, including every method call
in its steps and every nested workflow it calls (with theirs), with no further
checks. The workflow is the unit of authorization: the caller may run all of it
or none of it. A nested workflow's own grants play no part in its parent's run,
so withholding or denying `run` on a workflow stops it being started directly
but not called from a parent. A gate inside a nested workflow is decided on the
child's run, so `approve` is checked against the child's workflow, whichever
parent called it.

Vault operations are the exception: once the policy holds a vault grant, each
one in the run is judged against the triggering principal by the run-time rule
in [Vaults](#vaults).

So by default a deny on a behavior or workflow does not stop a run that
reaches it through a step, and neither does a deny for `service:scheduler` or
`service:webhook` on a behavior a scheduled or webhook run calls. An operator
who wants grants to bound runs turns on `--steps-require-explicit-grant`
(config `auth.steps-require-explicit-grant`, env
`SWAMP_STEPS_REQUIRE_EXPLICIT_GRANT`, off by default):

- Each step's behavior, each nested workflow, each `model.method` call in a
  guard or assert, and each `runModel` call a method makes is judged against
  the run's triggering principal before it runs, with the checks a direct run
  makes: `admin` on `access:*` for a restricted or control-plane type,
  otherwise `run` on `model:<name>` (and on the type, for a step that names a
  type to execute) or on `workflow:<name>`. A refusal fails the step before
  its method runs and writes a denied `execution` audit event.
- The check rides on the run scope the vault rule uses, so it covers direct,
  scheduled, webhook and resumed runs, nested children, and steps placed on a
  worker (judged on serve before dispatch). A lane step is judged on its
  authored behavior name, not the per-worker copy it runs as. A step that
  names a behavior by id is judged on that behavior's name and tags, as a
  served edit is. A resume is held
  to both the run's recorded principal and the resumer's grants; a run with no
  recorded principal, or a revoked token, is refused every step.
- It is read at each step, so a reload applies to the next step of runs in
  flight, including runs suspended at a gate. Local CLI runs, and serve under
  `--auth-mode none`, have no run scope and are not checked.
- `swamp access check` and `can-i` judge a request, not the steps a run will
  reach.

The reason is that the operator who wrote the workflow chose which behaviors it
calls, and a `run` grant delegates that choice. Per-behavior grants would force
operators to grant `run` on every behavior a workflow touches, which leads to
overly broad grants.

**Direct method calls through serve** (`model.method.run`) are authorized
on their own against `model:<name>`. The workflow exemption covers only behavior
calls the workflow engine makes internally.

Because a run delegates to whoever wrote the workflow, the writer is held to
what the workflow runs. A served `workflow.edit` that adds a step needs `run` on
the step's behavior (with the type, and `admin` for a restricted or
control-plane type, as a direct run needs) or on its nested workflow. A guard or
assert that calls `model.method("<model>", "<method>")` runs that method, so it
is held to the same check; `model` used any other way (aliased with `cel.bind`,
wrapped in `dyn()`) may run any behavior and needs `admin`. A behavior target
computed by an expression can resolve to any behavior, restricted and
control-plane ones included, which the engine does not gate, so it needs
`admin`; a computed nested workflow needs `run` on every workflow. Steps already
stored are not re-checked, and neither is a run, so users running a workflow an
admin wrote are unaffected. A nested workflow is checked only when the
workflow does not already call it by that name: a step added that calls a
nested workflow another stored step already names needs nothing more, and
neither does a change to a stored nested workflow step's inputs (an expression
the change adds is still checked, see
[Expression references](#expression-references)). The exception is a stored
step the edit changes — its inputs, method or `dependsOn`, or its name or job — that runs a restricted
or control-plane behavior, or a behavior it computes: what the step holds is
what that behavior runs with, so the change needs `admin` (swamp-club#3131).
Removing a step, a retag, or a change to the workflow's input defaults or a
job's `dependsOn` does not, since a caller with `run` on the workflow already
chooses its inputs. An edit that changes the workflow's inputs or a step's
`forEach` re-checks stored computed targets that read `inputs` or `self`, since
those are what can retarget them; a retag or any other edit does not. Such a
target placed in a step that did not hold it is checked there, since that step's
`forEach` may differ.

## Acting as the caller

A method can call `context.asCaller({ ceiling })` to act as whoever started its
run. Each decision is the caller's own grants and also the
[ceiling](#the-ceiling) the method gives, so it never adds to either.

- `request` sends one of serve's read requests, through the same handlers and
  checks. A request that writes or shows a secret or token is `not_offered`.
- `tools` lists those requests as tools for a model, and `callTool` runs one with
  its reply trimmed. Both come from one catalog,
  `src/serve/agent/request_catalog.ts`, so every agent sees the same tools. The
  list doesn't depend on the caller; each call is decided as `request` is.
- `runModel` runs an existing behavior's method where the caller may run it and
  the ceiling names it. An admin's right to run counts here. Reads inside that
  run are the caller's too, and it gets no repository, vault or gate, no
  `asCaller`, and no change to the target's global arguments.

The rights end with the method. A method can end them itself, through `close` or
a `signal` it passes, and that cancels the runs still going under them too. They
end sooner when the caller's token is
revoked: serve re-reads the token at most every 30 seconds
(`TOKEN_REVALIDATION_TTL_MS`), so within 30 seconds of the node that runs the
method seeing the revocation, each request and run it makes is refused. The
method itself is not stopped. Two things do not end them, as for vault use in a
run: a token that only expires, until token GC removes its record, and the end
of an OAuth session, which records no token to re-check.

A workflow's step acts for whoever started the workflow, a scheduled run for the
scheduler, and a resumed run for its starter. When someone else asked for the
resume, each decision must also be allowed to that person, by their own grants
and memberships, so neither person reaches what only the other may (invariant:
the pair may do exactly what each may do alone, within the ceiling). An access
admin who resumes therefore adds no limit. It is still the starter who acts: the
audit log and what the method records name them, and `workflow.resume` names who
resumed. A resume that serve makes itself, after an approval, on its sweep or
after a restart, has only the starter, and who approved never matters. Both
people's tokens are re-read as above, and the error says whose is no longer
valid. A refusal through the second person has the built-in id
`builtin:agent-also-held` and names no grant of theirs, and `access.can-i`
answers `callerMay` for both people together, so it tells neither what only the
other may do.

A run with no recorded starter is refused, and so is one on a remote worker or
on a serve with no authentication. Run by the CLI with no serve, the caller is
whoever runs swamp, held only to the ceiling.

What it does is audited under the caller, with the behavior's name: see
`design/enablers/serve-audit.md`.

Such a run is recorded like any other: what its method logs and saves is readable
by whoever may read the behavior's runs and data, not only by the caller.

Implementation: `src/domain/models/caller_access.ts`, `src/serve/agent/`, and
`alsoHeldTo` in `src/domain/access/agent_ceiling.ts` for the second person.

## Expression references

Expressions can read beyond the behavior they belong to: other behaviors' data
(`data.*`, `model.<name>.resource`, `file.contents`), other behaviors'
definitions (`model.<name>.input`), and the process environment (`env`). Over
serve they are evaluated in the server process, so serve authorizes expression
text against the principal who supplies it, when they supply it
(swamp-club#2755, swamp-club#2786). Implementation:
`src/domain/expressions/expression_references.ts` (what an expression reads,
from the AST evaluation parses) and
`src/serve/handlers/expression_reference_authorization.ts`.

| Supplied by                        | Checked                                                      |
| ---------------------------------- | ------------------------------------------------------------ |
| `model.create`                     | every expression in its global arguments                     |
| `model.edit`, `workflow.edit`      | each expression it puts somewhere new (see below)            |
| `workflow.create_from_draft`       | every expression in the workflow                             |
| `model.method.run` inputs          | every expression in the inputs                               |
| runs, evaluate, validate           | nothing: stored content is the author's                      |

- **Data.** A reference to a named behavior needs `read` on the data it can
  return: every current owner of records stored under that name, and every
  definition with that name or id; deny wins. A name nothing owns yet needs
  `read` on all data, since it will read whatever is stored under it later.
- **What an edit puts somewhere new.** An edit is checked for every expression
  whose text is new, every stored expression it moves or copies to a path where
  it was not, and every expression in a workflow step whose target it changed,
  since where an expression sits decides where its value goes. An expression
  left in place, under an unchanged step, is not re-checked. Steps are
  identified by job and step name, so adding, removing or reordering other steps
  does not count as moving them. A reference whose behavior is computed, a
  cross-behavior accessor (`data.query`, `data.findByTag`), the `model` map used
  whole or with a computed key, a `ns:` or `*:` prefix, more than 32 named
  behaviors, or text the analyzer cannot parse needs `read` on all data, so any
  data deny refuses it. A target computed from `self` counts too:
  `data.latest(self.name, ...)` is judged as reading any data. A definition
  lookup that fails refuses the reference.
- **Definitions.** `model.<name>.input` and `.definition` need `read` on the
  behavior.
- **env.** Reading the server's environment is an author's capability: a
  writer holds `write` on the behavior, so env is allowed on the write paths. In
  run inputs it needs `write` on the behavior run; a run-only caller is refused
  and told to reference env in the definition. `evaluate` and `validate` never
  resolve env, which is resolved only when a method runs.
- **Vault secrets.** A `vault.get(...)` expression is not checked when it is
  saved: the analyzer records no vault reference, so
  `authorizeExpressionReferences` never sees one (swamp-club#3086). It is judged
  when a serve run resolves it, by the run-time rule in [Vaults](#vaults),
  against the vault grants of the principal that triggered the run. This is the
  expression function, not the `vault.get` serve request, which the request rule
  decides. While the policy holds no vault grant the run-time rule is inert and
  the expression stays an author's capability: a writer, holding `write` on the
  behavior or workflow, may use any vault secret in what they author. Unlike
  env, a `vault.get(...)` expression is also allowed in method run inputs to any
  caller except an integration or delegated one, since run-only callers such as
  CI tokens pass secrets that way; the
  value reaches the method and is masked in output. So without vault grants,
  `write` on workflows or behaviors, and `run` on a behavior whose method can
  surface its inputs, include access to the repo's vault secrets. To bound a
  principal, grant it `vault:<name>`: once it holds any vault allow its runs
  reach only the vaults it is granted. Reserved vaults are never readable by a
  serve run, except to principals with `admin` on `access:*`. Workflow run
  inputs are inert and never resolve a `vault.get(...)` expression.
- **Retargeting.** A stored expression that reads data through a target
  computed from `self` or `inputs` is re-checked when an edit could point it
  elsewhere: a behavior edit that changes its name, version, tags, global
  arguments or inputs (expression text included, since global-argument
  expressions are evaluated before `self.globalArguments` is read), a workflow
  edit that changes its inputs or a step's `forEach`, or an edit that places
  the same text somewhere it was not, where `self` may differ. So an edit
  that changes `target: ${{ "dev-db" }}` to `${{ "prod-db" }}` under
  `data.latest(self.globalArguments.target, ...)` is refused. This covers
  edits only: a run can still override global arguments (see below).
- **Refusals** name the expression as sent, with the same wording whether the
  target exists or is denied, and are audited like other denials. Auth mode
  `none` and admins are not checked, as everywhere else.

What this does not cover, by design:

- An author's computed target lets runners choose the behavior:
  `data.latest(inputs.target, ...)` in a stored definition reads whatever
  behavior a run passes as a plain input, and a target taken from another
  behavior's data (or from `steps.*` or `run.*`) follows whoever writes that
  data. That is the author's choice; avoid caller-controlled targets where the
  runner should not pick the behavior.
- Global arguments a run can override are the runner's choice. A workflow step's
  `globalArgs`, and a direct-type run's inputs, replace a behavior's global
  arguments for that run, and are saved when the definition is auto-created.
  A step needs only `run`; a direct run through serve also needs `write`. A stored reference computed from `self.globalArguments`
  therefore reads whatever behavior the runner names, like one computed from
  `inputs`. Don't compute a data target from a global argument when runners
  shouldn't choose the behavior.
- The check runs when text is saved. Expressions stored before this check
  existed are not re-checked.
- Vault secrets: a `vault.get(...)` expression is not checked when saved; a
  serve run judges it when it resolves, and nothing bounds it outside serve
  but a workflow's `vaults:` list. See **Vault secrets** above and
  [Vaults](#vaults).

## The can-i request

`swamp access can-i` lets a user check their own permissions on a running
server. It has two modes.

**Specific check**: test one (action, resource) pair:

```
swamp access can-i --action run --on workflow:@acme/deploy --server wss://swamp.acme.internal:9090
```

For method-scoped grants, add `--method` to test one method:

```
swamp access can-i --action run --on model:@acme/my-model --method read --server wss://swamp.acme.internal:9090
```

It returns the matching grant decision and exits 0 for allow and 1 for deny.
With `--method`, the JSON response echoes the tested method in a `method` field.
`swamp access check` takes `--method` the same way, locally and with
`--server`; for a vault the method is the vault verb.

**List all permissions**: omit `--action` and `--on` to see every grant that
applies to the caller across all resource kinds:

```
swamp access can-i --server wss://swamp.acme.internal:9090
```

The command sends an `access.can-i` WebSocket request. The server resolves the
caller's subjects and calls the decision service's `explain` method, which
returns every matching grant (allow and deny), not only the first. A request
no grant decides that a root admin makes through the `access:*` fallback is
reported as `ALLOW (admin fallback)` with the admin grant, and `adminFallback:
true` on the decision in JSON; the listing without `--action` adds a line, and a
top-level `adminFallback: true`, when the caller holds `admin` on `access:*`.
It always
uses the caller's own session memberships; to test grants for other
memberships, use `swamp access check` with `--groups` and `--collectives`.

Implementation: `src/cli/commands/access_can_i.ts`,
`src/serve/handlers/access_handlers.ts`.

## The access check

`swamp access check` explains whether a subject can perform an action on a
resource. With `--server` the server explains it. Without `--server` it is
explained locally against the repo's grants. Both explain a concrete behavior,
data or workflow name as a request would judge it: the name is resolved from the
repo to the resource it names, with its stored type and tags, so `deny write
--on model:command/shell` denies a write to a `command/shell` behavior under any
name, and a condition on `tags` reads the resource's own tags. A name that
matches nothing is a resource with no tags. A wildcard pattern or an `access:`
resource is a check on the kind. Locally and on the server the resource is built
by one function, so the two give the same answer for the same repo
(swamp-club#3224).

`--field key=value` (local only) overrides a resolved field, to simulate a
resource that does not exist yet or a future tag; a `tags.<key>` field replaces
that one tag and keeps the others. A lookup that fails is reported as a warning,
and the resource is then checked by name only.

A local check knows nothing a server is started with: `--restricted-model-types`
(which needs `admin` on `access:*` to create or run a restricted type) and the
caller's IdP groups are not reflected, so check against the server when those
matter.

Implementation: `src/libswamp/access/explained_resource.ts` (used by
`src/cli/commands/access_check.ts` and `src/serve/handlers/access_handlers.ts`),
`src/domain/access/access_resources.ts`.

## Run records: the threat model

Decided on 2026-11-01 and approved by stack72 (swamp-club#4245).

**Serve does not try to stop a member forging the record of a run they drive. It
stops that forgery reaching anything outside the member's own run.**

A member who drives a run locally owns the process. They can patch the CLI to skip
a gate and run the next step anyway, and no record check can prevent that. A gate
in a member-driven run binds people who run the CLI unmodified. It never binds the
runner against their will.

**In scope.** Serve guarantees all four:

1. **No forged decisions.** A decision (approval, rejection, signal outcome,
   cancel) exists only if serve's handler made it, under the decider's own grant.
   A forwarded record cannot create, change or drop one, other than a retry
   clearing it for a fresh decision. A cancel a caller makes
   through serve is decided on their grant, recorded and stamped; what the run's
   record says afterwards is a status, which is out of scope, so the member driving
   the run can report past it.
2. **Runs serve drives take no forwarded record at all.** On those runs, gates do
   bind. A run is serve-driven when its record has a triggering principal or names
   an instance as owner; only serve records either.
3. **Serve never acts on a member-driven run's state with anyone else's
   authority.** On its own account serve does not resume such a run: after an
   approval, a signal, a child ending, or on its continuation sweep. Its owner
   resumes it. A caller who asks to resume it, or to cancel it, does so on their
   own grant.
4. **Serve records who wrote each record.** Any member with `run` on a workflow is
   trusted to report runs of that workflow, and serve's commit stamp records who
   did. There is no per-run ownership refusal: one member resuming another's run
   works.

**Initiator (swamp-club#4454).** A new run record names the principal serve
stamps on its commit (the token record's principal), or, for a child run, its
stored parent's initiator; anything else is refused with
`run-initiator-mismatch` (`run_initiator_mismatch` in the CLI, advising an
upgrade). Serve rewrites no bytes, and the frozen-field rule keeps it after the
first record. A child a resume creates keeps the parent's initiator; who resumed
it is out of scope. The rule is not limited to resumes: any caller with `run`
on an active parent's workflow can create a child record attributed to the
parent's initiator. Under auth mode none nothing is checked. Two upgrade windows
are accepted, not closed: work an older CLI queued offline across a serve
upgrade, and a leader upgraded before its followers (an old follower never
advertises the check). Such a record is kept in the member's outbox as rejected
and its work is run again; there is no path that accepts it as it is.

**Login tokens.** An admin may revoke any token but may not reveal a login
token (one an OAuth or device login minted) through serve.

A record's `client` follows the same split. Only serve records it, so a forwarded
first record that carries one is refused and it cannot change afterwards. A
decision serve recorded on a member-driven run may come back without its client,
because an older CLI strips a field it does not know, and nothing else about the
decision may differ. A modified CLI can do the same, so on such a run the audit
event is the authority on the client.

**Out of scope:**

- the step, job and run statuses, outputs and timings a member reports for a run
  they drive;
- splitting such a report across commits.
- `triggerSource`, a behavior's output provenance and the `initiatedBy` data
  tag, which are the member's report: the commit stamp says who wrote them.
- the step starts a member reports for a run they drive (swamp-club#4319). A
  start is a run's own small record that a step began, read with the run's
  record on recovery. It holds a job, a step and a start time and nothing else,
  so it carries no decision. Serve refuses one for a run with no stored record or
  one serve drives, and one whose key is not its own start. Since there is no
  per-run ownership, a member with `run` on a workflow can report a start for
  another member-driven run of it; the most that does is make a step of that run
  read as `unknown`, or add a step of that name to its recovered record, so its
  recovery asks before running it again. A recovery through serve withdraws no
  start, since a removal needs `write`, and a member may recover with `run`.

- what a waiting gate shows its approver beyond one wait: it is frozen while
  the wait is open, but a retry clears the decision and opens a new wait, which
  shows what the member's record says then.

So a member-driven run's record can show a gate passed with no decision on it, or
a nested step succeeded with no child. That is what it means: the member reported
it, and the commit stamp says who. Nothing outside that run acts on it.

**For a gate that must bind its runner, run the workflow on serve** (`--server`, a
trigger or a schedule, optionally on workers).

**Signals in team mode.** A run that waits for a signal runs on serve.
In a serve-mode checkout, a workflow with a signal wait is refused before it starts,
because serve can deliver a signal only to a wait it registered itself. A forwarded
record names no signal wait, so nothing a member reports reaches serve's wait
records. Decided on 2026-11-02: local delivery would need the judge to accept
outcomes a member wrote, and a wait exists for someone else to signal. Approval gates
are unaffected: `approve` and `reject` go to serve's handlers. Use `--server`, a
trigger or a schedule. A member's `workflow history get` shows a signal serve accepted
by reading serve's view of the run, which needs `read` on the workflow there.

**Delete and recreate.** A forwarded record under a deleted run's id has nothing
stored to compare against, so deleting a guarded run's record needs `admin` on the
workflow. A run is guarded when its stored record is serve-driven or holds an
approval decision; a record serve cannot read counts as guarded. This covers a
forwarded `run.delete`, `run-snapshot.delete` or `run-start.delete` and `workflow
delete` through serve,
and the refusal is audited. A member still deletes their own undecided member-driven
run with `write`. A `run gc` through serve that sets its own cut-off (`--older-than`)
needs `admin` on every workflow, since it chooses which records go; a dry run does not.
Serve's automatic retention, and a `run gc` on the configured policy, are unchanged:
they still need only `write` on data and remove finished runs past the policy,
guarded or not. That is the remaining limit, bounded by the policy the admin set. On
a serve that takes no forwarded records none of this applies, as nothing can replace
a deleted record.

**Limits of the marker.** When a member-driven parent is cancelled through serve, a
child that does not link back is not cancelled with it: its owner cancels it.
On a v3 serve, a run a CLI drove directly against the
datastore also counts as member-driven, so its owner resumes it. A v2 datastore
has no forwarded records, so serve still acts on its runs as before. Bookkeeping
serve does on any run's state (interrupting a run whose owner died, superseding a
suspended run with matching inputs, closing wait records) changes only that run's
record and runs no step.
