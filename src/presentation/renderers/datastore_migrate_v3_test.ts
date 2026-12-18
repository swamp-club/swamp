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

import { assert, assertEquals, assertThrows } from "@std/assert";
import { configure, reset } from "@logtape/logtape";
import type {
  MigrateV3Data,
  MigrateV3VerifyData,
} from "../../libswamp/datastores/migrate_v3.ts";
import { UserError } from "../../domain/errors.ts";
import { createDatastoreMigrateV3Renderer } from "./datastore_migrate_v3.ts";

function capture(fn: () => void): string {
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    fn();
  } finally {
    console.log = origLog;
  }
  return output.join("\n");
}

interface Logged {
  level: string;
  message: string;
}

async function logged(
  run: (
    handlers: ReturnType<
      ReturnType<typeof createDatastoreMigrateV3Renderer>["handlers"]
    >,
  ) => void,
): Promise<{ stdout: string; messages: Logged[] }> {
  const messages: Logged[] = [];
  await configure({
    reset: true,
    sinks: {
      kept: (record) => {
        messages.push({
          level: record.level,
          message: record.message.map((part) => String(part)).join(""),
        });
      },
    },
    loggers: [
      { category: ["datastore"], sinks: ["kept"], lowestLevel: "info" },
      { category: ["logtape", "meta"], sinks: [], lowestLevel: "fatal" },
    ],
  });
  let stdout: string;
  try {
    const handlers = createDatastoreMigrateV3Renderer("log").handlers();
    stdout = capture(() => run(handlers));
  } finally {
    await reset();
  }
  return { stdout, messages };
}

const COUNTS = { moved: { data_raw: 3 }, excluded: { catalog: 1 } };

const rehearsal = (refusals: string[]): MigrateV3Data => ({
  action: "rehearse",
  runId: "run-1",
  targetPath: "/repo/.swamp-v3",
  counts: COUNTS,
  excluded: [],
  droppedFloors: [],
  emptySetAside: [],
  refusals,
  versions: 3,
  records: 7,
  filesRead: 12,
  bytesRead: 4096,
  walkMs: 1_000,
  buildMs: 2_000,
  verifyMs: 500,
});

const finding = (n: number) => ({
  check: "commit",
  detail: `differs ${n}`,
  path: `data/t/m/a/${n}/raw`,
});

const verification = (
  overrides: Partial<MigrateV3VerifyData>,
): MigrateV3VerifyData => ({
  action: "verify",
  runId: "run-1",
  targetPath: "/repo/.swamp-v3",
  ok: true,
  mismatches: [],
  unlisted: 0,
  notes: [],
  checked: { "v2.versions": 3 },
  durationsMs: { commit: 1_000, v2_enumeration: 500 },
  switchCursor: 42,
  commitsAfterSwitch: 0,
  ...overrides,
});

const CASES: MigrateV3Data[] = [
  rehearsal(["data/t/m/a/1/metadata.yaml: unrecognised"]),
  {
    action: "cutover",
    runId: "run-1",
    targetPath: "/repo/.swamp-v3",
    counts: COUNTS,
    excluded: [],
    versions: 3,
    records: 7,
    changedSinceRehearsal: 1,
    freezeMs: 61_500,
    switchCursor: 4182,
  },
  {
    action: "revert",
    runId: "run-1",
    restored: 15,
    v3SetAside: "/repo/.swamp/migrate-v3/run-1/v3-after-switch",
  },
  verification({
    ok: false,
    mismatches: [finding(1)],
    notes: [{ check: "commit", detail: "written after the switch" }],
    commitsAfterSwitch: 2,
  }),
];

Deno.test("datastoreMigrateV3Renderer json: prints each action's data as it is, and nothing for started", () => {
  for (const data of CASES) {
    const output = capture(() => {
      const handlers = createDatastoreMigrateV3Renderer("json").handlers();
      handlers.started({
        kind: "started",
        action: data.action,
        runId: "run-1",
        v2Root: "/repo/.swamp",
      });
      handlers.completed({ kind: "completed", data });
    });
    assertEquals(JSON.parse(output), data);
  }
});

Deno.test("datastoreMigrateV3Renderer log: a rehearsal names its timings and refusals, and caps the list at 20", async () => {
  const refusals = Array.from(
    { length: 23 },
    (_, i) => `path-${i}: unrecognised`,
  );
  const { stdout, messages } = await logged((handlers) =>
    handlers.completed({ kind: "completed", data: rehearsal(refusals) })
  );
  assertEquals(stdout, "");
  assertEquals(
    messages[0].message,
    "Built and verified 3 data versions and 7 other records in 3.5s (list 1s, build 2s, verify 0.5s)",
  );
  assertEquals(messages[1].message, "Read 12 files, 4096 bytes");
  const cannot = messages.filter((m) => m.message.startsWith("Cannot move: "));
  assertEquals(cannot.length, 20);
  assertEquals(cannot[19].message, "Cannot move: path-19: unrecognised");
  assert(cannot.every((m) => m.level === "warning"));
  assertEquals(messages.at(-2)?.message, "… and 3 more");
  assertEquals(
    messages.at(-1)?.message,
    "Cut-over refuses until these 23 records are resolved",
  );
});

