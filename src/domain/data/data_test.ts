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
  Data,
  dataNamePortability,
  findReservedTagKey,
  isReservedDataName,
  isReservedTagKey,
  isWindowsDeviceName,
  isWindowsReservedName,
  windowsForbiddenCharacter,
} from "./data.ts";
import type { OwnerDefinition } from "./data_metadata.ts";

function createTestOwner(): OwnerDefinition {
  return {
    ownerType: "model-method",
    ownerRef: "test/model:test-method",
  };
}

Deno.test("Data.create generates UUID if not provided", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(typeof data.id, "string");
  assertEquals(data.id.length, 36);
});

Deno.test("Data.create uses provided ID", () => {
  const owner = createTestOwner();
  const id = "550e8400-e29b-41d4-a716-446655440001";
  const data = Data.create({
    id,
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.id, id);
});

Deno.test("Data.create sets default version to 1", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.version, 1);
});

Deno.test("Data.create uses provided version", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    version: 3,
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.version, 3);
});

Deno.test("Data.create sets createdAt to now if not provided", () => {
  const owner = createTestOwner();
  const before = new Date();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  const after = new Date();

  assertEquals(data.createdAt >= before, true);
  assertEquals(data.createdAt <= after, true);
});

Deno.test("Data.create uses provided createdAt", () => {
  const owner = createTestOwner();
  const createdAt = new Date("2023-01-01T00:00:00Z");
  const data = Data.create({
    name: "test-data",
    createdAt,
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.createdAt.getTime(), createdAt.getTime());
});

Deno.test("Data.create requires type tag in tags", () => {
  const owner = createTestOwner();
  assertThrows(
    () =>
      Data.create({
        name: "test-data",
        contentType: "text/plain",
        lifetime: "infinite",
        garbageCollection: 5,
        tags: { notType: "value" },
        ownerDefinition: owner,
      }),
    Error,
    "tags must include 'type' key",
  );
});

Deno.test("Data.create validates duration lifetime format", () => {
  const owner = createTestOwner();
  const dataHours = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "24h",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(dataHours.lifetime, "24h");

  const dataDays = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "7d",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(dataDays.lifetime, "7d");

  const dataWeeks = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "2w",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(dataWeeks.lifetime, "2w");
});

Deno.test("Data.create validates special lifetime values", () => {
  const owner = createTestOwner();

  const dataEphemeral = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "ephemeral",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(dataEphemeral.lifetime, "ephemeral");

  const dataInfinite = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(dataInfinite.lifetime, "infinite");

  const dataJob = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "job",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(dataJob.lifetime, "job");

  const dataWorkflow = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "workflow",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(dataWorkflow.lifetime, "workflow");
});

Deno.test("Data.create throws on invalid lifetime format", () => {
  const owner = createTestOwner();
  assertThrows(
    () =>
      Data.create({
        name: "test-data",
        contentType: "text/plain",
        lifetime: "invalid" as "infinite",
        garbageCollection: 5,
        tags: { type: "test" },
        ownerDefinition: owner,
      }),
    Error,
  );
});

Deno.test("Data toData/fromData roundtrip", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "application/json",
    lifetime: "7d",
    garbageCollection: 10,
    streaming: true,
    tags: { type: "log", source: "test" },
    ownerDefinition: owner,
    size: 1024,
    checksum: "abc123",
  });

  const serialized = data.toData();
  const restored = Data.fromData(serialized);

  assertEquals(restored.id, data.id);
  assertEquals(restored.name, data.name);
  assertEquals(restored.version, data.version);
  assertEquals(restored.contentType, data.contentType);
  assertEquals(restored.lifetime, data.lifetime);
  assertEquals(restored.garbageCollection, data.garbageCollection);
  assertEquals(restored.streaming, data.streaming);
  assertEquals(restored.tags, data.tags);
  assertEquals(restored.ownerDefinition, data.ownerDefinition);
  assertEquals(restored.createdAt.getTime(), data.createdAt.getTime());
  assertEquals(restored.size, data.size);
  assertEquals(restored.checksum, data.checksum);
});

