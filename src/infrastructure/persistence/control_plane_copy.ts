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

import { join, SEPARATOR } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import {
  CONTROL_PLANE_NOT_CARRIED_PREFIXES,
  isCarriedControlKey,
  TOKEN_SECRETS_KEY,
} from "../../domain/datastore/control_plane_carry.ts";

export interface SourceControlKeys {
  readonly carried: readonly string[];
  /** keys the shared definition leaves out, by name */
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
    else if (
      CONTROL_PLANE_NOT_CARRIED_PREFIXES.some((p) => key.startsWith(p))
    ) {
      leftBehind.push(key);
    }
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
 * a key the target already holds with the same bytes is a resumed copy; other
 * bytes refuse. Every key is read back and compared before it counts
 */
export async function copyControlPlaneToStore(
  sourceDir: string,
  store: ControlPlaneStore,
  carried: readonly string[],
): Promise<{ readonly copied: number; readonly present: number }> {
  let copied = 0;
  let present = 0;
  // the key first, so values never land beside another key
  const ordered = [
    ...carried.filter((k) => k === TOKEN_SECRETS_KEY),
    ...carried.filter((k) => k !== TOKEN_SECRETS_KEY),
  ];
  for (const key of ordered) {
    const bytes = await Deno.readFile(join(sourceDir, "_control", key));
    let wrote: boolean;
    if (store.putIfAbsent !== undefined) {
      wrote = await store.putIfAbsent(key, bytes);
    } else if (await store.get(key) === null) {
      await store.put(key, bytes);
      wrote = true;
    } else {
      wrote = false;
    }
    const held = await store.get(key);
    if (held === null || !equal(held, bytes)) {
      throw new ControlPlaneCopyError(
        wrote
          ? `The control-plane key ${key} did not read back as written`
          : key === TOKEN_SECRETS_KEY
          ? `The target already has another token secrets key, so this datastore's token secrets would be unreadable there. To join it, remove ${
            join(sourceDir, "_control", "token-secrets")
          }, run setup again, and mint those tokens again on the new datastore`
          : `The target already holds the control-plane key ${key} with other content. Keep the target's: remove ${
            join(sourceDir, "_control", ...key.split("/"))
          } and run setup again`,
      );
    }
    if (wrote) copied++;
    else present++;
  }
  return { copied, present };
}
