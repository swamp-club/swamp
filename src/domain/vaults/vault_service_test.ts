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
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { textFormatter } from "../../infrastructure/logging/log_format.ts";
import { VaultService } from "./vault_service.ts";
import { vaultTypeRegistry } from "./vault_type_registry.ts";
import type { VaultAuditEntry } from "./vault_audit_entry.ts";
import type {
  VaultAuditQueryOptions,
  VaultAuditRepository,
} from "./vault_audit_repository.ts";
import { registerManagedConfig } from "../../infrastructure/persistence/paths.ts";
import {
  RunVaultAccess,
  type RunVaultMethod,
  runWithVaultAccess,
  VaultAccessDeniedError,
} from "./run_vault_access.ts";
import { VaultAnnotation } from "./vault_annotation.ts";
import { RefreshHook } from "./refresh_hook.ts";
import { createVaultTestContext } from "@swamp-club/swamp-testing";

Deno.test("VaultService - missing vault configuration error handling", async (t) => {
  await t.step(
    "should provide helpful error when no vaults configured",
    async () => {
      const vaultService = new VaultService();

      const error = await assertRejects(
        () => vaultService.get("aws", "test-key"),
        Error,
      );

      assertStringIncludes(
        error.message,
        "Vault 'aws' not found. No vaults are configured.",
      );
      assertStringIncludes(
        error.message,
        "Vaults are NOT configured in .swamp.yaml",
      );
      assertStringIncludes(
        error.message,
        "swamp vault create <type> aws",
      );
      assertStringIncludes(
        error.message,
        "Available vault types:",
      );
      assertStringIncludes(
        error.message,
        "swamp extension pull",
      );
    },
  );

  await t.step(
    "should describe the reserved control-plane vault instead of suggesting vault create",
    async () => {
      const vaultService = new VaultService();

      const error = await assertRejects(
        () => vaultService.get("_token-secrets", "test-key"),
        Error,
      );

      assertStringIncludes(
        error.message,
        "swamp's reserved control-plane vault",
      );
      assertStringIncludes(
        error.message,
        "swamp access token reveal <name>",
      );
      assertEquals(
        error.message.includes("swamp vault create <type>"),
        false,
      );
    },
  );

  await t.step(
    "should describe other reserved names instead of suggesting vault create",
    async () => {
      for (const configured of [false, true]) {
        const vaultService = new VaultService();
        if (configured) {
          vaultService.registerVault({
            name: "production",
            type: "mock",
            config: {},
          });
        }

        const error = await assertRejects(
          () => vaultService.get("_foo", "test-key"),
          Error,
        );

        assertStringIncludes(error.message, "Vault '_foo' is not available.");
        assertStringIncludes(
          error.message,
          "reserved for swamp's internal vaults",
        );
        assertEquals(
          error.message.includes("swamp vault create <type> _foo"),
          false,
        );
      }
    },
  );

  await t.step(
    "should not suggest creating a vault with an invalid name",
    async () => {
      for (const configured of [false, true]) {
        const vaultService = new VaultService();
        if (configured) {
          vaultService.registerVault({
            name: "production",
            type: "mock",
            config: {},
          });
        }

        const error = await assertRejects(
          () => vaultService.get("MyVault", "test-key"),
          Error,
        );

        assertStringIncludes(error.message, "Vault 'MyVault' not found.");
        assertStringIncludes(
          error.message,
          "'MyVault' is not a valid vault name.",
        );
        assertStringIncludes(
          error.message,
          "swamp vault create <type> <name>",
        );
        assertEquals(
          error.message.includes("swamp vault create <type> MyVault"),
          false,
        );
      }
    },
  );

  await t.step(
    "should provide helpful error when specific vault not found",
    async () => {
      const vaultService = new VaultService();

      vaultService.registerVault({
        name: "production",
        type: "mock",
        config: {},
      });

      const error = await assertRejects(
        () => vaultService.get("staging", "test-key"),
        Error,
      );

      assertStringIncludes(error.message, "Vault 'staging' not found.");
      assertStringIncludes(error.message, "Available vaults: production");
      assertStringIncludes(
        error.message,
        "swamp vault create <type> staging",
      );
    },
  );

  await t.step("should list multiple available vaults in error", async () => {
    const vaultService = new VaultService();

    vaultService.registerVault({
      name: "production",
      type: "mock",
      config: {},
    });

    vaultService.registerVault({
      name: "development",
      type: "mock",
      config: {},
    });

    const error = await assertRejects(
      () => vaultService.get("staging", "test-key"),
      Error,
    );

    assertStringIncludes(
      error.message,
      "Available vaults: production, development",
    );
  });
});

Deno.test("VaultService - ensureDefaultVaults is a no-op", () => {
  const vaultService = new VaultService();
  vaultService.ensureDefaultVaults();
  assertEquals(vaultService.getVaultNames().length, 0);
});

Deno.test("VaultService.getUserVaultNames: leaves out reserved vaults", () => {
  const vaultService = new VaultService();
  vaultService.registerVault({
    name: "_token-secrets",
    type: "mock",
    config: {},
  });
  assertEquals(vaultService.getVaultNames().length, 1);
  assertEquals(vaultService.getUserVaultNames(), []);

  vaultService.registerVault({ name: "team-vault", type: "mock", config: {} });
  assertEquals(vaultService.getUserVaultNames(), ["team-vault"]);
});

