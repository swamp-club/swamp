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
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import { configure, getConfig, type LogRecord, reset } from "@logtape/logtape";
import { JsonlVaultAuditRepository } from "../../infrastructure/persistence/jsonl_vault_audit_repository.ts";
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

const CANARY = "canary-secret-in-yaml";
const BAD_FILES: Record<string, string> = {
  "config of the wrong type":
    `id: bad\nname: broken\ntype: mock\nconfig: 7\ncreatedAt: "x"\n`,
  "YAML syntax error": `name: broken\nconfig:\n  token: [${CANARY}\n`,
};

async function writeBadFile(
  repoDir: string,
  content: string,
  file = "aa-bad.yaml",
): Promise<string> {
  const path = join(repoDir, "vaults", "mock", file);
  await Deno.writeTextFile(path, content);
  return path;
}

for (const [fault, content] of Object.entries(BAD_FILES)) {
  for (const [operation, run] of Object.entries(OPERATIONS)) {
    Deno.test(`VaultService.${operation}: beside a file with a ${fault}, a vault that did not load is unavailable`, async () => {
      await withVaults([{ name: "good", type: "mock" }], async (dir) => {
        const path = await writeBadFile(dir, content);
        const service = await VaultService.fromRepository(dir);
        const error = await assertRejects(() => run(service, "broken"));
        assert(isVaultUnavailableError(error));
        assertEquals(error.code, "vault_config_unreadable");
        assertStringIncludes(error.reason, path);
        assert(!error.message.includes(dir));
        assert(!error.message.includes(CANARY));
        assert(!/not found|vault create|good/.test(error.message));
      });
    });
  }
}

for (const file of ["aa-bad.yaml", "zz-bad.yaml"]) {
  Deno.test(`VaultService.fromRepository: healthy vaults work beside an unreadable ${file}`, async () => {
    await withVaults([
      { name: "good", type: "mock" },
      { name: "other", type: "mock" },
    ], async (dir) => {
      await writeBadFile(dir, BAD_FILES["YAML syntax error"], file);
      const service = await VaultService.fromRepository(dir);
      assertEquals(service.getVaultNames(), ["good", "other"]);
      await service.put("good", "K", "v");
      assertEquals(await service.get("good", "K"), "v");
      assertEquals(await service.has("good", "K"), true);
      assert((await service.list("good")).includes("K"));
      service.requireLoaded("good");
    });
  });
}

Deno.test("VaultService.fromRepository: an unreadable file keeps global providers, audit and the reserved-name message", async () => {
  const name = `_global-${crypto.randomUUID()}`;
  VaultService.registerGlobalProvider(
    name,
    "mock",
    new MockVaultProvider(name, { K: "v" }),
  );
  try {
    await withVaults([{ name: "good", type: "mock" }], async (dir) => {
      await writeBadFile(dir, BAD_FILES["YAML syntax error"]);
      const service = await VaultService.fromRepository(dir);
      assertEquals(await service.get(name, "K"), "v");
      const error = await assertRejects(() => service.get("_nowhere", "K"));
      assert(!isVaultUnavailableError(error));

      const appended: string[] = [];
      const original = JsonlVaultAuditRepository.prototype.append;
      JsonlVaultAuditRepository.prototype.append = (entry) => {
        appended.push(entry.vaultName);
        return Promise.resolve();
      };
      try {
        await service.put(name, "K", "v2");
      } finally {
        JsonlVaultAuditRepository.prototype.append = original;
      }
      assertEquals(appended, [name]);
    });
  } finally {
    VaultService.unregisterGlobalProvider(name);
  }
});

