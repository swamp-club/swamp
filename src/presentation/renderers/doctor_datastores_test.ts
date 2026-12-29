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
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { stripAnsiCode } from "@std/fmt/colors";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import {
  createDoctorDatastoresRenderer,
  mixedKindNamesDetailLines,
  renameDamageDetailLines,
  retentionDetailLines,
  v3ContentDetailLines,
} from "./doctor_datastores.ts";
import type {
  DoctorDatastoresData,
  MixedKindNamesSummary,
  RenameDamageSummary,
  V3ContentSummary,
} from "../../libswamp/datastores/doctor_datastores.ts";
import {
  createCatalogDuplicateLatestRepairRenderer,
  createCatalogIndexRepairRenderer,
  createDatastoreFormatMarkerRepairRenderer,
  createPreV3RecordsRepairRenderer,
  createRepairDatastoresRenderer,
  createUnmigratedDataRepairRenderer,
  createUnpushedFilesRepairRenderer,
  createUnreadableVersionsRepairRenderer,
  createV2IndexDamageRepairRenderer,
  DatastoreRepairJsonReport,
  unpushedFilesDetailLines,
  unreadableVersionsDetailLines,
} from "./doctor_datastores.ts";
import type { UnpushedFilesSummary } from "../../domain/datastore/datastore_sync_service.ts";
import type {
  UnreadableRecordRepair,
  UnreadableVersionsSummary,
} from "../../libswamp/datastores/doctor_datastores.ts";
import { UserError } from "../../domain/errors.ts";
import type { RetentionCheckSummary } from "../../libswamp/datastores/retention_check.ts";

await initializeLogging({});

function captureStdout(fn: () => void): string {
  const originalLog = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    fn();
  } finally {
    console.log = originalLog;
  }
  return lines.join("\n");
}

const SUMMARY: RetentionCheckSummary = {
  configured: true,
  automatic: true,
  checkedAt: "2026-10-15T00:00:00.000Z",
  kinds: [
    {
      kind: "workflowRuns",
      retention: "30d",
      cutoff: "2026-09-15T00:00:00.000Z",
      scanned: true,
      overdue: 3,
      items: [{ id: "wf/run-1", at: "2026-08-01T00:00:00.000Z" }],
      kept: 1,
      watermark: {
        lastPassAt: "2026-10-14T23:00:00.000Z",
        cutoff: "2026-09-14T23:00:00.000Z",
        complete: false,
      },
    },
    {
      kind: "bookkeeping",
      retention: "30d",
      cutoff: "2026-09-15T00:00:00.000Z",
      scanned: false,
      overdue: 0,
      items: [],
      kept: 0,
      watermark: null,
    },
  ],
  v3History: {
    oldestCommitAt: "2026-10-10T00:00:00.000Z",
    compactionBound: "2026-10-08T00:00:00.000Z",
    failBefore: "2026-10-07T00:00:00.000Z",
    overdue: false,
  },
};

function data(retentionFinding?: RetentionCheckSummary): DoctorDatastoresData {
  return {
    datastoreType: "filesystem",
    isCustom: false,
    healthFindings: [
      { check: "health", passed: true, message: "ok" },
      { check: "retention", passed: false, message: "3 item(s)" },
    ],
    vaultMismatchFindings: [],
    ...(retentionFinding ? { retentionFinding } : {}),
  };
}

Deno.test("createDoctorDatastoresRenderer: json mode carries the retention finding and fails on it", () => {
  const renderer = createDoctorDatastoresRenderer("json");
  const out = captureStdout(() =>
    renderer.handlers().completed({ kind: "completed", data: data(SUMMARY) })
  );
  const parsed = JSON.parse(out);
  assertEquals(parsed.overallStatus, "fail");
  assertEquals(parsed.retentionFinding, SUMMARY);
  assertEquals(renderer.overallStatus, "fail");
});

Deno.test("createDoctorDatastoresRenderer: json mode reports a null retention finding without --retention", () => {
  const renderer = createDoctorDatastoresRenderer("json");
  const out = captureStdout(() =>
    renderer.handlers().completed({ kind: "completed", data: data() })
  );
  assertEquals(JSON.parse(out).retentionFinding, null);
});

Deno.test("retentionDetailLines: lists overdue items, the rest as a count, watermarks and the v3 bound", () => {
  const text = stripAnsiCode(retentionDetailLines(SUMMARY).join("\n"));
  assertStringIncludes(text, "Retention: automatic on");
  assertStringIncludes(
    text,
    "workflowRuns 30d cutoff 2026-09-15T00:00:00.000Z",
  );
  assertStringIncludes(text, "3 older than cutoff");
  assertStringIncludes(text, "(1 kept by design)");
  assertStringIncludes(text, "• wf/run-1 2026-08-01T00:00:00.000Z");
  assertStringIncludes(text, "… and 2 more");
  assertStringIncludes(text, "last pass 2026-10-14T23:00:00.000Z");
  assertStringIncludes(text, "incomplete");
  assertStringIncludes(text, "serve bookkeeping");
  assertStringIncludes(
    text,
    "v3 history oldest commit 2026-10-10T00:00:00.000Z",
  );
  assertStringIncludes(
    text,
    "This check fails only for history older than 2026-10-07T00:00:00.000Z",
  );
  assertStringIncludes(text, "removed content leaves history about a day");
});

Deno.test("retentionDetailLines: says retention is not configured", () => {
  const text = stripAnsiCode(
    retentionDetailLines({ ...SUMMARY, configured: false }).join("\n"),
  );
  assertStringIncludes(text, "Retention: not configured");
  assertEquals(text.includes("workflowRuns"), false);
});

const MARKER_REPAIR = {
  datastorePath: "/data/v3",
  markerPath: "/data/v3/datastore-format.json",
  marker: "absent" as const,
};

Deno.test("createDatastoreFormatMarkerRepairRenderer: json mode reports the preview, the restore and nothing to do (swamp-club#3617)", () => {
  const preview = createDatastoreFormatMarkerRepairRenderer("json");
  const out = captureStdout(() =>
    preview.handlers().preview({ kind: "preview", data: MARKER_REPAIR })
  );
  assertEquals(JSON.parse(out), {
    status: "format_marker_preview",
    ...MARKER_REPAIR,
  });
  assertEquals(preview.overallStatus, "preview");

  const restored = createDatastoreFormatMarkerRepairRenderer("json");
  assertEquals(
    JSON.parse(
      captureStdout(() =>
        restored.handlers().completed({
          kind: "completed",
          data: MARKER_REPAIR,
        })
      ),
    ),
    { status: "format_marker_restored", ...MARKER_REPAIR },
  );
  assertEquals(restored.overallStatus, "pass");

  const none = createDatastoreFormatMarkerRepairRenderer("json");
  assertEquals(
    JSON.parse(captureStdout(() =>
      none.handlers().not_needed({
        kind: "not_needed",
        datastorePath: "/data/v3",
      })
    )),
    { status: "format_marker_not_needed", datastorePath: "/data/v3" },
  );
});

