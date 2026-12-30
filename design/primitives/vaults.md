---
audience: maintainer, operator
last-verified: 2026-12-01 @ uncommitted
---

# swamp vaults

A swamp vault stores secrets that workflows and behaviors use through named
vault configurations. It puts one interface over different secret management
systems.

## Architecture

- **Named Vaults**: each vault has a user-defined name, configured in
  `vaults/{vault-type}/{id}.yaml`. Under `managedConfig: true` the configs live
  in the datastore's `config/vaults/` tier instead. When the caller passes no
  `vaultsDir`, `VaultService.fromRepository()` finds them through the managed
  config registry, so `vault.get()` expressions, serve and CLI commands all
  read the same configs.
- **Vault Types**: each vault names its storage system. `local_encryption` is
  built in; `@swamp/aws-sm`, `@swamp/azure-kv` and `@swamp/1password` are
  extensions.
- **Clean Interface**: all vaults implement one common interface.
- **Expression Integration**: vaults are read in CEL expressions with
  `${{ vault.get(vault_name, key) }}`.

## Secret Storage

Secrets are stored in the datastore `secrets/` directory (default
`.swamp/secrets/`), by vault type and name:

```
vaults/
  {vault-type}/
    {id}.yaml                        # Vault configuration (top-level, tracked in git)

.swamp/secrets/                      # Datastore path (default)
  {vault-type}/
    {vault-name}/
      .key                           # Encryption key (for local_encryption with auto_generate)
      {secret-key}.enc               # Encrypted secret files
```

With `auto_generate`, a `local_encryption` vault creates its key only while its
directory holds no encrypted data (`*.enc` at the top level, in `.annotations/`
or in `.refresh/`). If that data exists and the key file is missing or empty,
every read and write refuses with `vault_key_missing` rather than minting a key
that could never decrypt it.

The secrets path is computed at runtime by the datastore path resolver
([datastores](../enablers/datastores.md)). A `local_encryption` vault config
does not store `base_dir` unless the user set one: an unset or empty
`base_dir` is the repository root, filled in when the vault loads by
`withRuntimeBaseDir` (`src/domain/vaults/local_encryption_key_source.ts`).
`VaultService`, the datastore expression resolver, `vault migrate` and
`vault edit` all build providers through it, so an unset `base_dir` never
falls back to the working directory, and the committed config works in every
clone. A remote-execution worker builds no vault provider: a dispatched step
reads and writes secrets through the orchestrator's capability service and
data plane, so an unset `base_dir` is the serve repo
([remote execution](../enablers/remote-execution.md)). Configs
written before swamp-club#3259 may hold an absolute `base_dir`; it is used as
stored and never rewritten.

`withRuntimeBaseDir` also expands a leading `~` or `$HOME` in a set
`base_dir`, then resolves a relative one against the repository, as
`datastore.path` does; the provider expands a leading `~` or `$HOME` in
`key_file` and `ssh_key_path` too, but does not resolve them against the
repository. Expansion happens when the vault loads and never in stored config, so
a committed `$HOME/...` works on every machine. No other variable is expanded:
vault configs are committed, and an expanded path outside the repository can be
shown to a user or a serve client, so a general expander would let a committed
config print environment values. The key-source check over `--server` compares
the stored text, before any expansion. When `base_dir` does not exist,
`list` refuses with an error naming the field rather than reporting an empty
vault; `vault put` treats that refusal as "no secret yet", since its write
creates the directory.

### Key source over `--server`

`base_dir`, `key_file`, `ssh_key_path` and `auto_generate` decide where a
`local_encryption` vault reads its key and stores its secrets on the host.
With `ssh_key_path` unset and `auto_generate` unset or false, the provider reads
the host's `~/.ssh/id_rsa`, so `auto_generate` is one of them too. These are
the key-source fields (`src/domain/vaults/local_encryption_key_source.ts`). A
`swamp serve` client does not own the server's filesystem, so over `--server`:

- `vault edit` must keep each key-source field at its stored value. A repair
  of a vault whose YAML no longer parses cannot read them, so it gets the
  server defaults (`auto_generate: true`, `base_dir` the serve repo).
- `vault create` and `vault migrate` to `local_encryption` refuse any
  key-source field other than those defaults, and store the defaults.

The defaults are stored as `auto_generate: true` with `base_dir` unset, which
resolves to the serve repo when the vault loads; a `base_dir` equal to the
serve repo is accepted and stored unset. The stored config therefore never
shows the server's repo path to a client.

