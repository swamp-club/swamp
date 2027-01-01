---
audience: operator, maintainer
enables: [serve]
last-verified: 2026-12-31 @ fa4203675
---

# Managed local serve

**Status:** Built. `swamp serve local up`, `status` and `down`, run in a repo.

A behavior whose lifecycle has triggers does nothing on its own unless a serve
watches the repo. A **managed local serve** is that serve, for one user on one
computer: the repo runs as a workspace of the user's
[serve host](./serve-workspaces.md#the-host), and the repo's own commands go to
it while it runs. It composes the host and the workspace commands. There is no
second registry, supervisor or serve.

## Up

`up` makes every check before it changes anything, then does only what is
missing. A run cut short at any point is finished by the next one.

1. **Refuse** when no behavior type has a lifecycle, `.swamp.yaml` names a
   server, `SWAMP_DATASTORE` is set, the datastore is shared and in format 2,
   another serve leads the datastore, a `--via-host` terminal owns the workspace, or a `serve.yaml` of
   the repo or of an existing root has auth mode `none` or no mode.
2. **Refuse the host** when `host.yaml` listens off loopback, has an address
   that is not loopback, trusts a proxy or sets `root:`
   (`src/serve/host/local_host_config.ts`). The sign-in below is one user's, and
   only this computer may reach it.
3. **Register** the repo by the import rule, or keep the name it has.
4. **Write a missing `serve.yaml`**: token sign-in, with `user:<username>` as
   admin. A file that exists is never changed.
5. **Make the root**, if the host has none, and sign the user in to it.
6. **Find or start the host**: a per-user login service where the computer has a
   service manager, a detached process otherwise or with `--no-service`, which
   suits a container.
7. **Mark, resume, wait until ready**, and ask the serve for its health. `up`
   then prints what `status` would call unhealthy, such as a trigger with no
   grant to signal its workflow, and still succeeds: the serve runs.

A lifecycle counts whether a type declares it or an extension attaches it, and
before any behavior of the type exists: a new factory has no item yet.

On Linux the login service needs the user's own service manager. Where a session
has none (no `systemctl`, or no `XDG_RUNTIME_DIR`, as for root through `su` and
in most containers), `up` starts a detached host, which does not come back after
a restart.

`up` ends by saying how long the host lasts, from what the host's record says
started it. Without lingering, a Linux login service starts when the user signs
in and stops when they sign out, so `up` names `loginctl enable-linger`. It says
nothing of a host in a terminal or of a service the user installed.

The service is claimed in the mark before it is installed, so a crash between
the two still lets `down` remove it. One the user installed is never claimed.

## Datastore

`up` uses the datastore the repo is configured with; with no setting that is the
filesystem one in the repo. It never writes a datastore setting and has no flag
for one: `swamp datastore` changes it. `status` names it.

A shared datastore is any type that is not a folder, or a folder outside the
repo. `up` serves one in format 3 and refuses one in format 2
(`localDatastoreRefusal`), since nothing there keeps a second serve out.

**One serve leads a datastore**, for all its namespaces. `up` reads the writer
lease before any change. When a serve holds it, `up` changes nothing, names the
holder and gives the two ways on: send commands to that serve, or use a
datastore of one's own. A command that holds the lease is waited for. The
serve's address is given only when it is a workspace of this user's own host. An
address read from a shared datastore could be written by anyone who can write
it, and the user would send a sign-in there.

**A start that fails is undone.** The host would retry for good, so on a shared
datastore `up` stops at the first failure, does what `down --force` does, and
shows the serve's own reason. The login service goes with it only when this
repo's mark claims it and no other repo needs it. `up` on a repo whose serve
keeps failing stops it and starts it afresh, since only a stopped serve starts
with `serve.env` as it is now. One that waits for another serve keeps its place,
and `up` only names the other.

**The datastore's sign-in.** The host passes none of a shell's variables to a
serve, so one shell's credentials never reach another workspace. `up` may read a
bucket that its serve then cannot. `up` and `status` then name
`.swamp/serve.env`, where the user puts what the serve needs. `up` copies
nothing and prints no value.

**A lease lost later**, as by a computer that slept, leaves the serve waiting.
It leads again when the other serve stops. `status` names that serve.

A format 3 datastore has a writer lease, so a second serve or a direct write is
kept out by the datastore itself. A format 2 one has not. There `up` knows a
running serve by `.swamp/serve.pid`. Three serves go unnoticed: one started in a
terminal, which does not write the file; any on Windows, where no serve writes
it; and one a person starts in a terminal after `up`. Direct writes take turns
on each behavior's lock, and serves claim each trigger firing, so it fires once.

## The mark

`<state folder>/<name>.local.yaml` says that `up` started the
workspace. It holds the repo's real path, whether `up` installed the login
service and, for the root, the dates and user of the sign-in. It holds no
address and no token, and it is never in the repo, so a clone cannot send a
command or a token anywhere.

## Where commands run

The local serve is the last place looked at: `--server`, `--profile`,
`SWAMP_SERVE_URL`, `SWAMP_SERVER_URL`, `SWAMP_PROFILE` and `.swamp.yaml` all
come first, and `SWAMP_DATASTORE` turns the lookup off. It applies only when the
mark is there, its path is this repo's real path, the registry agrees and the
workspace is wanted active. A workspace started by `swamp serve workspace` is
never routed to. The address is never a checkout's datastore upstream.

`src/cli/local_serve_commands.ts` gives every command one of three rules, and
`integration/local_serve_commands_rules_test.ts` fails for a command without
one:

| Rule     | For                                                    | What happens                                                |
| -------- | ------------------------------------------------------ | ----------------------------------------------------------- |
| `serve`  | a command that takes `--server`                        | it goes to the serve, and prints where on stderr            |
| `refuse` | one that writes the datastore and cannot be sent there | it stops, naming `swamp serve local down`                   |
| `here`   | one that leaves the datastore alone                    | it runs as in any repo, as does a hook, which must not fail |

With `--json` the line on stderr is left out, as for every address that was not
given as a flag.

While the serve starts or restarts, a command waits up to 15 s and is then
refused. A detached host that is gone is refused at once, since nothing starts
it again. A command never falls back to a direct write.

`dashboard` and `start` run here and open the repo read-only. A run started from
their page takes the writer lease like any other direct write.

## Sign-in

`up` mints a token for `user:<username>` in the root, stores it in
`servers.json` and revokes the one it replaces, in that order, so a crash never
leaves the user signed out. A lock in the state folder keeps two of these from
revoking each other's token.

The host keeps it fresh (`src/cli/host_sign_ins.ts`):

- **At its start**, in the root's folder before the root's serve holds the data.
  No sign-in is needed there, so one that ended while the host was off is
  replaced.
- **Every hour**, by the wall clock, through the running root. A renewal happens
  once less than a third of the lifetime is left.

If a running root refuses the stored token, nothing can replace it without
stopping the host. `up` then says to run `swamp serve host stop` and
`swamp serve local up`, and that this stops the host's other workspaces too.

A root or workspace that has a sign-in of its own is used with it and never
renewed.

## Down

`down` names the work that runs and waits for it, because a stage that is cut
off can do its paid work again. The serve still takes new work while `down`
waits. It names each run and the workflow step it is at, again when that work
changes and at least every minute. Then `down` suspends the workspace, waits
until its serve has stopped, and only then removes the mark. `--force` does not
wait: the serve drains for 30 s, or longer for a method a trigger started, and
cuts off what is left.

`down` names each run once, by the run a person knows: not a workflow that a
step of another started. It reads the run tracker after the stop, so a run that
finished, failed or was cancelled during the drain is said to have done so.

The host keeps running for other repos. The login service is removed only when
`up` installed it and no other workspace is wanted active. With no host running,
`down` suspends in the host's place, under the host's lock. `serve.yaml` stays,
so a plain `swamp serve` asks for a sign-in from then on.

## Interrupted runs

A stop with `--force`, a crash and a killed host all cut runs off. `down` and
`status` say of each one what goes on with it (`src/cli/local_serve_runs.ts`):

| Run                                                        | What happens                                                                              |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| A workflow run whose cut-off steps all have a guard        | The next `up` goes on with it                                                             |
| Any other workflow run                                     | `swamp workflow recover`: a person decides                                                |
| A method whose move was cut off                            | `swamp behavior lifecycle set`: a person says where the item is. Its trigger stays silent |
| A method that moves nothing                                | `down` says to run it again; `status` leaves it out                                       |

The verdict is serve's own rule (`decideAutoContinuation`), so what `down` says
is what the next serve does. A run whose process is gone is judged in memory as
the next serve will judge it, and nothing is saved.

A factory from the kit guards its stages, so they go on by themselves. For a
stage that does not, `@swamp/factory/heal` starts it again; it leaves an item
whose move was cut off to a person.

## Status

Healthy, starting, not healthy with the reasons, or stopped; it exits non-zero
unless healthy. It asks whether the host's process lives before it believes a
status file, which outlives a killed host. It then compares the types that
have triggers with those the serve watched at its last look, and
lists signal triggers that would be refused. Until that first look, at most 30 s
after the start, it says starting. A transition made before the look still
fires.

## Security

- **The only admin is the user.** The sign-in gives nothing they lack by hand,
  and every program they run can use it. It does not prove that a person acted.
- **The root keeps the token itself**, encrypted in the vault of its own
  datastore with the key beside it, because the root compares it at sign-in.
  Anyone who can read the user's files can read it, there and in `servers.json`.
- **The workspace's token**, which the root's sign-in is exchanged for, has its
  record in the workspace's datastore, also when that is shared, as for every
  serve. `down` does not end it; it runs out by itself.
- **No secret of the shell** reaches the serve.

## Limits

- `up` does not write oauth sign-in. It needs three approvals in a browser at
  first, because serve does not use the stored swamp-club login. It records
  people by account id where a command run by hand records the username, and it
  ends after 30 days with no renewal but another approval. Someone who wants
  their collective let in writes oauth into `serve.yaml` and carries those
  costs.
- `status` does not say when a sign-in it did not make ends.
- A local serve listens on its own computer only, so a team on several computers
  needs a serve of its own.
- A factory stage that is cut off on one computer and goes on from another can
  end at `needs_attention`. Its lease cannot tell from there whether the first
  computer still works on it, and would rather ask a person than pay twice. The
  stage starts again once the claim's `minutes` are over, or after a person
  releases it.
- A serve that leads a shared datastore next starts stages for moves of the last
  15 minutes only.
- A secret in a `local_encryption` vault stays on the computer that wrote it, so
  a stage that needs it fails on another.
