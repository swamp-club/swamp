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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { Definition } from "../../domain/definitions/definition.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import {
  type DataOwnerLookupDeps,
  type RecordedDataOwner,
  resolveDataOwner,
} from "./recorded_owner.ts";

const DEFINITION = Definition.create({
  id: "00000000-0000-4000-8000-000000000001",
  name: "live",
  version: 1,
});

const ORPHAN_A: RecordedDataOwner = {
  modelType: "command/shell",
  modelId: "00000000-0000-4000-8000-00000000000a",
  modelName: "orphan",
};
const ORPHAN_B: RecordedDataOwner = {
  ...ORPHAN_A,
  modelId: "00000000-0000-4000-8000-00000000000b",
};

function depsWith(
  owners: readonly RecordedDataOwner[],
  calls: Array<{ idOrName: string; dataName?: string }> = [],
): DataOwnerLookupDeps {
  return {
    lookupDefinition: (idOrName) =>
      Promise.resolve(
        idOrName === "live"
          ? { definition: DEFINITION, type: ModelType.create("model/type") }
          : null,
      ),
    lookupDefinitionById: () => Promise.resolve(null),
    findRecordedOwners: (idOrName, dataName) => {
      calls.push({ idOrName, dataName });
      return Promise.resolve(owners);
    },
  };
}

Deno.test("resolveDataOwner: a definition that exists wins over a recorded owner", async () => {
  const calls: Array<{ idOrName: string }> = [];
  const result = await resolveDataOwner(
    "data get",
    depsWith([ORPHAN_A], calls),
    {
      modelIdOrName: "live",
    },
  );
  assertEquals(result.kind === "found" ? result.modelId : null, DEFINITION.id);
  assertEquals(calls, []);
});

Deno.test("resolveDataOwner: a missing definition reads its one recorded owner", async () => {
  const calls: Array<{ idOrName: string; dataName?: string }> = [];
  const result = await resolveDataOwner(
    "data get",
    depsWith([ORPHAN_A], calls),
    {
      modelIdOrName: "orphan",
      dataName: "result",
    },
  );
  assertEquals(result.kind, "found");
  if (result.kind !== "found") return;
  assertEquals(result.modelId, ORPHAN_A.modelId);
  assertEquals(result.modelName, "orphan");
  assertEquals(result.modelType.normalized, "command/shell");
  assertEquals(calls, [{ idOrName: "orphan", dataName: "result" }]);
});

Deno.test("resolveDataOwner: no definition and no recorded owner is behavior not found", async () => {
  const result = await resolveDataOwner("data get", depsWith([]), {
    modelIdOrName: "orphan",
  });
  assertEquals(result.kind === "error" ? result.error.code : null, "not_found");
});

Deno.test("resolveDataOwner: several recorded owners are refused, naming each id", async () => {
  const result = await resolveDataOwner(
    "data get",
    depsWith([ORPHAN_A, ORPHAN_B]),
    { modelIdOrName: "orphan" },
  );
  assertEquals(result.kind, "error");
  if (result.kind !== "error") return;
  assertEquals(result.error.code, "validation_failed");
  assertEquals(
    result.error.message,
    "No behavior definition is named orphan, and its data is recorded under " +
      `2 behavior ids: ${ORPHAN_A.modelId} (command/shell), ` +
      `${ORPHAN_B.modelId} (command/shell). Pass one of the ids instead of ` +
      "the name.",
  );
});

Deno.test("resolveDataOwner: a by-id read never falls back to a recorded owner", async () => {
  const calls: Array<{ idOrName: string }> = [];
  const result = await resolveDataOwner(
    "data get",
    depsWith([ORPHAN_A], calls),
    {
      modelIdOrName: "orphan",
      byId: true,
    },
  );
  assertEquals(result.kind === "error" ? result.error.code : null, "not_found");
  assertEquals(calls, []);
});

Deno.test("resolveDataOwner: a given recorded owner is read without any lookup", async () => {
  const deps: DataOwnerLookupDeps = {
    lookupDefinition: () => Promise.reject(new Error("looked up")),
    findRecordedOwners: () => Promise.reject(new Error("looked up")),
  };
  const result = await resolveDataOwner("data get", deps, {
    modelIdOrName: "orphan",
    byId: true,
    recordedOwner: ORPHAN_B,
  });
  assertEquals(
    result.kind === "found" ? result.modelId : null,
    ORPHAN_B.modelId,
  );
});