Deno.test("createDatastoreFormatMarkerRepairRenderer: both modes fail with the error's message and code (swamp-club#3617)", () => {
  for (const mode of ["log", "json"] as const) {
    const renderer = createDatastoreFormatMarkerRepairRenderer(mode);
    let thrown: unknown;
    try {
      renderer.handlers().error({
        kind: "error",
        error: { code: "some_code", message: "not restored" },
      });
    } catch (error) {
      thrown = error;
    }
    assertEquals(thrown instanceof UserError, true);
    assertEquals((thrown as UserError).message, "not restored");
    assertEquals((thrown as UserError).code, "some_code");
    assertEquals(renderer.overallStatus, "fail");
  }
});

Deno.test("createDatastoreFormatMarkerRepairRenderer: log mode previews, and restores as a pass (swamp-club#3617)", () => {
  const renderer = createDatastoreFormatMarkerRepairRenderer("log");
  renderer.handlers().preview({ kind: "preview", data: MARKER_REPAIR });
  assertEquals(renderer.overallStatus, "preview");
  renderer.handlers().completed({ kind: "completed", data: MARKER_REPAIR });
  assertEquals(renderer.overallStatus, "pass");
});

const V3_CONTENT: V3ContentSummary = {
  unreadableRecords: 12,
  unreadable: [{
    namespace: "",
    recordKey: "data/m/lost/1/raw",
    reason: "missing",
    chunk: "a".repeat(64),
    advice: "Write that data again.",
  }],
  atRiskCopies: 1,
  atRisk: [{
    namespace: "acme",
    sha256: "b".repeat(64),
    recordKey: "outputs/m/out.yaml",
    size: 42,
  }],
  atRiskDir: "/repo/.swamp/_read_model_v3/at-risk",
  atRiskAdvice: "Delete /repo/.swamp/_read_model_v3/at-risk to discard them.",
  tornChunks: 1,
  torn: [{
    namespace: "",
    sha256: "c".repeat(64),
    recordKey: "data/m/torn/1/raw",
    expectedSize: 10,
    size: 3,
    advice: "Write the record again.",
  }],
};

function v3Data(): DoctorDatastoresData {
  return {
    datastoreType: "filesystem",
    isCustom: false,
    healthFindings: [
      { check: "health", passed: true, message: "ok" },
      { check: "v3_content", passed: false, message: "12 record(s)" },
    ],
    vaultMismatchFindings: [],
    v3ContentFinding: V3_CONTENT,
  };
}

Deno.test("createDoctorDatastoresRenderer: json mode carries the v3 content finding and fails on it, null without one (swamp-club#3617)", () => {
  const renderer = createDoctorDatastoresRenderer("json");
  const parsed = JSON.parse(
    captureStdout(() =>
      renderer.handlers().completed({ kind: "completed", data: v3Data() })
    ),
  );
  assertEquals(parsed.overallStatus, "fail");
  assertEquals(parsed.v3ContentFinding, V3_CONTENT);
  assertEquals(
    JSON.parse(
      captureStdout(() =>
        createDoctorDatastoresRenderer("json").handlers().completed({
          kind: "completed",
          data: data(),
        })
      ),
    ).v3ContentFinding,
    null,
  );
});

Deno.test("v3ContentDetailLines: lists each kind with its advice and how many more there are (swamp-club#3617)", () => {
  const text = stripAnsiCode(v3ContentDetailLines(V3_CONTENT).join("\n"));
  assertStringIncludes(
    text,
    `data/m/lost/1/raw: chunk ${"a".repeat(64)} is missing`,
  );
  assertStringIncludes(text, "Write that data again.");
  assertStringIncludes(text, "… and 11 more");
  assertStringIncludes(text, "outputs/m/out.yaml [acme]: 42 bytes");
  assertStringIncludes(text, "to discard them.");
  assertStringIncludes(
    text,
    `${"c".repeat(64)}: 3 of 10 bytes, named by data/m/torn/1/raw`,
  );
  assertStringIncludes(text, "Write the record again.");
});

Deno.test("v3ContentDetailLines: a record whose missing chunk is not named reads as a chunk of its content (swamp-club#3617)", () => {
  const { chunk: _, ...unnamed } = V3_CONTENT.unreadable[0];
  const text = stripAnsiCode(
    v3ContentDetailLines({ ...V3_CONTENT, unreadable: [unnamed] }).join("\n"),
  );
  assertStringIncludes(
    text,
    "data/m/lost/1/raw: a chunk of its content is missing",
  );
});

Deno.test("createDoctorDatastoresRenderer: log mode fails on the v3 content finding (swamp-club#3617)", () => {
  const renderer = createDoctorDatastoresRenderer("log");
  renderer.handlers().completed({ kind: "completed", data: v3Data() });
  assertEquals(renderer.overallStatus, "fail");
});

const PRE_V3_PREVIEW = {
  swampDir: "/repo/.swamp",
  recordDirs: ["data", "outputs"],
  preV3RecordsDir: "/repo/.swamp/pre-v3-records",
};

Deno.test("createPreV3RecordsRepairRenderer: json mode reports the preview, the move and nothing to do (swamp-club#3690)", () => {
  const preview = createPreV3RecordsRepairRenderer("json");
  assertEquals(
    JSON.parse(
      captureStdout(() =>
        preview.handlers().preview({ kind: "preview", data: PRE_V3_PREVIEW })
      ),
    ),
    { status: "pre_v3_records_preview", ...PRE_V3_PREVIEW },
  );
  assertEquals(preview.overallStatus, "preview");

  const moved = createPreV3RecordsRepairRenderer("json");
  const done = {
    ...PRE_V3_PREVIEW,
    destination: "/repo/.swamp/pre-v3-records/20261020T211321Z-abcd1234",
  };
  assertEquals(
    JSON.parse(
      captureStdout(() =>
        moved.handlers().completed({ kind: "completed", data: done })
      ),
    ),
    { status: "pre_v3_records_moved", ...done },
  );
  assertEquals(moved.overallStatus, "pass");

  const none = createPreV3RecordsRepairRenderer("json");
  assertEquals(
    JSON.parse(captureStdout(() =>
      none.handlers().not_needed({
        kind: "not_needed",
        swampDir: "/repo/.swamp",
      })
    )),
    { status: "pre_v3_records_not_needed", swampDir: "/repo/.swamp" },
  );
});

Deno.test("createPreV3RecordsRepairRenderer: both modes fail with the error's message and code, and log mode previews then passes (swamp-club#3690)", () => {
  for (const mode of ["log", "json"] as const) {
    const renderer = createPreV3RecordsRepairRenderer(mode);
    let thrown: unknown;
    try {
      renderer.handlers().error({
        kind: "error",
        error: { code: "some_code", message: "not moved" },
      });
    } catch (error) {
      thrown = error;
    }
    assertEquals(thrown instanceof UserError, true);
    assertEquals((thrown as UserError).message, "not moved");
    assertEquals((thrown as UserError).code, "some_code");
    assertEquals(renderer.overallStatus, "fail");
  }
  const log = createPreV3RecordsRepairRenderer("log");
  log.handlers().preview({ kind: "preview", data: PRE_V3_PREVIEW });
  assertEquals(log.overallStatus, "preview");
  log.handlers().completed({
    kind: "completed",
    data: { ...PRE_V3_PREVIEW, destination: "/repo/.swamp/pre-v3-records/x" },
  });
  assertEquals(log.overallStatus, "pass");
});

