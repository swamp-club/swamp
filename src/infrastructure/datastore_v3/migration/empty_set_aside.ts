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

import { dirname, join } from "@std/path";
import { exists } from "@std/fs";
import { markErrorPaths, UserError } from "../../../domain/errors.ts";
import type { V2Manifest } from "../../../domain/datastore_v3/migration/v2_manifest.ts";

// a latest marker is a few bytes, so a binary string is fine to encode
const encodeBase64 = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
const decodeBase64 = (text: string) =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** directories whose records are single files, set aside whole when empty */
const RECORD_DIRS = new Set([
  "auto-definitions",
  "definitions-evaluated",
  "workflows-evaluated",
  "outputs",
  "workflow-runs",
  "config",
]);

/** v2 paths, relative to the datastore root, whose every file is 0 bytes */
export interface EmptySetAsidePlan {
  /** version directories holding exactly an empty raw and metadata.yaml */
  readonly versions: readonly string[];
  /** single-file records of 0 bytes */
  readonly records: readonly string[];
}

/**
 * everything set aside, recorded before the first move so a crash at any
 * point is undone from it: the moves, and each latest marker's bytes before
 */
export interface EmptySetAsideRecord {
  readonly moves: readonly { readonly from: string; readonly to: string }[];
  /** latest markers and version floors the set-aside rewrites */
  readonly markers: readonly {
    readonly path: string;
    /** base64 of the marker's bytes before, or null when it was absent */
    readonly before: string | null;
    /** what it becomes; null moves it aside with its versions */
    readonly after: string | null;
  }[];
}

export class EmptySetAsideRefusedError extends UserError {
  constructor(message: string) {
    super(message);
    this.name = "EmptySetAsideRefusedError";
  }
}

/** from a manifest: what --set-aside-empty would set aside */
export function planEmptySetAside(manifest: V2Manifest): EmptySetAsidePlan {
  const versionFiles = new Map<string, number[]>();
  const records: string[] = [];
  for (const entry of manifest.excluded()) {
    const reason = entry.excluded!.reason;
    const segments = entry.path.split("/");
    const base = segments[segments.length - 1];
    if (
      reason === "legacy_metadata" && entry.data?.version !== undefined &&
      (base === "raw" || base === "metadata.yaml")
    ) {
      const dir = segments.slice(0, -1).join("/");
      versionFiles.set(dir, [
        ...(versionFiles.get(dir) ?? []),
        entry.fingerprint.size,
      ]);
    } else if (
      reason === "unrecognised" && RECORD_DIRS.has(segments[0]) &&
      base.endsWith(".yaml") && entry.fingerprint.size === 0
    ) {
      records.push(entry.path);
    }
  }
  const versions = [...versionFiles]
    .filter(([, sizes]) => sizes.length === 2 && sizes.every((s) => s === 0))
    .map(([dir]) => dir)
    .sort();
  return { versions, records: records.sort() };
}

async function sizeOf(path: string): Promise<number> {
  const info = await Deno.lstat(path);
  if (!info.isFile) return -1;
  return info.size;
}

/**
 * reads the store as it is now: refuses unless every planned file is still 0
 * bytes, and works out each affected latest the way v2 would resolve it
 * without the versions set aside
 */