Deno.test("Data.isOwnedBy validates ownerType and ownerRef", () => {
  const owner1 = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner1,
  });

  assertEquals(data.isOwnedBy(owner1), true);

  const owner2: OwnerDefinition = {
    ownerType: "model-method",
    ownerRef: "other/model:other-method",
  };
  assertEquals(data.isOwnedBy(owner2), false);

  const owner3: OwnerDefinition = {
    ownerType: "workflow-step",
    ownerRef: "test/model:test-method",
  };
  assertEquals(data.isOwnedBy(owner3), false);

  const owner4: OwnerDefinition = {
    ownerType: "model-method",
    ownerRef: "test/model:test-method",
  };
  assertEquals(data.isOwnedBy(owner4), true);
});

Deno.test("Data.type returns type tag", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "resource" },
    ownerDefinition: owner,
  });
  assertEquals(data.type, "resource");
});

Deno.test("Data.withNewVersion creates new version", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });

  const newVersion = data.withNewVersion({
    version: 2,
    size: 2048,
    checksum: "newchecksum",
  });

  assertEquals(newVersion.id, data.id);
  assertEquals(newVersion.name, data.name);
  assertEquals(newVersion.version, 2);
  assertEquals(newVersion.contentType, data.contentType);
  assertEquals(newVersion.lifetime, data.lifetime);
  assertEquals(newVersion.garbageCollection, data.garbageCollection);
  assertEquals(newVersion.tags, data.tags);
  assertEquals(newVersion.ownerDefinition, data.ownerDefinition);
  assertEquals(newVersion.size, 2048);
  assertEquals(newVersion.checksum, "newchecksum");
});

Deno.test("Data.create with garbage collection as version count", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.garbageCollection, 5);
});

Deno.test("Data.create with garbage collection as duration", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: "30d",
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.garbageCollection, "30d");
});

Deno.test("Data.create rejects name with '..'", () => {
  const owner = createTestOwner();
  assertThrows(
    () =>
      Data.create({
        name: "../escape",
        contentType: "text/plain",
        lifetime: "infinite",
        garbageCollection: 5,
        tags: { type: "test" },
        ownerDefinition: owner,
      }),
    Error,
    "path traversal",
  );
});

Deno.test("Data.create rejects name with '/'", () => {
  const owner = createTestOwner();
  assertThrows(
    () =>
      Data.create({
        name: "foo/bar",
        contentType: "text/plain",
        lifetime: "infinite",
        garbageCollection: 5,
        tags: { type: "test" },
        ownerDefinition: owner,
      }),
    Error,
    "path traversal",
  );
});

Deno.test("Data.create rejects name with '\\'", () => {
  const owner = createTestOwner();
  assertThrows(
    () =>
      Data.create({
        name: "foo\\bar",
        contentType: "text/plain",
        lifetime: "infinite",
        garbageCollection: 5,
        tags: { type: "test" },
        ownerDefinition: owner,
      }),
    Error,
    "path traversal",
  );
});

Deno.test("Data.create rejects name with null byte", () => {
  const owner = createTestOwner();
  assertThrows(
    () =>
      Data.create({
        name: "foo\0bar",
        contentType: "text/plain",
        lifetime: "infinite",
        garbageCollection: 5,
        tags: { type: "test" },
        ownerDefinition: owner,
      }),
    Error,
    "path traversal",
  );
});

Deno.test("Data.create accepts valid names with hyphens, dots, and underscores", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "my-data.v2_final",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.name, "my-data.v2_final");
});

Deno.test("Data.create defaults streaming to false", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.streaming, false);
});

Deno.test("Data.create uses provided streaming value", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    streaming: true,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.streaming, true);
});

Deno.test("Data.create normalizes '0h' lifetime to 'workflow'", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "0h",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.lifetime, "workflow");
});

Deno.test("Data.create normalizes '0d' lifetime to 'workflow'", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "0d",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.lifetime, "workflow");
});

Deno.test("Data.create normalizes '0mo' lifetime to 'workflow'", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "0mo",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.lifetime, "workflow");
});

Deno.test("Data.create normalizes '00w' lifetime to 'workflow'", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "00w",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.lifetime, "workflow");
});

Deno.test("Data.create does not normalize non-zero durations", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "7d",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.lifetime, "7d");
});

Deno.test("Data.fromData normalizes '0h' lifetime to 'workflow'", () => {
  const owner = createTestOwner();
  const original = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "1h",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });

  const persisted = original.toData();
  persisted.lifetime = "0h";

  const restored = Data.fromData(persisted);
  assertEquals(restored.lifetime, "workflow");
});