Deno.test("createDoctorDatastoresRenderer: json mode carries the replica check's finding, null without one (swamp-club#3935)", () => {
  const finding = {
    status: "broken" as const,
    lineageFence: 1570,
    txid: "0000000000000070",
    checkedAt: "2026-10-25T18:30:00.000Z",
    error: "integrity check failed",
    copyCheck: "ok",
  };
  const render = (d: DoctorDatastoresData) =>
    JSON.parse(
      captureStdout(() =>
        createDoctorDatastoresRenderer("json").handlers().completed({
          kind: "completed",
          data: d,
        })
      ),
    );
  assertEquals(
    render({ ...data(), v3ReplicaRestorableFinding: finding })
      .v3ReplicaRestorableFinding,
    finding,
  );
  assertEquals(render(data()).v3ReplicaRestorableFinding, null);
});

Deno.test("DatastoreRepairJsonReport: the json repair renderers record their stage instead of printing, and print() writes one document (swamp-club#4011)", () => {
  const report = new DatastoreRepairJsonReport();
  const unmigrated = createUnmigratedDataRepairRenderer("json", report);
  const catalog = createCatalogIndexRepairRenderer("json", report);
  const duplicates = createCatalogDuplicateLatestRepairRenderer(
    "json",
    report,
  );
  const printed = captureStdout(() => {
    unmigrated.handlers().preview({
      kind: "preview",
      namespace: "team",
      directories: ["data"],
    });
    catalog.handlers().not_needed({ kind: "not_needed" });
    duplicates.handlers().preview({ kind: "preview", duplicateCount: 2 });
  });
  assertEquals(printed, "");
  assertEquals(unmigrated.overallStatus, "preview");

  assertEquals(JSON.parse(captureStdout(() => report.print())), {
    unmigrated: {
      status: "unmigrated_preview",
      namespace: "team",
      directories: ["data"],
    },
    v2IndexDamage: null,
    unreadableVersions: null,
    catalog: { status: "catalog_not_needed" },
    duplicateLatest: { status: "duplicate_latest_preview", duplicateCount: 2 },
    unpushed: null,
    contamination: null,
  });
});

Deno.test("DatastoreRepairJsonReport: log mode renderers leave the report empty (swamp-club#4011)", () => {
  const report = new DatastoreRepairJsonReport();
  const repair = createRepairDatastoresRenderer("log", report);
  const printed = captureStdout(() =>
    repair.handlers().not_needed({ kind: "not_needed" })
  );
  assertStringIncludes(stripAnsiCode(printed), "No namespace contamination");
  assertEquals(JSON.parse(captureStdout(() => report.print())), {
    unmigrated: null,
    v2IndexDamage: null,
    unreadableVersions: null,
    catalog: null,
    duplicateLatest: null,
    unpushed: null,
    contamination: null,
  });
});

const UNREADABLE: UnreadableVersionsSummary = {
  unreadableVersions: 3,
  records: 2,
  darkRecords: 1,
  findings: [
    {
      modelType: "@test/spec",
      modelId: "m-1",
      modelName: "spec",
      dataName: "state",
      version: 3,
      reason: "metadata_empty",
      latest: true,
      readableVersion: 2,
      rawSurvives: false,
    },
    {
      modelType: "@test/spec",
      modelId: "m-1",
      modelName: "",
      dataName: "journal",
      version: null,
      reason: "marker_unreadable",
      latest: true,
      readableVersion: 4,
      rawSurvives: false,
    },
  ],
};

Deno.test("unreadableVersionsDetailLines: names each version or marker, marks the latest, counts the rest and points at --repair (swamp-club#3955)", () => {
  const out = stripAnsiCode(
    unreadableVersionsDetailLines(UNREADABLE).join("\n"),
  );
  assertStringIncludes(out, "Unreadable data versions:");
  assertStringIncludes(
    out,
    "spec/state version 3 (latest): its metadata.yaml is empty",
  );
  assertStringIncludes(out, "m-1/journal latest marker (latest)");
  assertStringIncludes(out, "… and 1 more");
  assertStringIncludes(out, "swamp doctor datastores --repair");
});

Deno.test("createDoctorDatastoresRenderer: json mode carries the unreadable versions finding, null without one (swamp-club#3955)", () => {
  const render = (extra: Partial<DoctorDatastoresData>) => {
    const renderer = createDoctorDatastoresRenderer("json");
    return JSON.parse(captureStdout(() =>
      renderer.handlers().completed({
        kind: "completed",
        data: { ...data(), ...extra },
      })
    ));
  };
  assertEquals(
    render({ unreadableVersionsFinding: UNREADABLE }).unreadableVersionsFinding,
    UNREADABLE,
  );
  assertEquals(render({}).unreadableVersionsFinding, null);
});

const REPAIRS: UnreadableRecordRepair[] = [
  {
    modelType: "@test/spec",
    modelId: "m-1",
    modelName: "spec",
    dataName: "state",
    removeVersions: [3],
    markerUnreadable: false,
    becomesLatest: 2,
  },
  {
    modelType: "@test/spec",
    modelId: "m-1",
    modelName: "spec",
    dataName: "gone",
    removeVersions: [1],
    markerUnreadable: false,
    becomesLatest: null,
  },
  {
    modelType: "@test/spec",
    modelId: "m-1",
    modelName: "spec",
    dataName: "journal",
    removeVersions: [],
    markerUnreadable: true,
    becomesLatest: 4,
  },
];

Deno.test("createUnreadableVersionsRepairRenderer: log mode previews each record, then reports what it removed (swamp-club#3955)", () => {
  const renderer = createUnreadableVersionsRepairRenderer(
    "log",
    new DatastoreRepairJsonReport(),
  );
  const preview = stripAnsiCode(
    captureStdout(() =>
      renderer.handlers().preview({ kind: "preview", records: REPAIRS })
    ),
  );
  assertEquals(renderer.overallStatus, "preview");
  assertStringIncludes(
    preview,
    "spec/state: remove version(s) 3; version 2 is latest",
  );
  assertStringIncludes(
    preview,
    "spec/gone: remove version(s) 1; no readable version is left, so the record is removed",
  );
  assertStringIncludes(
    preview,
    "spec/journal: rewrite its latest marker; version 4 is latest",
  );
  assertStringIncludes(preview, "Run with -y to proceed.");

  const done = stripAnsiCode(captureStdout(() =>
    renderer.handlers().completed({
      kind: "completed",
      result: {
        records: REPAIRS,
        versionsRemoved: 2,
        recordsRemoved: 1,
        versionsKept: 1,
        salvaged: [],
      },
    })
  ));
  assertEquals(renderer.overallStatus, "pass");
  assertStringIncludes(
    done,
    "spec/state: removed version(s) 3; version 2 is latest",
  );
  assertStringIncludes(done, "Removed 2 version(s); 1 record(s)");
  assertStringIncludes(done, "Kept 1 version(s)");

  const absent = stripAnsiCode(
    captureStdout(() =>
      renderer.handlers().completed({
        kind: "completed",
        result: {
          records: [{ ...REPAIRS[1], removed: false }],
          versionsRemoved: 1,
          recordsRemoved: 0,
          versionsKept: 0,
          salvaged: [],
        },
      })
    ),
  );
  assertStringIncludes(
    absent,
    "spec/gone: removed version(s) 1; no readable version is left, so the record reads as absent",
  );
});

