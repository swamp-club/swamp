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
import { basename, dirname, fromFileUrl, join, toFileUrl } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import fc from "fast-check";
import {
  allocateShardDirs,
  attachRamDisk,
  assertRunsEachOnce,
  claimMountDir,
  combinedExitCode,
  DEFAULT_WEIGHT_SECONDS,
  detachStaleRamDisks,
  discoverTestFiles,
  failureBlocks,
  groupedFailureHelp,
  groupIndex,
  hasMemoryForTemp,
  HEAVY_SECONDS,
  innerRunCommand,
  ISOLATED_FILES,
  isTestFile,
  MEMORY_TEMP_BYTES,
  parseCliArgs,
  parseResultLine,
  parseTestDepsTask,
  parseTestTask,
  OWN_PROCESS_FILES,
  shardLeftovers,
  partition,
  planWork,
  reconfiguresLogging,
  runQueue,
  SLOW_SHARD_SECONDS,
  slowShardWarnings,
  type TempCommand,
  testConfigFrom,
  tmpfsArgs,
  WEIGHTS_FILE,
  weightsFromLines,
  writeEntryModules,
} from "./test_shards.ts";

const ROOT = join(dirname(fromFileUrl(import.meta.url)), "..");

Deno.test("isTestFile: matches the names deno test runs", () => {
  for (const name of ["a_test.ts", "b.test.tsx", "test.ts", "c_test.mjs"]) {
    assertEquals(isTestFile(name), true, name);
  }
  for (const name of ["atest.ts", "test_helpers.ts", "a_test.json", "x.ts"]) {
    assertEquals(isTestFile(name), false, name);
  }
});