Deno.test("resolveDataOwner: without a recorded-owner lookup a miss stays not found", async () => {
  const deps: DataOwnerLookupDeps = {
    lookupDefinition: () => Promise.resolve(null),
  };
  const result = await resolveDataOwner("data get", deps, {
    modelIdOrName: "orphan",
  });
  assertEquals(result.kind === "error" ? result.error.code : null, "not_found");
  await assertRejects(() =>
    resolveDataOwner("data get", deps, { modelIdOrName: "x", byId: true })
  );
});

const MEMBER_TYPE = ModelType.create("test/member");
const SHARE_TYPE = ModelType.create("test/share");
const MEMBER = Definition.create({
  id: "00000000-0000-4000-8000-0000000000c1",
  name: "edge-1",
  version: 1,
});
const SHARE = Definition.create({
  id: "00000000-0000-4000-8000-0000000000c2",
  name: "edge-1",
  version: 1,
});

function typedDeps(
  recorded: readonly RecordedDataOwner[] = [],
  typedCalls: Array<{ type: string; idOrName: string; byId: boolean }> = [],
): DataOwnerLookupDeps {
  const byType = new Map([
    [MEMBER_TYPE.normalized, MEMBER],
    [SHARE_TYPE.normalized, SHARE],
  ]);
  return {
    // the untyped lookup answers the member, as a walk reaching it first does
    lookupDefinition: (idOrName) =>
      Promise.resolve(
        idOrName === "edge-1" || idOrName === MEMBER.id
          ? { definition: MEMBER, type: MEMBER_TYPE }
          : null,
      ),
    lookupDefinitionById: (id, expectedName) =>
      Promise.resolve(
        id === MEMBER.id && (expectedName ?? "edge-1") === "edge-1"
          ? { definition: MEMBER, type: MEMBER_TYPE }
          : null,
      ),
    lookupDefinitionOfType: (type, idOrName, { byId, expectedName }) => {
      typedCalls.push({ type: type.normalized, idOrName, byId });
      const definition = byType.get(type.normalized);
      const matches = definition !== undefined &&
        (byId
          ? definition.id === idOrName &&
            (expectedName === undefined || expectedName === definition.name)
          : definition.name === idOrName || definition.id === idOrName);
      return Promise.resolve(
        matches ? { definition: definition!, type } : null,
      );
    },
    findRecordedOwners: () => Promise.resolve(recorded),
    findSameNamedOwners: (name, resolved) =>
      Promise.resolve(
        name === "edge-1" && resolved.modelType.equals(MEMBER_TYPE)
          ? [{
            modelType: SHARE_TYPE.normalized,
            modelId: SHARE.id,
            modelName: "edge-1",
          }]
          : [],
      ),
  };
}

Deno.test("resolveDataOwner: a type finds the definition of that type when another type shares its name", async () => {
  const calls: Array<{ type: string; idOrName: string; byId: boolean }> = [];
  const result = await resolveDataOwner("data get", typedDeps([], calls), {
    modelIdOrName: "edge-1",
    modelType: SHARE_TYPE,
  });
  assertEquals(result.kind === "found" ? result.modelId : null, SHARE.id);
  assertEquals(calls, [{
    type: "test/share",
    idOrName: "edge-1",
    byId: false,
  }]);
});

Deno.test("resolveDataOwner: a type with a by-id read keeps the expected name and the type", async () => {
  const found = await resolveDataOwner("data get", typedDeps(), {
    modelIdOrName: SHARE.id,
    byId: true,
    expectedName: "edge-1",
    modelType: SHARE_TYPE,
  });
  const otherType = await resolveDataOwner("data get", typedDeps(), {
    modelIdOrName: SHARE.id,
    byId: true,
    expectedName: "edge-1",
    modelType: MEMBER_TYPE,
  });
  assertEquals(found.kind === "found" ? found.modelId : null, SHARE.id);
  assertEquals(
    otherType.kind === "error" ? otherType.error.code : null,
    "not_found",
  );
});

Deno.test("resolveDataOwner: a typed miss names the type as the caller spelled it", async () => {
  const result = await resolveDataOwner("data get", typedDeps(), {
    modelIdOrName: "edge-2",
    modelType: ModelType.create("Test.Share"),
  });
  assertEquals(
    result.kind === "error" ? result.error.message : null,
    "Behavior not found: edge-2 of type Test.Share",
  );
});