Errors name the fields, never their values. The libswamp use cases apply the
rule by default; only the local CLI passes `trustKeySource`, since a local
user already owns the host (swamp-club#2690).

## Vault Provider Interface

Every vault implementation must implement `VaultProvider`:

```typescript
interface VaultProvider {
  // Retrieve a secret value by key
  get(secretKey: string): Promise<string>;

  // Store a secret value with the given key. `options.tags` carries
  // provider-native tags (populated from `swamp vault put --label k=v`).
  put(
    secretKey: string,
    secretValue: string,
    options?: VaultPutOptions,
  ): Promise<void>;

  // List all secret keys in the vault (returns key names only, not values)
  list(): Promise<string[]>;

  // Get the name/type of this vault provider
  getName(): string;
}
```

## Vault Annotation Provider Interface

Annotations are optional metadata on secrets: URL, notes, labels. A provider
that implements `VaultAnnotationProvider` alongside `VaultProvider` supports
them; other providers are unaffected.

```typescript
interface VaultAnnotationProvider {
  getAnnotation(secretKey: string): Promise<VaultAnnotation | null>;
  putAnnotation(secretKey: string, annotation: VaultAnnotation): Promise<void>;
  deleteAnnotation(secretKey: string): Promise<void>;
  listAnnotations(): Promise<Map<string, VaultAnnotation>>;
}
```

Support is detected by a runtime type guard (`isVaultAnnotationProvider()`),
not by compile-time types. An extension provider opts in when its
`createProvider` returns an object that implements both interfaces.

## Vault Refresh Hook Provider Interface

Refresh hooks are optional per-secret metadata that tell swamp how to refresh
short-lived credentials. Providers opt in by implementing
`VaultRefreshHookProvider` alongside `VaultProvider`.

```typescript
interface VaultRefreshHookProvider {
  getRefreshHook(secretKey: string): Promise<RefreshHook | null>;
  putRefreshHook(secretKey: string, hook: RefreshHook): Promise<void>;
  deleteRefreshHook(secretKey: string): Promise<void>;
}
```

Detection uses a runtime type guard (`isVaultRefreshHookProvider()`), as with
annotations.

## Vault Delete Provider Interface

Deleting secrets is also opt-in, via `VaultDeleteProvider` alongside
`VaultProvider`. Other providers report "unsupported" to `swamp vault delete`.

```typescript
interface VaultDeleteProvider {
  delete(secretKey: string): Promise<void>;
}
```

Detection uses a runtime type guard (`isVaultDeleteProvider()`), as above.
`VaultService.delete()` only calls `provider.delete()`
(`src/domain/vaults/vault_service.ts`). The `local_encryption` provider's own
`delete()` also removes the secret's annotation and refresh hook, best-effort
(`src/domain/vaults/local_encryption_vault_provider.ts`). Extension providers
must do their own cascade.

The built-in providers (`local_encryption`, `mock`) implement this interface.
Extension providers (e.g. `@swamp/1password`, `@swamp/aws-sm`) may opt in the
same way as for annotations.

### Refresh Hook Value Object

`RefreshHook` is an immutable value object:

- `command: string`: the shell command to run (e.g.
  `gcloud auth print-access-token`)
- `ttlMs: number`: milliseconds until the value is stale
- `lastRefreshedAt: Date | null`: when the value was last refreshed (UTC)

The value is stale when `Date.now() - lastRefreshedAt.getTime() >= ttlMs`. Both
sides are UTC, so the local timezone plays no part.

### Refresh on Read

When `VaultService.get()` is called with refresh options configured:

1. Check whether the provider supports refresh hooks.
2. If a hook exists for the key, check whether the value is stale.
3. If stale, run the command via `executeProcess` and trim trailing whitespace
   from stdout. Write the new value back via `provider.put()`, update
   `lastRefreshedAt`, and return the new value.
4. If the command fails, or succeeds with empty stdout, log a warning and
   return the stale value. An empty result is never written back. The warning
   names the key and the vault, never the command's output or the error it
   threw (a refresh command prints the secret it mints), and says to run the
   command by hand to see why it failed.

This is invisible to callers: a `vault.get()` in CEL expressions and workflows
refreshes when its value is loaded for delivery, with no extra workflow code.
The existence check does not refresh: `has()` runs no hook, though a probe read
of a provider without `has()` does.

### Refresh Hook CLI

```bash
# Register a refresh hook when storing a secret
swamp vault put my-vault GCP_TOKEN \
  --refresh-from "gcloud auth print-access-token" \
  --refresh-ttl 50m

# Remove a refresh hook
swamp vault put my-vault GCP_TOKEN --clear-refresh

# View refresh hook configuration
swamp vault inspect my-vault GCP_TOKEN
```

### Refresh Hook Storage (local_encryption)

The built-in `local_encryption` provider stores refresh hooks as encrypted JSON
in a `.refresh/` subdirectory next to `.annotations/`:

```
.swamp/secrets/local_encryption/{vault-name}/
  GCP_TOKEN.enc              # encrypted secret value
  .annotations/
    GCP_TOKEN.enc            # encrypted annotation metadata
  .refresh/
    GCP_TOKEN.enc            # encrypted refresh hook config
```

### Annotation Storage (local_encryption)

The built-in `local_encryption` provider stores annotations as encrypted files
under `.annotations/`:

```
.swamp/secrets/local_encryption/{vault-name}/
  my-api-key.enc          # encrypted secret value
  .annotations/
    my-api-key.enc        # encrypted annotation (same AES-GCM key)
```

The subdirectory avoids filename clashes with secret keys that end in `.meta`
or similar suffixes.

### Annotation CLI

```
swamp vault annotate <vault> <key> --url <u> --notes <text> --label <k=v>
swamp vault annotate <vault> <key> --remove-label <key>
swamp vault inspect <vault> <key>
swamp vault annotate <vault> <key> --clear
```

Annotations merge: only the fields given as flags change, and other fields are
kept. `--remove-label` removes one label by key and can be repeated. `--clear`
removes all annotations and cannot be combined with other annotation flags.

### Vault Inspect Output

`swamp vault inspect <vault> <key>` shows all metadata for a vault item without
the secret value:

- `sizeBytes`: byte length of the stored value (UTF-8)
- `sizeChars`: character count of the stored value
- `valueType`: always `"string"` (the provider interface stores strings)
- `annotation`: url, notes, labels, updatedAt (if the provider supports
  annotations)
- `refreshHook`: command, ttl, lastRefreshedAt (if the provider supports
  refresh hooks)

Inspect degrades gracefully. If a provider lacks annotations or refresh hooks,
those fields are `null`, and the `supportsAnnotations` /
`supportsRefreshHooks` booleans tell "not supported" from "supported but
empty."

The secret value is never returned. A deps factory function calls `get()` and
returns only the byte length, so the secret never enters the operation's
scope.

### JSON Output

```json
{
  "vaultName": "my-vault",
  "secretKey": "API_KEY",
  "vaultType": "local_encryption",
  "sizeBytes": 42,
  "sizeChars": 42,
  "valueType": "string",
  "supportsAnnotations": true,
  "hasAnnotation": true,
  "annotation": {
    "url": "https://console.aws.amazon.com/iam",
    "notes": "Production API key",
    "labels": { "env": "prod" },
    "updatedAt": "2026-01-15T10:30:00.000Z"
  },
  "supportsRefreshHooks": false,
  "hasRefreshHook": false,
  "refreshHook": null
}
```

## Vault Existence Provider Interface

A provider that can tell whether a secret exists without reading its value
opts in via `VaultExistenceProvider` alongside `VaultProvider`.

```typescript
interface VaultExistenceProvider {
  has(secretKey: string): Promise<boolean>;
}
```

The contract of `has(secretKey)` is that `get(secretKey)` would succeed under
the same provider credentials: `true` exactly when `get` would resolve, `false`
for a key that does not exist, and the same error `get` raises when the caller
is not authorized. Presence in a listing or a describe call is not enough, and
`has` never reads the value. A provider whose API cannot answer without reading
the value does not implement it; the typed-secrets existence check
(`design/enablers/typed-secrets.md` Section 3.4) then falls back to one probe
read per reference per run.

Detection uses a runtime type guard (`isVaultExistenceProvider()`), as above,
so any `has` method opts a provider in; one that means something else must be
renamed or brought to the contract. `VaultService.supportsExistenceCheck()`
reports it, so a caller can tell a `has`
answer from a probe read, and `VaultService.has()` authorizes `read` under the
run vault access scope before delegating. It runs no refresh hook and writes no
audit entry, because no value is read; a stale hook that would mint a value on
`get` therefore does not make `has` true, which reports what is stored now.
Nothing surfaces the capability in `vault inspect` or serve.

Built-in providers: `local_encryption` answers `has` by opening the secret's
file read-only and closing it unread (presence and read permission in one),
plus its cached key material, so it never reads or decrypts the value. A
present file that cannot be decrypted therefore answers `true`; `get` reports
that integrity fault at load. The `mock` provider answers from its map. The
`_token-secrets` control-plane provider does not implement `has`: its store has
no presence primitive other than a listing, and the existence check authorizes
each reference as a load would (Section 3.4) while a load refuses that reserved
vault (Section 3.3), so nothing is expected to ask.

`assertVaultExistenceConformance` in `packages/testing/` holds a provider to the
contract, including a counting proof that `has` reads no value, and
`createVaultTestContext({ withExistence: true })` counts `get` and `has` calls
separately.

## Expression Syntax

Expressions read vaults with `vault.get()`:

```yaml
# Basic vault access
keyData: ${{ vault.get(aws, machineKeyData) }}

# Different vault for different environments
prodSecret: ${{ vault.get(prod-vault, apiKey) }}
devSecret: ${{ vault.get(dev-vault, apiKey) }}
```

In `vault.get(vault_name, key)`, `vault_name` names a configured vault and
`key` is the secret's identifier in that vault.

`vault.get` is a CEL function that returns a reference-only `Secret`. AST-based
normalization preserves bare-token vault/key names. Every direct call is checked
before evaluation, including calls in unselected branches. A result leaves CEL
as a sentinel in the run's bag; neither the CEL value nor that bag holds plaintext.
The check (`checkSecretReference`) authorizes a read under the run's vault
access, then asks the provider's `has()` where it has one, or makes one probe
read whose value goes only to the run's redactor: a missing or unreadable key
fails where the expression is evaluated. The value is read at delivery
(`SecretLoader`, see
[typed-secrets](../enablers/typed-secrets.md#33-loading-at-delivery)). There is
no `vault.put` expression. Writes go through `swamp vault put` or
sensitive-field marking (below).

Arguments can be quoted literals or bare-token CEL expressions. Bare tokens
containing `.` (e.g. `inputs.vaultName`) are evaluated as CEL against the
runtime context before the lookup. See
[expressions.md § Dynamic Vault Arguments](../enablers/expressions.md#dynamic-vault-arguments)
for details, security notes and known limits.

## CLI Surface

Vault commands live in `src/cli/commands/vault_*.ts`. `create`, `put`,
`delete`, `annotate`, `inspect`, `migrate`, `audit-trail` and `read-secret`
have their own sections. The group also has:

- `swamp vault list-keys <vault>`: secret keys only, never values. Omitting the
  vault name fails with the names of the available vaults.
- `swamp vault get <vault>` / `swamp vault describe <vault>`: show a vault's
  configuration
- `swamp vault edit [vault]`: open a copy of the vault YAML in `$EDITOR`
  (interactive search when no name is given) and save it when the editor
  closes, through the same update as YAML piped on stdin (swamp-club#4107);
  an unchanged copy saves nothing, and a refused save keeps the copy and
  names it. With
  `--server`, stdin is required: the server never opens an editor, and it
  authorizes the vault by name, plus the new name on a rename
  - A rename of a `local_encryption` vault moves its secrets directory
    (secrets, auto-generated key, annotations, refresh hooks) to the new name
    under the stored `base_dir`; the edited `base_dir` is never used for the
    move. A rename onto a name that already has stored secrets, or that
    another vault holds, is refused and nothing is saved; an editor edit's
    copy is kept for a retry. Name checks skip vault files that do not parse
  - A vault whose YAML no longer parses is repaired by id with `--type`: the
    editor opens a copy of the file as it is, and the edited copy or a stdin
    update replaces it (the id
    comes from the file name, the type from its directory). Name lookups skip
    such files while a valid vault matches, and otherwise fail with a user
    error naming the file and this repair command. A repair moves no secrets,
    because the previous name cannot be read, and keeps a `createdAt` only
    from the new YAML, so it is not trusted afterwards. Over `--server`, a
    repair needs `admin` on `access:*` and `write` on the new name
  - Over `--server`, a `local_encryption` vault's key-source fields must keep
    their stored values, and a repair gets the server defaults (see
    [Key source over `--server`](#key-source-over---server))
- `swamp vault search [keyword]`: browse configured vaults
- `swamp vault type-search [keyword]`: browse registered vault types
  (built-in and extension). An extension type is listed under the name and
  description it declares, and the keyword matches the type id, name or
  description. The command imports no bundle: for a type that is only
  indexed, it reads both fields from the source text, so one whose source
  computes its name is listed under its type id.
- `swamp vault put ... --label k=v`: attach provider-native tags via
  `VaultPutOptions.tags` (repeatable)
- `swamp vault remove <vault>`: remove a vault (swamp-club#3597); `vault delete`
  removes one secret. Prompts in log mode unless `--yes`; `--json` does not
  prompt (`src/libswamp/vaults/remove.ts`)
  - The effective default vault is always refused, with no override: the
    vault `defaultVault` names, or, when it names no existing vault, the first
    user vault sensitive outputs fall back to (`resolveSensitiveOutputVault`).
    Change `defaultVault` first. So is a name two configs share, since they
    share one secrets directory, an id two configs share, and a config whose
    file is not at `vaults/<type>/<id>.yaml`: the removal deletes that path,
    so a copied file that kept its source's id would delete the source's
    config
  - A vault referenced by a definition (`vault.get`, a resource override
    `vaultName`), a workflow (`vault.get`, its `vaults` list, a step's data
    output override `vaultName`) or the datastore config's `vault.get` is
    refused unless `--force`
    (`src/domain/expressions/vault_reference_finder.ts`). A `vault.get` whose
    vault argument is evaluated is reported as a possible reference, never
    refused. Not scanned: a model type's spec- or field-level `vaultName`, and
    stored data whose sensitive outputs point into the vault
  - The config removal is the use case's unit of work, marked by path so the
    push deletes it on the datastore. Only after it has committed and published
    does `vaultRemoveStoredSecrets` delete a `local_encryption` vault's secrets
    directory (secrets, annotations, refresh hooks, generated key), so a removal
    that does not land never costs the secrets. The name must be one path
    segment and the directory's parent must resolve inside this repository's
    `.swamp`; a directory elsewhere (an absolute `base_dir` another checkout
    recorded) is kept and reported. A symlinked directory is unlinked rather
    than followed, and a `key_file` or SSH key outside the directory is kept.
    Other checkouts keep their own secrets directory. If the push fails, the
    error names the directory still holding the secrets
  - Other vault types lose only the local config; their secrets stay with the
    provider
  - Not available over `--server`

`swamp doctor secrets` finds `sensitive: true` arguments in definitions that
hold cleartext literals instead of `vault.get(...)` expressions
([doctor-secrets](../enablers/doctor-secrets.md)).

## CLI Secret Retrieval

`swamp vault read-secret` reads a secret value from a vault:

```
swamp vault read-secret <vault_name> <key> [--force] [--json]
```

It calls `VaultService.get()`, the same method `vault.get()` CEL expressions
use. It needs no new `VaultProvider` interface methods.

### Safety Model

- **Log mode**: asks for confirmation before showing the secret. `--force`
  (`-f`) skips the prompt.
- **JSON mode**: prints without prompting, for agents and scripts.
- **Audit**: every CLI read emits a `VaultSecretRead` domain event on the event
  bus with the vault name, type and secret key. If the vault has `auditReads`
  enabled, an entry is also written to
  `.swamp/audit/vault-audit-YYYY-MM-DD.jsonl`. Writes (`put`, `delete`,
  `annotate`) are always audited when an audit repository is available.

### JSON Output

```json
{
  "vaultName": "my-vault",
  "secretKey": "API_KEY",
  "vaultType": "local_encryption",
  "value": "sk-test-..."
}
```

## Vault Audit Trail

The audit trail records vault operations in append-only JSONL files. It lets
teams running autonomous agents prove which automation accessed which secret,
when, and how. Writes (`put`, `delete`, `annotate`) are always recorded when an
audit repository is available. Reads (`get`) are recorded only for vaults with
the `auditReads` flag.

### Enabling Read Audit

Set `auditReads: true` in the vault configuration YAML, or pass `--audit-reads`
when creating the vault:

```bash
swamp vault create local_encryption my-vault --audit-reads
```

For an existing vault, run `swamp vault edit my-vault` and add
`auditReads: true`. Writes do not need this flag.

### How It Works

1. `VaultService.put()`, `.delete()`, `.putAnnotation()` and
   `.deleteAnnotation()` write an audit entry after each successful call,
   whatever the vault's `auditReads` setting.
2. `VaultService.get()` writes an entry only when the vault has `auditReads`
   enabled.
3. Entries are appended to one JSONL file per day:
   `.swamp/audit/vault-audit-YYYY-MM-DD.jsonl`.
4. Audit writes are awaited, so the vault operation waits for them. They are
   wrapped in try/catch, so a failed write logs a warning and never fails the
   operation (`src/domain/vaults/vault_service.ts`).

`VaultService.fromRepository()` always wires a `JsonlVaultAuditRepository`
(`src/domain/vaults/vault_service.ts`); `auditReads` only controls whether reads
are recorded. This covers CLI commands (`vault put`, `vault delete`,
`vault annotate`, `vault read-secret`, `vault inspect`, `vault migrate`),
expression evaluation, method execution, serve/WebSocket and token
operations.

### Audit Entry Fields

- `action`: `"get"`, `"put"`, `"delete"` or `"annotate"`
- `timestamp`: ISO-8601 time of the operation
- `vaultName`: the vault accessed
- `vaultType`: the provider type (e.g. `local_encryption`, `@swamp/aws-sm`)
- `secretKey`: the secret accessed
- `callerContext`: who or what started the operation. Values in use:
  `cli:vault-put`, `cli:vault-delete`, `cli:vault-inspect`,
  `cli:vault-read-secret`, `cli:vault-annotate`, `cli:vault-migrate`,
  `expression:vault-resolve` (`src/domain/expressions/model_resolver.ts`),
  `access:server-token-reveal`, `worker:token-create`,
  `model:<definition>/<method>` (`src/libswamp/models/workflow_gate.ts`), and
  `unknown`

Secret values are never recorded.

### Querying the Trail

```bash
# Recent operations (last 7 days)
swamp vault audit-trail

# Filter by vault and key
swamp vault audit-trail --vault my-vault --key API_KEY

# Filter by action
swamp vault audit-trail --action put

# Time range
swamp vault audit-trail --since 2026-07-01 --until 2026-07-10

# JSON output
swamp vault audit-trail --vault my-vault --json --limit 50
```

### Backwards Compatibility

Queries still read older files named `vault-reads-YYYY-MM-DD.jsonl`. New entries
go to `vault-audit-YYYY-MM-DD.jsonl`. Legacy entries with no `action` field
read as `"get"`.

### Architecture

- **Value object**: `VaultAuditEntry` (`src/domain/vaults/vault_audit_entry.ts`)
  has an `action` discriminator field.
- **Repository interface**: `VaultAuditRepository`
  (`src/domain/vaults/vault_audit_repository.ts`); query options include an
  `action` filter.
- **Infrastructure**: `JsonlVaultAuditRepository` follows the existing
  `JsonlAuditRepository` pattern: one JSONL file per day under `.swamp/audit/`.
  It reads both the legacy and current file prefixes.
- **Interception**: `VaultService` always records writes when an audit repo
  exists; the per-vault `auditReads` flag controls reads.
  `setAuditRepository()` injects the repository after construction, so the ~29
  `fromRepository()` call sites did not have to change.

### Provider-Native Logs

Some backends keep their own access logs (AWS Secrets Manager → CloudTrail,
Azure Key Vault → Azure Monitor). swamp's audit trail records the swamp-level
access. Surfacing or normalizing provider-native logs is a separate feature.

## Sensitive Field Marking (Implemented)

Behavior schemas mark fields as sensitive with Zod's `.meta()` method. When a
method runs, sensitive output fields go to a vault and are replaced with vault
reference expressions before saving.

### Schema Metadata

Mark individual fields in a resource output spec schema:

```typescript
resources: {
  result: {
    schema: z.object({
      keyId: z.string(),
      keyMaterial: z.string().meta({ sensitive: true }),
      publicKey: z.string(),
    }),
    lifetime: "infinite",
    garbageCollection: 10,
  },
},
```

Supported `.meta()` properties:

- `sensitive: boolean`: marks the field as sensitive (required)
- `vaultKey?: string`: custom vault key (defaults to a generated path)
- `vaultName?: string`: vault to use (overrides the spec or default vault)

A marked field is found wherever it sits: in nested objects, array elements,
tuple items, record values, `.catchall()` keys and union members
(swamp-club#3038). The writer walks the schema and the resource data together
(`findValuesWithMetadata` in `src/domain/models/zod_field_metadata.ts`), so a
field inside an array is stored once per element.

When a marked container also holds marked fields outside any array element or
record value, the whole container is stored under its own key, and the data
holds an object of its marked fields' references, as it did before
swamp-club#3038. For example, with `credentials: z.object({ apiKey:
z.string().meta({ sensitive: true, vaultKey: "prod-api-key" }), region:
z.string() }).meta({ sensitive: true })`, the data holds
`credentials: { apiKey: <reference to prod-api-key> }`, and the tag lists
`credentials` and `credentials.apiKey`. `readResource` and `data get` return
`{ apiKey }`, and an expression reads `credentials` as an object whose `apiKey`
is a `Secret`. The unmarked `region` is held only in the container's own vault
value, not in the data, as before; reading that key returns the whole
container.

A marked container inside an array element or record value, a marked container
that holds no marked field, and each top-level value of a `sensitiveOutput`
spec are stored as one reference. A marked field inside such a value is not
stored again when it sits in an array element or record value; it is still
stored under its own key otherwise.

A place is resolved once. A field tagged beside its container is resolved as
the container is walked, and a tagged place inside a restored value (a field
the schema marks inside an element object read back from
`_swamp.sensitiveFieldJson`, below) holds no reference the writer made, so no
reader resolves one there: what the method wrote, reference-shaped text
included, reads back as written. The writer tags such a field beside its
element object, though nothing is stored there, so that a reader restoring the
object registers the field's value with the run's redactor. The restored object
is registered as the text it was stored as; nothing else inside it is
registered on its own, so an unmarked field such as a region or a user name
stays readable in logs and in later records. Mark a field to have it masked
wherever it appears.

### Spec-Level `sensitiveOutput`

If a whole resource output is sensitive, set `sensitiveOutput: true` on the
`ResourceOutputSpec` instead of marking each field:

```typescript
resources: {
  result: {
    schema: z.object({ ... }),
    lifetime: "infinite",
    garbageCollection: 10,
    sensitiveOutput: true,  // All fields treated as sensitive
    vaultName: "my-vault",  // Optional: override vault for this spec
  },
},
```

### Vault Key Naming

Generated vault keys are built from the behavior type, ID, method name, spec
name, instance name and field path. They then pass through `sanitizeVaultKey()`
(`src/domain/models/data_writer.ts`): `@` is removed, `/` and `\` become `-`,
`..` collapses to `.`, and NUL bytes are stripped:

```
{modelType}/{modelId}/{methodName}/{specName}/{instanceName}/{fieldPath}
```

For example, `@user/aws/ec2-keypair` (id `abc-123`, method `createKeyPair`,
spec `result`, instance `result`) with field `KeyMaterial` becomes
`user-aws-ec2-keypair-abc-123-createKeyPair-result-result-KeyMaterial`.

For a vary write ([data.md §The record](./data.md#the-record)) the instance
segment is the data name, `-`, and the vary suffix in its key form, so each vary
instance has its own key (`varySuffixVaultKeySegment()` in `data_writer.ts`):

- A suffix of at most 32 lowercase letters, digits and `-` is kept as written,
  so the segment matches the stored name: varied on `prod`, the write above
  uses `...-createKeyPair-result-result-prod-KeyMaterial`.
- Any other suffix becomes `h-` and the first 32 hex digits of its SHA-256
  (`...-result-result-h-3f9c...-KeyMaterial`). Kept as written, such a suffix
  would lose characters to `sanitizeVaultKey()` (`x@y` and `xy` would share a
  key), could end the key early inside its single-quoted reference (`'`), be
  refused by a provider with a narrow name alphabet (Azure Key Vault allows
  only letters, digits and `-`, so `.` and `_` are hashed too), or, with
  capitals, fold onto another value in a case-insensitive vault (Azure Key
  Vault, or `local_encryption` on macOS or Windows), so `Prod` is hashed while
  `prod` is kept. The hashed form is 34 characters, longer than any suffix
  kept as written, so for one data name the two forms cannot meet, and a vary
  write's key is at most 35 bytes longer than the same write's key without
  vary. Across data names they can (`x` hashed against `x-h` with a kept
  32-hex suffix), the same split ambiguity as the rest of the key
  (swamp-club#3641).

The rest of the key is not shortened. A behavior whose type, method, spec and
field names already make a key close to the 255-byte file name a
`local_encryption` vault stores it under can still overflow it, with or without
vary; capping the whole key is swamp-club#3641.

Before swamp-club#3633 the key used the data name without the suffix, so every
vary instance of a spec and data name shared one secret and the last write won.
Records written then still name that shared key until their instance is written
again. The data name itself still passes through `sanitizeVaultKey()` alone
(swamp-club#3641).

Set a custom key with `vaultKey` in field metadata:

```typescript
apiKey: z.string().meta({ sensitive: true, vaultKey: "my-api-key" }),
```

A field inside an array element, tuple item, record value or `.catchall()` key
gets a key per element. Its place is encoded from the object keys and array
indexes that lead to it, joined with dots (`spec.services.0.image.token`).
Record keys come from resource data, so in a key holding anything but lowercase
letters, digits, `_` and `-`, each run of characters other than letters, digits,
`_` and `-` becomes `-`, and the first 12 hex digits of the SHA-256 of the exact
keys are appended. That keeps quotes, slashes and `..` out of the vault key, and
keeps apart two record keys that differ only in those characters or only in case
(`Token` and `token`), which a case-insensitive vault would otherwise store as
one. With no `vaultKey`, the encoded place takes the field path's spot in the
generated key. With a `vaultKey`, the encoded place is appended after a dot
(`registry-creds.spec.services.0.image.token`), so elements never share one key.

Keys follow the array index, and like every sensitive-field key they hold the
value of the latest write. Two consequences follow:

- **Older versions can resolve another element's secret.** `readResource` of an
  older version resolves the current value at each key. So does a read of the
  previous version after a deferred write was rolled back. After the array was
  reordered or shrunk, that value can belong to a different element. CEL
  `data.version()` and `swamp data get --version` return the references
  unresolved.
- **Removed elements' secrets stay in the vault.** A dropped element or record
  key leaves its secret behind, as a deleted instance or a garbage-collected
  version does, until it is removed with `swamp vault delete`.

Versioned keys and cleanup on data removal are swamp-club#3478. Varied
instances sharing keys is swamp-club#3479. An element key longer than 200
characters is cut and ends in a hash of the whole key. A write in which two
values would get the same vault key is refused before anything is stored.

A vault grant conditioned on a declared `vaultKey` should match element keys
with `key.startsWith("<vaultKey>.")`. The pre-run check cannot know element
keys, so a grant on them decides at the put, before any field is stored. The
200-character cut keeps the first 183 characters, so the `"<vaultKey>."`
prefix survives it for any declared `vaultKey` of up to 182 characters. A
longer declared key loses the prefix on cut element keys, and such a grant no
longer matches them: keep a declared `vaultKey` well under that length when
grants are written against it.

### Vault Reference Format

Sensitive values are replaced with CEL-compatible vault reference expressions
that use single-quoted string arguments:

```
${{ vault.get('vault-name', 'vault-key') }}
```

### Shell Quoting

In `command/shell` behavior `run:` fields, vault expressions compile to
environment-variable references: `${__SWAMP_VAULT_N}` on POSIX and
`$env:__SWAMP_VAULT_N` on native Windows PowerShell. Single quotes stop
expansion in both shells, so a single-quoted vault expression silently yields
the literal placeholder. Always use double quotes:

```yaml
# correct on POSIX — double quotes allow expansion
run: |
  PASSWORD="${{ vault.get(my-vault, DB_PASS) }}"

# correct on native Windows PowerShell
run: |
  Write-Output "${{ vault.get(my-vault, DB_PASS) }}"

# WRONG — single quotes prevent expansion in both shells
run: |
  PASSWORD='${{ vault.get(my-vault, DB_PASS) }}'
```

Each occurrence takes the form for the quote context it sits in, read by the
same shell context scanner as sensitive field values (so quotes inside comments
do not count): bare inside double quotes, wrapped in double quotes when
unquoted. Inside single quotes the reference stays a literal, and swamp warns at
execution time when any occurrence sits there. A secret used more than once in
different quote contexts is therefore one quoted word at every double-quoted
use. PowerShell reads the context from quote characters alone.

Under typed secrets (design/enablers/typed-secrets.md Section 7.2), a value read through data inside a here-document
with a quoted delimiter, or inside PowerShell single quotes, is refused before
the step loads anything instead of being pasted into the command with a warning,
and a secret in an environment variable name or in `workingDir` is refused the
same way.

A here-document body has no quoting of its own, so swamp reads it from the start
of the body as the generated script or config would be read. Within a line every
double quote opens or closes a string, as in shell, so attached strings such as
`-p"…"`, `>"…"` and `'a'"…"` pair up. A string still open at the end of a line
carries to the next line only when its opening quote sat at a token boundary
(line start, whitespace, or one of `= ( | ; & { [ , :`), so `echo "line1` spans
lines while an inch mark (`5"`) ends with its line. A single-quoted span that
opens at a token boundary and closes on the same line is skipped, so quotes in
shell code such as `tr -d '"'` open nothing; a reference inside one stays bare.
Mid-word apostrophes (`don't`) are prose. This is a heuristic: a stray quote at a
token boundary (`he said "ok`) still reads as an open string, a single quote
attached mid-word (`-F'"'`) shields nothing on its own line, and `$"…"` strings
and single-quoted strings spanning lines are not modelled. To hand a secret to a
generated script reliably, export it into the script's environment instead of
splicing it into the script text:

```yaml
run: |
  export DB_PASS="${{ vault.get(my-vault, DB_PASS) }}"
  cat <<'EOF' > run.sh
  psql "postgres://app:$DB_PASS@db/app"
  EOF
  sh run.sh
```

### Vault Resolution Order

The vault for a sensitive field is chosen in this order:

1. Field-level `vaultName` from `.meta()`.
2. Spec-level `vaultName` from `ResourceOutputSpec`. The extension author sets
   it; definition YAML can override it with `resources.<specName>.vaultName`,
   and a workflow step with `dataOutputOverrides` `vaultName`.
3. Repo-level `defaultVault` from `.swamp.yaml`.
4. The first available vault from `VaultService`, skipping `_`-prefixed
   internal vaults (e.g. the control-plane vault). A `_` vault is never chosen
   for user data, and an explicit `_` target is rejected
   (`src/domain/models/data_writer.ts`).

### Definition-Level Vault Override

Behavior definition YAML can choose the vault for a resource's sensitive fields
in the existing `resources` block:

```yaml
resources:
  credentials:
    vaultName: high-trust-vault
  runtime-tokens:
    vaultName: runtime-vault
```

The keys are the extension's `ResourceOutputSpec` names. This is tier 2 of the
resolution order: above the extension author's default, below field-level
`.meta()`.

### Repo-Level Default Vault

Set a repo-wide default vault in `.swamp.yaml`:

```yaml
defaultVault: my-vault
```

It applies when no field-level or spec-level `vaultName` is set. It also applies
to `swamp serve` vault operations (OAuth credentials, device auth tokens).
Without it, swamp falls back to the first available vault, as it did before
this feature.

### The `default` Vault

`swamp repo init` creates a `local_encryption` vault named `default` with
config `auto_generate: true` and sets `defaultVault: default`
(`src/domain/vaults/default_vault.ts`, swamp-club#3259), so secrets and
sensitive outputs work in a new repo without setup. No key exists until the
first secret is written. `--no-vault` skips it. A `--force` reinit keeps an
existing vault named `default`, whatever its type, and the `defaultVault`
already recorded. With `managedConfig: true` a `--force` reinit sets up no
vault, since the vault configs live in the datastore's config tier.
`repo upgrade` never adds it to existing repos.
`swamp vault remove` refuses whichever vault `defaultVault` names.

The config is committed, but the key and secrets live under
`.swamp/secrets/`, which never leaves the machine: a clone starts with an
empty `default` vault and its own key. `swamp datastore setup extension`
therefore warns (`local_default_vault`) when `defaultVault` names a
`local_encryption` vault, since other machines sharing the datastore cannot
read what it holds. It names every other `local_encryption` vault in a second
warning (`other_local_vaults`). Both formats give both.

### Processing

- Values are snapshotted before processing, so several sensitive fields do
  not contaminate each other.
- Non-string values are JSON-stringified before they are stored. Through
  `readResource` and `data get`, a value swamp-club#3038 newly vaults is read
  back as the value written (a number, an object): one inside an array element
  or record value, a union member's field, or a field under a `z.lazy()`
  schema. Its place is listed in a third tag, `_swamp.sensitiveFieldJson`, and
  those readers parse the JSON text back. A non-string value at a field the
  earlier writer already vaulted, top-level or nested only in objects, keeps
  reading back as its JSON text (swamp-club#3480). Releases before
  swamp-club#3038 ignore the third tag and read those values as text too. An
  expression reads every vaulted place as a `Secret`; one at a place the third
  tag lists that holds a number or boolean is delivered as that number or
  boolean when the expression's result is that whole value. An object or list
  there, and any such value inside other text, is delivered as its JSON text
  (see [Values Read Through Expressions](#values-read-through-expressions)).
- Fields with `null` or `undefined` values are skipped.
- If there are sensitive fields but no vault, swamp throws an error that says
  to create a vault.
- Processing runs inside `createResourceWriter()` before JSON serialization, so
  it applies to every resource write.

### Read-Side Resolution

When resource data is read back (via `readResource`, `data get` or CEL
expressions), vault references in sensitive fields resolve to the original
secrets. A non-sensitive field holding a vault-reference-shaped string stays
literal text.

A `_swamp.sensitiveFields` tag written at save time lists the dot-paths of
vaulted fields, or `*` for `sensitiveOutput: true`. An array index is written as
its digits (`spec.services.0.image.token`): every swamp release resolves such a
path, because its readers walk an array by its index keys. A path a dot path
cannot name for those readers — one reaching a value through a key holding a
dot, an empty key, or `__proto__`, `constructor` or `prototype`, which the
strict reading below refuses — is written only to a second tag,
`_swamp.sensitiveFieldKeys`, as a JSON list of key lists
(`[["tokens","eu.west"]]`). Writing it as a dot path would let an older reader
split it into other keys and resolve a reference somewhere the writer never
vaulted. Releases before swamp-club#3038 ignore the second tag, so they leave
those values as references. The second tag is read only alongside the first, and
a malformed one is ignored whole. The same holds for
`_swamp.sensitiveFieldJson`, which only marks places the other two tags already
list. Both path tags also list the marked fields inside a stored value, which
hold no reference (see [Schema Metadata](#schema-metadata)). `readResource` and
the typed-secrets accessor adapter read the first tag strictly, as below, and
add the key lists of the second as more paths (`readSensitiveFieldPlaces()`);
`readResource` and `data get` also parse the places the third names back.

Read sites parse the tags to pick the fields to resolve. A record is untagged
when it was written before the tag existed, or when nothing was vaulted at write
time (the writer sets the tag only after vaulting a field). Every writer also
stamps `_swamp.kind` (`resource` or `file`) after all user tag sources, so a
stamped record without the sensitive-fields tag had nothing vaulted, and nothing
in it resolves. Only an untagged record without the stamp, written before it
existed, takes the fallback: call sites with schema access use
`extractSensitiveFields()` on the resource spec the record's `specName` tag
names, when its `type` tag is `resource`; those without schema access skip
resolution (secure default).

`readResource` is the one caller with schema access, on both executors:
`getSensitiveFieldsForResolution()` decides the fields, and the worker builds
the same `createResourceReader()` over its proxies with the verified bundle's
resource specs, since the dispatch carries only spec descriptions
(swamp-club#3530). The tag is read strictly there, with
`readSensitiveFieldsTag()`, as the typed-secrets accessor adapter reads it: a
present tag the writer could not have produced is not the vaulting step's, so
`readResource` refuses the read on both executors with
`secret_reference_invalid` (`ResourceSensitiveFieldsInvalidError` in
`src/domain/vaults/secret_reference_errors.ts`, naming the record and wrapping
the reading's `SensitiveFieldsTagInvalidError`). The expression-facing
accessors still read a malformed tag as absent through
`parseSensitiveFieldsTag()` ([typed-secrets](../enablers/typed-secrets.md)
Section 6.1).

Only the vaulting step writes these tags. The `_swamp.` tag prefix is reserved,
and a user-supplied key under it is refused from every source: definition, spec
defaults, method write overrides, workflow tags, `--tag` and data output
overrides (see [data.md](data.md)). Otherwise a forged tag could mark a plain
field sensitive, and reference-shaped text that arrived as method output would
resolve to the reader's vault plaintext (swamp-club#3635).

Records written before that refusal may carry a user-supplied tag, and readers
still trust it; a stored tag cannot be told apart from one the vaulting step
wrote. `swamp data query '"_swamp.sensitiveFields" in tags'` lists the records
that carry it, to review against their specs' sensitive fields.

The fallback once trusted a `specName` that workflow tags, `--tag` and data
output overrides could overwrite. Pointed at a `sensitiveOutput` or
schema-sensitive spec, a forged `specName` made reference-shaped method output
in an untagged record resolve to the reader's vault plaintext, and so did a
file record under a file spec sharing a sensitive resource spec's name. The
stamp closes both routes for every record written since, and `specName` is now
refused from every user source like a `_swamp.` key (swamp-club#3684). Records
without the stamp, whether written before the change or by an older swamp
binary sharing the datastore, still take the fallback when their `type` tag is
`resource`, trusting whatever `specName` they carry, which cannot be told apart
from the writer's own.
`swamp data query 'tags.type == "resource" && !("_swamp.kind" in tags) && !("_swamp.sensitiveFields" in tags)'`
lists them, to review against the spec each one names. An unstamped record
whose `type` tag a user source overrode no longer takes the fallback, so
reference text in its sensitive fields reads back unresolved.

`resolveSensitiveVaultRefs()` does the resolution and
`parseSensitiveFieldsTag()` parses the three tags, both in
`src/domain/models/data_writer.ts`.

### Values Read Through Expressions

An own-namespace tagged field read through any expression accessor is a `Secret`,
including `data.latest`, version/set/query reads, `model.<name>.resource` and
live, reconstructed or child step outputs. The adapter checks tags and references
and authorizes reads before using the result. A place only
`_swamp.sensitiveFieldKeys` names, under a record key holding a dot, an empty
key or a prototype property's name, is a `Secret` the same way. A `Secret`
delivers its vault value as text, with one exception for a non-string value
`_swamp.sensitiveFieldJson` lists (an array element, record value or union
member's field). Its `Secret` is marked as JSON text (swamp-club#3967). Where an
argument is exactly that `Secret`, alone or inside an object or array, and its
text is a number or boolean, it reaches the method as that number or boolean: a
port as `8080`. An object or list, such as an `env` map, reaches it as its JSON
text, as it does on the swamp-club#3038 release: the run's redactor matches
text, and a parsed object prints in layouts no registered text predicts, so
delivering it as text keeps it masked in every log. Interpolated into other
text, or in a shell command, any of them is its JSON text. A field inside it
cannot be selected in the expression (`env.API_KEY` finds no key), since a
`Secret` has none. Foreign-namespace references stay inert. No accessor loads
a plaintext secret into CEL.

Upgrading from a release that carries swamp-club#3038 but not swamp-club#3967:
those releases delivered such a number or boolean as its text. A definition
that passes it whole into a `z.string()` argument now fails that argument's
parse, and one that reads it through `z.unknown()` gets a number or boolean. To
keep the text, interpolate the value into other text. Objects and lists are
delivered as before. A definition written before swamp-club#3038 receives a
number or boolean as it did then.

A secret can be passed, concatenated with text or another secret, tested against
`null`, and observed with `type` (which exposes only `Secret`). Comparisons to
other values, size/conversion/string operations, map keys, container-to-text
interpolation and container comparisons in an expression that reads a secret
refuse with `secret_operation_unsupported`. See the full
[compatibility table](../enablers/typed-secrets.md#101-what-changes-for-users).

Each run's `SecretBagRegistry` identifies the sentinels issued for its references.
Only delivery loads the current value, once per reference per attempt, into a
`VaultSecretBag.withLoaded` view for the trusted method, pre-flight check or shell.
Checks receive sentinels in method arguments and values in `context.globalArgs`,
with the loaded bag as `context.vaultSecrets`. Literal-sensitive arguments and
loaded values still register with the output redactor. Remote dispatch retains
its existing plaintext transport until Phase 5.

Shell `run` uses environment-variable placement. A data-origin secret in a
quoted-delimiter here-document or PowerShell single quotes refuses before load
with `secret_destination_refused`; `workingDir` and environment keys also refuse.
POSIX unquoted, double-quoted and single-quoted placements retain their quoting
strategies. A NUL in a delivered environment value refuses before launch. Empty
and short values receive the same reference protection as longer values.

Everything written to disk holds the vault reference in place of the value:
evaluated definition and workflow caches, the per-run evaluated workflow, run
records and their index, deferred binding snapshots, and auto-created
definitions. Each file lists every reference it wrote in `writtenReferences`
(path, occurrence, vault, key, encoding) and carries `sensitiveFormat`: 2 since
the masks below (swamp-club#3681). A reader refuses a format newer than its
own under `--last-evaluated` and on resume, since such a file may hold a
sensitive value in a form the reader does not recognise, as the mask is to a
version-1 reader, which would run it as the value. Only
listed entries are ever restored, so reference-shaped text that arrives as data
stays inert. An evaluated definition also lists in `maskedPaths` the sensitive
arguments it wrote as `***` (swamp-club#3681), so a behavior replay refuses them even
under a later version of the type that no longer marks the field. `--last-evaluated` restores only the listed references as unloaded sentinels, and a resume restores a stored run before merging caller-supplied
inputs, never the reserved `_token-secrets` vault. A cache written before this
format is refused under `--last-evaluated` when it read data or step outputs.
So is a cache whose sensitive argument holds a resolved value with no reference,
one that came from the run's inputs or a data field not marked sensitive:
this format writes it as `***` (swamp-club#3681), an older cache may hold it in
plaintext, and neither replays; the error code is
`evaluated_cache_holds_sensitive_arguments` on the behavior method path.
Workflow `--last-evaluated` replays the workflow cache and its pinned inputs,
then evaluates each step's definition again; it does not replay the evaluated
definition cache (swamp-club#3583). Its definition writes still mask sensitive
arguments and forwarded aliases. The behavior replay check covers the global
arguments and the replayed method's arguments; one that an `--input` override
replaces after replay is not counted. An `--input` whose name is a declared
definition input does not replace the cached argument. The evaluated definition
caches forwarded step inputs only when the method schema accepts them. If an
argument is masked, forwarded copies of definition inputs are masked too,
including inputs read without a declaration and computed input reads; other
unknown keys are omitted. An input feeding a sensitive argument is therefore
not saved beside it under an unmarked name. While no argument is masked, the
accepted step inputs, including names shared with definition inputs and inputs
to preprocessors, keep their executed values in the cache. A plain re-run writes
the mask again, so the message points at what makes the run replayable: a vault
reference. Method sensitivity also covers global values used as fallback method
arguments; the mask records their actual global position. Authored text joined
to a reference or a pending runtime expression stays as written. Resolved input
or data text beside it masks the entire sensitive leaf, unless every resolved
segment is a recorded vault reference, and expression-shaped input data is
masked too. `${{ env.X }}` remains an expression in the cache and resolves at
runtime on each run, including replay; its value is never cached. A value an
operator types as a `swamp behavior run --input` is the run's data for this
purpose, exactly as under `--literal-inputs`: joined to a vault reference in a
sensitive argument it masks the leaf, and a record it supplies is masked whole.
Only the expression occurrences the operator typed stay authored, so
`--input key="${{ vault.get(...) }}"` still resolves, is cached as the
reference, and replays. The cache carries the source definition's expressions
and those an input contributed that the cache still holds; an input expression
the evaluation consumed, such as a constant, is not written with it. Inside a
sensitive container, leaves are checked one by one, except where object keys
could be data: a sensitive object with any data under it, or an array holding
such an object, is masked whole, and so is an object whose keys came from data
that holds a sensitive value, so a record's keys reach neither the file,
`maskedPaths`, the provenance nor the refusal message; their descendant
provenance and reference paths are removed too. This fails closed: provenance
does not record every data key on its own, so an authored object holding a
data-origin vault reference, or a fixed object shape supplied whole from data,
is masked as well, and such a run is not replayed. `persistedProvenance` records
data ranges in the saved text, alongside the raw replay provenance, so a written
vault reference cannot exempt adjacent input text. A deferred expression keeps
only the captured roots it reads. When an argument is masked, captured scopes
are omitted from the definition cache and recorded as masked too; behavior
replay refuses that incomplete scope. Runtime-only deferred expressions retain
their workflow metadata and can still replay when an override replaces the
sensitive argument. Sensitive deferred arguments that capture non-vault values,
in their leaves or their keys, are masked before those values reach disk. Inputs
to preprocessors or pipelines with sensitive output fields, and the global
arguments a schema with a transform may consume, are only potentially sensitive,
and no transform runs
during persistence to tell. Only data is masked at such a position, at the
leaf: an authored literal is already the definition's own text on disk, and a
vault reference names where the secret lives, so both stay, and a vault-only
definition replays whatever transforms its type's schemas hold, in the replayed
method, another method or a non-sensitive global (swamp-club#3681). Such a
container is omitted whole only when its own keys came from data; run the
behavior again without `--last-evaluated` in that case. An omitted argument
record is written as an empty record, never as the mask, and recorded at its
root without the key names. When an argument record is omitted, or an
expression reads the inputs whole or with a computed key, the argument record
the forwarded step inputs sit in is omitted the same way, since any of their
names may feed the sensitive output. Ordinary masked method fields can still be
replaced by fresh step inputs. Masking repeats until the repository guard agrees
with the masked snapshot, including when a masked discriminator changes which
union members are checked.
The completed event and the method-summary report mask the same positions the
cache masks, with a pipeline's raw inputs masked where they hold data. Array
indexes are not data, so a sensitive array of strings, numbers or booleans is
masked element by element there, in `--json` and in the cache alike, and its
length shows; an array holding an object, or one inside an object with data
under it, is masked whole. This replaces the whole-array mask of
swamp-club#3555 (swamp-club#3826).
The cache is written once the method's arguments have passed their schema, so
a run the schema refuses never replaces the last good evaluation.
A parse the schema refuses registers what each issue at a sensitive position
received, which under a transform is the transformed spelling, before the
refusal is reported through the redactor, and reports each issue by its code,
path and message alone. Text the arguments hold only at positions the schema
leaves plain, and a key the schema declares, are left out of what a refusal
registers: a run shares its redactor across its steps, so a region or a field
name an issue received beside the value would otherwise be masked out of every
later log and resource. An issue at, under or above a sensitive position is
described in Zod's own words for its kind rather than with the message the
schema's code wrote, since that code holds the value and may spell it in a form
nothing registered. When the schema transforms values anywhere, or its own code
encloses a sensitive position (a refinement, a node-level error map or a pipe
on an enclosing node, or on a union or intersection member beside the
position), an issue that code adds may sit at any path, so every issue is
registered and described that way; Zod stores a static refinement message as a
function, so it cannot be told from one that reads the value. When a
`superRefine`, a `.check()` or a pipe sits at or above the position, an issue's
fields may be that code's own too, and a described issue is then
`Invalid input` and nothing more. A path segment that neither the input spelled
nor the schema declares, an index into no array the input holds, or a symbol,
is masked. A schema that throws while parsing instead of adding an issue has
its message withheld when it marks a field sensitive, since nothing has
registered what the throw may carry, and the throw's name is reported only when
it is a standard one; Zod's own error for an async check met by a synchronous
parse names no input and is reported as it is. A refusal of the global
arguments is registered and described the same way. A refused parse is
described, and a throw withheld, the same way wherever arguments are parsed
outside a run: `model validate` and the workflow step pre-check report them as
failed validations, and `model create` and direct execution as their
validation error.

The redactor holds what the method can echo: each sensitive value, a sensitive
number or bigint as it prints, and what the method receives once its schema has
parsed the arguments, a transform's output and any object key the parse
introduced included (swamp-club#3754). A parse that delivers a sensitive array
or scalar in place of a record, or a value under a schema marked at its root,
registers it too. Global arguments are parsed the same way, and what their
parse delivers to the method's context, a transform's output included, is
registered as a method argument's parse is; a delivery that is a scalar, null
or an array is refused, naming its shape and never its value, and an instance
is stored by its own properties. What a transform, codec, `.overwrite()` or
`.catch()` enclosing a sensitive position delivers is registered whole, since
its code may have moved the value under any key or into any container (a Map, a
Set, an instance), less the text the arguments hold only at positions the
schema leaves plain, which the schema itself declares no secret, so a region, a
port or a year the transform passes through is not masked out of every log and
resource. Only the values of such a whole are registered, not its keys: its
code wrote them, and an identifier such as `headers` or `Authorization` would
be masked in all unrelated output. The accepted residual is that a secret such
code moves into an object key is not registered, and a constant it writes is; a
key under a position the schema itself marks is registered when the parse
introduced it and the schema does not declare it. A placed step ships its
worker the secrets a local run registers for its global arguments, read against
what their parse received, so a plain value is not masked there either. A
refinement that rewrites the object it validates by reference is not guarded,
and as stored, the input of a pipeline whose transform feeds a sensitive output
is masked in the evaluated cache only: the definition's own text is authored,
and the schema marks the output.
The keys a sensitive record took from data are not registered: they are
identifiers, often short and common words, and the redactor replaces every
occurrence of what it holds, so registering them would corrupt unrelated output
(a stored `production` would read `***uction`) and can make a data write refuse
over colliding property names. Such a record is masked whole in the cache and
the reports instead, and a method that echoes its keys shows them as written.
A record an operator types as an input keeps its keys as data beside an
expression typed into it, so it is masked at the record as under
`--literal-inputs`.

Tags, labels, forEach step names and data-name suffixes cannot hold a
reference, since readers match them by exact string, so a sensitive value in
them becomes `sensitive-<vault>.<key>` (forEach names: `sensitive-<index>`).
Report arguments, the completed event's arguments and
`swamp behavior evaluate` / `swamp workflow evaluate` output show `***`. An
auto-created definition stores the reference, so a later run reads the vault
directly.

`RunSensitiveValues` and the persisted form live in `src/domain/secrets/`;
`SplicePair` and the splice sanitizer in `src/domain/expressions/splice_pair.ts`;
the scanner in `src/domain/vaults/shell_context_scanner.ts`.

### Implementation

`processSensitiveResourceData()` does the processing
(`src/domain/models/data_writer.ts`). `extractSensitiveFields()` reads the
schema (`src/domain/models/sensitive_field_extractor.ts`).

### Input Fields

Input fields use vault expressions directly in YAML:

```yaml
keyData: ${{ vault.get('aws', 'machineKeyData') }}
```

Expression evaluation resolves these at runtime.

## Sensitive Method Arguments

The same `z.meta({ sensitive: true })` annotation also works on method input
argument schemas. These are not sent to a vault automatically: the user stores
them with `swamp vault put` and refers to them as `${{ vault.get(...) }}`
expressions. The runtime rejects literal values for `sensitive: true` global
arguments. For a sensitive argument field, the framework:

1. Registers every resolved value of the field with `SecretRedactor` before the
   method runs, which scrubs them from the per-run log file.
2. Applies the redactor when writing result resource attributes, so the values
   are scrubbed even if the extension behavior writes them there. A vault value
   passed to an unmarked argument is not (see
   [Expression Security](#expression-security)). The vault
   references swamp writes for the resource's own sensitive fields are left as
   written, since their keys can embed such a value through the instance name.
   Redaction works node by node on the resource's JSON structure, so the stored
   resource stays valid JSON (swamp-club#3754): a string or a key is masked as
   text; a number, or an object or array, whose JSON text is itself a secret
   becomes the string `"***"`; and a number that only contains a secret's
   digits is kept.
3. Shows the field as `"***"` in the generated method summary reports (Markdown
   and JSON).
4. Passes the error a method throws through the run's redactor. A sensitive
   argument that the error echoes shows as `***` in the output record, the
   error event and a workflow step's recorded error and error code.

### Marking an Argument Field as Sensitive

```typescript
methods: {
  exec: {
    description: "Run a command in the container",
    arguments: z.object({
      // command may contain credentials — mark it sensitive
      command: z.array(z.string()).meta({ sensitive: true }),
      workdir: z.string().optional(),
    }),
    execute: async (args, context) => { ... },
  },
},
```

String and string-array values are both supported. For arrays, each element is
registered with the redactor on its own, so any element found in log output is
scrubbed.

### Comparison by Location

| Location | Output schema `sensitive: true` | Argument schema `sensitive: true` |
| -------- | ------------------------------- | --------------------------------- |
| Result resource attributes | Stored in vault, replaced with vault ref | Scrubbed by redactor at write time |
| Per-run log file | Vault secrets scrubbed | Argument values scrubbed |
| Method summary report | Rendered as vault ref | Rendered as `***` |
| Audit log | Not covered | Not covered |

Mark the output schema when the value must be readable later via `vault.get()`.
Mark the argument schema when the value is a short-lived credential that should
never be stored.

## External Providers Are Extensions

`local_encryption` is the only built-in vault type registered in
`vaultTypeRegistry` (`src/domain/vaults/vault_types.ts`). `mock` is compiled in
for tests but not registered for users. Every other backend is an extension
that exports `export const vault` with a `createProvider` factory. The
first-party ones are `@swamp/aws-sm`, `@swamp/azure-kv` and `@swamp/1password`.
Their configuration, key mapping and authentication are documented in those
extensions.

What this repository does for an extension vault type:

- **Type registry**: `createVaultProvider()` looks the type up in
  `vaultTypeRegistry` and validates `config` against the type's optional
  `configSchema`. It then calls `createProvider(name, config)` and asserts the
  result implements `VaultProvider`
  (`src/domain/vaults/vault_provider_factory.ts`). Missing `@collective/...`
  types are resolved from trusted collectives on load.
- **Renamed-type remap**: `RENAMED_VAULT_TYPES` maps legacy type strings
  (`aws`, `aws-sm`, `azure`, `azure-kv`, `1password`) to their extension names
  (`src/domain/vaults/vault_types.ts`). `VaultService.fromRepository()` remaps
  them and logs a warning asking the user to update the config file.
- **Configuration**: each vault is one YAML file under
  `vaults/{vault-type}/{id}.yaml`. Provider-specific settings are passed as
  JSON at creation and stored under `config`:

  ```bash
  swamp vault create @swamp/1password my-vault --config '{"op_vault":"Engineering"}'
  swamp vault create local_encryption my-vault --audit-reads
  ```

  `vault create` accepts only `--config <json>` and `--audit-reads`; there are
  no provider-specific flags (`src/cli/commands/vault_create.ts`). Over
  `--server`, a `local_encryption` config cannot name its own key source (see
  [Key source over `--server`](#key-source-over---server)).
- **No implicit vaults**: `VaultService.ensureDefaultVaults()` does nothing and
  is kept for its call site. It used to create an AWS vault when credentials
  were present. Vault names starting with `_` are reserved for swamp's own use
  (e.g. the control-plane vault) and are never a fallback for user data.

## Workflow Integration

### Dependency Resolution

For each vault expression:

1. The vault name is resolved from repository configuration.
2. The matching vault provider is created.
3. When the expression is evaluated, the reference is checked and a sentinel
   stands in for it.
4. When a step delivers its arguments, the secret is loaded and put into the
   data the consumer receives.

### Lazy Evaluation

Secrets are read only when they are delivered: a step's arguments once per
attempt, before its pre-flight checks, and each inline destination (placement,
task selectors, child workflow references, assert messages) when it is
resolved. A step a guard skips reads nothing. This keeps credential use low,
gives each attempt fresh values, and the existence check still surfaces a
missing or unreadable key at evaluation time.

### Caching Strategy

- **No value caching**: no value is cached, within a run or between runs. Each
  delivery loads through `VaultService.get()` (`SecretLoader` in
  `src/domain/vaults/secret_loader.ts`).
- **Existence**: a reference the existence check confirmed is not asked again
  in the same run (the run's `SecretBagRegistry` keeps the answer), but its
  read is authorized on every check.

## Secret Handoff Beyond the Method

This section states where a secret can go once a run starts, and where it
stops. It holds for the CLI and for `swamp serve`, including a
`managedConfig` pod that runs every method on its loopback executor with no
workers.

**Inside the method.** A method runs inside the swamp process that started
the run. Its supported routes to a secret are:

- a `vault.get()` expression in its method or global arguments, resolved
  before the method runs (see [Workflow Integration](#workflow-integration));
- a sensitive field read back through `readResource`, `data.latest()` or a
  step output (see [Read-Side Resolution](#read-side-resolution));
- a `runModel` target's own expressions, which resolve as in a standalone run.
  The caller's resolved secrets do not pass to the target.

Each read is checked against the run's vault scope when one is active. Serve
runs and workflows with a `vaults:` list have one; a plain CLI behavior run
has none (see [Vault Access Scoping](#vault-access-scoping)).

**The process environment.** swamp never writes a vault value into the
process environment. `${{ env.* }}` expressions and `Deno.env` in method code
see only what the operator set when the process started.

**Child processes.** A process that method code starts receives a secret
only if the method passes it in the child's arguments or environment. There
is no vault handle, socket or variable for it to attach to. The
`command/shell` behavior is the one built-in case: it passes each secret in
its `run:` field as a `__SWAMP_VAULT_N` variable (see
[Shell Quoting](#shell-quoting)). A `Deno.Command` that method code builds
inherits the swamp process environment without `SWAMP_API_KEY`,
`SWAMP_API_KEY_FILE` and `SWAMP_SIGNIN_TOKEN`. Other credentials in it, cloud
keys and `SWAMP_SERVER_TOKEN` included, are inherited unless it passes
`clearEnv: true` (see
[remote execution § Method-to-child env scrubbing](../enablers/remote-execution.md#method-to-child-env-scrubbing-third-boundary)).

**A nested `swamp`.** A `swamp` command started from a method builds its own
`VaultService` from the repository it runs in. A `local_encryption` vault
there reads the secrets stored on that host. The nested command is not held to
the parent run's triggering principal or vault scope, because the scope lives
in the parent process.

**Remote workers.** A worker builds no vault provider. A dispatched step
reads secrets through the orchestrator's capability service (see
[remote execution § The capability protocol](../enablers/remote-execution.md#the-capability-protocol)).

To give a child process a secret, declare it as an argument fed by
`vault.get()`, mark the argument `sensitive` (see
[Sensitive Method Arguments](#sensitive-method-arguments)), and put the value
in the child's `env` yourself. The other option is for the child to attach a
vault of its own.

## Security Considerations

### Credential Management

- Never store provider credentials in workflow files or version control.
- Use IAM roles and policies for fine-grained access control.
- Rotate credentials regularly and update vault configurations to match.

### Secret Access Patterns

- Give secrets descriptive names that do not reveal their contents.
- Grant least-privilege access to specific secrets.
- Monitor vault access through provider audit logs.

### Vault Access Scoping

Two limits bound which vaults a run may read or write (swamp-club#2676):

- **Vault grants**, over `swamp serve`: `vault:<name>` grants decide `vault.*`
  requests and every vault operation in a serve run, judged against the
  run's triggering principal. Reserved `_` vaults are refused to serve runs
  except for access admins. A grant's `methods` list names vault verbs
  (`get`, `put`, ...), so a `put`-only grant cannot read. See
  [access-control § Vaults](../enablers/access-control.md#vaults) and
  [§ Method scope](../enablers/access-control.md#method-scope).
- **A workflow's `vaults:` list**, everywhere, local runs included. See
  [workflows § Vaults Allow-List](./workflows.md#vaults-allow-list).

Both are held as one `RunVaultAccess` scope on `AsyncLocalStorage`.
`VaultService` checks it on every per-vault method before touching a
provider — `get`, `list`, `getAnnotation` and `getRefreshHook` as `read`;
`put`, `delete`, and the annotation and refresh-hook changes as `write` — so
every vault service a run builds is covered. A refusal throws
`VaultAccessDeniedError`, naming the vault and the principal or workflow,
never a value. With no scope, vault operations behave as before. Control-plane
work called from a run opts out with `withoutVaultAccess`. Serve's HTTP
handler runs every request outside every ambient store
(`unscopedHttpHandler`, via `runOutsideAmbientContext`, which enters the
async context captured at startup): Deno leaves an `AsyncLocalStorage` store
set after a lazy dynamic `import()` inside a scope, and later `Deno.serve`
callbacks would otherwise inherit the run's vault scope, unit of work, held
locks, trace frames and extension lock leases (swamp-club#3125).

Sensitive outputs are ordinary vault operations under the scope: storing a
field is a `write` and every read-back of its reference (later steps, later
runs, resumes, data queries, cache replay) is a `read` on the vault the field
landed in, chosen by the resolution order above. A scoped principal or a
`vaults:` list must therefore allow `read` and `write` on that vault, and a
mutating method whose targets are refused is refused before it runs. The
data writer, the pre-run check and `workflow validate` share one resolver
(`src/domain/models/sensitive_output_vault.ts`), so they cannot disagree.
Keep author secrets out of the default vault: point sensitive outputs at a
dedicated outputs vault, by making it `defaultVault` or with a spec
`vaultName` or step `dataOutputOverrides`.

Implementation: `src/domain/vaults/run_vault_access.ts`,
`src/domain/vaults/vault_service.ts`.

### Expression Security

- The `SecretRedactor` replaces secret values with `***`.
- Every value resolved via `vault.get()` is masked in what a run shows:
  stdout/stderr, logs, errors, run records and exported traces.
- The resource data a method writes masks only the values that are marked
  secret (`SecretRedactor.addSecret`): one passed to an argument whose schema
  marks it `sensitive`, and one read from a stored sensitive field. A vault holds
  settings as well as secrets, and a mask in stored data would rewrite field
  names, numbers and identifiers that later runs act on. So a value at an
  unmarked position is stored as the method wrote it
  (`SecretRedactor.addShownSecret`). `markedSecretReferences`
  (`src/domain/models/marked_secret_references.ts`) decides this from the
  sentinels, before any value is read. A reference at both a marked and an
  unmarked position is marked, and so is one that supplies a whole value whose
  schema has a sensitive field somewhere inside.
- A marked value is masked in all stored data for the rest of the run, in names
  and numbers too, so a marked user name such as `admin` can still change other
  data or fail a write.
- `command/shell` arguments are not marked, but a command prints what it is
  given. It masks every vault value in its own `run` and `env` in the result and
  log it stores, and nowhere else.
- The redactor is passed through `MethodContext`, so every behavior
  implementation can use it.
- A value a method reads itself with `context.vaultService.get` is treated as an
  unmarked argument is: masked in what the run shows, kept in stored data. It is
  registered with the redactor before the method receives it, and the redactor
  lasts for the run, so a workflow's later steps show it masked too.
- A plain field or map key that stores an unmarked vault value raises
  `vault_value_stored_warning` once per spec and method run, naming the field.
  Marking the field `sensitive` moves the value into a vault; marking the
  argument `sensitive` masks it.
- What a run prints or sends to a client masks every vault value it read: the
  data and reports in its result, a step's outputs, and report events. In JSON a
  number that is a vault value becomes the text `***`, and a key holding one is
  masked, numbered if two mask to the same text. Stored data is unchanged, so a
  later step and `data get` read the real value. A run's `runWarnings` list each
  `vault_value_stored_warning`, a nested run's included.
- Only the process that read a value can mask it. A resumed run shows data its
  steps stored before the pause as it is stored, without their warnings, and
  `workflow history get` shows stored data. Names, paths and tags of data are not
  masked. A worker is not told what a nested run read, so a step that stores such
  a value shows it masked but raises no warning.
- A step's data handles stay inside swamp: `step_completed` and `step_failed`
  leave them out when published, and the run's result shows stored data.
- A worker follows the same rules. Serve decides which references are marked,
  from its own schemas.
- The redactor ignores values under three characters. It finds a value however
  often the text around it was escaped, as JSON or by an inspector, so a key
  inside JSON inside JSON is masked. It does not recognise a value transformed in
  another way, such as its base64 form. The redactor alone also masks a value
  whose own written escapes a method decoded, such as a key kept on one line.
- One matcher, `src/domain/secrets/secret_pattern.ts`, serves the redactor and
  `RunSensitiveValues`, which writes a run's placeholders.
- When masking part of a field would leave JSON text in it that no longer
  parses, at any level, the whole field becomes `***`. A number masked inside
  JSON text always does this, since a bare `***` is not JSON. A property name in
  stored data is masked only in part, so that two names do not both become `***`.
- A command's output is masked line by line, so a secret printed over several
  lines is masked only where a line holds all of it, as escaped text does.
- Expression evaluation errors do not expose secret values.

## Vault Migration

`swamp vault migrate` migrates a vault to a different backend type in place. The
vault name stays the same, so existing vault reference expressions keep
working.

### Usage

```
swamp vault migrate <vault-name> --to-type <target-type> [--config <json>] [--dry-run]
```

Over `--server`, a `local_encryption` target cannot name its own key source
(see [Key source over `--server`](#key-source-over---server)).

### How It Works

1. List all secret keys in the source vault.
2. Copy each secret value from the current backend to a new provider instance.
3. Point the vault configuration file at the new backend type (save the new
   file first, then delete the old one).
4. The name is unchanged, so every `vault.get('name', 'key')` expression
   resolves the same after migration.

### Safety Model

- **Secrets are copied, not moved.** The source backend keeps its secrets until
  the config file is deleted. If anything fails during the copy, the original
  vault still works fully.
- **Config swap ordering.** The new config file is written before the old one is
  removed. If the delete fails, an orphaned config file is left, but the vault
  works on the new backend.
- **Same-type migrations are rejected.** The target type must differ from the
  current one.
- **Dry-run support.** `--dry-run` previews the migration (secret count, type
  change) without changing anything.

### Provider Factory

One shared factory creates providers (`createVaultProvider` in
`src/domain/vaults/vault_provider_factory.ts`). It supports the built-in types
(local_encryption, mock) and extension types in the vault type registry. Both
`VaultService.registerVault()` and the migrate operation use it, so providers
are always created the same way.

## Extensibility

The built-in `switch` in `createVaultProvider()` is closed: it handles only
`mock` and `local_encryption`. New vault types are added as extensions, never by
editing the factory:

1. In an extension, export `vault` with `type`, `name`, `description`, an
   optional `configSchema`, and `createProvider(name, config)`. It returns an
   object that implements `VaultProvider`, plus any of the optional annotation,
   refresh hook or delete interfaces.
2. The vault loader registers it in `vaultTypeRegistry`
   (`src/domain/vaults/vault_type_registry.ts`). For any non-built-in type, the
   factory uses registry entries before built-ins.
3. Users create instances with `swamp vault create <type> <name> --config
   <json>`.

## Error Handling

### Configuration Errors

- Invalid vault names or missing configurations
- Malformed provider-specific settings
- Authentication credential issues
- A vault that is configured but could not be loaded. Operations on it fail with
  a `VaultUnavailableError`, never as a missing vault. The code is
  `vault_type_unavailable` when nothing provides its type or the type's
  extension does not load, and `vault_load_failed` when the type's provider could
  not be built. The message never holds provider text. The reason is logged as a
  warning, and local `--json` errors of the vault commands give it as `reason`.
  Serve answers `vault.*` requests with the same code and message. A vault
  expression resolved in the process keeps the code but not `reason`; worker RPC
  and dispatch secret loads keep neither. Such a vault is not offered as
  available, so it is never picked as a default
- A vault file that does not parse. The vaults in the other files load as usual.
  The warning names the file but never quotes it; a failure to read a file or
  the directory loads no configured vault and is treated the same otherwise.
  Until it is repaired, an operation on a vault that did not load fails with a
  `VaultUnavailableError` of code `vault_config_unreadable`, since that file may
  hold it. The path and parse error are in `reason` only. Nothing picks a vault
  that was not named, unless the configured `defaultVault` is loaded: sensitive
  outputs that rely on the fallback are refused before the method runs, a token
  create that names none is refused whatever the default, and serve leaves OAuth
  secrets unmigrated. In OAuth mode serve does not start if any of its OAuth
  keys is absent from `_token-secrets` and the migration is not recorded,
  because it would otherwise register a new client or resolve admins again.
  Commands that list or look up vault files still report the file themselves

### Runtime Errors

- Network connectivity problems
- Secret not found in vault — the provider raises an error with code
  `secret_not_found` (`SecretNotFoundError`) on the rejection itself, and swamp
  keeps that code through `readResource`, a vault expression's value read,
  serve's RPC (`RpcError` code) and the protected secret-load route (refusal
  code), so an extension can tell a missing key from a broken vault. Swamp reads
  only the error's own code, never a `cause`. A provider with `has()` reports an
  absent expression key earlier, as `secret_reference_unavailable`
- Permission denied accessing specific secrets
- Vault service unavailable

### Expression Evaluation Errors

- Vault name not found in configuration
- Invalid key format or characters
- Circular dependencies in vault expressions

All errors include a clear message with context, the vault name and key (when
safe to show), suggested fixes, and a pointer to the relevant documentation.
