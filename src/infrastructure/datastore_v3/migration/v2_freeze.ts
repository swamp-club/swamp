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

import { UserError } from "../../../domain/errors.ts";
import type { V2Manifest } from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  SEPARATOR,
} from "@std/path";
import { V3_LOCAL_COPIES_DIR } from "../v3_datastore_binding.ts";
import { FileLock, readLockFileState } from "../../persistence/file_lock.ts";
import {
  environmentOf,
  workingDirectoryOf,
} from "../../runtime/process_ancestry.ts";

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  /** absent on Windows, which names no uid without an owner query per process */
  readonly uid?: number;
  readonly args: string;
  /** the executable's file name, when the listing gives it apart from args */
  readonly exe?: string;
  /** ms since the epoch, when the listing gives it */
  readonly startedAt?: number;
}

export class FreezeRefusedError extends UserError {
  constructor(message: string) {
    super(message);
    this.name = "FreezeRefusedError";
  }
}

const NOT_A_WRITER = /telemetry_sender/;

/**
 * an agent's audit hook writes only the checkout's .swamp/audit, a repo-local
 * stream no datastore holds; a version or help lookup writes nothing; a worker
 * holds no repository or datastore and does everything through serve
 */
function writesNoDatastore(row: ProcessRow): boolean {
  if (NOT_A_WRITER.test(row.args)) return true;
  const words = row.args.trim().split(/\s+/);
  const main = words.findIndex((word) => /main\.ts"?$/.test(word));
  const command = words.slice(main === -1 ? 1 : main + 1);
  if (command[0] === "audit" && command[1] === "record") {
    return command.includes("--from-hook");
  }
  if (command[0] === "help") return true;
  if (command[0] === "worker" && command[1] === "connect") return true;
  return command.length === 1 &&
    (command[0] === "--version" || command[0] === "version");
}

/**
 * by the executable, not the text of its arguments: a shell whose script
 * mentions swamp is not a writer, and the swamp it starts is its own row
 */
function executableName(row: ProcessRow): string {
  const argv0 = row.exe ?? row.args.split(/\s+/)[0] ?? "";
  const name = argv0.slice(
    Math.max(argv0.lastIndexOf("/"), argv0.lastIndexOf("\\")) + 1,
  );
  // a Windows executable name carries .exe and is matched without case
  return row.exe !== undefined
    ? name.toLowerCase().replace(/\.exe$/, "")
    : name;
}

function isSwampProcess(row: ProcessRow): boolean {
  const name = executableName(row);
  if (name.startsWith("swamp")) return true;
  return name === "deno" && /[\s"\\/]main\.ts"?(\s|$)/.test(row.args);
}

export function parseProcessTable(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    // ps prints a uid past 2^31 (OS Login, LDAP) as a negative number
    const match = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      uid: Number(match[3]),
      args: match[4].trim(),
    });
  }
  return rows;
}

/** PowerShell's Win32_Process rows; anything unreadable gives no rows */
export function parseWindowsProcessList(json: string): ProcessRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const rows: ProcessRow[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const r = item as Record<string, unknown>;
    if (
      typeof r.ProcessId !== "number" || typeof r.ParentProcessId !== "number"
    ) {
      continue;
    }
    const startedAt = windowsCreationTime(r.CreationDate);
    rows.push({
      pid: r.ProcessId,
      ppid: r.ParentProcessId,
      args: typeof r.CommandLine === "string" ? r.CommandLine.trim() : "",
      exe: typeof r.Name === "string" ? r.Name : "",
      ...(startedAt !== undefined ? { startedAt } : {}),
    });
  }
  return rows;
}

