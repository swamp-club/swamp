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

import { emptyDir } from "@std/fs";
import { join, relative, SEPARATOR } from "@std/path";
import { TextLineStream } from "@std/streams";
import { HELPER_TEMP_DIR_PREFIX } from "../src/infrastructure/runtime/helper_process_env.ts";

export const WEIGHTS_FILE = "scripts/test_shard_weights.json";
export const DEFAULT_WEIGHT_SECONDS = 0.05;
export const RECORD_THRESHOLD_SECONDS = 1;
export const HEAVY_SECONDS = 10;
// each listed file starts dozens of Workers; its own process keeps a stalled
// load from failing other files' tests
export const OWN_PROCESS_FILES: readonly string[] = [
  "integration/command_routes_rules_test.ts",
];
const HEAVY_CORES = 2;
// one job makes deno test leave the file's name off each line, which the weights are read from
const HEAVY_JOBS = 2;
const SHARED_JOBS = 8;
// what loading one test file's modules costs beside its tests
const LOAD_SECONDS = 1;
const MIN_QUEUE_CORES = 4;
const MAX_AT_ONCE = 32;

const TEST_FILE = /(^|[_.])test\.(js|mjs|ts|mts|jsx|tsx)$/;
const ANSI = /\x1b\[[0-9;]*m/g;
const RESULT_LINE = /^(ok|FAILED) \| (\d+) passed\b.*?\| (\d+) failed\b(?:.*?\| (\d+) ignored\b)?/;
const FAILURE_HEADING = /^ (ERRORS|FAILURES) $/;
const TEST_LINE = /^\.\/(\S+) => .* \.\.\. (?:ok|FAILED|ignored) \(([^)]+)\)\s*$/;

export function isTestFile(name: string): boolean {
  return TEST_FILE.test(name);
}

export interface TestConfig {
  include: string[];
  exclude: string[];
}

function trimDir(path: string): string {
  return path.replace(/^\.\//, "").replace(/\/+$/, "");
}

export function testConfigFrom(denoJson: unknown): TestConfig {
  const config = (denoJson ?? {}) as {
    exclude?: string[];
    test?: { include?: string[]; exclude?: string[] };
  };
  return {
    include: (config.test?.include ?? ["./"]).map(trimDir),
    exclude: [...(config.exclude ?? []), ...(config.test?.exclude ?? [])].map(
      trimDir,
    ),
  };
}

function toPosix(path: string): string {
  return path.split(SEPARATOR).join("/");
}

// finds what deno test would, from the same include and exclude
export async function discoverTestFiles(
  root: string,
  config: TestConfig,
): Promise<string[]> {
  const excluded = (path: string) =>
    config.exclude.some((e) => e !== "" && (path === e || path.startsWith(`${e}/`)));
  const found = new Set<string>();
  const walk = async (dir: string): Promise<void> => {
    for await (const entry of Deno.readDir(dir)) {
      const full = join(dir, entry.name);
      const path = toPosix(relative(root, full));
      if (excluded(path)) continue;
      if (entry.isDirectory) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        await walk(full);
      } else if (entry.isFile && isTestFile(entry.name)) {
        found.add(path);
      }
    }
  };
  for (const include of config.include) {
    const start = include === "" ? root : join(root, include);
    const info = await Deno.stat(start).catch(() => undefined);
    if (info?.isDirectory) await walk(start);
    else if (info?.isFile && !excluded(include)) found.add(include);
  }
  return [...found].sort();
}

/** Longest-first greedy assignment; ties go to the lowest shard. */
export function partition(
  files: readonly string[],
  weights: Readonly<Record<string, number>>,
  shards: number,
): string[][] {
  const weighed = files.map((file) => ({
    file,
    weight: weights[file] ?? DEFAULT_WEIGHT_SECONDS,
  })).sort((a, b) =>
    b.weight - a.weight || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
  );
  const loads = new Array<number>(shards).fill(0);
  const out: string[][] = Array.from({ length: shards }, () => []);
  for (const { file, weight } of weighed) {
    let best = 0;
    for (let i = 1; i < shards; i++) if (loads[i] < loads[best]) best = i;
    out[best].push(file);
    loads[best] += weight;
  }
  return out;
}

