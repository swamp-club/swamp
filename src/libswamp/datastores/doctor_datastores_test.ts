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

import type { DatastoreEngine } from "../../domain/datastore/datastore_format.ts";
import type { OrphanedLog } from "../../domain/data/orphaned_logs.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join, SEPARATOR } from "@std/path";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  type BehaviorNamesFinding,
  behaviorNamesFindingMessage,
  behaviorNamesPassed,
  cacheWipeRefusal,
  type CatalogCompletenessSummary,
  checksNotRun,
  doctorDatastores,
  type DoctorDatastoresDeps,
  type DoctorDatastoresEvent,
  repairCatalogDuplicateLatest,
  type RepairCatalogDuplicateLatestEvent,
  repairCatalogIndex,
  type RepairCatalogIndexEvent,
  repairDatastoreContamination,
  type RepairDatastoresDeps,
  type RepairDatastoresEvent,
  repairUnmigratedData,
  type RepairUnmigratedDataDeps,
  type RepairUnmigratedDataEvent,
  repairUnpushedCacheFiles,
  type RepairUnpushedFilesDeps,
  type RepairUnpushedFilesEvent,
  repairUnreadableVersions,
  type RepairUnreadableVersionsDeps,
  type RepairUnreadableVersionsEvent,
  unpushedFilesClear,
  unpushedRepairUnsupportedMessage,
  UNREADABLE_VERSIONS_LISTED,
  type V3ContentSummary,
} from "./doctor_datastores.ts";
import {
  SyncTimeoutError,
  type UnpushedFilesSummary,
} from "../../domain/datastore/datastore_sync_service.ts";
import type { UnreadableDataVersion } from "../../domain/data/unreadable_data_version.ts";
import type { MixedKindDataName } from "../../domain/data/mixed_kind_data_name.ts";
import type { RenameDamage } from "../../domain/data/rename_damage.ts";
import {
  repairDatastoreFormatMarker,
  type RepairDatastoreFormatMarkerDeps,
  type RepairDatastoreFormatMarkerEvent,
  repairPreV3Records,
  type RepairPreV3RecordsDeps,
  type RepairPreV3RecordsEvent,
} from "./doctor_datastores.ts";
import { UserError } from "../../domain/errors.ts";
import type { DatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import type { RetentionCheckSummary } from "./retention_check.ts";

function makeDeps(
  config: DatastoreConfig,
  healthResult: { healthy: boolean; message: string; latencyMs: number },
  vaults: Array<{ name: string; type: string }>,
): DoctorDatastoresDeps {
  return {
    engine: config.format === 3 ? "v3" : "v2",
    getDatastoreConfig: () => Promise.resolve(config),
    checkHealth: () => Promise.resolve(healthResult),
    getVaultConfigs: () => Promise.resolve(vaults),
  };
}

const filesystemConfig: DatastoreConfig = {
  type: "filesystem",
  path: "/tmp/test-repo/.swamp",
};

const customConfig: DatastoreConfig = {
  type: "@swamp/s3-datastore",
  config: { bucket: "test-bucket" },
  datastorePath: "/tmp/cache",
};

Deno.test("doctorDatastores: filesystem datastore, healthy", async () => {
  const deps = makeDeps(
    filesystemConfig,
    { healthy: true, message: "Datastore is accessible", latencyMs: 1 },
    [],
  );

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.datastoreType, "filesystem");
    assertEquals(completed.data.isCustom, false);
    assertEquals(completed.data.healthFindings.length, 1);
    assertEquals(completed.data.healthFindings[0].passed, true);
    assertEquals(completed.data.vaultMismatchFindings.length, 0);
  }
});

Deno.test("doctorDatastores: custom datastore, healthy, no local_encryption vaults", async () => {
  const deps = makeDeps(
    customConfig,
    { healthy: true, message: "S3 bucket accessible", latencyMs: 42 },
    [{ name: "prod-vault", type: "aws_secretsmanager" }],
  );

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.datastoreType, "@swamp/s3-datastore");
    assertEquals(completed.data.isCustom, true);
    assertEquals(completed.data.healthFindings.length, 1);
    assertEquals(completed.data.healthFindings[0].passed, true);
    assertEquals(completed.data.vaultMismatchFindings.length, 0);
  }
});

Deno.test("doctorDatastores: custom datastore, unhealthy", async () => {
  const deps = makeDeps(
    customConfig,
    { healthy: false, message: "S3 bucket not found", latencyMs: 100 },
    [],
  );

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.healthFindings.length, 1);
    assertEquals(completed.data.healthFindings[0].passed, false);
    assertEquals(
      completed.data.healthFindings[0].message,
      "S3 bucket not found",
    );
  }
});

Deno.test("doctorDatastores: custom datastore, healthy, local_encryption vaults flagged", async () => {
  const deps = makeDeps(
    customConfig,
    { healthy: true, message: "S3 bucket accessible", latencyMs: 30 },
    [
      { name: "local-vault", type: "local_encryption" },
      { name: "remote-vault", type: "aws_secretsmanager" },
    ],
  );

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.healthFindings[0].passed, true);
    assertEquals(completed.data.vaultMismatchFindings.length, 1);
    assertEquals(
      completed.data.vaultMismatchFindings[0].vaultName,
      "local-vault",
    );
    assertEquals(
      completed.data.vaultMismatchFindings[0].vaultType,
      "local_encryption",
    );
  }
});

Deno.test("doctorDatastores: filesystem datastore skips vault mismatch check", async () => {
  const deps = makeDeps(
    filesystemConfig,
    { healthy: true, message: "Datastore is accessible", latencyMs: 1 },
    [{ name: "local-vault", type: "local_encryption" }],
  );

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.vaultMismatchFindings.length, 0);
  }
});

Deno.test("doctorDatastores: emits scanning event first", async () => {
  const deps = makeDeps(
    filesystemConfig,
    { healthy: true, message: "OK", latencyMs: 1 },
    [],
  );

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  assertEquals(events[0].kind, "scanning");
  assertEquals(events[1].kind, "completed");
});

Deno.test("doctorDatastores: flags un-migrated data when namespace is set", async () => {
  const configWithNs: DatastoreConfig = {
    type: "@swamp/s3-datastore",
    config: { bucket: "test" },
    datastorePath: "/tmp/cache",
    namespace: "infra",
  };
  const deps: DoctorDatastoresDeps = {
    engine: "v2",
    getDatastoreConfig: () => Promise.resolve(configWithNs),
    checkHealth: () =>
      Promise.resolve({ healthy: true, message: "OK", latencyMs: 1 }),
    getVaultConfigs: () => Promise.resolve([]),
    checkUnmigratedData: () =>
      Promise.resolve({ unmigrated: true, directories: ["data", "outputs"] }),
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const nsFinding = completed.data.healthFindings.find(
      (f) => f.check === "namespace_migration",
    );
    assertEquals(nsFinding?.passed, false);
    assertEquals(nsFinding?.message.includes("data, outputs"), true);
  }
});

Deno.test("doctorDatastores: passes when all data is under namespace", async () => {
  const configWithNs: DatastoreConfig = {
    type: "@swamp/s3-datastore",
    config: { bucket: "test" },
    datastorePath: "/tmp/cache",
    namespace: "infra",
  };
  const deps: DoctorDatastoresDeps = {
    engine: "v2",
    getDatastoreConfig: () => Promise.resolve(configWithNs),
    checkHealth: () =>
      Promise.resolve({ healthy: true, message: "OK", latencyMs: 1 }),
    getVaultConfigs: () => Promise.resolve([]),
    checkUnmigratedData: () =>
      Promise.resolve({ unmigrated: false, directories: [] }),
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const nsFinding = completed.data.healthFindings.find(
      (f) => f.check === "namespace_migration",
    );
    assertEquals(nsFinding?.passed, true);
  }
});

Deno.test("doctorDatastores: skips namespace check when no namespace configured", async () => {
  const deps = makeDeps(
    customConfig,
    { healthy: true, message: "OK", latencyMs: 1 },
    [],
  );

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const nsFinding = completed.data.healthFindings.find(
      (f) => f.check === "namespace_migration",
    );
    assertEquals(nsFinding, undefined);
  }
});

const customConfigWithNs: DatastoreConfig = {
  type: "@swamp/s3-datastore",
  config: { bucket: "test" },
  datastorePath: "/tmp/cache",
  namespace: "dwh-infra",
};

Deno.test("doctorDatastores: detects namespace contamination", async () => {
  const deps: DoctorDatastoresDeps = {
    engine: "v2",
    getDatastoreConfig: () => Promise.resolve(customConfigWithNs),
    checkHealth: () =>
      Promise.resolve({ healthy: true, message: "OK", latencyMs: 1 }),
    getVaultConfigs: () => Promise.resolve([]),
    checkNamespaceContamination: () =>
      Promise.resolve({
        foreignNamespaces: [
          { namespace: "asdlc", objectCount: 803 },
          { namespace: "swamp-extensions", objectCount: 13934 },
        ],
        totalForeignObjects: 14737,
        deleted: 0,
      }),
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const cFinding = completed.data.healthFindings.find(
      (f) => f.check === "namespace_contamination",
    );
    assertEquals(cFinding?.passed, false);
    assertEquals(cFinding?.message.includes("14737"), true);

    assertEquals(
      completed.data.contaminationFinding?.totalForeignObjects,
      14737,
    );
    assertEquals(
      completed.data.contaminationFinding?.foreignNamespaces.length,
      2,
    );
  }
});

Deno.test("doctorDatastores: passes when no contamination found", async () => {
  const deps: DoctorDatastoresDeps = {
    engine: "v2",
    getDatastoreConfig: () => Promise.resolve(customConfigWithNs),
    checkHealth: () =>
      Promise.resolve({ healthy: true, message: "OK", latencyMs: 1 }),
    getVaultConfigs: () => Promise.resolve([]),
    checkNamespaceContamination: () =>
      Promise.resolve({
        foreignNamespaces: [],
        totalForeignObjects: 0,
        deleted: 0,
      }),
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const cFinding = completed.data.healthFindings.find(
      (f) => f.check === "namespace_contamination",
    );
    assertEquals(cFinding?.passed, true);
    assertEquals(completed.data.contaminationFinding, undefined);
  }
});

Deno.test("doctorDatastores: skips contamination check for filesystem datastores", async () => {
  const fsConfigWithNs: DatastoreConfig = {
    type: "filesystem",
    path: "/tmp/test-repo/.swamp",
    namespace: "my-ns",
  };
  const deps: DoctorDatastoresDeps = {
    engine: "v2",
    getDatastoreConfig: () => Promise.resolve(fsConfigWithNs),
    checkHealth: () =>
      Promise.resolve({ healthy: true, message: "OK", latencyMs: 1 }),
    getVaultConfigs: () => Promise.resolve([]),
    checkNamespaceContamination: () => {
      throw new Error("should not be called for filesystem datastores");
    },
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const cFinding = completed.data.healthFindings.find(
      (f) => f.check === "namespace_contamination",
    );
    assertEquals(cFinding, undefined);
    assertEquals(completed.data.contaminationFinding, undefined);
  }
});

Deno.test("doctorDatastores: skips contamination check when no namespace", async () => {
  const deps: DoctorDatastoresDeps = {
    engine: "v2",
    getDatastoreConfig: () => Promise.resolve(customConfig),
    checkHealth: () =>
      Promise.resolve({ healthy: true, message: "OK", latencyMs: 1 }),
    getVaultConfigs: () => Promise.resolve([]),
    checkNamespaceContamination: () => {
      throw new Error("should not be called without namespace");
    },
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.contaminationFinding, undefined);
  }
});

function makeRepairDeps(
  overrides: Partial<RepairDatastoresDeps> = {},
): RepairDatastoresDeps {
  return {
    getDatastoreConfig: () => Promise.resolve(customConfigWithNs),
    detectContamination: () =>
      Promise.resolve({
        foreignNamespaces: [
          { namespace: "asdlc", objectCount: 803 },
          { namespace: "swamp-extensions", objectCount: 13934 },
        ],
        totalForeignObjects: 14737,
        deleted: 0,
      }),
    deleteContamination: () =>
      Promise.resolve({
        foreignNamespaces: [
          { namespace: "asdlc", objectCount: 803 },
          { namespace: "swamp-extensions", objectCount: 13934 },
        ],
        totalForeignObjects: 14737,
        deleted: 14737,
      }),
    wipeLocalCache: () => Promise.resolve(),
    pullScoped: () => Promise.resolve(1500),
    invalidateWorkflowRunIndexes: () => Promise.resolve(3),
    invalidateCatalog: () => Promise.resolve(),
    ...overrides,
  };
}

Deno.test("repairDatastoreContamination: preview mode shows what would be cleaned", async () => {
  const deps = makeRepairDeps();

  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(createLibSwampContext(), deps, {
      confirm: false,
    }),
  );

  assertEquals(events[0].kind, "scanning");
  const preview = events.find((e) => e.kind === "preview");
  assertEquals(preview?.kind, "preview");
  if (preview?.kind === "preview") {
    assertEquals(preview.namespace, "dwh-infra");
    assertEquals(preview.contamination.totalForeignObjects, 14737);
    assertEquals(preview.contamination.foreignNamespaces.length, 2);
  }
  assertEquals(events.find((e) => e.kind === "completed"), undefined);
});