/** Windows PowerShell writes a date as \/Date(ms)\/, PowerShell 7 as ISO text */
function windowsCreationTime(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const legacy = /Date\((-?\d+)/.exec(value);
  if (legacy !== null) return Number(legacy[1]);
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/** every swamp process but this one, its ancestors and its descendants */
export function otherSwampProcesses(
  rows: readonly ProcessRow[],
  selfPid: number,
): ProcessRow[] {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const mine = new Set<number>([selfPid]);
  // Windows keeps a dead parent's pid, which a later process may reuse
  const isParentOf = (parent: ProcessRow | undefined, child: ProcessRow) =>
    parent !== undefined &&
    !(parent.startedAt !== undefined && child.startedAt !== undefined &&
      parent.startedAt > child.startedAt);
  for (
    let at = byPid.get(selfPid);
    at !== undefined && at.ppid > 0 && !mine.has(at.ppid) &&
    (byPid.get(at.ppid) === undefined || isParentOf(byPid.get(at.ppid), at));
    at = byPid.get(at.ppid)
  ) {
    mine.add(at.ppid);
  }
  const children = new Map<number, number[]>();
  for (const row of rows) {
    children.set(row.ppid, [...(children.get(row.ppid) ?? []), row.pid]);
  }
  const queue = [selfPid];
  while (queue.length > 0) {
    const parent = queue.pop()!;
    for (const child of children.get(parent) ?? []) {
      // a child that started before this pid did belongs to its dead holder
      if (
        !mine.has(child) && isParentOf(byPid.get(parent), byPid.get(child)!)
      ) {
        mine.add(child);
        queue.push(child);
      }
    }
  }
  return rows.filter((row) =>
    !mine.has(row.pid) && isSwampProcess(row) && !writesNoDatastore(row)
  );
}

/**
 * advisory, and closed when it cannot see: an error, an empty table or one with
 * no row for this process refuses rather than reporting nothing running
 */
export async function scanForOtherSwampProcesses(
  run: ProcessListRunner = defaultRun,
  options: ProcessScanOptions = {},
): Promise<ProcessRow[]> {
  return await withoutOtherDenoPrograms(
    otherSwampProcesses(await listProcessRows(run, options), Deno.pid),
  );
}

const SWAMP_PACKAGE = "@swamp/cli";

/**
 * a `deno … main.ts` counts as swamp unless its main.ts is found beside no
 * deno.json or one naming another package; an unread one counts as swamp
 */
export async function withoutOtherDenoPrograms(
  rows: readonly ProcessRow[],
  probe: ProcessProbe = defaultProcessProbe,
): Promise<ProcessRow[]> {
  const kept: ProcessRow[] = [];
  for (const row of rows) {
    if (!(await isOtherDenoProgram(row, probe))) kept.push(row);
  }
  return kept;
}

async function isOtherDenoProgram(
  row: ProcessRow,
  probe: ProcessProbe,
): Promise<boolean> {
  // a compiled swamp is swamp whatever main.ts its arguments name
  if (executableName(row) !== "deno") return false;
  const main = row.args.match(
    /"([^"]*main\.ts)"|(?:^|\s)(\S*main\.ts)(?=\s|$)/,
  );
  if (main === null) return false;
  let path = main[1] ?? main[2];
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return false;
  if (!isAbsolute(path)) {
    const cwd = await probe.cwdOf(row.pid);
    if (cwd === undefined) return false;
    path = resolve(cwd, path);
  }
  // swamp's main.ts always sits beside its deno.json, named for the package
  if (!(await probe.isFile(path))) return false;
  const real = await probe.realPath(path);
  if (real === undefined) return false;
  const config = join(dirname(real), "deno.json");
  if (!(await probe.isFile(config))) return true;
  const text = await probe.readText?.(config);
  if (text === undefined) return false;
  try {
    return (JSON.parse(text) as { name?: unknown }).name !== SWAMP_PACKAGE;
  } catch {
    return false;
  }
}