Deno.test("createUnreadableVersionsRepairRenderer: json mode records its stage in the one repair document (swamp-club#3955)", () => {
  const report = new DatastoreRepairJsonReport();
  const renderer = createUnreadableVersionsRepairRenderer("json", report);
  const printed = captureStdout(() =>
    renderer.handlers().preview({ kind: "preview", records: REPAIRS })
  );
  assertEquals(printed, "");
  const doc = JSON.parse(captureStdout(() => report.print()));
  assertEquals(doc.unreadableVersions, {
    status: "unreadable_versions_preview",
    records: REPAIRS,
  });

  const notNeeded = new DatastoreRepairJsonReport();
  createUnreadableVersionsRepairRenderer("json", notNeeded).handlers()
    .not_needed({ kind: "not_needed" });
  assertEquals(
    JSON.parse(captureStdout(() => notNeeded.print())).unreadableVersions,
    { status: "unreadable_versions_not_needed" },
  );
});

Deno.test("createUnreadableVersionsRepairRenderer: a preview without salvage counts the raws it would delete and names --salvage; with salvage it lists the copies instead (swamp-club#6228)", () => {
  const previewOf = (record: Partial<UnreadableRecordRepair>) =>
    stripAnsiCode(captureStdout(() =>
      createUnreadableVersionsRepairRenderer(
        "log",
        new DatastoreRepairJsonReport(),
      ).handlers().preview({
        kind: "preview",
        records: [{ ...REPAIRS[0], removeVersions: [3, 2], ...record }],
      })
    ));
  const losing = previewOf({ unsalvagedVersions: [3, 2] });
  assertStringIncludes(losing, "2 of these version(s) still have their raw");
  assertStringIncludes(losing, "Add --salvage");
  const salvaging = previewOf({ salvageVersions: [3] });
  assertStringIncludes(
    salvaging,
    "spec/state: salvage version(s) 3 to .swamp/salvaged-v2-data first; remove version(s) 3, 2",
  );
  assertEquals(salvaging.includes("Add --salvage"), false);
  assertEquals(previewOf({}).includes("--salvage"), false);
});

Deno.test("createUnreadableVersionsRepairRenderer: each salvaged version is reported with where it went, in log and json (swamp-club#6228)", () => {
  const completed = {
    kind: "completed" as const,
    result: {
      records: [{ ...REPAIRS[0], salvageVersions: [3] }],
      versionsRemoved: 1,
      recordsRemoved: 0,
      versionsKept: 0,
      salvaged: [{
        modelType: "@test/spec",
        modelId: "m-1",
        dataName: "state",
        version: 3,
        destination: "/repo/.swamp/salvaged-v2-data/run/state/3",
      }],
    },
  };
  const log = stripAnsiCode(
    captureStdout(() =>
      createUnreadableVersionsRepairRenderer(
        "log",
        new DatastoreRepairJsonReport(),
      ).handlers().completed(completed)
    ),
  );
  assertStringIncludes(
    log,
    "Salvaged @test/spec/m-1/state version 3 to /repo/.swamp/salvaged-v2-data/run/state/3",
  );
  const report = new DatastoreRepairJsonReport();
  createUnreadableVersionsRepairRenderer("json", report).handlers().completed(
    completed,
  );
  assertEquals(
    JSON.parse(captureStdout(() => report.print())).unreadableVersions,
    { status: "unreadable_versions_completed", result: completed.result },
  );
});

Deno.test("createV2IndexDamageRepairRenderer: names it leaves are not called unrepaired when the unreadable versions stage follows, and json is the same either way (swamp-club#6228)", () => {
  const event = {
    kind: "preview" as const,
    repairs: [],
    unrepairable: [
      { modelType: "command/shell", modelId: "m-3", dataName: "result" },
    ],
    cachedOnly: [],
  };
  const printed = (unreadableVersionsFollow: boolean) =>
    stripAnsiCode(captureStdout(() =>
      createV2IndexDamageRepairRenderer(
        "log",
        new DatastoreRepairJsonReport(),
        { unreadableVersionsFollow },
      ).handlers().preview(event)
    ));
  assertStringIncludes(printed(false), "These were not repaired");
  assertEquals(printed(true).includes("not repaired"), false);
  assertStringIncludes(printed(true), "unreadable data versions stage below");
  assertStringIncludes(printed(true), "command/shell/m-3/result");
  const json = (unreadableVersionsFollow: boolean) => {
    const report = new DatastoreRepairJsonReport();
    createV2IndexDamageRepairRenderer("json", report, {
      unreadableVersionsFollow,
    }).handlers().preview(event);
    return captureStdout(() => report.print());
  };
  assertEquals(json(true), json(false));
});

function unpushed(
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

Deno.test("unpushedFilesDetailLines: escapes control characters in paths", () => {
  const lines = unpushedFilesDetailLines(
    unpushed({ unpushed: 1, samplePaths: ["ns/a\u001b[31mred\nb"] }),
  ).join("\n");
  assertStringIncludes(lines, "ns/a\\x1b[31mred\\x0ab");
  assertEquals(lines.includes("\u001b"), false);
});

Deno.test("unpushedFilesDetailLines: a copy a peer deleted is named, and what a wipe does to it", () => {
  const lines = stripAnsiCode(
    unpushedFilesDetailLines(
      unpushed({ peerDeleted: 1, samplePeerDeleted: ["ns/gone"] }),
    ).join("\n"),
  );
  assertStringIncludes(lines, "1 file(s) a peer deleted");
  assertStringIncludes(lines, "wipe removes them");
  assertStringIncludes(lines, "ns/gone");
});

Deno.test("unpushedFilesDetailLines: local versions the remote lacks say what to do with them", () => {
  const lines = stripAnsiCode(
    unpushedFilesDetailLines(
      unpushed({ locallyModified: 1, sampleModified: ["ns/m"] }),
    ).join("\n"),
  );
  assertStringIncludes(lines, "Copy out any you want to keep");
});

Deno.test("createDoctorDatastoresRenderer: log mode keeps the lines of a failed unpushed files check", () => {
  const renderer = createDoctorDatastoresRenderer("log");
  const out = captureStdout(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: {
        ...data(),
        unpushedFilesFinding: {
          unpushed: 0,
          samplePaths: [],
          error: "timed out. Try one of:\n  • more time",
        },
      },
    })
  );
  assertStringIncludes(out, "Try one of:\n  • more time");
});