Deno.test("datastoreMigrateV3Renderer log: a clean rehearsal warns about nothing", async () => {
  const { messages } = await logged((handlers) =>
    handlers.completed({ kind: "completed", data: rehearsal([]) })
  );
  assertEquals(messages.filter((m) => m.level !== "info"), []);
});

Deno.test("datastoreMigrateV3Renderer log: cut-over, revert and started say what happened and how to undo it", async () => {
  const { stdout, messages } = await logged((handlers) => {
    handlers.started({
      kind: "started",
      action: "cutover",
      runId: "run-1",
      v2Root: "/repo/.swamp",
      targetPath: "/repo/.swamp-v3",
    });
    handlers.completed({ kind: "completed", data: CASES[1] });
    handlers.completed({ kind: "completed", data: CASES[2] });
  });
  assertEquals(stdout, "");
  assertEquals(messages.map((m) => m.message), [
    "Cutting over migration run-1: v2 at /repo/.swamp to v3 at /repo/.swamp-v3; once the cut-over's checks pass, v2 is frozen until v3 is verified and switched in",
    "Switched to v3 at /repo/.swamp-v3: 3 data versions and 7 other records, 1 changed since the rehearsal",
    "Writes were frozen for 61.5s",
    "v3's commit log was at cursor 4182 at the switch; swamp datastore log --since 4182 lists every commit after it",
    "To switch back: swamp datastore migrate-v3 revert --run run-1",
    "Switched back to v2: 15 paths restored",
    "Records written in the checkout after the switch were set aside in /repo/.swamp/migrate-v3/run-1/v3-after-switch",
  ]);
});

Deno.test("datastoreMigrateV3Renderer log: a filesystem revert warns with each commit and control plane key it leaves in v3, the folded count and the file", async () => {
  const commit = (cursor: number) => ({
    cursor,
    at: "2026-12-17T10:00:00.000Z",
    principal: "user:alice",
    host: "mac-1",
    namespace: "",
    kind: "model" as const,
    effect: "runtime" as const,
    subject: "@swamp/aws-ec2 6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
    ops: 2,
    keys: [],
  });
  const { messages } = await logged((handlers) =>
    handlers.completed({
      kind: "completed",
      data: {
        action: "revert",
        runId: "run-1",
        restored: 15,
        commitsAfterSwitch: 23,
        leftInV3: {
          file: "/repo/.swamp/migrate-v3/run-1/left-in-v3.json",
          commits: 21,
          folded: 2,
          controlPlaneKeys: 1,
          firstCommits: Array.from({ length: 20 }, (_, i) => commit(4183 + i)),
          firstControlPlaneKeys: ["_control/schedule-pauses/nightly"],
        },
      },
    })
  );
  const texts = messages.map((m) => m.message);
  assertEquals(
    texts.filter((t) => t.startsWith("Left in v3: commit")).length,
    20,
  );
  assertEquals(
    texts.includes(
      "Left in v3: commit 4183 at 2026-12-17T10:00:00.000Z, @swamp/aws-ec2 6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b by user:alice",
    ),
    true,
  );
  assertEquals(texts.includes("… and 1 more commit"), true);
  assertEquals(
    texts.includes(
      "2 commits after the switch were already compacted in v3 and cannot be listed one by one",
    ),
    true,
  );
  assertEquals(
    texts.includes(
      "Left in v3: control plane key _control/schedule-pauses/nightly, changed after the switch",
    ),
    true,
  );
  assertEquals(
    texts.at(-1),
    "The full list is in /repo/.swamp/migrate-v3/run-1/left-in-v3.json",
  );
});

