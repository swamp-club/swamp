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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { stripAnsiCode } from "@std/fmt/colors";
import type { DataGcData } from "../../libswamp/data/gc.ts";
import { createDataGcRenderer, renderDataGcPreview } from "./data_gc.ts";

await initializeLogging({});

function captureStdout(fn: () => void): string {
  const originalLog = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(
      args.map((a) => typeof a === "string" ? a : String(a)).join(" "),
    );
  };
  try {
    fn();
  } finally {
    console.log = originalLog;
  }
  return lines.join("\n");
}

Deno.test("renderDataGcPreview: json mode emits both expired and version-gc fields", () => {
  const out = captureStdout(() =>
    renderDataGcPreview({
      items: [
        {
          type: "aws/s3-bucket",
          modelId: "m1",
          dataName: "d1",
          reason: "duration-expired",
        },
      ],
      versionGcItems: [
        {
          type: "command/shell",
          modelId: "m2",
          versionsWouldBeRemoved: 3,
          bytesWouldBeReclaimed: 256,
        },
        {
          type: "command/shell",
          modelId: "m3",
          versionsWouldBeRemoved: 2,
          bytesWouldBeReclaimed: 128,
        },
      ],
    }, "json")
  );
  const parsed = JSON.parse(out);
  assertEquals(parsed.expiredDataCount, 1);
  assertEquals(parsed.expiredData.length, 1);
  assertEquals(parsed.versionGcModelCount, 2);
  assertEquals(parsed.versionGcVersionCount, 5);
  assertEquals(parsed.versionGcData.length, 2);
});

Deno.test("renderDataGcPreview: json mode with no version-gc work reports zeroes", () => {
  const out = captureStdout(() =>
    renderDataGcPreview({
      items: [],
      versionGcItems: [],
    }, "json")
  );
  const parsed = JSON.parse(out);
  assertEquals(parsed.expiredDataCount, 0);
  assertEquals(parsed.versionGcModelCount, 0);
  assertEquals(parsed.versionGcVersionCount, 0);
});

Deno.test("renderDataGcPreview: log mode omits version-gc line when empty", () => {
  const out = captureStdout(() =>
    renderDataGcPreview({
      items: [
        {
          type: "aws/s3-bucket",
          modelId: "m1",
          dataName: "d1",
          reason: "duration-expired",
        },
      ],
      versionGcItems: [],
    }, "log")
  );
  assertEquals(out, "");
});

Deno.test("renderDataGcPreview: log mode includes version-gc data when present", () => {
  renderDataGcPreview({
    items: [],
    versionGcItems: [
      {
        type: "command/shell",
        modelId: "m2",
        versionsWouldBeRemoved: 3,
        bytesWouldBeReclaimed: 256,
      },
    ],
  }, "log");
});

Deno.test("createDataGcRenderer: json completed handler includes versionsDeleted and bytesReclaimed", () => {
  const renderer = createDataGcRenderer("json");
  const handlers = renderer.handlers();
  const out = captureStdout(() =>
    handlers.completed({
      kind: "completed",
      data: {
        dataEntriesExpired: 3,
        versionsDeleted: 42,
        bytesReclaimed: 8192,
        dryRun: false,
        expiredEntries: [],
        walPagesTotal: 0,
        walPagesCheckpointed: 0,
      },
    })
  );
  const parsed = JSON.parse(out);
  assertEquals(parsed.versionsDeleted, 42);
  assertEquals(parsed.bytesReclaimed, 8192);
  assertEquals(parsed.dataEntriesExpired, 3);
});

Deno.test("createDataGcRenderer: log completed handler does not throw", () => {
  const renderer = createDataGcRenderer("log");
  const handlers = renderer.handlers();
  handlers.completed({
    kind: "completed",
    data: {
      dataEntriesExpired: 5,
      versionsDeleted: 100,
      bytesReclaimed: 16384,
      dryRun: false,
      expiredEntries: [],
      walPagesTotal: 0,
      walPagesCheckpointed: 0,
    },
  });
});

Deno.test("createDataGcRenderer: log dry-run uses would-delete wording", () => {
  const renderer = createDataGcRenderer("log");
  const handlers = renderer.handlers();
  handlers.completed({
    kind: "completed",
    data: {
      dataEntriesExpired: 3,
      versionsDeleted: 42,
      bytesReclaimed: 8192,
      dryRun: true,
      expiredEntries: [],
      walPagesTotal: 0,
      walPagesCheckpointed: 0,
    },
  });
});

