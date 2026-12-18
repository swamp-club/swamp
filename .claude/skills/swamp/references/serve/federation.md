# Serve Federation

One serve, the **hub**, sees the serves that joined it (**members**): their
version, configuration fingerprint, instances and last check-ins. Serve
federation is a preview feature; it only shows the fleet (it does not change
members). It needs `serve.yaml` version 2 on the hub and on every member (see
[guide.md](guide.md#serveyaml-version-2)).

## Contents

- [Set up a hub](#set-up-a-hub)
- [Join a serve to a hub](#join-a-serve-to-a-hub)
- [Watch and manage members](#watch-and-manage-members)
- [The serve-hub app](#the-serve-hub-app)
- [Shares (experimental)](#shares-experimental)
- [Rules](#rules)

## Set up a hub

```yaml
# .swamp/serve.yaml on the hub
version: 2
federation:
  role: hub
  name: central # optional; defaults to hub
```

Restart serve (`federation` is read only at startup). Then mint one single-use
join token per member, on the hub or against it with `--server`:

```bash
swamp serve member token create edge-1 --duration 1h   # plaintext shown once
swamp serve member token list
swamp serve member token revoke edge-1
```

Creating a token again for a name replaces its unused token.

## Join a serve to a hub

Save the token to a file on the member, then:

```bash
swamp serve hub join https://hub.example.com --token-file join-token.txt
```

Never hand-write the `federation` block. `join` writes it: it creates a version
2 `serve.yaml` when there is none, moves a version 1 file to version 2 first
(refusing, with the keys listed, if version 2 would refuse any), and refuses a
file that is already a hub or a member. It never reads the token or starts
serve. The hub URL must be `https://`, or `http://` to a loopback host, with no
credentials, query or fragment. Restart the member serve; it joins on startup.

```bash
swamp serve hub          # this member's link: joining, joined, mismatched or refused
```

## Watch and manage members

```bash
swamp serve member list                # status online / stale / offline, live instances
swamp serve member get edge-1          # fingerprint, instances, history
swamp serve member remove edge-1       # the member must rejoin with a new token
```

A member that misses check-ins turns `stale` after about three intervals and
`offline` after 10 minutes. Listing and getting members needs `read` on
`access:swamp/federation`; join tokens and removal need `admin` on it.

Those grants bind only requests through serve. On a v3 datastore, a checkout
holding the storage credentials can run the token commands locally without any
grant, and serve warns at start about it. Claim the datastore
(`swamp datastore claim --address <url>`, serve stopped) so local token and
member writes are refused with `datastore_claimed` and must use `--server`.

## The serve-hub app

`@swamp/serve-hub` is the hub's dashboard: a fleet map, a member table and each
member's history. Install it on the hub
(`swamp extension pull
@swamp/serve-hub`, then
`swamp app approve @swamp/serve-hub`) and open it from the hub's dashboard. An
app that reads members asks for `federation:read` (`app.yaml` `platform: "1.6"`
or newer); the viewer still needs `read` on `access:swamp/federation`, and
`data:read` on `swamp/serve-member` for history.

## Shares (experimental)

Off unless every serve involved runs with
`SWAMP_EXPERIMENTAL_FEDERATION_SHARE=1`; without it a `federation.share` key is
a startup warning and is ignored. A share is a JSON document a member sends its
hub, named `<extension>/<share>` (e.g. `@swamp/instance-sbom/sbom`). The
extension declares it in its manifest, and it must be installed on the member
and on the hub (the hub refuses names no installed extension declares). The
repo's own extensions and mounted sources declare shares too; the repo's own win
over sources, which win over pulled ones, and a source mounted while serve runs
collects only after an extension reload or restart:

```yaml
# extension manifest.yaml
shares:
  - name: sbom
    collect:
      type: "@swamp/instance-sbom" # a type of this extension's own collective
      method: collect # run on each serve instance, no arguments
      resource: sbom # the resource spec whose written content is the document
    maxBytes: 8388608 # optional; default 8 MiB, at most 32 MiB
```

```yaml
# .swamp/serve.yaml on the member (members only, at most 32)
version: 2
federation:
  hub: https://hub.example.com
  join-token-file: join-token.txt
  share:
    - "@swamp/instance-sbom/sbom"
```

Every serve instance, leader and followers alike, runs the collect method
itself, in its own process, at start and then hourly, and sends the last content
the method wrote to that resource. Nothing is committed: a team's followers
commit nothing, so data stored by a run could never describe a follower's
machine. The run keeps its writes in memory only; file writers, `runModel`,
vault access and reading other behaviors are refused, and it is cut off after 5
minutes. `context.serve.instanceId` names the instance running it (set only for
these runs). A failed run keeps the last document; a missing resource or one
over `maxBytes` is not sent.

The member uploads a document only when its digest changed. Each hub node holds
at most four uploads per member at once (a fifth gets 429); a hub team follower
verifies the member credential before reading an upload and forwards only
verified ones. On the hub each document is data of type `swamp/serve-share`, one
behavior per member, readable with `data:read` on that type. Read a share with
`data.query` (for example
`modelType == "swamp/serve-share" && tags.share == "<share>"`), or with
`data.get` and `modelType: "swamp/serve-share"`: its behavior shares the
member's name, so an untyped `data.get` finds the member record. A share dropped
from `serve.yaml` is kept, marked `withdrawn`; removing the member, or its
instance ageing out, deletes it.

Read stored shares on the hub (gate on; add `--server <url>` for a running hub,
which needs `read` on `access:swamp/federation`, plus data `read` on the
member's `swamp/serve-share` behavior for `get`):

```bash
swamp serve member share list [<member>]       # tags only: instance, share, digest, withdrawn
swamp serve member share get <member> <instance> [--share <name>] [--version <n>] --json
```

`<instance>` is an id or an unambiguous prefix (`ambiguous_instance` lists the
matches); pass `--share` when the instance holds several (`ambiguous_share`).
Log mode shows a summary, with when a withdrawn share was withdrawn; only
`--json` prints the document. Apps use `data.query`, not these commands.

## Rules

- A member belongs to exactly one hub. To move it: `swamp serve member remove`
  on the old hub, stop the member, `swamp serve hub forget --yes`, delete its
  `federation` block, then `swamp serve hub join` the new hub.
- Remove members with `swamp serve member remove`, never by deleting their data.
- Every serve and CLI that uses federation runs the same swamp release or later.
- Viewing the hub's dashboard needs HTTPS or `localhost`.
