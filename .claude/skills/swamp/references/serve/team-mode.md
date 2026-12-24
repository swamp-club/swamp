# Team Mode

A team writes one v3 datastore through `swamp serve`. Serve holds the storage
credentials; each member's checkout holds a serve address and a token. Call the
setup **team mode** in anything written for users.

## Contents

- [Set up serve](#set-up-serve)
- [Failover](#failover)
- [Kubernetes](#kubernetes)
- [Upgrade serve](#upgrade-serve)
- [Set up a member's checkout](#set-up-a-members-checkout)
- [Tokens](#tokens)
- [What runs where](#what-runs-where)
- [Who a run names](#who-a-run-names)
- [Leases](#leases)
- [Exit codes when serve or storage is cut off](#exit-codes-when-serve-or-storage-is-cut-off)
- [Approvals, signals and cancel](#approvals-signals-and-cancel)
- [Known costs and limits](#known-costs-and-limits)

## Set up serve

1. Keep definitions in the datastore. Team mode requires `managedConfig`:
   without it, a workflow run a member drives from their checkout is refused
   when its behaviors exist only there ("a step output names data of a behavior
   that does not exist"). Serve warns at start when it is missing, on every v3
   serve; one that no member writes through can ignore the warning.

   ```bash
   swamp datastore config migrate   # sets managedConfig: true in .swamp.yaml
   ```

2. Make serve the datastore's owner, with serve stopped, so checkouts holding
   storage credentials can no longer write it directly (data, and control-plane
   records such as join tokens, app approvals and schedule pauses):

   ```bash
   swamp datastore claim --address https://swamp.example.com
   ```

3. Start serve. Several nodes can share the datastore: the node holding the
   writer lease leads, and the others follow and forward writes to it. Give each
   node its own address, and a CA file when the leader's certificate is from a
   private CA:

   ```bash
   swamp serve --advertise-address https://node-a.internal:8443 --ca-cert certs/team-ca.pem
   ```

## Failover

The leader's writer lease lasts 15 s. Expect, and tell users:

- **A clean stop** (SIGTERM, a planned restart): the leader drains, parks its
  runs at a step boundary and releases the lease; a follower leads about 5 s
  later and continues the parked runs under the same run ids.
- **A crash** (SIGKILL): a follower leads about 25 s later (the lease plus a
  clock-skew allowance).
- **Members** see writes paused for about 15 to 40 s, refused with
  `datastore_v3_offline_lease_required` (exit 75, safe to retry). Nothing
  committed is lost.
- **Find the leader:** it logs `This serve node leads the datastore`. Restart
  followers first and the leader last; load balancers check `/ready`, which
  turns `503` as soon as a node starts shutting down (`/health` stays `200`).
- **Drain budget:** keep `--shutdown-drain-timeout` (default 30 s) below the
  process manager's kill grace minus about 25 s.

## Kubernetes

Run the nodes as a StatefulSet with a headless Service, so each pod has a stable
DNS name (`<pod>.<headless-svc>.<namespace>.svc.cluster.local`). The datastore
must be S3 or GCS, since pods share no volume.

- **Each pod's own address:** set `SWAMP_SERVE_ADVERTISE_ADDRESS` from the
  downward API, e.g.
  `https://$(POD_NAME).swamp-serve-peers.$(POD_NAMESPACE).svc.cluster.local:9090`.
  It must be an https origin with no path; a node bound to `0.0.0.0` without one
  cannot be forwarded to.
- **One member address:** `SWAMP_SERVE_ADDRESS` (`--address`) is the
  load-balanced URL the datastore was claimed for. Point a ClusterIP Service and
  Ingress at all pods, with `/ready` as the readiness probe and
  `trust-proxy: true`. The headless Service sets
  `publishNotReadyAddresses: true`.
- **TLS between pods:** the pod certificate covers each pod's DNS name (e.g.
  `*.swamp-serve-peers.<namespace>.svc.cluster.local`); mount its CA and set
  `SWAMP_CA_CERT` (`--ca-cert`). A node refuses to start when its own or the
  leader's advertised address is plain http to a non-loopback host;
  `--allow-cleartext-advertise` accepts that risk, e.g. under a service mesh
  that encrypts pod traffic.
- **Trusted hosts:** forwarding between pods needs no `--trusted-hosts` entry
  when every pod advertises its address and `--address` is the members' URL.
  List a host there only when members reach serve through another hostname.
- **Rolling restarts:** the default update goes from the highest ordinal down
  and may move the lead more than once, which is safe (see Failover). To restart
  the leader last, use `updateStrategy: OnDelete` and delete followers' pods
  first.

The manual page "Run a v3 Team on Kubernetes" has an example manifest to adapt.

## Upgrade serve

Serve refuses a new run record that does not name the principal of the token
that sent it. Members' older CLIs name their swamp-club username, so:

1. **Flush queued offline work first.** Have each member run a writing command
   while the old serve is still up. A run record an older CLI queued offline is
   refused after the upgrade with `run_initiator_mismatch`: it stays in the
   member's outbox, `swamp datastore status` lists it as refused for its
   initiator, and the work has to be run again. There is no way to accept it as
   it is.
2. **Upgrade followers before the leader.** A follower still on the old version
   does not tell members that the leader checks initiators, so their runs are
   refused at the leader.
3. **Then have members upgrade their CLI.** An older CLI's runs are refused with
   advice to upgrade. A checkout an upgraded CLI has not yet used against the
   upgraded serve refuses to start an offline `workflow run`
   (`datastore_v3_offline_principal_unknown`) until it reaches serve once.

An upgraded CLI writes a newer checkout state and outbox, so a member cannot go
back to an older CLI in the same checkout.

Links between people and integrations are refused while any live node is on a
build without them, and a follower honours a refreshed access token only once
its commit feed carries the refresh (the previous token works until it expires).

## Set up a member's checkout

- `.swamp.yaml` names the datastore with `format: 3` (a clone carries it) and
  `serverAddress: <serve URL>` at the top level, never inside `datastore` (swamp
  warns about it there and reads the bucket directly):

  ```yaml
  swampVersion: "20261217.100911.0"
  initializedAt: "2026-12-01T09:00:00.000Z"
  serverAddress: https://serve.example.com
  datastore:
    type: "@swamp/s3-datastore"
    format: 3
    managedConfig: true
    config:
      bucket: example-bucket
      prefix: example-prefix
      region: eu-central-1
  ```
- Log in once: `swamp auth server-login --server <serve URL>`. The checkout
  needs no storage credentials.
- When serve is unreachable, or reachable but without a leader during a
  takeover, the checkout works offline from its copy. The saved work is sent by
  the next command that writes to the datastore once serve is reachable; a
  command that only reads does not send it, and other checkouts do not see the
  saved work until it is sent. A method that changes things runs offline only
  under a lease taken while online: see the "Team Mode: Leases at Serve" section
  of [concurrency.md](../behavior/references/concurrency.md).

## Tokens

`swamp access token mint`, `rotate` and `reveal` run on serve from a member's
checkout (or with `--server`), and need `admin` on `access:*`. Reveal is
answered by the leader and audited. A login token (one an OAuth or device login
minted, named `oauth-…`) is not revealable, even by an admin
(`token_not_revealable`); revoke it instead.

## What runs where

| In a member's checkout, without `--server`                       | Runs     |
| ---------------------------------------------------------------- | -------- |
| `behavior run`, `workflow run`, data and vault commands          | Locally  |
| `extension install` / `pull` (only `--server` installs on serve) | Locally  |
| `workflow approve`, `reject`, `signal`, `waits`                  | On serve |
| `workflow cancel` of a run this checkout did not start           | On serve |
| `access token mint`, `rotate`, `reveal`                          | On serve |
| Anything with `--server`, a trigger or a schedule                | On serve |

`extension install` restores the versions the team pinned and needs no admin,
unless the lockfile still lists an extension in an old layout or lacks one of
its dependencies: an admin then runs it once. Changing a pin (`extension pull`,
`update` or `rm`) needs `admin` on `access:*`: a refused change stays in that
checkout only, and the next `extension install` goes back to the team's pins.
Have an admin make the change instead of granting a member admin to install.

Local runs write through serve: every commit is authorised against the member's
grants and stamped with who wrote it.

## Who a run names

A run's `initiatedBy` is the principal of the member's token (for example
`user:m1`), as serve stamps it on the run's commits, never a display name. A
member's run carries no `initiatedByUsername`; only runs serve starts record
one, and serve refuses a member's record that adds or changes it. A child run
keeps its parent's initiator, including one a resume starts. A behavior's output
provenance and the `initiatedBy` data tag are the member's own report and are
not checked.

## Leases

A refusal because another caller holds a behavior's lease names the holder's
principal, whether it is an explicit lease, and when it ends;
`swamp datastore lock status` shows the same. When an explicit lease outlasts
the wait (`SWAMP_LOCK_TIMEOUT_MS`, 60 s by default), the refusal comes at once
(exit 75) instead of after the wait; a run's renewing lease is still waited for.

## Exit codes when serve or storage is cut off

- **Exit 75:** nothing of the command changed, so rerun it: a read, a lock wait,
  a bookkeeping-only command, `datastore_v3_*_unreachable`, or
  `serve_not_leader` refused before it reached the leader. A save refused a
  connection is retried first, for up to 15 s or until just before the command's
  lease lapses.
- **Exit 1 with one of those codes:** an earlier change of the same command
  landed, so rerunning repeats it: resume or recover the run instead.
- **Exit 1, `datastore_v3_commit_may_land`:** the outage ended a command whose
  last effectful change may have landed, and `--json` carries `inFlight: true`
  (as does `serve_not_leader` relayed in flight). Do not rerun blindly: check
  the run (`swamp workflow history`) and the datastore, then resume or recover
  it.
- **Lease lost or lapsed** keeps its own code: exit 75 reruns, exit 1 resumes or
  recovers the run.
- **`--server` runs:** a start is retried for up to 120 s across a leader
  takeover, but only where serve never accepted it. A start refused in flight is
  not resent and exits 1 with `datastore_v3_commit_may_land`; serve unreachable
  exits 75 (`datastore_v3_serve_unreachable`).

## Approvals, signals and cancel

- **Approve and reject** are decided on serve, under the decider's grant.
- **Signal waits:** a workflow with a `wait_for_signal` step is refused in a
  member's checkout before it starts, because serve can deliver a signal only to
  a wait it registered. Run it with `--server`, or from a trigger or schedule.
- **Gates that must bind the runner:** a member who drives a run locally owns
  the process and could skip a gate with a patched CLI. Serve stops that forgery
  from reaching anything outside their own run, but cannot stop the run itself.
  When a gate must bind whoever runs the workflow, run it on serve (`--server`,
  a trigger or a schedule): on runs serve drives, gates bind.

## Known costs and limits

- **A step's start commits before the step runs,** so a killed run never loses
  it. Each start is a small record of its own (about 1.5 KiB: job, step and
  start time), not the run record again. A start that cannot commit after its
  retries puts the step back to pending and fails the run with
  `datastore_v3_commit_unreachable` (exit 75), or `datastore_v3_commit_may_land`
  (exit 1) when an earlier step's change may have landed; resume or recover it.
  A member whose serve predates step starts commits each start as the whole run
  record.
- **Cancel stops only this checkout's processes.** Two checkouts sharing a
  filesystem datastore no longer stop each other's runs; cancel a run from the
  checkout that started it, or through serve.
- **A member cannot change a behavior's type through an edit:** serve refuses an
  edit or rename that changes a stored definition's type.
- **A gate's freeze holds within one wait, not across a retry.** What a waiting
  gate shows its approver cannot change while the wait is open; a retry opens a
  new wait, which shows what the member's run record says then.
