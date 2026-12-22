# Migrate a v2 Datastore to v3

A new, empty repository doesn't need this: `swamp datastore setup … --format 3`
(or `repo init`, which defaults to v3) sets up v3 directly. For one with data,
this is the normal route to v3. As good practice, have the user rehearse first
and keep v2 until they've checked v3.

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
- **Freeze:** `cutover` freezes writes for about 4 minutes per million files
  (measured on fast local disk). It reuses the rehearsal's hashes and staged
  copy, so it reads and builds only what changed. On a network or FUSE
  filesystem, or Windows, it re-reads every file and takes longer. Tell the user
  plainly, have them run cutover at a quiet time, and rehearse first to
  estimate: rehearse doesn't freeze writes. Memory is about 4 KB per file at
  peak; 1M files (3.9 GB) made a 790 MB v3 copy plus 525 MB of staging.
- **Verify flags first:** `swamp help datastore migrate-v3 <step>`.

## Steps by backend

| Backend    | Steps                                                                                                                                    |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Filesystem | `migrate-v3 rehearse --target <new empty dir>` → `migrate-v3 cutover --target <same dir>`                                                |
| S3 / GCS   | `migrate-v3 rehearse` → `migrate-v3 cutover --to prefix=<new prefix>` (add `bucket=<name>` for another bucket) → `migrate-v3 finish`     |
| Extension  | `migrate-v3 rehearse` → `migrate-v3 cutover --to <key>=<value>` (the extension's keys; MongoDB: `namespace=<new>`) → `migrate-v3 finish` |

- `rehearse` can repeat; each run brings the copy up to date. `--full-read`
  reads every bucket object instead of the checkout's cache.
- A `rehearse` whose build or verification refuses, or that is interrupted while
  building, leaves the run unusable: `cutover` refuses it ("…last rehearsal was
  refused" or "…did not finish") and the run has no `damage.json` until a
  `rehearse` of the same `--run` passes. A refusal before the build (free disk
  space, the target) leaves the earlier rehearsal as it was.
- `--to-prefix` and `--to-bucket` are aliases for `--to prefix=` and
  `--to bucket=`. A v2 at a bucket's root needs `bucket=`.
- `@swamp/s3-datastore` and `@swamp/gcs-datastore` need 2026.12.08.2 or later;
  recommend 2026.12.08.4 or later, whose rehearsal also reports bucket objects
  v2's index doesn't name (older versions skip that report-only check).
- Only the `--to` values (as the extension normalises them) are written into
  `.swamp.yaml`; a `--to` key the extension ignores refuses. A namespaced v2 is
  seeded solo at its new place; the switch drops the datastore-level
  `namespace:`, and revert restores it.

## Rehearse refuses on v2 damage

- A refusal prints 20 mismatches; the rest, with `check`, `path`, `expected` and
  `actual`, are in `.swamp/migrate-v3/<run>/mismatches.json` (past the
  verifier's 10,000 cap they are only counted, as `unlisted`).
- A `latest` marker out of step with its versions, or a listed version whose
  `metadata.yaml` or `raw` is gone (a bucket object lost, or only `raw` listed),
  is v2 damage. The refusal names `swamp doctor datastores --repair`: stop
  serve, push the cache, preview it, run it with `-y`, then rehearse again. It
  drops the unreadable versions and moves `latest` to the newest readable one; a
  name with no readable version is reported and left alone, and a version the
  bucket lost but this cache still holds is kept and listed, to restore from the
  cache.
- A mismatch in `mismatches.json` with a known remedy carries it as `repair`:
  `v2_index_damage` for the doctor repair, or `restore_from_cache` for an object
  the bucket lost that this cache still holds, and for the rest of a name whose
  `latest` names such a version (a `--full-read` rehearse checks the cache for
  each lost object). Restore those to the bucket, then rehearse again; the
  doctor repair keeps them, and with nothing else to repair reports
  `v2_index_damage_restore_needed`.
- `--salvage` with `doctor datastores --repair` keeps such a version's surviving
  files instead of dropping them: each goes to `.swamp/salvaged-v2-data/<run>/`
  with a `manifest.json` (metadata `unknown`), its number is held, then it is
  removed from v2. On a filesystem datastore this covers every version the
  repair removes whose raw is not empty, the latest one included, and `latest`
  moves to the newest readable version. On a bucket, a name whose marker names
  the version is left alone. If a model has no version left afterwards, rehearse
  warns that its version floors cannot be carried and cutover needs
  `--accept-dropped-floors`.
- A version whose `metadata.yaml` names another name or version than its path
  refuses as `metadata_name_mismatch`, naming both and any path it collides
  with. Fix the directory name or the `name:`/`version:` field, then rehearse
  again.
- Objects the index does not list are orphans: reported in `damage.json`, left
  in v2, never refused.

## Freeze, late writes and revert

- `cutover` freezes v2 under a lock that outlives the command; v2 readers are
  told "This datastore was migrated to v3 and moved to …".
- A write to v2 after the freeze stops `finish`. If v3 holds no commits of its
  own, `finish` switches back to v2 itself ("…so it was switched back and v2 is
  live again"): don't delete v2, and migrate again later with a new `--run`. If
  v3 has its own commits, a v3 serve is running, or v3 can't be read back,
  nothing changes: the user carries the late v2 changes into v3, or reverts and
  re-enters the v3 commits.
- When revert stops being clean, by backend:
  - **Filesystem:** never refused for v3's own commits (there is no `finish`).
    They stay in the v3 directory; revert lists them, with the control plane
    keys v3 wrote after the cut-over (by modification time, so a removal is not
    seen), in its output and in `.swamp/migrate-v3/<run>/left-in-v3.json` before
    anything moves. Commits already compacted in v3 are only counted (`folded`).
    A list that cannot be made (a damaged v3) never blocks the revert: it goes
    ahead and says why (`leftInV3Unlisted`).
  - **Bucket or extension:** `revert` before `finish` restores v2; with commits
    already in v3 it needs `--discard-v3-commits`, and those commits stay in v3.
    Either way it lists them, and the control plane keys v3 added, changed or
    removed (compared with what the cut-over carried), in the same
    `left-in-v3.json`; the refusal names the file. After `finish` revert is
    refused.
- To check before reverting: `cutover` prints the switch cursor (filesystem
  `switchCursor`, bucket `bucket.cursor`);
  `swamp datastore log --since
  <cursor>` lists every commit after it (cursor,
  time, principal, subject). Control plane changes (schedule pauses, app
  approvals) are not commits: `migrate-v3 verify` notes them.
- A bucket or extension cutover needs macOS or Linux (Litestream); on Windows it
  refuses before freezing. Revert works everywhere.
- Its first v3 image may take up to `--timeout <seconds>` (max 21600) to upload;
  without it the datastore's `syncTimeoutMs`, then
  `SWAMP_DATASTORE_SYNC_TIMEOUT_MS`, then 300s. A timeout reopens v2; a run
  whose seed installed a copy that never published cannot seed again: cut over
  with a new `--run`, a new `--to` prefix and a longer `--timeout`.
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

1. Stop serve (SIGTERM and wait, or the daemon's stop). Workers may stay
   connected: they don't block a migration. `rehearse` may run while serve is
   up; `cutover` refuses and names it.
2. `migrate-v3 rehearse --run <id>`
3. `migrate-v3 cutover --run <id> --to <key>=<value>`
4. `migrate-v3 finish --run <id>`
5. Run each `grantWarnings` command the user wants (see below).
6. Commit `.swamp.yaml`.
7. Optional hardening: `swamp datastore claim --address <addr>`; then serve
   needs `--address <addr>`, and direct checkout writes are refused.
8. Start serve with its usual flags.

- **Workers:** may stay connected; they don't block a migration and reconnect
  once serve is back. If the user stopped them, restart them with exactly the
  same `swamp worker connect` command (same enrollment `--token`,
  `--server-token`, `--cache-dir`); no re-enrollment.
- **Members:** unchanged v2 `.swamp.yaml` with `serverAddress` keeps working
  through serve. A pulled v3 `.swamp.yaml` is team mode: local reads need the
  data read grant, or use `--server`. A stale v2 clone with storage credentials
  is refused with "…moved to <location>. Point this repository at it"; pulling
  fixes it.
- **Revert:** only between cutover and finish, with serve stopped:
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
