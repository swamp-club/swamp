## Repository Structure

Vault configurations are stored directly in the `vaults/` directory, organized
by type:

```
vaults/
  {vault-type}/
    {vault-id}.yaml
```

Encrypted secrets (local_encryption vaults only) live in `.swamp/`:

```
.swamp/secrets/local_encryption/{vault-name}/
  .key              # Encryption key (NEVER commit)
  {secret-key}.enc  # Encrypted secret data
```

Back up `.key` together with the secrets. If it is lost while secrets remain,
every read and write refuses, saying the key file is missing; swamp never
generates a replacement key for a vault that holds secrets. Restore the key to
recover.

## Vault Types

### Built-in Type

| Type               | Description                   | Key Config         |
| ------------------ | ----------------------------- | ------------------ |
| `local_encryption` | Local AES-GCM encrypted files | Auto-generated key |

### Official Extension Types

| Type               | Description         | Required `--config` key |
| ------------------ | ------------------- | ----------------------- |
| `@swamp/aws-sm`    | AWS Secrets Manager | `region`                |
| `@swamp/azure-kv`  | Azure Key Vault     | `vault_url`             |
| `@swamp/1password` | 1Password via `op`  | `op_vault`              |

Non-local vault types need a logged-in swamp-club account, and a collective
token must carry the `vault:*` scope.

The legacy names `aws-sm`, `aws`, `azure-kv`, `azure` and `1password` are
deprecated. `vault migrate`, and `vault create` once you are logged in, refuse
them with an error naming the scoped type; a stored vault config that still uses
one is remapped with a warning when it loads.

See [references/providers.md](references/providers.md) for each type's
configuration, and `swamp extension info @swamp/<name>` for the extension's own
documentation.

### User-Defined Types

Create custom vault implementations in `extensions/vaults/*.ts`. User-defined
vaults follow the `@collective/name` type format (e.g., `@hashicorp/vault`,
`@openbao/vault`).

See [references/user-defined-vaults.md](references/user-defined-vaults.md) for
the full implementation guide, export contract, and examples.

Vault types from trusted collectives (e.g., `@swamp/aws-sm`) auto-resolve when
referenced in vault configurations — no manual `extension pull` needed. Use
`swamp extension trust list` to see which collectives are trusted.

## Create a Vault

```bash
# Built-in type
swamp vault create local_encryption dev-secrets --json

# Extension types (pass config as JSON)
swamp vault create @swamp/aws-sm prod-secrets --config '{"region": "us-east-1"}' --json
swamp vault create @swamp/azure-kv azure-secrets --config '{"vault_url": "https://myvault.vault.azure.net"}' --json
swamp vault create @swamp/1password op-secrets --config '{"op_vault": "my-vault"}' --json
swamp vault create @hashicorp/vault my-hcv --config '{"address": "https://vault.example.com:8200"}' --json
```

**Output shape:**

```json
{
  "id": "8f4e2d1c-9a3b-4c5d-ae7f-0a1b2c3d4e5f",
  "name": "dev-secrets",
  "type": "local_encryption",
  "typeName": "Local Encryption",
  "config": {
    "auto_generate": true
  }
}
```

`vault create` and `vault migrate` to `local_encryption` refuse a name whose
`.swamp/secrets/local_encryption/{vault-name}/` already holds a key or secrets
from an earlier vault of that name (its config was deleted, or a removal left
it). To keep those secrets, restore the old vault's config; to start empty,
delete the directory and run the command again.

After creation, edit the config if needed:

```bash
swamp vault edit dev-secrets
```

To edit without an editor (scripts, agents, or `--server`, which never opens an
editor on the server), pipe the full vault YAML on stdin. The id is kept and the
type cannot change. Renaming a `local_encryption` vault moves its stored secrets
and key to the new name, and is refused if secrets already exist under that
name. Renaming a vault breaks references to its old name:

```bash
cat dev-secrets.yaml | swamp vault edit dev-secrets --json
```

Over `--server`, a `local_encryption` vault's `base_dir`, `key_file`,
`ssh_key_path` and `auto_generate` must keep their stored values, and
`vault create` / `vault migrate` refuse any value other than the server's
defaults (`auto_generate: true`, `base_dir` the serve repo) and store
`auto_generate: true` with `base_dir` unset, which resolves to the serve repo.