export interface WorkItem {
  label: string;
  /** undefined runs what the config includes */
  files: string[] | undefined;
  flags: string[];
  jobs: number;
  /** its share of the machine while it runs */
  cores: number;
  /** a guess at its wall time, for the order only */
  seconds: number;
}

export interface WorkPlan {
  items: WorkItem[];
  cores: number;
  atOnce: number;
}

export interface PlanOptions {
  cores: number;
  /** the most processes at once; 1 is a plain deno test of the config */
  shards?: number;
  denoJobs?: string;
  ownProcess: readonly string[];
  exclude: readonly string[];
}

/**
 * a plain run passes no file list, since one overruns Windows' command line; an
 * own-process file still gets a process of its own, and no item is ever empty
 */
function plainItems(
  files: readonly string[],
  jobs: number,
  { ownProcess, exclude }: PlanOptions,
): WorkItem[] {
  const alone = files.filter((file) => ownProcess.includes(file));
  // --ignore replaces the config's test.exclude, so it repeats every exclude
  const flags = alone.length === 0
    ? []
    : [`--ignore=${[...exclude.filter((e) => e !== ""), ...alone].join(",")}`];
  const item = { jobs, cores: 1, seconds: 0 };
  return [
    ...(alone.length === files.length
      ? []
      : [{ ...item, label: "all files", files: undefined, flags }]),
    ...alone.map((file) => ({ ...item, label: file, files: [file], flags: [] })),
  ];
}

/** Which files run in which process, the longest first. */
export function planWork(
  files: readonly string[],
  weights: Readonly<Record<string, number>>,
  options: PlanOptions,
): WorkPlan {
  const { cores, ownProcess } = options;
  const fixed = Number.parseInt(options.denoJobs ?? "", 10);
  const fixedJobs = fixed > 0 ? fixed : undefined;
  const shards = options.shards ?? (cores < MIN_QUEUE_CORES ? 1 : undefined);
  if (shards === 1) {
    const items = plainItems(files, fixedJobs ?? cores, options);
    return { items, cores: items.length, atOnce: Math.max(1, items.length) };
  }
  const weight = (file: string) => weights[file] ?? DEFAULT_WEIGHT_SECONDS;
  const isHeavy = (file: string) =>
    ownProcess.includes(file) || weight(file) >= HEAVY_SECONDS;
  const jobs = fixedJobs ??
    Math.min(SHARED_JOBS, Math.max(2, Math.floor(cores / 2)));
  const items: WorkItem[] = files.filter(isHeavy).map((file) => ({
    label: file,
    files: [file],
    flags: [],
    jobs: HEAVY_JOBS,
    cores: HEAVY_CORES,
    seconds: weight(file) + LOAD_SECONDS,
  }));
  const shared = partition(
    files.filter((file) => !isHeavy(file)),
    weights,
    Math.max(1, Math.floor(cores / SHARED_JOBS)),
  ).filter((group) => group.length > 0);
  items.push(...shared.map((group, i) => ({
    label: `shared ${i} (${group.length} files)`,
    files: group,
    flags: [],
    jobs,
    cores: Math.min(jobs, cores),
    seconds: group.reduce((sum, f) => sum + weight(f) + LOAD_SECONDS, 0) / jobs,
  })));
  assertRunsEachOnce(files, items.flatMap((item) => item.files ?? []));
  return {
    items: items.sort((a, b) => b.seconds - a.seconds),
    cores,
    atOnce: Math.min(MAX_AT_ONCE, items.length, shards ?? MAX_AT_ONCE),
  };
}

export function assertRunsEachOnce(
  files: readonly string[],
  planned: readonly string[],
): void {
  const expected = [...files].sort();
  const actual = [...planned].sort();
  const at = expected.findIndex((file, i) => file !== actual[i]);
  if (at >= 0 || expected.length !== actual.length) {
    throw new Error(
      `test-shards planned ${actual.length} runs for ${expected.length} test files; first difference: ${
        expected[at] ?? actual[expected.length]
      }`,
    );
  }
}

