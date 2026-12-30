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

import { assertEquals, assertThrows } from "@std/assert";
import {
  DefinitionUpgradeService,
  MALFORMED_TYPE_VERSION_CODE,
} from "./definition_upgrade_service.ts";
import { UserError } from "../errors.ts";
import { Definition } from "../definitions/definition.ts";
import type { ModelDefinition, VersionUpgrade } from "./model.ts";
import { ModelType } from "./model_type.ts";

function createModelDef(
  version: string,
  upgrades?: VersionUpgrade[],
): ModelDefinition {
  return {
    type: ModelType.create("test/upgradeable"),
    version,
    methods: {},
    upgrades,
  };
}

Deno.test("DefinitionUpgradeService - no upgrade needed when versions match", () => {
  const service = new DefinitionUpgradeService();
  const definition = Definition.create({
    name: "test-def",
    type: "test/upgradeable",
    typeVersion: "2025.06.01.1",
    globalArguments: { message: "hello" },
  });

  const modelDef = createModelDef("2025.06.01.1", [
    {
      toVersion: "2025.06.01.1",
      description: "Initial version",
      upgradeAttributes: (old) => ({ ...old, added: true }),
    },
  ]);

  const result = service.upgrade(definition, modelDef);

  assertEquals(result.upgraded, false);
  assertEquals(result.definition.globalArguments.message, "hello");
  assertEquals(result.definition.globalArguments.added, undefined);
});

Deno.test("DefinitionUpgradeService - no upgrade needed when no upgrades defined", () => {
  const service = new DefinitionUpgradeService();
  const definition = Definition.create({
    name: "test-def",
    type: "test/upgradeable",
    typeVersion: "2025.01.15.1",
    globalArguments: { message: "hello" },
  });

  const modelDef = createModelDef("2025.06.01.1");

  const result = service.upgrade(definition, modelDef);

  assertEquals(result.upgraded, false);
});

Deno.test("DefinitionUpgradeService - single-step upgrade", () => {
  const service = new DefinitionUpgradeService();
  const definition = Definition.create({
    name: "test-def",
    type: "test/upgradeable",
    typeVersion: "2025.01.15.1",
    globalArguments: { message: "hello" },
  });

  const modelDef = createModelDef("2025.06.01.1", [
    {
      toVersion: "2025.06.01.1",
      description: "Add priority field",
      upgradeAttributes: (old) => ({ ...old, priority: "medium" }),
    },
  ]);

  const result = service.upgrade(definition, modelDef);

  assertEquals(result.upgraded, true);
  assertEquals(result.definition.globalArguments.message, "hello");
  assertEquals(result.definition.globalArguments.priority, "medium");
  assertEquals(result.definition.typeVersion, "2025.06.01.1");
  assertEquals(result.fromVersion, "2025.01.15.1");
  assertEquals(result.toVersion, "2025.06.01.1");
});

Deno.test("DefinitionUpgradeService - multi-step upgrade chain", () => {
  const service = new DefinitionUpgradeService();
  const definition = Definition.create({
    name: "test-def",
    type: "test/upgradeable",
    typeVersion: "2025.01.15.1",
    globalArguments: { message: "hello" },
  });

  const modelDef = createModelDef("2026.02.09.1", [
    {
      toVersion: "2025.06.01.1",
      description: "Add priority field",
      upgradeAttributes: (old) => ({ ...old, priority: "medium" }),
    },
    {
      toVersion: "2026.02.09.1",
      description: "Rename message to content",
      upgradeAttributes: (old) => {
        const { message, ...rest } = old;
        return { ...rest, content: message };
      },
    },
  ]);

  const result = service.upgrade(definition, modelDef);

  assertEquals(result.upgraded, true);
  assertEquals(result.definition.globalArguments.content, "hello");
  assertEquals(result.definition.globalArguments.priority, "medium");
  assertEquals(result.definition.globalArguments.message, undefined);
  assertEquals(result.definition.typeVersion, "2026.02.09.1");
});

Deno.test("DefinitionUpgradeService - absent typeVersion skips the upgrade chain", () => {
  const service = new DefinitionUpgradeService();
  const definition = Definition.create({
    name: "test-def",
    type: "test/upgradeable",
    // already in the current shape, a case absence cannot tell from a
    // definition predating the chain; running the chain would rename `content`
    // away and corrupt it
    globalArguments: { content: "hello", priority: "medium" },
  });

  assertEquals(definition.typeVersion, undefined);

  const modelDef = createModelDef("2026.02.09.1", [
    {
      toVersion: "2025.06.01.1",
      description: "Add priority field",
      upgradeAttributes: (old) => ({ ...old, priority: "medium" }),
    },
    {
      toVersion: "2026.02.09.1",
      description: "Rename message to content",
      upgradeAttributes: (old) => {
        const { message, ...rest } = old;
        return { ...rest, content: message };
      },
    },
  ]);

  const result = service.upgrade(definition, modelDef);

  assertEquals(result.upgraded, false);
  assertEquals(result.definition.globalArguments.content, "hello");
  assertEquals(result.definition.globalArguments.priority, "medium");
  assertEquals(result.fromVersion, undefined);
  // Left unstamped: stamping would claim the arguments were verified against
  // this version when nothing verified them.
  assertEquals(result.definition.typeVersion, undefined);
});

Deno.test("DefinitionUpgradeService - malformed typeVersion raises UserError", () => {
  const service = new DefinitionUpgradeService();
  const definition = Definition.create({
    name: "hand-edited",
    type: "test/upgradeable",
    typeVersion: "1.0",
    globalArguments: { message: "hello" },
  });

  const modelDef = createModelDef("2026.02.09.1", [
    {
      toVersion: "2026.02.09.1",
      description: "Add priority field",
      upgradeAttributes: (old) => ({ ...old, priority: "medium" }),
    },
  ]);

  const error = assertThrows(
    () => service.upgrade(definition, modelDef),
    UserError,
    '"1.0"',
  );
  assertEquals((error as UserError).code, MALFORMED_TYPE_VERSION_CODE);
});

