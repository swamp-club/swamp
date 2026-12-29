# API Reference — Extension Vaults

Full interface documentation for implementing custom vault providers.

Source files:

- `src/domain/vaults/vault_provider.ts`
- `src/domain/vaults/user_vault_loader.ts`

## VaultProvider

Interface returned by `createProvider`. Implementations provide methods for
securely storing and retrieving secrets.

```typescript
interface VaultProvider {
  get(secretKey: string): Promise<string>;
  put(secretKey: string, secretValue: string): Promise<void>;
  list(): Promise<string[]>;
  getName(): string;
}
```

### `get(secretKey)`

Retrieves a secret value from the vault.

- `secretKey` — the key identifier for the secret
- Returns the secret value as a string
- When the key does not exist, throws `SecretNotFoundError` from
  `jsr:@swamp-club/swamp-testing`, or any error whose `code` is
  `"secret_not_found"`
- Throws any other `Error` for every other failure (access denied, expired
  credentials, network error, etc.) — never `secret_not_found`
- The code must be on the error `get()` rejects with. swamp ignores a
  `secret_not_found` buried in a `cause`, since that may be some other secret's
  absence (your own login token, say), not the key that was asked for

swamp keeps the `secret_not_found` code intact through `context.readResource()`
on local and remote workers, and through a vault expression that reads the
value, so a behavior can tell a missing secret from a broken vault without
matching your error text. If your provider implements `has()`, a vault
expression whose key `has()` reports absent fails earlier, with code
`secret_reference_unavailable`. Raise it only when the key is absent: a behavior
may treat it as "safe to recreate".

```typescript
import { SecretNotFoundError } from "jsr:@swamp-club/swamp-testing";

get: async (secretKey: string): Promise<string> => {
  const value = await lookup(secretKey);
  if (value === undefined) throw new SecretNotFoundError(name, secretKey);
  return value;
},
```

`assertVaultConformance` checks that `get()` of a missing key rejects with this
code.

### `put(secretKey, secretValue)`

Stores a secret value in the vault.

- `secretKey` — the key identifier for the secret
- `secretValue` — the secret value to store
- Throws `Error` if the secret cannot be stored

### `list()`

Lists all secret keys in the vault. Returns only key names, **not** the secret
values themselves.

- Returns an array of secret key name strings
- Throws `Error` if the listing operation fails

### `getName()`

Returns the name of this vault instance. This is the `name` parameter passed to
`createProvider` — typically the vault instance name from `.swamp.yaml`.

## VaultExistenceProvider (optional)

A provider that can answer whether a secret exists without reading its value
also implements `VaultExistenceProvider`. swamp detects it at run time. swamp
reads a `vault.get()` value only when it delivers it, and checks each reference
exists when the expression is evaluated. A provider without `has` still works:
the check makes one probe read per reference per run, and that value serves the
reference's first delivery in the same process, so a lone delivery costs one
read. Later deliveries (another step, a retry, sometimes a parallel step) read
again. In a workflow step the probe runs before the step takes its behavior's
lock, so the value a step receives may predate its lock wait. Implement `has`
when reading the value during evaluation is unwanted.

```typescript
interface VaultExistenceProvider {
  has(secretKey: string): Promise<boolean>;
}
```

### `has(secretKey)`

- Resolves `true` exactly when `get(secretKey)` would succeed under the same
  credentials, and `false` for a key that does not exist
- Rejects with the same `Error` `get` raises when the caller is not authorized
- Never reads the value. Presence in a listing or a describe call is not enough:
  a key the credentials can list but not read is not `true`
- Implement it only when the backing API answers without reading the value (a
  describe or head call that also enforces read access); otherwise leave it out
- Detection is by method name: any `has` on the provider opts it in, so an
  existing `has` with another meaning must be brought to this contract or
  renamed

Hold an implementation to the contract with `assertVaultExistenceConformance`
(see [testing.md](testing.md)).

## VaultConfiguration

Configuration structure used when configuring vaults.

```typescript
interface VaultConfiguration {
  name: string; // Vault instance name
  type: string; // Vault provider type (e.g., "@myorg/custom-vault")
  config: Record<string, unknown>; // Provider-specific configuration
}
```

## User Vault Export Schema

The object exported as `export const vault` is validated against this schema:

```typescript
{
  type: string;           // Must match @collective/name or collective/name
  name: string;           // Human-readable display name
  description: string;    // What this vault does
  configSchema?: ZodType; // Optional Zod schema for config validation
  createProvider: (name: string, config: Record<string, unknown>) => VaultProvider;
}
```

### `type`

Namespaced identifier for the vault type. Must match the pattern
`@collective/name` or `collective/name`. Examples: `@myorg/hashicorp-vault`,
`myorg/aws-sm`. Reserved collectives (`swamp`, `si`) cannot be used.

### `name`

Human-readable display name shown in CLI output and status commands.

### `description`

Short description of what this vault does. Shown in extension listings and
search results.

### `configSchema`

Optional Zod schema for validating the `config` section from `.swamp.yaml`. When
provided, swamp validates configuration before calling `createProvider`. If
omitted, the raw config object is passed through without validation.

### `createProvider(name, config)`

Factory function that creates a `VaultProvider` instance.

- `name` — the vault instance name (from `.swamp.yaml` vault configuration)
- `config` — the provider-specific configuration object (validated against
  `configSchema` if provided)
- Returns a `VaultProvider` implementation