Deno.test("createUnpushedFilesRepairRenderer: json mode carries the warnings log mode shows", () => {
  const report = new DatastoreRepairJsonReport();
  const renderer = createUnpushedFilesRepairRenderer("json", report);
  renderer.handlers().preview({
    kind: "preview",
    summary: unpushed({ unpushed: 1, samplePaths: ["ns/a"] }),
  });
  assertStringIncludes(
    JSON.parse(captureStdout(() => report.print())).unpushed.warning,
    "restores it for everyone",
  );
  renderer.handlers().completed({
    kind: "completed",
    summary: unpushed({ unpushed: 1, samplePaths: ["ns/data/x"] }),
  });
  assertStringIncludes(
    JSON.parse(captureStdout(() => report.print())).unpushed.advice,
    "repeating the repair does not clear them",
  );
});

Deno.test("createRepairDatastoresRenderer: json mode records a refusal under contamination, with its code", () => {
  const report = new DatastoreRepairJsonReport();
  const renderer = createRepairDatastoresRenderer("json", report);
  const thrown = assertThrows(
    () =>
      renderer.handlers().error({
        kind: "error",
        error: { code: "repair_refused", message: "Refused." },
      }),
    UserError,
    "Refused.",
  );
  assertEquals((thrown as UserError).code, "repair_refused");
  assertEquals(JSON.parse(captureStdout(() => report.print())).contamination, {
    status: "repair_refused",
    message: "Refused.",
  });
});

Deno.test("DatastoreRepairJsonReport: warnings appear only when there are some", () => {
  const report = new DatastoreRepairJsonReport();
  assertEquals(
    "warnings" in JSON.parse(captureStdout(() => report.print())),
    false,
  );
  report.warn("Could not release the lock.");
  assertEquals(JSON.parse(captureStdout(() => report.print())).warnings, [
    "Could not release the lock.",
  ]);
});

Deno.test("createUnpushedFilesRepairRenderer: a run that uploaded warns what the upload may have restored, in both modes", () => {
  const report = new DatastoreRepairJsonReport();
  createUnpushedFilesRepairRenderer("json", report).handlers().completed({
    kind: "completed",
    summary: unpushed({ uploaded: 2 }),
  });
  assertStringIncludes(
    JSON.parse(captureStdout(() => report.print())).unpushed.warning,
    "restores it for everyone",
  );
  const done = stripAnsiCode(
    captureStdout(() =>
      createUnpushedFilesRepairRenderer("log", new DatastoreRepairJsonReport())
        .handlers().completed({
          kind: "completed",
          summary: unpushed({ uploaded: 2 }),
        })
    ),
  );
  assertStringIncludes(done, "restores it for everyone");
});

Deno.test("createUnpushedFilesRepairRenderer: json mode records a failure under unpushed, and throws", () => {
  const report = new DatastoreRepairJsonReport();
  const renderer = createUnpushedFilesRepairRenderer("json", report);
  assertThrows(
    () =>
      renderer.handlers().error({
        kind: "error",
        error: { code: "repair_failed", message: "Checking failed." },
      }),
    UserError,
    "Checking failed.",
  );
  const printed = captureStdout(() => report.print());
  assertEquals(JSON.parse(printed).unpushed, {
    status: "unpushed_failed",
    message: "Checking failed.",
  });
});

Deno.test("createUnpushedFilesRepairRenderer: log mode warns that a preview's list can hold a file a peer deleted", () => {
  const renderer = createUnpushedFilesRepairRenderer(
    "log",
    new DatastoreRepairJsonReport(),
  );
  const preview = stripAnsiCode(
    captureStdout(() =>
      renderer.handlers().preview({
        kind: "preview",
        summary: unpushed({ unpushed: 1, samplePaths: ["ns/a"] }),
      })
    ),
  );
  assertStringIncludes(preview, "uploading it restores it for everyone");
});

Deno.test("createUnpushedFilesRepairRenderer: log mode says what to do with files a repair left, and fails", () => {
  const renderer = createUnpushedFilesRepairRenderer(
    "log",
    new DatastoreRepairJsonReport(),
  );
  const done = stripAnsiCode(captureStdout(() =>
    renderer.handlers().completed({
      kind: "completed",
      summary: unpushed({ unpushed: 1, samplePaths: ["ns/data/x"] }),
    })
  ));
  assertEquals(renderer.overallStatus, "fail");
  assertStringIncludes(done, "repeating the repair does not clear them");
  assertStringIncludes(done, "Copy them out of the datastore cache");
});

Deno.test("createDoctorDatastoresRenderer: log mode escapes the error of a failed unpushed files check", () => {
  const renderer = createDoctorDatastoresRenderer("log");
  const out = captureStdout(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: {
        ...data(),
        unpushedFilesFinding: {
          unpushed: 0,
          samplePaths: [],
          error: "failed\u001b[2J",
        },
      },
    })
  );
  assertStringIncludes(out, "failed\\x1b[2J");
  assertEquals(out.includes("\u001b[2J"), false);
});

Deno.test("createDoctorDatastoresRenderer: an unpushed files finding is an advisory that does not fail", () => {
  for (const mode of ["log", "json"] as const) {
    const renderer = createDoctorDatastoresRenderer(mode);
    const printed = captureStdout(() =>
      renderer.handlers().completed({
        kind: "completed",
        data: {
          datastoreType: "@swamp/s3-datastore",
          isCustom: true,
          healthFindings: [{ check: "health", passed: true, message: "ok" }],
          vaultMismatchFindings: [],
          unpushedFilesFinding: {
            unpushed: 5,
            samplePaths: ["ns/a", "ns/b\u001b"],
          },
        },
      })
    );
    assertEquals(renderer.overallStatus, "pass");
    if (mode === "json") {
      assertEquals(JSON.parse(printed).unpushedFilesFinding.unpushed, 5);
    } else {
      const text = stripAnsiCode(printed);
      assertStringIncludes(text, "5 cache file(s) the remote never received");
      assertStringIncludes(text, "ns/b\\x1b");
      assertStringIncludes(text, "… and 3 more");
      assertStringIncludes(text, "swamp doctor datastores --repair");
    }
  }
});

Deno.test("createDoctorDatastoresRenderer: json mode reports a null unpushed files finding without one", () => {
  const renderer = createDoctorDatastoresRenderer("json");
  const printed = captureStdout(() =>
    renderer.handlers().completed({ kind: "completed", data: data() })
  );
  assertEquals(JSON.parse(printed).unpushedFilesFinding, null);
});