/** every process, with a row for this one, or a refusal */
export async function listProcessRows(
  run: ProcessListRunner = defaultRun,
  options: ProcessScanOptions = {},
): Promise<ProcessRow[]> {
  const windows = (options.os ?? Deno.build.os) === "windows";
  const refuse = (detail: string) =>
    new FreezeRefusedError(
      `Could not list processes to check no other swamp is running: ${detail}. Nothing was changed.`,
    );
  let cmd = "ps";
  let args = ["-A", "-o", "pid=,ppid=,uid=,args="];
  if (windows) {
    const systemRoot = (options.env ?? ((k) => Deno.env.get(k)))(
      "SystemRoot",
    ) || "C:\\Windows";
    cmd = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    if (!(await (options.isFile ?? isFile)(cmd))) {
      throw refuse(`${cmd} is missing`);
    }
    args = ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROCESS_QUERY];
  }
  const timeoutMs = options.timeoutMs ?? PROCESS_LIST_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  const tooSlow = `listing took longer than ${timeoutMs} ms`;
  let result: { code: number; stdout: string };
  try {
    result = await run(cmd, args, signal);
  } catch (error) {
    if (signal.aborted) throw refuse(tooSlow);
    throw refuse(error instanceof Error ? error.message : String(error));
  }
  // a child killed by the signal exits non-zero rather than throwing
  if (signal.aborted) throw refuse(tooSlow);
  const rows = result.code !== 0
    ? []
    : windows
    ? parseWindowsProcessList(result.stdout)
    : parseProcessTable(result.stdout);
  if (rows.length === 0 || !rows.some((row) => row.pid === Deno.pid)) {
    throw new FreezeRefusedError(
      `Could not list processes to check no other swamp is running (${
        windows ? "PowerShell" : "ps"
      } gave no usable table). Nothing was changed.`,
    );
  }
  return rows;
}

export type ProcessListRunner = (
  cmd: string,
  args: string[],
  signal: AbortSignal,
) => Promise<{ code: number; stdout: string }>;

export interface ProcessScanOptions {
  readonly os?: typeof Deno.build.os;
  readonly env?: (name: string) => string | undefined;
  readonly isFile?: (path: string) => Promise<boolean>;
  readonly timeoutMs?: number;
}

/** CIM can be slow on a busy host, but a scan must not hang a cut-over */
const PROCESS_LIST_TIMEOUT_MS = 30_000;

const WINDOWS_PROCESS_QUERY =
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
  "Get-CimInstance Win32_Process | " +
  "Select-Object ProcessId,ParentProcessId,Name,CommandLine,CreationDate | " +
  "ConvertTo-Json -Compress";

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

async function defaultRun(cmd: string, args: string[], signal: AbortSignal) {
  const output = await new Deno.Command(cmd, {
    args,
    stdout: "piped",
    stderr: "null",
    signal,
  }).output();
  return { code: output.code, stdout: new TextDecoder().decode(output.stdout) };
}

/** what a v2 lock's ttl is when its file does not say */
const V2_LOCK_TTL_MS = 30_000;

/**
 * a lock is held by v2's own rule: its holder renews acquiredAt within its
 * ttl, so one older than that is stale and v2 itself would take it over
 */
const MODEL_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** the per-model locks, held by v2's own rule, of the data paths given */
export async function heldModelLocks(
  root: string,
  dataPaths: readonly string[],
  now: () => number = Date.now,
): Promise<string[]> {
  const models = new Set<string>();
  for (const path of dataPaths) {
    const segments = path.split("/");
    const at = segments.findIndex((s) => MODEL_ID.test(s));
    if (segments[0] === "data" && at > 0) {
      models.add(segments.slice(0, at + 1).join("/"));
    }
  }
  const held: string[] = [];
  for (const model of [...models].sort()) {
    const path = `${model}/.lock`;
    if (await lockHeld(join(root, path), now)) held.push(path);
  }
  return held;
}

