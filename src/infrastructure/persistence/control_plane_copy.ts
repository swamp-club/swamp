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

import { dirname, join, resolve, SEPARATOR } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import { assertContainedPath } from "./safe_path.ts";
import { runBounded } from "./bounded_pool.ts";
import {
  WAIT_OUTCOME_PREFIX,
  WAIT_REGISTRATION_PREFIX,
} from "../../domain/workflows/signal_wait_records.ts";
import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import {
  CHECKOUT_IMPORT_SENTINEL,
  isCarriedControlKey,
  TOKEN_SECRETS_KEY,
  TOKEN_SECRETS_PREFIX,
} from "../../domain/datastore/control_plane_carry.ts";

export interface SourceControlKeys {
  readonly carried: readonly string[];
  /** a dead serve's active-run records, by name: the only serve state left out */
  readonly leftBehind: readonly string[];
}

export async function sourceControlKeys(
  sourceDir: string,
): Promise<SourceControlKeys> {
  const root = join(sourceDir, "_control");
  const all: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries: Deno.DirEntry[];
    try {
      entries = await Array.fromAsync(Deno.readDir(dir));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory) await walk(path);
      else if (entry.isFile && !entry.name.endsWith(".tmp")) {
        all.push(path.slice(root.length + 1).split(SEPARATOR).join("/"));
      }
    }
  };
  await walk(root);
  const carried: string[] = [];
  const leftBehind: string[] = [];
  for (const key of all.sort()) {
    if (isCarriedControlKey(key)) carried.push(key);
    else if (key.startsWith("active-runs/")) leftBehind.push(key);
  }
  return { carried, leftBehind };
}

export function leftBehindGroups(
  keys: readonly string[],
): { readonly prefix: string; readonly count: number }[] {
  const counts = new Map<string, number>();
  for (const key of keys) {
    const prefix = key.includes("/") ? `${key.split("/")[0]}/` : key;
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }
  return [...counts].map(([prefix, count]) => ({ prefix, count }));
}

const REMOTE_SOURCE_HINT =
  "To move without the plane, run setup with --skip-migration: it then stays on the current datastore";

export class ControlPlaneCopyError extends UserError {
  constructor(message: string) {
    super(message, "datastore_control_plane_copy_failed");
    this.name = "ControlPlaneCopyError";
  }
}

const equal = (a: Uint8Array, b: Uint8Array) =>
  a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i]);

const LOCAL_READ_CONCURRENCY = 32;

/** what each carried key holds, from every directory a serve's plane lives in */
export interface GatheredControlPlane {
  readonly source: ReadonlyMap<string, Uint8Array>;
  readonly leftBehind: readonly string[];
  readonly conflicts: readonly string[];
}

/**
 * a filesystem serve keeps its plane in the repo's .swamp, but waits and
 * retention keep theirs under the datastore path; both are carried
 */
export async function gatherControlPlane(
  dirs: readonly string[],
): Promise<GatheredControlPlane> {
  const source = new Map<string, Uint8Array>();
  const leftBehind = new Set<string>();
  const conflicts = new Set<string>();
  for (const dir of new Set(dirs)) {
    const keys = await sourceControlKeys(dir);
    for (const key of keys.leftBehind) leftBehind.add(key);
    const read = new Map<string, Uint8Array>();
    await runBounded(keys.carried, LOCAL_READ_CONCURRENCY, async (key) => {
      read.set(key, await Deno.readFile(join(dir, "_control", key)));
    });
    for (const key of keys.carried) {
      const bytes = read.get(key)!;
      const prior = source.get(key);
      if (prior !== undefined && !equal(prior, bytes)) conflicts.add(key);
      else source.set(key, bytes);
    }
  }
  return {
    source,
    leftBehind: [...leftBehind].sort(),
    conflicts: [...conflicts].sort(),
  };
}

/** the s3 extension's own push default */
const DEFAULT_CARRY_CONCURRENCY = 25;

/** pushConcurrency is an extension's key, read as a hint; without it, the default */
export function controlPlaneCarryConcurrency(
  config: Readonly<Record<string, unknown>>,
): number {
  const value = config.pushConcurrency;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 &&
      value <= 1000
    ? value
    : DEFAULT_CARRY_CONCURRENCY;
}