Deno.test("DefinitionUpgradeService - malformed typeVersion raises even without an upgrade chain", () => {
  const service = new DefinitionUpgradeService();
  const definition = Definition.create({
    name: "hand-edited",
    type: "test/upgradeable",
    typeVersion: "not-a-version",
    globalArguments: { message: "hello" },
  });

  assertThrows(
    () => service.upgrade(definition, createModelDef("2026.02.09.1")),
    UserError,
    "not-a-version",
  );
});

Deno.test("DefinitionUpgradeService - partial upgrade (skip already applied)", () => {
  const service = new DefinitionUpgradeService();
  const definition = Definition.create({
    name: "test-def",
    type: "test/upgradeable",
    typeVersion: "2025.06.01.1",
    globalArguments: { message: "hello", priority: "medium" },
  });

  const modelDef = createModelDef("2026.02.09.1", [
    {
      toVersion: "2025.06.01.1",
      description: "Add priority field",
      upgradeAttributes: (old) => ({ ...old, priority: "medium" }),
    },
    {
      toVersion: "2026.02.09.1",
      description: "Rename message to content",
      upgradeAttributes: (old) => {
        const { message, ...rest } = old;
        return { ...rest, content: message };
      },
    },
  ]);

  const result = service.upgrade(definition, modelDef);

  assertEquals(result.upgraded, true);
  assertEquals(result.definition.globalArguments.content, "hello");
  assertEquals(result.definition.globalArguments.priority, "medium");
  assertEquals(result.definition.globalArguments.message, undefined);
  assertEquals(result.definition.typeVersion, "2026.02.09.1");
});

Deno.test("DefinitionUpgradeService - preserves id, name, tags", () => {
  const service = new DefinitionUpgradeService();
  const definition = Definition.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "my-definition",
    type: "test/upgradeable",
    typeVersion: "2025.01.15.1",
    tags: { env: "prod", team: "platform" },
    globalArguments: { message: "hello" },
  });

  const modelDef = createModelDef("2025.06.01.1", [
    {
      toVersion: "2025.06.01.1",
      description: "Add priority",
      upgradeAttributes: (old) => ({ ...old, priority: "high" }),
    },
  ]);

  const result = service.upgrade(definition, modelDef);

  assertEquals(result.upgraded, true);
  assertEquals(result.definition.id, "550e8400-e29b-41d4-a716-446655440000");
  assertEquals(result.definition.name, "my-definition");
  assertEquals(result.definition.tags, { env: "prod", team: "platform" });
  assertEquals(result.definition.type, "test/upgradeable");
});

Deno.test("DefinitionUpgradeService - numeric typeVersion from disk is malformed, not absent", () => {
  const service = new DefinitionUpgradeService();
  // a bare-integer typeVersion is not understood by the schema; it is reported
  // rather than discarded
  const definition = Definition.fromData({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "numeric-def",
    version: 1,
    type: "test/upgradeable",
    typeVersion: 1 as unknown as string,
    tags: {},
    globalArguments: { message: "old" },
    methods: {},
    inputs: undefined,
  });

  // Stringified, not dropped — the value has to survive for `model get` to
  // name it.
  assertEquals(definition.typeVersion, "1");

  const modelDef = createModelDef("2025.06.01.1", [
    {
      toVersion: "2025.06.01.1",
      description: "Add priority",
      upgradeAttributes: (old) => ({ ...old, priority: "low" }),
    },
  ]);

  assertThrows(
    () => service.upgrade(definition, modelDef),
    UserError,
    '"1"',
  );
});

Deno.test("DefinitionUpgradeService: vault expression strings pass through unchanged", () => {
  const service = new DefinitionUpgradeService();
  const vaultExpr = '${{ vault.get("myvault", "my-api-key") }}';
  const definition = Definition.create({
    name: "test-def",
    type: "test/upgradeable",
    typeVersion: "2025.01.15.1",
    globalArguments: { apiKey: vaultExpr, label: "prod" },
  });

  const modelDef = createModelDef("2025.06.01.1", [
    {
      toVersion: "2025.06.01.1",
      description: "Add region field",
      upgradeAttributes: (old) => ({ ...old, region: "us-east-1" }),
    },
  ]);

  const result = service.upgrade(definition, modelDef);

  assertEquals(result.upgraded, true);
  assertEquals(result.definition.globalArguments.apiKey, vaultExpr);
  assertEquals(result.definition.globalArguments.region, "us-east-1");
});

Deno.test("DefinitionUpgradeService: isPending agrees with whether upgrade runs the chain", () => {
  const upgrades = [{
    toVersion: "2026.02.01.1",
    description: "renames",
    upgradeAttributes: (args: Record<string, unknown>) => args,
  }];
  const service = new DefinitionUpgradeService();
  for (
    const typeVersion of [
      undefined,
      "2026.01.01.1",
      "2026.02.01.1",
      "2026.02.01.2",
      "2026.03.01.1",
    ]
  ) {
    for (const chain of [undefined, [], upgrades]) {
      const modelDef = {
        type: ModelType.create("test/pending"),
        version: "2026.03.01.1",
        methods: {},
        upgrades: chain,
      } as ModelDefinition;
      const definition = Definition.create({ name: "d", typeVersion });
      assertEquals(
        service.isPending(definition, modelDef),
        service.upgrade(definition, modelDef).upgraded,
      );
    }
  }
});
