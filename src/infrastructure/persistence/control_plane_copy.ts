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
import { UserError } from "../../domain/errors.ts";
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

/** the left-behind keys' top-level paths, with how many each holds */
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

export class ControlPlaneCopyError extends UserError {
  constructor(message: string) {
    super(message, "datastore_control_plane_copy_failed");
    this.name = "ControlPlaneCopyError";
  }
}

const equal = (a: Uint8Array, b: Uint8Array) =>
  a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i]);

/** what each carried key holds, from every directory a serve's plane lives in */
export interface GatheredControlPlane {
  readonly source: ReadonlyMap<string, Uint8Array>;
  readonly leftBehind: readonly string[];
  /** keys two directories hold with different content */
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
    for (const key of keys.carried) {
      const bytes = await Deno.readFile(join(dir, "_control", key));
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

/**
 * every key is checked before any is written, so a conflict leaves the
 * target untouched; equal bytes are a resumed copy. Each write is read back
 */
export async function copyControlPlaneToStore(
  store: ControlPlaneStore,
  source: ReadonlyMap<string, Uint8Array>,
  removeFrom: string,
): Promise<{ readonly copied: number; readonly present: number }> {
  const hasValues = [...source.keys()].some((k) =>
    k.startsWith(TOKEN_SECRETS_PREFIX) && k !== TOKEN_SECRETS_KEY
  );
  if (hasValues && !source.has(TOKEN_SECRETS_KEY)) {
    throw new ControlPlaneCopyError(
      `This datastore's token secrets have no key beside them (an external key encrypts them), so beside the target's key they would be unreadable. Nothing was copied. Remove ${
        join(removeFrom, "_control", "token-secrets")
      }, run setup again, and mint those tokens again on the new datastore`,
    );
  }
  const conflicts: string[] = [];
  const absent: string[] = [];
  for (const [key, bytes] of source) {
    const held = await store.get(key);
    if (held === null) absent.push(key);
    else if (!equal(held, bytes)) conflicts.push(key);
  }
  if (conflicts.includes(TOKEN_SECRETS_KEY)) {
    throw new ControlPlaneCopyError(
      `The target already has another token secrets key, so this datastore's token secrets would be unreadable there. Nothing was copied. To join it, remove ${
        join(removeFrom, "_control", "token-secrets")
      }, run setup again, and mint those tokens again on the new datastore`,
    );
  }
  if (conflicts.length > 0) {
    throw new ControlPlaneCopyError(
      `The target already holds ${conflicts.length} control-plane keys with other content: ${
        conflicts.join(", ")
      }. Nothing was copied. Keep the target's: remove those files under ${
        join(removeFrom, "_control")
      } and run setup again`,
    );
  }
  // the key first, so values never land beside another key
  absent.sort((a, b) =>
    a === TOKEN_SECRETS_KEY ? -1 : b === TOKEN_SECRETS_KEY ? 1 : 0
  );
  for (const key of absent) {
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
  }
  return { copied: absent.length, present: source.size - absent.length };
}

function markPath(dir: string): string {
  return join(dir, "_control", ...CHECKOUT_IMPORT_SENTINEL.split("/"));
}

/**
 * the mark serve's import also leaves; setup records the target it moved to,
 * so only a setup to that same target skips the copy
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