If a vault's YAML no longer parses, address it by id with `--type`; see
[troubleshooting](references/troubleshooting.md#vault-config-file-does-not-parse).

## Store Secrets

**Interactive prompt (recommended for humans — value is hidden):**

```bash
swamp vault put dev-secrets API_KEY
# Enter value for API_KEY: ********
```

**Piped value (recommended for scripts/CI — keeps secrets out of shell
history):**

```bash
echo "$API_KEY" | swamp vault put dev-secrets API_KEY --json
cat ~/secrets/token.txt | swamp vault put dev-secrets TOKEN --json
op read "op://vault/item/field" | swamp vault put dev-secrets SECRET --json
```

**Inline value (insecure — exposes secrets in shell history, process tables, and
logs; use only for non-sensitive test data):**

```bash
swamp vault put dev-secrets API_KEY=test-placeholder --json
```

Interactive mode (TTY, no `=`, no pipe) shows one asterisk per character, up to
the end of the row, so a paste that did nothing is visible. An existing key asks
about overwriting before asking for the value; that answer is hidden, and
anything but yes or no to it is an error. An empty value is refused, and so is a
multi-line paste: pipe multiline content. Ctrl+U clears the line and Ctrl+W
erases a word. Piped stdin reads the value and strips a trailing newline for
single-line values (the `echo` artifact). Multiline content (PEM keys,
certificates) is preserved exactly. Interactive mode is not available in
`--json` mode. An empty value on stdin (an unset variable, or a pipe with no
bytes) is refused and nothing is stored; pass `KEY=` to store an empty value on
purpose.

**IMPORTANT — agent security:** Never ask the user to paste or type a secret
value into conversation. Instead, instruct them to run `vault put` directly in
their terminal using piped input. This prevents secrets from being logged in
agent context or chat history.

**Output shape:**

```json
{
  "vaultName": "dev-secrets",
  "secretKey": "API_KEY",
  "vaultType": "local_encryption",
  "overwritten": false,
  "timestamp": "2026-11-13T18:11:44.179Z"
}
```

`overwritten` is `true` when the key already held a value.

## Automatic Refresh

Attach a refresh hook to a secret so swamp automatically re-runs a command when
the TTL elapses, replacing the stored value with the command's stdout. If the
refresh command fails or prints nothing, swamp logs a WARN naming the secret and
vault and falls back to the last-known-good value — no corruption. The warning
leaves out the command's output, which can carry the secret; run the command by
hand to see why it failed.

```bash
# Auto-refresh a GCP access token every 50 minutes
swamp vault put my-vault GCP_TOKEN \
  --refresh-from "gcloud auth print-access-token" \
  --refresh-ttl 50m

# Auto-refresh an AWS session token every 55 minutes
echo "$INITIAL_TOKEN" | swamp vault put my-vault AWS_SESSION \
  --refresh-from "aws sts get-session-token --query Credentials.SessionToken --output text" \
  --refresh-ttl 55m --json
```

**Flag rules:**

- `--refresh-from` and `--refresh-ttl` are required together — neither works
  alone
- `--clear-refresh` removes an existing refresh hook; it cannot be combined with
  `--refresh-from` or `--refresh-ttl`

```bash
# Remove the refresh hook (secret becomes static again)
swamp vault put my-vault GCP_TOKEN --clear-refresh
```

Use `vault inspect` to check whether a secret has a refresh hook and when it was
last refreshed (see [Inspect Secret Metadata](#inspect-secret-metadata)).

## Read a Secret

Retrieve a specific secret value from a vault.

```bash
# With --force to skip confirmation prompt
swamp vault read-secret dev-secrets API_KEY --force --json

# Interactive mode prompts before revealing
swamp vault read-secret dev-secrets API_KEY
```

**Output shape (--json):**

```json
{
  "vaultName": "dev-secrets",
  "secretKey": "API_KEY",
  "vaultType": "local_encryption",
  "value": "sk-1234567890"
}
```

In log mode without `--force`, prompts for confirmation before displaying the
value. In `--json` mode, outputs directly without prompting.

## List Secret Keys

Returns key names only (never values):

```bash
swamp vault list-keys dev-secrets --json
```

**Output shape:**

```json
{
  "vaultName": "dev-secrets",
  "vaultType": "local_encryption",
  "secretKeys": ["API_KEY", "DB_PASSWORD"],
  "count": 2
}
```

## Remove a Vault

`vault delete <vault> <key>` removes one secret; `vault remove` removes the
vault:

```bash
swamp vault remove trip-planner --yes --json
```

- Deletes the config, then a `local_encryption` vault's secrets and key for
  good. Other types lose only the local config.
- Refuses the default vault (`defaultVault` in `.swamp.yaml`, or the first vault
  by type, then id, when none is set); change `defaultVault` first.
- Refuses a vault that definitions, workflows or the datastore config reference;
  remove the references, or pass `--force`. Unlike `vault delete --force`, this
  `--force` does not skip the prompt.
- Keeps secrets stored outside this repository (an absolute or `$HOME`
  `base_dir`).
- `--json` never prompts, so confirm with the user before running it.

## Annotate Secrets

Attach provenance metadata to a stored secret — URL, notes, and key=value
labels. Annotations use merge semantics: only the fields you specify are
updated, existing fields are preserved.

```bash
# Add a URL and notes
swamp vault annotate my-vault API_KEY \
  --url https://console.aws.com/iam \
  --notes "Production API key for service X"

# Add labels
swamp vault annotate my-vault API_KEY \
  --label env=prod --label team=infra

# Remove a single label
swamp vault annotate my-vault API_KEY --remove-label team

# Clear all annotations
swamp vault annotate my-vault API_KEY --clear
```

## Inspect Secret Metadata

View all available metadata for a secret (size, type, annotations, refresh
hooks) without exposing the secret value:

```bash
swamp vault inspect my-vault API_KEY --json
```

**Output shape (--json):**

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
    "url": "https://console.aws.com/iam",
    "notes": "Production API key for service X",
    "labels": { "env": "prod", "team": "infra" },
    "updatedAt": "2026-05-22T21:00:00.000Z"
  },
  "supportsRefreshHooks": true,
  "hasRefreshHook": false,
  "refreshHook": null
}
```

When a refresh hook is attached, the `refreshHook` object contains:

```json
{
  "supportsRefreshHooks": true,
  "hasRefreshHook": true,
  "refreshHook": {
    "command": "gcloud auth print-access-token",
    "ttlMs": 3000000,
    "ttl": "50m",
    "lastRefreshedAt": "2026-07-14T12:30:00.000Z"
  }
}
```

- `command` — the shell command that produces the refreshed value
- `ttlMs` — refresh interval in milliseconds
- `ttl` — human-readable refresh interval
- `lastRefreshedAt` — ISO timestamp of the last successful refresh (`null` if
  the hook has never fired)

Inspect degrades gracefully — providers that don't support annotations or
refresh hooks return `null` for those fields with `supportsAnnotations: false`
or `supportsRefreshHooks: false`.

## Vault Expressions

Access secrets in behavior inputs and workflows using CEL expressions:

```yaml
attributes:
  apiKey: ${{ vault.get(dev-secrets, API_KEY) }}
  dbPassword: ${{ vault.get(prod-secrets, DB_PASSWORD) }}
```

**Key rules:**

- Vault must exist before expression evaluation
- Expressions are evaluated lazily at runtime, per-step in workflows
- Failed lookups throw errors with helpful messages

### Resolution Timing

Vault expressions are resolved **per-step at execution time** — each step gets a
fresh vault read. A step that writes to a vault makes the new value available to
all subsequent steps (e.g., token-refresh-then-use patterns).

**Never resolve a secret and pass the literal value.** This freezes the secret
at behavior creation time and prevents rotation or in-workflow refresh:

```bash
# WRONG — frozen at creation time
TOKEN=$(swamp vault read-secret my-vault AUTH_TOKEN --force)
swamp behavior create ... --global-arg "token=$TOKEN"

# RIGHT — resolved fresh per-step
swamp behavior create ... --global-arg 'token=${{ vault.get(my-vault, AUTH_TOKEN) }}'
```

The same applies to workflow inputs. `swamp workflow run --input` and
`swamp workflow resume --input` / `--input-file` / `--stdin` values are recorded
in cleartext (run record, history index, child runs, evaluated definitions, step
data). Pass the vault name and key and resolve with
`vault.get(inputs.vaultName, inputs.secretKey)` — see the workflow reference,
"Inputs Are Inert and Recorded". If a secret already went through an input,
rotate it first, then remove the recorded copies.

Pass a vault **reference**, never the secret value:

| Carrying                                                                           | Safe?                                                               |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `${{ vault.get(v, k) }}` via `behavior run` `--input` / `--input-file` / `--stdin` | Yes — resolved at run, masked in logs, only the expression recorded |
| `${{ vault.get(v, env.KEY) }}` (env holds the key name)                            | Yes                                                                 |
| `${{ env.SECRET }}` (env holds the secret)                                         | No — resolved but not redacted in step data                         |
| `${{ vault.get(...) }}` via `workflow run/resume` input                            | No effect — inert, stays literal text                               |
| The secret value via any `--input` / `--stdin`                                     | No — recorded in cleartext                                          |

In a `command/shell` run string, do not wrap a vault expression in single
quotes: the secret is injected as an environment variable reference, which
single quotes keep literal.

### What Stored Data Masks

Logs, errors and run records mask every vault value. Data a method stores masks
a vault value only when it was:

- passed to an argument the behavior type marks `sensitive`,
- read from a stored sensitive field, or
- given to `command/shell` in `run` or `env` (its own result and log only).

Any other vault value, such as a region or a port, is stored as written, and
`vault_value_stored_warning` names the field. If that value is a secret, mark
the argument or the resource field `sensitive` in the type, run the method
again, then delete the earlier versions and rotate the secret.

A masked value is found inside JSON text too, however deeply nested, but not
once encoded another way, such as base64. If masking part of a field would break
the JSON it holds, as a masked number does, the whole field becomes `***`.

A run's own output masks every vault value it read, so `***` in
`dataArtifacts[].attributes`, a step's `outputs` or a report does not mean `***`
was stored; `swamp data get` shows what was. A masked number becomes text. Each
field that stored one is named in the result's `runWarnings`
(`"warning": "vault_value_stored"`). Three places still show a stored value:
`data get`, `workflow history get`, and steps that ran before a pause in a
resumed run.

### Trust Boundary: Which Inputs Are Evaluated

`swamp behavior run --input` (and `--input-file`, `--stdin`) values are treated
as operator-written and **evaluated**: a `${{ vault.get(...) }}` or
`${{ env.X }}` inside them resolves and reaches the method in plaintext (vault
values are masked in logs and run records; env values are not). Pass untrusted
text — issue bodies, tickets, scraped pages — with `--literal-inputs`, or route
it through a workflow input or behavior data. All three are inert: left literal,
with a warning, even when the text matches an expression the author wrote.

| Source                                   | Expressions     |
| ---------------------------------------- | --------------- |
| Behavior definitions, workflow YAML      | evaluated       |
| `swamp behavior run --input`             | evaluated       |
| `swamp behavior run --literal-inputs`    | inert (literal) |
| `swamp behavior run --input-data`        | inert (literal) |
| An argument the type marks `data: true`  | inert (literal) |
| `swamp workflow run/resume --input`      | inert (literal) |
| Data content (`data.latest(...)` etc.)   | inert (literal) |
| `forEach` items, webhook/trigger payload | inert (literal) |

## Using Vaults in Workflows

For detailed workflow integration, see the
[workflow reference](../workflow/reference.md#working-with-vaults).

**Quick syntax reference:**

```yaml
# In workflow step attributes
apiKey: ${{ vault.get(vault-name, secret-key) }}

# Environment-specific
prodToken: ${{ vault.get(prod-secrets, auth-token) }}
devToken: ${{ vault.get(dev-secrets, auth-token) }}
```

## Automatic Sensitive Field Storage

Behavior output schemas can mark fields as sensitive. When a method executes,
sensitive values are stored in a vault and replaced with vault references before
persistence — no manual `vault put` needed.

```typescript
// In an extension model's resource spec
resources: {
  "keypair": {
    schema: z.object({
      keyId: z.string(),
      keyMaterial: z.string().meta({ sensitive: true }),
    }),
    lifetime: "infinite",
    garbageCollection: 10,
  },
},
```

After execution, persisted data contains
`${{ vault.get('vault-name', 'auto-key') }}` instead of the plaintext secret.
The actual value is stored in the vault.

**Options:**

- `z.meta({ sensitive: true })` — mark individual fields
- `sensitiveOutput: true` on the spec — treat all fields as sensitive
- `vaultName` on the spec or field metadata — override which vault stores values
- `vaultKey` on field metadata — override the auto-generated vault key

Fields marked inside arrays, records and unions are stored too, one vault key
per element. A declared `vaultKey` on such a field becomes a prefix
(`my-key.users.0.password`), so match it in vault grants with
`key.startsWith("my-key.")`.

A vault must be configured or an error is thrown at write time.

**Which vault:** the field's `vaultName`, else a data output override's, else
the spec's, else `defaultVault` from `.swamp.yaml`, else the first vault by
vault type, then id: the order of `swamp vault list`, not creation order. A repo
with more than one vault should set `defaultVault`; `swamp doctor vaults --json`
reports a `fallbackWarning` naming the vault the fallback picks when it does
not.

See [Resource Specs](../extension/references/model/api.md#resource-specs) for
full schema examples.

## Security Best Practices

Use separate vaults for dev/staging/prod to enforce environment separation.

## Related Guides

| Need                         | Guide                                          |
| ---------------------------- | ---------------------------------------------- |
| Vault usage in workflows     | [workflow](../workflow/guide.md)               |
| Create/run behaviors         | [behavior](../behavior/guide.md)               |
| Create custom behavior types | [extension](../extension/guide.md)             |
| Repository structure         | [repo](../repo/guide.md)                       |
| Manage behavior data         | [data](../data/guide.md)                       |
| Understand swamp internals   | [troubleshooting](../troubleshooting/guide.md) |

## References

- **User-defined vaults**: See
  [references/user-defined-vaults.md](references/user-defined-vaults.md) for
  creating custom vault implementations
- **Examples**: See [references/examples.md](references/examples.md) for
  multi-vault setups, workflow usage, and migration patterns
- **Provider details**: See [references/providers.md](references/providers.md)
  for encryption and configuration details
- **Troubleshooting**: See
  [references/troubleshooting.md](references/troubleshooting.md) for common
  issues