Deno.test("repairDatastoreContamination: confirm mode executes full repair", async () => {
  const callLog: string[] = [];
  const deps = makeRepairDeps({
    deleteContamination: () => {
      callLog.push("deleteContamination");
      return Promise.resolve({
        foreignNamespaces: [
          { namespace: "asdlc", objectCount: 803 },
        ],
        totalForeignObjects: 803,
        deleted: 803,
      });
    },
    wipeLocalCache: () => {
      callLog.push("wipeLocalCache");
      return Promise.resolve();
    },
    pullScoped: () => {
      callLog.push("pullScoped");
      return Promise.resolve(500);
    },
    invalidateWorkflowRunIndexes: () => {
      callLog.push("invalidateWorkflowRunIndexes");
      return Promise.resolve(2);
    },
    invalidateCatalog: () => {
      callLog.push("invalidateCatalog");
      return Promise.resolve();
    },
  });

  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(createLibSwampContext(), deps, {
      confirm: true,
    }),
  );

  assertEquals(callLog, [
    "deleteContamination",
    "wipeLocalCache",
    "pullScoped",
    "invalidateWorkflowRunIndexes",
    "invalidateCatalog",
  ]);

  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.namespace, "dwh-infra");
    assertEquals(completed.result.deletedObjects, 803);
    assertEquals(completed.result.filesPulled, 500);
    assertEquals(completed.result.workflowRunIndexesInvalidated, 2);
    assertEquals(completed.result.catalogInvalidated, true);
  }

  const steps = events.filter((e) => e.kind === "step");
  assertEquals(steps.length, 5);
  if (steps[0].kind === "step") {
    assertEquals(steps[0].step, 1);
  }
});

Deno.test("repairDatastoreContamination: not needed when no contamination", async () => {
  const deps = makeRepairDeps({
    detectContamination: () =>
      Promise.resolve({
        foreignNamespaces: [],
        totalForeignObjects: 0,
        deleted: 0,
      }),
  });

  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(createLibSwampContext(), deps, {
      confirm: true,
    }),
  );

  assertEquals(events[0].kind, "scanning");
  assertEquals(events[1].kind, "not_needed");
  assertEquals(events.length, 2);
});

Deno.test("repairDatastoreContamination: not needed when no namespace configured", async () => {
  const deps = makeRepairDeps({
    getDatastoreConfig: () => Promise.resolve(customConfig),
  });

  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(createLibSwampContext(), deps, {
      confirm: true,
    }),
  );

  assertEquals(events[0].kind, "scanning");
  assertEquals(events[1].kind, "not_needed");
});

Deno.test("repairDatastoreContamination: emits progress steps during confirm", async () => {
  const deps = makeRepairDeps();

  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(createLibSwampContext(), deps, {
      confirm: true,
    }),
  );

  const steps = events.filter(
    (e): e is Extract<RepairDatastoresEvent, { kind: "step" }> =>
      e.kind === "step",
  );

  assertEquals(steps.length, 5);
  for (let i = 0; i < steps.length; i++) {
    assertEquals(steps[i].step, i + 1);
    assertEquals(steps[i].total, 5);
  }

  assertEquals(steps[0].description.includes("Deleting"), true);
  assertEquals(steps[1].description.includes("Wiping"), true);
  assertEquals(steps[2].description.includes("Re-pulling"), true);
  assertEquals(steps[3].description.includes("workflow run"), true);
  assertEquals(steps[4].description.includes("catalog"), true);
});

Deno.test("repairDatastoreContamination: yields error event on mid-repair failure", async () => {
  const deps = makeRepairDeps({
    pullScoped: () => Promise.reject(new Error("network timeout")),
  });

  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(createLibSwampContext(), deps, {
      confirm: true,
    }),
  );

  const errorEvent = events.find((e) => e.kind === "error");
  assertEquals(errorEvent?.kind, "error");
  if (errorEvent?.kind === "error") {
    assertEquals(errorEvent.error.code, "repair_failed");
    assertEquals(errorEvent.error.message.includes("step 3/5"), true);
    assertEquals(errorEvent.error.message.includes("network timeout"), true);
    assertEquals(
      errorEvent.error.message.includes("swamp datastore sync --pull"),
      true,
    );
  }
  assertEquals(events.find((e) => e.kind === "completed"), undefined);
});

function makeUnmigratedDeps(
  overrides: Partial<RepairUnmigratedDataDeps> = {},
): RepairUnmigratedDataDeps {
  return {
    getBasePath: () => "/tmp/cache",
    getNamespace: () => "homelab",
    getDatastoreDirectories: () => [],
    listFiles: () => Promise.resolve([]),
    compareFiles: () => Promise.resolve(true),
    removeFile: () => Promise.resolve(),
    removeEmptyDirs: () => Promise.resolve(),
    dirExists: () => Promise.resolve(false),
    ...overrides,
  };
}

Deno.test("repairUnmigratedData: not needed when no root-level dirs have files", async () => {
  const deps = makeUnmigratedDeps();

  const events = await collect<RepairUnmigratedDataEvent>(
    repairUnmigratedData(createLibSwampContext(), deps, { confirm: true }),
  );

  assertEquals(events[0].kind, "scanning");
  assertEquals(events[1].kind, "not_needed");
  assertEquals(events.length, 2);
});

Deno.test("repairUnmigratedData: preview mode shows dirs without modifying", async () => {
  const removedFiles: string[] = [];
  const dataSuffix = `${SEPARATOR}data`;
  const outputsSuffix = `${SEPARATOR}outputs`;
  const deps = makeUnmigratedDeps({
    dirExists: (path) =>
      Promise.resolve(
        path.endsWith(dataSuffix) || path.endsWith(outputsSuffix),
      ),
    listFiles: (dir) => {
      if (dir.endsWith(dataSuffix)) {
        return Promise.resolve(["model/raw", "model/metadata.yaml"]);
      }
      if (dir.endsWith(outputsSuffix)) {
        return Promise.resolve(["report.yaml"]);
      }
      return Promise.resolve([]);
    },
    removeFile: (path) => {
      removedFiles.push(path);
      return Promise.resolve();
    },
  });

  const events = await collect<RepairUnmigratedDataEvent>(
    repairUnmigratedData(createLibSwampContext(), deps, { confirm: false }),
  );

  const preview = events.find((e) => e.kind === "preview");
  assertEquals(preview?.kind, "preview");
  if (preview?.kind === "preview") {
    assertEquals(preview.namespace, "homelab");
    assertEquals(preview.directories.includes("data"), true);
    assertEquals(preview.directories.includes("outputs"), true);
  }
  assertEquals(removedFiles.length, 0);
});

Deno.test("repairUnmigratedData: confirm removes identical duplicates", async () => {
  const removedFiles: string[] = [];
  const removedDirs: string[] = [];
  const dataSuffix = `${SEPARATOR}data`;

  const deps = makeUnmigratedDeps({
    dirExists: (path) => Promise.resolve(path.endsWith(dataSuffix)),
    listFiles: () => Promise.resolve(["model/raw", "model/metadata.yaml"]),
    compareFiles: () => Promise.resolve(true),
    removeFile: (path) => {
      removedFiles.push(path);
      return Promise.resolve();
    },
    removeEmptyDirs: (dir) => {
      removedDirs.push(dir);
      return Promise.resolve();
    },
  });

  const events = await collect<RepairUnmigratedDataEvent>(
    repairUnmigratedData(createLibSwampContext(), deps, { confirm: true }),
  );

  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.result.removedFiles, 2);
    assertEquals(completed.result.removedDirectories, ["data"]);
    assertEquals(completed.namespace, "homelab");
  }
  assertEquals(removedFiles.length, 2);
  assertEquals(removedFiles[0], join("/tmp/cache", "data", "model/raw"));
  assertEquals(
    removedFiles[1],
    join("/tmp/cache", "data", "model/metadata.yaml"),
  );
  assertEquals(removedDirs.length, 1);
  assertEquals(removedDirs[0], join("/tmp/cache", "data"));
});

Deno.test("repairUnmigratedData: errors on non-identical files without deleting anything", async () => {
  const removedFiles: string[] = [];
  const dataSuffix = `${SEPARATOR}data`;

  const deps = makeUnmigratedDeps({
    dirExists: (path) => Promise.resolve(path.endsWith(dataSuffix)),
    listFiles: () => Promise.resolve(["model/raw"]),
    compareFiles: () => Promise.resolve(false),
    removeFile: (path) => {
      removedFiles.push(path);
      return Promise.resolve();
    },
  });

  const events = await collect<RepairUnmigratedDataEvent>(
    repairUnmigratedData(createLibSwampContext(), deps, { confirm: true }),
  );

  const errorEvent = events.find((e) => e.kind === "error");
  assertEquals(errorEvent?.kind, "error");
  if (errorEvent?.kind === "error") {
    assertEquals(errorEvent.error.code, "non_identical_unmigrated_data");
    assertStringIncludes(errorEvent.error.message, "differ from");
    assertStringIncludes(
      errorEvent.error.message,
      "namespace migrate --confirm",
    );
  }
  assertEquals(removedFiles.length, 0);
});

Deno.test("repairUnmigratedData: handles multiple dirs, stops on first non-identical", async () => {
  const removedFiles: string[] = [];
  const dataSuffix = `${SEPARATOR}data`;
  const outputsSuffix = `${SEPARATOR}outputs`;

  const deps = makeUnmigratedDeps({
    dirExists: (path) =>
      Promise.resolve(
        path.endsWith(dataSuffix) || path.endsWith(outputsSuffix),
      ),
    listFiles: (dir) => {
      if (dir.endsWith(dataSuffix)) {
        return Promise.resolve(["file1.yaml"]);
      }
      if (dir.endsWith(outputsSuffix)) {
        return Promise.resolve(["report.yaml"]);
      }
      return Promise.resolve([]);
    },
    compareFiles: (_a, b) => {
      if (b.includes(`${SEPARATOR}outputs${SEPARATOR}`)) {
        return Promise.resolve(false);
      }
      return Promise.resolve(true);
    },
    removeFile: (path) => {
      removedFiles.push(path);
      return Promise.resolve();
    },
  });

  const events = await collect<RepairUnmigratedDataEvent>(
    repairUnmigratedData(createLibSwampContext(), deps, { confirm: true }),
  );

  const errorEvent = events.find((e) => e.kind === "error");
  assertEquals(errorEvent?.kind, "error");
  if (errorEvent?.kind === "error") {
    assertStringIncludes(errorEvent.error.message, "outputs");
  }
});

Deno.test("repairUnmigratedData: emits step events during confirm", async () => {
  const dataSuffix = `${SEPARATOR}data`;
  const outputsSuffix = `${SEPARATOR}outputs`;
  const deps = makeUnmigratedDeps({
    dirExists: (path) =>
      Promise.resolve(
        path.endsWith(dataSuffix) || path.endsWith(outputsSuffix),
      ),
    listFiles: () => Promise.resolve(["file.yaml"]),
    compareFiles: () => Promise.resolve(true),
  });

  const events = await collect<RepairUnmigratedDataEvent>(
    repairUnmigratedData(createLibSwampContext(), deps, { confirm: true }),
  );

  const steps = events.filter(
    (e): e is Extract<RepairUnmigratedDataEvent, { kind: "step" }> =>
      e.kind === "step",
  );
  assertEquals(steps.length, 2);
  assertStringIncludes(steps[0].description, "data/");
  assertStringIncludes(steps[1].description, "outputs/");
});

const completeSummary: CatalogCompletenessSummary = {
  diskRecords: 42,
  catalogRecords: 42,
  shortfalls: [],
  surplus: [],
};

const surplusSummary: CatalogCompletenessSummary = {
  diskRecords: 12,
  catalogRecords: 24,
  shortfalls: [],
  surplus: [
    {
      typeNormalized: "@williamjtlacroix/es-events",
      dataNames: 12,
      catalogRecords: 19818,
    },
  ],
};

const noClear = () => Promise.reject(new Error("clearSurplus must not run"));

const shortSummary: CatalogCompletenessSummary = {
  diskRecords: 330,
  catalogRecords: 16,
  shortfalls: [
    {
      typeNormalized: "@keeb/rottentomatoes",
      diskRecords: 314,
      catalogRecords: 0,
    },
  ],
  surplus: [],
};

Deno.test("doctorDatastores: reports a complete catalog as passing", async () => {
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(
      filesystemConfig,
      { healthy: true, message: "Datastore is accessible", latencyMs: 1 },
      [],
    ),
    checkCatalogCompleteness: () => Promise.resolve(completeSummary),
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const finding = completed.data.healthFindings.find(
      (f) => f.check === "catalog_completeness",
    );
    assertEquals(finding?.passed, true);
    assertStringIncludes(finding?.message ?? "", "42");
    assertEquals(completed.data.catalogCompletenessFinding, undefined);
  }
});

Deno.test("doctorDatastores: reports a short catalog and names the remedy", async () => {
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(
      filesystemConfig,
      { healthy: true, message: "Datastore is accessible", latencyMs: 1 },
      [],
    ),
    checkCatalogCompleteness: () => Promise.resolve(shortSummary),
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const finding = completed.data.healthFindings.find(
      (f) => f.check === "catalog_completeness",
    );
    assertEquals(finding?.passed, false);
    assertStringIncludes(finding?.message ?? "", "314");
    assertStringIncludes(
      finding?.message ?? "",
      "swamp doctor datastores --repair",
    );
    assertEquals(
      completed.data.catalogCompletenessFinding?.shortfalls.length,
      1,
    );
  }
});