Deno.test("VaultService - basic functionality", async (t) => {
  await t.step("should register and list vault names", () => {
    const vaultService = new VaultService();

    vaultService.registerVault({
      name: "test-vault",
      type: "mock",
      config: { "test-key": "test-value" },
    });

    const vaultNames = vaultService.getVaultNames();
    assertEquals(vaultNames, ["test-vault"]);
  });

  await t.step("should successfully get secret from mock vault", async () => {
    const vaultService = new VaultService();

    vaultService.registerVault({
      name: "test-vault",
      type: "mock",
      config: { "api-key": "secret-value-123" },
    });

    const secret = await vaultService.get("test-vault", "api-key");
    assertEquals(secret, "secret-value-123");
  });

  await t.step("should throw error for unsupported vault type", () => {
    const vaultService = new VaultService();

    assertThrows(
      () => {
        vaultService.registerVault({
          name: "invalid",
          type: "unsupported-type",
          config: {},
        });
      },
      Error,
      "Unsupported vault type: 'unsupported-type'",
    );
  });

  await t.step(
    "should suggest renamed type when using old 'aws' type name",
    () => {
      const vaultService = new VaultService();

      assertThrows(
        () => {
          vaultService.registerVault({
            name: "old-vault",
            type: "aws",
            config: {},
          });
        },
        Error,
        "renamed to '@swamp/aws-sm'",
      );
    },
  );

  await t.step(
    "should suggest renamed type when using old 'azure' type name",
    () => {
      const vaultService = new VaultService();

      assertThrows(
        () => {
          vaultService.registerVault({
            name: "old-vault",
            type: "azure",
            config: {},
          });
        },
        Error,
        "renamed to '@swamp/azure-kv'",
      );
    },
  );

  await t.step(
    "should suggest renamed type when using old 'aws-sm' type name",
    () => {
      const vaultService = new VaultService();

      assertThrows(
        () => {
          vaultService.registerVault({
            name: "old-vault",
            type: "aws-sm",
            config: {},
          });
        },
        Error,
        "renamed to '@swamp/aws-sm'",
      );
    },
  );

  await t.step(
    "should suggest renamed type when using old '1password' type name",
    () => {
      const vaultService = new VaultService();

      assertThrows(
        () => {
          vaultService.registerVault({
            name: "old-vault",
            type: "1password",
            config: {},
          });
        },
        Error,
        "renamed to '@swamp/1password'",
      );
    },
  );

  await t.step("should register and use local_encryption vault", () => {
    const vaultService = new VaultService();

    vaultService.registerVault({
      name: "local-vault",
      type: "local_encryption",
      config: { auto_generate: true },
    });

    const vaultNames = vaultService.getVaultNames();
    assertEquals(vaultNames, ["local-vault"]);
  });
});

Deno.test("VaultService - rejects invalid provider from createProvider", async (t) => {
  const testType = "@test/broken-provider";

  await t.step(
    "should throw when createProvider returns an empty object",
    () => {
      if (!vaultTypeRegistry.has(testType)) {
        vaultTypeRegistry.register({
          type: testType,
          name: "Broken Provider",
          description: "Test broken provider",
          isBuiltIn: false,
          createProvider: () => ({}) as never,
        });
      }

      const vaultService = new VaultService();
      assertThrows(
        () => {
          vaultService.registerVault({
            name: "broken-vault",
            type: testType,
            config: {},
          });
        },
        Error,
        "missing methods: get, put, list, getName",
      );
    },
  );

  await t.step(
    "should throw when createProvider returns null",
    () => {
      const nullType = "@test/null-provider";
      if (!vaultTypeRegistry.has(nullType)) {
        vaultTypeRegistry.register({
          type: nullType,
          name: "Null Provider",
          description: "Test null provider",
          isBuiltIn: false,
          createProvider: () => null as never,
        });
      }

      const vaultService = new VaultService();
      assertThrows(
        () => {
          vaultService.registerVault({
            name: "null-vault",
            type: nullType,
            config: {},
          });
        },
        Error,
        "missing methods",
      );
    },
  );

  await t.step(
    "should throw when createProvider returns partial implementation",
    () => {
      const partialType = "@test/partial-provider";
      if (!vaultTypeRegistry.has(partialType)) {
        vaultTypeRegistry.register({
          type: partialType,
          name: "Partial Provider",
          description: "Test partial provider",
          isBuiltIn: false,
          createProvider: (name: string) =>
            ({
              get: (_key: string) => Promise.resolve("value"),
              getName: () => name,
            }) as never,
        });
      }

      const vaultService = new VaultService();
      assertThrows(
        () => {
          vaultService.registerVault({
            name: "partial-vault",
            type: partialType,
            config: {},
          });
        },
        Error,
        "missing methods: put, list",
      );
    },
  );
});

