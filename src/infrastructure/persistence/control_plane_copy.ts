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

/**
 * every key is checked before any is written, so a conflict leaves the
 * target untouched; equal bytes are a resumed copy. Each write is read back
 */
export async function copyControlPlaneToStore(
  sourceDir: string,
  store: ControlPlaneStore,
  carried: readonly string[],
): Promise<{ readonly copied: number; readonly present: number }> {
  const source = new Map<string, Uint8Array>();
  for (const key of carried) {
    source.set(key, await Deno.readFile(join(sourceDir, "_control", key)));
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
        join(sourceDir, "_control", "token-secrets")
      }, run setup again, and mint those tokens again on the new datastore`,
    );
  }
  if (conflicts.length > 0) {
    throw new ControlPlaneCopyError(
      `The target already holds ${conflicts.length} control-plane keys with other content: ${
        conflicts.join(", ")
      }. Nothing was copied. Keep the target's: remove those files under ${
        join(sourceDir, "_control")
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

/** the same mark serve's import leaves in a checkout it moved */
export async function controlPlaneMoved(sourceDir: string): Promise<boolean> {
  try {
    await Deno.stat(
      join(sourceDir, "_control", ...CHECKOUT_IMPORT_SENTINEL.split("/")),
    );
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

export async function markControlPlaneMoved(sourceDir: string): Promise<void> {
  const path = join(
    sourceDir,
    "_control",
    ...CHECKOUT_IMPORT_SENTINEL.split("/"),
  );
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, new Date().toISOString());
}