export interface ControlPlaneCopyProgress {
  readonly stage: "checking" | "writing";
  readonly done: number;
  readonly total: number;
}

export const CARRY_PROGRESS_STEP = 5_000;

export function progressEvery(
  step: number,
  emit: (progress: ControlPlaneCopyProgress) => void,
): (progress: ControlPlaneCopyProgress) => void {
  return (progress) => {
    // a stage's end is the caller's own summary line
    if (progress.done % step === 0 && progress.done < progress.total) {
      emit(progress);
    }
  };
}

export interface ControlPlaneCopyOptions {
  readonly concurrency?: number;
  readonly onProgress?: (progress: ControlPlaneCopyProgress) => void;
}

/**
 * every key is checked before any is written, so a conflict leaves the
 * target untouched; equal bytes are a resumed copy. Each write is read back
 */
export async function copyControlPlaneToStore(
  store: ControlPlaneStore,
  source: ReadonlyMap<string, Uint8Array>,
  /** the local directory the plane came from; undefined for a remote one */
  removeFrom: string | undefined,
  options: ControlPlaneCopyOptions = {},
): Promise<{ readonly copied: number; readonly present: number }> {
  preflightTokenSecrets(source, removeFrom);
  const concurrency = options.concurrency ?? DEFAULT_CARRY_CONCURRENCY;
  const report = options.onProgress ?? (() => {});
  const conflicts: string[] = [];
  const absent: string[] = [];
  let checked = 0;
  await runBounded([...source.keys()], concurrency, async (key) => {
    const held = await store.get(key);
    if (held === null) absent.push(key);
    else if (!equal(held, source.get(key)!)) conflicts.push(key);
    report({ stage: "checking", done: ++checked, total: source.size });
  });
  conflicts.sort();
  if (conflicts.includes(TOKEN_SECRETS_KEY)) {
    throw new ControlPlaneCopyError(
      `The target already has another token secrets key, so this datastore's token secrets would be unreadable there. Nothing was copied. ${
        removeFrom === undefined
          ? REMOTE_SOURCE_HINT
          : `To join it, remove ${
            join(removeFrom, "_control", "token-secrets")
          }, run setup again, and mint those tokens again on the new datastore`
      }`,
    );
  }
  if (conflicts.length > 0) {
    throw new ControlPlaneCopyError(
      `The target already holds ${conflicts.length} control-plane keys with other content: ${
        conflicts.join(", ")
      }. Nothing was copied. ${
        removeFrom === undefined
          ? REMOTE_SOURCE_HINT
          : `Keep the target's: remove those files under ${
            join(removeFrom, "_control")
          } and run setup again`
      }`,
    );
  }
  let written = 0;
  const write = async (key: string) => {
    const bytes = source.get(key)!;
    const wrote = store.putIfAbsent !== undefined
      ? await store.putIfAbsent(key, bytes)
      : (await store.put(key, bytes), true);
    const held = await store.get(key);
    if (held === null || !equal(held, bytes)) {
      throw new ControlPlaneCopyError(
        wrote
          ? `The control-plane key ${key} did not read back as written`
          : `The control-plane key ${key} was written by another setup while this one ran; run setup again`,
      );
    }
    report({ stage: "writing", done: ++written, total: absent.length });
  };
  // the key alone first, so values never land beside another key
  const rest = absent.filter((key) => key !== TOKEN_SECRETS_KEY).sort();
  if (rest.length < absent.length) await write(TOKEN_SECRETS_KEY);
  await runBounded(rest, concurrency, write);
  return { copied: absent.length, present: source.size - absent.length };
}

function markPath(dir: string): string {
  return join(dir, "_control", ...CHECKOUT_IMPORT_SENTINEL.split("/"));
}

/**
 * the mark serve's import also leaves; while it is present the local plane
 * is stale, and setup copies none of it
 */
export async function controlPlaneMovedTo(
  dir: string,
): Promise<string | undefined> {
  let text: string;
  try {
    text = await Deno.readTextFile(markPath(dir));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
  try {
    const target = (JSON.parse(text) as { target?: unknown }).target;
    return typeof target === "string" ? target : "";
  } catch {
    // serve's import writes a bare timestamp: moved, to no setup target
    return "";
  }
}

export async function markControlPlaneMoved(
  dir: string,
  target: string,
): Promise<void> {
  const path = markPath(dir);
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(
    path,
    JSON.stringify({ target, at: new Date().toISOString() }),
  );
}

/** a repo back on its own filesystem datastore keeps its plane there again */
export async function clearControlPlaneMoved(dir: string): Promise<void> {
  await Deno.remove(markPath(dir)).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  });
}