// The catalog is a local index. A plain local repo with no namespace and no
// remote datastore is exactly where an incomplete one goes unnoticed, so the
// check must not be gated the way the migration and contamination checks are.
Deno.test("doctorDatastores: catalog check runs without a namespace or custom datastore", async () => {
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(
      filesystemConfig,
      { healthy: true, message: "Datastore is accessible", latencyMs: 1 },
      [],
    ),
    checkCatalogCompleteness: () => Promise.resolve(shortSummary),
    checkUnmigratedData: () =>
      Promise.resolve({ unmigrated: false, directories: [] }),
    checkNamespaceContamination: () => Promise.resolve(null),
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.isCustom, false);
    assertEquals(
      completed.data.healthFindings.some((f) =>
        f.check === "namespace_migration"
      ),
      false,
    );
    assertEquals(
      completed.data.healthFindings.some((f) =>
        f.check === "catalog_completeness"
      ),
      true,
    );
  }
});

Deno.test("repairCatalogIndex: no shortfall means nothing to repair", async () => {
  let invalidated = 0;
  const events = await collect<RepairCatalogIndexEvent>(
    repairCatalogIndex(
      createLibSwampContext(),
      {
        checkCompleteness: () => Promise.resolve(completeSummary),
        invalidateCatalog: () => {
          invalidated++;
          return Promise.resolve();
        },
        clearSurplus: noClear,
      },
      { confirm: true },
    ),
  );

  assertEquals(events.some((e) => e.kind === "not_needed"), true);
  assertEquals(invalidated, 0, "a healthy catalog must not be deleted");
});

Deno.test("repairCatalogIndex: previews without deleting when not confirmed", async () => {
  let invalidated = 0;
  const events = await collect<RepairCatalogIndexEvent>(
    repairCatalogIndex(
      createLibSwampContext(),
      {
        checkCompleteness: () => Promise.resolve(shortSummary),
        invalidateCatalog: () => {
          invalidated++;
          return Promise.resolve();
        },
        clearSurplus: noClear,
      },
      { confirm: false },
    ),
  );

  const preview = events.find((e) => e.kind === "preview");
  assertEquals(preview?.kind, "preview");
  if (preview?.kind === "preview") {
    assertEquals(preview.completeness.shortfalls.length, 1);
  }
  assertEquals(invalidated, 0, "preview must not touch the catalog");
});

Deno.test("repairCatalogIndex: invalidates the catalog exactly once when confirmed", async () => {
  const callLog: string[] = [];
  const events = await collect<RepairCatalogIndexEvent>(
    repairCatalogIndex(
      createLibSwampContext(),
      {
        checkCompleteness: () => {
          callLog.push("checkCompleteness");
          return Promise.resolve(shortSummary);
        },
        invalidateCatalog: () => {
          callLog.push("invalidateCatalog");
          return Promise.resolve();
        },
        clearSurplus: noClear,
      },
      { confirm: true },
    ),
  );

  assertEquals(callLog, ["checkCompleteness", "invalidateCatalog"]);
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.result.missingRecords, 314);
    assertEquals(completed.result.shortfalls.length, 1);
  }
});

Deno.test("repairCatalogIndex: reports a failed deletion without claiming success", async () => {
  const events = await collect<RepairCatalogIndexEvent>(
    repairCatalogIndex(
      createLibSwampContext(),
      {
        checkCompleteness: () => Promise.resolve(shortSummary),
        invalidateCatalog: () =>
          Promise.reject(new Deno.errors.PermissionDenied("locked")),
        clearSurplus: noClear,
      },
      { confirm: true },
    ),
  );

  assertEquals(events.some((e) => e.kind === "completed"), false);
  const errorEvent = events.find((e) => e.kind === "error");
  assertEquals(errorEvent?.kind, "error");
  if (errorEvent?.kind === "error") {
    assertStringIncludes(errorEvent.error.message, "No changes were made");
  }
});

Deno.test("doctorDatastores: reports catalog records with no data on disk and names the remedy", async () => {
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(
      filesystemConfig,
      { healthy: true, message: "Datastore is accessible", latencyMs: 1 },
      [],
    ),
    checkCatalogCompleteness: () => Promise.resolve(surplusSummary),
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const finding = completed.data.healthFindings.find(
      (f) => f.check === "catalog_completeness",
    );
    assertEquals(finding?.passed, false);
    assertStringIncludes(
      finding?.message ?? "",
      "12 data name(s) (19818 record(s))",
    );
    assertStringIncludes(finding?.message ?? "", "no data on disk");
    assertEquals(finding?.message.includes("is missing"), false);
    assertStringIncludes(
      finding?.message ?? "",
      "swamp doctor datastores --repair",
    );
    assertEquals(completed.data.catalogCompletenessFinding?.surplus.length, 1);
  }
});

Deno.test("repairCatalogIndex: surplus alone clears only the surplus rows and keeps the catalog", async () => {
  const callLog: string[] = [];
  const events = await collect<RepairCatalogIndexEvent>(
    repairCatalogIndex(
      createLibSwampContext(),
      {
        checkCompleteness: () => Promise.resolve(surplusSummary),
        invalidateCatalog: () => {
          callLog.push("invalidateCatalog");
          return Promise.resolve();
        },
        clearSurplus: () => {
          callLog.push("clearSurplus");
          return Promise.resolve(surplusSummary.surplus);
        },
      },
      { confirm: true },
    ),
  );

  assertEquals(callLog, ["clearSurplus"]);
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.result.mode, "clear");
    assertEquals(completed.result.surplusRecords, 19818);
    assertEquals(completed.result.missingRecords, 0);
  }
});

Deno.test("repairCatalogIndex: reports what the locked recount removed, not what the preview counted", async () => {
  const events = await collect<RepairCatalogIndexEvent>(
    repairCatalogIndex(
      createLibSwampContext(),
      {
        checkCompleteness: () => Promise.resolve(surplusSummary),
        invalidateCatalog: () => Promise.resolve(),
        clearSurplus: () => Promise.resolve([]),
      },
      { confirm: true },
    ),
  );

  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("no completed event");
  assertEquals(completed.result.surplus, []);
  assertEquals(completed.result.surplusRecords, 0);
});

Deno.test("repairCatalogIndex: a shortfall with surplus rebuilds the catalog instead of clearing rows", async () => {
  const callLog: string[] = [];
  const both: CatalogCompletenessSummary = {
    ...shortSummary,
    surplus: surplusSummary.surplus,
  };
  const events = await collect<RepairCatalogIndexEvent>(
    repairCatalogIndex(
      createLibSwampContext(),
      {
        checkCompleteness: () => Promise.resolve(both),
        invalidateCatalog: () => {
          callLog.push("invalidateCatalog");
          return Promise.resolve();
        },
        clearSurplus: () => {
          callLog.push("clearSurplus");
          return Promise.resolve([]);
        },
      },
      { confirm: true },
    ),
  );

  assertEquals(callLog, ["invalidateCatalog"]);
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("no completed event");
  assertEquals(completed.result.mode, "rebuild");
  assertEquals(completed.result.surplusRecords, 19818);
});

Deno.test("repairCatalogIndex: previews surplus without clearing when not confirmed", async () => {
  const events = await collect<RepairCatalogIndexEvent>(
    repairCatalogIndex(
      createLibSwampContext(),
      {
        checkCompleteness: () => Promise.resolve(surplusSummary),
        invalidateCatalog: () => Promise.resolve(),
        clearSurplus: noClear,
      },
      { confirm: false },
    ),
  );

  const preview = events.find((e) => e.kind === "preview");
  if (preview?.kind !== "preview") throw new Error("no preview event");
  assertEquals(preview.completeness.surplus.length, 1);
});

Deno.test("repairCatalogIndex: reports a failed surplus clear without claiming success", async () => {
  const events = await collect<RepairCatalogIndexEvent>(
    repairCatalogIndex(
      createLibSwampContext(),
      {
        checkCompleteness: () => Promise.resolve(surplusSummary),
        invalidateCatalog: () => Promise.resolve(),
        clearSurplus: () => Promise.reject(new Error("lock wait timed out")),
      },
      { confirm: true },
    ),
  );

  assertEquals(events.some((e) => e.kind === "completed"), false);
  const errorEvent = events.find((e) => e.kind === "error");
  if (errorEvent?.kind !== "error") throw new Error("no error event");
  assertEquals(errorEvent.error.code, "catalog_repair_failed");
  assertStringIncludes(errorEvent.error.message, "lock wait timed out");
  assertStringIncludes(errorEvent.error.message, "No changes were made");
});

Deno.test("repairCatalogDuplicateLatest: not_needed when no duplicates", async () => {
  const events = await collect<RepairCatalogDuplicateLatestEvent>(
    repairCatalogDuplicateLatest(
      createLibSwampContext(),
      {
        countDuplicateLatest: () => 0,
        enforceUniqueLatest: () => 0,
      },
      { confirm: true },
    ),
  );

  assertEquals(events.some((e) => e.kind === "not_needed"), true);
  assertEquals(events.some((e) => e.kind === "completed"), false);
});

Deno.test("repairCatalogDuplicateLatest: preview without confirm", async () => {
  const events = await collect<RepairCatalogDuplicateLatestEvent>(
    repairCatalogDuplicateLatest(
      createLibSwampContext(),
      {
        countDuplicateLatest: () => 3,
        enforceUniqueLatest: () => 3,
      },
      { confirm: false },
    ),
  );

  const preview = events.find((e) => e.kind === "preview");
  assertEquals(preview?.kind, "preview");
  if (preview?.kind === "preview") {
    assertEquals(preview.duplicateCount, 3);
  }
  assertEquals(events.some((e) => e.kind === "completed"), false);
});

Deno.test("repairCatalogDuplicateLatest: repairs with confirm", async () => {
  const callLog: string[] = [];
  const events = await collect<RepairCatalogDuplicateLatestEvent>(
    repairCatalogDuplicateLatest(
      createLibSwampContext(),
      {
        countDuplicateLatest: () => {
          callLog.push("count");
          return 2;
        },
        enforceUniqueLatest: () => {
          callLog.push("enforce");
          return 5;
        },
      },
      { confirm: true },
    ),
  );

  assertEquals(callLog, ["count", "enforce"]);
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.result.demotedRows, 5);
  }
});

Deno.test("doctorDatastores: reports a namespace named after a layout directory and skips the un-migrated data check", async () => {
  let unmigratedChecked = false;
  const deps: DoctorDatastoresDeps = {
    engine: "v2",
    getDatastoreConfig: () =>
      Promise.resolve({ ...filesystemConfig, namespace: "data" }),
    checkHealth: () =>
      Promise.resolve({ healthy: true, message: "OK", latencyMs: 1 }),
    getVaultConfigs: () => Promise.resolve([]),
    checkUnmigratedData: () => {
      unmigratedChecked = true;
      return Promise.resolve({ unmigrated: true, directories: ["data"] });
    },
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const reserved = completed.data.healthFindings.find(
      (f) => f.check === "reserved_namespace",
    );
    assertEquals(reserved?.passed, false);
    assertStringIncludes(
      reserved?.message ?? "",
      'Namespace "data" has the same name as a datastore layout directory',
    );
    assertEquals(
      completed.data.healthFindings.some((f) =>
        f.check === "namespace_migration"
      ),
      false,
    );
  }
  assertEquals(unmigratedChecked, false);
});

Deno.test("doctorDatastores: reports a namespace equal to a configured datastore directory", async () => {
  const deps: DoctorDatastoresDeps = {
    engine: "v2",
    getDatastoreConfig: () =>
      Promise.resolve({
        ...filesystemConfig,
        directories: ["data", "scratch"],
        namespace: "scratch",
      }),
    checkHealth: () =>
      Promise.resolve({ healthy: true, message: "OK", latencyMs: 1 }),
    getVaultConfigs: () => Promise.resolve([]),
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(
      completed.data.healthFindings.find((f) =>
        f.check === "reserved_namespace"
      )?.passed,
      false,
    );
  }
});

Deno.test("doctorDatastores: no reserved_namespace finding for an ordinary namespace", async () => {
  const deps: DoctorDatastoresDeps = {
    engine: "v2",
    getDatastoreConfig: () =>
      Promise.resolve({ ...filesystemConfig, namespace: "infra" }),
    checkHealth: () =>
      Promise.resolve({ healthy: true, message: "OK", latencyMs: 1 }),
    getVaultConfigs: () => Promise.resolve([]),
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(
      completed.data.healthFindings.some((f) =>
        f.check === "reserved_namespace"
      ),
      false,
    );
  }
});

Deno.test("repairUnmigratedData: refuses a namespace named after a layout directory without removing anything", async () => {
  const removedFiles: string[] = [];
  const deps = makeUnmigratedDeps({
    getNamespace: () => "data",
    dirExists: () => Promise.resolve(true),
    listFiles: () => Promise.resolve(["model/raw"]),
    removeFile: (path) => {
      removedFiles.push(path);
      return Promise.resolve();
    },
  });

  const events = await collect<RepairUnmigratedDataEvent>(
    repairUnmigratedData(createLibSwampContext(), deps, { confirm: true }),
  );

  assertEquals(events.map((e) => e.kind), ["scanning", "error"]);
  const error = events[1];
  if (error.kind === "error") {
    assertEquals(error.error.code, "validation_failed");
  }
  assertEquals(removedFiles, []);
});

function retentionSummary(
  overrides: Partial<RetentionCheckSummary> = {},
): RetentionCheckSummary {
  return {
    configured: true,
    automatic: true,
    checkedAt: "2026-10-15T00:00:00.000Z",
    kinds: [],
    ...overrides,
  };
}

function retentionFinding(events: DoctorDatastoresEvent[]) {
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("no completed event");
  return {
    finding: completed.data.healthFindings.find((f) => f.check === "retention"),
    summary: completed.data.retentionFinding,
  };
}