Deno.test("createUnpushedFilesRepairRenderer: json mode records each outcome under unpushed", () => {
  const cases: Array<
    [
      string,
      (r: ReturnType<typeof createUnpushedFilesRepairRenderer>) => void,
      string,
    ]
  > = [
    [
      "unpushed_preview",
      (r) =>
        r.handlers().preview({
          kind: "preview",
          summary: unpushed({ unpushed: 1, samplePaths: ["ns/a"] }),
        }),
      "preview",
    ],
    [
      "unpushed_completed",
      (r) =>
        r.handlers().completed({
          kind: "completed",
          summary: unpushed({ uploaded: 1, locallyModified: 1 }),
        }),
      "pass",
    ],
    [
      "unpushed_incomplete",
      (r) =>
        r.handlers().completed({
          kind: "completed",
          summary: unpushed({ uploaded: 1, unpushed: 1 }),
        }),
      "fail",
    ],
    [
      "unpushed_not_needed",
      (r) => r.handlers().not_needed({ kind: "not_needed" }),
      "pass",
    ],
    [
      "unpushed_not_supported",
      (r) =>
        r.handlers().not_supported({
          kind: "not_supported",
          message: "update it",
        }),
      "not_supported",
    ],
  ];
  for (const [status, drive, overall] of cases) {
    const report = new DatastoreRepairJsonReport();
    const renderer = createUnpushedFilesRepairRenderer("json", report);
    assertEquals(captureStdout(() => drive(renderer)), "");
    assertEquals(renderer.overallStatus, overall);
    assertEquals(
      JSON.parse(captureStdout(() => report.print())).unpushed.status,
      status,
    );
  }
});

Deno.test("createUnpushedFilesRepairRenderer: log mode lists what it uploads and what it leaves", () => {
  const renderer = createUnpushedFilesRepairRenderer(
    "log",
    new DatastoreRepairJsonReport(),
  );
  const preview = stripAnsiCode(
    captureStdout(() =>
      renderer.handlers().preview({
        kind: "preview",
        summary: unpushed({
          unpushed: 2,
          samplePaths: ["ns/a", "ns/b"],
          locallyModified: 1,
          sampleModified: ["ns/m"],
        }),
      })
    ),
  );
  assertStringIncludes(preview, "2 file(s) the remote never received");
  assertStringIncludes(
    preview,
    "1 file(s) changed locally since the last sync",
  );
  assertStringIncludes(preview, "ns/m");
  assertStringIncludes(preview, "Run with -y");

  const done = stripAnsiCode(captureStdout(() =>
    renderer.handlers().completed({
      kind: "completed",
      summary: unpushed({ uploaded: 2 }),
    })
  ));
  assertStringIncludes(done, "Uploaded 2 file(s)");
  assertEquals(renderer.overallStatus, "pass");
});

Deno.test("createUnpushedFilesRepairRenderer: both modes fail with the error's message", () => {
  for (const mode of ["log", "json"] as const) {
    const renderer = createUnpushedFilesRepairRenderer(
      mode,
      new DatastoreRepairJsonReport(),
    );
    let thrown: unknown;
    try {
      renderer.handlers().error({
        kind: "error",
        error: { code: "repair_failed", message: "boom" },
      });
    } catch (error) {
      thrown = error;
    }
    assertEquals(thrown instanceof UserError, true);
    assertEquals(renderer.overallStatus, "fail");
  }
});

const MIXED: MixedKindNamesSummary = {
  mixedNames: 1,
  names: [{
    modelType: "@test/spec",
    modelId: "m-1",
    modelName: "spec",
    dataName: "x",
    versions: [
      { version: 1, kind: "file", specName: "blob" },
      { version: 2, kind: "resource", specName: "meta" },
    ],
  }],
};

Deno.test("createDoctorDatastoresRenderer: names the checks that were not run without failing for them, in both modes (swamp-club#6535)", () => {
  const run = (mode: "log" | "json", checksNotRun?: string[]) => {
    const renderer = createDoctorDatastoresRenderer(mode);
    const out = captureStdout(() =>
      renderer.handlers().completed({
        kind: "completed",
        data: { ...data(), checksNotRun },
      })
    );
    return { out: stripAnsiCode(out), status: renderer.overallStatus };
  };
  const missing = ["unpushed_files", "namespace_contamination"];
  const log = run("log", missing);
  assertStringIncludes(
    log.out,
    "Not checked here: unpushed_files, namespace_contamination.",
  );
  assertEquals(log.status, run("log", []).status);
  for (const complete of [[], undefined]) {
    assertEquals(run("log", complete).out.includes("Not checked"), false);
  }
  assertEquals(JSON.parse(run("json", missing).out).checksNotRun, missing);
  assertEquals(JSON.parse(run("json", []).out).checksNotRun, []);
  assertEquals(JSON.parse(run("json").out).checksNotRun, null);
});

const RENAMED: RenameDamageSummary = {
  damaged: 1,
  findings: [{
    modelType: "@test/spec",
    modelId: "m-1",
    modelName: "spec",
    version: 4,
    oldName: "old",
    currentName: "now",
    copyName: "copy",
    stray: true,
    hidden: true,
    commands: [
      "swamp data delete m-1 old --version 4",
      "swamp data delete m-1 now --version 4",
    ],
  }],
};

Deno.test("renameDamageDetailLines: names where the data is, the copy to check, what the old name reads as, and the commands (swamp-club#6514)", () => {
  const out = stripAnsiCode(renameDamageDetailLines(RENAMED).join("\n"));
  assertStringIncludes(
    out,
    "spec/old: the data is in 'now', which queries leave out",
  );
  assertStringIncludes(out, "'copy' may hold an old version");
  assertStringIncludes(out, "'old' no longer leads to 'copy'");
  assertStringIncludes(out, RENAMED.findings[0].commands.join("\n      "));
});

Deno.test("renameDamageDetailLines: without the marker there is no old name to speak of (swamp-club#6514)", () => {
  const { oldName: _, ...finding } = RENAMED.findings[0];
  const out = stripAnsiCode(
    renameDamageDetailLines({ damaged: 1, findings: [finding] }).join("\n"),
  );
  assertStringIncludes(out, "spec/now: the data is in 'now'");
  assertEquals(out.includes("Once repaired"), false);
});

Deno.test("createDoctorDatastoresRenderer: json mode carries the rename damage finding, null without one (swamp-club#6514)", () => {
  const render = (extra: Partial<DoctorDatastoresData>) => {
    const renderer = createDoctorDatastoresRenderer("json");
    return JSON.parse(captureStdout(() =>
      renderer.handlers().completed({
        kind: "completed",
        data: { ...data(), ...extra },
      })
    ));
  };
  assertEquals(
    render({ renameDamageFinding: RENAMED }).renameDamageFinding,
    RENAMED,
  );
  assertEquals(render({}).renameDamageFinding, null);
});

Deno.test("mixedKindNamesDetailLines: lists each name's versions with kind and spec, and the fix (swamp-club#4302)", () => {
  const out = stripAnsiCode(mixedKindNamesDetailLines(MIXED).join("\n"));
  assertStringIncludes(out, "Data names holding both kinds:");
  assertStringIncludes(out, "spec/x: v1 file 'blob', v2 resource 'meta'");
  assertStringIncludes(out, "swamp data delete");
});

Deno.test("createDoctorDatastoresRenderer: json mode carries the mixed kind names finding, null without one (swamp-club#4302)", () => {
  const render = (extra: Partial<DoctorDatastoresData>) => {
    const renderer = createDoctorDatastoresRenderer("json");
    return JSON.parse(captureStdout(() =>
      renderer.handlers().completed({
        kind: "completed",
        data: { ...data(), ...extra },
      })
    ));
  };
  assertEquals(
    render({ mixedKindNamesFinding: MIXED }).mixedKindNamesFinding,
    MIXED,
  );
  assertEquals(render({}).mixedKindNamesFinding, null);
});