async function lockHeld(path: string, now: () => number): Promise<boolean> {
  const state = await readLockFileState(path, V2_LOCK_TTL_MS);
  if (state.kind === "absent") return false;
  if (state.kind === "unreadable") {
    return now() - state.mtimeMs <= V2_LOCK_TTL_MS;
  }
  const acquired = new Date(state.info.acquiredAt).getTime();
  const ttl = typeof state.info.ttlMs === "number"
    ? state.info.ttlMs
    : V2_LOCK_TTL_MS;
  // a file that does not say when it was taken is held, never assumed stale
  return !Number.isFinite(acquired) || now() - acquired <= ttl;
}

export async function heldV2Locks(
  manifest: V2Manifest,
  root: string,
  now: () => number = Date.now,
): Promise<string[]> {
  const held: string[] = [];
  for (const entry of manifest.excluded()) {
    if (entry.excluded!.reason !== "lock") continue;
    if (await lockHeld(join(root, entry.path), now)) held.push(entry.path);
  }
  return held;
}

export function describeProcesses(rows: readonly ProcessRow[]): string {
  return rows.map((row) =>
    `pid ${row.pid}${row.uid !== undefined ? ` (uid ${row.uid})` : ""}: ${
      maskSecrets(row.args || row.exe || "?")
    }`
  )
    .join("; ");
}

const SECRET_NAME = /token|secret|passw|credential|auth|api[-_]?key|[-_]key$/i;
const MASK = "***";

/**
 * another process's command line, its secrets masked: a flag or NAME= whose
 * name says it holds one, a swamp token, and a URL's password
 */
export function maskSecrets(commandLine: string): string {
  const words = commandLine.split(/(\s+)/);
  let maskNext = false;
  return words.map((word) => {
    if (/^\s+$/.test(word)) return word;
    if (maskNext) {
      maskNext = false;
      if (!word.startsWith("-")) return MASK;
    }
    const flag = /^(--?[A-Za-z0-9][A-Za-z0-9_-]*)(=(.*))?$/.exec(word);
    if (flag !== null && SECRET_NAME.test(flag[1])) {
      if (flag[2] === undefined) {
        maskNext = true;
        return word;
      }
      return `${flag[1]}=${MASK}`;
    }
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/.exec(word);
    if (assignment !== null && SECRET_NAME.test(assignment[1])) {
      return `${assignment[1]}=${MASK}`;
    }
    return word
      // a swamp token: <name>.<hex secret>
      .replace(/\b([A-Za-z0-9_-]+)\.[0-9a-f]{32,}\b/g, `$1.${MASK}`)
      .replace(/(\/\/[^/:@\s]+):[^@/\s]+@/g, `$1:${MASK}@`);
  }).join("");
}

/** the v2 global lock, held with its heartbeat until released */
export async function holdV2GlobalLock(
  v2Root: string,
  namespace: string | undefined,
): Promise<FileLock> {
  const lock = new FileLock(v2Root, {
    lockKey: ".datastore.lock",
    ...(namespace ? { namespace } : {}),
    maxWaitMs: 5_000,
  });
  try {
    await lock.acquire();
  } catch (error) {
    throw new FreezeRefusedError(
      `Another swamp holds the v2 datastore's global lock: ${
        error instanceof Error ? error.message : String(error)
      }. Stop it and run cutover again. Nothing was changed.`,
    );
  }
  return lock;
}

/** what a migration step's scan counts: this repo and its datastores */
export interface SwampProcessScope {
  /** this repo, canonical */
  readonly repoDir: string;
  /** identity keys of every datastore this run can write: v2's and v3's */
  readonly datastoreKeys: ReadonlySet<string>;
  /** this repo's v3 commits databases, canonical: its own supervisor's --db */
  readonly ownCommitsDbs: ReadonlySet<string>;
  /** the datastore keys another repo's config names; undefined if unreadable */
  datastoreKeysOf(repoDir: string): Promise<readonly string[] | undefined>;
}