Deno.test("doctorDatastores: runs the retention check only with the retention option", async () => {
  let calls = 0;
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(filesystemConfig, {
      healthy: true,
      message: "ok",
      latencyMs: 1,
    }, []),
    checkRetention: () => {
      calls++;
      return Promise.resolve(retentionSummary());
    },
  };

  const without = retentionFinding(
    await collect<DoctorDatastoresEvent>(
      doctorDatastores(createLibSwampContext(), deps),
    ),
  );
  assertEquals(calls, 0);
  assertEquals(without.finding, undefined);
  assertEquals(without.summary, undefined);

  const withCheck = retentionFinding(
    await collect<DoctorDatastoresEvent>(
      doctorDatastores(createLibSwampContext(), deps, { retention: true }),
    ),
  );
  assertEquals(calls, 1);
  assertEquals(withCheck.finding?.passed, true);
  assertEquals(withCheck.summary?.configured, true);
});

Deno.test("doctorDatastores: the retention check passes with a message when retention is not configured", async () => {
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(filesystemConfig, {
      healthy: true,
      message: "ok",
      latencyMs: 1,
    }, []),
    checkRetention: () =>
      Promise.resolve(retentionSummary({ configured: false })),
  };
  const { finding } = retentionFinding(
    await collect<DoctorDatastoresEvent>(
      doctorDatastores(createLibSwampContext(), deps, { retention: true }),
    ),
  );
  assertEquals(finding?.passed, true);
  assertStringIncludes(finding!.message, "not configured");
});

Deno.test("doctorDatastores: the retention check fails on overdue items or v3 history past its bound", async () => {
  const overdueKind = {
    kind: "workflowRuns" as const,
    retention: "30d",
    cutoff: "2026-09-15T00:00:00.000Z",
    scanned: true,
    overdue: 2,
    items: [],
    kept: 0,
    watermark: null,
  };
  for (
    const summary of [
      retentionSummary({ kinds: [overdueKind] }),
      retentionSummary({
        v3History: {
          oldestCommitAt: "2026-09-01T00:00:00.000Z",
          compactionBound: "2026-10-08T00:00:00.000Z",
          failBefore: "2026-10-07T00:00:00.000Z",
          overdue: true,
        },
      }),
    ]
  ) {
    const deps: DoctorDatastoresDeps = {
      ...makeDeps(filesystemConfig, {
        healthy: true,
        message: "ok",
        latencyMs: 1,
      }, []),
      checkRetention: () => Promise.resolve(summary),
    };
    const { finding } = retentionFinding(
      await collect<DoctorDatastoresEvent>(
        doctorDatastores(createLibSwampContext(), deps, { retention: true }),
      ),
    );
    assertEquals(finding?.passed, false);
  }
});

function markerRepairDeps(
  state: "absent" | "blank" | undefined,
  restore: () => Promise<string>,
): RepairDatastoreFormatMarkerDeps {
  return {
    datastorePath: "/data/v3",
    markerPath: "/data/v3/datastore-format.json",
    inspect: () => Promise.resolve(state),
    restore,
  };
}

Deno.test("repairDatastoreFormatMarker: previews a lost marker without restoring it (swamp-club#3617)", async () => {
  let restored = false;
  const events = await collect<RepairDatastoreFormatMarkerEvent>(
    repairDatastoreFormatMarker(
      createLibSwampContext(),
      markerRepairDeps("blank", () => {
        restored = true;
        return Promise.resolve("/data/v3/datastore-format.json");
      }),
      { confirm: false },
    ),
  );
  assertEquals(events, [
    { kind: "inspecting" },
    {
      kind: "preview",
      data: {
        datastorePath: "/data/v3",
        markerPath: "/data/v3/datastore-format.json",
        marker: "blank",
      },
    },
  ]);
  assertEquals(restored, false);
});

Deno.test("repairDatastoreFormatMarker: restores with confirm, and reports a marker that is not lost (swamp-club#3617)", async () => {
  const events = await collect<RepairDatastoreFormatMarkerEvent>(
    repairDatastoreFormatMarker(
      createLibSwampContext(),
      markerRepairDeps("absent", () => Promise.resolve("/data/v3/m.json")),
      { confirm: true },
    ),
  );
  assertEquals(events.at(-1), {
    kind: "completed",
    data: {
      datastorePath: "/data/v3",
      markerPath: "/data/v3/m.json",
      marker: "absent",
    },
  });
  const none = await collect<RepairDatastoreFormatMarkerEvent>(
    repairDatastoreFormatMarker(
      createLibSwampContext(),
      markerRepairDeps(undefined, () => Promise.reject(new Error("no"))),
      { confirm: true },
    ),
  );
  assertEquals(none.at(-1), { kind: "not_needed", datastorePath: "/data/v3" });
});

Deno.test("repairDatastoreFormatMarker: a refused restore is an error event carrying its code (swamp-club#3617)", async () => {
  const refusal = new UserError("not restored", "some_code");
  const events = await collect<RepairDatastoreFormatMarkerEvent>(
    repairDatastoreFormatMarker(
      createLibSwampContext(),
      markerRepairDeps("absent", () => Promise.reject(refusal)),
      { confirm: true },
    ),
  );
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind !== "error") return;
  assertEquals(last.error.code, "some_code");
  assertEquals(last.error.message, "not restored");
  const plain = await collect<RepairDatastoreFormatMarkerEvent>(
    repairDatastoreFormatMarker(
      createLibSwampContext(),
      markerRepairDeps("absent", () => Promise.reject(new Error("disk"))),
      { confirm: true },
    ),
  );
  const failed = plain.at(-1);
  assertEquals(
    failed?.kind === "error" ? failed.error.code : undefined,
    "format_marker_repair_failed",
  );
});

const CLEAN_V3_CONTENT: V3ContentSummary = {
  unreadableRecords: 0,
  unreadable: [],
  atRiskCopies: 0,
  atRisk: [],
  atRiskDir: "/repo/.swamp/_read_model_v3/at-risk",
  atRiskAdvice: "delete it to discard them",
  tornChunks: 0,
  torn: [],
};

async function v3ContentScan(
  summary: V3ContentSummary | undefined,
): Promise<{
  findings: { check: string; passed: boolean; message: string }[];
  data: unknown;
  configs: DatastoreConfig[];
}> {
  const configs: DatastoreConfig[] = [];
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(
      filesystemConfig,
      { healthy: true, message: "ok", latencyMs: 1 },
      [],
    ),
    ...(summary !== undefined
      ? {
        checkV3Content: (config: DatastoreConfig) => {
          configs.push(config);
          return Promise.resolve(summary);
        },
      }
      : {}),
  };
  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("no completed event");
  return {
    findings: completed.data.healthFindings,
    data: completed.data.v3ContentFinding,
    configs,
  };
}

Deno.test("doctorDatastores: the v3 content check passes on a clean checkout, and is absent without the dependency (swamp-club#3617)", async () => {
  const clean = await v3ContentScan(CLEAN_V3_CONTENT);
  const finding = clean.findings.find((f) => f.check === "v3_content");
  assertEquals(finding?.passed, true);
  assertEquals(clean.data, undefined);
  assertEquals(clean.configs, [filesystemConfig]);

  const v2 = await v3ContentScan(undefined);
  assertEquals(v2.findings.some((f) => f.check === "v3_content"), false);
});

Deno.test("doctorDatastores: the v3 content check fails with counts and first keys for unreadable records, at-risk copies and torn chunks (swamp-club#3617)", async () => {
  const summary: V3ContentSummary = {
    ...CLEAN_V3_CONTENT,
    unreadableRecords: 5,
    unreadable: ["a", "b", "c", "d"].map((name) => ({
      namespace: "",
      recordKey: `data/m/${name}/1/raw`,
      reason: "missing" as const,
      advice: "write that data again",
    })),
    atRiskCopies: 1,
    atRisk: [{
      namespace: "",
      sha256: "b".repeat(64),
      recordKey: "outputs/m/out.yaml",
      size: 9,
    }],
    tornChunks: 1,
    torn: [{
      namespace: "",
      sha256: "c".repeat(64),
      recordKey: "data/m/torn/1/raw",
      expectedSize: 10,
      size: 3,
      advice: "write it again",
    }],
  };
  const scan = await v3ContentScan(summary);
  const finding = scan.findings.find((f) => f.check === "v3_content");
  assertEquals(finding?.passed, false);
  assertEquals(scan.data, summary);
  const message = finding?.message ?? "";
  assertStringIncludes(
    message,
    "5 record(s) cannot be read: a chunk is missing or damaged in the datastore (data/m/a/1/raw, data/m/b/1/raw, data/m/c/1/raw and 2 more)",
  );
  assertStringIncludes(
    message,
    "1 checkout file(s) were moved aside into /repo/.swamp/_read_model_v3/at-risk",
  );
  assertStringIncludes(message, "outputs/m/out.yaml");
  assertStringIncludes(
    message,
    "1 chunk(s) the checkout's records name are stored short (data/m/torn/1/raw)",
  );
});

Deno.test("doctorDatastores: a v3 content check that throws is a failed finding, and the scan completes (swamp-club#3617)", async () => {
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(
      filesystemConfig,
      { healthy: true, message: "Datastore is accessible", latencyMs: 1 },
      [],
    ),
    checkV3Content: () =>
      Promise.reject(new Error("attempt to write a readonly database")),
  };
  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(
      completed.data.healthFindings.map((f) => [f.check, f.passed]),
      [["health", true], ["v3_content", false]],
    );
    assertEquals(
      completed.data.healthFindings[1].message,
      "Could not inspect this v3 checkout's content: attempt to write a readonly database",
    );
    assertEquals(completed.data.v3ContentFinding, undefined);
  }
});

function preV3Deps(
  found: string[],
  moveAside: RepairPreV3RecordsDeps["moveAside"],
): RepairPreV3RecordsDeps {
  return {
    swampDir: "/repo/.swamp",
    preV3RecordsDir: "/repo/.swamp/pre-v3-records",
    inspect: () => Promise.resolve(found),
    moveAside,
  };
}

Deno.test("repairPreV3Records: previews the records found without moving them (swamp-club#3690)", async () => {
  let moved = false;
  const events = await collect<RepairPreV3RecordsEvent>(
    repairPreV3Records(
      createLibSwampContext(),
      preV3Deps(["data", "outputs"], () => {
        moved = true;
        return Promise.resolve({ destination: "/x", moved: [] });
      }),
      { confirm: false },
    ),
  );
  assertEquals(events, [
    { kind: "inspecting" },
    {
      kind: "preview",
      data: {
        swampDir: "/repo/.swamp",
        recordDirs: ["data", "outputs"],
        preV3RecordsDir: "/repo/.swamp/pre-v3-records",
      },
    },
  ]);
  assertEquals(moved, false);
});

Deno.test("repairPreV3Records: moves with confirm, reports where to, and reports a checkout with nothing to move (swamp-club#3690)", async () => {
  const destination = "/repo/.swamp/pre-v3-records/20261020T211321Z-abcd1234";
  const events = await collect<RepairPreV3RecordsEvent>(
    repairPreV3Records(
      createLibSwampContext(),
      preV3Deps(
        ["data"],
        () => Promise.resolve({ destination, moved: ["data"] }),
      ),
      { confirm: true },
    ),
  );
  assertEquals(events.at(-1), {
    kind: "completed",
    data: {
      swampDir: "/repo/.swamp",
      recordDirs: ["data"],
      preV3RecordsDir: "/repo/.swamp/pre-v3-records",
      destination,
    },
  });
  const none = await collect<RepairPreV3RecordsEvent>(
    repairPreV3Records(
      createLibSwampContext(),
      preV3Deps([], () => Promise.reject(new Error("must not move"))),
      { confirm: true },
    ),
  );
  assertEquals(none.at(-1), { kind: "not_needed", swampDir: "/repo/.swamp" });
});

Deno.test("repairPreV3Records: a move that fails says the moved directories stay moved and a re-run moves the rest (swamp-club#3690)", async () => {
  const events = await collect<RepairPreV3RecordsEvent>(
    repairPreV3Records(
      createLibSwampContext(),
      preV3Deps(["data"], () => Promise.reject(new Error("EBUSY"))),
      { confirm: true },
    ),
  );
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind !== "error") return;
  assertEquals(last.error.code, "pre_v3_records_repair_failed");
  assertStringIncludes(last.error.message, "EBUSY");
  assertStringIncludes(last.error.message, "run the repair again");
  assertStringIncludes(last.error.message, "a new directory");
});

Deno.test("repairPreV3Records: records gone by the time they would move are reported as nothing to do (swamp-club#3690)", async () => {
  const events = await collect<RepairPreV3RecordsEvent>(
    repairPreV3Records(
      createLibSwampContext(),
      preV3Deps(
        ["data"],
        () => Promise.resolve({ destination: "/x", moved: [] }),
      ),
      { confirm: true },
    ),
  );
  assertEquals(events.at(-1), { kind: "not_needed", swampDir: "/repo/.swamp" });
});

Deno.test("doctorDatastores: reports a v3 checkout bound to a reserved namespace with the v3 way off it, and survives its open refusal (swamp-club#3691)", async () => {
  const v3Config: DatastoreConfig = {
    ...filesystemConfig,
    namespace: "vault",
    format: 3,
  };
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(v3Config, { healthy: true, message: "OK", latencyMs: 1 }, []),
    // What the read-only repository context's open throws on this binding.
    checkRetention: () =>
      Promise.reject(
        new UserError(
          'Namespace "vault" has the same name as a datastore layout ' +
            "directory or a directory swamp keeps in .swamp/. A v3 checkout " +
            "does not open on this namespace.",
        ),
      ),
  };

  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps, { retention: true }),
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const reserved = completed.data.healthFindings.find(
      (f) => f.check === "reserved_namespace",
    );
    assertEquals(reserved?.passed, false);
    assertStringIncludes(reserved?.message ?? "", 'Namespace "vault"');
    assertStringIncludes(reserved?.message ?? "", "new, empty v3 datastore");
    assertEquals(
      (reserved?.message ?? "").includes("swamp datastore namespace set"),
      false,
    );
    const retention = completed.data.healthFindings.find(
      (f) => f.check === "retention",
    );
    assertEquals(retention?.passed, false);
    assertStringIncludes(retention?.message ?? "", "does not open");
  }
});