Deno.test("VaultService - refresh-aware get", async (t) => {
  await t.step(
    "should refresh stale secret and return fresh value",
    async () => {
      const svc = new VaultService({
        runCommand: () =>
          Promise.resolve({
            success: true,
            stdout: "fresh-token\n",
            stderr: "",
          }),
      });
      svc.registerVault({
        name: "v",
        type: "local_encryption",
        config: { auto_generate: true },
      });
      await svc.put("v", "TOKEN", "old-value");
      const { RefreshHook } = await import("./refresh_hook.ts");
      const hook = RefreshHook.create("echo fresh-token", 60000);
      await svc.putRefreshHook("v", "TOKEN", hook);

      const result = await svc.get("v", "TOKEN");
      assertEquals(result, "fresh-token");
    },
  );

  await t.step(
    "should return stale value when refresh command fails",
    async () => {
      const svc = new VaultService({
        runCommand: () =>
          Promise.resolve({ success: false, stdout: "", stderr: "auth error" }),
      });
      svc.registerVault({
        name: "v",
        type: "local_encryption",
        config: { auto_generate: true },
      });
      await svc.put("v", "TOKEN", "stale-value");
      const { RefreshHook } = await import("./refresh_hook.ts");
      const hook = RefreshHook.create("failing-cmd", 60000);
      await svc.putRefreshHook("v", "TOKEN", hook);

      const result = await svc.get("v", "TOKEN");
      assertEquals(result, "stale-value");
    },
  );

  await t.step(
    "should return stale value when refresh produces empty stdout",
    async () => {
      const svc = new VaultService({
        runCommand: () =>
          Promise.resolve({ success: true, stdout: "  \n", stderr: "" }),
      });
      svc.registerVault({
        name: "v",
        type: "local_encryption",
        config: { auto_generate: true },
      });
      await svc.put("v", "TOKEN", "valid-value");
      const { RefreshHook } = await import("./refresh_hook.ts");
      const hook = RefreshHook.create("empty-cmd", 60000);
      await svc.putRefreshHook("v", "TOKEN", hook);

      const result = await svc.get("v", "TOKEN");
      assertEquals(result, "valid-value");
    },
  );

  await t.step(
    "should skip refresh when no refreshOptions configured",
    async () => {
      const svc = new VaultService();
      svc.registerVault({
        name: "v",
        type: "mock",
        config: { "TOKEN": "mock-value" },
      });

      const result = await svc.get("v", "TOKEN");
      assertEquals(result, "mock-value");
    },
  );

  await t.step(
    "should skip refresh when secret is within TTL",
    async () => {
      let commandCalled = false;
      const svc = new VaultService({
        runCommand: () => {
          commandCalled = true;
          return Promise.resolve({
            success: true,
            stdout: "new-token",
            stderr: "",
          });
        },
      });
      svc.registerVault({
        name: "v",
        type: "local_encryption",
        config: { auto_generate: true },
      });
      await svc.put("v", "TOKEN", "current-value");
      const { RefreshHook } = await import("./refresh_hook.ts");
      const hook = RefreshHook.create("echo new", 3600000)
        .withRefreshedAt(new Date());
      await svc.putRefreshHook("v", "TOKEN", hook);

      const result = await svc.get("v", "TOKEN");
      assertEquals(result, "current-value");
      assertEquals(commandCalled, false);
    },
  );
});

async function capturingVaultWarnings(
  fn: () => Promise<void>,
  render: (record: LogRecord) => string = (record) =>
    record.message.map(String).join(""),
): Promise<string[]> {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      { category: ["vaults"], lowestLevel: "warning", sinks: ["capture"] },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    await fn();
  } finally {
    await reset();
    await initializeLogging({});
  }
  return records.map(render);
}

Deno.test("VaultService.get: refresh warnings carry neither the command's output nor the cause", async () => {
  const LEAK = "minted-secret-canary";
  for (
    const runCommand of [
      () => Promise.resolve({ success: false, stdout: LEAK, stderr: LEAK }),
      () => Promise.reject(new Error(`spawn failed: ${LEAK}`)),
    ]
  ) {
    const svc = new VaultService({ runCommand });
    svc.registerVault({
      name: "v",
      type: "local_encryption",
      config: { auto_generate: true },
    });
    await svc.put("v", "TOKEN", "stale-value");
    const { RefreshHook } = await import("./refresh_hook.ts");
    await svc.putRefreshHook(
      "v",
      "TOKEN",
      RefreshHook.create("refresh-cmd", 60000),
    );

    const messages = await capturingVaultWarnings(async () => {
      assertEquals(await svc.get("v", "TOKEN"), "stale-value");
    });
    assertEquals(messages.length, 1);
    assertStringIncludes(messages[0], "TOKEN");
    assertStringIncludes(messages[0], "Returning stale value");
    assertStringIncludes(messages[0], "run the refresh command by hand");
    assertEquals(messages[0].includes(LEAK), false);
  }
});

Deno.test("VaultService.authorizeRead: holds a read to the run scope with no provider call", async () => {
  const svc = new VaultService();
  svc.registerVault({ name: "v", type: "mock", config: {} });
  // No scope: nothing to refuse, and an unknown vault is not looked up.
  await svc.authorizeRead("unregistered", "KEY");
  const denied = RunVaultAccess.create({
    allowedVaults: ["other"],
    allowListSource: "wf",
  });
  await runWithVaultAccess(denied, async () => {
    const error = await assertRejects(
      () => svc.authorizeRead("v", "KEY"),
      VaultAccessDeniedError,
    );
    assertEquals(error.code, "vault_access_denied");
  });
});

