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
import { DATASTORE_FORMAT_MARKER_KEY } from "../../domain/datastore/datastore_format.ts";

/** a running serve's (heartbeats/) and v3's (writer/, lineage/) own state */
const EXCLUDED_PREFIXES = ["heartbeats/", "writer/", "lineage/"];

/** the target keeps its own format marker */
function isCopiedControlKey(key: string): boolean {
  return !key.endsWith(".tmp") && key !== DATASTORE_FORMAT_MARKER_KEY &&
    !EXCLUDED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** the keys of a filesystem datastore's _control a setup must carry, sorted */
export async function sourceControlKeys(sourceDir: string): Promise<string[]> {
  const root = join(sourceDir, "_control");
  const keys: string[] = [];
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
      if (entry.isDirectory) {
        await walk(path);
      } else if (entry.isFile) {
        const key = path.slice(root.length + 1).split(SEPARATOR).join("/");
        if (isCopiedControlKey(key)) keys.push(key);
      }
    }
  };
  await walk(root);
  return keys.sort();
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
): Promise<{ readonly copied: number; readonly present: number }> {
  let copied = 0;
  let present = 0;
  for (const key of await sourceControlKeys(sourceDir)) {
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
          : `The target already holds the control-plane key ${key} with other content`,
      );
    }
    if (wrote) copied++;
    else present++;
  }
  return { copied, present };
}