Deno.test("datastoreMigrateV3Renderer log: a revert whose list failed, or whose control plane was not checked, says so", async () => {
  const { messages } = await logged((handlers) => {
    handlers.completed({
      kind: "completed",
      data: {
        action: "revert",
        runId: "run-1",
        restored: 15,
        commitsAfterSwitch: 2,
        leftInV3Unlisted: "corrupt commit",
      },
    });
    handlers.completed({
      kind: "completed",
      data: {
        action: "revert",
        runId: "run-1",
        restored: 15,
        leftInV3: {
          file: "/repo/.swamp/migrate-v3/run-1/left-in-v3.json",
          commits: 0,
          folded: 0,
          controlPlaneKeys: 0,
          controlPlaneUnchecked: true,
          firstCommits: [],
          firstControlPlaneKeys: [],
        },
      },
    });
  });
  const texts = messages.map((m) => m.message);
  assertEquals(
    texts.includes(
      "What stays in v3 could not be listed, so the revert went ahead without the list; v3's commits are still in the v3 directory: corrupt commit",
    ),
    true,
  );
  assertEquals(
    texts.includes(
      "Control plane keys v3 changed were not checked: nothing was left to compare them with",
    ),
    true,
  );
});

Deno.test("datastoreMigrateV3Renderer log: one more commit, one compacted commit and one more key read in the singular", async () => {
  const commit = (cursor: number) => ({
    cursor,
    at: "2026-12-17T10:00:00.000Z",
    host: "mac-1",
    namespace: "",
    kind: "model" as const,
    effect: "runtime" as const,
    subject: "aws/ec2 6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
    ops: 1,
    keys: [],
  });
  const { messages } = await logged((handlers) =>
    handlers.completed({
      kind: "completed",
      data: {
        action: "revert",
        runId: "run-1",
        restored: 1,
        leftInV3: {
          file: "/repo/.swamp/migrate-v3/run-1/left-in-v3.json",
          commits: 21,
          folded: 1,
          controlPlaneKeys: 21,
          firstCommits: Array.from({ length: 20 }, (_, i) => commit(i + 1)),
          firstControlPlaneKeys: Array.from(
            { length: 20 },
            (_, i) => `_control/fire-records/${i}`,
          ),
        },
      },
    })
  );
  const texts = messages.map((m) => m.message);
  for (
    const line of [
      "… and 1 more commit",
      "1 commit after the switch was already compacted in v3 and cannot be listed",
      "… and 1 more control plane key",
    ]
  ) {
    assertEquals(texts.includes(line), true, line);
  }
});

Deno.test("datastoreMigrateV3Renderer log: a revert that leaves nothing in v3 names no file", async () => {
  const { messages } = await logged((handlers) =>
    handlers.completed({
      kind: "completed",
      data: {
        action: "revert",
        runId: "run-1",
        restored: 15,
        commitsAfterSwitch: 0,
        leftInV3: {
          file: "/repo/.swamp/migrate-v3/run-1/left-in-v3.json",
          commits: 0,
          folded: 0,
          controlPlaneKeys: 0,
          firstCommits: [],
          firstControlPlaneKeys: [],
        },
      },
    })
  );
  assertEquals(messages.map((m) => m.message), [
    "Switched back to v2: 15 paths restored",
  ]);
});

Deno.test("datastoreMigrateV3Renderer log: a clean verify says so with its total time, and notes are counted", async () => {
  const { messages } = await logged((handlers) =>
    handlers.completed({
      kind: "completed",
      data: verification({
        notes: [{ check: "commit", detail: "written after the switch" }],
        commitsAfterSwitch: 2,
      }),
    })
  );
  assertEquals(messages.map((m) => m.message), [
    "1 differences come from 2 commits made after the switch",
    "v3 at /repo/.swamp-v3 holds everything v2 held at the freeze; verified in 1.5s",
  ]);
  assert(messages.every((m) => m.level === "info"));
});

Deno.test("datastoreMigrateV3Renderer log: a failed verify lists 20 mismatches, counts the rest with the unlisted, and claims nothing", async () => {
  const { messages } = await logged((handlers) =>
    handlers.completed({
      kind: "completed",
      data: verification({
        ok: false,
        mismatches: Array.from({ length: 22 }, (_, i) => finding(i)),
        unlisted: 5,
        switchCursor: undefined,
      }),
    })
  );
  const errors = messages.filter((m) => m.level === "error");
  assertEquals(errors.length, 21);
  assertEquals(errors[0].message, "commit: differs 0 data/t/m/a/0/raw");
  assertEquals(errors[20].message, "… and 7 more mismatches");
  assert(
    messages.some((m) =>
      m.level === "warning" && m.message.includes("recorded no switch point")
    ),
  );
  assert(!messages.some((m) => m.message.includes("holds everything")));
});

