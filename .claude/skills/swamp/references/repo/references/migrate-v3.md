# Migrate a v2 Datastore to v3

<!-- DRAFT (swamp-club#5706): the served-datastore steps come from the live
     journeys; every fact is checked against #5706's final code. -->

**Early access.** Tell the user it's early access before starting. A new, empty
repository doesn't need this: `swamp datastore setup … --format 3` (or
`repo init`, which defaults to v3) sets up v3 directly.

## Contents

- [Before starting](#before-starting)
- [Steps by backend](#steps-by-backend)
- [Freeze, late writes and revert](#freeze-late-writes-and-revert)
- [What moves](#what-moves)
- [A served datastore](#a-served-datastore)
- [Read grants after moving to v3](#read-grants-after-moving-to-v3)

## Before starting

- **Run it where the repository is.** For a datastore `swamp serve` serves: stop
  serve and run the steps on the machine that holds serve's repository.
  `migrate-v3 --server` refuses (`datastore_migrate_v3_through_serve`). A repo
  `serverAddress` or `SWAMP_SERVE_URL` does not refuse: serve's own checkout
  carries them.
- **Other swamp processes** that can write this datastore make cutover, finish
  and revert refuse; ones on other repos or datastores don't.
- **Size and time:** they follow file count, about 4 KB of memory per file at
  peak. Measured at 1M files (3.9 GB) on fast local disk: rehearse ~14 min,
  cutover ~10 min with writes frozen ~8 min, v3 copy 790 MB plus 525 MB of
  staging. Tell the user to rehearse first (it doesn't freeze writes) and to
  plan the cutover for a quiet window; the freeze is longer on slow or remote
  storage.
- **Verify flags first:** `swamp help datastore migrate-v3 <step>`.

## Steps by backend

| Backend    | Steps                                                                                                                                    |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Filesystem | `migrate-v3 rehearse --target <new empty dir>` → `migrate-v3 cutover --target <same dir>`                                                |
| S3 / GCS   | `migrate-v3 rehearse` → `migrate-v3 cutover --to prefix=<new prefix>` (add `bucket=<name>` for another bucket) → `migrate-v3 finish`     |
| Extension  | `migrate-v3 rehearse` → `migrate-v3 cutover --to <key>=<value>` (the extension's keys; MongoDB: `namespace=<new>`) → `migrate-v3 finish` |

- `rehearse` can repeat; each run brings the copy up to date. `--full-read`
  reads every bucket object instead of the checkout's cache.
- `--to-prefix` and `--to-bucket` are aliases for `--to prefix=` and
  `--to bucket=`. A v2 at a bucket's root needs `bucket=`.
- `@swamp/s3-datastore` and `@swamp/gcs-datastore` need 2026.12.08.2 or later
  (2026.12.08.4 or later recommended).
- Only the `--to` values (as the extension normalises them) are written into
  `.swamp.yaml`; a `--to` key the extension ignores refuses. A namespaced v2 is
  seeded solo at its new place; the switch drops the datastore-level
  `namespace:`, and revert restores it.

## Freeze, late writes and revert

- `cutover` freezes v2 under a lock that outlives the command; v2 readers are
  told "This datastore was migrated to v3 and moved to …".
- `finish` refuses with "v2 changed after the freeze" when something wrote v2
  after the freeze: revert, then migrate again with a new `--run`.
- `revert` before `finish` restores v2. With commits already in v3 it needs
  `--discard-v3-commits`; those commits stay in v3.
- A bucket or extension cutover needs macOS or Linux (Litestream); on Windows it
  refuses before freezing. Revert works everywhere.
- A bridged extension (no `replicaTarget()`) whose lock lacks `retain()` is
  refused before anything is locked; S3 and GCS only warn.

## What moves

- Every record with its full history, verified byte-for-byte at rehearsal and
  under the freeze.
- The control plane (`_control`, including the repo's own `.swamp/_control`)
  under the same rule as `datastore setup`: everything except `active-runs/`,
  v3's own records, `.tmp` files and the format marker. See
  [../../share/references/control-plane.md](../../share/references/control-plane.md).
- Symbolic links in a filesystem datastore: links to files are followed; a
  top-level folder that is itself a link (`.swamp/data` elsewhere) is read
  through; a linked directory inside the tree refuses (all listed at once): the
  user replaces each with the directory itself, then migrates again.
- A `_control` key whose bytes differ between the datastore and the checkout
  copy refuses: move the stale copy aside and migrate again.

## A served datastore

On serve's machine:

1. Stop the workers, then serve (SIGTERM and wait, or the daemon's stop).
   `rehearse` may run while serve is up; `cutover` refuses and names them.
2. `migrate-v3 rehearse --run <id>`
3. `migrate-v3 cutover --run <id> --to <key>=<value>`
4. `migrate-v3 finish --run <id>`
5. Run each `grantWarnings` command the user wants (see below).
6. Commit `.swamp.yaml`.
7. Optional hardening: `swamp datastore claim --address <addr>`; then serve
   needs `--address <addr>`, and direct checkout writes are refused.
8. Start serve with its usual flags.

- **Workers:** restart with exactly the same `swamp worker connect` command
  (same enrollment `--token`, `--server-token`, `--cache-dir`); no
  re-enrollment.
- **Members:** unchanged v2 `.swamp.yaml` with `serverAddress` keeps working
  through serve. A pulled v3 `.swamp.yaml` is team mode: local reads need the
  data read grant, or use `--server`. A stale v2 clone with storage credentials
  is refused with "…moved to <location>. Point this repository at it"; pulling
  fixes it.
- **Revert:** only between cutover and finish, with serve and workers stopped:
  `migrate-v3 revert --run <id>` restores `.swamp.yaml` (including
  `namespace:`), then start serve on v2; workers reconnect unchanged. After
  finish it is refused. To migrate again, use a new `--run` and a new `--to`
  target: the reverted one still holds that run's copy, which swamp never
  deletes; the user may delete it deliberately to reuse the place.

## Read grants after moving to v3

On v3, reading a model's data from a member's checkout needs
`--allow read --on data:<name>` as well as run or read on the model; v2 did not.
`cutover` and `finish` warn ("On v3, <subject> needs read on data:<pattern>,
which v2 did not require; to keep their access: <command>"; `grantWarnings` in
JSON: `subject`, `pattern`, `command`; a prefix data grant counts as covering,
and a denied read isn't listed) with the exact
`swamp access grant create --subject <s> --allow read --on data:<name>` for each
subject affected; nothing is applied. Tell the user to run the ones they want,
as an admin, after the cutover. A member without it sees "Reading this partition
also needs read on data:<name>"; a caller with no read on the model still sees
"No such partition".
