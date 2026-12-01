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
import { walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { z } from "zod";
import "../src/domain/models/models.ts";
import { setAutoResolver } from "../src/domain/extensions/auto_resolver_context.ts";
import type { ExtensionAutoResolver } from "../src/domain/extensions/extension_auto_resolver.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { drawPromotionPlan } from "../src/domain/promotion/promotion_plan.ts";
import { vaultTypeRegistry } from "../src/domain/vaults/vault_type_registry.ts";
import "../src/domain/vaults/vault_types.ts";
import { CompositeWorkflowRepository } from "../src/infrastructure/persistence/composite_workflow_repository.ts";
import { ExtensionWorkflowRepository } from "../src/infrastructure/persistence/extension_workflow_repository.ts";
import { readInstalledExtensionDigest } from "../src/infrastructure/persistence/installed_extension_digest_reader.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { YamlVaultConfigRepository } from "../src/infrastructure/persistence/yaml_vault_config_repository.ts";
import { YamlWorkflowRepository } from "../src/infrastructure/persistence/yaml_workflow_repository.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  collectPromotionItems,
  createPromotionCollectionDeps,
  typesOfRegistries,
} from "../src/libswamp/workspace/collect_promotion_items.ts";

const SECRET = "hunter2canary";
const BEHAVIOR_ID = "3f0c8a52-6a1e-4b1c-9d52-0d6f5a1b2c3d";

async function contents(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for await (const entry of walk(dir, { includeDirs: false })) {
    files.set(relative(dir, entry.path), await Deno.readTextFile(entry.path));
  }
  return files;
}

Deno.test("promotion collection: a workspace on disk feeds the plan, writes nothing and installs nothing", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_promotion_collect_" });
  const type = ModelType.create(
    `test/collect-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    globalArguments: z.object({
      token: z.string().meta({ sensitive: true }).optional(),
    }),
    methods: {},
  });
  const asked: string[] = [];
  setAutoResolver(
    {
      resolve: (wanted: string) => {
        asked.push(wanted);
        return Promise.resolve(false);
      },
    } as unknown as ExtensionAutoResolver,
  );
  try {
    const write = async (path: string, data: Record<string, unknown>) => {
      const target = join(dir, path);
      await Deno.mkdir(dirname(target), { recursive: true });
      await Deno.writeTextFile(target, stringifyYaml(data));
    };
    const behavior = (
      name: string,
      of: string,
      data: Record<string, unknown> = {},
    ) =>
      write(`models/${of}/${name}.yaml`, {
        id: crypto.randomUUID(),
        name,
        version: 1,
        type: of,
        tags: {},
        globalArguments: {},
        methods: {},
        ...data,
      });
    const workflow = (name: string, modelIdOrName: string) =>
      write(`workflows/workflow-${name}.yaml`, {
        id: crypto.randomUUID(),
        name,
        version: 1,
        jobs: [{
          name: "main",
          steps: [{
            name: "run",
            task: { type: "model_method", modelIdOrName, methodName: "run" },
          }],
        }],
      });
    await behavior("dns", type.normalized, { id: BEHAVIOR_ID });
    await behavior("literal", type.normalized, {
      globalArguments: { token: SECRET },
    });
    await behavior(
      "unloaded",
      `@test/gone-${crypto.randomUUID().slice(0, 8)}`,
    );
    await workflow("deploy", BEHAVIOR_ID);
    await workflow("dangling", crypto.randomUUID());
    await write("vaults/local_encryption/v.yaml", {
      id: crypto.randomUUID(),
      name: "prod",
      type: "local_encryption",
      config: {},
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await write("vaults/@test/v.yaml", {
      id: crypto.randomUUID(),
      name: "remote",
      type: `@test/gone-${crypto.randomUUID().slice(0, 8)}`,
      config: {},
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const version = "2026.01.02.1";
    const root = ".swamp/pulled-extensions/@acme/edge";
    await write(`${root}/manifest.yaml`, { name: "@acme/edge", version });
    const lockfilePath = join(dir, "upstream_extensions.json");
    await Deno.writeTextFile(
      lockfilePath,
      JSON.stringify({
        "@acme/edge": {
          version,
          filesChecksum: await readInstalledExtensionDigest(join(dir, root)),
        },
      }),
    );

    const before = await contents(dir);
    const ctx = createLibSwampContext();
    const ownWorkflows = new YamlWorkflowRepository(dir);
    const result = await collectPromotionItems(
      ctx,
      createPromotionCollectionDeps({
        repoDir: dir,
        lockfilePath,
        codeDirs: {
          sourceDirs: [join(dir, "extensions/models")],
          workflowsDir: join(dir, "extensions/workflows"),
        },
        types: typesOfRegistries(modelRegistry, vaultTypeRegistry),
        definitions: new YamlDefinitionRepository(dir),
        vaults: new YamlVaultConfigRepository(dir),
        ownWorkflows,
        allWorkflows: new CompositeWorkflowRepository(
          ownWorkflows,
          new ExtensionWorkflowRepository(join(dir, "extensions/workflows")),
        ),
        ctx,
      }),
    );
    assertEquals(await contents(dir), before);
    assertEquals(asked, []);
    assert(result.ok);

    const plan = drawPromotionPlan({
      local: result.collection.local,
      sent: new Map(),
      server: { items: [], unreadable: new Set() },
      send: new Set(),
    });
    assertEquals(
      plan.items.map(({ key, action, reason }) => [key, action, reason]),
      [
        ["extension:@acme/edge", "pull", undefined],
        ["vault:prod", "create", undefined],
        ["vault:remote", "none", "type_not_loaded"],
        ["behavior:dns", "create_and_edit", undefined],
        ["behavior:literal", "none", "vault_rule"],
        ["behavior:unloaded", "none", "type_not_loaded"],
        ["workflow:dangling", "none", "unresolved_step_id"],
        ["workflow:deploy", "create_and_edit", undefined],
      ],
    );
  } finally {
    setAutoResolver(null);
    modelRegistry.invalidateType(type);
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