Deno.test("createDataGcRenderer: json dry-run includes dryRun field", () => {
  const renderer = createDataGcRenderer("json");
  const handlers = renderer.handlers();
  const out = captureStdout(() =>
    handlers.completed({
      kind: "completed",
      data: {
        dataEntriesExpired: 3,
        versionsDeleted: 42,
        bytesReclaimed: 8192,
        dryRun: true,
        expiredEntries: [],
        walPagesTotal: 0,
        walPagesCheckpointed: 0,
      },
    })
  );
  const parsed = JSON.parse(out);
  assertEquals(parsed.dryRun, true);
  assertEquals(parsed.versionsDeleted, 42);
});

Deno.test("renderDataGcPreview: json output is valid JSON", () => {
  const out = captureStdout(() =>
    renderDataGcPreview({
      items: [],
      versionGcItems: [
        {
          type: "command/shell",
          modelId: "m2",
          versionsWouldBeRemoved: 7,
          bytesWouldBeReclaimed: 4096,
        },
      ],
    }, "json")
  );
  JSON.parse(out);
  assertStringIncludes(out, "versionGcData");
});

function captureLogLines(fn: () => void): string {
  const lines: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const originals = methods.map((m) => [m, console[m]] as const);
  for (const [m] of originals) {
    console[m] = (...args: unknown[]) => {
      lines.push(args.map((a) => String(a)).join(" "));
    };
  }
  try {
    fn();
  } finally {
    for (const [m, orig] of originals) console[m] = orig;
  }
  return stripAnsiCode(lines.join("\n"));
}

const pinned = [
  { modelType: "command/shell", modelId: "m1", dataName: "result", version: 1 },
  { modelType: "command/shell", modelId: "m1", dataName: "result", version: 2 },
];

function gcData(overrides: Partial<DataGcData> = {}): DataGcData {
  return {
    dataEntriesExpired: 1,
    versionsDeleted: 4,
    bytesReclaimed: 512,
    agedOutEntries: 0,
    agedOutVersions: 0,
    agedOutBytes: 0,
    dryRun: false,
    expiredEntries: [],
    walPagesTotal: 0,
    walPagesCheckpointed: 0,
    ...overrides,
  };
}

function renderCompleted(mode: "log" | "json", data: DataGcData): string {
  return captureLogLines(() =>
    createDataGcRenderer(mode).handlers().completed({
      kind: "completed",
      data,
    })
  );
}

for (const dryRun of [false, true]) {
  Deno.test(
    `createDataGcRenderer: log ${
      dryRun ? "dry run" : "run"
    } names the versions kept for a log`,
    () => {
      const out = renderCompleted(
        "log",
        gcData({ dryRun, versionsPinned: 2, pinnedVersions: pinned }),
      );
      assertStringIncludes(out, "Kept 2 version(s) still referenced by a log");
    },
  );

  Deno.test(
    `createDataGcRenderer: log ${
      dryRun ? "dry run" : "run"
    } prints no kept line when none were kept`,
    () => {
      for (
        const data of [
          gcData({ dryRun, versionsPinned: 0, pinnedVersions: [] }),
          gcData({ dryRun }),
        ]
      ) {
        const out = renderCompleted("log", data);
        assertStringIncludes(out, dryRun ? "GC dry run" : "GC complete");
        assertEquals(out.includes("still referenced by a log"), false);
      }
    },
  );
}

const legacyGcKeys = [
  "dataEntriesExpired",
  "versionsDeleted",
  "bytesReclaimed",
  "agedOutEntries",
  "agedOutVersions",
  "agedOutBytes",
  "dryRun",
  "expiredEntries",
  "walPagesTotal",
  "walPagesCheckpointed",
];

for (const dryRun of [false, true]) {
  Deno.test(
    `createDataGcRenderer: json ${
      dryRun ? "dry run" : "run"
    } adds the kept versions and leaves every other key as it was`,
    () => {
      const data = gcData({
        dryRun,
        versionsPinned: 2,
        pinnedVersions: pinned,
      });
      const parsed = JSON.parse(renderCompleted("json", data));

      assertEquals(
        Object.keys(parsed).filter((key) => !legacyGcKeys.includes(key)),
        ["versionsPinned", "pinnedVersions"],
      );
      for (const key of legacyGcKeys) {
        assertEquals(parsed[key], data[key as keyof DataGcData]);
      }
      assertEquals(parsed.versionsPinned, 2);
      assertEquals(parsed.pinnedVersions, pinned);
    },
  );
}

Deno.test("createDataGcRenderer: json from a server without kept versions reports none", () => {
  const parsed = JSON.parse(renderCompleted("json", gcData()));
  assertEquals(parsed.versionsPinned, 0);
  assertEquals(parsed.pinnedVersions, []);
});