const SURPLUS = [
  {
    typeNormalized: "@williamjtlacroix/es-events",
    dataNames: 12,
    catalogRecords: 19818,
  },
];

Deno.test("createDoctorDatastoresRenderer: log mode lists catalog records with no data on disk", () => {
  const renderer = createDoctorDatastoresRenderer("log");
  const out = stripAnsiCode(captureStdout(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: {
        ...data(),
        catalogCompletenessFinding: {
          diskRecords: 12,
          catalogRecords: 24,
          shortfalls: [],
          surplus: SURPLUS,
        },
      },
    })
  ));
  assertStringIncludes(
    out,
    "Catalog index holds records with no data on disk:",
  );
  assertStringIncludes(
    out,
    "@williamjtlacroix/es-events: 19,818 record(s) of 12 data name(s)",
  );
  assertEquals(out.includes("Catalog index incomplete:"), false);
  assertStringIncludes(out, "swamp doctor datastores --repair");
});

Deno.test("createCatalogIndexRepairRenderer: log mode previews and reports a surplus clear without the foreign-rows notice", () => {
  const renderer = createCatalogIndexRepairRenderer(
    "log",
    new DatastoreRepairJsonReport(),
  );
  const completeness = {
    diskRecords: 12,
    catalogRecords: 24,
    shortfalls: [],
    surplus: SURPLUS,
  };
  const preview = stripAnsiCode(
    captureStdout(() =>
      renderer.handlers().preview({ kind: "preview", completeness })
    ),
  );
  assertEquals(renderer.overallStatus, "preview");
  assertStringIncludes(preview, "Remove catalog records with no data on disk:");
  assertStringIncludes(preview, "19,818 record(s) of 12 data name(s)");
  assertStringIncludes(preview, "rows pulled from other namespaces are kept");
  assertEquals(preview.includes("swamp datastore catalog pull"), false);

  const done = stripAnsiCode(captureStdout(() =>
    renderer.handlers().completed({
      kind: "completed",
      result: {
        mode: "clear",
        shortfalls: [],
        missingRecords: 0,
        surplus: SURPLUS,
        surplusRecords: 19818,
      },
    })
  ));
  assertEquals(renderer.overallStatus, "pass");
  assertStringIncludes(
    done,
    "Removed 19,818 catalog record(s) with no data on disk:",
  );
  assertEquals(done.includes("swamp datastore catalog pull"), false);

  const nothing = stripAnsiCode(
    captureStdout(() =>
      renderer.handlers().completed({
        kind: "completed",
        result: {
          mode: "clear",
          shortfalls: [],
          missingRecords: 0,
          surplus: [],
          surplusRecords: 0,
        },
      })
    ),
  );
  assertStringIncludes(nothing, "Nothing left to remove");
});

Deno.test("createCatalogIndexRepairRenderer: log mode names surplus a rebuild drops along with the foreign-rows notice", () => {
  const renderer = createCatalogIndexRepairRenderer(
    "log",
    new DatastoreRepairJsonReport(),
  );
  const shortfalls = [
    { typeNormalized: "@liywjl/es-events", diskRecords: 12, catalogRecords: 0 },
  ];
  const preview = stripAnsiCode(
    captureStdout(() =>
      renderer.handlers().preview({
        kind: "preview",
        completeness: {
          diskRecords: 12,
          catalogRecords: 0,
          shortfalls,
          surplus: SURPLUS,
        },
      })
    ),
  );
  assertStringIncludes(preview, "Drop 19,818 record(s) with no data on disk");
  assertStringIncludes(preview, "swamp datastore catalog pull");

  const done = stripAnsiCode(captureStdout(() =>
    renderer.handlers().completed({
      kind: "completed",
      result: {
        mode: "rebuild",
        shortfalls,
        missingRecords: 12,
        surplus: SURPLUS,
        surplusRecords: 19818,
      },
    })
  ));
  assertStringIncludes(done, "19,818 record(s) with no data on disk are gone");
  assertStringIncludes(done, "swamp datastore catalog pull");
});

Deno.test("createCatalogIndexRepairRenderer: json mode carries the foreign-rows notice only for a rebuild", () => {
  const completeness = {
    diskRecords: 12,
    catalogRecords: 24,
    shortfalls: [],
    surplus: SURPLUS,
  };
  const previewReport = new DatastoreRepairJsonReport();
  createCatalogIndexRepairRenderer("json", previewReport).handlers().preview({
    kind: "preview",
    completeness,
  });
  assertEquals(
    JSON.parse(captureStdout(() => previewReport.print())).catalog,
    { status: "catalog_preview", completeness },
  );

  const clearResult = {
    mode: "clear" as const,
    shortfalls: [],
    missingRecords: 0,
    surplus: SURPLUS,
    surplusRecords: 19818,
  };
  const clearReport = new DatastoreRepairJsonReport();
  createCatalogIndexRepairRenderer("json", clearReport).handlers().completed({
    kind: "completed",
    result: clearResult,
  });
  assertEquals(
    JSON.parse(captureStdout(() => clearReport.print())).catalog,
    { status: "catalog_completed", result: clearResult },
  );

  const rebuildReport = new DatastoreRepairJsonReport();
  createCatalogIndexRepairRenderer("json", rebuildReport).handlers().completed({
    kind: "completed",
    result: { ...clearResult, mode: "rebuild" },
  });
  assertStringIncludes(
    JSON.parse(captureStdout(() => rebuildReport.print())).catalog
      .foreignRowsNotice,
    "swamp datastore catalog pull",
  );
});

const INDEX_REPAIRS = [
  {
    modelType: "command/shell",
    modelId: "m-1",
    dataName: "result",
    removeVersions: [4, 3],
    latestFrom: 4,
    becomesLatest: 2,
  },
  {
    modelType: "command/shell",
    modelId: "m-2",
    dataName: "result",
    removeVersions: [],
    latestFrom: 2,
    becomesLatest: 3,
  },
];
const NOTHING_READABLE = [
  { modelType: "command/shell", modelId: "m-3", dataName: "result" },
];

