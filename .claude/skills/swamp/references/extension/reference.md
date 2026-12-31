## Quick Starts

### Behavior

```typescript
/**
 * Processes input messages and stores the result.
 *
 * @module
 */
// extensions/behaviors/my_behavior.ts
import { z } from "npm:zod@4";

const GlobalArgsSchema = z.object({
  message: z.string(),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const OutputSchema = z.object({
  id: z.uuid(),
  message: z.string(),
  timestamp: z.iso.datetime(),
});

/** Behavior definition for processing input messages. */
export const behavior = {
  type: "@myorg/my-behavior",
  version: "2026.02.09.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    "result": {
      description: "Behavior output data",
      schema: OutputSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    run: {
      description: "Process the input message",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: {
          globalArgs: GlobalArgs;
          writeResource: (
            specName: string,
            name: string,
            data: Record<string, unknown>,
          ) => Promise<{ name: string }>;
        },
      ) => {
        const handle = await context.writeResource("result", "main", {
          id: crypto.randomUUID(),
          message: context.globalArgs.message.toUpperCase(),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
```

### Vault

```typescript
/**
 * Custom vault provider for retrieving secrets from a backend.
 *
 * @module
 */
// extensions/vaults/my-vault/mod.ts
import { z } from "npm:zod@4";

const ConfigSchema = z.object({
  endpoint: z.string().url(),
  token: z.string(),
});

/** Vault provider definition. */
export const vault = {
  type: "@myorg/my-vault",
  name: "My Custom Vault",
  description: "Retrieves secrets from a custom backend",
  configSchema: ConfigSchema,
  createProvider: (name: string, config: Record<string, unknown>) => {
    const parsed = ConfigSchema.parse(config);
    return {
      get: async (key: string) => {
        /* fetch from backend */ return "";
      },
      put: async (key: string, value: string) => {/* store */},
      list: async () => {
        /* list keys */ return [];
      },
      getName: () => name,
    };
  },
};
```

### Datastore

```typescript
/**
 * Custom datastore provider for storing runtime data in a backend.
 *
 * @module
 */
// extensions/datastores/my-store/mod.ts
import { z } from "npm:zod@4";

const ConfigSchema = z.object({
  endpoint: z.string().url(),
  bucket: z.string(),
});

/** Datastore provider definition. */
export const datastore = {
  type: "@myorg/my-store",
  name: "My Custom Store",
  description: "Stores runtime data in a custom backend",
  configSchema: ConfigSchema,
  createProvider: (config: Record<string, unknown>) => {
    const parsed = ConfigSchema.parse(config);
    return {
      createLock: (path, opts?) => ({
        acquire: async () => {},
        release: async () => {},
        withLock: async <T>(fn: () => Promise<T>) => fn(),
        inspect: async () => null,
        forceRelease: async (_nonce: string) => false,
      }),
      createVerifier: () => ({
        verify: async () => ({
          healthy: true,
          message: "OK",
          latencyMs: 1,
          datastoreType: "@myorg/my-store",
        }),
      }),
      resolveDatastorePath: (repoDir: string) => `${repoDir}/.my-store`,
    };
  },
};
```

## Shared Development Workflow

All extension types follow the same lifecycle:

1. **Confirm nothing covers it** — search built-in and community first.
2. **Author the extension file** — use the Quick Start above;
   `~/.swamp/deno/deno check`.
3. **Verify registration** — `swamp behavior type search --json` (behaviors) or
   `swamp vault status --json` / `swamp datastore status --json`.