Deno.test("VaultService.implicitVaultRefusal: refuses only while a file is unreadable and no configured default is loaded", async () => {
  await withVaults([{ name: "good", type: "mock" }], async (dir) => {
    const refusal = async (defaultVaultName?: string) =>
      (await VaultService.fromRepository(dir, { defaultVaultName }))
        .implicitVaultRefusal();
    assertEquals(await refusal(), undefined);
    assertEquals(await refusal("broken"), undefined);

    const path = await writeBadFile(dir, BAD_FILES["YAML syntax error"]);
    assertEquals(await refusal("good"), undefined);
    for (const defaultVaultName of [undefined, "broken"]) {
      const error = await refusal(defaultVaultName);
      assert(isVaultUnavailableError(error));
      assertEquals(error.code, "vault_config_unreadable");
      assertStringIncludes(error.reason, path);
    }
  });
});

Deno.test("VaultService.recordConfigFailure: the first cause is kept, whatever its kind", async () => {
  const service = new VaultService();
  service.recordConfigFailure(new Error("disk gone"));
  service.recordConfigFailure(new Error("later"));
  const error = await assertRejects(() => service.get("v", "K"));
  assert(isVaultUnavailableError(error));
  assertEquals(error.reason, "disk gone");
});

Deno.test("VaultService.fromRepository: the warning names the unreadable file and never quotes it", async () => {
  const records: LogRecord[] = [];
  await withVaults([{ name: "good", type: "mock" }], async (dir) => {
    const path = await writeBadFile(dir, BAD_FILES["YAML syntax error"]);
    const previous = getConfig();
    await configure({
      reset: true,
      sinks: { capture: (record) => records.push(record) },
      loggers: [
        { category: [], sinks: ["capture"], lowestLevel: "debug" },
        { category: ["logtape", "meta"], sinks: [], lowestLevel: "error" },
      ],
    });
    try {
      await VaultService.fromRepository(dir);
    } finally {
      if (previous) await configure({ ...previous, reset: true });
      else await reset();
    }
    const text = records.map((r) => JSON.stringify([r.message, r.properties]))
      .join("\n");
    assert(
      records.some((r) => r.level === "warning" && r.message.includes(path)),
      text,
    );
    assert(!text.includes(CANARY));
  });
});

Deno.test("VaultService.unloadedVaultRefusal: a vault's own load failure is named before an unreadable file", async () => {
  await withVaults([
    { name: "good", type: "mock" },
    { name: "notype", type: unknownType() },
  ], async (dir) => {
    const whole = await VaultService.fromRepository(dir);
    whole.requireLoadedIfConfigsUnread("notype");
    whole.requireLoadedIfConfigsUnread("nowhere");
    assertEquals(whole.unloadedVaultRefusal("nowhere"), undefined);

    await writeBadFile(dir, BAD_FILES["YAML syntax error"]);
    const service = await VaultService.fromRepository(dir);
    const codeOf = (name: string) => service.unloadedVaultRefusal(name)?.code;
    assertEquals(codeOf("good"), undefined);
    assertEquals(codeOf("notype"), "vault_type_unavailable");
    assertEquals(codeOf("nowhere"), "vault_config_unreadable");
    assertEquals(codeOf("_reserved"), undefined);
    service.requireLoadedIfConfigsUnread("good");
    const error = assertThrows(() =>
      service.requireLoadedIfConfigsUnread("notype")
    );
    assert(isVaultUnavailableError(error));
    assertEquals(error.code, "vault_type_unavailable");
  });
});

Deno.test("VaultService.implicitUserVaultName: the loaded default or first vault, and none while a choice is refused", async () => {
  await withVaults([
    { name: "first", type: "mock" },
    { name: "second", type: "mock" },
  ], async (dir) => {
    const choice = async (defaultVaultName?: string) =>
      (await VaultService.fromRepository(dir, { defaultVaultName }))
        .implicitUserVaultName();
    assertEquals(await choice(), "first");
    assertEquals(await choice("second"), "second");
    await writeBadFile(dir, BAD_FILES["YAML syntax error"]);
    assertEquals(await choice(), undefined);
    assertEquals(await choice("second"), "second");
  });
});