Deno.test("createV2IndexDamageRepairRenderer: log mode previews each name, then reports what it removed and moved (swamp-club#5827)", () => {
  const renderer = createV2IndexDamageRepairRenderer(
    "log",
    new DatastoreRepairJsonReport(),
  );
  const preview = stripAnsiCode(
    captureStdout(() =>
      renderer.handlers().preview({
        kind: "preview",
        repairs: INDEX_REPAIRS,
        unrepairable: NOTHING_READABLE,
        cachedOnly: [{ ...NOTHING_READABLE[0], modelId: "m-4", version: 7 }],
      })
    ),
  );
  assertEquals(renderer.overallStatus, "preview");
  assertStringIncludes(
    preview,
    "command/shell/m-1/result: remove unreadable version(s) 4, 3; move latest from version 4 to 2",
  );
  assertStringIncludes(
    preview,
    "command/shell/m-2/result: move latest from version 2 to 3",
  );
  assertStringIncludes(preview, "Stop any swamp serve");
  assertStringIncludes(preview, "Run with -y to proceed.");
  assertStringIncludes(preview, "command/shell/m-3/result");
  assertStringIncludes(preview, "command/shell/m-4/result: version 7");
  assertStringIncludes(preview, "Restore their objects to the bucket");

  const done = stripAnsiCode(captureStdout(() =>
    renderer.handlers().completed({
      kind: "completed",
      result: {
        repairs: INDEX_REPAIRS,
        versionsRemoved: 2,
        salvaged: [],
        markersMoved: 2,
        unrepairable: [],
        cachedOnly: [],
      },
    })
  ));
  assertEquals(renderer.overallStatus, "pass");
  assertStringIncludes(done, "removed unreadable version(s) 4, 3");
  assertStringIncludes(done, "Removed 2 version(s); moved 2 latest marker(s)");
  const failed = stripAnsiCode(captureStdout(() =>
    renderer.handlers().error({
      kind: "error",
      error: { code: "v2_index_damage_repair_refused", message: "serve" },
    })
  ));
  assertEquals(renderer.overallStatus, "fail");
  assertStringIncludes(failed, "v2 index damage repair: serve");
  const skipped = stripAnsiCode(
    captureStdout(() =>
      renderer.handlers().skipped({ kind: "skipped", reason: "update it" })
    ),
  );
  assertStringIncludes(skipped, "v2 index damage not checked: update it");
});

Deno.test("createV2IndexDamageRepairRenderer: json mode records its stage in the one repair document (swamp-club#5827)", () => {
  const report = new DatastoreRepairJsonReport();
  const renderer = createV2IndexDamageRepairRenderer("json", report);
  const printed = captureStdout(() =>
    renderer.handlers().preview({
      kind: "preview",
      repairs: INDEX_REPAIRS,
      unrepairable: NOTHING_READABLE,
      cachedOnly: [{ ...NOTHING_READABLE[0], modelId: "m-4", version: 7 }],
    })
  );
  assertEquals(printed, "");
  assertEquals(JSON.parse(captureStdout(() => report.print())).v2IndexDamage, {
    status: "v2_index_damage_preview",
    repairs: INDEX_REPAIRS,
    unrepairable: NOTHING_READABLE,
    cachedOnly: [{ ...NOTHING_READABLE[0], modelId: "m-4", version: 7 }],
  });
  const notNeeded = new DatastoreRepairJsonReport();
  createV2IndexDamageRepairRenderer("json", notNeeded).handlers().not_needed({
    kind: "not_needed",
  });
  assertEquals(
    JSON.parse(captureStdout(() => notNeeded.print())).v2IndexDamage,
    { status: "v2_index_damage_not_needed" },
  );
  const failed = new DatastoreRepairJsonReport();
  const failing = createV2IndexDamageRepairRenderer("json", failed);
  failing.handlers().error({
    kind: "error",
    error: { code: "v2_index_damage_repair_refused", message: "serve" },
  });
  assertEquals(failing.overallStatus, "fail");
  assertEquals(
    JSON.parse(captureStdout(() => failed.print())).v2IndexDamage,
    {
      status: "v2_index_damage_failed",
      code: "v2_index_damage_repair_refused",
      message: "serve",
    },
  );
});

Deno.test("createV2IndexDamageRepairRenderer: salvage is previewed per name and each salvaged version is reported with where it went, in log and json (swamp-club#5885)", () => {
  const salvaging = {
    modelType: "command/shell",
    modelId: "m-5",
    dataName: "result",
    removeVersions: [1],
    salvageVersions: [{ version: 1, rawSha256: "a".repeat(64) }],
    latestFrom: 2,
    becomesLatest: 2,
  };
  const salvaged = [{
    modelType: "command/shell",
    modelId: "m-5",
    dataName: "result",
    version: 1,
    destination: "/repo/.swamp/salvaged-v2-data/run/command/shell/m-5/result/1",
  }];
  const log = createV2IndexDamageRepairRenderer(
    "log",
    new DatastoreRepairJsonReport(),
  );
  const preview = stripAnsiCode(captureStdout(() =>
    log.handlers().preview({
      kind: "preview",
      repairs: [salvaging],
      unrepairable: [],
      cachedOnly: [],
    })
  ));
  assertStringIncludes(
    preview,
    "command/shell/m-5/result: salvage version(s) 1 to .swamp/salvaged-v2-data first (metadata unknown); remove unreadable version(s) 1",
  );
  const done = stripAnsiCode(captureStdout(() =>
    log.handlers().completed({
      kind: "completed",
      result: {
        repairs: [salvaging],
        versionsRemoved: 1,
        salvaged,
        markersMoved: 0,
        unrepairable: [],
        cachedOnly: [],
      },
    })
  ));
  assertStringIncludes(
    done,
    `Salvaged command/shell/m-5/result version 1 to ${
      salvaged[0].destination
    } (metadata unknown)`,
  );
  const report = new DatastoreRepairJsonReport();
  createV2IndexDamageRepairRenderer("json", report).handlers().completed({
    kind: "completed",
    result: {
      repairs: [salvaging],
      versionsRemoved: 1,
      salvaged,
      markersMoved: 0,
      unrepairable: [],
      cachedOnly: [],
    },
  });
  const recorded = JSON.parse(captureStdout(() => report.print()))
    .v2IndexDamage;
  assertEquals(recorded.status, "v2_index_damage_completed");
  assertEquals(recorded.result.salvaged, salvaged);
  assertEquals(recorded.result.repairs[0].salvageVersions, [
    { version: 1, rawSha256: "a".repeat(64) },
  ]);
});

Deno.test("createV2IndexDamageRepairRenderer: a restore that only the user can do is its own status in json, and lists what to restore in log mode, without the preview's -y prompt (swamp-club#5867)", () => {
  const kept = [{ ...NOTHING_READABLE[0], modelId: "m-4", version: 7 }];
  const report = new DatastoreRepairJsonReport();
  const json = createV2IndexDamageRepairRenderer("json", report);
  json.handlers().restore_needed({
    kind: "restore_needed",
    unrepairable: NOTHING_READABLE,
    cachedOnly: kept,
  });
  assert(json.overallStatus !== "fail");
  assertEquals(JSON.parse(captureStdout(() => report.print())).v2IndexDamage, {
    status: "v2_index_damage_restore_needed",
    repairs: [],
    unrepairable: NOTHING_READABLE,
    cachedOnly: kept,
  });

  const log = createV2IndexDamageRepairRenderer(
    "log",
    new DatastoreRepairJsonReport(),
  );
  const printed = stripAnsiCode(
    captureStdout(() =>
      log.handlers().restore_needed({
        kind: "restore_needed",
        unrepairable: NOTHING_READABLE,
        cachedOnly: kept,
      })
    ),
  );
  assert(log.overallStatus !== "fail");
  assertStringIncludes(printed, "nothing to repair until these are restored");
  assertStringIncludes(printed, "command/shell/m-4/result: version 7");
  assertStringIncludes(printed, "Restore their objects to the bucket");
  assertStringIncludes(printed, "command/shell/m-3/result");
  assert(!printed.includes("Run with -y"), printed);
});
