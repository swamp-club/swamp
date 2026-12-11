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

## Before starting

- **Run it where the repository is.** For a datastore `swamp serve` serves: stop
  serve and run the steps on the machine that holds serve's repository.
  `migrate-v3 --server` refuses (`datastore_migrate_v3_through_serve`). A repo
  `serverAddress` or `SWAMP_SERVE_URL` does not refuse: serve's own checkout
  carries them.
- **Other swamp processes** that can write this datastore make cutover, finish
  and revert refuse; ones on other repos or datastores don't.
- **Disk:** the rehearsal builds a full v3 copy beside v2.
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
- Only the `--to` values are written into `.swamp.yaml`. A namespaced v2 is
  seeded solo at its new place; the switch drops the datastore-level
  `namespace:`, and revert restores it.

## Freeze, late writes and revert

- `cutover` freezes v2 under a lock that outlives the command; v2 readers are
  told "This datastore was migrated to v3 and moved to …".
- `finish` refuses with "v2 changed after the freeze" when something wrote v2
  after the freeze: revert, then migrate again with a new `--run`.
- `revert` before `finish` restores v2. With commits already in v3 it needs
  `--discard-v3-commits`; those commits stay in v3.
- A bridged extension (no `replicaTarget()`) whose lock lacks `retain()` is
  refused before anything is locked; S3 and GCS only warn.

## What moves

- Every record with its full history, verified byte-for-byte at rehearsal and
  under the freeze.
- The control plane (`_control`, including the repo's own `.swamp/_control`)
  under the same rule as `datastore setup`: everything except `active-runs/`,
  v3's own records, `.tmp` files and the format marker. See
  [../../share/references/control-plane.md](../../share/references/control-plane.md).
- Symbolic links in a filesystem datastore are followed as v2 reads them and
  listed; a loop, or a link to anything else, refuses and names it.

## A served datastore

<!-- PENDING: the proven sequence from the live served journeys: stopping
     serve, the cutover and finish flags, claim, starting serve on v3, and
     what members and workers do. -->