Deno.test("Data.fromData normalizes '0d' lifetime to 'workflow'", () => {
  const owner = createTestOwner();
  const original = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "1d",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });

  const persisted = original.toData();
  persisted.lifetime = "0d";

  const restored = Data.fromData(persisted);
  assertEquals(restored.lifetime, "workflow");
});

Deno.test("Data.fromData preserves non-zero lifetime", () => {
  const owner = createTestOwner();
  const original = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "7d",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });

  const persisted = original.toData();
  const restored = Data.fromData(persisted);
  assertEquals(restored.lifetime, "7d");
});

Deno.test("Data.fromData preserves 'workflow' lifetime", () => {
  const owner = createTestOwner();
  const original = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "workflow",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });

  const persisted = original.toData();
  const restored = Data.fromData(persisted);
  assertEquals(restored.lifetime, "workflow");
});

Deno.test("Data roundtrip normalizes zero-duration: create with '0h' -> toData -> fromData -> 'workflow'", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "roundtrip-test",
    contentType: "application/json",
    lifetime: "0h",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });

  assertEquals(data.lifetime, "workflow");

  const serialized = data.toData();
  assertEquals(serialized.lifetime, "workflow");

  const restored = Data.fromData(serialized);
  assertEquals(restored.lifetime, "workflow");
});

Deno.test("Data.create defaults lifecycle to 'active'", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.lifecycle, "active");
  assertEquals(data.isDeleted, false);
});

Deno.test("Data.create with lifecycle 'deleted'", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
    lifecycle: "deleted",
  });
  assertEquals(data.lifecycle, "deleted");
  assertEquals(data.isDeleted, true);
});

Deno.test("Data.isDeleted returns true for deleted lifecycle", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
    lifecycle: "deleted",
  });
  assertEquals(data.isDeleted, true);
});

Deno.test("Data.isDeleted returns false for active lifecycle", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.isDeleted, false);
});

Deno.test("Data.withDeletionMarker creates a deleted version", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });

  const marker = data.withDeletionMarker({ version: 2 });

  assertEquals(marker.id, data.id);
  assertEquals(marker.name, data.name);
  assertEquals(marker.version, 2);
  assertEquals(marker.contentType, "application/json");
  assertEquals(marker.streaming, false);
  assertEquals(marker.lifecycle, "deleted");
  assertEquals(marker.isDeleted, true);
  assertEquals(marker.lifetime, data.lifetime);
  assertEquals(marker.garbageCollection, data.garbageCollection);
  assertEquals(marker.tags, data.tags);
  assertEquals(marker.ownerDefinition, data.ownerDefinition);
});

Deno.test("Data toData includes lifecycle when deleted", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
    lifecycle: "deleted",
  });

  const serialized = data.toData();
  assertEquals(serialized.lifecycle, "deleted");
});

Deno.test("Data toData omits lifecycle when active", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });

  const serialized = data.toData();
  assertEquals(serialized.lifecycle, undefined);
});

Deno.test("Data.fromData defaults lifecycle to 'active' when missing", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });

  const serialized = data.toData();
  delete serialized.lifecycle;

  const restored = Data.fromData(serialized);
  assertEquals(restored.lifecycle, "active");
  assertEquals(restored.isDeleted, false);
});

Deno.test("Data.fromData reads lifecycle 'deleted' from disk", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
    lifecycle: "deleted",
  });

  const serialized = data.toData();
  const restored = Data.fromData(serialized);
  assertEquals(restored.lifecycle, "deleted");
  assertEquals(restored.isDeleted, true);
});

Deno.test("Data lifecycle roundtrip: deleted", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "lifecycle-roundtrip",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
    lifecycle: "deleted",
  });

  const serialized = data.toData();
  assertEquals(serialized.lifecycle, "deleted");

  const restored = Data.fromData(serialized);
  assertEquals(restored.lifecycle, "deleted");
  assertEquals(restored.isDeleted, true);
});

Deno.test("Data.withNewVersion preserves lifecycle", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
    lifecycle: "deleted",
  });

  const newVersion = data.withNewVersion({ version: 2 });
  assertEquals(newVersion.lifecycle, "deleted");
});

