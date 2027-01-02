# Swamp Extension

Create TypeScript extensions that swamp loads at startup. The extension types
share the same workflow: implement an interface, register in a manifest, publish
via the [extension-publish guide](../extension-publish/guide.md).

## Determine Extension Type

| User intent                                     | Type         | Export                     | Location                         |
| ----------------------------------------------- | ------------ | -------------------------- | -------------------------------- |
| New data source, API integration, automation    | Behavior     | `export const behavior`    | `extensions/behaviors/*.ts`      |
| Custom secret backend (HashiCorp Vault, 1P, …)  | Vault        | `export const vault`       | `extensions/vaults/*/mod.ts`     |
| Custom storage backend (GCS, DB, …)             | Datastore    | `export const datastore`   | `extensions/datastores/*/mod.ts` |
| Repeatable analysis of behavior/workflow output | Report       | `export const report`      | `extensions/reports/*.ts`        |
| Custom `swamp serve` webhook auth/response      | Webhook      | `export const webhook`     | `extensions/webhooks/*.ts`       |
| Send `swamp serve` audit events to a SIEM/queue | Audit sink   | `export const auditSink`   | `extensions/auditSinks/*.ts`     |
| Watch an external system and emit its events    | Event source | `export const eventSource` | `extensions/eventSources/*.ts`   |

For webhook extensions, read
[references/webhook/api.md](references/webhook/api.md). For audit sinks, read
[references/audit-sink/api.md](references/audit-sink/api.md). For event sources,
read [references/event-source/api.md](references/event-source/api.md); serve
runs the ones listed under `event-sources` in `serve.yaml`.

## Add a Method to a Behavior Type You Already Have

For a type you did not write (built in, or pulled from the registry), add the
method with `export const extension` in a new file under
`extensions/behaviors/`. For a behavior your repo wrote, you can also add the
method to its own source.

```typescript
// extensions/behaviors/orders_cancel.ts
import { z } from "npm:zod@4";

export const extension = {
  type: "@myorg/orders", // the existing type
  methods: [{ // an array of method maps
    cancel: {
      description: "Cancel an order",
      arguments: z.object({ orderId: z.string() }),
      execute: async (args, context) => {
        const handle = await context.writeResource("order", args.orderId, {
          orderId: args.orderId,
          state: "cancelled",
        });
        return { dataHandles: [handle] };
      },
    },
  }],
};
```

