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

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { Definition } from "../domain/definitions/definition.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { UserError } from "../domain/errors.ts";
import { YamlDefinitionRepository } from "../infrastructure/persistence/yaml_definition_repository.ts";
import {
  findOwnerToLock,
  refuseIgnoredBehaviorType,
} from "./behavior_type_option.ts";

Deno.test("refuseIgnoredBehaviorType: accepts the asked type however spelled, and no type at all", () => {
  refuseIgnoredBehaviorType("swamp.serve-share", {
    modelType: "swamp/serve-share",
  });
  refuseIgnoredBehaviorType(undefined, { modelType: "swamp/serve-member" });
});

Deno.test("refuseIgnoredBehaviorType: refuses a reply for another type, saying a write already happened", () => {
  assertThrows(
    () =>
      refuseIgnoredBehaviorType("swamp/serve-share", {
        modelType: "swamp/serve-member",
      }),
    UserError,
    "predates --behavior-type",
  );
  assertThrows(
    () =>
      refuseIgnoredBehaviorType(
        "swamp/serve-share",
        { modelType: "swamp/serve-member", modelName: "edge-1" },
        { wrote: true },
      ),
    UserError,
    "acted on the swamp/serve-member behavior edge-1",
  );
});

Deno.test("findOwnerToLock: locks the owner of the asked type when another type shares the name", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-lock-owner-" });
  try {
    const repo = new YamlDefinitionRepository(dir);
    const shell = Definition.create({ name: "edge-1" });
    const other = Definition.create({ name: "edge-1" });
    await repo.save(ModelType.create("command/shell"), shell);
    await repo.save(ModelType.create("test/lock-other"), other);

    const typed = await findOwnerToLock(repo, "edge-1", "test/lock-other");
    assertEquals(typed.definition.id, other.id);
    const missing = await assertRejects(
      () => findOwnerToLock(repo, "edge-1", "test/missing"),
      UserError,
      "edge-1 of type test/missing",
    );
    assertEquals(missing.code, "not_found");
    const invalid = await assertRejects(
      () => findOwnerToLock(repo, "edge-1", "//"),
      UserError,
      "Not a behavior type",
    );
    assertEquals(invalid.code, "validation_failed");
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
