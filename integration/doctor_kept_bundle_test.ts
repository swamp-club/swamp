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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { withMockedCommand } from "@swamp-club/swamp-testing";
import { ExtensionLoader } from "../src/domain/extensions/extension_loader.ts";
import { modelKindAdapter } from "../src/domain/extensions/model_kind_adapter.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import type { DenoRuntime } from "../src/domain/runtime/deno_runtime.ts";
import {
  getExtensionLoadWarnings,
  resetExtensionLoadWarnings,
} from "../src/infrastructure/logging/extension_load_warnings.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";
import {
  doctorExtensions,
  type DoctorExtensionsReport,
  toDoctorKeptBundles,
  toDoctorWarnings,
} from "../src/libswamp/extensions/doctor.ts";
import { ReconcileFromDiskService } from "../src/libswamp/extensions/reconcile_from_disk_service.ts";
import { warmSharedEsbuild } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

const denoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve(Deno.execPath()),
  getDenoEnv: () => Deno.env.toObject(),
};

const source = (type: string, extra = "") => `
import { z } from "npm:zod@4";
${extra}
export const model = {
  type: "${type}",
  version: "2026.12.28.1",
  methods: {
    run: {
      description: "Run",
      arguments: z.object({}),
      execute: () => Promise.resolve({ dataHandles: [] }),
    },
  },
};
`;
const BROKEN = "const broken = ;";

interface Repo {
  type: string;
  mine: string;
  other: string;
  catalog: () => ExtensionCatalogStore;
  dropCatalog: () => Promise<void>;
  /** what doctor does: rescan, clear the warnings, load, report */
  doctor: (options?: { rescan?: boolean }) => Promise<DoctorExtensionsReport>;
}

async function withRepo(fn: (repo: Repo) => Promise<void>): Promise<void> {
  await warmSharedEsbuild();
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_kept_bundle_" });
  const modelsDir = join(repoDir, "extensions", "models");
  await ensureDir(modelsDir);
  await ensureDir(join(repoDir, ".swamp"));
  const dbPath = join(repoDir, ".swamp", "_extension_catalog.db");
  const type = `@test/kept-${crypto.randomUUID().slice(0, 8)}`;
  let catalog = new ExtensionCatalogStore(dbPath);
  const lockfileRepository = new LockfileRepository(
    join(repoDir, "lockfile.json"),
    {},
  );
  const repository = () =>
    new ExtensionRepository({
      catalog,
      lockfileRepository,
      repoRoot: repoDir,
    });
  try {
    await fn({
      type,
      mine: join(modelsDir, "mine.ts"),
      other: join(modelsDir, "other.ts"),
      catalog: () => catalog,
      dropCatalog: async () => {
        catalog.close();
        for (const suffix of ["", "-wal", "-shm"]) {
          await Deno.remove(dbPath + suffix).catch(() => {});
        }
        catalog = new ExtensionCatalogStore(dbPath);
      },
      doctor: async (options) => {
        if (options?.rescan !== false) {
          await new ReconcileFromDiskService({
            denoRuntime,
            repository: repository(),
            lockfileRepository,
            repoDir,
          }).execute();
        }
        const stream = doctorExtensions({
          registries: [{
            registry: "model",
            ensureLoaded: async () => {
              await new ExtensionLoader(
                denoRuntime,
                modelKindAdapter,
                repoDir,
                undefined,
                repository(),
              ).buildIndex(modelsDir, { indexOnly: true });
            },
            resetLoadedFlag: () => {},
          }],
          lockfileRepository,
          repoDir,
          skillsDirs: [],
          abortSignal: new AbortController().signal,
          getWarnings: () => toDoctorWarnings(getExtensionLoadWarnings()),
          getKeptBundles: () => toDoctorKeptBundles(getExtensionLoadWarnings()),
          resetWarnings: resetExtensionLoadWarnings,
        });
        for await (const event of stream) {
          if (event.kind === "completed") return event.report;
        }
        throw new Error("doctor did not complete");
      },
    });
  } finally {
    catalog.close();
    resetExtensionLoadWarnings();
    modelRegistry.invalidateType(type);
    modelRegistry.invalidateType(`${type}-other`);
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

function assertKept(report: DoctorExtensionsReport): void {
  assertEquals(report.overallStatus, "fail");
  assertEquals(report.registries.model.status, "fail");
  assertEquals(report.keptBundles?.length, 1);
  assertEquals(report.keptBundles?.[0].registry, "model");
  assertStringIncludes(report.keptBundles![0].sourcePath, "mine.ts");
  assertStringIncludes(report.keptBundles![0].error, "Expression expected");
}

Deno.test("doctor extensions: a source that no longer bundles fails on every run until it is fixed", async () => {
  await withRepo(async ({ type, mine, doctor }) => {
    await Deno.writeTextFile(mine, source(type));
    assertEquals((await doctor()).overallStatus, "pass");

    await Deno.writeTextFile(mine, source(type, BROKEN));
    assertKept(await doctor());
    assertKept(await doctor());

    await Deno.writeTextFile(mine, source(type, "// fixed"));
    const fixed = await doctor();
    assertEquals(fixed.overallStatus, "pass");
    assertEquals(fixed.keptBundles, undefined);
  });
});

Deno.test("doctor extensions: another source added beside a broken one does not hide it", async () => {
  await withRepo(async ({ type, mine, other, catalog, doctor }) => {
    await Deno.writeTextFile(mine, source(type));
    await doctor();
    const before = catalog().findBySourcePath(mine)?.source_fingerprint;

    await Deno.writeTextFile(mine, source(type, BROKEN));
    await Deno.writeTextFile(other, source(`${type}-other`));
    assertKept(await doctor());
    assertEquals(catalog().findBySourcePath(mine)?.source_fingerprint, before);
    assertKept(await doctor());
  });
});

for (const rescan of [true, false]) {
  Deno.test(
    `doctor extensions: a catalog rebuilt while a source is broken does not hide it (${
      rescan ? "rescan" : "cold load"
    })`,
    async () => {
      await withRepo(async ({ type, mine, dropCatalog, doctor }) => {
        await Deno.writeTextFile(mine, source(type));
        await doctor();
        await Deno.writeTextFile(mine, source(type, BROKEN));
        await dropCatalog();
        assertKept(await doctor({ rescan }));
        assertKept(await doctor({ rescan }));
      });
    },
  );
}

Deno.test("doctor extensions: an unchanged source that cannot be bundled again still passes", async () => {
  await withRepo(async ({ type, mine, catalog, doctor }) => {
    await Deno.writeTextFile(mine, source(type));
    await doctor();
    catalog().recordSourceModules(mine, [mine], { graphPending: true });
    const { result, calls } = await withMockedCommand(
      () => ({ stdout: "", stderr: "offline", code: 1 }),
      () => doctor(),
    );
    assertEquals(calls.length > 0, true, "a rebundle was attempted");
    assertEquals(result.overallStatus, "pass");
    assertEquals(result.keptBundles, undefined);
  });
});