/**
 * runs each item as soon as a slot and its cores are free, in order; an item
 * asking for more cores than there are runs by itself
 */
export async function runQueue<T extends { cores: number }, R, S>(
  items: readonly T[],
  cores: number,
  slots: readonly S[],
  run: (item: T, slot: S) => Promise<R>,
  stopped: () => boolean = () => false,
): Promise<R[]> {
  const pending = [...items];
  const free = [...slots];
  const running = new Set<Promise<void>>();
  const results: R[] = [];
  let used = 0;
  const start = (item: T, slot: S) => {
    used += item.cores;
    const run1 = run(item, slot).then((result) => {
      results.push(result);
      used -= item.cores;
      free.unshift(slot);
      running.delete(run1);
    });
    running.add(run1);
  };
  while (true) {
    for (let i = 0; i < pending.length && free.length > 0 && !stopped();) {
      if (running.size === 0 || used + pending[i].cores <= cores) {
        start(pending.splice(i, 1)[0], free.shift()!);
      } else i++;
    }
    if (running.size === 0) return results;
    await Promise.race(running);
  }
}

export interface TestTask {
  env: Record<string, string>;
  flags: string[];
}

/** Reads the test task as `[NAME=value ...] deno test <flags>`. */
export function parseTestTask(denoJson: unknown): TestTask {
  const task = (denoJson as { tasks?: Record<string, unknown> })?.tasks?.test;
  if (typeof task !== "string") throw new Error("deno.json has no test task");
  const words = task.trim().split(/\s+/);
  const env: Record<string, string> = {};
  while (words.length > 0 && /^[A-Z_][A-Z0-9_]*=/.test(words[0])) {
    const [name, ...value] = words.shift()!.split("=");
    env[name] = value.join("=");
  }
  if (words[0] !== "deno" || words[1] !== "test") {
    throw new Error(`The test task does not run deno test: ${task}`);
  }
  return { env, flags: words.slice(2) };
}

export function parseTestDepsTask(denoJson: unknown): string[] {
  const task = (denoJson as { tasks?: Record<string, unknown> })?.tasks?.["test-deps"];
  if (typeof task !== "string") throw new Error("deno.json has no test-deps task");
  const words = task.trim().split(/\s+/);
  if (words[0] !== "deno" || words[1] !== "install") {
    throw new Error(`The test-deps task does not run deno install: ${task}`);
  }
  return words.slice(1);
}