Deno.test("resolveDataOwner: a type confines the recorded-owner fallback to owners of that type", async () => {
  const shareOrphan: RecordedDataOwner = {
    modelType: SHARE_TYPE.normalized,
    modelId: "00000000-0000-4000-8000-0000000000d1",
    modelName: "gone",
  };
  const memberOrphan: RecordedDataOwner = {
    ...shareOrphan,
    modelType: MEMBER_TYPE.normalized,
    modelId: "00000000-0000-4000-8000-0000000000d2",
  };
  const deps = typedDeps([shareOrphan, memberOrphan]);

  const single = await resolveDataOwner("data get", deps, {
    modelIdOrName: "gone",
    modelType: SHARE_TYPE,
  });
  const untyped = await resolveDataOwner("data get", deps, {
    modelIdOrName: "gone",
  });
  const none = await resolveDataOwner("data get", deps, {
    modelIdOrName: "gone",
    modelType: ModelType.create("test/other"),
  });

  assertEquals(
    single.kind === "found" ? single.modelId : null,
    shareOrphan.modelId,
  );
  assertEquals(
    untyped.kind === "error" ? untyped.error.code : null,
    "validation_failed",
  );
  assertEquals(none.kind === "error" ? none.error.code : null, "not_found");
});

Deno.test("resolveDataOwner: a given recorded owner of another type than asked is not found", async () => {
  const result = await resolveDataOwner("data get", typedDeps(), {
    modelIdOrName: ORPHAN_A.modelId,
    byId: true,
    recordedOwner: ORPHAN_A,
    modelType: SHARE_TYPE,
  });
  assertEquals(result.kind === "error" ? result.error.code : null, "not_found");
});

Deno.test("resolveDataOwner: a typed read without a typed lookup wired throws", async () => {
  const { lookupDefinitionOfType: _, ...deps } = typedDeps();
  await assertRejects(
    () =>
      resolveDataOwner("data get", deps, {
        modelIdOrName: "edge-1",
        modelType: SHARE_TYPE,
      }),
    Error,
    "a typed lookup was requested but none is wired",
  );
});

Deno.test("resolveDataOwner: an untyped name shared by owners of other types is refused, naming each", async () => {
  const byName = await resolveDataOwner("data get", typedDeps(), {
    modelIdOrName: "edge-1",
  });
  const byIdWithName = await resolveDataOwner("data get", typedDeps(), {
    modelIdOrName: MEMBER.id,
    byId: true,
    expectedName: "edge-1",
    requestedName: "edge-1",
  });
  for (const result of [byName, byIdWithName]) {
    assertEquals(
      result.kind === "error" ? result.error.code : null,
      "validation_failed",
    );
    assertEquals(
      result.kind === "error" ? result.error.details : null,
      {
        name: "edge-1",
        owners: [
          {
            modelType: MEMBER_TYPE.normalized,
            modelId: MEMBER.id,
            modelName: "edge-1",
          },
          {
            modelType: SHARE_TYPE.normalized,
            modelId: SHARE.id,
            modelName: "edge-1",
          },
        ],
      },
    );
  }
  assertStringIncludes(
    byName.kind === "error" ? byName.error.message : "",
    "test/member, test/share",
  );
});

Deno.test("resolveDataOwner: a same-named owner the caller may not read never makes a name ambiguous", async () => {
  for (
    const canReadOwner of [
      () => Promise.resolve(false),
      () => Promise.reject(new Error("lookup failed")),
    ]
  ) {
    const result = await resolveDataOwner("data get", typedDeps(), {
      modelIdOrName: "edge-1",
      canReadOwner,
    });
    assertEquals(result.kind === "found" ? result.modelId : null, MEMBER.id);
  }
});

Deno.test("resolveDataOwner: a read that matched an id rather than a name is never ambiguous", async () => {
  const result = await resolveDataOwner("data get", typedDeps(), {
    modelIdOrName: MEMBER.id,
  });
  assertEquals(result.kind === "found" ? result.modelId : null, MEMBER.id);
});

Deno.test("resolveDataOwner: a typed read is never ambiguous", async () => {
  let asked = false;
  const result = await resolveDataOwner(
    "data get",
    {
      ...typedDeps(),
      findSameNamedOwners: () => {
        asked = true;
        return Promise.resolve([]);
      },
    },
    { modelIdOrName: "edge-1", modelType: MEMBER_TYPE },
  );
  assertEquals(result.kind === "found" ? result.modelId : null, MEMBER.id);
  assertEquals(asked, false);
});

Deno.test("resolveDataOwner: a by-id read of a request that sent the id, not the name, is never ambiguous", async () => {
  const result = await resolveDataOwner("data get", typedDeps(), {
    modelIdOrName: MEMBER.id,
    byId: true,
    expectedName: "edge-1",
  });
  assertEquals(result.kind === "found" ? result.modelId : null, MEMBER.id);
});
