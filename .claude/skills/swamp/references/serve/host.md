# Serve Workspaces: Running a Host

`swamp serve host` runs one serve per workspace behind one address: the root at
`<address>` and each workspace at `<address>/w/<name>`, with its own repo,
datastore, vaults, grants and tokens. Serve workspaces are a preview feature:
`host.yaml`, the state folder and the commands may change in any release, with
no compatibility promised.

## Contents

- [Start a host](#start-a-host)
- [Keep a repo served on this computer](#keep-a-repo-served-on-this-computer)
- [Serve a repo through the host](#serve-a-repo-through-the-host)
- [Secure the root](#secure-the-root)
- [Manage workspaces](#manage-workspaces)
- [OAuth](#oauth)
- [Run it as a service](#run-it-as-a-service)
- [Rules](#rules)

## Start a host

```bash
swamp serve host          # add --json for one JSON event per line
```

The host takes no flags of its own. It reads `host.yaml` from the swamp config
dir: `SWAMP_CONFIG_DIR`, else `$SWAMP_HOME/config`, else
`$XDG_CONFIG_HOME/swamp`, else `~/.config/swamp`. The host logs the file it
read. The first run creates it, listening on `127.0.0.1:8080` with `address` set
to match and every other key but `version` as a comment. An existing file is
never replaced, and unknown keys are refused. Restart the host after editing it.

`version` is optional: a file without it reads as `version: 1`, and a later
version is refused with a message to upgrade swamp. Older swamps refuse the key
itself, which is why the first run leaves it out.

```yaml
listen:
  host: 0.0.0.0 # off loopback needs TLS
  port: 443
  cert-file: tls/cert.pem # relative to the config dir
  key-file: tls/key.pem
address: https://host.example # the public address clients use
root: /srv/swamp/root # optional; see below
trust-proxy: false # true behind a proxy that sets forwarding headers
```

With no `root:`, the host makes an ordinary workspace named `host-root` on its
first start and uses it as the root. State lives in `<data dir>/host/`; one host
runs per state folder.

`root:` names a repo of your own to serve at `<address>` instead. It keeps
working, but a host that sets it can't take attached repos:
`swamp serve --via-host` (below) is refused and registers nothing. Follow the
refusal's numbered steps in order: import the repo, delete `root:`, start or
restart the host, set `auth.mode` in `host-root`'s `.swamp/serve.yaml` to what
the old root's set and restart, then
`swamp serve workspace resume <name> --server <address>` and point clients at
`<address>/w/<name>`.

- `host-root` starts in auth mode `none` and now controls the host, so skipping
  the auth step leaves anyone on the machine able to manage it; behind a proxy
  the host refuses `host-root` instead, and resume answers 503.
- Resume is a request to the running host, so it comes after the host starts.
- A client still set to the bare address reaches `host-root`, not the repo.

`swamp serve host status` shows whether a host runs, who started it and each
workspace's state. `swamp serve host stop` drains and stops it; for a host a
service runs, use `swamp serve host daemon disable`, with `--user` if it was
enabled with `--user`. A host started before an update keeps no record until it
is restarted: `status` can't see it, and `stop` exits non-zero saying how to
stop it by hand.

## Keep a repo served on this computer

Lifecycle triggers fire only while a serve watches the repo. In the repo:

```bash
swamp serve local up       # serve it in the background, and sign you in
swamp serve local status   # non-zero exit unless healthy; --json for scripts
swamp serve local down     # wait for running work, then stop; --force cuts it off
```

- While it is up, commands in the repo go to the serve and print a `Remote` line
  on stderr (not with `--json`). `--server`, `--profile`, the `SWAMP_*` server
  variables and `.swamp.yaml` still come first. A command that writes the
  datastore and cannot be sent is refused: run `down`, do it, run `up` again.
- `up` starts the host as a login service. On Linux without a user service
  manager (no `XDG_RUNTIME_DIR`, as for root through `su` or in a container) it
  starts a background process instead. To leave no service behind, use
  `up --no-service`: the host then runs until it is stopped or the computer
  restarts.
- With no `.swamp/serve.yaml`, `up` writes token sign-in with you as the only
  admin. It never edits an existing one, and refuses auth mode `none`. The host
  renews your sign-in while it runs.
- It uses the datastore the repo is set to. A shared one (S3, GCS, a folder
  outside the repo) must be in format 3 (`swamp datastore migrate-v3`), and has
  one serve at a time for all its namespaces: if another leads it, `up` changes
  nothing and names who holds it. A set `SWAMP_DATASTORE` is refused: unset it.
- The serve never gets your shell's variables. Before the first `up` on a
  bucket, put the ones it needs in `.swamp/serve.env` (ignored by git), one
  `NAME=value` a line, such as `AWS_PROFILE=team` or
  `GOOGLE_APPLICATION_CREDENTIALS=/path/key.json`. A default profile in `~/.aws`
  or a gcloud login in the home folder needs no line.
- To move the work to another computer, use plain `down` there first. A factory
  stage that was cut off may wait for a person on the next computer, since
  nobody can tell from there whether it still runs. Once the user is sure it
  does not, run the stage lease's `release` (its `subject` and `turn` are in
  `lease-main`), then send the item on.
- It serves this computer only. Other clones here can use it with `--server`;
  people on other computers need a team's serve.
- It needs a behavior type with a lifecycle (no item has to exist yet), and a
  `host.yaml` that stays on this computer: loopback, no proxy, no `root:`.
- `up` prints what `status` would complain of. The usual one is a missing grant:
  `swamp access grant create --subject service:lifecycle-trigger --allow signal --on 'workflow:<name>'`.
- Prefer plain `down`: a stage cut off by `--force` or a crash can do its paid
  work again. For each interrupted run `down` and `status` say what to do: the
  next `up` goes on with it (every cut-off step has a guard), or a person uses
  `swamp workflow recover` (a step has none) or
  `swamp behavior lifecycle set <item> <state>` (a method's own move was cut
  off; look at what it did first). In a factory, `@swamp/factory/heal` starts a
  stage again that does not go on by itself.
- Never delete the state folder or edit its files to fix it. `status` gives the
  reason; `up` again repairs what it can. If it says the sign-in was refused,
  run `swamp serve host stop`, then `up`, which also stops the host's other
  workspaces for that time.

## Serve a repo through the host

`swamp serve --via-host` (preview) in a repo serves it through the running host
instead of on its own port: it registers the repo as a workspace (as
`swamp workspace import` would), prints `<address>/w/<name>` once ready and
follows the workspace's log until Ctrl-C, which stops the workspace. Plain
`swamp serve` is unchanged. The flag has no variable or `serve.yaml` key;
`SWAMP_EXPERIMENTAL_SERVE_VIA_HOST=1` is deprecated in its favour.

- Stop the repo's own `swamp serve` first, also one in a container. Until it
  stops, the workspace stays in `backoff`, saying to stop it, then starts by
  itself. If the reason names a connection or certificate error instead, that
  serve has an `--advertise-address` the workspace can't reach: fix it or stop
  that serve. If the v3 datastore is claimed at the old address, also run
  `swamp datastore release` there and claim it again with
  `--address <address>/w/<name>`.
- Clients move to the new address, on `host.yaml`'s port (8080 by default)
  instead of 9090.
- With no host running, it starts one in the background and keeps it running
  after Ctrl-C, until you run `swamp serve host stop`. Its output goes to
  `<data dir>/host/logs/host.log`; a start that fails prints the end of that
  log. In a container where swamp is PID 1 it refuses instead: make
  `swamp serve host` the entrypoint.
- After an update, `swamp serve --via-host` restarts an older background host
  that serves no other workspace, and with `update.restart-daemons` on a
  background update restarts it too, except under the systemd autoupdate unit,
  which would kill the new host. An older host still serving workspaces is
  attached to with a warning, or refused if the update replaced its binary: run
  `swamp serve host stop`, then `swamp serve --via-host` again.
- If the background host dies, the command starts it again once and keeps
  serving; a second death within 10 minutes exits with the end of
  `logs/host.log`. It waits through a restart, exits on `swamp serve host stop`,
  waits 30 s for a daemon-run host that crashed or was restarted, and exits for
  one run in a terminal.
- Serve flags, serve environment variables and the listener keys of
  `.swamp/serve.yaml` (`port`, `host`, `address`, `tls`, `trust-proxy`, ...) are
  refused, each naming where the setting goes instead: usually `host.yaml`.
- A non-empty `SWAMP_DATASTORE` is refused too: a workspace always uses the
  datastore in its `.swamp.yaml`, so set that with `swamp datastore setup`
  instead.
- A second `swamp serve --via-host` in the same repo prints the address and
  state and exits; if the first terminal is gone, or the workspace is `failed`,
  it takes over.

## Secure the root

The host authenticates no one. The root and each workspace use their own
`.swamp/serve.yaml`, and serve's default auth mode is `none`. While the root is
in mode `none`, anyone on the machine can create, resume and delete workspaces
through it and run code as the host's user, and each workspace created through
it copies that mode. Set the root's auth before creating workspaces:

```yaml
# .swamp/serve.yaml in the root's folder
version: 2
auth:
  mode: token # or oauth; see guide.md
  admins:
    - user:alice
```

Restart the host to apply it. Off loopback the host always refuses a root or
workspace in mode `none`. Behind a proxy it refuses one too, unless `host.yaml`
sets `allow-unauthenticated-behind-proxy: true` for a proxy that authenticates
every caller.

## Manage workspaces

Each command is a request to the root. Pass `--server <address>` (the host's own
address, never a workspace's) or set `SWAMP_SERVE_URL`; sign in with
`swamp auth server-login --server <address>`.

```bash
swamp serve workspace create edge-dns --server https://host.example  # starts stopped
swamp serve workspace resume edge-dns --server https://host.example  # starts its serve
swamp serve workspace list --server https://host.example
swamp serve workspace get edge-dns --server https://host.example     # state, restarts and a short reason
swamp serve workspace suspend edge-dns --server https://host.example # stops it, keeps everything
swamp serve workspace rm edge-dns --server https://host.example      # deletes its folder and data
```

- `rm` asks first; `--yes` skips the prompt and `--json` never asks. Confirm
  with the user before running it.
- Every workspace in the host user's registry is listed, including repos added
  with `swamp workspace import` or `swamp workspace create`. They stay stopped
  until a root admin resumes them, and `rm` refuses them: use
  `swamp workspace remove`, which keeps the folder.
- Reach a workspace by using its address as the server, for example
  `--server https://host.example/w/edge-dns`. A sign-in to the host is exchanged
  for a workspace token automatically.
- To delegate without root admin, grant the `workspace` kind on the root: see
  [guide.md](guide.md#grant-model).

## OAuth

`oauth-client` (`id` and `secret-file`, kept outside every repo the host runs)
in `host.yaml` names one OAuth client for the root and every workspace. It
replaces a root's own client, so links the root made under its own client are no
longer found.

A workspace's first start in `oauth` mode looks up its admins and allowed users.
It does so unattended only with `SWAMP_API_KEY` or `SWAMP_API_KEY_FILE` in the
host's environment; otherwise it needs one device grant.

## Run it as a service

`swamp serve host daemon enable|disable|status` runs `swamp serve host` as its
own service beside a `swamp serve daemon`, from `host.yaml` in the config dir.
Prefer `--user`: it keeps the shell's `PATH`, where a system-wide host runs as
root, serves root's workspaces and finds tools outside the default `PATH` only
through a systemd drop-in. Enable refuses a `host.yaml` the host could not start
from, and a system-wide host when a user other than root can change its dirs or
any registered workspace. On macOS a drain past 60 s is cut short. Under cron or
`sudo -u`, a `--user` service needs `XDG_RUNTIME_DIR=/run/user/<uid>`.

## Rules

- A host is one trust domain. Every workspace sees the host's whole environment,
  cloud credentials included, and its code runs as the host's user. Host only
  teams that trust each other and the operator.
- `.swamp/serve.env` in a workspace's repo adds to or overrides the host's
  environment for that workspace: `NAME=value` lines, quotes stripped, nothing
  expanded, readable only by its owner (`chmod 600`; on Windows the refusal
  names the `icacls` fix). A bad file keeps the workspace stopped, with the
  reason in its status. Serve settings and the names the host pins stay out of
  it. A change applies at the next start (suspend and resume). The root ignores
  it. It separates configuration, not trust.
- Serve settings in the host's environment (`SWAMP_GRANTS_FILE` and the like)
  are not passed on. Each workspace's serve settings come from its own repo.
- A workspace is never renamed: its tokens and checkouts are keyed by its
  address.
- A repo another `swamp serve` already runs stays in `backoff`. Stop the other
  serve, or suspend the workspace.
- `get` describes a state without its cause. The cause is in the host's log and
  in `<name>.status.yaml` in the state folder.
- SIGHUP to a host that is not on a terminal reloads every ready serve. It does
  not reread `host.yaml`.
- swamp-club does not accept workspace entries in a consented ceiling yet, so no
  link or delegation can carry one.