Deno.test("datastoreMigrateV3Renderer log: a cut-over refused before its freeze never says v2 is frozen", async () => {
  const { messages } = await logged((handlers) => {
    handlers.started({
      kind: "started",
      action: "cutover",
      runId: "run-1",
      v2Root: "/repo/.swamp",
      targetPath: "/repo/.swamp-v3",
    });
    assertThrows(
      () =>
        handlers.error({
          kind: "error",
          error: {
            code: "migration_refused",
            message:
              "Migration run run-1's last rehearsal was refused; fix what it reported and run rehearse again. Nothing was changed.",
          },
        }),
      UserError,
      "Nothing was changed",
    );
  });
  assertEquals(messages.map((m) => m.message), [
    "Cutting over migration run-1: v2 at /repo/.swamp to v3 at /repo/.swamp-v3; once the cut-over's checks pass, v2 is frozen until v3 is verified and switched in",
  ]);
  assert(!messages.some((m) => /v2 at \S+ is frozen/.test(m.message)));
});

Deno.test("datastoreMigrateV3Renderer: an error event is a user error in both modes", () => {
  for (const mode of ["log", "json"] as const) {
    assertThrows(
      () =>
        createDatastoreMigrateV3Renderer(mode).handlers().error({
          kind: "error",
          error: { code: "migration_refused", message: "refused" },
        }),
      UserError,
      "refused",
    );
  }
});

Deno.test("datastoreMigrateV3Renderer log: what is left behind is counted by reason, data not moved is a warning with its paths, and local files are only counted", async () => {
  const pending = Array.from({ length: 22 }, (_, i) => ({
    reason: "pending_version",
    path: `data/t/m/a/${i}/raw`,
  }));
  const data = {
    ...rehearsal([]),
    excluded: [
      ...pending,
      { reason: "version_floor", path: "data/t/m/a..version-floor" },
      { reason: "always_local", path: ".DS_Store" },
      { reason: "catalog", path: "data/_catalog.db" },
    ],
  } as MigrateV3Data;
  const { messages } = await logged((handlers) =>
    handlers.completed({ kind: "completed", data })
  );
  const warnings = messages.filter((m) => m.level === "warning");
  assertEquals(
    warnings[0].message,
    "22 files of data versions v2 had not finished writing are not moved",
  );
  assertEquals(warnings[1].message, "  data/t/m/a/0/raw");
  assertEquals(warnings.length, 1 + 20 + 1);
  assertEquals(warnings.at(-1)?.message, "  … and 2 more");
  const infos = messages.filter((m) => m.level === "info").map((m) =>
    m.message
  );
  assert(
    infos.includes(
      "1 version floors are carried as v3 high-water marks, not as files",
    ),
  );
  assert(infos.includes("  data/t/m/a..version-floor"));
  assert(infos.includes("1 files that always stay local are not moved"));
  assert(!infos.includes("  .DS_Store"));
  assert(!infos.includes("  data/_catalog.db"));
});

Deno.test("datastoreMigrateV3Renderer log: v2 damage is warned per kind, unlisted orphans say not checked, and none says nothing (swamp-club#5566)", async () => {
  const withDamage = (damage: MigrateV3Data & { action: "rehearse" }) =>
    logged((handlers) =>
      handlers.completed({ kind: "completed", data: damage })
    );
  const base = rehearsal([]) as MigrateV3Data & { action: "rehearse" };
  const damaged = await withDamage({
    ...base,
    damage: {
      backwardsLatest: [
        { type: "a/b", modelId: "m1", name: "vpc", latest: 1, greatest: 3 },
      ],
      orphans: {
        checked: true,
        groups: [{ prefix: "data", count: 2, bytes: 15 }],
      },
      indexDisagreements: ["data/x/raw"],
    },
  });
  const warned = damaged.messages.filter((m) => m.level === "warning")
    .map((m) => m.message);
  assertEquals(warned, [
    "1 names in v2 read an older version than their newest; v3 keeps what v2 reads",
    "  a/b/m1/vpc: latest 1, newest 3",
    "2 objects the v2 index does not list are left in v2, not migrated",
    "  data: 2 objects, 15 bytes",
    "1 objects differ from their index sha256; the objects' bytes were migrated, as v2 serves them",
    "  data/x/raw",
  ]);
  assert(damaged.messages.some((m) => m.message.includes("damage.json")));
  const unchecked = await withDamage({
    ...base,
    damage: {
      backwardsLatest: [],
      orphans: { checked: false, groups: [] },
      indexDisagreements: [],
    },
  });
  assertEquals(
    unchecked.messages.filter((m) => m.level === "warning").map((m) =>
      m.message
    ),
    [
      "Objects the v2 index does not list were not checked: this datastore extension does not list them",
    ],
  );
  const clean = await withDamage({
    ...base,
    damage: {
      backwardsLatest: [],
      orphans: { checked: true, groups: [] },
      indexDisagreements: [],
    },
  });
  assertEquals(clean.messages.filter((m) => m.level !== "info"), []);
  assert(!clean.messages.some((m) => m.message.includes("damage.json")));
});
