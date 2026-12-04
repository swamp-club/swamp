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

import { dirname, join, SEPARATOR } from "@std/path";
import { exists } from "@std/fs";
import { markErrorPaths, UserError } from "../../../domain/errors.ts";
import { DEFAULT_DATASTORE_SUBDIRS } from "../../../domain/datastore/datastore_config.ts";
import { PartitionKey } from "../../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../../domain/datastore_v3/record_key.ts";
import {
  CONTROL_PLANE_DIR,
  V2Manifest,
  type V2ManifestCounts,
} from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import { RepoPath } from "../../../domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../../persistence/repo_marker_repository.ts";
import { writeDatastoreFormatMarker } from "../../persistence/datastore_format_marker_writer.ts";
import {
  DATASTORE_FORMAT_MARKER_FILE,
  V3_DATASTORE_FORMAT,
} from "../../../domain/datastore/datastore_format.ts";
import { SqliteCommitStore } from "../sqlite_commit_store.ts";
import { readModelStateDir } from "../record_path_guard.ts";
import { walkV2Datastore } from "./v2_filesystem_source.ts";
import {
  V3_BUCKET_NAMESPACED_PREFIX,
  V3_BUCKET_SOLO_SEGMENT,
} from "../v3_datastore_binding.ts";

const V3_SOLO_CONTROL = [V3_BUCKET_NAMESPACED_PREFIX, V3_BUCKET_SOLO_SEGMENT];
import { sha256Hex } from "../../persistence/config_staging.ts";
import { verifyMigration } from "./migration_verify.ts";
import { ChunkStore } from "../../../domain/datastore_v3/chunk_store.ts";
import { FileSystemStorage } from "../../persistence/fs_datastore_storage.ts";
import { buildV3Target } from "./v3_target_builder.ts";
import {
  describeProcesses,
  FreezeRefusedError,
  heldV2Locks,
  holdV2GlobalLock,
  scanForOtherSwampProcesses,
} from "./v2_freeze.ts";

export const MIGRATION_RUNS_DIR = "migrate-v3";

/** v2 records that live in the checkout's own .swamp move aside for v3's */
export type V2Layout = "checkout" | "external";

export interface MigrationSetup {
  readonly repoDir: string;
  readonly v2Root: string;
  readonly layout: V2Layout;
  readonly targetPath: string;
  readonly runId: string;
}

export type MigrationState =
  | "rehearsed"
  | "switched"
  | "reverted";

export interface MovedPath {
  readonly from: string;
  readonly to: string;
}

export interface MigrationRunRecord {
  readonly v: 1;
  readonly runId: string;
  state: MigrationState;
  readonly v2Root: string;
  readonly layout: V2Layout;
  readonly targetPath: string;
  readonly stagingDir: string;
  rehearsal?: { readonly takenAtMs: number; readonly at: string };
  cutover?: {
    readonly at: string;
    readonly freezeMs: number;
    /** the target's last commit at the switch: later commits are v3's own */
    readonly cursor: number;
    readonly previousDatastore: unknown;
    readonly moved: readonly MovedPath[];
  };
  reverted?: { readonly at: string };
}

/** the verifier, given by the caller; a mismatch list empty means equal */
export type MigrationVerify = (input: {
  readonly repoDir: string;
  /** a rehearsal also materialises the built log and compares the trees */
  readonly materialise: boolean;
  readonly manifest: V2Manifest;
  readonly v2Root: string;
  readonly commitsDbPath: string;
  readonly stagingDir: string;
  readonly signal: AbortSignal;
}) => Promise<{ readonly ok: boolean; readonly mismatches: readonly string[] }>;

export class MigrationRefusedError extends UserError {
  constructor(message: string, readonly details: readonly string[] = []) {
    super(
      details.length === 0
        ? message
        : `${message}\n  ${details.slice(0, 20).join("\n  ")}${
          details.length > 20 ? `\n  … and ${details.length - 20} more` : ""
        }`,
    );
    this.name = "MigrationRefusedError";
  }
}

