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
import { maxOf } from "../array_extrema.ts";

/** a v2 data file named by its namespace-relative path */
export type V2DataPath =
  | {
    readonly kind: "version";
    readonly modelType: string;
    readonly modelId: string;
    readonly dataName: string;
    readonly version: number;
    readonly file: string;
  }
  | {
    readonly kind: "latest";
    readonly modelType: string;
    readonly modelId: string;
    readonly dataName: string;
  };

const VERSION = /^[0-9]+$/;

/** data/<type…>/<modelId>/<dataName>/(<version>/<file> | latest); anything else is not a version file */
export function parseV2DataPath(relPath: string): V2DataPath | undefined {
  const segments = relPath.split("/");
  // the paths come from the bucket's index, so nothing may climb out of data/
  if (
    segments[0] !== "data" ||
    segments.some((s) =>
      s === "" || s === "." || s === ".." || s.includes("\\") ||
      s.includes("\0")
    )
  ) {
    return undefined;
  }
  const last = segments[segments.length - 1];
  if (last === "latest" && segments.length >= 5) {
    return {
      kind: "latest",
      modelType: segments.slice(1, -3).join("/"),
      modelId: segments[segments.length - 3],
      dataName: segments[segments.length - 2],
    };
  }
  if (segments.length < 6) return undefined;
  const version = segments[segments.length - 2];
  if (!VERSION.test(version)) return undefined;
  return {
    kind: "version",
    modelType: segments.slice(1, -4).join("/"),
    modelId: segments[segments.length - 4],
    dataName: segments[segments.length - 3],
    version: Number(version),
    file: last,
  };
}

export interface V2DataNameKey {
  readonly modelType: string;
  readonly modelId: string;
  readonly dataName: string;
}

/** one file of a version as the index (or a filesystem datastore's disk) lists it */
export interface V2VersionFile {
  readonly file: string;
  /** false when the index lists the file but the bucket holds no object for it */
  readonly present: boolean;
  /** the object is gone but this cache holds a copy, not checked against the index */
  readonly cached?: boolean;
  /** the bytes' sha256 as the index records them, when it records one */
  readonly sha256?: string;
}

export interface V2DataNameView extends V2DataNameKey {
  readonly versions: ReadonlyMap<number, readonly V2VersionFile[]>;
  /** the marker's version; "unreadable" when it holds no version number; absent when there is no marker */
  readonly latest?: number | "unreadable";
}

/** a version whose raw survives, copied aside before it is removed */
export interface V2SalvageVersion {
  readonly version: number;
  /** the raw's sha256 as the index records it; the copy must match it */
  readonly rawSha256?: string;
}

/** where a salvage run keeps a version: its type, model, name and number under the run's directory */
export function v2SalvageDestination(
  dir: string,
  key: V2DataNameKey,
  version: number,
): string {
  return join(
    dir,
    ...key.modelType.split("/"),
    key.modelId,
    key.dataName,
    String(version),
  );
}

export interface V2IndexDamageRepair extends V2DataNameKey {
  /** listed versions that cannot be read: a file's object is gone, or metadata.yaml or raw is not listed */
  readonly removeVersions: readonly number[];
  /** of removeVersions, those salvaged first; only when salvage was asked for */
  readonly salvageVersions?: readonly V2SalvageVersion[];
  readonly latestFrom?: number | "unreadable";
  /** the highest readable version left, which the marker is moved to */
  readonly becomesLatest: number;
}

export interface V2CachedOnlyVersion extends V2DataNameKey {
  readonly version: number;
}

export interface V2IndexDamagePlan {
  readonly repairs: readonly V2IndexDamageRepair[];
  /** versions with a file the bucket lost but this cache still holds: kept, never removed or made latest */
  readonly cachedOnly?: readonly V2CachedOnlyVersion[];
  /** names with no readable version left: reported, never deleted */
  readonly unrepairable: readonly V2DataNameKey[];
}

export function isReadableV2Version(files: readonly V2VersionFile[]): boolean {
  const names = new Set(files.filter((f) => f.present).map((f) => f.file));
  return files.every((f) => f.present) && names.has("metadata.yaml") &&
    names.has("raw");
}