Deno.test("discoverTestFiles: applies include and exclude and skips .git and node_modules", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-shards-test-" });
  try {
    const files = [
      "a_test.ts",
      "src/b.test.tsx",
      "src/test.ts",
      "src/helper.ts",
      "node_modules/pkg/x_test.ts",
      ".git/y_test.ts",
      "design/z_test.ts",
      "design2/w_test.ts",
    ];
    for (const file of files) {
      await Deno.mkdir(join(dir, dirname(file)), { recursive: true });
      await Deno.writeTextFile(join(dir, file), "");
    }
    const found = await discoverTestFiles(
      dir,
      testConfigFrom({ test: { include: ["./"] }, exclude: ["design/"] }),
    );
    assertEquals(found, [
      "a_test.ts",
      "design2/w_test.ts",
      "src/b.test.tsx",
      "src/test.ts",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("discoverTestFiles: the repo's own configuration finds this file and nothing excluded", async () => {
  const denoJson = JSON.parse(await Deno.readTextFile(join(ROOT, "deno.json")));
  const config = testConfigFrom(denoJson);
  const found = await discoverTestFiles(ROOT, config);
  assertEquals(found.includes("scripts/test_shards_test.ts"), true);
  assertEquals(
    found.filter((f) => config.exclude.some((e) => f.startsWith(`${e}/`))),
    [],
  );
});

Deno.test("partition: every file lands in exactly one shard, the heaviest first", () => {
  const files = Array.from({ length: 300 }, (_, i) => `f${i}_test.ts`);
  files.push("big_test.ts");
  const weights = { "big_test.ts": 200, "f1_test.ts": 50 };
  const shards = partition(files, weights, 4);

  assertEquals(shards.length, 4);
  assertEquals(shards.flat().sort(), [...files].sort());
  assertEquals(shards[0][0], "big_test.ts");
  assertEquals(shards[1][0], "f1_test.ts");
  assertEquals(shards[0], ["big_test.ts"]);
  assertEquals(partition(files, weights, 4), shards);
});

Deno.test("partition: unlisted files share the default weight", () => {
  const shards = partition(["a_test.ts", "b_test.ts", "c_test.ts"], {}, 3);
  assertEquals(shards, [["a_test.ts"], ["b_test.ts"], ["c_test.ts"]]);
  assertEquals(DEFAULT_WEIGHT_SECONDS > 0, true);
});

const PLAN = {
  cores: 64,
  ownProcess: ["alone_test.ts"],
  exclude: ["design"],
  isolated: ["fresh_test.ts"],
  group: false,
};

const itemsOf = (...args: Parameters<typeof planWork>) =>
  planWork(...args).flatMap((lane) => lane.items);

const FILE_NAMES = fc.uniqueArray(
  fc.stringMatching(/^[a-z]{1,8}(\/[a-z]{1,8})?$/).map((n) => `${n}_test.ts`),
  { maxLength: 200 },
);

Deno.test("planWork: groups only files that are neither weighed, isolated nor own-process, and nothing when grouping is off", () => {
  const small = Array.from({ length: 40 }, (_, i) => `f${i}_test.ts`);
  const files = [...small, "alone_test.ts", "fresh_test.ts", "medium_test.ts"];
  const weights = { "medium_test.ts": 2 };
  const items = itemsOf(files, weights, { ...PLAN, group: true });
  const grouped = items.flatMap((item) => item.groups?.flat() ?? []);
  assertEquals(grouped.sort(), small.sort());
  assertEquals(items.flatMap((item) => item.files!).sort(), files.sort());
  const separate = itemsOf(files, weights, PLAN);
  assertEquals(separate.every((item) => item.groups === undefined), true);
});

Deno.test("planWork: adding a small file changes only the group it joins", () => {
  const groupsOf = (files: string[]) =>
    itemsOf(files, {}, { ...PLAN, group: true })
      .flatMap((item) => item.groups ?? []).map((group) => group.join());
  fc.assert(fc.property(FILE_NAMES, (files) => {
    const before = new Set(groupsOf(files));
    const after = groupsOf([...files, "one/more_test.ts"]);
    assertEquals(after.filter((group) => !before.has(group)).length, 1);
  }));
});

Deno.test("writeEntryModules: each module loads exactly its group's files, one after the other", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-shards-test-" });
  try {
    const [entry] = await writeEntryModules(dir, dir, [["a b_test.ts", "c_test.ts"]]);
    assertEquals(isTestFile(basename(entry)), true);
    const lines = (await Deno.readTextFile(entry)).split(/(?<=\n)/);
    assertEquals(lines.slice(-2), [
      `await import("${toFileUrl(join(dir, "a b_test.ts")).href}");\n`,
      `await import("${toFileUrl(join(dir, "c_test.ts")).href}");\n`,
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("reconfiguresLogging: true for a file that configures or resets LogTape, itself or through a helper, and not for one that only logs", () => {
  for (
    const source of [
      'import { configure, reset } from "@logtape/logtape";',
      'import {\n  getLogger,\n  resetSync,\n} from "@logtape/logtape";',
      "await initializeLogging({ _reset: true });",
      'import { captureLogs } from "./remote_secrets_baseline_harness.ts";',
    ]
  ) assertEquals(reconfiguresLogging(source), true, source);
  for (
    const source of [
      'import { getLogger, type LogRecord } from "@logtape/logtape";\nreset();',
      "await initializeLogging({});",
    ]
  ) assertEquals(reconfiguresLogging(source), false, source);
});

Deno.test("groupedFailureHelp: names the files to run alone, and the files of a group that did not load", () => {
  const group = ["src/a_test.ts", "src/b_test.ts"];
  const lines = [
    " ERRORS ",
    "x => ./src/not_listed_test.ts:1:1",
    " FAILURES ",
    "a: one => two => ./src/a_test.ts:3:6",
    "b => ./src/fixtures.ts:3:6",
    `./../t/g${groupIndex(group[0])}_test.js (uncaught error)`,
    "FAILED | 1 passed | 2 failed (1s)",
  ];
  const help = groupedFailureHelp({ groups: [group], lines });
  assertEquals(help[0].endsWith("was loading: src/a_test.ts src/b_test.ts"), true);
  assertEquals(help.slice(2), ["  deno run test src/a_test.ts"]);
  assertEquals(groupedFailureHelp({ lines }), []);
});

Deno.test("planWork: a heavy or own-process file runs alone, every other file in one shared process", () => {
  const files = Array.from({ length: 40 }, (_, i) => `f${i}_test.ts`);
  files.push("alone_test.ts", "heavy_test.ts", "medium_test.ts");
  const weights = { "heavy_test.ts": HEAVY_SECONDS, "medium_test.ts": 9.9 };
  const items = itemsOf(files, weights, PLAN);
  const alone = items.filter((item) => item.label === item.files![0])
    .flatMap((item) => item.files!);
  assertEquals(alone.sort(), ["alone_test.ts", "heavy_test.ts"]);
  assertEquals(items.flatMap((item) => item.files!).sort(), [...files].sort());
  for (const lane of planWork(files, weights, PLAN)) {
    const seconds = lane.items.map((item) => item.seconds);
    assertEquals(seconds, seconds.toSorted((a, b) => b - a));
  }
});

Deno.test("planWork: one shard, or too few cores for a queue, runs from the config with no file list, ignoring the own-process file and every configured exclude", () => {
  const files = Array.from({ length: 3000 }, (_, i) => `dir/f${i}_test.ts`);
  files.push("alone_test.ts");
  const exclude = ["design", "", "x/y_test.ts"];
  for (const options of [{ cores: 64, shards: 1 }, { cores: 3 }]) {
    const items = itemsOf(files, {}, { ...PLAN, ...options, exclude });
    assertEquals(items.map(({ files, flags }) => ({ files, flags })), [
      { files: undefined, flags: ["--ignore=design,x/y_test.ts,alone_test.ts"] },
      { files: ["alone_test.ts"], flags: [] },
    ]);
  }
  // nothing to set apart: the plain run, exactly as without own-process files
  const plain = itemsOf(files, {}, { ...PLAN, shards: 1, ownProcess: [] });
  assertEquals(plain.map((i) => [i.files, i.flags]), [[undefined, []]]);
});

Deno.test("planWork: never makes an item with an empty file list, which would run every test", () => {
  for (const shards of [undefined, 1]) {
    const only = itemsOf(["alone_test.ts"], {}, { ...PLAN, shards });
    assertEquals(only.map((i) => i.files), [["alone_test.ts"]]);
    assertEquals(planWork([], {}, { ...PLAN, shards }), []);
  }
});

Deno.test("planWork: slow files and shared processes have a limit each, --shards bounds them together, and DENO_JOBS sets the files at once in a shared one", () => {
  const files = Array.from({ length: 4000 }, (_, i) => `f${i}_test.ts`);
  const weights = Object.fromEntries(files.slice(0, 60).map((f) => [f, 20]));
  const limits = (options: Partial<typeof PLAN> & { shards?: number }) =>
    planWork(files, weights, { ...PLAN, group: true, ...options })
      .map((lane) => lane.atOnce);
  assertEquals(limits({}), [16, 2]);
  assertEquals(limits({ cores: 10 }), [10, 1]);
  assertEquals(limits({ shards: 2 }), [1, 1]);
  assertEquals(limits({ shards: 12 }), [11, 1]);
  assertEquals(limits({ shards: 99 }), [16, 2]);
  const jobs = (denoJobs: string) =>
    new Set(itemsOf(files, {}, { ...PLAN, denoJobs }).map((i) => i.jobs));
  assertEquals(jobs("6"), new Set([6]));
  assertEquals(jobs("nope"), new Set([8]));
});

Deno.test("planWork: random file lists and weights run each file exactly once", () => {
  fc.assert(fc.property(
    FILE_NAMES,
    fc.array(fc.double({ min: 0, max: 300, noNaN: true }), { maxLength: 200 }),
    fc.integer({ min: 4, max: 128 }),
    fc.boolean(),
    (files, seconds, cores, group) => {
      const weights = Object.fromEntries(
        seconds.slice(0, files.length).map((s, i) => [files[i], s]),
      );
      const items = itemsOf(files, weights, { ...PLAN, cores, group });
      assertEquals(items.flatMap((i) => i.files!).sort(), files.toSorted());
      assertEquals(items.every((i) => i.files!.length > 0), true);
    },
  ));
});

Deno.test("assertRunsEachOnce: refuses a plan that drops, repeats or adds a file", () => {
  const files = ["a_test.ts", "b_test.ts"];
  assertRunsEachOnce(files, ["b_test.ts", "a_test.ts"]);
  for (
    const planned of [["a_test.ts"], [...files, "b_test.ts"], [...files, "c_test.ts"]]
  ) {
    assertThrows(() => assertRunsEachOnce(files, planned), Error, "first difference");
  }
});

Deno.test("runQueue: starts items in order, one per slot, and reuses a freed slot", async () => {
  const started: [number, string][] = [];
  const gates = [0, 1, 2, 3].map(() => Promise.withResolvers<void>());
  const done = runQueue([0, 1, 2, 3], ["a", "b"], async (id, slot) => {
    started.push([id, slot]);
    await gates[id].promise;
    return id;
  });
  assertEquals(started, [[0, "a"], [1, "b"]]);
  gates[1].resolve();
  await waitFor(() => started.length === 3, "one more item to start");
  assertEquals(started[2], [2, "b"]);
  for (const gate of gates) gate.resolve();
  assertEquals((await done).sort(), [0, 1, 2, 3]);
});

Deno.test("runQueue: starts nothing more once stopped, and fails when an item throws", async () => {
  let stopped = false;
  const ran = await runQueue([1, 2, 3], ["a"], (id) => {
    stopped = true;
    return Promise.resolve(id);
  }, () => stopped);
  assertEquals(ran, [1]);
  await assertRejects(
    () => runQueue([1], ["a"], () => Promise.reject(new Error("boom"))),
    Error,
    "boom",
  );
});

Deno.test("OWN_PROCESS_FILES and ISOLATED_FILES: name only test files that exist", async () => {
  assertEquals(OWN_PROCESS_FILES.length > 0, true);
  const files = await discoverTestFiles(ROOT, testConfigFrom(
    JSON.parse(await Deno.readTextFile(join(ROOT, "deno.json"))),
  ));
  for (const file of [...OWN_PROCESS_FILES, ...ISOLATED_FILES]) {
    assertEquals(files.includes(file), true, file);
  }
});

Deno.test("parseTestTask: shards run with exactly the test task's flags and environment", async () => {
  const denoJson = JSON.parse(await Deno.readTextFile(join(ROOT, "deno.json")));
  const task = parseTestTask(denoJson);
  assertEquals(task.env, { SWAMP_NO_TELEMETRY: "1" });
  assertEquals(task.flags.includes("--parallel"), true);
  assertEquals(
    `SWAMP_NO_TELEMETRY=1 deno test ${task.flags.join(" ")}`,
    denoJson.tasks.test,
  );
});

Deno.test("parseTestTask: a test task that is not deno test is refused", () => {
  assertThrows(
    () => parseTestTask({ tasks: { test: "npm test" } }),
    Error,
    "does not run deno test",
  );
  assertThrows(() => parseTestTask({ tasks: {} }), Error, "no test task");
});

Deno.test("parseTestDepsTask: the install runs with exactly the test-deps task's flags", async () => {
  const denoJson = JSON.parse(await Deno.readTextFile(join(ROOT, "deno.json")));
  const args = parseTestDepsTask(denoJson);
  assertEquals(args[0], "install");
  assertEquals(args.includes("--frozen"), true);
  assertEquals(`deno ${args.join(" ")}`, denoJson.tasks["test-deps"]);
});

Deno.test("parseTestDepsTask: a test-deps task that is not deno install is refused", () => {
  assertThrows(
    () => parseTestDepsTask({ tasks: { "test-deps": "npm ci" } }),
    Error,
    "does not run deno install",
  );
  assertThrows(() => parseTestDepsTask({ tasks: {} }), Error, "no test-deps task");
});

Deno.test("parseResultLine: reads passed, failed and ignored, with or without colour", () => {
  assertEquals(
    parseResultLine("ok | 4150 passed (218 steps) | 0 failed | 1 ignored (1m19s)"),
    {
      passed: 4150,
      failed: 0,
      ignored: 1,
      line: "ok | 4150 passed (218 steps) | 0 failed | 1 ignored (1m19s)",
    },
  );
  assertEquals(
    parseResultLine(
      "\x1b[0m\x1b[31mFAILED\x1b[0m | 4879 passed (50 steps) | \x1b[0m\x1b[31m11 failed\x1b[0m | 2 ignored (12m50s)",
    )?.failed,
    11,
  );
  assertEquals(
    parseResultLine(
      "ok | 4833 passed (86 steps) | 0 failed | 1 ignored (1 step) (1m13s)",
    )?.ignored,
    1,
  );
  assertEquals(parseResultLine("ok | 12 passed | 0 failed (3s)")?.ignored, 0);
  assertEquals(parseResultLine("./a_test.ts => x ... ok (1ms)"), undefined);
});

Deno.test("failureBlocks: keeps the ERRORS and FAILURES sections up to the result line", () => {
  const lines = [
    "./a_test.ts => one ... ok (1ms)",
    " ERRORS ",
    "",
    "./b_test.ts => two => ./b_test.ts:3:6",
    "error: boom",
    " FAILURES ",
    "./b_test.ts => two => ./b_test.ts:3:6",
    "FAILED | 1 passed | 1 failed (1s)",
    "error: Test failed",
  ];
  assertEquals(failureBlocks(lines), lines.slice(1, 7));
  assertEquals(failureBlocks(lines.slice(0, 1)), []);
});

Deno.test("weightsFromLines: sums each file's test time and keeps the slow files", () => {
  const weights = weightsFromLines([
    "./integration/slow_test.ts => a ... ok (2s)",
    "./integration/slow_test.ts => b ... FAILED (1m1s)",
    "./integration/slow_test.ts => c ... ok (500ms)",
    "\x1b[0m./src/quick_test.ts => d ... ok (900ms)",
    "./src/quick_test.ts => e ... ignored (0ms)",
    "    step ... ok (5s)",
    "ok | 5 passed | 0 failed (1m)",
  ]);
  assertEquals(weights, { "integration/slow_test.ts": 63.5 });
});

Deno.test("weightsFromLines: the checked-in weights name only files that exist", async () => {
  const recorded = JSON.parse(
    await Deno.readTextFile(join(ROOT, WEIGHTS_FILE)),
  ).secondsByFile as Record<string, number>;
  const missing: string[] = [];
  for (const file of Object.keys(recorded)) {
    const exists = await Deno.stat(join(ROOT, file)).then(() => true, () => false);
    if (!exists) missing.push(file);
  }
  assertEquals(Object.keys(recorded).length > 0, true);
  assertEquals(missing, []);
});

Deno.test("combinedExitCode: fails when any shard fails, is killed or leaves temp entries", () => {
  const ok = { code: 0, signal: null, leftovers: [] };
  assertEquals(combinedExitCode([ok, ok]), 0);
  assertEquals(combinedExitCode([ok, { ...ok, code: 1 }]), 1);
  assertEquals(combinedExitCode([ok, { ...ok, signal: "SIGKILL" }]), 1);
  assertEquals(combinedExitCode([{ ...ok, leftovers: ["/t/0/x"] }]), 1);
});

Deno.test("parseCliArgs: passes deno test flags through and refuses file arguments", () => {
  assertEquals(parseCliArgs(["--no-check", "--repeats", "3"]), {
    recordWeights: false,
    passThrough: ["--no-check", "--repeats", "3"],
  });
  assertEquals(parseCliArgs(["--shards", "2", "--record-weights"]), {
    shards: 2,
    recordWeights: true,
    passThrough: [],
  });
  assertEquals(parseCliArgs(["--shards=3"]).shards, 3);
  assertThrows(() => parseCliArgs(["--shards", "0"]), Error, "at least 1");
  assertThrows(
    () => parseCliArgs(["src/a_test.ts"]),
    Error,
    "deno run test src/a_test.ts",
  );
});

Deno.test("shardLeftovers: an empty helper temp dir is not a leftover; a non-empty one, another swamp-helper name and anything else are", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "swamp-shards-test-" });
  try {
    assertEquals(await shardLeftovers(tmp), []);
    await Deno.mkdir(join(tmp, "swamp-helper-1000"));
    assertEquals(await shardLeftovers(tmp), []);
    await Deno.mkdir(join(tmp, "swamp-helper"));
    await Deno.writeTextFile(join(tmp, "swamp-helper", "leak"), "");
    await Deno.writeTextFile(join(tmp, "swamp-helper-file"), "");
    await Deno.mkdir(join(tmp, "swamp-helper-scratch"));
    await Deno.mkdir(join(tmp, "other"));
    assertEquals((await shardLeftovers(tmp)).sort(), [
      join(tmp, "other"),
      join(tmp, "swamp-helper"),
      join(tmp, "swamp-helper-file"),
      join(tmp, "swamp-helper-scratch"),
    ]);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("allocateShardDirs: one single-character directory per shard, skipping names in use", async () => {
  const base = await Deno.makeTempDir({ prefix: "swamp-shards-test-" });
  try {
    await Deno.mkdir(join(base, "0"));
    const dirs = await allocateShardDirs(base, 3);
    assertEquals(dirs, [join(base, "1"), join(base, "2"), join(base, "3")]);
    const more = await allocateShardDirs(base, 2);
    assertEquals(more, [join(base, "4"), join(base, "5")]);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("allocateShardDirs: goes on with two-character names when the short ones are taken", async () => {
  const base = await Deno.makeTempDir({ prefix: "swamp-shards-test-" });
  try {
    const killedRun = await allocateShardDirs(base, 19);
    const dirs = await allocateShardDirs(base, 19);
    assertEquals(new Set([...killedRun, ...dirs]).size, 38);
    assertEquals(dirs.slice(-2), [join(base, "00"), join(base, "01")]);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("allocateShardDirs: refuses and frees what it took when too few names are free", async () => {
  const base = await Deno.makeTempDir({ prefix: "swamp-shards-test-" });
  try {
    await Deno.mkdir(join(base, "0"));
    await assertRejects(
      () => allocateShardDirs(base, 36 + 36 * 36),
      Error,
      "No free shard directories",
    );
    const left = [];
    for await (const entry of Deno.readDir(base)) left.push(entry.name);
    assertEquals(left, ["0"]);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("slowShardWarnings: names each shard past the bound, and none at or under it", () => {
  const bound = SLOW_SHARD_SECONDS * 1000;
  assertEquals(
    slowShardWarnings([
      { index: 0, label: "a", wallMs: bound },
      { index: 1, label: "b", wallMs: 508_000 },
      { index: 2, label: "c", wallMs: 60_000 },
    ]),
    [
      `shard 1, b, took 508s, over ${SLOW_SHARD_SECONDS}s: re-record ${WEIGHTS_FILE} on a quiet machine with deno task test-shards --record-weights`,
    ],
  );
  assertEquals(slowShardWarnings([{ index: 0, label: "a", wallMs: bound }]), []);
});

Deno.test("hasMemoryForTemp: asks for room for two runs' temp files", () => {
  assertEquals(hasMemoryForTemp(2 * MEMORY_TEMP_BYTES), true);
  assertEquals(hasMemoryForTemp(2 * MEMORY_TEMP_BYTES - 1), false);
});

Deno.test("tmpfsArgs: the size cap comes right before the tmpfs it limits, and the command last", () => {
  const args = tmpfsArgs("/t/0", ["deno", "run", "x.ts"]);
  const at = args.indexOf("--size");
  assertEquals(args.slice(at), [
    "--size",
    String(MEMORY_TEMP_BYTES),
    "--tmpfs",
    "/t/0",
    "deno",
    "run",
    "x.ts",
  ]);
  assertEquals(args.includes("--die-with-parent"), false);
});

Deno.test("claimMountDir: leaves a held folder and one with files alone, and reuses one its run did not remove", {
  ignore: Deno.build.os === "windows",
}, async () => {
  const base = await Deno.makeTempDir({ prefix: "swamp-shards-test-" });
  try {
    await Deno.mkdir(join(base, "A"));
    await Deno.writeTextFile(join(base, "A", "kept"), "");
    await Deno.mkdir(join(base, "B"));
    const first = await claimMountDir(base);
    assertEquals(first!.dir, join(base, "B"));
    const second = await claimMountDir(base);
    assertEquals(second!.dir, join(base, "C"));
    await first!.release();
    await second!.release();
    const left = [];
    for await (const entry of Deno.readDir(base)) left.push(entry.name);
    assertEquals(left, ["A"]);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("innerRunCommand: repeats the test-shards task with its arguments and the memory dir, which parseCliArgs reads back", async () => {
  const denoJson = JSON.parse(await Deno.readTextFile(join(ROOT, "deno.json")));
  const command = innerRunCommand(denoJson, ["--no-check"], "/t/0");
  const task = denoJson.tasks["test-shards"].split(" ");
  assertEquals(command, [...task, "--no-check", "--memory-dir=/t/0"]);
  assertEquals(parseCliArgs(command.slice(task.length)), {
    recordWeights: false,
    memoryDir: "/t/0",
    passThrough: ["--no-check"],
  });
  assertThrows(() => innerRunCommand({ tasks: {} }, [], "/t"), Error, "no test-shards task");
});

/** Stands in for hdiutil and diskutil: formatting makes the volume's folder. */
function fakeRamDisks(
  volumes: string,
  fails?: "attach" | "eraseVolume",
): { run: TempCommand; calls: string[][] } {
  const calls: string[][] = [];
  const run: TempCommand = async (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === fails) return { success: false, stdout: "" };
    if (args[0] === "eraseVolume") await Deno.mkdir(join(volumes, args[2]));
    return {
      success: true,
      stdout: args[0] === "attach" ? "/dev/disk7          \t\n" : "",
    };
  };
  return { run, calls };
}

Deno.test("attachRamDisk: makes a volume that a second run leaves alone until it is detached", async () => {
  const volumes = await Deno.makeTempDir({ prefix: "swamp-shards-test-" });
  try {
    const { run, calls } = fakeRamDisks(volumes);
    const disk = await attachRamDisk(run, volumes);
    assertEquals(dirname(disk!.dir), volumes);
    assertEquals(calls[0], [
      "hdiutil",
      "attach",
      "-nomount",
      `ram://${MEMORY_TEMP_BYTES / 512}`,
    ]);
    assertEquals(calls[1].at(-1), "/dev/disk7");

    const later = Date.now() + 24 * 3_600_000;
    assertEquals(await detachStaleRamDisks(run, volumes, later), []);
    assertEquals(calls.length, 2);

    await disk!.detach();
    assertEquals(calls[2], ["hdiutil", "detach", "/dev/disk7", "-force"]);
    // the fake leaves the folder, as a force-killed run would leave its volume
    assertEquals(await detachStaleRamDisks(run, volumes), [disk!.dir]);
    assertEquals(calls[3], ["hdiutil", "detach", "/dev/disk7", "-force"]);
  } finally {
    await Deno.remove(volumes, { recursive: true });
  }
});

Deno.test("attachRamDisk: gives nothing when a step fails, and detaches what it attached", async () => {
  const volumes = await Deno.makeTempDir({ prefix: "swamp-shards-test-" });
  try {
    const refused = fakeRamDisks(volumes, "attach");
    assertEquals(await attachRamDisk(refused.run, volumes), undefined);
    assertEquals(refused.calls.length, 1);
    const unformatted = fakeRamDisks(volumes, "eraseVolume");
    assertEquals(await attachRamDisk(unformatted.run, volumes), undefined);
    assertEquals(unformatted.calls.at(-1), [
      "hdiutil",
      "detach",
      "/dev/disk7",
      "-force",
    ]);
  } finally {
    await Deno.remove(volumes, { recursive: true });
  }
});

Deno.test("detachStaleRamDisks: leaves other volumes and one still being set up", async () => {
  const volumes = await Deno.makeTempDir({ prefix: "swamp-shards-test-" });
  try {
    await Deno.mkdir(join(volumes, "Backup"));
    const starting = join(volumes, "swamp-ts-ab12");
    await Deno.mkdir(starting);
    const { run, calls } = fakeRamDisks(volumes);
    assertEquals(await detachStaleRamDisks(run, volumes), []);
    await Deno.writeTextFile(join(starting, ".swamp-test-shards"), "");
    assertEquals(await detachStaleRamDisks(run, volumes), []);
    assertEquals(calls, []);
    const later = Date.now() + 3_600_000;
    assertEquals(await detachStaleRamDisks(run, volumes, later), [starting]);
    assertEquals(calls, [["hdiutil", "detach", starting, "-force"]]);
  } finally {
    await Deno.remove(volumes, { recursive: true });
  }
});