export interface ProcessProbe {
  /** the process's working directory; undefined when it cannot be read */
  cwdOf(pid: number): Promise<string | undefined>;
  /** the process's environment; undefined when it cannot be read */
  envOf(pid: number): Promise<Readonly<Record<string, string>> | undefined>;
  realPath(path: string): Promise<string | undefined>;
  isFile(path: string): Promise<boolean>;
  /** a file's text; undefined when it cannot be read */
  readText?(path: string): Promise<string | undefined>;
}

const SUPERVISOR_ARG = "__swamp_v3_replication_supervisor";

/**
 * a flag's value, or null when ps's unquoted arguments make it ambiguous: a
 * value with spaces reads as more words before the next flag
 */
function argValue(args: string, flag: string): string | undefined | null {
  const match = args.match(
    new RegExp(
      `(?:^|\\s)${flag}(?:=|\\s+)(?:"([^"]*)"|'([^']*)'|(\\S+))(?:\\s+(\\S+))?`,
    ),
  );
  if (match === null) return undefined;
  if (match[3] !== undefined && match[4] !== undefined) {
    if (!match[4].startsWith("-")) return null;
  }
  return match[1] ?? match[2] ?? match[3];
}

function keyParts(key: string): [string, string, string] {
  const [kind, ...rest] = key.split("|");
  return kind === "bucket"
    ? ["bucket", rest[0] ?? "", rest.slice(1).join("|")]
    : [kind, "", rest.join("|")];
}

/** the same datastore, or one nested inside the other, can share writes */
function keysOverlap(a: string, b: string): boolean {
  const [kindA, baseA, pathA] = keyParts(a);
  const [kindB, baseB, pathB] = keyParts(b);
  if (kindA !== kindB || baseA !== baseB) return false;
  // only a filesystem key holds an OS path; every other kind is /-separated
  const sep = kindA === "fs" ? SEPARATOR : "/";
  const within = (inner: string, outer: string) =>
    outer === "" || inner === outer || inner.startsWith(outer + sep);
  return within(pathA, pathB) || within(pathB, pathA);
}

async function repoRootOf(
  dir: string,
  probe: ProcessProbe,
): Promise<string | undefined> {
  for (let at = dir;;) {
    if (await probe.isFile(join(at, ".swamp.yaml"))) return at;
    const parent = dirname(at);
    if (parent === at) return undefined;
    at = parent;
  }
}

/**
 * a migration's seed replicates to its run's target, which its repo's config
 * does not name, so only a copy outside migrate-v3/ is placed by that config
 */
async function sidecarOfOtherDatastore(
  db: string | undefined,
  scope: SwampProcessScope,
  probe: ProcessProbe,
): Promise<boolean> {
  if (db === undefined) return false;
  const root = await repoRootOf(dirname(db), probe);
  if (root === undefined || root === scope.repoDir) return false;
  if (!relative(root, db).startsWith(join(".swamp", V3_LOCAL_COPIES_DIR))) {
    return false;
  }
  const keys = await scope.datastoreKeysOf(root);
  return keys !== undefined &&
    !keys.some((key) =>
      [...scope.datastoreKeys].some((own) => keysOverlap(own, key))
    );
}

/**
 * keeps the processes that can write this repo's datastores; one that cannot
 * be placed counts, so the scan stays closed where it cannot see
 */
