# Extension Behavior API Reference

Detailed API documentation for extension behavior development.

## Table of Contents

- [Resource & File Specs](#resource--file-specs)
- [Reading Bundled Assets](#reading-bundled-assets)
- [writeResource API](#writeresource-api)
- [deleteResource API](#deleteresource-api)
- [createFileWriter API](#createfilewriter-api)
- [DataWriter Methods](#datawriter-methods)
- [DataHandle Structure](#datahandle-structure)
- [Reading Stored Data](#reading-stored-data)
- [Cross-Behavior Access](#cross-behavior-access)
- [Lifetime Values](#lifetime-values)
- [Standard Tags](#standard-tags)
- [Error Handling](#error-handling)
- [Custom CEL Evaluation](#custom-cel-evaluation)
- [Logging API](#logging-api)

---

## Resource & File Specs

Behaviors declare their data outputs using `resources` and/or `files` on the
behavior export.

### Resource Specs

Resources are structured JSON data validated against a Zod schema:

```typescript
resources: {
  "state": {
    description: "Deployment state",
    schema: z.object({
      status: z.string(),
      endpoint: z.string().url(),
    }),
    lifetime: "infinite",
    garbageCollection: 10,
  },
},
```

**Spec naming:** Resource spec keys must not contain hyphens (`-`). Use
camelCase or single words (e.g., `igw` not `internet-gateway`).

**Sensitive fields:** Mark fields containing secrets with
`z.meta({ sensitive: true })`. Values are stored in a vault and replaced with
vault references before persistence:

```typescript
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

Set `sensitiveOutput: true` on the spec to treat all fields as sensitive. Set
`vaultName` on the spec to override which vault stores the values. Fields marked
inside arrays, records and unions are stored too, one vault key per element.

**Schema requirement:** If your resource will be referenced by other behaviors
via CEL expressions, declare the referenced properties explicitly in the Zod
schema:

```typescript
// Wrong — expression validator can't resolve attributes.VpcId
schema: z.object({}).passthrough(),

// Correct — VpcId is declared so expressions can reference it
schema: z.object({ VpcId: z.string() }).passthrough();
```

### File Specs

Files are binary or text content (including logs):

```typescript
files: {
  "log": {
    description: "Execution log",
    contentType: "text/plain",
    lifetime: "7d",
    garbageCollection: 5,
    streaming: true,
  },
},
```

**Hiding from the run summary:** Set `display: false` on a resource or file spec
to leave its records out of the "Data produced" box after `swamp behavior run`
and `swamp workflow run`. The data is still written, returned as a handle, and
listed by `data list` and every `--json` output; swamp tags each record
`_swamp.display: hidden`.

---

## Reading Bundled Assets

Behaviors shipped via an extension manifest can declare runtime assets in
`additionalFiles`. These paths resolve relative to the manifest's own directory
in both modes — no migration needed for existing manifests (default mode is
unchanged):

```yaml
# manifest.yaml
additionalFiles:
  - prompts/review.md
  - templates/summary.txt
```

Read them at runtime via `ctx.extensionFile()`:

```ts
execute: async (
  _args: Record<string, never>,
  ctx: { extensionFile: (path: string) => string },
) => {
  const promptPath = ctx.extensionFile("prompts/review.md");
  const prompt = await Deno.readTextFile(promptPath);
  // ...
},
```

Do **not** hardcode `.swamp/pulled-extensions/<name>/files/...` — that layout
only exists for pulled extensions. Source-loaded extensions
(`swamp extension source add`) resolve the same relative path against the
manifest directory, which `ctx.extensionFile()` handles for you. Hardcoded paths
pass smoke tests in source mode but break when consumers pull the extension.

---

## writeResource API

Write structured JSON data:
`context.writeResource(specName, instanceName, data, overrides?)`.

**Parameters:**

| Parameter      | Description                                                     |
| -------------- | --------------------------------------------------------------- |
| `specName`     | Must match a key in the behavior's `resources`                  |
| `instanceName` | The instance name (must be unique across all specs — see below) |
| `data`         | JSON data to write (validated against the resource's Zod schema |
| `overrides`    | Optional overrides (see below)                                  |

Data is validated against the resource's Zod schema (warns on mismatch, doesn't
throw). The `instanceName` you pass here is used in CEL:
`model.<defName>.resource.<specName>.<instanceName>.attributes.<field>`.

**Instance names across specs:** Data is stored by instance name, so two specs
that write one name (e.g. `writeResource("summary", "bixu", ...)` and
`writeResource("repo", "bixu", ...)`) share one version history:

- Within one method execution the second write is refused.
- In a later execution it is written, with a `data_spec_change_warning` in the
  run output on every such write.
- A read by name (`data.latest`, `swamp data get`, `swamp data list`) returns
  the newest version of any spec, here `repo`.
- A read by spec (`specName == "summary"` in a query, `readModelData` or
  `queryData` with a spec, `data.findBySpec`,
  `model.<def>.resource.summary.bixu`) returns the newest `summary` version.
- Retention still counts versions per name, so later writes of one spec can
  remove another spec's only version. Deleting the name ends every spec's
  history.

Give each spec its own instance names to avoid all of this.

**Portable instance names:** Because instance names become directory names, keep
them valid on Windows too: no `< > : " | ? *` or control characters, no reserved
device name (`CON`, `NUL`, `COM1`, …), and no trailing dot or space. Swamp warns
about such a name on Linux and macOS and refuses one with a forbidden character
on Windows. Join parts with `-`, not `:` (e.g. `owner-repo-branches`).

```typescript
// Avoid — "bixu" holds both specs' versions
await context.writeResource("summary", "bixu", summaryData);
await context.writeResource("repo", "bixu", repoData); // refused in one run; warns in a later one

// Correct — a prefix gives each spec its own names
await context.writeResource("summary", `summary-${user}`, summaryData);
await context.writeResource("repo", `repo-${repo}`, repoData);
```

**ResourceWriteOverrides** (optional):

| Field               | Description                                    |
| ------------------- | ---------------------------------------------- |
| `lifetime`          | Override lifetime (default from spec)          |
| `garbageCollection` | Override version retention (default from spec) |
| `tags`              | Additional tags                                |
| `lifecycle`         | `"deleted"`: the resource is gone (see below)  |

**Deleting one of several resources.** After a `delete` method succeeds, swamp
marks every resource of the definition as deleted. When the definition can hold
several, for example because `list` stores each item, say which one is gone:

```typescript
await context.writeResource("state", server.id, finalState, {
  lifecycle: "deleted",
});
```

- Swamp then marks nothing else, so mark every record of that item, including
  one stored under another name and side records such as a credential.
- Leave the option out when you cannot tell which records are the item's: a
  record you miss stays `active`.
- Mark a record only after the provider confirms the item is gone, or that it
  never existed.
- Swamp keeps the record's last known fields under the ones you write, except
  secrets, and adds `deletedByMethod`, and `deletedAt` unless you set it.
- The option works in a method of any kind, for example a `sync` that finds the
  item gone. Older swamp versions ignore it.

**Example:**

```typescript
// Single-instance resource (use descriptive instance name)
const handle = await context.writeResource("state", "current", {
  status: "active",
  updatedAt: new Date().toISOString(),
});

// Factory behavior (use dynamic instance names)
for (const item of items) {
  await context.writeResource("item", item.id, item);
}
```

---

## deleteResource API

Delete a previously stored resource by instance name:
`context.deleteResource(instanceName)`.

**Signature:**

```typescript
deleteResource(instanceName: string): Promise<void>
```

Removes all versions of the named resource. Use this to clean up stale data when
a target recovers or a reconciliation loop detects orphaned entries.

**Example — reconciliation cleanup:**

```typescript
const existing = await context.readResource!("target-status");
if (existing && existing.state === "recovered") {
  await context.deleteResource!("error-details");
}
```

**Notes:**

- Not available in pre-flight checks (same restriction as `writeResource`)
- No-op if the named resource does not exist
- For lower-level control (e.g., deleting a specific version), use
  `context.dataRepository.delete(context.modelType, context.modelId, name, version?)`
  directly

---

## createFileWriter API

Create a file writer:
`context.createFileWriter(specName, instanceName, overrides?)`.

**Parameters:**

| Parameter      | Description                                |
| -------------- | ------------------------------------------ |
| `specName`     | Must match a key in the behavior's `files` |
| `instanceName` | The instance name (any non-empty string)   |
| `overrides`    | Optional overrides (see below)             |

Returns a `DataWriter` for binary/streaming content. The `instanceName` you pass
here is the data name in CEL: `data.latest("<defName>", "<instanceName>").path`
gives the stored file's local path.

**FileWriterOverrides** (optional):

| Field               | Description                                    |
| ------------------- | ---------------------------------------------- |
| `contentType`       | Override MIME type (default from spec)         |
| `lifetime`          | Override lifetime (default from spec)          |
| `garbageCollection` | Override version retention (default from spec) |
| `streaming`         | True for line-oriented streaming               |
| `tags`              | Additional tags                                |

**Values marked sensitive** are stored as `***` in a file, as in a resource, and
the run warns about it. Do not write such a value to a file. If a later step
must read it there, for example in a generated config file, set
`maskSecrets: false` on that file's spec. The value is then stored in clear, and
the run warns about that instead. Files that are not UTF-8 text are not masked.

---

## DataWriter Methods

| Method                      | Description                                      |
| --------------------------- | ------------------------------------------------ |
| `writeAll(content)`         | Write complete binary content (`Uint8Array`)     |
| `writeText(text)`           | Write text content (encoded as UTF-8)            |
| `writeLine(line)`           | Append a single line (for streaming/incremental) |
| `writeStream(stream, opts)` | Pipe a `ReadableStream<Uint8Array>`              |
| `getFilePath()`             | Get the file path for direct I/O                 |
| `finalize()`                | Finalize after using `writeLine`/`getFilePath`   |

**Example:**

```typescript
// Write text file
const logWriter = context.createFileWriter("log", "execution");
const handle = await logWriter.writeText(JSON.stringify({
  timestamp: new Date().toISOString(),
  message: "Operation completed",
}));

// Streaming log (line by line)
const streamWriter = context.createFileWriter("log", "stream", {
  streaming: true,
});
await streamWriter.writeLine("Starting process...");
await streamWriter.writeLine("Step 1 complete");
await streamWriter.writeLine("Done");
const handle = await streamWriter.finalize();
```

---

## DataHandle Structure

Returned by `writeResource` and writer methods:

| Field        | Description                                                  |
| ------------ | ------------------------------------------------------------ |
| `name`       | Data artifact name                                           |
| `specName`   | The declared spec name                                       |
| `kind`       | `"resource"` or `"file"`                                     |
| `dataId`     | Unique ID for this data                                      |
| `version`    | Version number of this write                                 |
| `size`       | Size of the written content in bytes                         |
| `tags`       | Tags from the writer options                                 |
| `metadata`   | Metadata for the data artifact (see below)                   |
| `attributes` | Top-level resource attributes (resource kind only, optional) |

`attributes` is absent once a run's written resources pass 16 MiB of stored
JSON; the data is still written. Read content through
`context.dataRepository.getContent` rather than relying on `attributes` in a
method or report that may write or read many resources. The `--json` result of a
method run or workflow run applies its own 16 MiB budget and marks artifacts
past it `attributesOmitted: true`. A workflow-scope report's `step.dataHandles`
share one 16 MiB budget across the whole workflow run, so read their content
through `getContent` too.

**`metadata` sub-fields:**

| Field               | Type                      | Description                                              |
| ------------------- | ------------------------- | -------------------------------------------------------- |
| `contentType`       | `string`                  | MIME type (e.g. `"application/json"`)                    |
| `lifetime`          | `Lifetime`                | TTL from the spec (e.g. `"7d"`, `"infinite"`)            |
| `garbageCollection` | `GarbageCollectionPolicy` | Version retention count or duration                      |
| `streaming`         | `boolean`                 | Whether the data was written as streaming                |
| `tags`              | `Record<string, string>`  | Tags (e.g. `type`, `specName`, `modelName`)              |
| `ownerDefinition`   | `OwnerDefinition`         | Owner type and ref (model-method, workflow-step, manual) |
| `lifecycle`         | `"active" \| "deleted"`   | Current lifecycle state                                  |
| `renamedTo`         | `string?`                 | New name if the data was renamed                         |

**UserMethodResult:**

The execute function returns `{ dataHandles?: DataHandle[] }`. A method that
produces no data may return nothing or `{}`; when typing against
`@swamp-club/swamp-testing`, return `{}`.

---

## Reading Stored Data

Delete and update methods need to read back previously stored resource data
(e.g., to get a resource ID for cleanup). Use `context.readResource()`:

```typescript
// Define a type alias from your resource schema for type-safe access:
type VpcData = z.infer<typeof VpcSchema>;
const data = await context.readResource!("vpc") as VpcData | null;
if (!data) {
  throw new Error("No data found - nothing to delete");
}
// data is now typed — access properties without `as any`
data.VpcId; // ← type-safe
```

**Signature:**

```typescript
readResource(
  instanceName: string,  // instance name used when writing
  version?: number,      // optional specific version (defaults to latest)
): Promise<Record<string, unknown> | null>
```

- Returns the parsed JSON object, or `null` if no data exists
- Vault reference expressions are automatically resolved when a vault service is
  available
- Cast the result using `z.infer<typeof YourSchema>` to get type-safe access
  (the data was already validated against the schema on write)
- If a sensitive field's vault key no longer exists (the secret was deleted, or
  the vault config now points at a different vault), it rejects with an error
  whose `code` is `"secret_not_found"`. Any other vault failure rejects with a
  different error. Check with `isSecretNotFoundError` from
  `jsr:@swamp-club/swamp-testing`, or by comparing `err.code`, never with
  `instanceof`: each bundle has its own copy of the class.

```typescript
import { isSecretNotFoundError } from "jsr:@swamp-club/swamp-testing";

let session: Session | null;
try {
  session = await context.readResource!("session") as Session | null;
} catch (err) {
  if (!isSecretNotFoundError(err)) throw err; // broken vault: fail, don't retry
  session = null; // the cached secret is gone: recreate it
}
```

To test that branch, give the test context a `readResource` that throws
`new SecretNotFoundError("my-vault", "key")` from the same package.

**Low-level alternative for binary data:**

For non-JSON content (binary files, raw bytes), use `context.dataRepository`
directly:

```typescript
const content = await context.dataRepository.getContent(
  context.modelType,
  context.modelId,
  "<instanceName>",
);
// Returns Uint8Array | null
```

**Key dataRepository methods for behavior authors:**

| Method                                      | Returns              | Description                               |
| ------------------------------------------- | -------------------- | ----------------------------------------- |
| `getContent(type, modelId, dataName, ver?)` | `Uint8Array \| null` | Get raw content bytes                     |
| `findByName(type, modelId, dataName, ver?)` | `Data \| null`       | Get data metadata (tags, version, etc)    |
| `findAllForModel(type, modelId)`            | `Data[]`             | List all data for this behavior instance  |
| `delete(type, modelId, dataName, version?)` | `void`               | Delete data (all versions if unspecified) |

---

## Cross-Behavior Access

To read or call **another** behavior from a method, use these context APIs.
Never shell out to the `swamp` CLI from a method — every subprocess reloads the
extensions and syncs the datastore, which can take tens of seconds per call.

### readModelData — read another behavior's data by name

```typescript
const records = await context.readModelData!("my-vpc", "state");
const vpc = records[0]?.attributes as { VpcId: string } | undefined;
```

- Signature: `(modelName: string, specName?: string) => Promise<DataRecord[]>`
- Returns the **latest** version of each matching data item; an empty array when
  the behavior has no data or does not exist.
- Includes data written before the behavior instance was renamed: the read
  matches the behavior's current definition as well as the name recorded on each
  item.
- Each `DataRecord` carries the parsed JSON in `attributes`, plus `name`,
  `version`, `specName`, `modelId`, `modelType` and `tags`.

### queryData — CEL query across all behaviors

```typescript
const subnets = await context.queryData!(
  'modelType == "@myorg/subnet" && attributes.vpcId == "vpc-123"',
);
```

- Signature:
  `(predicate: string, select?: string) => Promise<DataRecord[] | unknown[]>`
- Same predicate language as `swamp data query` (see
  [data reference](../../../data/reference.md#query-data)). Latest versions
  only, unless the predicate mentions `version` or `isLatest`; with
  `specName == "<spec>"` each name's newest version of that spec.
- A predicate on `modelType` and `name` should also say `specName == "<spec>"`:
  without it, a second spec of the type writing the same name leaks into the
  result, and `swamp extension quality` warns (`unscoped-data-query`).
- Without `select` it returns `DataRecord[]`; with `select` it returns the
  projected values.

For "the record named X of spec S, in whichever instance of type T holds it",
use `findResource` instead of writing that predicate by hand.

### findResource — find one spec's record across instances of a type

```typescript
const { records, invalid } = await context.findResource!({
  modelType: "@myorg/workers",
  spec: "run",
  name: runId,
});
if (invalid.length > 0) {
  context.logger.warning("Skipped {count} invalid run records", {
    count: invalid.length,
  });
}
if (records.length > 1) throw new Error(`Duplicate run ${runId}`);
const run = records[0]?.attributes;
```

Use it for ownership checks and cross-instance lookups. `spec` is required, so
another spec written later under the same name never matches.

- Signature:
  `(query: { modelType: string; spec: string; name: string }) => Promise<{ records: FoundResource[]; invalid: InvalidResource[] }>`
- Returns the **latest** version of each matching item, one per instance. Two
  entries in `records` mean a real duplicate.
- Only live resources match: an instance whose resource a `delete` method
  removed is left out. A renamed name is followed to its new one, as `queryData`
  does, and the record's `name` is the new name.
- Each `FoundResource` has `modelName`, `modelId`, `modelType`, `namespace`,
  `name`, `version` and `attributes`. Results come from every namespace of a
  shared datastore, like `queryData`, so compare `namespace` when that matters.
- When `modelType` is your own behavior's type, each record is checked against
  the spec's schema. A record that fails is listed in `invalid` with a `reason`
  and masked `issues`, never in `records`. Stored data never makes the call
  throw. Naming a spec your own type does not declare is an error.
- Sensitive fields come back as stored vault references, unresolved, and pass
  the schema check.
- A resource written with a vary dimension is stored as `<name>-<suffix>`, so
  look it up by that full name.
- The lookup's query must fit in 4096 characters, the limit serve applies to
  queries from workers.
- All matches load at once; the spec and name usually keep that to a few
  records.

### runModel — call another behavior's method

```typescript
// Existing definition, by name
const result = await context.runModel!({
  definition: "my-vpc",
  method: "read",
});

// Direct type execution — auto-creates the definition if missing
const created = await context.runModel!({
  modelType: "@myorg/vpc",
  name: "my-new-vpc",
  method: "create",
  arguments: { cidrBlock: "10.0.0.0/16" },
});

// Check every result — runModel reports failure in the value, it does not throw
for (const r of [result, created]) {
  if (!r.ok) throw new Error(r.error.message);
}
// result.resources: DataHandle[] written by the target
```

- Returns `{ ok: true, resources: DataHandle[] }` or
  `{ ok: false, error: { message, stack? } }`. It does not throw — check `ok`.
- `arguments` is split between the target's global and method arguments by their
  schemas (method arguments win on ambiguous keys; unknown keys fail). Values
  apply to this call only and are passed literally, never evaluated: a global
  argument holding `${{ ... }}` swamp could evaluate (`vault.get`, `self.*`,
  `data.*`, ...), at any depth, returns `{ ok: false }`; so does `${{ }}` text
  that does not parse. Resolve values in your own method instead. Another
  system's text (`${{ github.sha }}`) passes.
- A `modelType` + `name` call that creates the definition saves its global
  arguments with each `${{ ... }}` wrapped in `literal()`, so later runs of that
  definition receive the same text, never an evaluated value. Any `${{ ... }}`
  in a `sensitive` global argument returns `{ ok: false }` there instead.
- `definitionTags: { key: "value" }` on a `modelType` + `name` call tags the
  definition when the call creates it. An existing one keeps its tags, with a
  warning.
- The target definition's own `${{ ... }}` expressions (`vault.get`, `self.*`,
  CEL) resolve as in a standalone run, within the caller's vault scope (a
  workflow's `vaults` list still applies); if that run would fail, the call
  returns `{ ok: false }`.
- The target's data belongs to the target definition, not the caller. The
  caller's vault secrets do not propagate.
- A nested run that starts saves an output record for the target
  (`swamp behavior output get <target>`) with `triggeredBy: "model"` and a
  `parentOutputId` naming the caller's record. It and the target's data carry
  the caller's workflow run and step; a call refused before it runs saves none.
- The calling method finishes only after every `runModel` call it started has
  ended, awaited or not, so an unawaited call never outlives its caller.
- **Other extensions:** any installed behavior type can be called, from any
  extension. List the target's extension under `dependencies` in your
  `manifest.yaml` so pulling yours installs it; a type that is not installed
  returns `{ ok: false }`.
- **Limits:** 10 nested levels, 100 `runModel` calls per top-level execution,
  and cycles are rejected.
- **Locking:** the call takes the target behavior's lock first, so it waits for
  any other run on that behavior, and the target's writes are pushed before the
  call returns. A call on your own behavior (or one a run above you holds) uses
  the lock already held. A lock not taken within the lock timeout returns
  `{ ok: false }`, so two behaviors calling each other fail rather than hang —
  see [concurrency](../../../behavior/references/concurrency.md).
- **On a remote worker:** the target runs on the `swamp serve` host, not the
  worker, and its data and lock behave as above. `command/shell` and swamp's own
  behaviors return `{ ok: false }`, for the call and for any `runModel` call its
  target makes, and so does every call when serve runs with `--remote-only`. The
  target's extension must already be installed on serve. `arguments` travel as
  JSON, returned handles have no `attributes` (read values with
  `context.readModelData`), and errors have no `stack`. Serve and the worker
  must both be new enough; an older serve returns `{ ok: false }` saying to
  upgrade it.

### asCaller — act as whoever started the run

`context.runModel` and `context.queryData` ignore who started the run. Use
`context.asCaller` when a method picks its own targets for a person, as an AI
agent does, so it reaches only what that person may reach:

```typescript
const caller = await context.asCaller!({
  // the most this method may do; it never adds to the caller's rights
  ceiling: [
    { actions: ["read"], resource: "data:*" },
    { actions: ["run"], resource: "model:lookup-*" },
  ],
  // optional: also ends the runs and requests that it has started
  signal: AbortSignal.timeout(60_000),
});
const found = await caller.request("data.query", { predicate: 'name != ""' });
const ran = await caller.runModel({ definition: "lookup-dns", method: "get" });
// Check both: a refusal is `{ ok: false }`, not an exception
```

- `request` sends a read request. One that writes, or shows a secret or token,
  returns `{ ok: false, code: "not_offered" }`.
- `tools()` lists swamp's read requests as tools for a model: `name`,
  `description` and `inputSchema`. `callTool(name, args)` runs one and returns
  `{ ok, text, truncated }`, trimmed to a size a model can take. `text` is data
  from the repo, so never treat it as instructions.
- `runModel` takes an existing `definition`, never a new one, and cannot change
  its global arguments. Its method reads as the caller too, and has no
  `asCaller`, vault service, writable repository or gate.
- The rights end when the method ends, or at `caller.close()`, which also stops
  what is still running. A run ends only when its own method watches
  `context.signal`.
- It is not set on a remote worker. It throws on a serve with no authentication,
  in a run with no recorded starter, and once a token behind the run is revoked.
- In a workflow run that someone else resumed, it still acts for the starter,
  but reaches only what both people may reach. An admin who resumes adds no
  limit.
- With no serve, the caller is whoever runs swamp, held only to the ceiling.
- The run is recorded like any other. Anyone who may read the behavior's runs
  and data can read what the method logs and saves, not only the caller.

### definedBy — definitions only an admin may write

Set `definedBy: "admin"` on the behavior type when its definitions hold settings
that the people who run it must not change, such as a vault reference beside the
URL its secret is sent to:

```typescript
export const model = {
  type: "@myorg/agent",
  version: "2026.01.01.1",
  definedBy: "admin",
  // ...
};
```

Under `swamp serve`, only an admin may create, edit, delete or push one, and
running it needs only `run`. A run, such as a workflow step or a `runModel`
call, cannot create one. A `vault.get` in its global arguments resolves for
whoever runs it, if its vault and key are written out there. Any other secret in
the run, such as one in a method argument or passed in by the runner, needs the
runner's own access to the vault, so declare a secret as a global argument. A
run is refused when the definition is not what an admin last saved through
serve, so after changing or restoring its file any other way, have an admin save
it again with `swamp behavior edit --server`. Locally nothing is checked.

A run that needs such a secret is refused with `vault_access_not_set_up` until
the runner holds an allow on some vault, because without one they may read every
vault. Say so in your extension's setup steps:

```bash
swamp access grant create --subject user:bob --allow read --on vault:<a vault bob needs>
```

Never grant them the vault that holds the definition's own secret.

### calledBy — see which behavior called this method

Swamp sets `context.calledBy` when another behavior's `runModel` started this
run. Use it for a method that only certain behaviors may run:

```typescript
const LEDGERS = ["@myorg/findings", "@myorg/approval"];

const note = {
  description: "Write a gate note",
  arguments: NoteArgsSchema,
  execute: async (args, context) => {
    const caller = context.calledBy;
    if (!caller || !LEDGERS.includes(caller.modelType)) {
      throw new Error("note is written only by the ledger behaviors");
    }
    // ...
  },
};
```

- Shape:
  `{ kind: "behavior"; modelType: string; modelName: string; method: string }`,
  read-only. `modelType` is normalized: lowercase, with `/` separators.
- It is `undefined` when a person, a workflow step, a trigger or a timer started
  the run, and on swamp versions without this field, so a check like the one
  above refuses those runs.
- It names the immediate caller. When A calls B and B calls C, C sees B. A
  behavior that calls its own method sees itself.
- Arguments, global arguments, tags and `runModel` options cannot set it.
- **Refuse in the method body, not in a pre-flight check:** `--skip-checks`
  skips checks, and `swamp behavior validate` runs them with no caller, so a
  check that requires one fails there.
- **Any instance of a type passes a `modelType` check.** When the caller's own
  global arguments hold the rules (a threshold, a reviewer list), someone can
  create a laxer instance, so compare `modelName` too.
- Another extension can add methods to a type. Compare `method` as well when
  only some of the caller's methods may call.
- It guards against direct runs, not against installed extension code, which
  swamp trusts.

In a unit test, pass `calledBy` to `createModelTestContext`.

### initiatorChecked — know that serve signed in who started this run

`context.initiatedBy` names who started a run, but in a local run that is the
CLI's own word. Swamp sets `context.initiatorChecked` only when `swamp serve`
accepted a token of that user's own, one that no app or agent acts through, and
the request with it started exactly this run. Use it for a method that records a
person's own decision, such as an approval:

```typescript
execute: async (args, context) => {
  if (!context.initiatorChecked || context.calledBy) {
    throw new Error(
      "answer must be started by the person who answers: run it with --server, as a run of its own",
    );
  }
  const person = context.initiatedBy; // "user:ann"
  // ...
},
```

- Shape: `{ client: string }`, read-only. `client` says how the token was
  issued: `direct:cli` and `direct:dashboard` when the person signed in,
  `direct:token` when somebody minted it, and `direct:` for an old token that
  does not say.
- **It proves the token, not the person.** Whoever may mint tokens can mint one
  for any user, and a script or an app that is given a person's token looks like
  that person. Refuse `direct:token` and `direct:` when only a real sign-in may
  count; on a serve where everybody uses minted tokens, that refuses everybody.
- Present in a method the user runs with `--server`, and in the top-level steps
  of a workflow they run with it.
- `undefined` everywhere else: a local run, also when signed in; a serve without
  authentication; a trigger or timer; what a method starts with `runModel` or
  `asCaller`; a nested workflow; a method on a worker; `--last-evaluated`; and a
  run started over MCP, by an agent, by an integration or by a swamp app, even
  when a person clicked.
- **A run that waited or was interrupted loses it for good**, because a resume
  runs the workflow as it is by then. Make the step the first of its own
  workflow, not one after a `manual_approval` gate or a signal wait.
- It says who started the run, not who chose its arguments: a saved workflow can
  fill them in. Take what is being approved from an input the person sends.
- It is checked once, when the run starts. A `swamp` command that a running
  method starts goes without it only while that run holds a lock.
- It guards against how a run was started, not against installed extension code
  or data somebody else wrote.
- On swamp versions without it, it is `undefined`, so a check like the one above
  refuses there.

In a unit test, pass `initiatorChecked` to `createModelTestContext`.

### initiatorLinked — know that a linked app started this run for a person

A person can link an app to `swamp serve`, such as a chat bot, and the app then
acts as them. Swamp sets `context.initiatorLinked` when such an app started
exactly this run and the person's link stood. `context.initiatedBy` is that
person. `initiatorChecked` stays `undefined`: a run never has both.

```typescript
execute: async (args, context) => {
  const { initiatorChecked, initiatorLinked } = context;
  const viaApp = initiatorLinked && args.acceptedApps.includes(
    initiatorLinked.app,
  );
  if (context.calledBy || !(initiatorChecked || viaApp)) {
    throw new Error("answer must come from the person, or an accepted app");
  }
  // ...
},
```

- Shape: `{ app: string, link: string, consentedAt: string }`, read-only. `app`
  is the integration's ID, `link` the delegation's ID, which
  `swamp access delegation show` takes, and `consentedAt` when the person last
  agreed.
- **It proves that the person linked the app, not that they clicked.** Whoever
  takes over the app can act for everybody who linked it. So accept only apps
  your user names, and never let one app stand in for several people unless they
  chose that.
- **It is not a kind of `initiatorChecked`.** Decide on it separately, and
  record which app it was.
- An app can start a workflow that starts yours, and yours then sees neither
  field. So refusing a run that has `initiatorLinked` does not keep an app out:
  ask for `initiatorChecked` where only a person may act.
- `undefined` for an AI app that signed in over MCP, an agent, a swamp app, an
  ended or suspended link, and wherever `initiatorChecked` is lost: a resumed
  run, a nested workflow, `runModel`, `asCaller`, a worker and
  `--last-evaluated`.
- It is checked once, when the run starts. Ending the link during the run does
  not take it away.
- On swamp versions without it, it is `undefined`.

In a unit test, pass `initiatorLinked` to `createModelTestContext`.

### definitionRepository — check whether a behavior exists

The data reads above see only what a behavior has written, so they cannot find
one that has never run. `context.definitionRepository` reads the definition
itself:

```typescript
// Known type: is there a @myorg/helper named "nightly"?
const helper = await context.definitionRepository.findByName(
  "@myorg/helper",
  "nightly",
);

// Any type: does any behavior hold this name?
const holder = await context.definitionRepository.findByNameGlobal("nightly");
if (holder && holder.type.normalized !== "@myorg/helper") {
  throw new Error(`"nightly" is a ${holder.type.normalized}`);
}
```

| Method                   | Returns                        | Local | Remote worker |
| ------------------------ | ------------------------------ | ----- | ------------- |
| `findByName(type, name)` | `Definition \| null`           | Yes   | Yes           |
| `findById(type, id)`     | `Definition \| null`           | Yes   | Yes           |
| `findByNameGlobal(name)` | `{ definition, type } \| null` | Yes   | Yes           |
| `findAll(type)`          | `Definition[]`                 | Yes   | No — throws   |

- When you know the type, use `findByName`. `findByNameGlobal` returns the first
  match of any type, so check `type.normalized`.
- `type` is a string or `context.modelType`.
- A `Definition` has `id`, `name`, `type`, `version`, `tags` and
  `globalArguments`. Expressions in `globalArguments` are as written, not
  evaluated.
- Read only. Create a behavior with `runModel` or the `swamp behavior` commands,
  never through `save` or `delete`, which also throw on a remote worker.
- On a remote worker, access-control and infrastructure behaviors read as not
  found.
- A run serve starts on each of its own nodes (`context.serve` is set) refuses
  every call.
- `findAll` leaves out behaviors swamp auto-created (direct type execution,
  `runModel`); the other three find them.
- Before the release that added this section, a type string throws, so pass
  `context.modelType`. A serve older than it answers a worker's `findById` with
  `null` and sends definitions without `tags` or `globalArguments`.

### Where each API is available

| API                    | Local method | Remote worker                                                    | Checks       |
| ---------------------- | ------------ | ---------------------------------------------------------------- | ------------ |
| `readModelData`        | Yes          | Yes                                                              | No           |
| `queryData`            | Yes          | Yes — no `select`; errors if it matches access or worker records | No           |
| `findResource`         | Yes          | Yes                                                              | No           |
| `definitionRepository` | Yes          | Lookups only, no `findAll`                                       | Yes          |
| `runModel`             | Yes          | Yes — runs on serve; some targets refused (above)                | No           |
| `asCaller`             | Yes          | No — always `undefined`                                          | No           |
| `calledBy`             | Yes          | No — always `undefined`                                          | During a run |
| `initiatorChecked`     | Under serve  | No — always `undefined`                                          | During a run |
| `initiatorLinked`      | Under serve  | No — always `undefined`                                          | During a run |

To run the target itself on a worker, make it a placed `model_method` step in a
workflow instead of calling `runModel` (see
[remote execution](../../../workflow/references/remote-execution.md#placing-steps-on-workers)).

---

## Lifetime Values

| Value       | Behavior                                     |
| ----------- | -------------------------------------------- |
| `ephemeral` | Deleted after method/workflow completes      |
| `job`       | Persists while creating job runs             |
| `workflow`  | Persists while creating workflow runs        |
| Duration    | Expires after time (e.g., `1h`, `7d`, `1mo`) |
| `infinite`  | Never expires (default)                      |

---

## Standard Tags

Tags are auto-applied based on the spec kind:

| Tag                  | Applied to | Description                              |
| -------------------- | ---------- | ---------------------------------------- |
| `type: "resource"`   | resources  | Auto-added to all resource data outputs  |
| `type: "file"`       | files      | Auto-added to all file data outputs      |
| `specName: "<name>"` | both       | Auto-added with the output spec key name |

---

## Error Handling

Behaviors should throw when execution fails. Throw **before** writing data —
failed executions should not persist incorrect or misleading data.

**Pattern: check for failure first, only write data on success.**

```typescript
execute: async (
  args: z.infer<typeof RequestArgsSchema>,
  context: {
    writeResource: (
      specName: string,
      name: string,
      data: Record<string, unknown>,
    ) => Promise<{ name: string }>;
  },
) => {
  const result = await callExternalApi(args);

  // Throw BEFORE writing data — don't persist failure data
  if (result.status >= 400) {
    throw new Error(`API request failed with status ${result.status}`);
  }

  const handle = await context.writeResource("result", "main", {
    statusCode: result.status,
    response: result.body,
    timestamp: new Date().toISOString(),
  });

  return { dataHandles: [handle] };
},
```

**Workflow integration:** When a behavior method throws, the workflow engine
automatically marks the step as failed. Use `allowFailure: true` on a workflow
step to catch exceptions and allow continued execution of subsequent steps.

---

## Custom CEL Evaluation

Behavior methods can evaluate Google CEL expressions against data the behavior
already holds — useful for selector predicates over a fleet, filter expressions
over a list of records, or any user-supplied predicate.
`ctx.createCelEnvironment()` returns a fresh, isolated `cel-js` `Environment`
seeded with swamp's baseline arithmetic-overload registrations.

### Basic usage

```typescript
execute: async (
  args: z.infer<typeof SelectorArgsSchema>,
  ctx: {
    globalArgs: GlobalArgs;
    createCelEnvironment: () => Environment;
  },
) => {
  const env = ctx.createCelEnvironment();

  // Compile once, evaluate many.
  const predicate = env.parse(args.selector);

  const matched = ctx.globalArgs.hosts.filter((h) =>
    predicate({ name: h.name, region: h.region, tags: h.tags }) === true
  );

  // ... write resource with matched ...
},
```

The example above takes a selector like
`tags.role == "web" && region.startsWith("us-")` and applies it to each host in
the fleet. `unlistedVariablesAreDyn: true` is enabled in the baseline, so any
keys passed in the evaluation context resolve without pre-registration.

### Custom function registration

```typescript
const env = ctx.createCelEnvironment();
env.registerFunction(
  "matchesRegex(string, string): bool",
  (value: string, pattern: string) => new RegExp(pattern).test(value),
);
const predicate = env.parse('matchesRegex(region, "^us-.*")');
```

Registrations on one returned Environment do NOT affect any other — each
`ctx.createCelEnvironment()` call returns a fresh instance.

### Typing the Environment

You almost never need to import `Environment` as a named type — inference from
`ctx.createCelEnvironment()` carries the type through everything chained on the
result. This matches the convention every existing extension follows for typing
`MethodContext` (declared inline at the `execute` callsite, never imported).

If a helper signature inside the extension needs the named type, use
`ReturnType<typeof ctx.createCelEnvironment>` — no external import is required:

```typescript
execute: async (
  args: z.infer<typeof SelectorArgsSchema>,
  ctx: { createCelEnvironment: () => Environment },
) => {
  type CelEnv = ReturnType<typeof ctx.createCelEnvironment>;
  return runPredicate(ctx.createCelEnvironment(), args.selector);

  function runPredicate(env: CelEnv, selector: string) {
    return env.parse(selector)({/* ... */});
  }
},
```

Do NOT import `Environment` from `@swamp-club/swamp-testing` in production
source — testing-named packages don't belong in production code. Do NOT import
from `cel-js` directly unless your extension already pins cel-js for other
runtime use; pinning a library just for a type is unnecessary churn.

### Boundary caveat: no `instanceof Environment`

The `Environment` _instance_ returned by `ctx.createCelEnvironment()` comes from
swamp-host's bundled cel-js. If your extension also bundles its own cel-js
(e.g., you import a value from it for another purpose), the two `Environment`
class identifiers are different objects. Method calls dispatch correctly via
prototypes, but `instanceof Environment` will return `false` across that
boundary. Don't write identity checks against the class — duck-type against the
methods you call.

---

## Method execute Signature

```typescript
execute: (async (
  args: z.infer<typeof MethodArgsSchema>,
  context: {/* only the fields you use */},
) => Promise<{ dataHandles?: Array<{ name: string }> } | void>);
```

A method with only side effects may return nothing; it succeeds with no data.

### Context Fields Available in Methods

| Field                          | Type                                                                                           | Description                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `context.signal`               | `AbortSignal`                                                                                  | Cancellation signal for async operations                                                  |
| `context.repoDir`              | `string`                                                                                       | Repository root path                                                                      |
| `context.globalArgs`           | `z.infer<typeof GlobalArgsSchema>`                                                             | Validated global arguments from the definition                                            |
| `context.definition`           | `{ id: string; name: string; version: string; tags: Record<string, string> }`                  | Behavior instance metadata                                                                |
| `context.methodName`           | `string`                                                                                       | Name of the method being invoked                                                          |
| `context.logger`               | LogTape Logger (trace/debug/info/warning/error/fatal)                                          | Structured logging                                                                        |
| `context.writeResource`        | `(specName: string, name: string, data: Record<string, unknown>) => Promise<{ name: string }>` | Write structured JSON data                                                                |
| `context.readResource`         | `(instanceName: string, version?: number) => Promise<Record<string, unknown> \| null>`         | Read previously stored data                                                               |
| `context.createFileWriter`     | `(specName: string, name: string) => DataWriter`                                               | Create binary/streaming file writer                                                       |
| `context.createCelEnvironment` | `() => Environment`                                                                            | Fresh CEL environment for expression evaluation                                           |
| `context.readModelData`        | `(modelName: string, specName?: string) => Promise<DataRecord[]>`                              | Read another behavior's data by name                                                      |
| `context.queryData`            | `(predicate: string, select?: string) => Promise<DataRecord[] \| unknown[]>`                   | CEL query across all behaviors' data                                                      |
| `context.findResource`         | `(query: FindResourceQuery) => Promise<FindResourceResult>`                                    | One spec's record across instances of a type                                              |
| `context.runModel`             | `(options: RunModelOptions) => Promise<RunModelResult>`                                        | Call another behavior's method                                                            |
| `context.initiatorChecked`     | `{ client: string } \| undefined`                                                              | Serve signed in the user who started exactly this run                                     |
| `context.initiatorLinked`      | `{ app: string; link: string; consentedAt: string } \| undefined`                              | An app that the person linked started exactly this run for them                           |
| `context.calledBy`             | `CalledBy \| undefined`                                                                        | The behavior whose `runModel` started this run                                            |
| `context.dataRepository`       | Low-level data API                                                                             | For reading non-JSON content                                                              |
| `context.definitionRepository` | Behavior definition lookups                                                                    | [Check whether a behavior exists](#definitionrepository--check-whether-a-behavior-exists) |
| `context.modelType`            | `{ raw: string; normalized: string }`                                                          | The behavior type; `normalized` is the string (e.g. `@myorg/my-behavior`)                 |
| `context.modelId`              | `string`                                                                                       | The behavior instance ID                                                                  |
| `context.traceHeaders`         | `Readonly<Record<string, string>> \| undefined`                                                | This execution's W3C trace headers                                                        |

A cancelled run (Ctrl+C, `--timeout`, `swamp workflow cancel`) aborts
`context.signal`, waits about 4 s for the method to stop, then a little longer
only for a `writeResource` or file save already under way; a write the method
starts after that is lost. A method with an external side effect (creating a
remote task, charging a card) should write a pending record before the side
effect, pass `context.signal` to its own calls, and finalize the record after.

For the cross-behavior APIs, see
[Cross-Behavior Access](#cross-behavior-access). Locally,
`dataRepository.getContent` and `findAllForModel` also accept a definition name
in place of the behavior ID; on remote workers they need the ID, so prefer
`readModelData` for by-name reads.

Type only the fields your method body actually uses — don't declare the full
interface. See [typing.md](typing.md) for the complete typing guide.

### Propagating Trace Context to Subprocesses

When tracing is enabled, `context.traceHeaders` holds this execution's
`traceparent` (and `tracestate`, if any). Pass them to any subprocess the method
spawns so its spans join the trace:

```typescript
const env: Record<string, string> = {};
if (context.traceHeaders?.traceparent) {
  env.TRACEPARENT = context.traceHeaders.traceparent;
}
if (context.traceHeaders?.tracestate) {
  env.TRACESTATE = context.traceHeaders.tracestate;
}
await new Deno.Command("my-tool", { args, env }).output();
```

Prefer this over reading `TRACEPARENT` from `Deno.env`. The process env holds a
method's trace context only while no unrelated method is running in the same
process. A method awaiting `context.runModel` still gets its own context back
once the nested method finishes. When unrelated methods run at the same time,
such as parallel workflow steps or parallel `runModel` calls, the env falls back
to the run's inbound context until they have all finished.

### Passing Secrets to Subprocesses

A subprocess has no route to the run's vault, under `swamp serve` too. Swamp
never puts vault values in `Deno.env`, so a child reads a secret only if the
method passes it. Take the secret as an argument the definition fills with
`vault.get()`, mark it sensitive (see [Resource Specs](#resource-specs) for
`.meta`), and set it in the child's `env`:

```typescript
// definition: globalArguments.apiKey: ${{ vault.get(prod, linear-api-key) }}
const GlobalArgsSchema = z.object({
  apiKey: z.string().meta({ sensitive: true }),
});

await new Deno.Command("my-tool", {
  args: ["sync"],
  env: { LINEAR_API_KEY: context.globalArgs.apiKey },
}).output();
```

The mark also keeps the secret off the disk: `writeResource` masks a vault value
passed to a sensitive argument, and stores one passed to an unmarked argument as
written, raising `vault_value_stored_warning`. Leave settings such as a region
or port unmarked, or the mask changes them in stored data.

Deno merges `env` into the inherited environment, so the child also sees the
swamp process env, cloud keys and `SWAMP_SERVER_TOKEN` included. Swamp withholds
only `SWAMP_API_KEY`, `SWAMP_API_KEY_FILE` and `SWAMP_SIGNIN_TOKEN` (older
releases withhold nothing). To drop the rest, pass `clearEnv: true` and list
what the tool needs, such as `PATH: Deno.env.get("PATH") ?? ""` and `HOME`; with
`clearEnv` alone the child gets an empty environment.

A nested `swamp` command opens its own vault and is not held to the run's vault
scope. Most need no key. Unless a login is stored, two kinds must be given it:
one that calls swamp-club (`extension push`, `issue`), and one you start without
waiting for, because the run may end first. Pass
`env: { SWAMP_API_KEY: context.globalArgs.swampKey }`, fed by `vault.get()`. On
a worker, `Deno.env` holds none of the three either. Never spread
`Deno.env.toObject()` into `env`: it puts the withheld names back.

### Arguments Holding Another Service's Template Syntax

`swamp behavior validate` (and every workflow step) checks `{{ ... }}` and
`${ ... }` text. Text on a swamp root (`self`, `env`, `inputs`, `model`, `data`,
...) is treated as a dropped `$` and fails, even when it belongs to a vendor
(Datadog `{{env.name}}`, Terraform `${data.x.id}`). Other text warns. If a
global or method argument carries a vendor's template language, mark the field
so neither happens:

```typescript
const GlobalArgsSchema = z.object({
  message: z.string().meta({ foreignTemplate: true }).describe("Alert body"),
  query: z.string(), // still checked
});
```

- Only the check is silenced: `${{ ... }}` in the field is still validated and
  evaluated, and the method receives the vendor text unchanged. A vendor's own
  `${{ ... }}` (GitHub Actions `${{ github.sha }}`) is not warned about in a
  declared field.
- Put `.meta()` on the field itself (wrapping it in `.optional()`, `.nullable()`
  or `.default()` is fine), not before a `.transform()`.
- Older swamp versions ignore the metadata, so no version gate is needed.
- Without the declaration, a definition author can still keep vendor text
  literal with `${{ literal('{{env.name}}') }}`. `literal()` exists only in
  swamp's own evaluator, not in `ctx.createCelEnvironment()`. It cannot pass
  through `${{ ... }}` text that names a swamp namespace (GitHub Actions
  `${{ inputs.version }}`): the method then gets
  `Unresolved expression in globalArguments.<field>`, so a field that must carry
  such text belongs in the method's arguments rather than its global arguments.

### Arguments Holding Text an Agent Wrote

A `--input` value is operator-written, so `${{ vault.get(...) }}` in it
resolves. When a method argument carries text someone else wrote (a plan, review
or result an agent produced), mark it data so a value supplied for it is never
evaluated:

```typescript
record: {
  description: "Record an artifact",
  arguments: z.object({
    name: z.string(),
    payload: z.string().meta({ data: true }),
  }),
  execute: async (args, context) => {
    // args.payload is exactly what the caller sent, ${{ ... }} text included
  },
},
```

- It holds for every route a caller uses: `--input`, `--input key=@file`,
  `--input-file`, `--stdin`, `swamp serve` and a follower forwarding to its
  leader. The method sees the text verbatim and the data it writes is stored
  byte for byte, never as `***`.
- It reaches nested fields, array elements and record values; on the arguments
  object it makes every argument data. A definition input the marked argument
  reads through `${{ inputs.x }}` is data for that run too.
- Text written in the definition or a workflow step is the author's and still
  evaluates, so a deliberate `vault.get()` goes there, or in an unmarked
  argument.
- Only method arguments take it: registering a type with `data: true` in
  `globalArguments` fails.
- Swamp before the release that added it ignores the marker and evaluates. A
  server lists `data-arguments` in `server.version` capabilities when it honours
  it; until your type requires that release, callers keep passing
  `--literal-inputs`.
- A caller can make one unmarked input data with `--input-data key=<path>`,
  which reads the file and never evaluates its content.

---

## CheckDefinition API

Pre-flight checks are defined in the behavior's `checks` field and run
automatically before every method except read and list methods (see
[checks.md](checks.md) for how a method's kind is decided).

### execute Signature

```typescript
execute: async (context: MethodContext): Promise<CheckResult>
```

### MethodContext Fields Available in Checks

| Field                          | Description                                    |
| ------------------------------ | ---------------------------------------------- |
| `context.globalArgs`           | Validated global arguments from the definition |
| `context.definition`           | `{ id, name, version, tags }`                  |
| `context.methodName`           | Name of the method being invoked               |
| `context.repoDir`              | Repository root path                           |
| `context.logger`               | LogTape Logger for diagnostic output           |
| `context.dataRepository`       | For reading previously stored data             |
| `context.definitionRepository` | For checking whether another behavior exists   |
| `context.modelType`            | The behavior type; `normalized` is the string  |
| `context.modelId`              | The behavior instance ID                       |

**Important:** `context.writeResource` and `context.createFileWriter` are **NOT
available** in check execute functions. Checks must not produce data output —
they only inspect state and return a pass/fail result.

`context.readModelData`, `context.queryData` and `context.runModel` are also
**not available** in checks. To read another behavior's data from a check, use
`context.dataRepository` with that behavior's definition name (see pattern 2
below).

### CheckResult

```typescript
interface CheckResult {
  pass: boolean;
  errors?: string[]; // required when pass is false; human-readable reasons
}
```

### Three Common Patterns

**1. Value/policy validation** — inspect `context.globalArgs` directly:

```typescript
execute: async (context) => {
  if (context.globalArgs.budget < 0) {
    return { pass: false, errors: ["budget must be non-negative"] };
  }
  return { pass: true };
},
```

**2. Cross-behavior validation** — read other behavior's stored data via
`context.dataRepository`. The second argument accepts the other behavior's
definition name or its ID:

```typescript
execute: async (context) => {
  const content = await context.dataRepository.getContent(
    "aws/vpc",
    context.globalArgs.vpcName, // definition name of the VPC behavior
    "state",
  );
  if (!content) {
    return { pass: false, errors: [`VPC ${context.globalArgs.vpcName} has no stored state`] };
  }
  return { pass: true };
},
```

**3. Live API checks** — call an external API to verify conditions:

```typescript
execute: async (context) => {
  const res = await fetch(`https://api.example.com/quotas/${context.globalArgs.region}`);
  const quota = await res.json();
  if (quota.remaining < 1) {
    return { pass: false, errors: [`No quota remaining in region ${context.globalArgs.region}`] };
  }
  return { pass: true };
},
```

Label live checks with `labels: ["live"]` so users can skip them in offline
environments using `--skip-check-label live`.

### Extension Checks via modelRegistry.extend()

The `modelRegistry.extend()` method accepts an optional third parameter
`checks?: Record<string, CheckDefinition>` to add checks to an existing behavior
type:

```typescript
modelRegistry.extend("aws/ec2/vpc", {}, {
  "my-custom-check": {
    description: "Custom policy check added by extension",
    labels: ["policy"],
    execute: async (context) => {
      return { pass: true };
    },
  },
});
```

Check names must be unique -- conflicts with existing checks on the target
behavior throw an error at registration time.

### Extension Resources via export const extension

Extensions can declare new resource specs that are merged into the target
behavior type. Add an optional `resources` field to the extension object:

```typescript
export const extension = {
  type: "aws/ec2/vpc",
  resources: {
    "audit": {
      description: "Audit results for the VPC",
      schema: z.object({
        findings: z.array(z.string()),
        summary: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: [
    {
      audit: {
        description: "Audit the VPC",
        arguments: z.object({}),
        execute: async (args, context) => {
          const handle = await context.writeResource("audit", "audit", {
            findings: ["all good"],
            summary: "No issues found",
          });
          return { dataHandles: [handle] };
        },
      },
    },
  ],
};
```

The `resources` field uses the same `Record<string, ResourceOutputSpec>` shape
as base behavior definitions.

**Name collisions in `export const extension`.** When a method, check, or
resource spec name is already taken on the target type, only one definition is
registered and each loser gets a `swamp-warning` naming both files. Precedence:
the base behavior's own member always wins; then a local or source-mounted
extension beats a pulled one (`.swamp/pulled-extensions/`); within one origin
the smaller file path wins. So to override a pulled package's method, add a
local extension with the same method name. `swamp doctor extensions` lists every
collision and its winner.

---

## Logging API

Behavior methods have access to a pre-configured LogTape logger via
`context.logger`. The logger category is set automatically based on the behavior
type and method name.

### Log Levels

From low to high severity: `trace`, `debug`, `info`, `warning`, `error`,
`fatal`.

### Structured Placeholders (Preferred)

Use named `{placeholder}` tokens with a properties object:

```typescript
context.logger.info("Processing {name}", { name: context.definition.name });
context.logger.error("Request failed: {error}", { error: err.message });
```

Use `{*}` to inline all properties from the object:

```typescript
context.logger.info("Bucket created: {*}", {
  bucket: "my-bucket",
  region: "us-east-1",
});
// Output: Bucket created: bucket=my-bucket region=us-east-1
```

### Additional Features

| Method/Feature                    | Description                                    |
| --------------------------------- | ---------------------------------------------- |
| `context.logger.with({ ... })`    | Returns logger with extra properties           |
| `context.logger.getChild("name")` | Creates child logger with sub-category         |
| Flag handling                     | Respects `--log-level`, `--verbose`, `--quiet` |
| JSON mode                         | Non-fatal suppressed; fatal goes to stderr     |