Deno.test("doctorDatastores: reports a v3 checkout whose directories changed as a finding, and skips the retention check that would open it (swamp-club#3691)", async () => {
  const refusal =
    "Changing directories on an existing v3 checkout is not supported yet";
  let retentionCalls = 0;
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(filesystemConfig, {
      healthy: true,
      message: "ok",
      latencyMs: 1,
    }, []),
    checkV3Filter: () => Promise.resolve(refusal),
    checkRetention: () => {
      retentionCalls++;
      return Promise.reject(new UserError(refusal));
    },
  };
  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps, { retention: true }),
  );
  const completed = events.at(-1);
  if (completed?.kind !== "completed") throw new Error("expected completed");
  const finding = completed.data.healthFindings.find((f) =>
    f.check === "v3_directories"
  );
  assertEquals(finding?.passed, false);
  assertStringIncludes(finding!.message, refusal);
  assertEquals(retentionCalls, 0);
  const skipped = completed.data.healthFindings.find((f) =>
    f.check === "retention"
  );
  assertEquals(skipped?.passed, false);
  assertStringIncludes(skipped?.message ?? "", "v3_directories");

  const passing = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), {
      ...deps,
      checkV3Filter: () => Promise.resolve(undefined),
      checkRetention: () => Promise.resolve(retentionSummary()),
    }),
  );
  const done = passing.at(-1);
  if (done?.kind !== "completed") throw new Error("expected completed");
  assertEquals(
    done.data.healthFindings.find((f) => f.check === "v3_directories")
      ?.passed,
    true,
  );
});

Deno.test("doctorDatastores: a v3 filter it cannot read fails that check alone, and the other checks still report (swamp-club#3691)", async () => {
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(filesystemConfig, {
      healthy: true,
      message: "ok",
      latencyMs: 1,
    }, []),
    checkV3Filter: () =>
      Promise.reject(new Error("attempt to write a readonly database")),
  };
  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps, {}),
  );
  const completed = events.at(-1);
  if (completed?.kind !== "completed") throw new Error("expected completed");
  const finding = completed.data.healthFindings.find((f) =>
    f.check === "v3_directories"
  );
  assertEquals(finding?.passed, false);
  assertStringIncludes(finding!.message, "readonly database");
  assert(completed.data.healthFindings.length > 1);
});

Deno.test("doctorDatastores: a v2 repo bound to a name reserved for swamp's .swamp/ directories is not reported; a v3 one is (swamp-club#3691)", async () => {
  const reservedFinding = async (config: DatastoreConfig) => {
    const events = await collect<DoctorDatastoresEvent>(
      doctorDatastores(
        createLibSwampContext(),
        makeDeps(config, { healthy: true, message: "OK", latencyMs: 1 }, []),
        {},
      ),
    );
    const completed = events.at(-1);
    if (completed?.kind !== "completed") throw new Error("expected completed");
    return completed.data.healthFindings.find((f) =>
      f.check === "reserved_namespace"
    );
  };
  const v2 = { ...filesystemConfig, namespace: "workflows" };
  assertEquals(await reservedFinding(v2), undefined);
  const v3 = await reservedFinding({ ...v2, format: 3 });
  assertEquals(v3?.passed, false);
  assertStringIncludes(v3?.message ?? "", "new, empty v3 datastore");
});

const KEPT = {
  fence: 5,
  replicaRoot: "s3:http://proxy:47441:bucket:prefix",
  holder: "ci@runner",
  startedAt: "2026-10-22T18:00:00.000Z",
};

Deno.test("doctorDatastores: reports kept replication lineages on every run, with how to resolve them (swamp-club#3801)", async () => {
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(customConfig, {
      healthy: true,
      message: "ok",
      latencyMs: 1,
    }, []),
    checkV3KeptLineages: () => Promise.resolve([KEPT]),
  };
  for (let run = 0; run < 2; run++) {
    const events = await collect<DoctorDatastoresEvent>(
      doctorDatastores(createLibSwampContext(), deps),
    );
    const completed = events.find((e) => e.kind === "completed");
    assert(completed?.kind === "completed");
    const finding = completed.data.healthFindings.find((f) =>
      f.check === "v3_kept_lineages"
    );
    assertEquals(finding?.passed, false);
    for (
      const part of [
        "000000000005",
        KEPT.replicaRoot,
        KEPT.holder,
        KEPT.startedAt,
        "Chunk collection is deferred",
        "Recovering kept replication lineages",
      ]
    ) {
      assertStringIncludes(finding!.message, part);
    }
    assertEquals(completed.data.v3KeptLineagesFinding, [KEPT]);
  }
});

Deno.test("doctorDatastores: no kept replication lineage passes, and one that cannot be read fails (swamp-club#3801)", async () => {
  const base = makeDeps(customConfig, {
    healthy: true,
    message: "ok",
    latencyMs: 1,
  }, []);
  const none = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), {
      ...base,
      checkV3KeptLineages: () => Promise.resolve([]),
    }),
  );
  const passed = none.find((e) => e.kind === "completed");
  assert(passed?.kind === "completed");
  assertEquals(
    passed.data.healthFindings.find((f) => f.check === "v3_kept_lineages")
      ?.passed,
    true,
  );
  assertEquals(passed.data.v3KeptLineagesFinding, undefined);
  const unreadable = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), {
      ...base,
      checkV3KeptLineages: () => Promise.reject(new Error("bucket offline")),
    }),
  );
  const failed = unreadable.find((e) => e.kind === "completed");
  assert(failed?.kind === "completed");
  const finding = failed.data.healthFindings.find((f) =>
    f.check === "v3_kept_lineages"
  );
  assertEquals(finding?.passed, false);
  assertStringIncludes(finding!.message, "bucket offline");
});

Deno.test("doctorDatastores: names two behaviors hold, a behavior under two names and files kept out are listed with how to fix each, and none passes (swamp-club#6580)", async () => {
  const check = async (finding: BehaviorNamesFinding) => {
    const events = await collect<DoctorDatastoresEvent>(
      doctorDatastores(createLibSwampContext(), {
        ...makeDeps(customConfig, {
          healthy: true,
          message: "ok",
          latencyMs: 1,
        }, []),
        checkBehaviorNames: () => Promise.resolve(finding),
      }),
    );
    const completed = events.find((e) => e.kind === "completed");
    assert(completed?.kind === "completed");
    return {
      data: completed.data.behaviorNamesFinding,
      health: completed.data.healthFindings.find((f) =>
        f.check === "behavior_names"
      )!,
    };
  };
  const none = await check({ shared: [], twoNames: [], heldFiles: [] });
  assertEquals([none.data, none.health.passed], [undefined, true]);
  const finding = {
    shared: [{
      name: "both",
      holders: [
        { id: "id-1", type: "a/b", tier: "auto" },
        { id: "id-2", type: "a/b", tier: "authored" },
      ],
    }],
    twoNames: [{ id: "id-3", type: "a/b", names: ["new", "old"] }],
    heldFiles: [{ path: "models/x.yaml", name: "x", holderId: "id-4" }],
    unknown: [
      {
        partition: "definition--id-5",
        id: "id-5",
        key: "auto-definitions/a/b/id-5.yaml",
      },
      { partition: "definition--id-6", id: "id-6" },
    ],
  };
  const { data, health } = await check(finding);
  assertEquals([data, health.passed], [finding, false]);
  for (
    const part of [
      "Name both is held by 2 behaviors: id-1 (a/b, auto), id-2 (a/b, authored)",
      "Behavior id-3 holds 2 names: new, old",
      "models/x.yaml is not in the datastore",
      "id-4",
      "Behavior id-5 needs repair",
      "definition--id-6 needs repair: one of its commits is damaged",
    ]
  ) assertStringIncludes(health.message, part);
  const lost = await check({
    shared: [],
    twoNames: [],
    heldFiles: [],
    unknown: finding.unknown,
  });
  assertEquals(lost.health.passed, false);
});

async function replicaFinding(
  check: DoctorDatastoresDeps["checkV3ReplicaRestorable"],
) {
  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), {
      ...makeDeps(customConfig, {
        healthy: true,
        message: "ok",
        latencyMs: 1,
      }, []),
      checkV3ReplicaRestorable: check,
    }),
  );
  const completed = events.find((e) => e.kind === "completed");
  assert(completed?.kind === "completed");
  return {
    health: completed.data.healthFindings.find((f) =>
      f.check === "v3_replica_restorable"
    ),
    finding: completed.data.v3ReplicaRestorableFinding,
  };
}

Deno.test("doctorDatastores: a lineage found broken fails the replica check, and says the next writer restarts it (swamp-club#3935)", async () => {
  const broken = {
    status: "broken" as const,
    lineageFence: 1570,
    txid: "0000000000000070",
    checkedAt: "2026-10-25T18:30:00.000Z",
    error: "Tree 2 page 17040 cell 7: 2nd reference to page 4131",
    copyCheck: "ok",
  };
  const { health, finding } = await replicaFinding(() =>
    Promise.resolve(broken)
  );
  assertEquals(health?.passed, false);
  for (
    const part of [
      "000000001570",
      broken.error,
      "cannot clone or refresh",
      "starts a new lineage",
    ]
  ) {
    assertStringIncludes(health!.message, part);
  }
  assertEquals(finding, broken);
});

Deno.test("doctorDatastores: a broken lineage over a damaged copy says no new lineage starts (swamp-club#3935)", async () => {
  const { health } = await replicaFinding(() =>
    Promise.resolve({
      status: "broken-copy-damaged" as const,
      lineageFence: 3,
      error: "integrity",
      copyCheck: "database disk image is malformed",
    })
  );
  assertEquals(health?.passed, false);
  assertStringIncludes(health!.message, "database disk image is malformed");
  assertStringIncludes(health!.message, "no new lineage is started");
});

Deno.test("doctorDatastores: a verified or not yet checked replica passes; none while not replicating; an unreadable one fails (swamp-club#3935)", async () => {
  const verified = await replicaFinding(() =>
    Promise.resolve({
      status: "verified" as const,
      lineageFence: 3,
      txid: "0000000000000010",
      checkedAt: "2026-10-25T18:30:00.000Z",
    })
  );
  assertEquals(verified.health?.passed, true);
  assertStringIncludes(verified.health!.message, "restored cleanly");
  assertEquals(verified.finding, undefined);
  const unverified = await replicaFinding(() =>
    Promise.resolve({ status: "unverified" as const, lineageFence: 3 })
  );
  assertEquals(unverified.health?.passed, true);
  assertStringIncludes(unverified.health!.message, "not been checked yet");
  const off = await replicaFinding(() => Promise.resolve(undefined));
  assertEquals(off.health, undefined);
  const unreadable = await replicaFinding(() =>
    Promise.reject(new Error("permission denied"))
  );
  assertEquals(unreadable.health?.passed, false);
  assertStringIncludes(unreadable.health!.message, "permission denied");
});

function unreadable(
  overrides: Partial<UnreadableDataVersion> = {},
): UnreadableDataVersion {
  return {
    modelType: "@test/spec",
    modelId: "m-1",
    modelName: "spec",
    dataName: "state",
    version: 3,
    reason: "metadata_empty",
    latest: true,
    readableVersion: 2,
    rawSurvives: false,
    ...overrides,
  };
}

async function unreadableCheck(
  scan: () => Promise<UnreadableDataVersion[]>,
) {
  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), {
      ...makeDeps(
        filesystemConfig,
        { healthy: true, message: "ok", latencyMs: 1 },
        [],
      ),
      checkUnreadableVersions: scan,
    }),
  );
  const completed = events.find((e) => e.kind === "completed");
  assert(completed?.kind === "completed");
  return {
    data: completed.data,
    finding: completed.data.healthFindings.find((f) =>
      f.check === "unreadable_versions"
    )!,
  };
}

Deno.test("doctorDatastores: the unreadable_versions check passes when every published version is readable (swamp-club#3955)", async () => {
  const { data, finding } = await unreadableCheck(() => Promise.resolve([]));
  assertEquals(finding.passed, true);
  assertEquals(finding.message, "Every published data version is readable");
  assertEquals(data.unreadableVersionsFinding, undefined);
});

Deno.test("doctorDatastores: the unreadable_versions check fails, names dark records and points at --repair (swamp-club#3955)", async () => {
  const { data, finding } = await unreadableCheck(() =>
    Promise.resolve([
      unreadable(),
      unreadable({ dataName: "journal", version: 1, latest: false }),
    ])
  );
  assertEquals(finding.passed, false);
  assertStringIncludes(
    finding.message,
    "2 published data version(s) in 2 record(s)",
  );
  assertStringIncludes(finding.message, "1 of them read as empty or not found");
  assertStringIncludes(finding.message, "spec/state");
  assertStringIncludes(finding.message, "swamp doctor datastores --repair");
  assertEquals(data.unreadableVersionsFinding?.unreadableVersions, 2);
  assertEquals(data.unreadableVersionsFinding?.darkRecords, 1);
});

