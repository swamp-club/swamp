# The Control Plane

A repository's control plane is the serve and scheduler state kept beside its
data under `_control/`. Moving a repository to another datastore has to bring it
along, or serve loses that state.

## Contents

- [What it holds](#what-it-holds)
- [What setup and migrate-v3 carry](#what-setup-and-migrate-v3-carry)
- [Refusals and the way out](#refusals-and-the-way-out)
- [Repositories moved by older releases](#repositories-moved-by-older-releases)

## What it holds

| Key prefix                                           | What it is                                            |
| ---------------------------------------------------- | ----------------------------------------------------- |
| `token-secrets/`, `token-secrets/encryption-key`     | serve's token secrets, and the key that decrypts them |
| `heartbeats/`                                        | serve liveness                                        |
| `pending-runs/`, `continuations/`                    | runs waiting to start or to continue after a restart  |
| `schedules/`, `schedule-states/`, `schedule-pauses/` | schedules, their state and pauses                     |
| `waits/`, `wait-*`                                   | suspended runs waiting for a signal or approval       |
| `webhook-routes/`                                    | webhook routing                                       |
| `app-approvals/`                                     | approved swamp apps                                   |
| `retention/`                                         | retention bookkeeping                                 |
| `federation/`                                        | serve federation membership                           |
| `dashboard-sessions/`                                | dashboard sign-ins                                    |
| `active-runs/`                                       | runs a serve has in flight                            |

A filesystem datastore's serve keeps the plane in the repository's
`.swamp/_control`. Waits and retention keep theirs under the datastore path's
own `_control`.

## What setup and migrate-v3 carry

`swamp datastore setup extension …` (filesystem to S3 or GCS) and
`swamp datastore migrate-v3` carry the whole plane, from both `.swamp/_control`
and the datastore path's `_control`. They leave out only:

- **`active-runs/`:** records of runs the old serve was running, which a new
  serve would never clean up. Setup warns `control_plane_left_behind` with the
  count;
- **a v3 datastore's own records:** `writer/`, `writer-queue/`,
  `writer.checkout.json`, `lineage/`, `ns/`, `leases/`, `command-lease-ttls/`,
  `leader/`, `replica/` (a bridged replica's manifest) and the `quarantine*/`
  prefixes;
- **files ending `.tmp`:** writes in progress;
- **the datastore format marker:** the target keeps its own;
- **`migration/imported-to-datastore`:** the mark serve's import leaves in a
  checkout it moved.

**Order and checks:**

- **The token-secrets key is written first,** so token values never land beside
  another key.
- **Every key is checked against the target before any is written.** Identical
  bytes count as already copied, so a re-run resumes. Each write is read back.

`--skip-migration` moves without the plane: it stays on the current datastore.

## Refusals and the way out

Each refusal changes nothing. Tell the user the cause, wait for the fix, and
re-run the same setup command.

| Refusal                                                                                                                                                                        | Way out                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The target already has another token secrets key (e.g. a teammate's serve)                                                                                                     | To join that datastore, remove this repo's `_control/token-secrets`, re-run setup, then mint those tokens again on the new datastore                                                        |
| Token secrets with no key beside them (an external key encrypts them)                                                                                                          | Remove this repo's `_control/token-secrets`, re-run setup, and mint those tokens again                                                                                                      |
| The target holds control-plane keys with other content                                                                                                                         | To keep the target's, remove those files under this repo's `_control` and re-run setup                                                                                                      |
| `datastore_serve_running`: serve is running for this repository                                                                                                                | Stop serve, then re-run setup                                                                                                                                                               |
| `datastore_serve_running`: a serve on the current bucket beat its heartbeat recently                                                                                           | Stop it, wait for its heartbeat to age out, then re-run setup                                                                                                                               |
| `datastore_control_plane_unreadable`: the current bucket's plane can't be read                                                                                                 | Fix the read (usually credentials), then re-run setup                                                                                                                                       |
| `datastore_control_plane_not_carried`: moving off a v3 datastore whose `.swamp/_control` holds keys                                                                            | Moving them comes with v3 datastore migration; until then the repository stays on its v3 datastore                                                                                          |
| `datastore_control_plane_not_carried`: this repository's local plane would be left behind (`--skip-migration`, a fresh namespace, or an extension with no control-plane store) | Re-run setup without `--skip-migration`, into the datastore's own namespace, with an extension that offers a control-plane store                                                            |
| `datastore_control_plane_not_carried`: a bucket's plane, with setup into a fresh namespace                                                                                     | Set up into the datastore's own namespace, or run setup with `--skip-migration` so the plane stays on the current datastore                                                                 |
| `--format 3` setup over a datastore path whose `_control` holds keys                                                                                                           | A new v3 datastore would leave them behind. Move them with `swamp datastore migrate-v3` (early access), or remove that `_control` deliberately and re-create its tokens and approvals after |

For a source that is itself a bucket, the refusals suggest `--skip-migration`
instead of removing local files.

## Repositories moved by older releases

Releases before 20261209.132459 did not carry a filesystem datastore's
`_control` into a bucket. Releases before 20261209.154257 did not carry a
bucket's plane when moving off a bucket. A repository moved with one of them
left its plane behind on the old datastore: tokens, schedules and approvals are
missing on the new one. Re-create them, or copy the old `_control` keys across
with the user's agreement.