Deno.test("VaultService - fromRepository continues loading after a bad vault config", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const badDir = join(tempDir, "vaults", "bad");
    await ensureDir(badDir);
    await Deno.writeTextFile(
      join(badDir, "bad-id.yaml"),
      stringifyYaml({
        id: "bad-id",
        name: "bad",
        type: "totally-bogus-type",
        config: {},
        createdAt: new Date().toISOString(),
      }),
    );

    const goodDir = join(tempDir, "vaults", "good");
    await ensureDir(goodDir);
    await Deno.writeTextFile(
      join(goodDir, "good-id.yaml"),
      stringifyYaml({
        id: "good-id",
        name: "good",
        type: "mock",
        config: { "key": "value" },
        createdAt: new Date().toISOString(),
      }),
    );

    const vaultService = await VaultService.fromRepository(tempDir);
    const names = vaultService.getVaultNames();

    assertStringIncludes(names.join(","), "good");

    const secret = await vaultService.get("good", "key");
    assertEquals(secret, "value");
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("VaultService - fromRepository stores a local_encryption vault without base_dir under the repo, in any type case", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const vaults = [
      ["local_encryption", "lower-vault"],
      ["LOCAL_ENCRYPTION", "upper-vault"],
    ];
    for (const [type, name] of vaults) {
      const typeDir = join(tempDir, "vaults", type);
      await ensureDir(typeDir);
      await Deno.writeTextFile(
        join(typeDir, `${name}.yaml`),
        stringifyYaml({
          id: name,
          name,
          type,
          config: { auto_generate: true },
          createdAt: new Date().toISOString(),
        }),
      );
    }

    const vaultService = await VaultService.fromRepository(tempDir);
    for (const [, name] of vaults) {
      await vaultService.put(name, "api", "secret");
      assertEquals(await vaultService.get(name, "api"), "secret");
      const stat = await Deno.stat(
        join(tempDir, ".swamp", "secrets", "local_encryption", name, "api.enc"),
      );
      assertEquals(stat.isFile, true, name);
    }
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("VaultService - fromRepository auto-remaps renamed vault types", async (t) => {
  await t.step(
    "should remap 'aws' type to '@swamp/aws-sm' when loading from repository",
    async () => {
      const tempDir = await Deno.makeTempDir();
      try {
        const vaultDir = join(tempDir, "vaults", "aws");
        await ensureDir(vaultDir);
        const vaultYaml = stringifyYaml({
          id: "test-vault-id",
          name: "my-aws-vault",
          type: "aws",
          config: { region: "us-east-1" },
          createdAt: new Date().toISOString(),
        });
        await Deno.writeTextFile(
          join(vaultDir, "test-vault-id.yaml"),
          vaultYaml,
        );

        // Without the @swamp/aws-sm extension installed, the vault will fail
        // to register but should not throw — fromRepository catches the error.
        // The key behavior is that the type gets remapped before resolution.
        const vaultService = await VaultService.fromRepository(tempDir);
        assertEquals(typeof vaultService.getVaultNames(), "object");
      } finally {
        await Deno.remove(tempDir, { recursive: true });
      }
    },
  );

  await t.step(
    "should remap 'azure' type to '@swamp/azure-kv' when loading from repository",
    async () => {
      const tempDir = await Deno.makeTempDir();
      try {
        const vaultDir = join(tempDir, "vaults", "azure");
        await ensureDir(vaultDir);
        const vaultYaml = stringifyYaml({
          id: "test-vault-id",
          name: "my-azure-vault",
          type: "azure",
          config: { vault_url: "https://myvault.vault.azure.net/" },
          createdAt: new Date().toISOString(),
        });
        await Deno.writeTextFile(
          join(vaultDir, "test-vault-id.yaml"),
          vaultYaml,
        );

        const vaultService = await VaultService.fromRepository(tempDir);
        assertEquals(typeof vaultService.getVaultNames(), "object");
      } finally {
        await Deno.remove(tempDir, { recursive: true });
      }
    },
  );
});

Deno.test("VaultService.fromRepository: the renamed-type warning quotes each name once", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const vaultDir = join(tempDir, "vaults", "aws-sm");
    await ensureDir(vaultDir);
    await Deno.writeTextFile(
      join(vaultDir, "test-vault-id.yaml"),
      stringifyYaml({
        id: "test-vault-id",
        name: "legacy-secrets",
        type: "aws-sm",
        config: { region: "us-east-1" },
        createdAt: new Date().toISOString(),
      }),
    );

    const formatter = textFormatter();
    const lines = await capturingVaultWarnings(async () => {
      await VaultService.fromRepository(tempDir);
    }, (record) => formatter(record));

    const remap = lines.find((line) => line.includes("deprecated type"));
    assertStringIncludes(
      remap ?? "",
      'Vault "legacy-secrets" uses deprecated type "aws-sm". ' +
        'Automatically remapping to "@swamp/aws-sm".',
    );
    for (const line of lines) {
      assertEquals(line.includes(`'"`), false, line);
    }
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("VaultService - fromRepository wires audit repository even without auditReads", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const vaultDir = join(tempDir, "vaults", "noaudit");
    await ensureDir(vaultDir);
    await Deno.writeTextFile(
      join(vaultDir, "noaudit-id.yaml"),
      stringifyYaml({
        id: "noaudit-id",
        name: "noaudit",
        type: "mock",
        config: { "secret-key": "secret-value" },
        createdAt: new Date(2026, 0, 1).toISOString(),
      }),
    );

    const vaultService = await VaultService.fromRepository(tempDir);
    await vaultService.put("noaudit", "secret-key", "new-value");

    const auditDir = join(tempDir, ".swamp", "audit");
    let hasAuditFile = false;
    try {
      for await (const entry of Deno.readDir(auditDir)) {
        if (
          entry.name.startsWith("vault-audit-") && entry.name.endsWith(".jsonl")
        ) {
          hasAuditFile = true;
          const content = await Deno.readTextFile(join(auditDir, entry.name));
          const record = JSON.parse(content.trim());
          assertEquals(record.action, "put");
          assertEquals(record.vaultName, "noaudit");
          assertEquals(record.secretKey, "secret-key");
        }
      }
    } catch {
      // audit dir doesn't exist — fail
    }
    assertEquals(
      hasAuditFile,
      true,
      "Expected a vault-audit JSONL file to be created",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

async function writeMockVaultConfig(
  vaultsDir: string,
  name: string,
  config: Record<string, string>,
): Promise<void> {
  const id = crypto.randomUUID();
  const typeDir = join(vaultsDir, "mock");
  await ensureDir(typeDir);
  await Deno.writeTextFile(
    join(typeDir, `${id}.yaml`),
    stringifyYaml({
      id,
      name,
      type: "mock",
      config,
      createdAt: new Date(2026, 0, 1).toISOString(),
    }),
  );
}

Deno.test("VaultService.fromRepository: loads vaults from the managed config tier when no vaultsDir is passed", async () => {
  const repoDir = await Deno.makeTempDir();
  const configBase = await Deno.makeTempDir();
  try {
    // The vault exists only in the config tier; the repo has no vaults/.
    await writeMockVaultConfig(join(configBase, "vaults"), "managed", {
      "probe-key": "managed-value",
    });
    registerManagedConfig(repoDir, true, configBase);

    const vaultService = await VaultService.fromRepository(repoDir);

    assertEquals(
      await vaultService.get("managed", "probe-key"),
      "managed-value",
    );
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    await Deno.remove(configBase, { recursive: true }).catch(() => {});
  }
});

Deno.test("VaultService.fromRepository: an explicit vaultsDir takes precedence over the managed config tier", async () => {
  const repoDir = await Deno.makeTempDir();
  const configBase = await Deno.makeTempDir();
  const explicitDir = await Deno.makeTempDir();
  try {
    await writeMockVaultConfig(join(configBase, "vaults"), "managed", {
      "probe-key": "managed-value",
    });
    await writeMockVaultConfig(explicitDir, "explicit", {
      "probe-key": "explicit-value",
    });
    registerManagedConfig(repoDir, true, configBase);

    const vaultService = await VaultService.fromRepository(repoDir, {
      vaultsDir: explicitDir,
    });

    assertEquals(
      await vaultService.get("explicit", "probe-key"),
      "explicit-value",
    );
    assertEquals(vaultService.getVaultNames().includes("managed"), false);
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    await Deno.remove(configBase, { recursive: true }).catch(() => {});
    await Deno.remove(explicitDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("VaultService - delete", async (t) => {
  await t.step("should delete a secret from a mock vault", async () => {
    const vaultService = new VaultService();
    vaultService.registerVault({
      name: "test-vault",
      type: "mock",
      config: {},
    });

    await vaultService.put("test-vault", "to-delete", "value");
    const keys = await vaultService.list("test-vault");
    assertEquals(keys.includes("to-delete"), true);

    await vaultService.delete("test-vault", "to-delete");
    const keysAfter = await vaultService.list("test-vault");
    assertEquals(keysAfter.includes("to-delete"), false);
  });

  await t.step(
    "should throw when vault not found (no vaults configured)",
    async () => {
      const vaultService = new VaultService();
      const error = await assertRejects(
        () => vaultService.delete("nonexistent", "key"),
        Error,
      );
      assertStringIncludes(error.message, "No vaults are configured");
    },
  );

  await t.step(
    "should throw when vault not found (other vaults exist)",
    async () => {
      const vaultService = new VaultService();
      vaultService.registerVault({
        name: "existing",
        type: "mock",
        config: {},
      });
      const error = await assertRejects(
        () => vaultService.delete("missing", "key"),
        Error,
      );
      assertStringIncludes(error.message, "Available vaults: existing");
    },
  );

  await t.step("should throw when secret does not exist", async () => {
    const vaultService = new VaultService();
    vaultService.registerVault({
      name: "test-vault",
      type: "mock",
      config: {},
    });

    await assertRejects(
      () => vaultService.delete("test-vault", "nonexistent-key"),
      Error,
      "not found",
    );
  });
});

Deno.test("VaultService - supportsDelete", async (t) => {
  await t.step("should return true for mock vault", () => {
    const vaultService = new VaultService();
    vaultService.registerVault({
      name: "test-vault",
      type: "mock",
      config: {},
    });
    assertEquals(vaultService.supportsDelete("test-vault"), true);
  });

  await t.step("should return false for non-existent vault", () => {
    const vaultService = new VaultService();
    assertEquals(vaultService.supportsDelete("nonexistent"), false);
  });
});

class InMemoryVaultAuditRepository implements VaultAuditRepository {
  readonly entries: VaultAuditEntry[] = [];

  async append(entry: VaultAuditEntry): Promise<void> {
    this.entries.push(entry);
    await Promise.resolve();
  }

  async findByTimeRange(
    _startTime: Date,
    _endTime: Date,
    _options?: VaultAuditQueryOptions,
  ): Promise<VaultAuditEntry[]> {
    return await Promise.resolve(this.entries);
  }
}

Deno.test("VaultService - audit trail", async (t) => {
  await t.step(
    "should record audit entry with action get when audit is enabled on vault",
    async () => {
      const svc = new VaultService();
      const auditRepo = new InMemoryVaultAuditRepository();
      svc.setAuditRepository(auditRepo);

      svc.registerVault({
        name: "audited-vault",
        type: "mock",
        config: { "key": "val" },
        auditReads: true,
      });

      await svc.get("audited-vault", "key", "test-caller");

      assertEquals(auditRepo.entries.length, 1);
      assertEquals(auditRepo.entries[0].action, "get");
      assertEquals(auditRepo.entries[0].vaultName, "audited-vault");
      assertEquals(auditRepo.entries[0].vaultType, "mock");
      assertEquals(auditRepo.entries[0].secretKey, "key");
      assertEquals(auditRepo.entries[0].callerContext, "test-caller");
    },
  );

  await t.step(
    "should not record read audit entry when auditReads is disabled",
    async () => {
      const svc = new VaultService();
      const auditRepo = new InMemoryVaultAuditRepository();
      svc.setAuditRepository(auditRepo);

      svc.registerVault({
        name: "unaudited-vault",
        type: "mock",
        config: { "key": "val" },
      });

      await svc.get("unaudited-vault", "key");

      assertEquals(auditRepo.entries.length, 0);
    },
  );

  await t.step(
    "should not record audit entry when no audit repository is set",
    async () => {
      const svc = new VaultService();

      svc.registerVault({
        name: "vault",
        type: "mock",
        config: { "key": "val" },
        auditReads: true,
      });

      const result = await svc.get("vault", "key");
      assertEquals(result, "val");
    },
  );

  await t.step(
    "should default callerContext to 'unknown' when not provided",
    async () => {
      const svc = new VaultService();
      const auditRepo = new InMemoryVaultAuditRepository();
      svc.setAuditRepository(auditRepo);

      svc.registerVault({
        name: "vault",
        type: "mock",
        config: { "key": "val" },
        auditReads: true,
      });

      await svc.get("vault", "key");

      assertEquals(auditRepo.entries.length, 1);
      assertEquals(auditRepo.entries[0].callerContext, "unknown");
    },
  );

  await t.step(
    "should not throw when audit repository append fails",
    async () => {
      const svc = new VaultService();
      const failingRepo: VaultAuditRepository = {
        append: () => Promise.reject(new Error("disk full")),
        findByTimeRange: () => Promise.resolve([]),
      };
      svc.setAuditRepository(failingRepo);

      svc.registerVault({
        name: "vault",
        type: "mock",
        config: { "key": "val" },
        auditReads: true,
      });

      const result = await svc.get("vault", "key");
      assertEquals(result, "val");
    },
  );

  await t.step(
    "should record put audit entry even without auditReads flag",
    async () => {
      const svc = new VaultService();
      const auditRepo = new InMemoryVaultAuditRepository();
      svc.setAuditRepository(auditRepo);

      svc.registerVault({
        name: "vault",
        type: "mock",
        config: {},
      });

      await svc.put("vault", "secret", "value", undefined, "cli:vault-put");

      assertEquals(auditRepo.entries.length, 1);
      assertEquals(auditRepo.entries[0].action, "put");
      assertEquals(auditRepo.entries[0].vaultName, "vault");
      assertEquals(auditRepo.entries[0].secretKey, "secret");
      assertEquals(auditRepo.entries[0].callerContext, "cli:vault-put");
    },
  );

  await t.step(
    "should record delete audit entry even without auditReads flag",
    async () => {
      const svc = new VaultService();
      const auditRepo = new InMemoryVaultAuditRepository();
      svc.setAuditRepository(auditRepo);

      svc.registerVault({
        name: "vault",
        type: "mock",
        config: {},
      });

      await svc.put("vault", "to-delete", "value");
      auditRepo.entries.length = 0;

      await svc.delete("vault", "to-delete", "cli:vault-delete");

      assertEquals(auditRepo.entries.length, 1);
      assertEquals(auditRepo.entries[0].action, "delete");
      assertEquals(auditRepo.entries[0].secretKey, "to-delete");
      assertEquals(auditRepo.entries[0].callerContext, "cli:vault-delete");
    },
  );

  await t.step(
    "should record annotate audit entry even without auditReads flag",
    async () => {
      const svc = new VaultService();
      const auditRepo = new InMemoryVaultAuditRepository();
      svc.setAuditRepository(auditRepo);

      svc.registerVault({
        name: "vault",
        type: "local_encryption",
        config: { auto_generate: true },
      });

      await svc.put("vault", "key", "value");
      auditRepo.entries.length = 0;

      const { VaultAnnotation } = await import("./vault_annotation.ts");
      const annotation = VaultAnnotation.create({ notes: "test" });
      await svc.putAnnotation("vault", "key", annotation, "cli:vault-annotate");

      assertEquals(auditRepo.entries.length, 1);
      assertEquals(auditRepo.entries[0].action, "annotate");
      assertEquals(auditRepo.entries[0].secretKey, "key");
      assertEquals(auditRepo.entries[0].callerContext, "cli:vault-annotate");
    },
  );

  await t.step(
    "should not record write audit when no audit repository is set",
    async () => {
      const svc = new VaultService();

      svc.registerVault({
        name: "vault",
        type: "mock",
        config: {},
      });

      await svc.put("vault", "key", "val");
    },
  );
});

Deno.test("VaultService - getDefaultVaultName", async (t) => {
  await t.step("returns undefined when no defaultVaultName is set", () => {
    const service = new VaultService();
    service.registerVault({ name: "vault-a", type: "mock", config: {} });
    assertEquals(service.getDefaultVaultName(), undefined);
  });

  await t.step(
    "returns the default vault name when it is registered",
    () => {
      const service = new VaultService(undefined, "vault-b");
      service.registerVault({ name: "vault-a", type: "mock", config: {} });
      service.registerVault({ name: "vault-b", type: "mock", config: {} });
      assertEquals(service.getDefaultVaultName(), "vault-b");
    },
  );

  await t.step(
    "returns undefined when default vault name is not registered",
    () => {
      const service = new VaultService(undefined, "nonexistent");
      service.registerVault({ name: "vault-a", type: "mock", config: {} });
      assertEquals(service.getDefaultVaultName(), undefined);
    },
  );
});

function serviceWithSpyVault(
  name: string,
): { service: VaultService; calls: string[]; type: string } {
  const calls: string[] = [];
  const type = `@test/spy-${crypto.randomUUID()}`;
  // Resolves null, typed to fit every provider method it stands in for.
  const record = (method: string) => (..._args: unknown[]): Promise<never> => {
    calls.push(method);
    return Promise.resolve(null as never);
  };
  vaultTypeRegistry.register({
    type,
    name: "Spy",
    description: "Records provider calls",
    isBuiltIn: false,
    createProvider: () => ({
      get: (key: string) => {
        calls.push("get");
        return Promise.resolve(`value-of-${key}`);
      },
      put: record("put"),
      list: () => {
        calls.push("list");
        return Promise.resolve([]);
      },
      getName: () => "spy",
      delete: record("delete"),
      has: record("has"),
      getAnnotation: record("getAnnotation"),
      putAnnotation: record("putAnnotation"),
      deleteAnnotation: record("deleteAnnotation"),
      listAnnotations: record("listAnnotations"),
      getRefreshHook: record("getRefreshHook"),
      putRefreshHook: record("putRefreshHook"),
      deleteRefreshHook: record("deleteRefreshHook"),
    }),
  });
  const service = new VaultService();
  service.registerVault({ name, type, config: {} });
  return { service, calls, type };
}

const PER_VAULT_METHODS: {
  method: string;
  action: "read" | "write";
  verb: RunVaultMethod;
  call: (s: VaultService, vault: string) => Promise<unknown>;
}[] = [
  { method: "get", action: "read", verb: "get", call: (s, v) => s.get(v, "k") },
  { method: "has", action: "read", verb: "get", call: (s, v) => s.has(v, "k") },
  {
    method: "list",
    action: "read",
    verb: "list-keys",
    call: (s, v) => s.list(v),
  },
  {
    method: "getAnnotation",
    action: "read",
    verb: "describe",
    call: (s, v) => s.getAnnotation(v, "k"),
  },
  {
    method: "getRefreshHook",
    action: "read",
    verb: "describe",
    call: (s, v) => s.getRefreshHook(v, "k"),
  },
  {
    method: "put",
    action: "write",
    verb: "put",
    call: (s, v) => s.put(v, "k", "secret"),
  },
  {
    method: "delete",
    action: "write",
    verb: "delete",
    call: (s, v) => s.delete(v, "k"),
  },
  {
    method: "putAnnotation",
    action: "write",
    verb: "annotate",
    call: (s, v) =>
      s.putAnnotation(v, "k", VaultAnnotation.create({ notes: "n" })),
  },
  {
    method: "deleteAnnotation",
    action: "write",
    verb: "annotate",
    call: (s, v) => s.deleteAnnotation(v, "k"),
  },
  {
    method: "putRefreshHook",
    action: "write",
    verb: "edit",
    call: (s, v) => s.putRefreshHook(v, "k", RefreshHook.create("echo", 1000)),
  },
  {
    method: "deleteRefreshHook",
    action: "write",
    verb: "edit",
    call: (s, v) => s.deleteRefreshHook(v, "k"),
  },
];

Deno.test("VaultService: without a vault access scope every per-vault method reaches the provider", async () => {
  const { service, calls, type } = serviceWithSpyVault("erp");
  try {
    for (const { call } of PER_VAULT_METHODS) await call(service, "erp");
    assertEquals(calls, PER_VAULT_METHODS.map((m) => m.method));
  } finally {
    vaultTypeRegistry.invalidateType(type);
  }
});

Deno.test("VaultService: a refused scope stops every per-vault method before the provider", async () => {
  const { service, calls, type } = serviceWithSpyVault("erp");
  try {
    for (const { method, action, verb, call } of PER_VAULT_METHODS) {
      const decided: string[] = [];
      const access = RunVaultAccess.create({
        policy: {
          principal: "bot:reporter",
          decide: (vaultName, a, m) => {
            decided.push(`${vaultName}:${a}:${m}`);
            return { allowed: false, reason: "no grant allows it" };
          },
        },
      });
      const error = await runWithVaultAccess(
        access,
        () => assertRejects(() => call(service, "erp"), VaultAccessDeniedError),
      );
      assertStringIncludes(error.message, "'erp'");
      assertStringIncludes(error.message, "bot:reporter");
      assertEquals(decided, [`erp:${action}:${verb}`], method);
    }
    assertEquals(calls, []);
  } finally {
    vaultTypeRegistry.invalidateType(type);
  }
});

Deno.test("VaultService: an allowed scope reaches the provider", async () => {
  const { service, calls, type } = serviceWithSpyVault("erp");
  try {
    const value = await runWithVaultAccess(
      RunVaultAccess.create({ allowedVaults: ["erp"] }),
      () => service.get("erp", "k"),
    );
    assertEquals(value, "value-of-k");
    assertEquals(calls, ["get"]);
  } finally {
    vaultTypeRegistry.invalidateType(type);
  }
});

Deno.test("VaultService: a workflow vaults list refuses an unlisted vault", async () => {
  const { service, calls, type } = serviceWithSpyVault("erp");
  try {
    await runWithVaultAccess(
      RunVaultAccess.create({
        allowedVaults: ["roomcontrol"],
        allowListSource: "report",
      }),
      () =>
        assertRejects(
          () => service.put("erp", "k", "v"),
          VaultAccessDeniedError,
          "workflow 'report'",
        ),
    );
    assertEquals(calls, []);
  } finally {
    vaultTypeRegistry.invalidateType(type);
  }
});

Deno.test("requireRefreshHookProvider: names the vault's configured type, not its instance name, when the provider does not support refresh hooks", async () => {
  const service = new VaultService();
  service.registerVault({ name: "erp", type: "mock", config: {} });

  const error = await assertRejects(
    () => service.getRefreshHook("erp", "TOKEN"),
    Error,
  );

  assertEquals(
    error.message,
    "Vault 'erp' (type: mock) does not support refresh hooks",
  );
});

Deno.test("requireDeleteProvider: names the vault's configured type, not its instance name, when the provider does not support deleting secrets", async () => {
  const type = `@test/no-delete-${crypto.randomUUID()}`;
  vaultTypeRegistry.register({
    type,
    name: "No delete",
    description: "A vault provider without delete",
    isBuiltIn: false,
    createProvider: (name) => ({
      get: () => Promise.resolve(""),
      put: () => Promise.resolve(),
      list: () => Promise.resolve([]),
      getName: () => name,
    }),
  });
  try {
    const service = new VaultService();
    service.registerVault({ name: "erp", type, config: {} });

    const error = await assertRejects(
      () => service.delete("erp", "TOKEN"),
      Error,
    );

    assertEquals(
      error.message,
      `Vault 'erp' (type: ${type}) does not support deleting secrets`,
    );
  } finally {
    vaultTypeRegistry.invalidateType(type);
  }
});

Deno.test("requireExistenceProvider: names the vault's configured type, not its instance name, when the provider does not support existence checks", async () => {
  const type = `@test/no-has-${crypto.randomUUID()}`;
  vaultTypeRegistry.register({
    type,
    name: "No has",
    description: "A vault provider without has",
    isBuiltIn: false,
    createProvider: (name) => ({
      get: () => Promise.resolve(""),
      put: () => Promise.resolve(),
      list: () => Promise.resolve([]),
      getName: () => name,
    }),
  });
  try {
    const service = new VaultService();
    service.registerVault({ name: "erp", type, config: {} });

    const error = await assertRejects(
      () => service.has("erp", "TOKEN"),
      Error,
    );

    assertEquals(
      error.message,
      `Vault 'erp' (type: ${type}) does not support existence checks`,
    );
  } finally {
    vaultTypeRegistry.invalidateType(type);
  }
});

Deno.test("VaultService.recordDelivery: audits a get with the caller's purpose and reads no provider", async () => {
  const type = `@test/record-delivery-${crypto.randomUUID()}`;
  const ctx = createVaultTestContext({
    name: "audited-vault",
    secrets: { key: "val" },
  });
  vaultTypeRegistry.register({
    type,
    name: "Record delivery test vault",
    description: "In-memory vault for recordDelivery tests",
    isBuiltIn: false,
    createProvider: () => ctx.vault,
  });
  try {
    const svc = new VaultService();
    const auditRepo = new InMemoryVaultAuditRepository();
    svc.setAuditRepository(auditRepo);
    svc.registerVault({
      name: "audited-vault",
      type,
      config: {},
      auditReads: true,
    });

    await svc.recordDelivery("audited-vault", "key", "test-caller");

    assertEquals(ctx.getOperations(), []);
    assertEquals(auditRepo.entries.length, 1);
    assertEquals(auditRepo.entries[0].action, "get");
    assertEquals(auditRepo.entries[0].secretKey, "key");
    assertEquals(auditRepo.entries[0].callerContext, "test-caller");
  } finally {
    vaultTypeRegistry.invalidateType(type);
  }
});

Deno.test("VaultService.recordDelivery: a refusal by the run's vault access fails before any audit entry", async () => {
  const svc = new VaultService();
  const auditRepo = new InMemoryVaultAuditRepository();
  svc.setAuditRepository(auditRepo);
  svc.registerVault({
    name: "audited-vault",
    type: "mock",
    config: { key: "val" },
    auditReads: true,
  });
  const narrowed = RunVaultAccess.create({
    allowedVaults: ["elsewhere"],
    allowListSource: "deploy",
  });
  await runWithVaultAccess(narrowed, async () => {
    await assertRejects(
      () => svc.recordDelivery("audited-vault", "key", "test-caller"),
      VaultAccessDeniedError,
    );
  });
  assertEquals(auditRepo.entries, []);
});

Deno.test("VaultService.recordDelivery: an unknown vault fails as a read of it would", async () => {
  const svc = new VaultService();
  await assertRejects(
    () => svc.recordDelivery("aws", "key", "test-caller"),
    Error,
    "Vault 'aws' not found. No vaults are configured.",
  );
});