Deno.test("doctorDatastores: the unreadable_versions finding lists a capped number of versions and counts them all (swamp-club#3955)", async () => {
  const many = Array.from(
    { length: UNREADABLE_VERSIONS_LISTED + 5 },
    (_, i) => unreadable({ dataName: `d${i}` }),
  );
  const { data } = await unreadableCheck(() => Promise.resolve(many));
  assertEquals(
    data.unreadableVersionsFinding?.findings.length,
    UNREADABLE_VERSIONS_LISTED,
  );
  assertEquals(
    data.unreadableVersionsFinding?.unreadableVersions,
    UNREADABLE_VERSIONS_LISTED + 5,
  );
});

Deno.test("doctorDatastores: an unreadable_versions scan that throws fails the check alone (swamp-club#3955)", async () => {
  const { data, finding } = await unreadableCheck(() =>
    Promise.reject(new Error("permission denied"))
  );
  assertEquals(finding.passed, false);
  assertStringIncludes(finding.message, "permission denied");
  assertEquals(data.healthFindings[0].passed, true);
});

function fakeUnreadableRepairDeps(
  first: UnreadableDataVersion[],
  underLock: UnreadableDataVersion[] = first,
  failRemove = false,
) {
  const calls: string[] = [];
  let locked: ReadonlyArray<{ modelType: string; modelId: string }> = [];
  const deps: RepairUnreadableVersionsDeps = {
    scan: () => Promise.resolve(first),
    underModelLocks: async (models, fn) => {
      locked = models;
      calls.push("lock");
      try {
        return await fn({
          scan: () => Promise.resolve(underLock),
          rollBack: (record, versions) => {
            if (failRemove) return Promise.reject(new Error("disk full"));
            for (const version of versions) {
              calls.push(`remove ${record.dataName}@${version}`);
            }
            calls.push(`reset ${record.dataName}`);
            const left = underLock.find((f) => f.dataName === record.dataName);
            const latest = left?.readableVersion ?? null;
            return Promise.resolve({
              latest,
              removed: latest === null && versions.length > 0,
            });
          },
        });
      } finally {
        calls.push("release");
      }
    },
  };
  return { deps, calls, locked: () => locked };
}

Deno.test("repairUnreadableVersions: nothing unreadable means nothing to repair, and no lock is taken (swamp-club#3955)", async () => {
  const { deps, calls } = fakeUnreadableRepairDeps([]);
  const events = await collect<RepairUnreadableVersionsEvent>(
    repairUnreadableVersions(createLibSwampContext(), deps, { confirm: true }),
  );
  assertEquals(events.map((e) => e.kind), ["scanning", "not_needed"]);
  assertEquals(calls, []);
});

Deno.test("repairUnreadableVersions: previews each record's removals and new latest without locking (swamp-club#3955)", async () => {
  const { deps, calls } = fakeUnreadableRepairDeps([
    unreadable({ version: 2 }),
    unreadable({ version: 3 }),
    unreadable({ dataName: "gone", readableVersion: null, version: 1 }),
    unreadable({
      dataName: "marker",
      version: null,
      reason: "marker_unreadable",
    }),
  ]);
  const events = await collect<RepairUnreadableVersionsEvent>(
    repairUnreadableVersions(createLibSwampContext(), deps, { confirm: false }),
  );
  const preview = events.find((e) => e.kind === "preview");
  assert(preview?.kind === "preview");
  assertEquals(
    preview.records.map((
      r,
    ) => [r.dataName, r.removeVersions, r.markerUnreadable, r.becomesLatest]),
    [
      ["state", [3, 2], false, 2],
      ["gone", [1], false, null],
      ["marker", [], true, 2],
    ],
  );
  assertEquals(calls, []);
});

Deno.test("repairUnreadableVersions: with confirm removes versions highest first under one lock per model, then resets the marker (swamp-club#3955)", async () => {
  const findings = [
    unreadable({ version: 2 }),
    unreadable({ version: 3 }),
    unreadable({ dataName: "gone", readableVersion: null, version: 1 }),
    unreadable({ modelId: "m-2", dataName: "other" }),
  ];
  const { deps, calls, locked } = fakeUnreadableRepairDeps(findings);
  const events = await collect<RepairUnreadableVersionsEvent>(
    repairUnreadableVersions(createLibSwampContext(), deps, { confirm: true }),
  );
  const completed = events.find((e) => e.kind === "completed");
  assert(completed?.kind === "completed");
  assertEquals(calls, [
    "lock",
    "remove state@3",
    "remove state@2",
    "reset state",
    "remove gone@1",
    "reset gone",
    "remove other@3",
    "reset other",
    "release",
  ]);
  assertEquals(locked(), [
    { modelType: "@test/spec", modelId: "m-1" },
    { modelType: "@test/spec", modelId: "m-2" },
  ]);
  assertEquals(completed.result.versionsRemoved, 4);
  assertEquals(completed.result.recordsRemoved, 1);
  assertEquals(completed.result.versionsKept, 0);
});

Deno.test("repairUnreadableVersions: a version readable again under the lock is kept, and one found only then is left for the next run (swamp-club#3955)", async () => {
  const { deps, calls } = fakeUnreadableRepairDeps(
    [unreadable({ version: 2 }), unreadable({ version: 3 })],
    [unreadable({ version: 3 }), unreadable({ dataName: "new", version: 1 })],
  );
  const events = await collect<RepairUnreadableVersionsEvent>(
    repairUnreadableVersions(createLibSwampContext(), deps, { confirm: true }),
  );
  const completed = events.find((e) => e.kind === "completed");
  assert(completed?.kind === "completed");
  assertEquals(calls, ["lock", "remove state@3", "reset state", "release"]);
  assertEquals(completed.result.versionsRemoved, 1);
  assertEquals(completed.result.versionsKept, 1);
});

Deno.test("repairUnreadableVersions: a delete that throws yields an error, and the locks are still released (swamp-club#3955)", async () => {
  const { deps, calls } = fakeUnreadableRepairDeps(
    [unreadable()],
    [unreadable()],
    true,
  );
  const events = await collect<RepairUnreadableVersionsEvent>(
    repairUnreadableVersions(createLibSwampContext(), deps, { confirm: true }),
  );
  const error = events.find((e) => e.kind === "error");
  assert(error?.kind === "error");
  assertEquals(error.error.code, "unreadable_versions_repair_failed");
  assertStringIncludes(error.error.message, "disk full");
  assertEquals(calls, ["lock", "release"]);
});

function salvagingDeps(
  first: UnreadableDataVersion[],
  underLock: UnreadableDataVersion[] = first,
  failSalvageOf?: string,
) {
  const fake = fakeUnreadableRepairDeps(first, underLock);
  const deps: RepairUnreadableVersionsDeps = {
    ...fake.deps,
    underModelLocks: (models, fn) =>
      fake.deps.underModelLocks(models, (ops) =>
        fn({
          ...ops,
          salvage: (record, versions) => {
            if (record.dataName === failSalvageOf) {
              return Promise.reject(new Error("disk full"));
            }
            fake.calls.push(`salvage ${record.dataName}@${versions.join(",")}`);
            return Promise.resolve(
              versions.map((version) => ({
                version,
                destination: `aside/${record.dataName}/${version}`,
              })),
            );
          },
        })),
  };
  return { deps, calls: fake.calls };
}

Deno.test("repairUnreadableVersions: the preview lists the raws a removal would delete, or with salvage the versions copied aside (swamp-club#6228)", async () => {
  const { deps } = salvagingDeps([
    unreadable({ version: 2, rawSurvives: true }),
    unreadable({ version: 3 }),
    unreadable({ version: 4, rawSurvives: true }),
  ]);
  const previewed = async (salvage: boolean) => {
    const events = await collect<RepairUnreadableVersionsEvent>(
      repairUnreadableVersions(createLibSwampContext(), deps, {
        confirm: false,
        salvage,
      }),
    );
    const preview = events.at(-1);
    assert(preview?.kind === "preview");
    const { removeVersions, salvageVersions, unsalvagedVersions } =
      preview.records[0];
    return { removeVersions, salvageVersions, unsalvagedVersions };
  };
  assertEquals(await previewed(false), {
    removeVersions: [4, 3, 2],
    salvageVersions: undefined,
    unsalvagedVersions: [4, 2],
  });
  assertEquals(await previewed(true), {
    removeVersions: [4, 3, 2],
    salvageVersions: [4, 2],
    unsalvagedVersions: undefined,
  });
});

Deno.test("repairUnreadableVersions: salvage copies every raw the locked scan finds before anything of the record is removed (swamp-club#6228)", async () => {
  const { deps, calls } = salvagingDeps(
    [unreadable({ version: 2, rawSurvives: true }), unreadable({ version: 3 })],
    [
      unreadable({ version: 2, rawSurvives: true }),
      unreadable({ version: 3, rawSurvives: true }),
      unreadable({ version: 4, rawSurvives: true }),
    ],
  );
  const events = await collect<RepairUnreadableVersionsEvent>(
    repairUnreadableVersions(createLibSwampContext(), deps, {
      confirm: true,
      salvage: true,
    }),
  );
  assertEquals(calls, [
    "lock",
    "salvage state@3,2",
    "remove state@3",
    "remove state@2",
    "reset state",
    "release",
  ]);
  const completed = events.at(-1);
  assert(completed?.kind === "completed");
  assertEquals(completed.result.records[0].salvageVersions, [3, 2]);
  assertEquals(
    completed.result.salvaged.map((s) => [
      s.dataName,
      s.version,
      s.destination,
    ]),
    [["state", 3, "aside/state/3"], ["state", 2, "aside/state/2"]],
  );
});

Deno.test("repairUnreadableVersions: a failed salvage removes nothing of its record and reports only what earlier records lost (swamp-club#6228)", async () => {
  const { deps, calls } = salvagingDeps(
    [
      unreadable({ dataName: "a", rawSurvives: true }),
      unreadable({ dataName: "b", rawSurvives: true }),
    ],
    undefined,
    "b",
  );
  const events = await collect<RepairUnreadableVersionsEvent>(
    repairUnreadableVersions(createLibSwampContext(), deps, {
      confirm: true,
      salvage: true,
    }),
  );
  assertEquals(calls, [
    "lock",
    "salvage a@3",
    "remove a@3",
    "reset a",
    "release",
  ]);
  const error = events.at(-1);
  assert(error?.kind === "error");
  assertStringIncludes(error.error.message, "disk full");
  assertStringIncludes(error.error.message, "1 unreadable version(s)");
  assertStringIncludes(error.error.message, ".swamp/salvaged-v2-data");
});

Deno.test("repairUnreadableVersions: without salvage nothing is copied, even when the port is there (swamp-club#6228)", async () => {
  const { deps, calls } = salvagingDeps([unreadable({ rawSurvives: true })]);
  const events = await collect<RepairUnreadableVersionsEvent>(
    repairUnreadableVersions(createLibSwampContext(), deps, { confirm: true }),
  );
  assertEquals(calls, ["lock", "remove state@3", "reset state", "release"]);
  const completed = events.at(-1);
  assert(completed?.kind === "completed");
  assertEquals(completed.result.salvaged, []);
  assertEquals(completed.result.records[0].unsalvagedVersions, [3]);
});

function unpushedSummary(
  overrides: Partial<UnpushedFilesSummary> = {},
): UnpushedFilesSummary {
  return {
    unpushed: 0,
    samplePaths: [],
    alreadyPresent: 0,
    sampleAlreadyPresent: [],
    locallyModified: 0,
    sampleModified: [],
    unknown: 0,
    sampleUnknown: [],
    peerDeleted: 0,
    samplePeerDeleted: [],
    remoteMovedOn: 0,
    uploaded: 0,
    pendingChanges: false,
    ...overrides,
  };
}

function makeUnpushedDeps(
  overrides: Partial<RepairUnpushedFilesDeps> = {},
): RepairUnpushedFilesDeps {
  return {
    detect: () =>
      Promise.resolve(
        unpushedSummary({ unpushed: 2, samplePaths: ["ns/a", "ns/b"] }),
      ),
    repair: () => Promise.resolve(unpushedSummary({ uploaded: 2 })),
    ...overrides,
  };
}

Deno.test("repairUnpushedCacheFiles: previews without uploading", async () => {
  let repaired = false;
  const events = await collect<RepairUnpushedFilesEvent>(
    repairUnpushedCacheFiles(
      createLibSwampContext(),
      makeUnpushedDeps({
        repair: () => {
          repaired = true;
          return Promise.resolve(unpushedSummary());
        },
      }),
      { confirm: false },
    ),
  );
  assertEquals(events.map((e) => e.kind), ["scanning", "preview"]);
  assertEquals(repaired, false);
});

Deno.test("repairUnpushedCacheFiles: uploads with confirm, without a dry run first", async () => {
  let detected = false;
  const events = await collect<RepairUnpushedFilesEvent>(
    repairUnpushedCacheFiles(
      createLibSwampContext(),
      makeUnpushedDeps({
        detect: () => {
          detected = true;
          return Promise.resolve(unpushedSummary());
        },
      }),
      { confirm: true },
    ),
  );
  assertEquals(events.map((e) => e.kind), ["scanning", "step", "completed"]);
  assertEquals(detected, false);
  const completed = events.at(-1);
  if (completed?.kind === "completed") {
    assertEquals(completed.summary.uploaded, 2);
  }
});

Deno.test("repairUnpushedCacheFiles: not needed when nothing is unpushed or local-only, even with stale copies", async () => {
  for (const confirm of [false, true]) {
    const clear = unpushedSummary({ remoteMovedOn: 4, pendingChanges: true });
    const events = await collect<RepairUnpushedFilesEvent>(
      repairUnpushedCacheFiles(
        createLibSwampContext(),
        makeUnpushedDeps({
          detect: () => Promise.resolve(clear),
          repair: () => Promise.resolve(clear),
        }),
        { confirm },
      ),
    );
    assertEquals(events.at(-1)?.kind, "not_needed");
  }
});