// the test task reads npm packages from node_modules, so they are installed before any shard starts
async function installTestDeps(
  root: string,
  args: readonly string[],
  children: Set<Deno.ChildProcess>,
): Promise<number> {
  const child = new Deno.Command("deno", {
    args: [...args],
    cwd: root,
    stdin: "null",
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();
  children.add(child);
  const { code } = await child.status;
  children.delete(child);
  return code;
}

export function stripAnsi(line: string): string {
  return line.replace(ANSI, "");
}

export interface ShardCounts {
  passed: number;
  failed: number;
  ignored: number;
  line: string;
}

export function parseResultLine(raw: string): ShardCounts | undefined {
  const line = stripAnsi(raw).trim();
  const match = RESULT_LINE.exec(line);
  if (!match) return undefined;
  return {
    passed: Number(match[2]),
    failed: Number(match[3]),
    ignored: Number(match[4] ?? 0),
    line,
  };
}

/** From the first ERRORS or FAILURES heading up to the result line. */
export function failureBlocks(lines: readonly string[]): string[] {
  const plain = lines.map(stripAnsi);
  const start = plain.findIndex((l) => FAILURE_HEADING.test(l));
  if (start < 0) return [];
  const end = plain.findIndex((l, i) => i > start && RESULT_LINE.test(l.trim()));
  return plain.slice(start, end < 0 ? undefined : end);
}

function seconds(text: string): number {
  let total = 0;
  for (const [, n, unit] of text.matchAll(/(\d+(?:\.\d+)?)(ms|µs|m|s)/g)) {
    const value = Number(n);
    total += unit === "m"
      ? value * 60
      : unit === "s"
      ? value
      : unit === "ms"
      ? value / 1_000
      : value / 1_000_000;
  }
  return total;
}

/** Summed test seconds per file, keeping files at or over the threshold. */
export function weightsFromLines(
  lines: Iterable<string>,
): Record<string, number> {
  const totals = new Map<string, number>();
  for (const raw of lines) {
    const match = TEST_LINE.exec(stripAnsi(raw));
    if (!match) continue;
    totals.set(match[1], (totals.get(match[1]) ?? 0) + seconds(match[2]));
  }
  return Object.fromEntries(
    [...totals].filter(([, s]) => s >= RECORD_THRESHOLD_SECONDS)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([file, s]) => [file, Math.round(s * 10) / 10]),
  );
}

export interface ShardOutcome {
  code: number;
  signal: string | null;
  leftovers: string[];
}

export function combinedExitCode(outcomes: readonly ShardOutcome[]): number {
  return outcomes.every((o) =>
      o.code === 0 && o.signal === null && o.leftovers.length === 0
    )
    ? 0
    : 1;
}

const HELPER_TEMP_DIR = new RegExp(`^${HELPER_TEMP_DIR_PREFIX}(-\\d+)?$`);

async function isEmptyDir(path: string): Promise<boolean> {
  for await (const _ of Deno.readDir(path)) return false;
  return true;
}

/**
 * what a shard's tests left in its TMPDIR; an empty helper temp dir is made by
 * design whenever a test starts a real helper, so it is not a leftover
 */
export async function shardLeftovers(tmp: string): Promise<string[]> {
  const leftovers: string[] = [];
  for await (const entry of Deno.readDir(tmp)) {
    const path = join(tmp, entry.name);
    if (
      entry.isDirectory && HELPER_TEMP_DIR.test(entry.name) &&
      await isEmptyDir(path)
    ) continue;
    leftovers.push(path);
  }
  return leftovers;
}

const SHARD_DIR_NAMES = "0123456789abcdefghijklmnopqrstuvwxyz";

// one-character names keep TMPDIR short for tests' socket and tar paths;
// exclusive mkdir keeps concurrent runs apart
export async function allocateShardDirs(
  base: string,
  count: number,
): Promise<string[]> {
  const dirs: string[] = [];
  for (const name of SHARD_DIR_NAMES) {
    if (dirs.length === count) break;
    const dir = join(base, name);
    try {
      await Deno.mkdir(dir);
      dirs.push(dir);
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    }
  }
  if (dirs.length < count) {
    await Promise.all(dirs.map((d) => Deno.remove(d, { recursive: true })));
    throw new Error(
      `No free shard directories left in ${base}; remove stale single-character directories there`,
    );
  }
  return dirs;
}

export type TempCommand = (
  command: string,
  args: readonly string[],
) => Promise<{ success: boolean; stdout: string }>;

const runTempCommand: TempCommand = async (command, args) => {
  try {
    const { success, stdout } = await new Deno.Command(command, {
      args: [...args],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    return { success, stdout: new TextDecoder().decode(stdout) };
  } catch (error) {
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.NotCapable
    ) return { success: false, stdout: "" };
    throw error;
  }
};

export const MEMORY_TEMP_BYTES = 4 * 1024 ** 3;

// a second run can start beside this one, so one cap must fit in what is left
export function hasMemoryForTemp(availableBytes: number): boolean {
  return availableBytes >= 2 * MEMORY_TEMP_BYTES;
}

/** a private tmpfs over dir, which only the command and its children see */
export function tmpfsArgs(dir: string, command: readonly string[]): string[] {
  return [
    "--dev-bind",
    "/",
    "/",
    "--size",
    String(MEMORY_TEMP_BYTES),
    "--tmpfs",
    dir,
    ...command,
  ];
}

const MOUNT_DIR_NAMES = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

export interface MountDir {
  dir: string;
  release(): Promise<void>;
}

/**
 * a folder to mount over, reusing one a killed run left. A live run's mount looks
 * empty from outside and removing its folder would unmount it, so only the lock,
 * which ends with its process, tells the two apart
 */
export async function claimMountDir(base: string): Promise<MountDir | undefined> {
  for (const name of MOUNT_DIR_NAMES) {
    const dir = join(base, name);
    let held: Deno.FsFile | undefined;
    try {
      await Deno.mkdir(dir).catch((error) => {
        if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
      });
      held = await Deno.open(dir, { read: true });
      // a run that just ended may have removed the folder between the two calls
      if (
        await held.tryLock(true) && await isEmptyDir(dir) &&
        (await held.stat()).ino === (await Deno.stat(dir)).ino
      ) {
        const lock = held;
        return {
          dir,
          release: async () => {
            await Deno.remove(dir);
            lock.close();
          },
        };
      }
    } catch {
      // not a folder this run can use; the next name may be
    }
    held?.close();
  }
  return undefined;
}

const MEMORY_DIR_FLAG = "--memory-dir=";

/** The command that runs this script again, with its task's permissions. */
export function innerRunCommand(
  denoJson: unknown,
  args: readonly string[],
  memoryDir: string,
): string[] {
  const task = (denoJson as { tasks?: Record<string, unknown> })?.tasks
    ?.["test-shards"];
  if (typeof task !== "string") throw new Error("deno.json has no test-shards task");
  const words = task.trim().split(/\s+/);
  if (words[0] !== "deno" || words[1] !== "run") {
    throw new Error(`The test-shards task does not run deno run: ${task}`);
  }
  return [...words, ...args, `${MEMORY_DIR_FLAG}${memoryDir}`];
}

const RAM_DISK_PREFIX = "swamp-ts-";
const RAM_DISK_MARKER = ".swamp-test-shards";
const RAM_DISK_DEVICE = /^\/dev\/disk\d+$/;
const SECTOR_BYTES = 512;
const UNMARKED_GRACE_MS = 10 * 60_000;

export interface RamDisk {
  dir: string;
  detach(): Promise<void>;
}

/** undefined when the disk cannot be made, with nothing left attached */
export async function attachRamDisk(
  run: TempCommand,
  volumes = "/Volumes",
): Promise<RamDisk | undefined> {
  const attached = await run("hdiutil", [
    "attach",
    "-nomount",
    `ram://${MEMORY_TEMP_BYTES / SECTOR_BYTES}`,
  ]);
  const device = attached.stdout.trim();
  if (!attached.success || !RAM_DISK_DEVICE.test(device)) return undefined;
  const detach = async () => {
    const { success } = await run("hdiutil", ["detach", device, "-force"]);
    if (!success) console.error(`test-shards: could not detach the RAM disk ${device}`);
  };
  const name = `${RAM_DISK_PREFIX}${crypto.randomUUID().slice(0, 4)}`;
  const dir = join(volumes, name);
  let marker: Deno.FsFile | undefined;
  try {
    const formatted = await run("diskutil", ["eraseVolume", "APFS", name, device]);
    if (!formatted.success) throw new Error("the RAM disk could not be formatted");
    // the lock says the run is alive, and the kernel drops it however the run ends
    marker = await Deno.open(join(dir, RAM_DISK_MARKER), {
      createNew: true,
      write: true,
    });
    await marker.lock(true);
    await marker.write(new TextEncoder().encode(device));
    await Deno.writeTextFile(join(dir, ".metadata_never_index"), "");
  } catch {
    marker?.close();
    await detach();
    return undefined;
  }
  const held = marker;
  return {
    dir,
    detach: async () => {
      held.close();
      await detach();
    },
  };
}

/** Detaches the RAM disks of runs that ended without doing it themselves. */
export async function detachStaleRamDisks(
  run: TempCommand,
  volumes = "/Volumes",
  now = Date.now(),
): Promise<string[]> {
  const detached: string[] = [];
  for await (const entry of Deno.readDir(volumes)) {
    if (!entry.isDirectory || !entry.name.startsWith(RAM_DISK_PREFIX)) continue;
    const dir = join(volumes, entry.name);
    const target = await staleRamDiskTarget(dir, now);
    if (target === undefined) continue;
    const { success } = await run("hdiutil", ["detach", target, "-force"]);
    if (success) detached.push(dir);
  }
  return detached;
}

async function staleRamDiskTarget(
  dir: string,
  now: number,
): Promise<string | undefined> {
  try {
    using marker = await Deno.open(join(dir, RAM_DISK_MARKER), { read: true });
    if (!await marker.tryLock(true)) return undefined;
    const device = (await new Response(marker.readable).text()).trim();
    return RAM_DISK_DEVICE.test(device) ? device : dir;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) return undefined;
    // a run that is just starting has a volume but no marker yet
    const made = (await Deno.stat(dir).catch(() => undefined))?.mtime?.getTime();
    return made !== undefined && now - made > UNMARKED_GRACE_MS ? dir : undefined;
  }
}

export interface CliOptions {
  shards?: number;
  recordWeights: boolean;
  /** set only on the copy of this script that runs inside the private tmpfs */
  memoryDir?: string;
  passThrough: string[];
}

export function parseCliArgs(args: readonly string[]): CliOptions {
  const options: CliOptions = { recordWeights: false, passThrough: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--record-weights") {
      options.recordWeights = true;
    } else if (arg.startsWith(MEMORY_DIR_FLAG)) {
      options.memoryDir = arg.slice(MEMORY_DIR_FLAG.length);
    } else if (arg === "--shards" || arg.startsWith("--shards=")) {
      const value = arg === "--shards" ? args[++i] : arg.slice(9);
      const shards = Number(value);
      if (!Number.isInteger(shards) || shards < 1) {
        throw new Error(`--shards needs a whole number of at least 1, not ${value}`);
      }
      options.shards = shards;
    } else if (!arg.startsWith("-") && (arg.includes("/") || isTestFile(arg))) {
      throw new Error(
        `test-shards runs the whole suite; run one file with deno run test ${arg}`,
      );
    } else {
      options.passThrough.push(arg);
    }
  }
  return options;
}

