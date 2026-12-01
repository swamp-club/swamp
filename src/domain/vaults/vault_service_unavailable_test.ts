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

import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { MockVaultProvider } from "./mock_vault_provider.ts";
import { RefreshHook } from "./refresh_hook.ts";
import { VaultAnnotation } from "./vault_annotation.ts";
import { VaultService } from "./vault_service.ts";
import { vaultTypeRegistry } from "./vault_type_registry.ts";
import { isVaultUnavailableError } from "./vault_unavailable_error.ts";

async function withVaults(
  vaults: { name: string; type: string }[],
  fn: (repoDir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-vault-unavailable-" });
  try {
    for (const { name, type } of vaults) {
      const typeDir = join(dir, "vaults", type);
      await Deno.mkdir(typeDir, { recursive: true });
      await Deno.writeTextFile(
        join(typeDir, `${name}.yaml`),
        stringifyYaml({
          id: crypto.randomUUID(),
          name,
          type,
          config: {},
          createdAt: new Date().toISOString(),
        }),
      );
    }
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

const unknownType = () => `nosuchtype-${crypto.randomUUID()}`;

const OPERATIONS: Record<
  string,
  (service: VaultService, name: string) => Promise<unknown>
> = {
  list: (s, n) => s.list(n),
  get: (s, n) => s.get(n, "K"),
  put: (s, n) => s.put(n, "K", "v"),
  delete: (s, n) => s.delete(n, "K"),
  has: (s, n) => s.has(n, "K"),
  getAnnotation: (s, n) => s.getAnnotation(n, "K"),
  putAnnotation: (s, n) =>
    s.putAnnotation(n, "K", VaultAnnotation.create({ notes: "x" })),
  deleteAnnotation: (s, n) => s.deleteAnnotation(n, "K"),
  getRefreshHook: (s, n) => s.getRefreshHook(n, "K"),
  putRefreshHook: (s, n) =>
    s.putRefreshHook(n, "K", RefreshHook.create("true", 60_000)),
  deleteRefreshHook: (s, n) => s.deleteRefreshHook(n, "K"),
};

for (const [operation, run] of Object.entries(OPERATIONS)) {
  Deno.test(`VaultService.${operation}: a vault whose type is not loaded is unavailable, not missing`, async () => {
    const type = unknownType();
    await withVaults([
      { name: "good", type: "mock" },
      { name: "broken", type },
    ], async (dir) => {
      const service = await VaultService.fromRepository(dir);
      const error = await assertRejects(() => run(service, "broken"));
      assert(isVaultUnavailableError(error));
      assertEquals(error.code, "vault_type_unavailable");
      assertEquals(error.vaultType, type);
      assert(!/not found|vault create|good/.test(error.message));
    });
  });

  Deno.test(`VaultService.${operation}: a vault that does not exist is still not found`, async () => {
    await withVaults([
      { name: "good", type: "mock" },
      { name: "broken", type: unknownType() },
    ], async (dir) => {
      const service = await VaultService.fromRepository(dir);
      const error = await assertRejects(
        () => run(service, "nowhere"),
        Error,
        "Vault 'nowhere' not found. Available vaults: good",
      );
      assert(!isVaultUnavailableError(error));
    });
  });
}

Deno.test("VaultService.fromRepository: a type that refuses the vault's config is a load failure with its reason", async () => {
  const type = `@test/refuses-${crypto.randomUUID()}`;
  vaultTypeRegistry.register({
    type,
    name: "Refusing vault",
    description: "Throws when its provider is created",
    isBuiltIn: false,
    createProvider: () => {
      throw new Error("missing required field 'region'");
    },
  });
  try {
    await withVaults([{ name: "broken", type }], async (dir) => {
      const service = await VaultService.fromRepository(dir);
      const error = await assertRejects(() => service.list("broken"));
      assert(isVaultUnavailableError(error));
      assertEquals(error.code, "vault_load_failed");
      assertEquals(error.reason, "missing required field 'region'");
      assert(!error.message.includes("region"));
    });
  } finally {
    vaultTypeRegistry.invalidateType(type);
  }
});

Deno.test("VaultService.fromRepository: an unavailable vault is not listed as available", async () => {
  await withVaults([
    { name: "good", type: "mock" },
    { name: "broken", type: unknownType() },
  ], async (dir) => {
    const service = await VaultService.fromRepository(dir, {
      defaultVaultName: "broken",
    });
    assertEquals(service.getVaultNames(), ["good"]);
    assertEquals(service.getUserVaultNames(), ["good"]);
    assertEquals(service.getDefaultVaultName(), undefined);
    assertEquals(service.supportsDelete("broken"), false);
  });
});

Deno.test("VaultService.requireLoaded: throws only for a configured vault that could not be loaded", async () => {
  await withVaults([
    { name: "good", type: "mock" },
    { name: "broken", type: unknownType() },
  ], async (dir) => {
    const service = await VaultService.fromRepository(dir);
    service.requireLoaded("good");
    service.requireLoaded("nowhere");
    const error = assertThrows(() => service.requireLoaded("broken"));
    assert(isVaultUnavailableError(error));
    assertEquals(error.vaultName, "broken");
    assertNotStrictEquals(
      assertThrows(() => service.requireLoaded("broken")),
      error,
    );
  });
});

Deno.test("VaultService.fromRepository: a global provider serves a vault whose own type is not loaded", async () => {
  const name = `global-${crypto.randomUUID()}`;
  VaultService.registerGlobalProvider(
    name,
    "mock",
    new MockVaultProvider(name, { K: "v" }),
  );
  try {
    await withVaults([{ name, type: unknownType() }], async (dir) => {
      const service = await VaultService.fromRepository(dir);
      service.requireLoaded(name);
      assertEquals(await service.get(name, "K"), "v");
    });
  } finally {
    VaultService.unregisterGlobalProvider(name);
  }
});

Deno.test("VaultService.fromRepository: a type whose own loader throws is an unavailable type, not a config fault", async () => {
  const type = `@test/loader-throws-${crypto.randomUUID()}`;
  const original = vaultTypeRegistry.ensureTypeLoaded;
  vaultTypeRegistry.ensureTypeLoaded = (t: string) =>
    t === type
      ? Promise.reject(new Error("bundle import failed"))
      : original.call(vaultTypeRegistry, t);
  try {
    await withVaults([{ name: "broken", type }], async (dir) => {
      const service = await VaultService.fromRepository(dir);
      const error = await assertRejects(() => service.list("broken"));
      assert(isVaultUnavailableError(error));
      assertEquals(error.code, "vault_type_unavailable");
      assertEquals(error.reason, "bundle import failed");
    });
  } finally {
    vaultTypeRegistry.ensureTypeLoaded = original;
  }
});