Deno.test("Data.withRenameMarker creates a deleted version with forward reference", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "old-name",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });

  const marker = data.withRenameMarker({ version: 2, renamedTo: "new-name" });

  assertEquals(marker.id, data.id);
  assertEquals(marker.name, data.name);
  assertEquals(marker.version, 2);
  assertEquals(marker.contentType, "application/json");
  assertEquals(marker.streaming, false);
  assertEquals(marker.lifecycle, "deleted");
  assertEquals(marker.isDeleted, true);
  assertEquals(marker.isRenamed, true);
  assertEquals(marker.renamedTo, "new-name");
  assertEquals(marker.lifetime, data.lifetime);
  assertEquals(marker.garbageCollection, data.garbageCollection);
  assertEquals(marker.tags, data.tags);
  assertEquals(marker.ownerDefinition, data.ownerDefinition);
});

Deno.test("Data.isRenamed returns false for active data", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });
  assertEquals(data.isRenamed, false);
});

Deno.test("Data.isRenamed returns false for deleted data without renamedTo", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
    lifecycle: "deleted",
  });
  assertEquals(data.isRenamed, false);
  assertEquals(data.isDeleted, true);
});

Deno.test("Data.isRenamed returns true for deleted data with renamedTo", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "old-name",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
    lifecycle: "deleted",
    renamedTo: "new-name",
  });
  assertEquals(data.isRenamed, true);
  assertEquals(data.renamedTo, "new-name");
});

Deno.test("Data toData/fromData roundtrip preserves renamedTo", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "old-name",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
    lifecycle: "deleted",
    renamedTo: "new-name",
  });

  const serialized = data.toData();
  assertEquals(serialized.renamedTo, "new-name");
  assertEquals(serialized.lifecycle, "deleted");

  const restored = Data.fromData(serialized);
  assertEquals(restored.renamedTo, "new-name");
  assertEquals(restored.isRenamed, true);
});

Deno.test("Data.withNewVersion preserves renamedTo", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "old-name",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
    lifecycle: "deleted",
    renamedTo: "new-name",
  });

  const newVersion = data.withNewVersion({ version: 2 });
  assertEquals(newVersion.renamedTo, "new-name");
  assertEquals(newVersion.isRenamed, true);
});

Deno.test("Data toData omits renamedTo when not set", () => {
  const owner = createTestOwner();
  const data = Data.create({
    name: "test-data",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: owner,
  });

  const serialized = data.toData();
  assertEquals(serialized.renamedTo, undefined);
});

Deno.test("isReservedDataName: returns true for 'latest'", () => {
  assertEquals(isReservedDataName("latest"), true);
});

Deno.test("isReservedDataName: returns true case-insensitively", () => {
  assertEquals(isReservedDataName("LATEST"), true);
  assertEquals(isReservedDataName("Latest"), true);
});

Deno.test("isReservedDataName: returns false for non-reserved names", () => {
  assertEquals(isReservedDataName("vms"), false);
  assertEquals(isReservedDataName("my-data"), false);
  assertEquals(isReservedDataName("latest-version"), false);
});

Deno.test("isReservedTagKey: returns true for keys under the _swamp. prefix", () => {
  assertEquals(isReservedTagKey("_swamp.sensitiveFields"), true);
  assertEquals(isReservedTagKey("_swamp.anything"), true);
  assertEquals(isReservedTagKey("_swamp."), true);
});

Deno.test("isReservedTagKey: returns false for lookalike keys", () => {
  assertEquals(isReservedTagKey("swamp.sensitiveFields"), false);
  assertEquals(isReservedTagKey("_swampx"), false);
  assertEquals(isReservedTagKey("_swamp"), false);
  assertEquals(isReservedTagKey("_SWAMP.sensitiveFields"), false);
  assertEquals(isReservedTagKey("my._swamp.key"), false);
  assertEquals(isReservedTagKey(" _swamp.sensitiveFields"), false);
});

Deno.test("isReservedTagKey: returns true for the specName key the writers set (swamp-club#3684)", () => {
  assertEquals(isReservedTagKey("specName"), true);
  assertEquals(isReservedTagKey("SpecName"), false);
  assertEquals(isReservedTagKey("specname"), false);
  assertEquals(isReservedTagKey("specNames"), false);
  assertEquals(isReservedTagKey(" specName"), false);
  assertEquals(isReservedTagKey("modelName"), false);
  assertEquals(isReservedTagKey("type"), false);
});

