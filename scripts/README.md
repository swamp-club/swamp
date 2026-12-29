# Release artifacts

The release workflow builds all five variants, uploads versioned archives and
checksums to `gs://swamp-club-artifacts`, creates a GitHub Release with the
original binaries and `checksums.txt`, then dispatches UAT. GitHub Release tags
retain the `v<version>` format used by swamp-uat. The original release notes
include the PR title/body (or latest commit for manual runs) and installation
commands for all platforms. The workflow does not read/write
`swamp/stable.json`. Windows smoke tests and Docker builds download the
versioned GCS objects through the public `artifacts.swamp-club.com` edge and
verify their checksums before use. These download-only jobs receive no cloud
credentials.

Configure the repository secret `GCP_SERVICE_ACCOUNT_KEY` with a service-account
JSON key granting object create/read access to the bucket. Stable promotion is
owned by the separate UAT publisher. Coordinate rollout with
[swamp-uat#754](https://github.com/swamp-club/swamp-uat/pull/754): that consumer
must read the versioned GCS artifacts before GitHub Release publication is
removed.

```sh
# Requires gcloud authentication, python3, sha256sum, and built dist/ assets
# including checksums.txt. GCS_BUCKET and BINARIES_DIR override defaults.
bash scripts/upload_release_artifacts.sh <version>

# Verifies an archive checksum; extracts Unix binaries as <directory>/swamp.
# For Windows, leaves <directory>/swamp-windows-x86_64.zip for Expand-Archive.
bash scripts/download_release_artifact.sh <version> linux/x86_64 <directory>

# Local object-store tests; does not contact GCS or publish a release.
deno run test scripts/release_artifacts_test.ts
```

To test the actual cross-platform build from a PR branch, manually dispatch the
Release workflow with that branch selected:

```sh
gh workflow run release.yml --ref <pr-branch> -f dry_run=true
```

Manual runs default to dry-run; non-`main` branches always dry-run even if the
input is false. A dry run builds the dashboard and all five binaries, generates
and verifies checksums, and packages every artifact, printing the intended GCS
paths and hashes. It needs no publishing credentials and skips GCS access,
GitHub Release creation, UAT dispatch, and the downstream
Windows-smoke/Docker-publishing jobs (which consume published artifacts). A
merged PR still publishes normally. To manually publish from `main`, explicitly
pass `-f dry_run=false`.

For locally built binaries,
`DRY_RUN=true bash scripts/upload_release_artifacts.sh
<version>` exercises the
same packaging without GCS access.

Each release also publishes `swamp/<bare>/version`, where `<bare>` is the
version without its `-sha` suffix and the body is the full version. That is the
form `swamp repo init` and `swamp repo upgrade` record as `swampVersion` in
`.swamp.yaml`; `install.sh` and `install.ps1` resolve a bare `--version` through
it, then download and verify the full version as usual. The pointer is uploaded
after every variant, so an interrupted release leaves none.

`POINTER_ONLY=true` uploads only the pointer of an already published release.
`scripts/backfill_version_pointers.sh` runs it for every GitHub release, skipping
tags whose artifacts never reached the bucket, and needs the same gcloud access:

```sh
DRY_RUN=true bash scripts/backfill_version_pointers.sh
bash scripts/backfill_version_pointers.sh
```

Versioned uploads use create-only generation preconditions. Retries accept only
identical bytes. Unix archives use Python's USTAR format with name `swamp`, mode
0755, UID/GID zero, empty owner/group names and zero timestamps, wrapped in gzip
with an empty filename and zero mtime. Consumers should use the uploaded archive
directly; any repackager must use this same format. Windows ZIPs are preserved
byte-for-byte from the build.

# Binary size limits

`scripts/compile.ts` embeds only the npm packages reachable from `main.ts`, so
the dashboard's build packages stay out of the binary.
`scripts/check_binary_size.ts` fails when a binary exceeds its target's limit in
`scripts/binary_size_limits.json`. `verify-build` checks the host target, and
the release workflow checks all five before anything uploads.

Each limit is a release build's size plus about 15 MB, in megabytes (1,000,000
bytes). Release builds are bundled, with their source maps embedded; the
unbundled `--no-bundle` build of the same commit is about 32 MB larger, because
it embeds the whole folder of every package in `INLINED_NPM_PACKAGES`, so
rolling back the default raises every limit in the same change. A release build includes the dashboard, which `verify-build` does not
build, so set limits from
`deno run build-dashboard && deno run compile --target <target>`. When a size
increase is intended, raise the limit in the same change so reviewers see it. A
leak smaller than the margin passes.

```sh
deno task check-binary-size swamp
deno task check-binary-size x86_64-apple-darwin=dist/swamp-darwin-x86_64
```

# Test shards

`scripts/test_shards.ts` runs the whole suite as many `deno test` processes, with
the `test` task's flags, and reports one combined result. `verify-build` uses
it. A run fails when any process fails or leaves temp entries behind, and it
refuses to start unless its plan runs every test file exactly once. Before any
test starts it runs the `test-deps` task, and stops if that fails: the `test`
task reads npm packages from a local `node_modules` (`--node-modules-dir=manual`),
because a Worker that resolves npm through Deno's process-wide npm resolver can
hang there, and every later one with it.

Which process a file runs in depends on its recorded time:

- **Heavy files** (`HEAVY_SECONDS` or more) and `OWN_PROCESS_FILES` each get a
  process of their own. Files in one process contend on process-wide locks, and
  a stalled Worker load in one can fail the others' tests.
- **Small files**, those with no recorded time, are grouped: about 20 load into
  one module graph, so they share global state. The group comes from a hash of
  the path, so adding a file changes one group.