export function planV2IndexDamageRepairs(
  views: Iterable<V2DataNameView>,
  options: { readonly salvage?: boolean } = {},
): V2IndexDamagePlan {
  const repairs: V2IndexDamageRepair[] = [];
  const unrepairable: V2DataNameKey[] = [];
  const cachedOnly: V2CachedOnlyVersion[] = [];
  for (const view of views) {
    const readable: number[] = [];
    const removeVersions: number[] = [];
    const salvageVersions: V2SalvageVersion[] = [];
    const key = {
      modelType: view.modelType,
      modelId: view.modelId,
      dataName: view.dataName,
    };
    const cached = new Set<number>();
    for (const [version, files] of view.versions) {
      // removing it would delete the only copy, and the bucket cannot serve it as latest
      if (files.some((f) => f.cached === true)) {
        cachedOnly.push({ ...key, version });
        cached.add(version);
      } else if (isReadableV2Version(files)) readable.push(version);
      else {
        removeVersions.push(version);
        const raw = files.find((f) => f.file === "raw" && f.present);
        if (options.salvage === true && raw !== undefined) {
          salvageVersions.push(
            raw.sha256 === undefined
              ? { version }
              : { version, rawSha256: raw.sha256 },
          );
        }
      }
    }
    // salvage never moves latest: a marker naming what it would set aside waits
    if (
      typeof view.latest === "number" &&
      salvageVersions.some((s) => s.version === view.latest)
    ) {
      unrepairable.push(key);
      continue;
    }
    // the name waits for that version's restore: moving its marker now would only lag it
    if (typeof view.latest === "number" && cached.has(view.latest)) continue;
    if (readable.length === 0) {
      if (removeVersions.length > 0 || view.latest !== undefined) {
        unrepairable.push(key);
      }
      continue;
    }
    const becomesLatest = maxOf(readable)!;
    if (removeVersions.length === 0 && view.latest === becomesLatest) continue;
    repairs.push({
      ...key,
      removeVersions: removeVersions.sort((a, b) => b - a),
      ...(salvageVersions.length > 0
        ? {
          salvageVersions: salvageVersions.sort((a, b) =>
            b.version - a.version
          ),
        }
        : {}),
      ...(view.latest !== undefined ? { latestFrom: view.latest } : {}),
      becomesLatest,
    });
  }
  const order = (a: V2DataNameKey, b: V2DataNameKey) =>
    keyOfV2DataName(a) < keyOfV2DataName(b) ? -1 : 1;
  return {
    repairs: repairs.sort(order),
    unrepairable: unrepairable.sort(order),
    ...(cachedOnly.length > 0 ? { cachedOnly: cachedOnly.sort(order) } : {}),
  };
}

export function keyOfV2DataName(key: V2DataNameKey): string {
  return `${key.modelType}\0${key.modelId}\0${key.dataName}`;
}

/** groups listed files by data name; a marker's bytes are read separately */
export class V2DataNameViewBuilder {
  readonly #views = new Map<
    string,
    V2DataNameKey & {
      versions: Map<number, V2VersionFile[]>;
      latest?: number | "unreadable";
      latestPath?: string;
    }
  >();

  add(
    relPath: string,
    present: boolean,
    cached = false,
    sha256?: string,
  ): void {
    const parsed = parseV2DataPath(relPath);
    if (parsed === undefined) return;
    const view = this.#viewOf(parsed);
    if (parsed.kind === "latest") {
      view.latestPath = relPath;
      return;
    }
    const files = view.versions.get(parsed.version);
    const file = {
      file: parsed.file,
      present,
      ...(cached ? { cached } : {}),
      ...(sha256 !== undefined ? { sha256 } : {}),
    };
    if (files) files.push(file);
    else view.versions.set(parsed.version, [file]);
  }

  /** each marker the listing holds, to be read and set with setLatest */
  markers(): Array<V2DataNameKey & { relPath: string }> {
    return [...this.#views.values()].flatMap((v) =>
      v.latestPath === undefined ? [] : [{
        modelType: v.modelType,
        modelId: v.modelId,
        dataName: v.dataName,
        relPath: v.latestPath,
      }]
    );
  }

  setLatest(key: V2DataNameKey, bytes: Uint8Array | null): void {
    const view = this.#views.get(keyOfV2DataName(key));
    if (view === undefined) return;
    view.latest = parseLatestMarker(bytes);
  }

  views(): V2DataNameView[] {
    return [...this.#views.values()].map((v) => ({
      modelType: v.modelType,
      modelId: v.modelId,
      dataName: v.dataName,
      versions: v.versions,
      ...(v.latest !== undefined ? { latest: v.latest } : {}),
    }));
  }

  #viewOf(key: V2DataNameKey) {
    const id = keyOfV2DataName(key);
    let view = this.#views.get(id);
    if (view === undefined) {
      view = {
        modelType: key.modelType,
        modelId: key.modelId,
        dataName: key.dataName,
        versions: new Map(),
      };
      this.#views.set(id, view);
    }
    return view;
  }
}

/** a v2 marker holds the version as text; anything else names no version */
export function parseLatestMarker(
  bytes: Uint8Array | null,
): number | "unreadable" {
  if (bytes === null) return "unreadable";
  const text = new TextDecoder().decode(bytes).trim();
  return VERSION.test(text) ? Number(text) : "unreadable";
}