Deno.test("findReservedTagKey: returns the reserved key, or undefined when none", () => {
  assertEquals(
    findReservedTagKey({ env: "prod", "_swamp.sensitiveFields": "*" }),
    "_swamp.sensitiveFields",
  );
  assertEquals(
    findReservedTagKey({ env: "prod", specName: "creds" }),
    "specName",
  );
  assertEquals(findReservedTagKey({ env: "prod", team: "infra" }), undefined);
  assertEquals(findReservedTagKey({}), undefined);
});

Deno.test("dataNamePortability: refuses each Windows-forbidden character on windows and warns elsewhere", () => {
  for (const c of ["<", ">", ":", '"', "|", "?", "*"]) {
    const name = `owner${c}repo`;
    const windows = dataNamePortability(name, "windows");
    assertEquals(windows.kind, "refuse");
    if (windows.kind === "refuse") {
      assertEquals(
        windows.problem,
        `contains '${c}', which Windows does not allow in file names`,
      );
    }
    assertEquals(dataNamePortability(name, "linux").kind, "warn");
    assertEquals(dataNamePortability(name, "darwin").kind, "warn");
  }
});

Deno.test("dataNamePortability: names a control character by code point", () => {
  for (let code = 1; code < 32; code++) {
    const result = dataNamePortability(
      `a${String.fromCharCode(code)}b`,
      "windows",
    );
    assertEquals(result.kind, "refuse");
    if (result.kind === "refuse") {
      assertEquals(
        result.problem,
        `contains the control character U+${
          code.toString(16).toUpperCase().padStart(4, "0")
        }, which Windows does not allow in file names`,
      );
    }
  }
});

Deno.test("dataNamePortability: reserved device names only warn, on every os", () => {
  const reserved = [
    "CON",
    "con",
    "Prn",
    "AUX",
    "nul",
    "COM1",
    "com9",
    "LPT1",
    "lpt9",
    "NUL.txt",
    "con.tar.gz",
  ];
  for (const name of reserved) {
    for (const os of ["linux", "darwin", "windows"] as const) {
      assertEquals(dataNamePortability(name, os), {
        kind: "warn",
        problem: "is a device name Windows reserves",
      });
    }
  }
});

Deno.test("dataNamePortability: a trailing dot or space only warns, on every os", () => {
  for (const os of ["linux", "darwin", "windows"] as const) {
    assertEquals(dataNamePortability("trailing.", os), {
      kind: "warn",
      problem: "ends with a dot, which Windows drops from file names",
    });
    assertEquals(dataNamePortability("trailing ", os), {
      kind: "warn",
      problem: "ends with a space, which Windows drops from file names",
    });
  }
});

Deno.test("dataNamePortability: ordinary names are ok on every os", () => {
  const names = [
    "main",
    "owner-repo-branches",
    "result-prod",
    "COM10",
    "CONSOLE",
    "LPT0",
    "a.b",
    ".hidden",
    "with space",
    "café",
    "token-main",
    "log",
  ];
  for (const name of names) {
    for (const os of ["linux", "darwin", "windows"] as const) {
      assertEquals(dataNamePortability(name, os), { kind: "ok" }, name);
    }
  }
});

Deno.test("windowsForbiddenCharacter: finds the first character Windows refuses in a file name", () => {
  for (const c of ["<", ">", ":", '"', "|", "?", "*", "\u0001", "\u001f"]) {
    assertEquals(windowsForbiddenCharacter(`a${c}b`), c);
  }
  assertEquals(windowsForbiddenCharacter("host:8080|x"), ":");
  assertEquals(windowsForbiddenCharacter("report-2026.json"), undefined);
});

Deno.test("isWindowsReservedName: device names in any case, with or without an extension", () => {
  for (const name of ["CON", "nul", "Com1", "LPT9.txt", "aux.tar.gz"]) {
    assertEquals(isWindowsReservedName(name), true, name);
  }
  for (const name of ["console", "COM10", "nul-ish", "my.nul"]) {
    assertEquals(isWindowsReservedName(name), false, name);
  }
});

Deno.test("isWindowsDeviceName: only a bare device name, which Windows refuses outright", () => {
  for (const name of ["CON", "nul", "Com1", "lpt9"]) {
    assertEquals(isWindowsDeviceName(name), true, name);
  }
  for (const name of ["aux.json", "LPT9.txt", "console", "COM10"]) {
    assertEquals(isWindowsDeviceName(name), false, name);
  }
});