- **The rest** share processes, but each keeps a module graph of its own.

Heavy files start longest first, one per core up to 16. The processes that share
run beside them, at most two at once, because each takes several times the
memory of a heavy file's. `--shards <n>` lowers the total. With `--shards 1`, on
Windows and below four cores, it runs plain `deno test` over what the config
includes. That run leaves the `OWN_PROCESS_FILES` out with `--ignore`, which
repeats every configured exclude, because Deno's `--ignore` replaces the
config's `test.exclude`.

## When a test fails only in a group

The summary names the files to run alone. One that passes alone relies on global
state another file changed. Prefer restoring the state in the test that changes
it; otherwise add the file to `ISOLATED_FILES`. A file that reconfigures LogTape
is found by its source and never grouped. The scheduled flaky-test job runs
every file ungrouped, so it finds a test that passes only because of its group.

## Temp files

Temp files are kept in memory, because the suite's cost is largely disk syncs:

- **Linux**: a private, size-capped tmpfs made with `bwrap`. The memory is freed
  when the run ends, even by SIGKILL.
- **macOS**: a RAM disk under `/Volumes/swamp-ts-*`. A run that is force-killed
  leaves its disk attached, and the next run detaches it.

The runner starts a copy of itself to run the tests there. The copy stops them
when the runner ends, however it ends.

The normal temp dir is used instead, and the run says so, when neither can be
made or when free memory is under twice the cap. Tests that make short socket
paths under `/tmp` always write to disk.

## Weights

`scripts/test_shard_weights.json` holds the recorded test seconds of each file
over 1 s. Stale weights only make a run slower; every test file still runs.
Refresh them on a quiet machine when a run's slowest processes are not its
heaviest files. Recording turns grouping off:

```sh
deno task test-shards                        # the whole suite
deno task test-shards --no-check --shards 2  # at most 2 processes at once
deno task test-shards --record-weights       # rewrite the weights from this run
```

To run one file, use `deno run test <file>`, after `deno run test-deps` once
and again whenever `deno.lock` changes.

# License Compliance

Swamp generates a [CycloneDX](https://cyclonedx.org/) Software Bill of Materials
(SBOM) describing every third-party dependency it ships, with an SPDX license
for each. The SBOM is the input to license-compliance scanning — verifying that
the licenses of bundled dependencies are compatible with how swamp is
distributed.

The generator lives in `scripts/generate_sbom.ts` and runs via `deno run sbom`.

## Why a custom generator

Swamp is a Deno project: its dependency graph spans both npm and JSR packages,
recorded in `deno.json`/`deno.lock`. Off-the-shelf SBOM and SCA tools (FOSSA,
Trivy, Syft) have no native Deno analyzer — pointed at the repo they discover
nothing, or only an unrelated npm sub-project. The authoritative graph comes
from `deno info --json main.ts`, so the generator reads that and emits a
standard CycloneDX document any tool can consume.

## SBOM generation

```bash
deno run sbom                 # write sbom.cdx.json (the default)
deno run sbom --output -      # write to stdout instead
deno run sbom --offline       # use cached license data only, no network
```

Discovery uses `deno info --json main.ts` — the resolved graph of npm packages
(with their local cache paths) and every jsr.io module specifier. The output is
CycloneDX 1.6 JSON, sorted deterministically, with one `library` component per
dependency plus the dependency relationship graph.

`sbom.cdx.json` is git-ignored (it is a build artifact). The JSR license cache
(`scripts/jsr_license_cache.json`) **is** committed, so CI and offline runs are
deterministic.

## License resolution

A license is resolved for every component:

- **npm** — read from the package's cached `package.json` (`license`, the
  deprecated `licenses` array, or an object form), entirely offline. Falls back
  to the npm registry if a package isn't cached locally.
- **JSR** — fetched from the JSR per-version API
  (`api.jsr.io/scopes/{scope}/packages/{name}/versions/{version}`) and persisted
  to `scripts/jsr_license_cache.json`. Repeat runs and CI read from the cache
  and never hit the network for already-seen versions. `@std/*` packages that
  declare no license resolve to MIT (the Deno standard library license).

A component with no resolvable license is emitted as `NOASSERTION`, and the
generator exits non-zero — a built-in signal that a dependency needs manual
review.

## CycloneDX required fields

The SBOM populates the fields downstream tools (e.g. FOSSA's required-field
check) expect for every component:

- **Supplier** — npm packages use the `author` name; JSR packages use the scope
  (e.g. `@std`).
- **PURL** — `pkg:npm/...` for npm and `pkg:jsr/@scope/name@version` for JSR.
- **Relationship data** — every component has a `dependsOn` entry (leaves carry
  an explicit empty list); npm and jsr→jsr edges are included.
- **BOM author** and **creation timestamp** are set in `metadata`.

## Scanning with FOSSA

[FOSSA](https://fossa.com/) ingests the CycloneDX SBOM directly. Set
`FOSSA_API_KEY`, then:

```bash
deno run sbom                       # regenerate the SBOM
fossa sbom analyze sbom.cdx.json    # upload and analyze
fossa sbom test sbom.cdx.json       # check for license-policy violations
```

`fossa sbom test` exits non-zero when the analyzed SBOM violates the
organization's license policy. A push-only `FOSSA_API_KEY` can upload and
trigger scans but cannot read issue details back — use a full-access key, or
view the report in the FOSSA web app, to inspect violations.

## Related

- `scripts/audit_deps.ts` (`deno run audit`) — the separate OSV-based
  vulnerability audit, which scans the same dependency set for known CVEs. Note:
  `design/surfaces/audit.md` documents the AI agent activity audit, not the OSV
  scanner.