export async function recordEmptySetAside(
  v2Root: string,
  asideDir: string,
  plan: EmptySetAsidePlan,
): Promise<EmptySetAsideRecord> {
  const notEmpty: string[] = [];
  for (const dir of plan.versions) {
    const names = (await Array.fromAsync(Deno.readDir(join(v2Root, dir))))
      .map((e) => e.name).sort();
    if (names.join("\n") !== "metadata.yaml\nraw") {
      notEmpty.push(`${dir}: holds ${names.join(", ")}`);
      continue;
    }
    for (const name of names) {
      const size = await sizeOf(join(v2Root, dir, name));
      if (size !== 0) notEmpty.push(`${dir}/${name}: ${size} bytes`);
    }
  }
  for (const path of plan.records) {
    const size = await sizeOf(join(v2Root, path));
    if (size !== 0) notEmpty.push(`${path}: ${size} bytes`);
  }
  if (notEmpty.length > 0) {
    throw markErrorPaths(
      new EmptySetAsideRefusedError(
        `Some files planned to be set aside as empty are not empty any more: ${
          notEmpty.slice(0, 20).join("; ")
        }. Nothing was changed; rehearse again.`,
      ),
      [v2Root],
    );
  }
  const moves = [...plan.versions, ...plan.records].map((path) => ({
    from: join(v2Root, path),
    to: join(asideDir, path),
  }));
  const byName = new Map<string, Set<string>>();
  for (const dir of plan.versions) {
    const name = dirname(dir);
    byName.set(
      name,
      (byName.get(name) ?? new Set()).add(dir.slice(name.length + 1)),
    );
  }
  const markers: EmptySetAsideRecord["markers"][number][] = [];
  const readMarker = async (path: string): Promise<Uint8Array | null> => {
    try {
      return (await Deno.lstat(path)).isSymlink
        ? new TextEncoder().encode(await Deno.readLink(path))
        : await Deno.readFile(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    }
  };
  for (const [name, gone] of byName) {
    const nameDir = join(v2Root, name);
    const left = (await Array.fromAsync(Deno.readDir(nameDir)))
      .filter((e) =>
        e.isDirectory && /^[1-9][0-9]*$/.test(e.name) && !gone.has(e.name)
      )
      .map((e) => Number(e.name));
    // as v2 does when it deletes a name's newest versions: the floor holds
    // their numbers back, so neither v2 nor v3 gives them out again
    const tornMax = [...gone].reduce((max, v) => Math.max(max, Number(v)), 0);
    const floorPath = `${nameDir}..version-floor`;
    const floorBefore = await readMarker(floorPath);
    const floorNow = floorBefore === null
      ? 0
      : parseInt(new TextDecoder().decode(floorBefore).trim(), 10);
    if (!(Number.isSafeInteger(floorNow) && floorNow >= tornMax)) {
      markers.push({
        path: floorPath,
        before: floorBefore === null ? null : encodeBase64(floorBefore),
        after: `${tornMax}\n`,
      });
    }
    const marker = join(nameDir, "latest");
    const before = await readMarker(marker);
    const highest = left.reduce((max, v) => Math.max(max, v), 0);
    const named = before === null ? NaN : parseInt(
      new TextDecoder().decode(before).trim().replace(/\/$/, ""),
      10,
    );
    // v2 resolves a marker it can parse to that number, else the highest
    // version; set aside versions are gone, so either may need repointing
    const resolves = !Number.isNaN(named) && left.includes(named);
    if (resolves) continue;
    markers.push({
      path: marker,
      before: before === null ? null : encodeBase64(before),
      after: highest > 0 ? String(highest) : null,
    });
  }
  for (const entry of markers) {
    if (entry.after === null && entry.before !== null) {
      moves.push({
        from: entry.path,
        to: join(asideDir, entry.path.slice(v2Root.length + 1)),
      });
    }
  }
  return { moves, markers };
}

/** carries out a recorded set-aside; re-runnable */
export async function applyEmptySetAside(
  record: EmptySetAsideRecord,
): Promise<void> {
  for (const { from, to } of record.moves) {
    if (!(await exists(from)) && await exists(to)) continue;
    await Deno.mkdir(dirname(to), { recursive: true });
    await Deno.rename(from, to);
  }
  for (const { path, after } of record.markers) {
    if (after === null) continue;
    const tmp = `${path}.${crypto.randomUUID()}.tmp`;
    await Deno.writeTextFile(tmp, after);
    await Deno.remove(path).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
    await Deno.rename(tmp, path);
  }
}

/** puts back everything a recorded set-aside moved or rewrote; re-runnable */
export async function restoreEmptySetAside(
  record: EmptySetAsideRecord,
): Promise<void> {
  for (const { from, to } of [...record.moves].reverse()) {
    if (!(await exists(to))) continue;
    if (await exists(from)) {
      throw markErrorPaths(
        new Error(
          `${from} exists again; the set-aside cannot be restored over it`,
        ),
        [from],
      );
    }
    await Deno.mkdir(dirname(from), { recursive: true });
    await Deno.rename(to, from);
  }
  for (const { path, before, after } of record.markers) {
    if (after === null) continue;
    await Deno.remove(path).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
    if (before !== null) await Deno.writeFile(path, decodeBase64(before));
  }
}
