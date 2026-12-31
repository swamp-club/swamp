---
audience: operator, maintainer
enables: [serve]
last-verified: 2026-12-31 @ 54af34777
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

1. **Refuse** when no behavior declares a lifecycle, `.swamp.yaml` names a
   server, `SWAMP_DATASTORE` is set, the datastore is shared, another serve runs
   on the repo, a `--via-host` terminal owns the workspace, or a `serve.yaml` of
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
7. **Mark, resume, wait until ready**, and ask the serve for its health.

The service is claimed in the mark before it is installed, so a crash between
the two still lets `down` remove it. One the user installed is never claimed.

## Datastore

`up` uses the datastore the repo is configured with; with no setting that is the
filesystem one in the repo. It never writes a datastore setting and has no flag
for one: `swamp datastore` changes it. `status` names it.

A shared datastore (any type that is not a folder, or a folder outside the repo)
is refused by `localDatastoreRefusal`, because two computers could each serve
it.

A format 3 datastore has a writer lease, so a second serve or a direct write is
kept out by the datastore itself. A format 2 one has not. There `up` knows a
running serve by `.swamp/serve.pid`, which a serve started in a terminal does
not write, so that one is not noticed. Direct writes take turns on each
behavior's lock, and serves claim each trigger firing, so it fires once.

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

`down` names the work that runs, suspends the workspace, waits until its serve
has stopped, and only then removes the mark. The serve drains for 30 s, or longer for a stage a trigger started, and
interrupts what is left; `down` then reads the run tracker to tell what finished
from what was interrupted. An item whose stage was cut off,
also by a crash, stays in its state. Its trigger does not fire again and swamp
refuses to run the stage, until someone says which state the item is really in
with `swamp behavior lifecycle set`. `--wait` first waits until nothing runs; the serve
still takes new work while it waits. The host keeps running for other repos. The
login service is removed only when `up` installed it and no other workspace is
wanted active. With no host running, `down` suspends in the host's place, under
the host's lock. `serve.yaml` stays, so a plain `swamp serve` asks for a sign-in
from then on.

## Status

Healthy, starting, not healthy with the reasons, or stopped; it exits non-zero
unless healthy. It asks whether the host's process lives before it believes a
status file, which outlives a killed host. It then compares the types that
declare triggers in the repo with those the serve watched at its last look, and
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
  record in the workspace's datastore. A shared datastore has to decide that
  again.
- **No secret of the shell** reaches the serve.

## Limits

- `up` does not write oauth sign-in. It needs three approvals in a browser at
  first, because serve does not use the stored swamp-club login. It records
  people by account id where a command run by hand records the username, and it
  ends after 30 days with no renewal but another approval. Someone who wants
  their collective let in writes oauth into `serve.yaml` and carries those
  costs.
- `status` does not say when a sign-in it did not make ends.