Deno.test("repairUnpushedCacheFiles: reports local-only versions as completed, never as not needed", async () => {
  const events = await collect<RepairUnpushedFilesEvent>(
    repairUnpushedCacheFiles(
      createLibSwampContext(),
      makeUnpushedDeps({
        repair: () =>
          Promise.resolve(
            unpushedSummary({ locallyModified: 1, sampleModified: ["ns/m"] }),
          ),
      }),
      { confirm: true },
    ),
  );
  assertEquals(events.at(-1)?.kind, "completed");
});

Deno.test("repairUnpushedCacheFiles: reports an unsupported datastore without calling it", async () => {
  const events = await collect<RepairUnpushedFilesEvent>(
    repairUnpushedCacheFiles(
      createLibSwampContext(),
      makeUnpushedDeps({
        unsupported: "too old",
        detect: () => Promise.reject(new Error("must not be called")),
        repair: () => Promise.reject(new Error("must not be called")),
      }),
      { confirm: true },
    ),
  );
  assertEquals(events.map((e) => e.kind), ["scanning", "not_supported"]);
});

Deno.test("repairUnpushedCacheFiles: a rejected repair is an error that says nothing was deleted", async () => {
  const events = await collect<RepairUnpushedFilesEvent>(
    repairUnpushedCacheFiles(
      createLibSwampContext(),
      makeUnpushedDeps({ repair: () => Promise.reject(new Error("boom")) }),
      { confirm: true },
    ),
  );
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertStringIncludes(last.error.message, "boom");
    assertStringIncludes(last.error.message, "nothing was deleted");
  }
});

Deno.test("cacheWipeRefusal: allows a wipe that loses only stale copies", () => {
  assertEquals(
    cacheWipeRefusal(unpushedSummary({ remoteMovedOn: 3 }), "/cache"),
    undefined,
  );
});

Deno.test("cacheWipeRefusal: refuses for unpushed files, local-only versions and pending changes", () => {
  const unpushed = cacheWipeRefusal(
    unpushedSummary({ unpushed: 1, samplePaths: ["ns/a"] }),
    "/cache",
  );
  assertStringIncludes(unpushed!, "ns/a");
  const localOnly = cacheWipeRefusal(
    unpushedSummary({
      alreadyPresent: 1,
      sampleAlreadyPresent: ["ns/p"],
      locallyModified: 1,
      sampleModified: ["ns/m"],
      unknown: 1,
      sampleUnknown: ["ns/u"],
    }),
    "/cache",
  );
  assertStringIncludes(localOnly!, "3 local version(s)");
  assertStringIncludes(localOnly!, "/cache");
  assertStringIncludes(localOnly!, "Do not pull first");
  const pending = cacheWipeRefusal(
    unpushedSummary({ pendingChanges: true }),
    "/cache",
  );
  assertStringIncludes(pending!, "swamp datastore sync --push");
});

Deno.test("repairDatastoreContamination: a refused wipe changes nothing", async () => {
  const callLog: string[] = [];
  const deps = makeRepairDeps({
    checkCacheSafeToWipe: () => Promise.resolve("Refusing to wipe."),
    deleteContamination: () => {
      callLog.push("deleteContamination");
      return Promise.reject(new Error("must not be called"));
    },
    wipeLocalCache: () => {
      callLog.push("wipeLocalCache");
      return Promise.resolve();
    },
  });

  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(createLibSwampContext(), deps, {
      confirm: true,
    }),
  );

  assertEquals(callLog, []);
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertEquals(last.error.code, "repair_refused");
    assertStringIncludes(
      last.error.message,
      "The cache was not wiped and no foreign objects were deleted.",
    );
  }
});

Deno.test("repairDatastoreContamination: a wipe check that rejects refuses, and changes nothing", async () => {
  const callLog: string[] = [];
  const deps = makeRepairDeps({
    checkCacheSafeToWipe: () =>
      Promise.reject(new Error("timed out\u001b[31m on ns/a")),
    deleteContamination: () => {
      callLog.push("deleteContamination");
      return Promise.reject(new Error("must not be called"));
    },
    wipeLocalCache: () => {
      callLog.push("wipeLocalCache");
      return Promise.resolve();
    },
  });

  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(createLibSwampContext(), deps, {
      confirm: true,
    }),
  );

  assertEquals(callLog, []);
  assertEquals(events.some((e) => e.kind === "step"), false);
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertEquals(last.error.code, "repair_refused");
    assertStringIncludes(last.error.message, "timed out\\x1b[31m on ns/a");
    assertStringIncludes(
      last.error.message,
      "The cache was not wiped and no foreign objects were deleted.",
    );
  }
});

Deno.test("repairDatastoreContamination: the preview never checks the wipe", async () => {
  let checked = false;
  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(
      createLibSwampContext(),
      makeRepairDeps({
        checkCacheSafeToWipe: () => {
          checked = true;
          return Promise.resolve("Refusing to wipe.");
        },
      }),
      { confirm: false },
    ),
  );
  assertEquals(events.at(-1)?.kind, "preview");
  assertEquals(checked, false);
});

Deno.test("doctorDatastores: reports unpushed cache files as an advisory that does not fail", async () => {
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(customConfig, {
      healthy: true,
      message: "ok",
      latencyMs: 1,
    }, []),
    checkUnpushedFiles: () =>
      Promise.resolve(
        unpushedSummary({ unpushed: 3, samplePaths: ["a", "b", "c"] }),
      ),
  };
  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("no completed event");
  assertEquals(completed.data.unpushedFilesFinding, {
    unpushed: 3,
    samplePaths: ["a", "b", "c"],
  });
  assertEquals(completed.data.healthFindings.every((f) => f.passed), true);
});

Deno.test("doctorDatastores: an unpushed files check that fails is reported and the scan goes on", async () => {
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(customConfig, {
      healthy: true,
      message: "ok",
      latencyMs: 1,
    }, [{ name: "v", type: "local_encryption" }]),
    checkUnpushedFiles: () => Promise.reject(new Error("unreachable")),
  };
  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("no completed event");
  assertEquals(completed.data.unpushedFilesFinding?.error, "unreachable");
  assertEquals(completed.data.vaultMismatchFindings.length, 1);
});

Deno.test("doctorDatastores: no unpushed files finding when none are found", async () => {
  const deps: DoctorDatastoresDeps = {
    ...makeDeps(customConfig, {
      healthy: true,
      message: "ok",
      latencyMs: 1,
    }, []),
    checkUnpushedFiles: () => Promise.resolve(unpushedSummary()),
  };
  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), deps),
  );
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("no completed event");
  assertEquals(completed.data.unpushedFilesFinding, undefined);
});

Deno.test("repairUnpushedCacheFiles: previews a copy a peer deleted, never as not needed", async () => {
  const summary = unpushedSummary({
    peerDeleted: 1,
    samplePeerDeleted: ["ns/gone"],
  });
  const events = await collect<RepairUnpushedFilesEvent>(
    repairUnpushedCacheFiles(createLibSwampContext(), {
      detect: () => Promise.resolve(summary),
      repair: () => Promise.reject(new Error("must not be called")),
    }, { confirm: false }),
  );
  assertEquals(events.at(-1), { kind: "preview", summary });
});

Deno.test("repairUnpushedCacheFiles: a failure escapes the extension's message and says a re-run continues", async () => {
  const events = await collect<RepairUnpushedFilesEvent>(
    repairUnpushedCacheFiles(createLibSwampContext(), {
      detect: () => Promise.reject(new Error("must not be called")),
      repair: () => Promise.reject(new Error("failed ns/a\u001b[2Jb")),
    }, { confirm: true }),
  );
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertStringIncludes(last.error.message, "failed ns/a\\x1b[2Jb");
    assertStringIncludes(last.error.message, "running the repair again");
  }
});

Deno.test("repairUnpushedCacheFiles: a failed preview says nothing was uploaded, and does not promise a re-run continues", async () => {
  const events = await collect<RepairUnpushedFilesEvent>(
    repairUnpushedCacheFiles(createLibSwampContext(), {
      detect: () => Promise.reject(new Error("run migrate-index first.")),
      repair: () => Promise.reject(new Error("must not be called")),
    }, { confirm: false }),
  );
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertEquals(
      last.error.message,
      "Checking for unpushed cache files failed: run migrate-index first. Nothing was uploaded or deleted.",
    );
  }
});

Deno.test("repairDatastoreContamination: a failed re-pull still invalidates what a re-run would not reach", async () => {
  const callLog: string[] = [];
  const deps = makeRepairDeps({
    pullScoped: () => Promise.reject(new Error("timed out")),
    invalidateWorkflowRunIndexes: () => {
      callLog.push("indexes");
      return Promise.resolve(0);
    },
    invalidateCatalog: () => {
      callLog.push("catalog");
      return Promise.resolve();
    },
  });
  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(createLibSwampContext(), deps, {
      confirm: true,
    }),
  );
  assertEquals(callLog, ["indexes", "catalog"]);
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertStringIncludes(last.error.message, "swamp datastore sync --pull");
  }
});

Deno.test("unpushedFilesClear: a copy a peer deleted is still something to report", () => {
  assertEquals(unpushedFilesClear(unpushedSummary()), true);
  assertEquals(unpushedFilesClear(unpushedSummary({ peerDeleted: 1 })), false);
  assertEquals(unpushedFilesClear(unpushedSummary({ remoteMovedOn: 1 })), true);
});

Deno.test("cacheWipeRefusal: escapes control characters in the paths it names", () => {
  const refusal = cacheWipeRefusal(
    unpushedSummary({ unpushed: 1, samplePaths: ["ns/a\u001b[2Jb"] }),
    "/cache",
  );
  assertStringIncludes(refusal!, "ns/a\\x1b[2Jb");
  assertEquals(refusal!.includes("\u001b"), false);
});

Deno.test("unpushedRepairUnsupportedMessage: names the minimum version and update command for s3 and gcs", () => {
  for (const type of ["@swamp/s3-datastore", "@swamp/gcs-datastore"]) {
    const message = unpushedRepairUnsupportedMessage(type, type);
    assertStringIncludes(message, "2026.10.30.1 or later");
    assertStringIncludes(message, `swamp extension update ${type}`);
  }
});

Deno.test("unpushedRepairUnsupportedMessage: any other extension is not told to update", () => {
  const message = unpushedRepairUnsupportedMessage(
    "@acme/mongo-datastore",
    "@acme/mongo-datastore",
  );
  assertStringIncludes(message, "does not implement repairUnpushedFiles");
  assertEquals(message.includes("swamp extension update"), false);
});

Deno.test("repairUnpushedCacheFiles: a multi-line failure such as a timeout's remedies keeps its lines", async () => {
  const events = await collect<RepairUnpushedFilesEvent>(
    repairUnpushedCacheFiles(createLibSwampContext(), {
      detect: () => Promise.reject(new Error("must not be called")),
      repair: () =>
        Promise.reject(new Error("timed out. Try one of:\n  • more time")),
    }, { confirm: true }),
  );
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertStringIncludes(
      last.error.message,
      "timed out. Try one of:\n  • more time\nFiles uploaded before",
    );
    assertEquals(last.error.message.includes("\\x0a"), false);
  }
});

Deno.test("repairUnpushedCacheFiles: an unsupported datastore is told what that blocks", async () => {
  const events = await collect<RepairUnpushedFilesEvent>(
    repairUnpushedCacheFiles(createLibSwampContext(), {
      unsupported: "Too old.",
      detect: () => Promise.reject(new Error("must not be called")),
      repair: () => Promise.reject(new Error("must not be called")),
    }, { confirm: false }),
  );
  const last = events.at(-1);
  assertEquals(last?.kind, "not_supported");
  if (last?.kind === "not_supported") {
    assertStringIncludes(last.message, "Too old.");
    assertStringIncludes(last.message, "refuses to wipe the cache");
  }
});

Deno.test("repairDatastoreContamination: a failed delete says objects may be gone and what to do if a re-run finds nothing", async () => {
  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(
      createLibSwampContext(),
      makeRepairDeps({
        deleteContamination: () => Promise.reject(new Error("timed out")),
      }),
      { confirm: true },
    ),
  );
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertStringIncludes(last.error.message, "may already be deleted");
    assertStringIncludes(last.error.message, "swamp datastore sync --pull");
  }
});

Deno.test("repairDatastoreContamination: after a failed re-pull each invalidation is tried, and a failure names only itself", async () => {
  const callLog: string[] = [];
  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(
      createLibSwampContext(),
      makeRepairDeps({
        pullScoped: () => Promise.reject(new Error("timed out")),
        invalidateWorkflowRunIndexes: () => {
          callLog.push("indexes");
          return Promise.reject(new Error("no access"));
        },
        invalidateCatalog: () => {
          callLog.push("catalog");
          return Promise.resolve();
        },
      }),
      { confirm: true },
    ),
  );
  assertEquals(callLog, ["indexes", "catalog"]);
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertStringIncludes(
      last.error.message,
      "Invalidating the workflow run indexes failed too: no access.",
    );
    assertEquals(last.error.message.includes("data catalog failed"), false);
  }
});

Deno.test("repairDatastoreContamination: a wipe that fails partway still invalidates what it may have removed", async () => {
  const callLog: string[] = [];
  await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(
      createLibSwampContext(),
      makeRepairDeps({
        wipeLocalCache: () => Promise.reject(new Error("permission denied")),
        invalidateWorkflowRunIndexes: () => {
          callLog.push("indexes");
          return Promise.resolve(0);
        },
        invalidateCatalog: () => {
          callLog.push("catalog");
          return Promise.resolve();
        },
      }),
      { confirm: true },
    ),
  );
  assertEquals(callLog, ["indexes", "catalog"]);
});