4. **Adversarial review** — see
   [Adversarial Review Gate](#adversarial-review-gate) below.
5. **Smoke test** (behaviors) — see
   [references/model/smoke_testing.md](references/model/smoke_testing.md).
6. **Unit tests** — colocate `*_test.ts`; `~/.swamp/deno/deno test` passes.
7. **Version + manifest** — `swamp extension version`,
   `swamp extension fmt manifest.yaml --check`.
8. **Upgrade entry** (if bumping version) — add an `upgrades` entry for the new
   version, even a no-op. Without one, existing instances stay at their old
   `typeVersion` forever. See
   [references/model/upgrades.md](references/model/upgrades.md). `push` warns
   when it detects a version bump without an upgrade entry.
9. **Quality check** (optional) — `swamp extension quality manifest.yaml`.
10. **Publish** — follow the
    [extension-publish guide](../extension-publish/guide.md).

### Adversarial Review Gate

> **`swamp extension push` checks for this.**
>
> `swamp extension push` warns and prompts for confirmation unless a complete,
> content-hash-bound review report exists for the exact code being pushed. The
> prompt is the gate — do not answer it blindly or pass `--yes` to dodge the
> review. Editing any source (or bumping the version) changes the content hash
> and asks for a fresh report.
>
> After authoring or **significantly modifying** extension code, and BEFORE
> running smoke tests or unit tests:
>
> 1. Read [references/adversarial-review.md](references/adversarial-review.md).
>    Execute the **Mandatory Mechanical Verification** checks first — these
>    catch schema/write mismatches that dimensional review misses. Fix any
>    failures before proceeding.
> 2. Review against every applicable dimension.
> 3. Run `swamp extension push manifest.yaml --dry-run`. When no report exists,
>    it prints the exact report path (a content-hash-bound file under the temp
>    directory) and a JSON skeleton listing every applicable dimension.
> 4. Write that skeleton to the printed path, setting each dimension's `verdict`
>    to `pass`, `issue`, or `na` (with a `note` for anything not `pass`). Set
>    `reviewedAt` to the current ISO-8601 timestamp.
> 5. Present the findings to the user, then re-run the push. A missing, stale,
>    or incomplete report (or any `issue` verdict) surfaces as a warning to
>    confirm.

## Key Rules (All Types)

1. **Import**: `import { z } from "npm:zod@4";`. A bare `"zod"` is fine only
   when the `deno.json` imports map resolves it — push writes the map's target
   in its place in the shipped source. In a `package.json` project, a bare
   import of a registry dependency installed in `node_modules/` ships as
   `npm:<name>@<installed version>`. The scorer strips the repo's `deno.json`,
   so any other bare import fails at score time.
2. **Static imports only**: Dynamic `import()` is rejected during push
3. **Pin npm versions**: Always pin — inline, via `deno.json`, or `package.json`
4. **Reserved collectives**: Cannot use `swamp` or `si` in the type
5. **Type pattern**: `@collective/name` (lowercase, alphanumeric, hyphens,
   underscores)

## Discovery & Loading

| Type         | Location                          | Export name                | Bundle cache                   |
| ------------ | --------------------------------- | -------------------------- | ------------------------------ |
| Behavior     | `extensions/behaviors/**/*.ts`    | `export const behavior`    | (bundled inline)               |
| Vault        | `extensions/vaults/**/*.ts`       | `export const vault`       | `.swamp/vault-bundles/`        |
| Datastore    | `extensions/datastores/**/*.ts`   | `export const datastore`   | `.swamp/datastore-bundles/`    |
| Report       | `extensions/reports/*.ts`         | `export const report`      | (bundled inline)               |
| Webhook      | `extensions/webhooks/**/*.ts`     | `export const webhook`     | `.swamp/webhook-bundles/`      |
| Audit sink   | `extensions/auditSinks/**/*.ts`   | `export const auditSink`   | `.swamp/audit-sink-bundles/`   |
| Event source | `extensions/eventSources/**/*.ts` | `export const eventSource` | `.swamp/event-source-bundles/` |

Behaviors also load from `extensions/models/**/*.ts`, and either directory
accepts `export const model` as well as `export const behavior` (see
[Behavior and model spellings](guide.md#behavior-and-model-spellings)). Files
ending in `_test.ts` are excluded. Files without the correct export are silently
skipped. When a file fails to load, swamp emits `swamp-warning:` on stderr.

If an extension doesn't appear after creation, delete stale bundles
(`rm -rf .swamp/<type>-bundles/`) and retry.

To see which npm and JSR packages an extension contains, run
`swamp extension list --packages --json`. Each installed extension gets a
`packages` inventory, and the repository's own extension code a `local` one,
read from the built bundles and sources on disk with no network. An inventory
whose `completeness` is not `complete` (for example `bundle-missing` before the
extension has first loaded) is not the full list. zod is never listed: swamp
supplies its own to every extension.

## Quality Scorecard

Swamp Club scores published extensions against a 12-factor, 16-point rubric
(v5); `swamp extension quality` and the registry score with the same package, so
the local percentage and grade use the registry's formula. Before publish, a
public repository makes `repository-verified` provisional: its points are
pending server verification, count as not earned yet, and the text output (and
`ifProvisionalEarned` in `--json`) names the score they would raise it to. A
private extension in a collective with private source hosting earns it locally,
as the registry does.

Key factors: README in `additionalFiles:`, an SPDX `license:` and a LICENSE file
(optional; one point each), JSDoc coverage ≥80%, a non-blank manifest
`description:`, `repository:` URL on an allowlisted host, dependency trust
(exact pins or a lock, nothing deprecated, vulnerable or unaudited, no URL, git
or local package.json code), and `secret-safe-docs`: README, manifest
description and describe strings keep secrets in a vault
(`${{ vault.get(<vault>, <key>) }}`).

Run `swamp extension quality manifest.yaml --json` for a local self-check; it
measures documentation from the archive's own source, as the registry does.
Dependency trust is evaluated automatically — npm dependencies are audited
against OSV.dev advisories and trust signals (downloads, license, recency,
maintainer count). HIGH/CRITICAL vulnerabilities block push.

See [references/quality/rubric.md](references/quality/rubric.md) for the full
rubric and [references/quality/templates.md](references/quality/templates.md)
for manifest/README skeletons.

## Behavior-Specific

Behaviors have the richest API surface. For behavior-specific guidance:

- **Behavior structure** (fields, resources, files, methods, checks, upgrades):
  detailed in [references/model/api.md](references/model/api.md)
- **Pre-flight checks**:
  [references/model/checks.md](references/model/checks.md)
- **Execute function** (`context.writeResource`, `readResource`,
  `createFileWriter`, `dataRepository`, `extensionFile`):
  [references/model/api.md](references/model/api.md)
- **Cross-behavior reads and calls** (`readModelData`, `queryData`, `runModel`)
  — never shell out to `swamp` from a method:
  [references/model/api.md](references/model/api.md#cross-behavior-access)
- **Restricting a method to certain callers** (`calledBy`):
  [references/model/api.md](references/model/api.md#calledby--see-which-behavior-called-this-method)
- **Recording a person's own decision** (`initiatorChecked`):
  [references/model/api.md](references/model/api.md#initiatorchecked--know-that-serve-signed-in-who-started-this-run)
- **Taking a decision through an app the person linked** (`initiatorLinked`):
  [references/model/api.md](references/model/api.md#initiatorlinked--know-that-a-linked-app-started-this-run-for-a-person)
- **Ownership and cross-instance lookups** (`findResource`): the record of one
  spec under one name, in whichever instances of a type hold it —
  [references/model/api.md](references/model/api.md#findresource--find-one-specs-record-across-instances-of-a-type)
- **Factory behaviors**: multiple outputs from one spec —
  [references/model/scenarios.md](references/model/scenarios.md#scenario-3-factory-behavior-for-discovery)
- **CRUD lifecycle**: create/update/delete/sync patterns —
  [references/model/examples.md](references/model/examples.md#crud-lifecycle-behavior-vpc)
- **Extending existing types**: `export const extension` —
  [references/model/api.md](references/model/api.md)
- **Version upgrades**:
  [references/model/upgrades.md](references/model/upgrades.md)
- **Smoke testing**:
  [references/model/smoke_testing.md](references/model/smoke_testing.md)
- **Typing**: [references/model/typing.md](references/model/typing.md)
- **Bundling skills**: [references/model/skills.md](references/model/skills.md)
- **Examples**: [references/model/examples.md](references/model/examples.md)
- **Scenarios**: [references/model/scenarios.md](references/model/scenarios.md)
- **Troubleshooting**:
  [references/model/troubleshooting.md](references/model/troubleshooting.md)

## Vault-Specific

- **VaultProvider interface** (`get`, `put`, `list`, `getName`):
  [references/vault/api.md](references/vault/api.md)
- **Configuration** in `.swamp.yaml`:
  [references/vault/api.md](references/vault/api.md)
- **Examples**: [references/vault/examples.md](references/vault/examples.md)
- **Testing**: [references/vault/testing.md](references/vault/testing.md)
- **Troubleshooting**:
  [references/vault/troubleshooting.md](references/vault/troubleshooting.md)

Note: `createProvider` takes two args: `(name: string, config)` — the first is
the vault instance name, the second is the parsed config.

## Datastore-Specific

- **DatastoreProvider interface** (`createLock`, `createVerifier`,
  `resolveDatastorePath`, optional `createSyncService`):
  [references/datastore/api.md](references/datastore/api.md)
- **Configuration** in `.swamp.yaml` or `SWAMP_DATASTORE` env var
- **Examples**:
  [references/datastore/examples.md](references/datastore/examples.md)
- **Testing**:
  [references/datastore/testing.md](references/datastore/testing.md)
- **Add v3 support or the control plane** to an existing datastore extension,
  step by step, and which backends can host v3:
  [references/datastore/v3-support.md](references/datastore/v3-support.md)
- **Troubleshooting**:
  [references/datastore/troubleshooting.md](references/datastore/troubleshooting.md)

## Report-Specific

For creating report extensions, see
[references/report/api.md](references/report/api.md).

## Manifest Path Resolution

All extension types support the optional `paths.base` manifest field. The
default is unchanged — omit it and paths resolve relative to the configured
`extensions/<type>/` directory. Set `paths.base: manifest` for
per-extension-subdir layouts. See
[extension-publish references/publishing.md](../extension-publish/references/publishing.md#path-resolution--pathsbase).

## Binaries

Extensions can include executable host helpers (CLI tools, compiled binaries)
via the `binaries` manifest field. Files listed in `binaries` are:

- **Exempt from the file-extension allowlist** — unlike `additionalFiles` (which
  only allows `.ts`, `.json`, `.md`, `.yaml`, `.yml`, `.txt`), binaries can have
  any extension or no extension at all.
- **Mode-bit preserved** — executable permissions survive the publish/pull cycle
  on POSIX systems.
- **Warned at pull time** — `swamp extension pull` alerts users to inspect
  binaries before use.
- **Shipped to remote workers** — a step placed on a worker gets them beside
  `additionalFiles`, executable, so `context.extensionFile()` resolves them
  there too. Only regular files inside the extension ship; a symlinked entry is
  left on the orchestrator.

```yaml
# manifest.yaml
binaries:
  - bin/my-helper
  - bin/another-tool
```

Paths resolve the same way as `additionalFiles` (relative to the manifest
directory, or following `paths.base`). Use `binaries` for executables and
`additionalFiles` for non-code text files (README, LICENSE, config templates).
Each entry in either field names one file: a directory is rejected, so list its
files individually.

## CalVer Versioning

Use `swamp extension version --manifest manifest.yaml --json` to get the correct
next version. See
[publishing reference](../extension-publish/references/publishing.md#calver-versioning).

## Related Guides

| Need                       | Guide                                              |
| -------------------------- | -------------------------------------------------- |
| Use existing behaviors     | [behavior](../behavior/guide.md)                   |
| Use existing vaults        | [vault](../vault/guide.md)                         |
| Create/run workflows       | [workflow](../workflow/guide.md)                   |
| Manage behavior data       | [data](../data/guide.md)                           |
| Repository setup           | [repo](../repo/guide.md)                           |
| Run/configure reports      | [report](../report/guide.md)                       |
| Publish extensions         | [extension-publish](../extension-publish/guide.md) |
| Debug runtime errors       | [troubleshooting](../troubleshooting/guide.md)     |
| Understand swamp internals | [troubleshooting](../troubleshooting/guide.md)     |
