// Swamp, an Automation Framework
// Copyright (C) 2026 Elder Swamp Club, Inc.
//
// This file is part of Swamp.
//
// Swamp is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation, with the Swamp
// Extension and Definition Exception (found in the "COPYING-EXCEPTION"
// file).
//
// Swamp is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with Swamp.  If not, see <https://www.gnu.org/licenses/>.

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  releaseReplacedBundles,
} from "../src/domain/extensions/bundle_module.ts";
import { auditSinkKindAdapter } from "../src/domain/extensions/audit_sink_kind_adapter.ts";
import { eventSourceKindAdapter } from "../src/domain/extensions/event_source_kind_adapter.ts";
import { datastoreKindAdapter } from "../src/domain/extensions/datastore_kind_adapter.ts";
import { ExtensionLoader } from "../src/domain/extensions/extension_loader.ts";
import type { KindAdapter } from "../src/domain/extensions/kind_adapter.ts";
import {
  bundleReplacements,
  loadedBundleCounts,
} from "../src/domain/extensions/loaded_bundles.ts";
import { modelKindAdapter } from "../src/domain/extensions/model_kind_adapter.ts";
import { reportKindAdapter } from "../src/domain/extensions/report_kind_adapter.ts";
import { vaultKindAdapter } from "../src/domain/extensions/vault_kind_adapter.ts";
import { webhookKindAdapter } from "../src/domain/extensions/webhook_kind_adapter.ts";
import { datastoreTypeRegistry } from "../src/domain/datastore/datastore_type_registry.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { reportRegistry } from "../src/domain/reports/report_registry.ts";
import type { DenoRuntime } from "../src/domain/runtime/deno_runtime.ts";
import { auditSinkTypeRegistry } from "../src/domain/serve_audit/audit_sink_type_registry.ts";
import { eventSourceTypeRegistry } from "../src/domain/event_sources/event_source_type_registry.ts";
import { vaultTypeRegistry } from "../src/domain/vaults/vault_type_registry.ts";
import { webhookTypeRegistry } from "../src/domain/webhooks/webhook_type_registry.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";
import { liveHeapBytes } from "../src/infrastructure/runtime/live_heap.ts";
import { ProcessRuntime } from "../src/infrastructure/runtime/process_runtime.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

const denoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve("/nonexistent/swamp-test/deno"),
  getDenoEnv: () => ({}),
};

interface Registry {
  get(type: string): unknown;
  invalidateType(type: string): void;
}

interface Kind {
  readonly name: string;
  readonly adapter: KindAdapter;
  readonly registry: Registry;
  /** the bundle's export, each version with code of its own */
  readonly bundle: (type: string, version: number) => string;
}

const provider = (exportName: string, factory: string) =>
(
  type: string,
  version: number,
) =>
  `const { z } = globalThis.__swamp_zod;
export const ${exportName} = { type: "${type}", name: "n", description: "v${version}",
  configSchema: z.object({ v${version}: z.string().optional() }),
  ${factory}: () => ({ version: ${version} }) };`;

const KINDS: Kind[] = [
  {
    name: "behavior",
    adapter: modelKindAdapter,
    registry: modelRegistry,
    bundle: (type, version) =>
      `const { z } = globalThis.__swamp_zod;
export const model = { type: "${type}", version: "2026.01.01.${version}",
  globalArguments: z.object({}),
  methods: { go: { description: "go", arguments: z.object({}),
    execute: () => Promise.resolve({ dataHandles: [], version: ${version} }) } } };`,
  },
  {
    name: "vault",
    adapter: vaultKindAdapter,
    registry: vaultTypeRegistry,
    bundle: provider("vault", "createProvider"),
  },
  {
    name: "datastore",
    adapter: datastoreKindAdapter,
    registry: datastoreTypeRegistry,
    bundle: provider("datastore", "createProvider"),
  },
  {
    name: "webhook",
    adapter: webhookKindAdapter,
    registry: webhookTypeRegistry,
    bundle: provider("webhook", "createHandler"),
  },
  {
    name: "audit sink",
    adapter: auditSinkKindAdapter,
    registry: auditSinkTypeRegistry,
    bundle: provider("auditSink", "createSink"),
  },
  {
    name: "event source",
    adapter: eventSourceKindAdapter,
    registry: eventSourceTypeRegistry,
    bundle: provider("eventSource", "create"),
  },
  {
    name: "report",
    adapter: reportKindAdapter,
    registry: reportRegistry,
    bundle: (type, version) =>
      `export const report = { name: "${type}", description: "v${version}",
  scope: "method", execute: () => Promise.resolve({ version: ${version} }) };`,
  },
];

async function collectGarbage(): Promise<void> {
  // a WeakRef read in this turn keeps its target until the turn ends
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert(liveHeapBytes() !== undefined);
  }
}

async function withLoader(
  kind: Kind,
  fn: (
    args: { type: string; replace: (version: number) => Promise<void> },
  ) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_release_" });
  const type = `@test/release-${crypto.randomUUID()}`;
  await Deno.mkdir(join(repoDir, ".swamp"));
  const catalog = new ExtensionCatalogStore(
    join(repoDir, ".swamp", "_extension_catalog.db"),
  );
  const sourcePath = join(repoDir, "ext.ts");
  const bundlePath = join(repoDir, "ext.js");
  try {
    await Deno.writeTextFile(sourcePath, "export {};\n");
    const loader = new ExtensionLoader(
      denoRuntime,
      kind.adapter,
      repoDir,
      undefined,
      new ExtensionRepository({
        catalog,
        lockfileRepository: await LockfileRepository.create(
          join(repoDir, "upstream_extensions.json"),
        ),
        repoRoot: repoDir,
      }),
    );
    await new ProcessRuntime(crypto.randomUUID()).run(async () => {
      releaseReplacedBundles();
      await fn({
        type,
        replace: async (version) => {
          await Deno.writeTextFile(bundlePath, kind.bundle(type, version));
          kind.registry.invalidateType(type);
          await loader.loadSingleType(type, {
            bundlePath,
            sourcePath,
            sourceFingerprint: `${version}`,
          });
          assert(kind.registry.get(type) !== undefined);
        },
      });
    });
  } finally {
    kind.registry.invalidateType(type);
    catalog.close();
    await Deno.remove(repoDir, { recursive: true }).catch(() => {});
  }
}

for (const kind of KINDS) {
  Deno.test(`extension version release: a replaced ${kind.name} is freed`, () =>
    withLoader(kind, async ({ replace }) => {
      for (let version = 1; version <= 5; version++) await replace(version);
      await collectGarbage();
      assertEquals(loadedBundleCounts(), {
        loaded: 1,
        replaced: 0,
      });
      assertEquals(bundleReplacements(), 4);
    }));

  Deno.test(`extension version release: a ${kind.name} still in use is kept, and freed once let go`, () =>
    withLoader(kind, async ({ type, replace }) => {
      await replace(1);
      const inUse = new Map([["held", kind.registry.get(type)]]);
      await replace(2);
      await replace(3);
      await collectGarbage();
      assertEquals(loadedBundleCounts().replaced, 1);
      inUse.clear();
      await collectGarbage();
      assertEquals(loadedBundleCounts().replaced, 0);
    }));
}