- `writeResource` needs a resource spec the type already declares, or one this
  extension adds under `resources` (same shape as a behavior's `resources`).
- A method name the base type already has is ignored: the base always wins.
- Check it loaded: `swamp behavior type describe <type> --compact --json` lists
  the new method.
- More examples (several methods, custom resources):
  [references/model/examples.md](references/model/examples.md#extending-existing-behavior-types).

## Behavior and model spellings

Write new behavior extensions with the behavior spelling:
`export const behavior`, files under `extensions/behaviors/`, and the manifest
`behaviors:` key. The model spelling (`export const model`,
`extensions/models/`, manifest `models:`) is an exact synonym and keeps working,
so existing extensions need no change.

- Export `behavior` or `model` from a file, never both. Exporting both as
  definitions fails to load.
- `extensions/behaviors/` loads beside `extensions/models/` only while the
  models directory is the default. A type defined in both is a duplicate-type
  error.
- A manifest lists entry points under `behaviors:`, resolved (with `include`)
  from `extensions/behaviors/`, or under `models:`, resolved from
  `extensions/models/`. A manifest that sets `models:` ignores `behaviors:`.
- `swamp extension push` packs behaviors-directory files under the archive's
  `models/` and writes `models:` into the pushed manifest. Two files that would
  pack to the same path fail the push.
- swamp clients and workers older than the release that added the behavior
  spelling cannot load such an extension. Push warns with `behavior-spelling`;
  accept it with `--yes` or in `quality.yaml`, or use the model spelling when
  older clients must install the extension.
- `swamp repo init` still creates `extensions/models/`. Create
  `extensions/behaviors/` yourself.
- `@swamp-club/swamp-testing` 0.20261013.52 and later export `defineBehavior`,
  the same function as `defineModel`. Code names such as `ModelDefinition`,
  `modelRegistry.extend` and `export const extension` have no behavior spelling.

## Before Creating an Extension

1. **Search the registry.** Use filters to narrow results — don't rely on broad
   keyword searches. Search by **service name**, not operation name (e.g. `ec2`
   not `ebs` — extensions are organized by service, operations are methods
   within types).

   ```
   swamp extension search <service> --content-type models --json
   ```

   Available filters: `--content-type` (models, workflows, vaults, datastores,
   reports, webhooks, audit-sinks, event-sources, skills, apps), `--label`,
   `--collective`, and `--platform` — an OS/architecture id such as
   `linux-x86_64` or `darwin-aarch64`, not a cloud provider. Add `--platform`
   only when the host's platform matters: it drops extensions that declare no
   platforms. Prefer `@swamp/*` official extensions first.

2. **Inspect before pulling.** Once you find a candidate, check its types and
   methods with `extension info` — don't pull until you confirm it has what you
   need:

   ```
   swamp extension info <package> --json
   ```

   The `contentMetadata` field in the JSON output lists every behavior type with
   its methods and arguments, plus workflows, vaults, and other content. If the
   type you need isn't listed, don't pull — move to step 5. Method lists are
   read from source at push time and can be incomplete (versions pushed by older
   CLIs, or methods and arguments built by code push cannot read), so if the
   type matches but a method seems missing, pull and confirm with
   `swamp behavior type describe <type> --json` before ruling it out.

3. **Pull and use.** If the extension has the right type and method, install it:
   `swamp extension pull <package>`. Stop.

4. **Check local types.** `swamp behavior type search <query>` — check
   built-in/installed local types. **Cold-repo shortcut:** if no extensions are
   installed (fresh repo, CI environment), skip this step — local search is
   guaranteed-empty.

5. **Extend an existing type** (including `@swamp` extensions) if it covers the
   domain but lacks the method you need. If the type is an official `@swamp/*`
   extension, also file a feature request so the maintainers learn about the
   gap: `swamp issue feature --extension @swamp/<name>`.

6. **Confirmed no type/method exists?** If `extension info` and `type search`
   both confirm no type or method covers the operation, stop searching.
   `command/shell` or a custom behavior is the correct approach — file a feature
   request (`swamp issue feature --extension @swamp/<name>`) to track the gap.

7. For local or private extensions, use `swamp extension source add <path>`.

8. Only create a new extension if nothing fits.

A behavior that only combines data your repo already holds (see
[joins.md](../data/references/joins.md)) calls no external service: skip the
registry search and write it.

When the methods serve a workflow, write one method per stage (fetch, an LLM
decision, an apply), not one method that fetches, prompts and posts in a loop:
that hides each decision and makes stages impossible to retry or judge. Leave
the order and the fan-out to the workflow; see
[design.md](../workflow/references/design.md) for a worked example. A method can
also draft a whole workflow for the user to review and save:
[Drafting a Workflow](references/model/examples.md#drafting-a-workflow).

Trusted collectives auto-resolve on first use. Only `@swamp/*` is trusted by
default; trust others explicitly with `swamp extension trust add <collective>`
(`swamp extension trust list` shows which). Explicit pulls install from any
collective unless `.swamp.yaml` sets `extensionInstallPolicy: trusted`; then a
pull, install or update whose package or any dependency comes from an untrusted
collective is refused before download, and the error names the
`swamp extension trust add <collective>` fix. There is no bypass flag.

Don't use `command/shell` when an extension type covers the operation. If
`extension info` confirms no type or method exists for the operation,
`command/shell` or a custom behavior is the correct approach — file a feature
request to track the gap.

## Choosing a Collective Name

Run `swamp auth whoami --json` to see available collectives. If multiple are
returned, **always ask the user** which one to use. Use `@collective/name` from
the start — placeholder prefixes like `@local/` are rejected during push.

## Import Rules

Prefer `import { z } from "npm:zod@4";` in source files. A bare import such as
`from "zod"` works only when the project's Deno config (`deno.json` or
`deno.jsonc` imports, an `importMap` file, or a scope) resolves it to an `npm:`,
`jsr:`, `node:` or URL specifier: push then writes the target Deno resolves in
its place in the shipped source. The archive ships no `deno.json`, so a bare
import the config does not resolve ships as written, nothing reading the
published source can resolve it, and push raises the `bare-specifiers` warning.
In a `package.json` project (no Deno config), push writes
`npm:<name>@<installed version>` for each bare import of a registry dependency
installed in `node_modules/`; any other bare import raises the warning.

Bundled deno lives at `~/.swamp/deno/deno` (not on `PATH`) — invoke it by full
path for type-checking, testing, and linting extension code. To discover the
resolved path programmatically, run `swamp doctor extensions --json` and read
the `denoPath` field.

## Quick Reference

| Task                | Command/Action                                     |
| ------------------- | -------------------------------------------------- |
| Type-check          | `~/.swamp/deno/deno check <file>`                  |
| Run tests           | `~/.swamp/deno/deno test <file>`                   |
| Show deno path      | `swamp doctor extensions --json` → `denoPath`      |
| Search community    | `swamp extension search <query> --json`            |
| Verify registration | `swamp behavior type search --json`                |
| Verify it loads     | `swamp doctor extensions --json`                   |
| Inspect catalog     | `swamp doctor extensions --verbose`                |
| Repair stale state  | `swamp doctor extensions --repair`                 |
| Next version        | `swamp extension version --manifest m.yaml --json` |
| Create manifest     | Create `manifest.yaml` with extension entries      |
| Format extension    | `swamp extension fmt manifest.yaml --json`         |
| Check formatting    | `swamp extension fmt manifest.yaml --check --json` |
| Quality score       | `swamp extension quality manifest.yaml --json`     |
| Dry-run push        | `swamp extension push manifest.yaml --dry-run`     |
| Push extension      | `swamp extension push manifest.yaml --json`        |

For detailed walkthroughs of each operation, see [reference.md](reference.md).