export interface RehearsalReport {
  readonly runId: string;
  readonly counts: V2ManifestCounts;
  readonly refusals: readonly string[];
  readonly versions: number;
  readonly records: number;
  readonly filesRead: number;
  readonly bytesRead: number;
  readonly walkMs: number;
  readonly buildMs: number;
  readonly verifyMs: number;
}

export interface CutoverReport {
  readonly runId: string;
  readonly counts: V2ManifestCounts;
  readonly versions: number;
  readonly records: number;
  readonly changedSinceRehearsal: number;
  /** serve's control plane files copied into the target's _control */
  readonly controlPlaneFiles: number;
  readonly freezeMs: number;
  readonly targetPath: string;
}

export interface RevertReport {
  readonly runId: string;
  readonly restored: readonly MovedPath[];
  readonly v3SetAside?: string;
}

export function runDirOf(repoDir: string, runId: string): string {
  return join(repoDir, ".swamp", MIGRATION_RUNS_DIR, runId);
}

function stagingDirOf(targetPath: string): string {
  return `${targetPath}.migrate-v3-staging`;
}

async function readRun(
  repoDir: string,
  runId: string,
): Promise<MigrationRunRecord | undefined> {
  try {
    return JSON.parse(
      await Deno.readTextFile(join(runDirOf(repoDir, runId), "run.json")),
    ) as MigrationRunRecord;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

async function writeRun(repoDir: string, run: MigrationRunRecord) {
  const dir = runDirOf(repoDir, run.runId);
  await Deno.mkdir(dir, { recursive: true });
  const tmp = join(dir, `run.json.${crypto.randomUUID()}.tmp`);
  await Deno.writeTextFile(tmp, JSON.stringify(run, null, 2));
  await Deno.rename(tmp, join(dir, "run.json"));
}

async function readManifest(repoDir: string, runId: string, name: string) {
  return V2Manifest.fromJSON(
    JSON.parse(await Deno.readTextFile(join(runDirOf(repoDir, runId), name))),
  );
}

async function writeManifest(
  repoDir: string,
  runId: string,
  name: string,
  manifest: V2Manifest,
) {
  await Deno.writeTextFile(
    join(runDirOf(repoDir, runId), name),
    JSON.stringify(manifest),
  );
}

/** keeps the chunks a previous build wrote, so a rebuild uploads nothing twice */
async function rebuildStaging(
  stagingDir: string,
  build: () => Promise<void>,
): Promise<void> {
  const kept = `${stagingDir}.blobs-${crypto.randomUUID()}`;
  if (await exists(join(stagingDir, "_blobs"))) {
    await Deno.rename(join(stagingDir, "_blobs"), kept);
  }
  await Deno.remove(stagingDir, { recursive: true }).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  });
  await build();
  if (await exists(kept)) {
    // chunks the new build did not need are kept too; chunk GC owns them
    for await (const entry of Deno.readDir(kept)) {
      const to = join(stagingDir, "_blobs", entry.name);
      if (!(await exists(to))) await Deno.rename(join(kept, entry.name), to);
    }
    await Deno.remove(kept, { recursive: true });
  }
}

/** the records of the manifest, compared with what landed, by digest */
async function selfCheck(
  manifest: V2Manifest,
  commitsDbPath: string,
): Promise<string[]> {
  const store = SqliteCommitStore.open(commitsDbPath);
  const mismatches: string[] = [];
  try {
    for (const entry of manifest.moved()) {
      if (entry.moved!.kind === "control_plane") continue;
      const sha = await store.recordSha256(
        "",
        PartitionKey.parse(entry.moved!.partition!),
        RecordKey.create(entry.moved!.key),
      );
      if (sha !== entry.sha256) {
        mismatches.push(
          `${entry.path}: v2 ${entry.sha256}, v3 ${sha ?? "absent"}`,
        );
      }
    }
  } finally {
    await store.close();
  }
  return mismatches;
}