interface ShardRun {
  index: number;
  label: string;
  lines: string[];
  outcome: ShardOutcome;
  wallMs: number;
}

function readWeights(root: string): Record<string, number> {
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(join(root, WEIGHTS_FILE)));
    return (parsed?.secondsByFile ?? {}) as Record<string, number>;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return {};
    throw error;
  }
}

async function pipeLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
): Promise<void> {
  const lines = stream.pipeThrough(new TextDecoderStream()).pipeThrough(
    new TextLineStream(),
  );
  for await (const line of lines) onLine(line);
}

async function runShard(
  index: number,
  item: WorkItem,
  root: string,
  task: TestTask,
  passThrough: readonly string[],
  tmp: string,
  children: Set<Deno.ChildProcess>,
): Promise<ShardRun> {
  const started = Date.now();
  const encoder = new TextEncoder();
  const prefix = `[${index}] `;
  const lines: string[] = [];
  // deno by name, which is what the task's --allow-run=deno resolves
  const child = new Deno.Command("deno", {
    args: ["test", ...task.flags, ...passThrough, ...item.flags, ...(item.files ?? [])],
    cwd: root,
    env: {
      ...task.env,
      NO_COLOR: "1",
      DENO_JOBS: String(item.jobs),
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  children.add(child);
  const onLine = (line: string) => {
    lines.push(line);
    // one whole line per write, so shards never split each other's lines
    const bytes = encoder.encode(`${prefix}${line}\n`);
    for (let written = 0; written < bytes.length;) {
      written += Deno.stdout.writeSync(bytes.subarray(written));
    }
  };
  const [status] = await Promise.all([
    child.status,
    pipeLines(child.stdout, onLine),
    pipeLines(child.stderr, onLine),
  ]);
  children.delete(child);
  const leftovers = await shardLeftovers(tmp);
  // the next process in this dir answers only for what it leaves itself
  await emptyDir(tmp).catch(() => {/* a late writer then counts against the next */});
  return {
    index,
    label: item.label,
    lines,
    outcome: { code: status.code, signal: status.signal, leftovers },
    wallMs: Date.now() - started,
  };
}

// per-shard budget on a quiet machine
export const SLOW_SHARD_SECONDS = 450;

/** a shard past the bound means the weights have drifted from the suite */
export function slowShardWarnings(
  runs: readonly { index: number; label: string; wallMs: number }[],
): string[] {
  return runs.filter((run) => run.wallMs > SLOW_SHARD_SECONDS * 1000).map((
    run,
  ) =>
    `shard ${run.index}, ${run.label}, took ${
      Math.round(run.wallMs / 1000)
    }s, over ${SLOW_SHARD_SECONDS}s: re-record ${WEIGHTS_FILE} on a quiet machine with deno task test-shards --record-weights`
  );
}

const SLOWEST_SHOWN = 10;

function printSummary(runs: readonly ShardRun[], wallMs: number): void {
  const out: string[] = ["", "test-shards summary"];
  let passed = 0, failed = 0, ignored = 0;
  const line = new Map<ShardRun, string>();
  for (const run of runs) {
    const counts = run.lines.map(parseResultLine).findLast((c) =>
      c !== undefined
    );
    passed += counts?.passed ?? 0;
    failed += counts?.failed ?? 0;
    ignored += counts?.ignored ?? 0;
    const exit = run.outcome.signal ?? `exit ${run.outcome.code}`;
    line.set(
      run,
      `  shard ${run.index}: ${run.label}, ${Math.round(run.wallMs / 1000)}s, ${exit}: ${
        counts?.line ?? "no result line"
      }`,
    );
  }
  const bad = runs.filter((run) => combinedExitCode([run.outcome]) !== 0);
  const slowest = runs.toSorted((a, b) => b.wallMs - a.wallMs)
    .slice(0, SLOWEST_SHOWN);
  out.push("  slowest:", ...slowest.map((run) => line.get(run)!));
  if (bad.length > 0) out.push("  failed:", ...bad.map((run) => line.get(run)!));
  out.push(
    `  total: ${passed} passed | ${failed} failed | ${ignored} ignored (${
      Math.round(wallMs / 1000)
    }s, ${runs.length} processes)`,
  );
  const slow = slowShardWarnings(runs);
  if (slow.length > 0) out.push("", ...slow);
  for (const run of bad) {
    if (run.outcome.code !== 0 || run.outcome.signal !== null) {
      out.push(
        "",
        `shard ${run.index} failures (${run.label}):`,
        ...failureBlocks(run.lines),
      );
    }
    if (run.outcome.leftovers.length > 0) {
      out.push(
        "",
        `shard ${run.index} (${run.label}) left temp entries behind; remove each when its test ends:`,
        ...run.outcome.leftovers.map((p) => `  ${p}`),
      );
    }
  }
  console.log(out.join("\n"));
}

const STOP_SIGNALS: Deno.Signal[] = Deno.build.os === "windows"
  ? ["SIGINT"]
  : ["SIGINT", "SIGTERM"];

/** undefined when this machine cannot make a private tmpfs */
async function runInTmpfs(
  denoJson: unknown,
  args: readonly string[],
  base: string,
): Promise<number | undefined> {
  const mount = await claimMountDir(base);
  if (mount === undefined) return undefined;
  const { dir } = mount;
  try {
    if (!(await runTempCommand("bwrap", tmpfsArgs(dir, ["true"]))).success) {
      return undefined;
    }
    // the copy stops its tests when its stdin closes, which happens however this
    // process ends; bwrap's --die-with-parent would kill it before it could
    const child = new Deno.Command("bwrap", {
      args: tmpfsArgs(dir, innerRunCommand(denoJson, args, dir)),
      stdin: "piped",
    }).spawn();
    const closeStdin = () => child.stdin.close().catch(() => {/* already closed */});
    for (const signal of STOP_SIGNALS) Deno.addSignalListener(signal, closeStdin);
    try {
      return (await child.status).code;
    } finally {
      for (const signal of STOP_SIGNALS) Deno.removeSignalListener(signal, closeStdin);
      await closeStdin();
    }
  } finally {
    await mount.release();
  }
}

function systemTempDir(): string {
  return Deno.env.get("TMPDIR") ?? Deno.env.get("TMP") ??
    Deno.env.get("TEMP") ?? "/tmp";
}

async function main(args: string[]): Promise<number> {
  const options = parseCliArgs(args);
  const denoJson = JSON.parse(
    await Deno.readTextFile(join(Deno.cwd(), "deno.json")),
  );
  if (options.memoryDir !== undefined) {
    return await runSuite(options, denoJson, options.memoryDir, true);
  }
  const { os } = Deno.build;
  if (os === "darwin") {
    for (const dir of await detachStaleRamDisks(runTempCommand)) {
      console.log(`test-shards: detached ${dir}, left by an earlier run`);
    }
  }
  if (os === "linux" || os === "darwin") {
    if (!hasMemoryForTemp(Deno.systemMemoryInfo().available)) {
      console.log("test-shards: temp files go to disk: too little free memory");
    } else if (os === "linux") {
      const code = await runInTmpfs(denoJson, args, systemTempDir());
      if (code !== undefined) return code;
      console.log("test-shards: temp files go to disk: bwrap cannot make a tmpfs here");
    } else {
      const disk = await attachRamDisk(runTempCommand);
      if (disk !== undefined) {
        try {
          return await runSuite(options, denoJson, disk.dir, false);
        } finally {
          await disk.detach();
        }
      }
      console.log("test-shards: temp files go to disk: no RAM disk could be made");
    }
  }
  return await runSuite(options, denoJson, systemTempDir(), false);
}

async function runSuite(
  options: CliOptions,
  denoJson: unknown,
  tmpBase: string,
  stopWithStdin: boolean,
): Promise<number> {
  const root = Deno.cwd();
  const task = parseTestTask(denoJson);
  const config = testConfigFrom(denoJson);
  const files = await discoverTestFiles(root, config);
  const plan = planWork(files, readWeights(root), {
    cores: navigator.hardwareConcurrency ?? 1,
    shards: Deno.build.os === "windows" ? 1 : options.shards,
    denoJobs: Deno.env.get("DENO_JOBS"),
    ownProcess: OWN_PROCESS_FILES,
    exclude: config.exclude,
  });
  if (plan.items.length === 0) throw new Error("test-shards found no test files");

  const children = new Set<Deno.ChildProcess>();
  let interrupted = false;
  const stop = () => {
    interrupted = true;
    for (const child of children) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
    }
  };
  for (const signal of STOP_SIGNALS) Deno.addSignalListener(signal, stop);
  const stdin = stopWithStdin ? Deno.stdin.readable.getReader() : undefined;
  let finished = false;
  const stdinClosed = (async () => {
    if (stdin === undefined) return;
    while (!(await stdin.read()).done) { /* only its end matters */ }
    if (!finished) stop();
  })();

  let shardDirs: string[] = [];
  const started = Date.now();
  try {
    const installCode = await installTestDeps(
      root,
      parseTestDepsTask(denoJson),
      children,
    );
    if (interrupted) return 130;
    if (installCode !== 0) {
      console.error(`test-shards: deno task test-deps failed (exit ${installCode}); no shard was started`);
      return installCode;
    }
    shardDirs = await allocateShardDirs(tmpBase, plan.atOnce);
    console.log(
      `test-shards: ${files.length} files in ${plan.items.length} process(es), up to ${plan.atOnce} at once`,
    );
    let index = 0;
    const runs = await runQueue(
      plan.items,
      plan.cores,
      shardDirs,
      (item, dir) =>
        runShard(index++, item, root, task, options.passThrough, dir, children),
      () => interrupted,
    );
    printSummary(runs, Date.now() - started);
    if (options.recordWeights) {
      const weights = weightsFromLines(runs.flatMap((r) => r.lines));
      await Deno.writeTextFile(
        join(root, WEIGHTS_FILE),
        `${JSON.stringify({ secondsByFile: weights }, null, 2)}\n`,
      );
      console.log(`Wrote ${Object.keys(weights).length} weights to ${WEIGHTS_FILE}`);
    }
    if (interrupted) return 130;
    return combinedExitCode(runs.map((r) => r.outcome));
  } finally {
    finished = true;
    for (const signal of STOP_SIGNALS) Deno.removeSignalListener(signal, stop);
    await stdin?.cancel();
    await stdinClosed;
    await Promise.all(
      shardDirs.map((dir) => Deno.remove(dir, { recursive: true }).catch(() => {})),
    );
  }
}

if (import.meta.main) {
  try {
    Deno.exit(await main(Deno.args));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exit(1);
  }
}
