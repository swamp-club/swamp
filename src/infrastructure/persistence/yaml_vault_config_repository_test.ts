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
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { VaultConfig } from "../../domain/vaults/vault_config.ts";
import {
  VaultConfigParseError,
  YamlVaultConfigRepository,
} from "./yaml_vault_config_repository.ts";
import { errorPaths, UserError } from "../../domain/errors.ts";
import { assertPathEquals } from "./path_test_helpers.ts";
import type { MarkDirtyHook } from "../../domain/datastore/datastore_sync_service.ts";
import {
  pathExists,
  recordingUnitOfWork,
  typedRecordingUnitOfWork,
} from "./test_helpers/staged_change_helpers.ts";
import type { TypedChange } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import { registerManagedConfig } from "./paths.ts";
import { runInUnitOfWork } from "./unit_of_work_scope.ts";

Deno.test("YamlVaultConfigRepository - normal vault types resolve correctly", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const repo = new YamlVaultConfigRepository(dir);
    const resultAws = await repo.findAllByType("aws-sm");
    const resultLocal = await repo.findAllByType("local_encryption");
    if (
      !Array.isArray(resultAws) || !Array.isArray(resultLocal)
    ) {
      throw new Error("Expected arrays");
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("YamlVaultConfigRepository - path traversal via ../../.ssh throws", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const repo = new YamlVaultConfigRepository(dir);
    await assertRejects(
      () => repo.findAllByType("../../.ssh"),
      Error,
      "Path traversal detected",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("YamlVaultConfigRepository - path traversal via ../foo throws", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const repo = new YamlVaultConfigRepository(dir);
    await assertRejects(
      () => repo.findAllByType("../foo"),
      Error,
      "Path traversal detected",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("YamlVaultConfigRepository - save and find namespaced vault type", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const repo = new YamlVaultConfigRepository(dir);
    const config = VaultConfig.create(
      "test-id-1",
      "my-hcv",
      "@openbao/vault",
      { address: "https://vault.example.com:8200", token: "test" },
    );
    await repo.save(config);

    const found = await repo.findByName("my-hcv");
    assertEquals(found?.name, "my-hcv");
    assertEquals(found?.type, "@openbao/vault");
    assertEquals(found?.config.address, "https://vault.example.com:8200");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("YamlVaultConfigRepository - findAll includes namespaced vault types", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const repo = new YamlVaultConfigRepository(dir);

    const flat = VaultConfig.create("id-flat", "flat-vault", "mock", {});
    const scoped = VaultConfig.create(
      "id-scoped",
      "scoped-vault",
      "@openbao/vault",
      { address: "https://vault.example.com:8200" },
    );
    await repo.save(flat);
    await repo.save(scoped);

    const all = await repo.findAll();
    const names = all.map((c) => c.name).sort();
    assertEquals(names, ["flat-vault", "scoped-vault"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("YamlVaultConfigRepository - findAllByType works for namespaced type", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const repo = new YamlVaultConfigRepository(dir);

    const v1 = VaultConfig.create(
      "id-1",
      "vault-one",
      "@openbao/vault",
      { address: "https://v1.example.com:8200" },
    );
    const v2 = VaultConfig.create(
      "id-2",
      "vault-two",
      "@openbao/vault",
      { address: "https://v2.example.com:8200" },
    );
    const other = VaultConfig.create("id-3", "other-vault", "mock", {});
    await repo.save(v1);
    await repo.save(v2);
    await repo.save(other);

    const results = await repo.findAllByType("@openbao/vault");
    assertEquals(results.length, 2);
    const names = results.map((c) => c.name).sort();
    assertEquals(names, ["vault-one", "vault-two"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("YamlVaultConfigRepository - findById works for namespaced type", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const repo = new YamlVaultConfigRepository(dir);
    const config = VaultConfig.create(
      "id-abc",
      "my-vault",
      "@openbao/vault",
      { address: "https://vault.example.com:8200" },
    );
    await repo.save(config);

    const found = await repo.findById("@openbao/vault", "id-abc");
    assertEquals(found?.name, "my-vault");
    assertEquals(found?.type, "@openbao/vault");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("YamlVaultConfigRepository - rejects malformed YAML config", async (t) => {
  await t.step("should reject YAML missing required 'id' field", async () => {
    const dir = await Deno.makeTempDir();
    try {
      const vaultDir = join(dir, "vaults", "mock");
      await ensureDir(vaultDir);
      await Deno.writeTextFile(
        join(vaultDir, "bad.yaml"),
        "name: bad-vault\ntype: mock\nconfig: {}\ncreatedAt: '2025-01-01T00:00:00Z'\n",
      );

      const repo = new YamlVaultConfigRepository(dir);
      const error = await assertRejects(
        () => repo.findAll(),
        Error,
      );
      assertStringIncludes(error.message, "Invalid vault config");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  await t.step(
    "should reject YAML missing required 'name' field",
    async () => {
      const dir = await Deno.makeTempDir();
      try {
        const vaultDir = join(dir, "vaults", "mock");
        await ensureDir(vaultDir);
        await Deno.writeTextFile(
          join(vaultDir, "bad.yaml"),
          "id: test-id\ntype: mock\nconfig: {}\ncreatedAt: '2025-01-01T00:00:00Z'\n",
        );

        const repo = new YamlVaultConfigRepository(dir);
        const error = await assertRejects(
          () => repo.findAll(),
          Error,
        );
        assertStringIncludes(error.message, "Invalid vault config");
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    },
  );

  await t.step(
    "should reject YAML with completely wrong structure",
    async () => {
      const dir = await Deno.makeTempDir();
      try {
        const vaultDir = join(dir, "vaults", "mock");
        await ensureDir(vaultDir);
        await Deno.writeTextFile(
          join(vaultDir, "bad.yaml"),
          "just-a-string\n",
        );

        const repo = new YamlVaultConfigRepository(dir);
        const error = await assertRejects(
          () => repo.findAll(),
          Error,
        );
        assertStringIncludes(error.message, "Invalid vault config");
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    },
  );

  await t.step("should default config to empty object if missing", async () => {
    const dir = await Deno.makeTempDir();
    try {
      const vaultDir = join(dir, "vaults", "mock");
      await ensureDir(vaultDir);
      await Deno.writeTextFile(
        join(vaultDir, "ok.yaml"),
        "id: test-id\nname: ok-vault\ntype: mock\ncreatedAt: '2025-01-01T00:00:00Z'\n",
      );

      const repo = new YamlVaultConfigRepository(dir);
      const configs = await repo.findAll();
      assertEquals(configs.length, 1);
      assertEquals(configs[0].name, "ok-vault");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
});

async function withVaultDir(
  fn: (repoDir: string, vaultsDir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-vault-repo-test-" });
  try {
    await fn(dir, join(dir, "vaults"));
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function writeVaultFile(
  vaultsDir: string,
  type: string,
  id: string,
  content: string,
): Promise<string> {
  const typeDir = join(vaultsDir, ...type.split("/"));
  await ensureDir(typeDir);
  const path = join(typeDir, `${id}.yaml`);
  await Deno.writeTextFile(path, content);
  return path;
}

const BROKEN_YAML = "name: [broken\n  : : :\n";

function validVault(id: string, name: string, type = "local_encryption") {
  return VaultConfig.fromData({
    id,
    name,
    type,
    config: {},
    createdAt: "2026-01-01T00:00:00.000Z",
  });
}

Deno.test("YamlVaultConfigRepository: a file that is not YAML throws VaultConfigParseError naming the file, type and id", async () => {
  await withVaultDir(async (repoDir, vaultsDir) => {
    const path = await writeVaultFile(
      vaultsDir,
      "local_encryption",
      "vault-1",
      BROKEN_YAML,
    );
    const repo = new YamlVaultConfigRepository(repoDir);

    const error = await assertRejects(
      () => repo.findById("local_encryption", "vault-1"),
      VaultConfigParseError,
    );

    assertInstanceOf(error, UserError);
    assertPathEquals(error.path, path);
    assertEquals(error.vaultType, "local_encryption");
    assertEquals(error.vaultId, "vault-1");
    assertStringIncludes(error.message, "Invalid vault config in");
    assertStringIncludes(
      error.message,
      "swamp vault edit vault-1 --type local_encryption",
    );
  });
});

Deno.test("YamlVaultConfigRepository: a file missing required fields throws VaultConfigParseError listing them", async () => {
  await withVaultDir(async (repoDir, vaultsDir) => {
    await writeVaultFile(vaultsDir, "mock", "bad", "name: bad-vault\n");
    const repo = new YamlVaultConfigRepository(repoDir);

    const error = await assertRejects(
      () => repo.findAll(),
      VaultConfigParseError,
    );

    assertEquals(error.vaultId, "bad");
    assertStringIncludes(error.message, "id:");
    assertStringIncludes(error.message, "createdAt:");
  });
});

Deno.test("YamlVaultConfigRepository: the parse error derives a namespaced vault type from its two directories", async () => {
  await withVaultDir(async (repoDir, vaultsDir) => {
    await writeVaultFile(vaultsDir, "@openbao/vault", "vault-1", BROKEN_YAML);
    const repo = new YamlVaultConfigRepository(repoDir);

    const error = await assertRejects(
      () => repo.findById("@openbao/vault", "vault-1"),
      VaultConfigParseError,
    );

    assertEquals(error.vaultType, "@openbao/vault");
    assertEquals(error.vaultId, "vault-1");
  });
});

Deno.test("YamlVaultConfigRepository: findByName finds a valid vault whatever broken files sit beside it", async () => {
  await withVaultDir(async (repoDir, vaultsDir) => {
    const repo = new YamlVaultConfigRepository(repoDir);
    await repo.save(validVault("vault-b", "good-vault"));
    await writeVaultFile(vaultsDir, "local_encryption", "vault-a", BROKEN_YAML);
    await writeVaultFile(vaultsDir, "local_encryption", "vault-c", BROKEN_YAML);

    const found = await repo.findByName("good-vault");

    assertEquals(found?.id, "vault-b");
  });
});

Deno.test("YamlVaultConfigRepository: findByName with no match reports a file that did not parse", async () => {
  await withVaultDir(async (repoDir, vaultsDir) => {
    const repo = new YamlVaultConfigRepository(repoDir);
    await repo.save(validVault("vault-b", "good-vault"));
    await writeVaultFile(vaultsDir, "local_encryption", "vault-a", BROKEN_YAML);

    const error = await assertRejects(
      () => repo.findByName("missing"),
      VaultConfigParseError,
    );

    assertEquals(error.vaultId, "vault-a");
  });
});

Deno.test("YamlVaultConfigRepository: findByName with skipUnparseable reports no broken file", async () => {
  await withVaultDir(async (repoDir, vaultsDir) => {
    const repo = new YamlVaultConfigRepository(repoDir);
    await writeVaultFile(vaultsDir, "local_encryption", "vault-a", BROKEN_YAML);
    await writeVaultFile(vaultsDir, "local_encryption", "vault-b", BROKEN_YAML);

    assertEquals(await repo.findByName("missing", true), null);
  });
});

Deno.test("YamlVaultConfigRepository: getPath rejects an id that leaves the type directory", async () => {
  await withVaultDir((repoDir) => {
    const repo = new YamlVaultConfigRepository(repoDir);

    for (const id of ["../outside", "../../etc/passwd", "nested/id"]) {
      assertThrows(
        () => repo.getPath("local_encryption", id),
        UserError,
        "Invalid vault id",
      );
    }
    return Promise.resolve();
  });
});

Deno.test("VaultConfigParseError: marks the config path (swamp-club#2830)", () => {
  const path = "/srv/acme/vaults/local_encryption/final report.yaml";
  const error = new VaultConfigParseError(path, "local_encryption", "v", "bad");
  assertEquals(errorPaths(error), [path]);
});

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

function localVault(id: string, name: string): VaultConfig {
  return VaultConfig.create(id, name, "local_encryption", {});
}

Deno.test("YamlVaultConfigRepository.save: stages a write of the config file", async () => {
  await withTempDir(async (dir) => {
    const { markDirty, marks, uow } = recordingUnitOfWork();
    const repo = new YamlVaultConfigRepository(
      dir,
      undefined,
      undefined,
      markDirty,
    );
    const config = localVault("vault-1", "v1");
    const path = repo.getPath(config.type, config.id);

    await runInUnitOfWork(uow, () => repo.save(config));

    assertEquals(uow.staged(), [{ kind: "write", path }, {
      kind: "write",
      path,
    }]);
    assertEquals(marks, [path, path]);
    assertEquals(await pathExists(path), true);
  });
});

Deno.test("YamlVaultConfigRepository.save: marks the config before writing it and after", async () => {
  await withTempDir(async (dir) => {
    const existedAtMark: boolean[] = [];
    const markDirty: MarkDirtyHook = async (path?: string) => {
      existedAtMark.push(await pathExists(path!));
    };
    const repo = new YamlVaultConfigRepository(
      dir,
      undefined,
      undefined,
      markDirty,
    );

    await repo.save(localVault("vault-1", "v1"));

    assertEquals(existedAtMark, [false, true]);
  });
});

Deno.test("YamlVaultConfigRepository.delete: stages a remove of the config file", async () => {
  await withTempDir(async (dir) => {
    const config = localVault("vault-1", "v1");
    await new YamlVaultConfigRepository(dir).save(config);
    const { markDirty, marks, uow } = recordingUnitOfWork();
    const repo = new YamlVaultConfigRepository(
      dir,
      undefined,
      undefined,
      markDirty,
    );
    const path = repo.getPath(config.type, config.id);

    await runInUnitOfWork(uow, () => repo.delete(config));

    assertEquals(uow.staged(), [{ kind: "remove", path }, {
      kind: "remove",
      path,
    }]);
    assertEquals(marks, [path, path]);
    assertEquals(await pathExists(path), false);
  });
});

Deno.test("YamlVaultConfigRepository.delete: marks the config before removing it and after", async () => {
  await withTempDir(async (dir) => {
    const config = localVault("vault-1", "v1");
    await new YamlVaultConfigRepository(dir).save(config);
    const existedAtMark: boolean[] = [];
    const markDirty: MarkDirtyHook = async (path?: string) => {
      existedAtMark.push(await pathExists(path!));
    };
    const repo = new YamlVaultConfigRepository(
      dir,
      undefined,
      undefined,
      markDirty,
    );

    await repo.delete(config);

    assertEquals(existedAtMark, [true, false]);
  });
});

Deno.test("YamlVaultConfigRepository.delete: stages a remove for a config already gone", async () => {
  await withTempDir(async (dir) => {
    const { markDirty, marks } = recordingUnitOfWork();
    const repo = new YamlVaultConfigRepository(
      dir,
      undefined,
      undefined,
      markDirty,
    );
    const config = localVault("vault-1", "v1");

    await repo.delete(config);

    const path = repo.getPath(config.type, config.id);
    assertEquals(marks, [path, path]);
  });
});

Deno.test("YamlVaultConfigRepository: sends nothing without a mark hook", async () => {
  await withTempDir(async (dir) => {
    const { marks, uow } = recordingUnitOfWork();
    const repo = new YamlVaultConfigRepository(dir);
    const config = localVault("vault-1", "v1");

    await runInUnitOfWork(uow, async () => {
      await repo.save(config);
      await repo.delete(config);
    });

    assertEquals(uow.staged(), []);
    assertEquals(marks, []);
  });
});

Deno.test("YamlVaultConfigRepository.findAll: returns vaults in type then id order", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const repo = new YamlVaultConfigRepository(dir);
    await repo.save(VaultConfig.create("id-m", "mango", "mock", {}));
    await repo.save(VaultConfig.create("id-b", "banana", "mock1", {}));
    await repo.save(VaultConfig.create("id-z", "zebra", "mock", {}));
    await repo.save(VaultConfig.create("id-a", "apple", "mock", {}));

    assertEquals(
      (await repo.findAll()).map((v) => `${v.type}:${v.id}`),
      ["mock:id-a", "mock:id-m", "mock:id-z", "mock1:id-b"],
    );
    assertEquals(
      (await repo.findAllByType("mock")).map((v) => v.id),
      ["id-a", "id-m", "id-z"],
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("YamlVaultConfigRepository.findByName: a duplicated name resolves to the first file in path order", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const repo = new YamlVaultConfigRepository(dir);
    const typeDir = join(dir, "vaults", "mock");
    await repo.save(VaultConfig.create("id-m", "shared", "mock", {}));
    const saved = await Deno.readTextFile(join(typeDir, "id-m.yaml"));
    for (const id of ["id-z", "id-a"]) {
      await Deno.writeTextFile(
        join(typeDir, `${id}.yaml`),
        saved.replace("id-m", id),
      );
    }

    assertEquals((await repo.findByName("shared"))?.id, "id-a");
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

function typedRows(batches: (readonly TypedChange[])[]): unknown[][][] {
  return batches.map((batch) =>
    batch.map((change) => {
      if ("put" in change) {
        return [
          change.partition.toString(),
          "put",
          change.put.intent.kind,
          change.put.key.toString(),
          change.put.expect ?? null,
        ];
      }
      const op = change.op;
      return [
        change.partition.toString(),
        op.kind,
        op.kind === "tombstone" ? op.intent.kind : null,
        op.kind === "tombstone" ? op.key.toString() : null,
        op.kind === "tombstone" ? op.expect ?? null : null,
      ];
    })
  );
}

Deno.test("YamlVaultConfigRepository: on v3 under managed config, stages a create, a rename as two partitions, nothing for an unchanged save, and a delete (swamp-club#3257)", async () => {
  await withTempDir(async (dir) => {
    const configBase = join(dir, "config");
    registerManagedConfig(dir, true, configBase);
    const { markDirty, uow, batches, staged } = typedRecordingUnitOfWork();
    const repo = new YamlVaultConfigRepository(
      dir,
      undefined,
      join(configBase, "vaults"),
      markDirty,
    );
    const id = crypto.randomUUID();
    const key = `config/vaults/local_encryption/${id}.yaml`;

    const created = localVault(id, "v1");
    await runInUnitOfWork(uow, async () => {
      await repo.save(created);
      await repo.save(created);
    });
    assertEquals(typedRows(batches), [[[
      "config--vault--v1",
      "put",
      "definition.create",
      key,
      "absent",
    ]]]);

    batches.length = 0;
    const renamed = VaultConfig.fromData({
      ...(await repo.findById("local_encryption", id))!.toData(),
      name: "v2",
    });
    await runInUnitOfWork(uow, () => repo.save(renamed));
    assertEquals(typedRows(batches), [
      [["config--vault--v2", "put", "definition.rename-to", key, "absent"]],
      [[
        "config--vault--v1",
        "tombstone",
        "definition.rename-from",
        key,
        "present",
      ]],
    ]);

    batches.length = 0;
    await runInUnitOfWork(uow, () => repo.delete(renamed));
    await runInUnitOfWork(uow, () => repo.delete(renamed));
    assertEquals(typedRows(batches), [[[
      "config--vault--v2",
      "tombstone",
      "definition.delete",
      key,
      null,
    ]]]);
    assertEquals(staged, []);
  });
});

Deno.test("YamlVaultConfigRepository: on v3, a repo-local vault config (as repo init writes) stages nothing (swamp-club#3257)", async () => {
  await withTempDir(async (dir) => {
    const { markDirty, uow, batches } = typedRecordingUnitOfWork();
    const repo = new YamlVaultConfigRepository(
      dir,
      undefined,
      join(dir, "vaults"),
      markDirty,
    );
    const config = localVault(crypto.randomUUID(), "default");

    await runInUnitOfWork(uow, async () => {
      await repo.save(config);
      await repo.delete(config);
    });

    assertEquals(batches, []);
  });
});

Deno.test("YamlVaultConfigRepository.findAllReadable: returns the vaults that parse and the errors of those that do not, in path order", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const repo = new YamlVaultConfigRepository(dir);
    assertEquals(await repo.findAllReadable(), { configs: [], unreadable: [] });
    for (const [id, name] of [["b-id", "bee"], ["d-id", "dee"]]) {
      await repo.save(VaultConfig.create(id, name, "mock", {}));
    }
    const typeDir = join(dir, "vaults", "mock");
    await Deno.writeTextFile(
      join(typeDir, "a-id.yaml"),
      'id: a-id\nname: a\ntype: mock\nconfig: 7\ncreatedAt: "x"\n',
    );
    await Deno.writeTextFile(join(typeDir, "c-id.yaml"), "name: [open\n");

    const { configs, unreadable } = await repo.findAllReadable();
    assertEquals(configs.map((c) => c.name), ["bee", "dee"]);
    assertEquals(unreadable.map((e) => e.vaultId), ["a-id", "c-id"]);
    assertEquals(unreadable.map((e) => e.vaultType), ["mock", "mock"]);
    await assertRejects(() => repo.findAll(), VaultConfigParseError);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("YamlVaultConfigRepository.findAllReadable: a file removed after the walk is skipped, and other read errors are thrown", async () => {
  const dir = await Deno.makeTempDir();
  const original = Deno.readTextFile;
  try {
    const repo = new YamlVaultConfigRepository(dir);
    for (const [id, name] of [["a-id", "gone"], ["b-id", "bee"]]) {
      await repo.save(VaultConfig.create(id, name, "mock", {}));
    }
    const failWith = (
      error: Error,
      onRead: () => Promise<void> = () => Promise.resolve(),
    ) => {
      Deno.readTextFile = (path, options) =>
        String(path).startsWith(dir) && String(path).endsWith("a-id.yaml")
          ? onRead().then(() => Promise.reject(error))
          : original(path, options);
    };
    failWith(
      new Deno.errors.NotFound("removed"),
      () => Deno.remove(join(dir, "vaults", "mock", "a-id.yaml")),
    );
    const { configs, unreadable } = await repo.findAllReadable();
    assertEquals(configs.map((c) => c.name), ["bee"]);
    assertEquals(unreadable, []);
    Deno.readTextFile = original;
    await repo.save(VaultConfig.create("a-id", "back", "mock", {}));
    failWith(new Deno.errors.PermissionDenied("denied"));
    await assertRejects(
      () => repo.findAllReadable(),
      Deno.errors.PermissionDenied,
    );
  } finally {
    Deno.readTextFile = original;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("YamlVaultConfigRepository.findAllReadable: a link to a missing file is unreadable, not skipped", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const repo = new YamlVaultConfigRepository(dir);
    await repo.save(VaultConfig.create("b-id", "bee", "mock", {}));
    await Deno.symlink(
      join(dir, "missing.yaml"),
      join(dir, "vaults", "mock", "a-id.yaml"),
      { type: "file" },
    );
    const { configs, unreadable } = await repo.findAllReadable();
    assertEquals(configs.map((c) => c.name), ["bee"]);
    assertEquals(unreadable.map((e) => e.vaultId), ["a-id"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
