# Repository Troubleshooting

## Table of Contents

- [Common Errors](#common-errors)
  - ["Not a swamp repository"](#not-a-swamp-repository)
  - [Config File Issues](#config-file-issues)
  - [Skills Not Loading](#skills-not-loading)
  - [Stuck Datastore Lock](#stuck-datastore-lock)
- [Recovery Procedures](#recovery-procedures)

## Common Errors

### "Not a swamp repository"

**Symptom**: `Error: Not a swamp repository: /path/to/dir`

**Causes and solutions**:

1. **Repository not initialized**:

   ```bash
   swamp repo init --json
   ```

2. **Missing .swamp.yaml marker file**:

   ```bash
   # Check if marker exists
   ls -la .swamp.yaml

   # Restore it if it was committed
   git checkout -- .swamp.yaml
   ```

   Run `swamp repo init` only when no copy exists. The new file does not name
   the datastore the repository used: reconnect a shared one with
   `swamp datastore setup` before running anything.

3. **Running from wrong directory**:

   ```bash
   # Verify you're in the right place
   pwd
   ls -la .swamp/
   ```

### Config File Issues

#### .swamp.yaml Corrupted

**Symptom**: Parse errors on any swamp command

**Diagnose**:

```bash
cat .swamp.yaml
# Check for YAML syntax errors
```

**Solution**: Fix the YAML by hand or restore the file from version control.
`swamp repo init --force` cannot repair it: it reads the file and keeps its
settings.

#### .swamp.yaml Holds No Settings

**Symptom**: `Error: /path/to/dir/.swamp.yaml holds no settings`

The file is empty, or holds only comments, `{}`, a list or a single value.

**Solution**: Restore it from version control. Only when no copy exists, run
`swamp repo init --force`, which writes a new file, then reconnect a shared
datastore with `swamp datastore setup` before running anything.

#### .swamp.yaml Missing Fields

**Symptom**: `Error: Missing required field: swampVersion`

**Solution**: Run upgrade to fix missing fields:

```bash
swamp repo upgrade --json
```

### Skills Not Loading

**Symptom**: Skills not available after init or upgrade

**Diagnose**:

```bash
ls -la .claude/skills/
```

**Solutions**:

1. **Run upgrade**:

   ```bash
   swamp repo upgrade --json
   ```

2. **Manual check**:

   ```bash
   # Verify skills directory structure
   find .claude/skills -name "SKILL.md"
   ```

3. **Reinitialize skills only**:

   ```bash
   swamp repo upgrade --json
   ```

### Stuck Datastore Lock

**Symptom**: `swamp` commands hang on `datastore·sync Pushing changes to ...`,
or fail with `SyncTimeoutError: Datastore push/pull timed out after Nms`, or
livelock on `Global lock held by <holder> appears stale ... — proceeding`
followed by repeated attempts to acquire.

**Cause**: A previous `swamp` process crashed or was killed before releasing the
datastore lock. The lock file/object in S3 or the filesystem still names a
holder that is no longer running.

**Diagnose**:

```bash
swamp datastore lock status
```

Shows the holder (hostname, pid, acquiredAt, ttlMs). If the holder is on a
host/runner that is no longer running, the lock is orphaned.

**Solutions**:

1. **Wait for TTL expiry**: Locks self-expire after `ttlMs` (30s default).
   Non-interactive — just wait.

2. **Force-release the global lock** (breakglass):

   ```bash
   swamp datastore lock release --force
   ```

   The `--force` flag is required. Bypasses `release()` and deletes the lock
   directly. Use when a crashed process left a lock that hasn't expired yet.

3. **Force-release a specific per-behavior lock**:

   ```bash
   swamp datastore lock release --force --model <type>/<id>
   ```

   Example: `swamp datastore lock release --force --model aws-ec2/my-server`.

**Related knobs**:

- `SWAMP_DATASTORE_SYNC_TIMEOUT_MS` — hard deadline per direction (push or pull)
  in milliseconds. Default 300000 (5 minutes). Increase for very large
  datastores on slow networks; decrease to fail faster in tight CI loops.

### Push Failed After the Command Succeeded

**Symptom**: a command finishes its work, then exits non-zero with
`datastore_push_failed`:
`This command's changes are saved on this host but did
not reach the datastore (...)`.

**Cause**: the push to the remote datastore failed (a dropped connection, a
refused upload). The local change is kept; only the remote copy is missing.

**Fix**: run `swamp datastore sync --push` once the datastore is reachable. The
next command that pushes publishes the change too.

When the datastore was unreachable as the push began, a mutating run can instead
fail with `model_lock_lost` ("could not confirm its lock"): swamp could not
prove it still held the behavior's lock, so it discarded the run's data. Nothing
is left to push. Run the method again once the datastore is reachable.

## Recovery Procedures

### Recover from Corrupted Repository

**Step 1: Backup current state**

```bash
cp -r .swamp/ .swamp.backup/
cp .swamp.yaml .swamp.yaml.backup
```

**Step 2: Correct `.swamp.yaml`**

Restore it from version control or fix it by hand. The next step keeps its
settings, wrong ones included.

**Step 3: Rewrite swamp's files**

```bash
swamp repo init --force --tool <tool> --json
```

**Step 4: Verify**

```bash
swamp behavior search --json
swamp workflow search --json
```

### Recover from Deleted .swamp Directory

If `.swamp/` was accidentally deleted but `models/`, `workflows/`, `vaults/`
symlinks still point to the old locations:

**Step 1: Check if data is truly gone**

```bash
ls -la models/
# If symlinks are broken, the data is gone
```

**Step 2: Reinitialize**

```bash
swamp repo init --force --json
```

**Step 3: Recreate behaviors from source (if you have backups)**

If you have the behavior definition YAML files backed up:

```bash
# For each behavior definition
swamp behavior create <type> <name> --json
# Then edit to restore the configuration
```

### Recover from Git Merge Conflicts in .swamp

**Step 1: Resolve YAML conflicts manually**

Edit conflicting files in `.swamp/` to pick the correct version.

**Step 2: Validate all behaviors**

```bash
swamp behavior validate --json
```

### Fix Permissions Issues

**Symptom**: Permission denied errors when reading/writing files

**Solution**:

```bash
# Fix ownership
chown -R $(whoami) .swamp/

# Fix permissions
chmod -R u+rw .swamp/

# Fix executable bits on directories
find .swamp -type d -exec chmod u+x {} \;
```

### Rebuild Everything from Scratch

**Nuclear option** — when nothing else works:

```bash
# 1. Backup any custom data
cp -r extensions/ extensions.backup/
cp -r models/ models.backup/ 2>/dev/null || true

# 2. Remove everything
rm -rf .swamp/ .claude/ models/ workflows/ vaults/ .swamp.yaml

# 3. Reinitialize
swamp repo init --json

# 4. Restore extensions
cp -r extensions.backup/* extensions/
```

**Note**: This loses all behavior data and workflow history. Only use as last
resort.

## Lock Internals

Write commands (create, edit, delete, run, gc) acquire the lock via
`requireInitializedRepo()`. Read-only commands (search, get, list, validate,
history) use `requireInitializedRepoReadOnly()` which skips the lock, allowing
them to run concurrently with write operations.

**Lock status output shape:**

```json
{
  "holder": "user@hostname",
  "hostname": "hostname",
  "pid": 12345,
  "acquiredAt": "2026-03-10T12:00:00.000Z",
  "ttlMs": 30000
}
```

Returns `null` if no lock is held.

## Extension Datastore --skip-migration

`--skip-migration` on `swamp datastore setup extension` skips only the
local→remote push; the remote→local hydration step still runs, so a fresh
contributor can opt out of pushing their `.swamp/` without ending up with an
empty cache. Legacy type name `s3` is auto-remapped to `@swamp/s3-datastore`.

## Legacy Extension Layout Migration

If `swamp repo upgrade` detects extensions tracked at a legacy on-disk layout
(`extensions/<type>/…` or `.swamp/pulled-extensions/<type>/…`), it re-pulls each
one into the current per-extension subtree
(`.swamp/pulled-extensions/<ext-name>/<type>/…`) and sweeps the old files
automatically. This step requires registry access; on failure, the legacy files
are preserved and the error names the affected extensions.
