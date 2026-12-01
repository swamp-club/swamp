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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { isVaultUnavailableError } from "../../domain/vaults/vault_unavailable_error.ts";
import { EventBus } from "../../domain/events/event_bus.ts";
import { collect } from "../testing.ts";
import { createLibSwampContext, type LibSwampContext } from "../context.ts";
import { createVaultAnnotateDeps, vaultAnnotate } from "./annotate.ts";
import {
  createVaultDeleteDeps,
  vaultDelete,
  vaultDeletePreview,
} from "./delete.ts";
import { createVaultInspectDeps, vaultInspect } from "./inspect.ts";
import { createVaultListKeysDeps, vaultListKeys } from "./list_keys.ts";
import { createVaultMigrateDeps, vaultMigratePreview } from "./migrate.ts";
import { createVaultPutDeps, vaultPut, vaultPutPreview } from "./put.ts";
import { createVaultReadSecretDeps, vaultReadSecret } from "./read_secret.ts";

const NAME = "broken";
const KEY = "K";

const CASES: Record<
  string,
  (ctx: LibSwampContext, dir: string, bus: EventBus) => Promise<unknown>
> = {
  vaultListKeys: async (ctx, dir) =>
    collect(
      vaultListKeys(ctx, await createVaultListKeysDeps(dir), {
        vaultName: NAME,
      }),
    ),
  vaultPutPreview: (ctx, dir, bus) =>
    vaultPutPreview(ctx, createVaultPutDeps(dir, bus), NAME, KEY),
  vaultPut: (ctx, dir, bus) =>
    collect(vaultPut(ctx, createVaultPutDeps(dir, bus), {
      vaultName: NAME,
      key: KEY,
      value: "v",
      overwritten: false,
    })),
  vaultInspect: (ctx, dir) =>
    collect(vaultInspect(ctx, createVaultInspectDeps(dir), NAME, KEY)),
  vaultAnnotate: (ctx, dir, bus) =>
    collect(vaultAnnotate(ctx, createVaultAnnotateDeps(dir, bus), {
      vaultName: NAME,
      key: KEY,
      notes: "x",
      clear: false,
    })),
  vaultDeletePreview: (ctx, dir, bus) =>
    vaultDeletePreview(ctx, createVaultDeleteDeps(dir, bus), NAME, KEY),
  vaultDelete: (ctx, dir, bus) =>
    collect(
      vaultDelete(ctx, createVaultDeleteDeps(dir, bus), {
        vaultName: NAME,
        key: KEY,
      }),
    ),
  vaultReadSecret: (ctx, dir, bus) =>
    collect(
      vaultReadSecret(ctx, createVaultReadSecretDeps(dir, bus), {
        vaultName: NAME,
        secretKey: KEY,
      }),
    ),
  vaultMigratePreview: async (ctx, dir) =>
    vaultMigratePreview(ctx, await createVaultMigrateDeps(dir), {
      vaultName: NAME,
      targetType: "local_encryption",
      repoDir: dir,
    }),
};

for (const [name, run] of Object.entries(CASES)) {
  Deno.test(`${name}: a vault whose type is not loaded fails as unavailable, keeping its code`, async () => {
    const dir = await Deno.makeTempDir({ prefix: "swamp-vault-unavailable-" });
    try {
      const type = `nosuchtype-${crypto.randomUUID()}`;
      const typeDir = join(dir, "vaults", type);
      await Deno.mkdir(typeDir, { recursive: true });
      await Deno.writeTextFile(
        join(typeDir, "broken.yaml"),
        stringifyYaml({
          id: crypto.randomUUID(),
          name: NAME,
          type,
          config: {},
          createdAt: new Date().toISOString(),
        }),
      );
      const error = await assertRejects(() =>
        run(createLibSwampContext(), dir, new EventBus())
      );
      assert(isVaultUnavailableError(error), String(error));
      assertEquals(error.code, "vault_type_unavailable");
      assertEquals(error.vaultType, type);
    } finally {
      if (Deno.build.os === "windows") {
        await Deno.remove(dir, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(dir, { recursive: true });
      }
    }
  });
}

Deno.test("vaultListKeys, vaultPut and vaultInspect: a healthy vault works beside a file that does not parse", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-vault-unreadable-" });
  try {
    const typeDir = join(dir, "vaults", "local_encryption");
    await Deno.mkdir(typeDir, { recursive: true });
    await Deno.writeTextFile(join(typeDir, "aa-bad.yaml"), "name: [open\n");
    await Deno.writeTextFile(
      join(typeDir, "good.yaml"),
      stringifyYaml({
        id: crypto.randomUUID(),
        name: NAME,
        type: "local_encryption",
        config: { auto_generate: true, base_dir: dir },
        createdAt: new Date().toISOString(),
      }),
    );
    for (const name of ["vaultPut", "vaultInspect", "vaultListKeys"]) {
      const events = await CASES[name](
        createLibSwampContext(),
        dir,
        new EventBus(),
      ) as { kind: string }[];
      assertEquals(events.at(-1)?.kind, "completed", name);
    }
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
