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

import { join } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import type { V2Manifest } from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import { UserError } from "../../../domain/errors.ts";

export class DroppedFloorsError extends UserError {
  constructor(message: string, readonly details: readonly string[]) {
    super(
      `${message}\n  ${details.slice(0, 20).join("\n  ")}${
        details.length > 20 ? `\n  … and ${details.length - 20} more` : ""
      }`,
    );
    this.name = "DroppedFloorsError";
  }
}

/** the number below which a name's next version must never fall */
export interface NameFloor {
  readonly type: string;
  readonly modelId: string;
  readonly name: string;
  /** v2's floor file, or the highest version directory, whichever is higher */
  readonly highWater: number;
  readonly floorPath?: string;
  /** a moved version's metadata the placeholder is made from */
  readonly metadataPath?: string;
}

export interface FloorPlan {
  /** names whose high-water mark the build raises above their moved versions */
  readonly carried: readonly NameFloor[];
  /** names with no metadata in their model to make a placeholder from */
  readonly dropped: readonly NameFloor[];
}

const nameId = (type: string, modelId: string, name: string) =>
  `${type}\0${modelId}\0${name}`;

/** read as v2 reads it: anything but a positive integer is no floor */
async function floorValue(path: string): Promise<number> {
  try {
    const value = Number.parseInt((await Deno.readTextFile(path)).trim(), 10);
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

/**
 * every name whose next v2 version would come above its moved versions: a
 * floor file, or a version left behind (pending, incomplete), sets it
 */
export async function planFloorCarry(
  v2Root: string,
  manifest: Pick<V2Manifest, "entries">,
): Promise<FloorPlan> {
  const highest = new Map<string, number>();
  const highestMoved = new Map<string, { version: number; path: string }>();
  const floorFiles = new Map<string, string>();
  const modelMetadata = new Map<string, string>();
  let anyMetadata: string | undefined;
  const coordinates = new Map<
    string,
    { type: string; modelId: string; name: string }
  >();
  for (const entry of manifest.entries()) {
    const data = entry.data;
    if (data === undefined) continue;
    const id = nameId(data.type, data.modelId, data.name);
    coordinates.set(id, data);
    if (entry.excluded?.reason === "version_floor") {
      floorFiles.set(id, entry.path);
      continue;
    }
    if (data.version === undefined) continue;
    highest.set(id, Math.max(highest.get(id) ?? 0, data.version));
    if (entry.moved?.kind === "data_metadata") {
      const prior = highestMoved.get(id);
      if (prior === undefined || data.version > prior.version) {
        highestMoved.set(id, { version: data.version, path: entry.path });
      }
      modelMetadata.set(`${data.type}\0${data.modelId}`, entry.path);
      anyMetadata ??= entry.path;
    }
  }
  const carried: NameFloor[] = [];
  const dropped: NameFloor[] = [];
  for (const [id, data] of coordinates) {
    const floorPath = floorFiles.get(id);
    const floor = floorPath === undefined
      ? 0
      : await floorValue(join(v2Root, floorPath));
    const highWater = Math.max(floor, highest.get(id) ?? 0);
    const moved = highestMoved.get(id);
    if (highWater <= (moved?.version ?? 0)) continue;
    // a model with no data left borrows any moved version's metadata: the
    // placeholder is removed in the commit that writes it, so none surfaces
    const metadataPath = moved?.path ??
      modelMetadata.get(`${data.type}\0${data.modelId}`) ?? anyMetadata;
    const named = {
      type: data.type,
      modelId: data.modelId,
      name: data.name,
      highWater,
      ...(floorPath === undefined ? {} : { floorPath }),
    };
    if (metadataPath === undefined) dropped.push(named);
    else carried.push({ ...named, metadataPath });
  }
  const order = (a: NameFloor, b: NameFloor) =>
    nameId(a.type, a.modelId, a.name) < nameId(b.type, b.modelId, b.name)
      ? -1
      : 1;
  return { carried: carried.sort(order), dropped: dropped.sort(order) };
}

/** a moved version's, renamed and renumbered; removed in the same commit */
export async function placeholderMetadata(
  v2Root: string,
  floor: NameFloor,
): Promise<Record<string, unknown>> {
  const base = parseYaml(
    await Deno.readTextFile(join(v2Root, floor.metadataPath!)),
  ) as Record<string, unknown>;
  return { ...base, name: floor.name, version: floor.highWater };
}

/**
 * refuses a cut-over that would let v3 reuse version numbers v2 never would,
 * unless the operator accepts it
 */
export async function refuseDroppedFloors(
  v2Root: string,
  freeze: Pick<V2Manifest, "entries">,
  accept: boolean,
): Promise<void> {
  if (accept) return;
  const { dropped } = await planFloorCarry(v2Root, freeze);
  if (dropped.length === 0) return;
  throw new DroppedFloorsError(
    `${dropped.length} data names have a version floor the migration cannot carry, so v3 could reuse their deleted version numbers. Pass --accept-dropped-floors to cut over anyway. Nothing was changed.`,
    dropped.map((floor) =>
      `${floor.type}/${floor.modelId}/${floor.name}: next version above ${floor.highWater}`
    ),
  );
}