export async function processesInScope(
  rows: readonly ProcessRow[],
  scope: SwampProcessScope,
  probe: ProcessProbe = defaultProcessProbe,
): Promise<ProcessRow[]> {
  const kept: ProcessRow[] = [];
  for (const row of rows) {
    if (row.args.includes(SUPERVISOR_ARG)) {
      const db = argValue(row.args, "--db");
      const real = typeof db === "string"
        ? await probe.realPath(db)
        : undefined;
      if (real !== undefined && scope.ownCommitsDbs.has(real)) continue;
      // a sidecar writes only its copy's datastore, so its --db places it
      if (!await sidecarOfOtherDatastore(real, scope, probe)) kept.push(row);
      continue;
    }
    // a datastore named outside its repo's config cannot be placed by it
    if (/(?:^|\s)--datastore(?:=|\s)/.test(row.args)) {
      kept.push(row);
      continue;
    }
    const env = await probe.envOf(row.pid);
    if (env === undefined || env.SWAMP_DATASTORE) {
      kept.push(row);
      continue;
    }
    const cwd = await probe.cwdOf(row.pid);
    const named = argValue(row.args, "--repo-dir");
    if (named === null) {
      kept.push(row);
      continue;
    }
    let dir: string | undefined = named ?? (env.SWAMP_REPO_DIR || cwd);
    if (dir !== undefined && !isAbsolute(dir)) {
      dir = cwd === undefined ? undefined : resolve(cwd, dir);
    }
    const real = dir === undefined ? undefined : await probe.realPath(dir);
    const root = real === undefined ? undefined : await repoRootOf(real, probe);
    if (root === undefined || root === scope.repoDir) {
      kept.push(row);
      continue;
    }
    const keys = await scope.datastoreKeysOf(root);
    if (
      keys === undefined ||
      keys.some((key) =>
        [...scope.datastoreKeys].some((own) => keysOverlap(own, key))
      )
    ) {
      kept.push(row);
    }
  }
  return kept;
}

/**
 * by absolute path: launchd jobs, CI and trimmed environments often leave
 * /usr/sbin off PATH, and an unread cwd counts every process
 */
export const DARWIN_LSOF = "/usr/sbin/lsof";
const DARWIN_PS = "/bin/ps";

/** the only variables of another process the scan reads */
const SCOPE_ENV = ["SWAMP_REPO_DIR", "SWAMP_DATASTORE"] as const;

const defaultProcessProbe: ProcessProbe = {
  async cwdOf(pid) {
    try {
      if (Deno.build.os === "linux") return workingDirectoryOf(pid);
      if (Deno.build.os !== "darwin") return undefined;
      const { success, stdout } = await new Deno.Command(DARWIN_LSOF, {
        args: ["-a", "-p", String(pid), "-d", "cwd", "-Fn"],
        stdout: "piped",
        stderr: "null",
        signal: AbortSignal.timeout(10_000),
      }).output();
      if (!success) return undefined;
      const line = new TextDecoder().decode(stdout).split("\n").find((l) =>
        l.startsWith("n")
      );
      return line?.slice(1);
    } catch {
      return undefined;
    }
  },
  async envOf(pid) {
    try {
      if (Deno.build.os === "linux") return environmentOf(pid, SCOPE_ENV);
      if (Deno.build.os !== "darwin") return undefined;
      const { success, stdout } = await new Deno.Command(DARWIN_PS, {
        args: ["eww", "-o", "command=", "-p", String(pid)],
        stdout: "piped",
        stderr: "null",
        signal: AbortSignal.timeout(10_000),
      }).output();
      const text = new TextDecoder().decode(stdout);
      // ps leaves the environment out where it may not show it
      if (!success || !/\sPATH=/.test(text)) return undefined;
      const env: Record<string, string> = {};
      for (const name of SCOPE_ENV) {
        const found = [
          ...text.matchAll(new RegExp(`\\s${name}=(\\S*)(?:\\s+(\\S+))?`, "g")),
        ];
        // the command's own text can carry the name, and a value with a space
        // reads as more words: neither can be told apart
        if (found.length > 1) return undefined;
        const next = found[0]?.[2];
        if (next !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
          return undefined;
        }
        if (found.length === 1) env[name] = found[0][1];
      }
      return env;
    } catch {
      return undefined;
    }
  },
  async realPath(path) {
    try {
      return await Deno.realPath(path);
    } catch {
      return undefined;
    }
  },
  async isFile(path) {
    try {
      return (await Deno.stat(path)).isFile;
    } catch {
      return false;
    }
  },
  async readText(path) {
    try {
      return await Deno.readTextFile(path);
    } catch {
      return undefined;
    }
  },
};