/** the independent verifier: v2 through its own repositories, v3 by its log */
export const defaultMigrationVerify: MigrationVerify = async (input) => {
  const commitStore = SqliteCommitStore.open(input.commitsDbPath);
  const scratchDir = input.materialise
    ? await Deno.makeTempDir({
      dir: dirname(input.stagingDir),
      prefix: ".migrate-v3-verify-",
    })
    : undefined;
  try {
    const verdict = await verifyMigration({
      v2: {
        repoDir: input.repoDir,
        datastoreRoot: input.v2Root,
        namespace: "",
      },
      manifest: input.manifest,
      v3: {
        commitStore,
        chunkStore: new ChunkStore(new FileSystemStorage(input.stagingDir)),
        namespace: "",
      },
      ...(scratchDir !== undefined ? { materialise: { scratchDir } } : {}),
      signal: input.signal,
    });
    return {
      ok: verdict.ok,
      mismatches: verdict.mismatches.map((m) =>
        `${m.check}: ${m.detail}${m.path ? ` ${m.path}` : ""}`
      ),
    };
  } finally {
    await commitStore.close();
    if (scratchDir !== undefined) {
      await Deno.remove(scratchDir, { recursive: true }).catch(() => {});
    }
  }
};

async function buildAndVerify(
  setup: MigrationSetup,
  manifest: V2Manifest,
  stagingDir: string,
  verify: MigrationVerify,
  materialise: boolean,
  signal: AbortSignal,
) {
  let built: Awaited<ReturnType<typeof buildV3Target>> | undefined;
  const buildStarted = performance.now();
  await rebuildStaging(stagingDir, async () => {
    built = await buildV3Target({
      v2Root: setup.v2Root,
      manifest,
      stagingDir,
      signal,
    });
  });
  const buildMs = performance.now() - buildStarted;
  const verifyStarted = performance.now();
  const mismatches = await selfCheck(manifest, built!.commitsDbPath);
  {
    const verdict = await verify({
      repoDir: setup.repoDir,
      materialise,
      manifest,
      v2Root: setup.v2Root,
      commitsDbPath: built!.commitsDbPath,
      stagingDir,
      signal,
    });
    if (!verdict.ok) { for (const m of verdict.mismatches) mismatches.push(m); }
  }
  if (mismatches.length > 0) {
    throw new MigrationRefusedError(
      `The v3 copy does not match v2 (${mismatches.length} mismatches). Nothing was switched.`,
      mismatches,
    );
  }
  return {
    built: built!,
    buildMs,
    verifyMs: performance.now() - verifyStarted,
  };
}