/** values with no key beside them are unreadable beside any other key */
export function preflightTokenSecrets(
  source: ReadonlyMap<string, Uint8Array>,
  /** the local directory the plane came from; undefined for a remote one */
  removeFrom: string | undefined,
): void {
  const hasValues = [...source.keys()].some((k) =>
    k.startsWith(TOKEN_SECRETS_PREFIX) && k !== TOKEN_SECRETS_KEY
  );
  if (hasValues && !source.has(TOKEN_SECRETS_KEY)) {
    throw new ControlPlaneCopyError(
      `This datastore's token secrets have no key beside them (an external key encrypts them), so beside the target's key they would be unreadable. Nothing was copied.${
        removeFrom === undefined
          ? ""
          : ` Remove ${
            join(removeFrom, "_control", "token-secrets")
          }, run setup again, and mint those tokens again on the new datastore.`
      }`,
    );
  }
}

/** a filesystem serve reads these from the datastore path, the rest from .swamp */
const DATASTORE_PATH_PREFIXES = [
  WAIT_REGISTRATION_PREFIX,
  WAIT_OUTCOME_PREFIX,
  "retention/",
];

// the remote plane wins: the repo's own _control is renamed aside, never merged;
// an outside datastore's plane is never moved, as other repositories may read it
export async function writeControlPlaneToFilesystem(
  source: ReadonlyMap<string, Uint8Array>,
  repoSwampDir: string,
  datastoreDir: string,
  stamp: string,
): Promise<{ readonly written: number; readonly setAside: readonly string[] }> {
  preflightTokenSecrets(source, repoSwampDir);
  const outside = resolve(datastoreDir) !== resolve(repoSwampDir);
  const writesOutside = [...source.keys()].some((key) =>
    DATASTORE_PATH_PREFIXES.some((p) => key.startsWith(p))
  );
  if (
    outside && writesOutside &&
    await holdsFiles(join(datastoreDir, "_control"))
  ) {
    throw new ControlPlaneCopyError(
      `${
        join(datastoreDir, "_control")
      } already holds a control plane, which other repositories using that datastore may read, so it is not replaced. Nothing was changed. Choose a datastore path with no control plane, or run setup with --skip-migration to leave the plane on the current datastore`,
    );
  }
  const from = join(repoSwampDir, "_control");
  const to = join(repoSwampDir, `_control.set-aside-${stamp}`);
  const moves: string[] = [];
  if (await exists(from)) {
    if (await exists(to)) {
      throw new ControlPlaneCopyError(
        `${to} already exists, so the current control plane cannot be set aside without overwriting it. Nothing was changed. Move it away and run setup again`,
      );
    }
    await Deno.rename(from, to);
    moves.push(to);
  }
  try {
    for (const [key, bytes] of source) {
      const root = DATASTORE_PATH_PREFIXES.some((p) => key.startsWith(p))
        ? datastoreDir
        : repoSwampDir;
      // the bucket's keys are shared team data: a key must never leave _control
      assertContainedPath(key, join(root, "_control"));
      const path = join(root, "_control", ...key.split("/"));
      await Deno.mkdir(dirname(path), { recursive: true });
      await Deno.writeFile(path, bytes);
      if (!equal(await Deno.readFile(path), bytes)) {
        throw new ControlPlaneCopyError(
          `The control-plane key ${key} did not read back as written`,
        );
      }
    }
  } catch (error) {
    throw new ControlPlaneCopyError(
      `${error instanceof Error ? error.message : String(error)}${
        moves.length > 0
          ? `. The local control plane was set aside at ${
            moves[0]
          }: to restore it, move the partly written ${from} away, then rename ${
            moves[0]
          } back to ${from}`
          : ""
      }`,
    );
  }
  return { written: source.size, setAside: moves };
}

async function holdsFiles(dir: string): Promise<boolean> {
  try {
    for await (const _ of Deno.readDir(dir)) return true;
    return false;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}