Deno.test("repairDatastoreContamination: a failed index invalidation still invalidates the catalog", async () => {
  const callLog: string[] = [];
  await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(
      createLibSwampContext(),
      makeRepairDeps({
        invalidateWorkflowRunIndexes: () => {
          callLog.push("indexes");
          return Promise.reject(new Error("no access"));
        },
        invalidateCatalog: () => {
          callLog.push("catalog");
          return Promise.resolve();
        },
      }),
      { confirm: true },
    ),
  );
  assertEquals(callLog, ["indexes", "catalog"]);
});

Deno.test("repairDatastoreContamination: a re-pull timeout puts the wipe's recovery instruction on its own line", async () => {
  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(
      createLibSwampContext(),
      makeRepairDeps({
        pullScoped: () =>
          Promise.reject(
            new SyncTimeoutError("@swamp/s3-datastore", "pull", 300000),
          ),
      }),
      { confirm: true },
    ),
  );
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    const lines = last.error.message.split("\n");
    assertEquals(
      lines.at(-1),
      "Local cache was wiped — run 'swamp datastore sync --pull' to restore.",
    );
    assertStringIncludes(lines.at(-2)!, "for a specific behavior lock).");
  }
});

Deno.test("repairDatastoreContamination: a one-line failure reads as one sentence, with control characters escaped", async () => {
  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(
      createLibSwampContext(),
      makeRepairDeps({
        pullScoped: () => Promise.reject(new Error("failed ns/a\u001b[2Jb.")),
      }),
      { confirm: true },
    ),
  );
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertEquals(
      last.error.message,
      "Repair failed at step 3/5: failed ns/a\\x1b[2Jb. Local cache was wiped — run 'swamp datastore sync --pull' to restore.",
    );
  }
});

Deno.test("repairDatastoreContamination: a wipe check that times out puts what did not happen on its own line", async () => {
  const events = await collect<RepairDatastoresEvent>(
    repairDatastoreContamination(
      createLibSwampContext(),
      makeRepairDeps({
        checkCacheSafeToWipe: () =>
          Promise.reject(
            new SyncTimeoutError("@swamp/s3-datastore", "pull", 300000),
          ),
      }),
      { confirm: true },
    ),
  );
  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertEquals(last.error.code, "repair_refused");
    assertEquals(
      last.error.message.split("\n").at(-1),
      "The cache was not wiped and no foreign objects were deleted.",
    );
  }
});

Deno.test("cacheWipeRefusal: a pending push comes before the advice to remove files, and says why", () => {
  const refusal = cacheWipeRefusal(
    unpushedSummary({
      locallyModified: 1,
      sampleModified: ["ns/m"],
      pendingChanges: true,
    }),
    "/cache",
  )!;
  assertEquals(
    refusal.indexOf("swamp datastore sync --push") <
      refusal.indexOf("remove them there"),
    true,
  );
  assertStringIncludes(refusal, "remove nothing from the cache before it");
});

const MIXED: MixedKindDataName = {
  modelType: "@test/spec",
  modelId: "m-1",
  modelName: "spec",
  dataName: "x",
  versions: [
    { version: 1, kind: "file", specName: "blob" },
    { version: 2, kind: "resource", specName: "meta" },
  ],
};

async function mixedKindCheck(scan: () => Promise<MixedKindDataName[]>) {
  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), {
      ...makeDeps(
        filesystemConfig,
        { healthy: true, message: "ok", latencyMs: 1 },
        [],
      ),
      checkMixedKindNames: scan,
    }),
  );
  const completed = events.find((e) => e.kind === "completed");
  assert(completed?.kind === "completed");
  return {
    data: completed.data,
    finding: completed.data.healthFindings.find((f) =>
      f.check === "mixed_kind_names"
    )!,
  };
}

Deno.test("doctorDatastores: the mixed_kind_names check passes when no name holds both kinds (swamp-club#4302)", async () => {
  const { data, finding } = await mixedKindCheck(() => Promise.resolve([]));
  assertEquals(finding.passed, true);
  assertEquals(finding.message, "No data name holds versions of both kinds");
  assertEquals(data.mixedKindNamesFinding, undefined);
});

Deno.test("doctorDatastores: the mixed_kind_names check fails, names each mixed name and the fix (swamp-club#4302)", async () => {
  const { data, finding } = await mixedKindCheck(() =>
    Promise.resolve([MIXED])
  );
  assertEquals(finding.passed, false);
  assertStringIncludes(finding.message, "1 data name(s) hold both");
  assertStringIncludes(finding.message, "spec/x");
  assertStringIncludes(finding.message, "swamp data delete");
  assertEquals(data.mixedKindNamesFinding, { mixedNames: 1, names: [MIXED] });
});

Deno.test("doctorDatastores: a mixed_kind_names scan that throws fails the check alone (swamp-club#4302)", async () => {
  const { finding } = await mixedKindCheck(() =>
    Promise.reject(new Error("catalog locked"))
  );
  assertEquals(finding.passed, false);
  assertStringIncludes(finding.message, "catalog locked");
});

Deno.test("doctorDatastores: a catalog_completeness scan that throws fails the check alone (swamp-club#6535)", async () => {
  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), {
      ...makeDeps(
        filesystemConfig,
        { healthy: true, message: "ok", latencyMs: 1 },
        [],
      ),
      checkCatalogCompleteness: () =>
        Promise.reject(new Error("catalog closed")),
    }),
  );
  const completed = events.find((e) => e.kind === "completed");
  assert(completed?.kind === "completed");
  const [health, catalog] = completed.data.healthFindings;
  assertEquals([health.check, health.passed], ["health", true]);
  assertEquals(
    [catalog.check, catalog.passed],
    ["catalog_completeness", false],
  );
  assertStringIncludes(catalog.message, "catalog closed");
});

Deno.test("checksNotRun: names the missing checks that say something about the datastore, and no other (swamp-club#6535)", () => {
  const given = makeDeps(
    filesystemConfig,
    { healthy: true, message: "ok", latencyMs: 1 },
    [],
  );
  const always = ["mixed_kind_names", "catalog_completeness"];
  const v3 = [
    "v3_directories",
    "v3_content",
    "v3_kept_lineages",
    "behavior_names",
    "v3_replica_restorable",
  ];
  const bucket: DatastoreConfig = {
    type: "@test/bucket",
    config: {},
    datastorePath: "bucket",
  };
  const cases: [
    string,
    DatastoreConfig,
    boolean,
    string[],
    DatastoreEngine?,
  ][] = [
    ["format 2 filesystem", filesystemConfig, false, [
      ...always,
      "unreadable_versions",
      "rename_markers",
      "orphaned_logs",
    ]],
    ["format 3 filesystem", { ...filesystemConfig, format: 3 }, false, [
      ...always,
      "rename_markers",
      ...v3,
    ]],
    [
      "format 3 filesystem whose config leaves the format out",
      filesystemConfig,
      false,
      [
        ...always,
        "rename_markers",
        ...v3,
      ],
      "v3",
    ],
    ["format 2 bucket", bucket, false, [...always, "unpushed_files"]],
    ["format 3 bucket", { ...bucket, format: 3 }, false, [
      ...always,
      "rename_markers",
      ...v3,
    ]],
    ["namespaced format 2 bucket", { ...bucket, namespace: "team" }, false, [
      ...always,
      "namespace_migration",
      "namespace_contamination",
      "unpushed_files",
    ]],
    ["retention asked for", bucket, true, [
      ...always,
      "unpushed_files",
      "retention",
    ]],
  ];
  for (const [name, config, retention, expected, marked] of cases) {
    const engine = marked ?? (config.format === 3 ? "v3" : "v2");
    assertEquals(
      checksNotRun({ ...given, engine }, config, { retention }).sort(),
      expected.sort(),
      name,
    );
  }
  assertEquals(
    checksNotRun(
      {
        ...given,
        checkMixedKindNames: () => Promise.resolve([]),
        checkCatalogCompleteness: () => Promise.resolve(null),
      },
      bucket,
      {},
    ),
    ["unpushed_files"],
  );
});

const RENAMED_TWICE: RenameDamage = {
  modelType: "@test/spec",
  modelId: "m-1",
  modelName: "spec",
  version: 4,
  oldName: "old",
  currentName: "now",
  copyName: "copy",
  stray: true,
  hidden: true,
};

async function renameMarkersCheck(
  scan: () => Promise<RenameDamage[]>,
  format?: 3,
) {
  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), {
      ...makeDeps(
        { ...filesystemConfig, ...(format ? { format } : {}) },
        { healthy: true, message: "ok", latencyMs: 1 },
        [],
      ),
      checkRenameMarkers: scan,
      checkCatalogCompleteness: () =>
        Promise.resolve({
          diskRecords: 2,
          catalogRecords: 1,
          shortfalls: [{
            typeNormalized: "@test/spec",
            diskRecords: 2,
            catalogRecords: 1,
          }],
          surplus: [],
        }),
    }),
  );
  const completed = events.find((e) => e.kind === "completed");
  assert(completed?.kind === "completed");
  const finding = (check: string) =>
    completed.data.healthFindings.find((f) => f.check === check)!;
  return {
    data: completed.data,
    finding: finding("rename_markers"),
    catalog: finding("catalog_completeness").message,
  };
}

Deno.test("doctorDatastores: the rename_markers check passes when no name was renamed twice (swamp-club#6514)", async () => {
  const { data, finding } = await renameMarkersCheck(() => Promise.resolve([]));
  assertEquals(finding.passed, true);
  assertEquals(data.renameDamageFinding, undefined);
});

Deno.test("doctorDatastores: the rename_markers check fails with the commands that repair each name (swamp-club#6514)", async () => {
  const { data, finding } = await renameMarkersCheck(() =>
    Promise.resolve([RENAMED_TWICE])
  );
  const commands = [
    "swamp data delete m-1 old --version 4",
    "swamp data delete m-1 now --version 4",
  ];
  assertEquals(finding.passed, false);
  assertStringIncludes(finding.message, "spec/old");
  assertStringIncludes(finding.message, "Queries leave out 1 item(s)");
  assertStringIncludes(finding.message, commands.join(" && "));
  assertEquals(data.renameDamageFinding, {
    damaged: 1,
    findings: [{ ...RENAMED_TWICE, commands }],
  });
});

Deno.test("doctorDatastores: a rename_markers scan that throws fails the check alone (swamp-club#6514)", async () => {
  const { data, finding } = await renameMarkersCheck(() =>
    Promise.reject(new Error("state locked"))
  );
  assertEquals(finding.passed, false);
  assertStringIncludes(finding.message, "state locked");
  assertEquals(data.renameDamageFinding, undefined);
});

Deno.test("doctorDatastores: a short catalog advises --repair on format 2 only, and on format 3 points at the renames that explain it (swamp-club#6514)", async () => {
  const none = () => Promise.resolve([]);
  const advice = "Run 'swamp doctor datastores --repair'";
  assertStringIncludes((await renameMarkersCheck(none)).catalog, advice);
  const unexplained = (await renameMarkersCheck(none, 3)).catalog;
  assertEquals(unexplained.includes(advice), false);
  assertStringIncludes(unexplained, "is not available for it");
  const explained = (await renameMarkersCheck(
    () => Promise.resolve([RENAMED_TWICE]),
    3,
  )).catalog;
  assertEquals(explained.includes("--repair"), false);
  assertStringIncludes(explained, "renamed a second time");
});

async function orphanedLogsCheck(scan: () => Promise<OrphanedLog[]>) {
  const events = await collect<DoctorDatastoresEvent>(
    doctorDatastores(createLibSwampContext(), {
      ...makeDeps(
        filesystemConfig,
        { healthy: true, message: "ok", latencyMs: 1 },
        [],
      ),
      checkOrphanedLogs: scan,
    }),
  );
  const completed = events.find((e) => e.kind === "completed");
  assert(completed?.kind === "completed");
  return completed.data.healthFindings.find((f) =>
    f.check === "orphaned_logs"
  )!;
}

Deno.test("doctorDatastores: the orphaned_logs check names a log whose output is no longer stored", async () => {
  const passing = await orphanedLogsCheck(() => Promise.resolve([]));
  assertEquals(passing.passed, true);

  const finding = await orphanedLogsCheck(() =>
    Promise.resolve([{
      modelType: "command/shell",
      modelId: "m-1",
      modelName: "my-shell",
      dataName: "log",
      version: 3,
      reason: "missing",
      message:
        "the log's stdout is stored in result v3, which is no longer stored",
    }])
  );
  assertEquals(finding.passed, false);
  assertStringIncludes(finding.message, "my-shell/log v3");
  assertStringIncludes(finding.message, "swamp data delete");
});

Deno.test("behaviorNamesFindingMessage: data under a create that never landed says who can bring it back and from where (swamp-club#6615)", () => {
  const finding = (here: boolean): BehaviorNamesFinding => ({
    shared: [],
    twoNames: [],
    heldFiles: [],
    orphaned: [{
      id: "id-1",
      type: "command/shell",
      name: "job",
      recordedBy: ["user:alice"],
      here,
    }],
  });
  assertEquals(behaviorNamesPassed(finding(true)), false);
  const elsewhere = behaviorNamesFindingMessage(finding(false));
  assertStringIncludes(elsewhere, "job (id-1, command/shell)");
  assertStringIncludes(elsewhere, "ask user:alice to repeat");
  assertStringIncludes(elsewhere, "from the checkout they used");
  assertStringIncludes(
    behaviorNamesFindingMessage(finding(true)),
    "from this checkout",
  );
});