async function assertTargetFree(targetPath: string) {
  try {
    const entries = await Array.fromAsync(Deno.readDir(targetPath));
    if (entries.length > 0) {
      throw new MigrationRefusedError(
        `${targetPath} is not empty: a v3 datastore needs a new, empty directory. Nothing was changed.`,
      );
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

/**
 * serve's control plane, copied whole into the target: the target is new, so
 * its token secrets key is the one copied, as v3's own import would claim it
 */
/** a copied key is never readable wider than its source, nor than 0600 */
const CONTROL_FILE_MODE_CAP = 0o600;
/** a copied directory is never wider than its source, nor than 0700 */
const CONTROL_DIR_MODE_CAP = 0o700;

async function copyControlPlane(
  sources: readonly string[],
  stagingDir: string,
): Promise<{ files: number; bytes: number }> {
  const dest = join(stagingDir, CONTROL_PLANE_DIR);
  const written = new Map<string, string>();
  // modes do not apply on Windows, where the target inherits its ACLs
  const keepModes = Deno.build.os !== "windows";
  const moded = new Set<string>();
  // each directory from _control down takes its source's mode, capped
  const modeDirsOf = async (source: string, key: string) => {
    if (!keepModes) return;
    const segments = key.split("/").slice(0, -1);
    for (let depth = 0; depth <= segments.length; depth++) {
      const relative = segments.slice(0, depth);
      const to = join(dest, ...V3_SOLO_CONTROL, ...relative);
      if (moded.has(to)) continue;
      const from = join(source, ...relative);
      const mode = ((await Deno.stat(from)).mode ?? CONTROL_DIR_MODE_CAP) &
        CONTROL_DIR_MODE_CAP;
      await Deno.chmod(to, mode);
      moded.add(to);
    }
  };
  let bytes = 0;
  for (const source of sources) {
    if (!(await exists(source))) continue;
    for await (const file of walkFiles(source)) {
      if (file.endsWith(".tmp")) continue;
      const key = file.slice(source.length + 1).split(SEPARATOR).join("/");
      const content = await Deno.readFile(file);
      const sha = await sha256Hex(content);
      const prior = written.get(key);
      if (prior !== undefined) {
        if (prior !== sha) {
          throw new MigrationRefusedError(
            `The control plane key ${key} differs between ${
              sources.join(" and ")
            }. Nothing was changed.`,
          );
        }
        continue;
      }
      // serve on v3 reads the solo namespace's control plane under ns/_
      const to = join(dest, ...V3_SOLO_CONTROL, key);
      await Deno.mkdir(dirname(to), { recursive: true });
      if (keepModes && !moded.has(dest)) {
        const rootMode = ((await Deno.stat(source)).mode ??
          CONTROL_DIR_MODE_CAP) & CONTROL_DIR_MODE_CAP;
        for (
          const dir of [
            dest,
            join(dest, V3_SOLO_CONTROL[0]),
            join(dest, ...V3_SOLO_CONTROL),
          ]
        ) {
          await Deno.chmod(dir, rootMode);
          moded.add(dir);
        }
      }
      await modeDirsOf(source, key);
      if (keepModes) {
        const mode = ((await Deno.lstat(file)).mode ?? CONTROL_FILE_MODE_CAP) &
          CONTROL_FILE_MODE_CAP;
        await Deno.writeFile(to, content, { createNew: true, mode });
        // a mode given at create is filtered by the umask; this one is not
        await Deno.chmod(to, mode);
      } else {
        await Deno.writeFile(to, content, { createNew: true });
      }
      if (await sha256Hex(await Deno.readFile(to)) !== sha) {
        throw new MigrationRefusedError(
          `The copy of control plane key ${key} does not match its source. Nothing was changed.`,
        );
      }
      written.set(key, sha);
      bytes += content.length;
    }
  }
  return { files: written.size, bytes };
}

/** builds and verifies a full v3 copy while v2 keeps serving; takes no v2 lock */
export async function rehearseMigration(
  setup: MigrationSetup,
  options: { readonly verify?: MigrationVerify; readonly signal: AbortSignal },
): Promise<RehearsalReport> {
  await assertTargetFree(setup.targetPath);
  const prior = await readRun(setup.repoDir, setup.runId);
  if (prior !== undefined && prior.state !== "rehearsed") {
    throw new MigrationRefusedError(
      `Migration run ${setup.runId} is already ${prior.state}; start a new run.`,
    );
  }
  const stagingDir = stagingDirOf(setup.targetPath);
  const previous = prior?.rehearsal !== undefined
    ? {
      manifest: await readManifest(
        setup.repoDir,
        setup.runId,
        "rehearsal.json",
      ),
      takenAtMs: prior.rehearsal.takenAtMs,
    }
    : undefined;
  const walkStarted = performance.now();
  const walk = await walkV2Datastore(setup.v2Root, {
    catalogPath: join(setup.repoDir, ".swamp", "data", "_catalog.db"),
    directories: DEFAULT_DATASTORE_SUBDIRS,
    ...(previous !== undefined ? { previous } : {}),
    signal: options.signal,
  });
  const walkMs = performance.now() - walkStarted;
  const refusals = walk.manifest.refusals().map((entry) =>
    `${entry.path}: ${entry.excluded!.reason}${
      entry.excluded!.detail ? ` (${entry.excluded!.detail})` : ""
    }`
  );
  const run: MigrationRunRecord = {
    v: 1,
    runId: setup.runId,
    state: "rehearsed",
    v2Root: setup.v2Root,
    layout: setup.layout,
    targetPath: setup.targetPath,
    stagingDir,
    rehearsal: { takenAtMs: walk.takenAtMs, at: new Date().toISOString() },
  };
  await writeRun(setup.repoDir, run);
  await writeManifest(
    setup.repoDir,
    setup.runId,
    "rehearsal.json",
    walk.manifest,
  );
  const { built, buildMs, verifyMs } = await buildAndVerify(
    setup,
    walk.manifest,
    stagingDir,
    options.verify ?? defaultMigrationVerify,
    true,
    options.signal,
  );
  return {
    runId: setup.runId,
    counts: walk.manifest.counts(),
    refusals,
    versions: built.versions,
    records: built.records,
    filesRead: walk.filesRead,
    bytesRead: walk.bytesRead,
    walkMs,
    buildMs,
    verifyMs,
  };
}

const CHECKOUT_RENAMED_DIRS = [
  "data",
  "definitions-evaluated",
  "workflows-evaluated",
  "auto-definitions",
];
/**
 * run logs and pulled extensions stay in the checkout, so these move record
 * by record
 */
const CHECKOUT_PER_FILE_DIRS = ["config", "outputs", "workflow-runs"];
const STAYS_LOCAL = /\.log$|^config\/pulled-extensions\//;

async function moveCheckoutRecordsAside(
  swampDir: string,
  asideDir: string,
  freeze: V2Manifest,
): Promise<MovedPath[]> {
  const moved: MovedPath[] = [];
  await Deno.mkdir(asideDir, { recursive: true });
  for (const dir of CHECKOUT_RENAMED_DIRS) {
    const from = join(swampDir, dir);
    if (!(await exists(from))) continue;
    const to = join(asideDir, dir);
    await Deno.rename(from, to);
    moved.push({ from, to });
  }
  for (const entry of freeze.moved()) {
    if (!CHECKOUT_PER_FILE_DIRS.includes(entry.path.split("/")[0])) continue;
    const from = join(swampDir, entry.path);
    const to = join(asideDir, entry.path);
    await Deno.mkdir(dirname(to), { recursive: true });
    await Deno.rename(from, to);
    moved.push({ from, to });
  }
  return moved;
}

async function* walkFiles(dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory) yield* walkFiles(path);
    else yield path;
  }
}

async function moveBack(moved: readonly MovedPath[]) {
  for (const { from, to } of [...moved].reverse()) {
    if (await exists(from)) {
      throw new Error(`${from} exists again; it cannot be restored over`);
    }
    await Deno.mkdir(dirname(from), { recursive: true });
    await Deno.rename(to, from);
  }
}

async function switchRepoConfig(repoDir: string, targetPath: string) {
  const repo = new RepoMarkerRepository();
  const path = RepoPath.create(repoDir);
  const marker = await repo.read(path);
  if (marker === null) {
    throw markErrorPaths(
      new UserError(`${repoDir} is not a swamp repository`),
      [repoDir],
    );
  }
  const previous = marker.datastore ?? null;
  const kept = previous !== null && typeof previous === "object"
    ? Object.fromEntries(
      Object.entries(previous).filter(([key]) =>
        ["directories", "exclude", "managedConfig"].includes(key)
      ),
    )
    : {};
  marker.datastore = {
    ...kept,
    type: "filesystem",
    path: targetPath,
    format: V3_DATASTORE_FORMAT,
  } as typeof marker.datastore;
  await repo.write(path, marker);
  return previous;
}

async function restoreRepoConfig(repoDir: string, previous: unknown) {
  const repo = new RepoMarkerRepository();
  const path = RepoPath.create(repoDir);
  const marker = await repo.read(path);
  if (marker === null) {
    throw markErrorPaths(
      new UserError(`${repoDir} is not a swamp repository`),
      [repoDir],
    );
  }
  if (previous === null || previous === undefined) delete marker.datastore;
  else marker.datastore = previous as typeof marker.datastore;
  await repo.write(path, marker);
}

/**
 * under the freeze: re-list, rebuild, verify, switch, then the guard; any
 * failure after the first change rolls back before the lock is released
 */
export async function cutOverMigration(
  setup: MigrationSetup,
  options: {
    readonly verify?: MigrationVerify;
    readonly signal: AbortSignal;
    readonly scan?: typeof scanForOtherSwampProcesses;
  },
): Promise<CutoverReport> {
  const run = await readRun(setup.repoDir, setup.runId);
  if (run === undefined || run.state !== "rehearsed") {
    throw new MigrationRefusedError(
      `Migration run ${setup.runId} has no rehearsal to cut over from${
        run !== undefined ? ` (it is ${run.state})` : ""
      }. Run rehearse first.`,
    );
  }
  await assertTargetFree(setup.targetPath);
  const scan = options.scan ?? scanForOtherSwampProcesses;
  const others = await scan();
  if (others.length > 0) {
    throw new FreezeRefusedError(
      `Other swamp processes are running; stop them, then run cutover again. Nothing was changed: ${
        describeProcesses(others)
      }`,
    );
  }
  const started = performance.now();
  const lock = await holdV2GlobalLock(setup.v2Root, undefined);
  const rehearsal = await readManifest(
    setup.repoDir,
    setup.runId,
    "rehearsal.json",
  );
  const stagingDir = run.stagingDir;
  const swampDir = join(setup.repoDir, ".swamp");
  const asideDir = join(runDirOf(setup.repoDir, setup.runId), "v2");
  let moved: MovedPath[] = [];
  let previousDatastore: unknown = undefined;
  let installed = false;
  let switched = false;
  let released = false;
  try {
    const walk = await walkV2Datastore(setup.v2Root, {
      catalogPath: join(setup.repoDir, ".swamp", "data", "_catalog.db"),
      directories: DEFAULT_DATASTORE_SUBDIRS,
      previous: { manifest: rehearsal, takenAtMs: run.rehearsal!.takenAtMs },
      signal: options.signal,
    });
    const freeze = walk.manifest;
    const locks = heldV2Locks(freeze).filter((path) =>
      path !== ".datastore.lock"
    );
    if (locks.length > 0) {
      throw new FreezeRefusedError(
        `v2 locks are held; stop their holders (or release stale ones with swamp datastore lock release --force), then run cutover again. Nothing was changed: ${
          locks.join(", ")
        }`,
      );
    }
    const refusals = freeze.refusals();
    if (refusals.length > 0) {
      throw new MigrationRefusedError(
        "Some v2 records cannot be moved. Nothing was changed.",
        refusals.map((e) =>
          `${e.path}: ${e.excluded!.reason} ${e.excluded!.detail ?? ""}`
        ),
      );
    }
    await writeManifest(setup.repoDir, setup.runId, "freeze.json", freeze);
    const delta = rehearsal.delta(freeze);
    const { built: builtTarget } = await buildAndVerify(
      setup,
      freeze,
      stagingDir,
      options.verify ?? defaultMigrationVerify,
      false,
      options.signal,
    );
    options.signal.throwIfAborted();
    const built = SqliteCommitStore.open(builtTarget.commitsDbPath);
    let cursor: number;
    try {
      cursor = built.lastCursor();
    } finally {
      await built.close();
    }

    const control = await copyControlPlane(
      [
        ...new Set([
          join(setup.v2Root, CONTROL_PLANE_DIR),
          join(setup.repoDir, ".swamp", CONTROL_PLANE_DIR),
        ]),
      ],
      stagingDir,
    );

    // the first change: the target appears, still without its marker, so no
    // swamp can open it before the guard has passed
    await Deno.remove(join(stagingDir, DATASTORE_FORMAT_MARKER_FILE));
    const allowed = new Set(
      (await Array.fromAsync(Deno.readDir(stagingDir))).map((e) => e.name),
    );
    await Deno.mkdir(dirname(setup.targetPath), { recursive: true });
    await Deno.remove(setup.targetPath).catch(() => {});
    await Deno.rename(stagingDir, setup.targetPath);
    installed = true;
    if (setup.layout === "checkout") {
      moved = await moveCheckoutRecordsAside(swampDir, asideDir, freeze);
    }
    previousDatastore = await switchRepoConfig(setup.repoDir, setup.targetPath);
    switched = true;

    // the guard: the scan first, then the re-list, so a writer gone by the
    // scan wrote before it and the re-list sees what it wrote
    const late = await scan();
    if (late.length > 0) {
      throw new FreezeRefusedError(
        `A swamp process started during the cut-over: ${
          describeProcesses(late)
        }`,
      );
    }
    const relistRoot = setup.layout === "checkout" ? asideDir : setup.v2Root;
    const relist = await walkV2Datastore(relistRoot, {
      directories: DEFAULT_DATASTORE_SUBDIRS,
      signal: options.signal,
    });
    // with the checkout layout the control plane is copied, not moved aside, so
    // it is re-listed where it stays
    const here = setup.layout === "checkout"
      ? (await walkV2Datastore(swampDir, {
        directories: DEFAULT_DATASTORE_SUBDIRS,
        signal: options.signal,
      })).manifest
      : undefined;
    const changed = here === undefined
      ? movedDiffers(freeze, relist.manifest, () => true)
      : [
        ...movedDiffers(freeze, relist.manifest, (kind) => !isControl(kind)),
        ...movedDiffers(freeze, here, isControl),
      ];
    if (changed.length > 0) {
      throw new MigrationRefusedError(
        "v2 changed during the cut-over; it was rolled back.",
        changed,
      );
    }
    if (here !== undefined) {
      const strays = here.moved()
        .filter((e) => !isControl(e.moved!.kind))
        .map((e) => e.path);
      if (strays.length > 0 || await exists(readModelStateDir(setup.repoDir))) {
        throw new MigrationRefusedError(
          "Records were written into the checkout during the cut-over; it was rolled back.",
          strays,
        );
      }
    }
    const extra = (await Array.fromAsync(Deno.readDir(setup.targetPath)))
      .map((e) => e.name).filter((name) => !allowed.has(name));
    if (extra.length > 0) {
      throw new MigrationRefusedError(
        "Something was written into the v3 target during the cut-over; it was rolled back.",
        extra,
      );
    }
    // the last point a signal rolls back; past the marker the switch stands
    options.signal.throwIfAborted();
    await writeDatastoreFormatMarker(setup.targetPath, {
      format: V3_DATASTORE_FORMAT,
      minReaderFormat: V3_DATASTORE_FORMAT,
      writtenBy: "swamp datastore migrate-v3",
    });
    const freezeMs = performance.now() - started;
    run.state = "switched";
    run.cutover = {
      at: new Date().toISOString(),
      freezeMs,
      cursor,
      previousDatastore,
      moved,
    };
    await writeRun(setup.repoDir, run);
    await lock.release();
    released = true;
    return {
      runId: setup.runId,
      counts: freeze.counts(),
      versions: builtTarget.versions,
      records: builtTarget.records,
      changedSinceRehearsal: delta.added.length + delta.changed.length +
        delta.removed.length,
      controlPlaneFiles: control.files,
      freezeMs,
      targetPath: setup.targetPath,
    };
  } catch (error) {
    if (installed) {
      // any failure after the first change goes back to v2 before release; a
      // failed rollback keeps the lock so nothing writes to a half-restored tree
      await rollBack({
        setup,
        swampDir,
        moved,
        switched,
        previousDatastore,
        stagingDir,
      });
    }
    await lock.release();
    released = true;
    throw error;
  } finally {
    if (!released) {
      // reached only when the rollback itself failed: the lock stays held
      // until this process exits, and the error names what to restore
    }
  }
}

const isControl = (kind: string) => kind === "control_plane";

function movedDiffers(
  freeze: V2Manifest,
  relist: V2Manifest,
  include: (kind: string) => boolean,
): string[] {
  const a = new Map(
    freeze.moved().filter((e) => include(e.moved!.kind)).map((
      e,
    ) => [e.path, e]),
  );
  const b = new Map(
    relist.moved().filter((e) => include(e.moved!.kind)).map((
      e,
    ) => [e.path, e]),
  );
  const out: string[] = [];
  for (const [path, entry] of b) {
    const before = a.get(path);
    if (before === undefined) out.push(`${path}: added`);
    else if (before.sha256 !== entry.sha256) out.push(`${path}: changed`);
  }
  for (const path of a.keys()) if (!b.has(path)) out.push(`${path}: removed`);
  return out;
}

async function rollBack(input: {
  setup: MigrationSetup;
  swampDir: string;
  moved: readonly MovedPath[];
  switched: boolean;
  previousDatastore: unknown;
  stagingDir: string;
}) {
  const { setup, swampDir } = input;
  if (setup.layout === "checkout") {
    // a late write at the original paths goes aside first, counted, so moving
    // v2 back never lands on top of it
    const strays = (await walkV2Datastore(swampDir, {
      directories: DEFAULT_DATASTORE_SUBDIRS,
    })).manifest.moved().filter((e) => !isControl(e.moved!.kind));
    const straysDir = join(
      runDirOf(setup.repoDir, setup.runId),
      `strays-${Date.now()}`,
    );
    for (const stray of strays) {
      const to = join(straysDir, stray.path);
      await Deno.mkdir(dirname(to), { recursive: true });
      await Deno.rename(join(swampDir, stray.path), to);
    }
    for (const dir of CHECKOUT_RENAMED_DIRS) {
      const leftover = join(swampDir, dir);
      if (
        input.moved.some((m) => m.from === leftover) && await exists(leftover)
      ) {
        await Deno.rename(
          leftover,
          join(straysDir, `${dir}-empty-${Date.now()}`),
        )
          .catch(() => Deno.remove(leftover, { recursive: true }));
      }
    }
    await moveBack(input.moved);
  }
  if (input.switched) {
    await restoreRepoConfig(setup.repoDir, input.previousDatastore);
  }
  await Deno.rename(setup.targetPath, input.stagingDir);
}

/** back to v2: the saved config, and with the checkout layout the v2 records */
export async function revertMigration(
  repoDir: string,
  runId: string,
): Promise<RevertReport> {
  const run = await readRun(repoDir, runId);
  if (run === undefined) {
    throw new MigrationRefusedError(`There is no migration run ${runId}.`);
  }
  if (run.state !== "switched") {
    throw new MigrationRefusedError(
      `Migration run ${runId} is ${run.state}; there is nothing to switch back.`,
    );
  }
  const swampDir = join(repoDir, ".swamp");
  let v3SetAside: string | undefined;
  if (run.layout === "checkout") {
    v3SetAside = join(runDirOf(repoDir, runId), `v3-aside-${Date.now()}`);
    await Deno.mkdir(v3SetAside, { recursive: true });
    for (const dir of [...CHECKOUT_RENAMED_DIRS, ...CHECKOUT_PER_FILE_DIRS]) {
      const from = join(swampDir, dir);
      if (!(await exists(from))) continue;
      if (CHECKOUT_PER_FILE_DIRS.includes(dir)) {
        for await (const file of walkFiles(from)) {
          const relative = `${dir}/${
            file.slice(from.length + 1).split(SEPARATOR).join("/")
          }`;
          if (STAYS_LOCAL.test(relative)) continue;
          const to = join(v3SetAside, relative);
          await Deno.mkdir(dirname(to), { recursive: true });
          await Deno.rename(file, to);
        }
      } else {
        await Deno.rename(from, join(v3SetAside, dir));
      }
    }
    const state = readModelStateDir(repoDir);
    if (await exists(state)) {
      await Deno.rename(state, join(v3SetAside, "_read_model_v3"));
    }
    await moveBack(run.cutover!.moved);
  }
  await restoreRepoConfig(repoDir, run.cutover!.previousDatastore);
  run.state = "reverted";
  run.reverted = { at: new Date().toISOString() };
  await writeRun(repoDir, run);
  return {
    runId,
    restored: run.cutover!.moved,
    ...(v3SetAside !== undefined ? { v3SetAside } : {}),
  };
}
