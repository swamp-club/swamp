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

import {
  REFUSING_EXCLUSIONS,
  type V2ExclusionReason,
  type V2Manifest,
  type V2ManifestEntry,
} from "./v2_manifest.ts";

type VerifiedManifestEntry = V2ManifestEntry;

/** one v2 data version, read through the v2 repositories */
export interface V2VersionView {
  /** what the v2 repositories show it must be excluded for, if anything */
  readonly exclusion?: V2ExclusionReason;
  /** why the repository could not read a version it lists, if it could not */
  readonly unreadable?: string;
  readonly rawPath: string;
  readonly metadataPath: string;
  readonly rawSha256: string | undefined;
  readonly metadataSha256: string | undefined;
  readonly createdAt: string | undefined;
  readonly tags: Readonly<Record<string, string>>;
  readonly version: number;
}

/** one v2 data name, read through the v2 repositories */
export interface V2NameView {
  readonly type: string;
  readonly modelId: string;
  readonly name: string;
  readonly latest: number | undefined;
  /** the marker file's own version, as doctor reads it */
  readonly latestMarker?: number;
  readonly latestPath: string;
  readonly versions: readonly V2VersionView[];
}

/**
 * one non-data v2 record as its repository lists it: a file by path and bytes,
 * or, where the repository names no file, a directory's count
 */
export type V2RecordView =
  | {
    readonly kind: string;
    readonly path: string;
    readonly sha256: string | undefined;
  }
  | {
    readonly kind: string;
    readonly directory: string;
    readonly count: number;
  }
  | { readonly kind: string; readonly failure: string }
  | {
    /** a file of this kind the repository does not list, because another
     * file of the same kind and id is the one it reads */
    readonly kind: string;
    readonly path: string;
    readonly sha256: string | undefined;
    readonly shadowedBy: string;
  };

/** a v2 floor file: no new version of the name may be numbered at or below it */
export interface V2FloorView {
  readonly path: string;
  readonly partition: string;
  readonly name: string;
  readonly floor: number;
}

/** one v3 partition as the built commit log holds it */
export interface V3PartitionView {
  readonly partition: string;
  readonly records: ReadonlyMap<string, string>;
  readonly versions: ReadonlyMap<string, readonly number[]>;
  readonly latest: ReadonlyMap<string, number | undefined>;
  /** each name's high-water mark: no version at or below it is given out */
  readonly highWater?: ReadonlyMap<string, number>;
  /** a data-version op's metadata, keyed by `${name}\0${version}` */
  readonly catalog: ReadonlyMap<
    string,
    {
      readonly createdAt: string | undefined;
      readonly tags: Readonly<Record<string, string>>;
    }
  >;
}

export interface MigrationVerifierPorts {
  readonly manifest: Pick<V2Manifest, "entries">;
  v2Names(signal: AbortSignal): AsyncIterable<V2NameView>;
  v3Partitions(signal: AbortSignal): AsyncIterable<V3PartitionView>;
  /** non-data records through their own repositories, if checked */
  v2Records?(signal: AbortSignal): AsyncIterable<V2RecordView>;
  /** v2's version floor files, read for themselves, if checked */
  v2Floors?(signal: AbortSignal): AsyncIterable<V2FloorView>;
  /** the v3 partition a model's data lives in, for names nothing moved */
  partitionOfModel?(type: string, modelId: string): string;
  /** the target's control plane keys, which the cut-over copies, not commits */
  v3ControlPlane?(signal: AbortSignal): AsyncIterable<V3ControlPlaneKey>;
  /** paths the bucket lost whose file this checkout's cache still holds */
  readonly cacheHeldLost?: ReadonlySet<string>;
  /** the version each such latest marker's cache copy names, by its path */
  readonly cacheHeldMarkers?: ReadonlyMap<string, number>;
}

export interface V3ControlPlaneKey {
  /** as the manifest names it: `_control/<key>` */
  readonly path: string;
  readonly sha256: string;
  /** written after the switch, so a difference is the live datastore's own */
  readonly changedAfterSwitch: boolean;
}

const CONTROL_PLANE_KIND = "control_plane";

export type MigrationCheck =
  | "v2_enumeration"
  | "commit"
  | "catalog"
  | "materialised"
  | "version_floor";

export interface MigrationMismatch {
  readonly check: MigrationCheck;
  readonly path?: string;
  readonly partition?: string;
  readonly key?: string;
  readonly expected?: string;
  readonly actual?: string;
  readonly detail: string;
  /** the remedy: doctor datastores --repair, or a restore from the cache for a version that repair keeps */
  readonly repair?: MigrationRepair;
}

export type MigrationRepair = "v2_index_damage" | "restore_from_cache";

export interface MigrationVerdict {
  readonly ok: boolean;
  readonly mismatches: MigrationMismatch[];
  /** differences writes made after the switch explain; they never refuse */
  readonly notes: MigrationMismatch[];
  /** mismatches past the cap, counted but not listed */
  readonly unlisted: number;
  readonly checked: Record<string, number>;
  readonly durationsMs: Record<string, number>;
}

/** a verdict names this many mismatches and counts the rest */
export const MISMATCH_LIST_CAP = 10_000;

const DATA_KINDS = new Set(["data_raw", "data_metadata", "data_latest"]);

/**
 * what v3 commits made after the switch touched, for a verify of a switched
 * datastore; "unknown" when the switch point was not recorded
 */
export type AfterSwitch =
  | {
    touchedKey(partition: string, key: string): boolean;
    touchedName(partition: string, name: string): boolean;
  }
  | "unknown";

/** a difference later writes would explain, and so only a note */
function explainedAfterSwitch(
  mismatch: MigrationMismatch,
  after: AfterSwitch,
): boolean {
  if (mismatch.check !== "commit" && mismatch.check !== "catalog") {
    return false;
  }
  const partition = mismatch.partition;
  if (partition === undefined) return false;
  if (after === "unknown") {
    // without the switch point only what a later write can add or move is
    // forgiven; a moved record missing or changed still refuses
    return mismatch.detail === "a v3 record no manifest entry moved" ||
      mismatch.detail === "the live versions differ from the moved ones" ||
      mismatch.detail === "the latest version differs";
  }
  const key = mismatch.key ?? mismatch.path;
  if (key !== undefined && after.touchedKey(partition, key)) return true;
  const name = mismatch.check === "catalog"
    ? nameOfDataKey(mismatch.path)
    : mismatch.key;
  return name !== undefined && after.touchedName(partition, name);
}

/** the data name in a data/<type...>/<model>/<name>/<version>/<leaf> key */
function nameOfDataKey(key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  const segments = key.split("/");
  return segments.length >= 5 ? segments[segments.length - 3] : undefined;
}

class Findings {
  readonly listed: MigrationMismatch[] = [];
  readonly notes: MigrationMismatch[] = [];
  unlisted = 0;
  constructor(private readonly after?: AfterSwitch) {}
  add(mismatch: MigrationMismatch): void {
    if (
      this.after !== undefined && explainedAfterSwitch(mismatch, this.after)
    ) {
      if (this.notes.length < MISMATCH_LIST_CAP) this.notes.push(mismatch);
      return;
    }
    if (this.listed.length < MISMATCH_LIST_CAP) this.listed.push(mismatch);
    else this.unlisted++;
  }
  get count(): number {
    return this.listed.length + this.unlisted;
  }
}

/** refuses on any disagreement between v2, the manifest and the v3 log */
export async function compareMigration(
  ports: MigrationVerifierPorts,
  signal: AbortSignal,
  now: () => number = () => performance.now(),
  afterSwitch?: AfterSwitch,
): Promise<MigrationVerdict> {
  const findings = new Findings(afterSwitch);
  const checked: Record<string, number> = {};
  const durationsMs: Record<string, number> = {};
  const bump = (name: string, by = 1) => {
    checked[name] = (checked[name] ?? 0) + by;
  };

  const byPath = new Map<string, VerifiedManifestEntry>();
  const controlExpected = new Map<string, VerifiedManifestEntry>();
  // moved keys still to be found in v3, per partition
  const expected = new Map<string, Map<string, VerifiedManifestEntry>>();
  for (const entry of ports.manifest.entries()) {
    byPath.set(entry.path, entry);
    if ((entry.moved === undefined) === (entry.excluded === undefined)) {
      findings.add({
        check: "commit",
        path: entry.path,
        detail: "a manifest entry must be exactly one of moved and excluded",
      });
      continue;
    }
    if (entry.moved === undefined) {
      bump(`excluded.${entry.excluded!.reason}`);
      if (REFUSING_EXCLUSIONS.has(entry.excluded!.reason)) {
        findings.add({
          check: "v2_enumeration",
          path: entry.path,
          detail: `excluded as ${
            entry.excluded!.reason
          }, which no migration may leave behind`,
        });
      }
      continue;
    }
    bump(`moved.${entry.moved.kind}`);
    // copied file by file by the cut-over, never committed: checked on its own
    if (entry.moved.kind === CONTROL_PLANE_KIND) {
      controlExpected.set(entry.path, entry);
      continue;
    }
    if (entry.moved.partition === undefined) {
      findings.add({
        check: "commit",
        path: entry.path,
        key: entry.moved.key,
        detail: "a moved entry the migration never placed in a partition",
      });
      continue;
    }
    let keys = expected.get(entry.moved.partition);
    if (keys === undefined) {
      keys = new Map();
      expected.set(entry.moved.partition, keys);
    }
    keys.set(entry.moved.key, entry);
  }

  // commit level: v3 records against the moved entries, both ways
  const catalogOf = new Map<string, V3PartitionView["catalog"]>();
  const versionsOf = new Map<string, V3PartitionView["versions"]>();
  const latestOf = new Map<string, V3PartitionView["latest"]>();
  const highWaterOf = new Map<string, ReadonlyMap<string, number>>();
  // the number each name's next v3 version must come above, from v2
  const mustExceed = new Map<
    string,
    { partition: string; name: string; floor: number; path?: string }
  >();
  const raiseMustExceed = (
    partition: string,
    name: string,
    floor: number,
    path?: string,
  ) => {
    const id = `${partition}\0${name}`;
    const prior = mustExceed.get(id);
    if (prior === undefined || floor > prior.floor) {
      mustExceed.set(id, { partition, name, floor, path: path ?? prior?.path });
    }
  };
  let started = now();
  for await (const partition of ports.v3Partitions(signal)) {
    signal.throwIfAborted();
    bump("v3.partitions");
    const keys = expected.get(partition.partition);
    for (const [key, sha256] of partition.records) {
      bump("v3.records");
      const entry = keys?.get(key);
      if (entry === undefined) {
        findings.add({
          check: "commit",
          partition: partition.partition,
          key,
          actual: sha256,
          detail: "a v3 record no manifest entry moved",
        });
        continue;
      }
      keys!.delete(key);
      if (entry.sha256 !== sha256) {
        findings.add({
          check: "commit",
          path: entry.path,
          partition: partition.partition,
          key,
          expected: entry.sha256,
          actual: sha256,
          detail: "the v3 record's bytes are not the moved file's",
        });
      }
    }
    if (partition.catalog.size > 0) {
      catalogOf.set(partition.partition, partition.catalog);
      versionsOf.set(partition.partition, partition.versions);
      latestOf.set(partition.partition, partition.latest);
    }
    if (partition.highWater !== undefined) {
      highWaterOf.set(partition.partition, partition.highWater);
    }
  }
  for (const [partition, keys] of expected) {
    for (const [key, entry] of keys) {
      findings.add({
        check: "commit",
        path: entry.path,
        partition,
        key,
        expected: entry.sha256,
        detail: "a moved entry with no v3 record",
      });
    }
  }
  durationsMs.commit = Math.round(now() - started);

  // the control plane, against the target's own copy
  // before the cut-over copies it there is no target control plane to check;
  // the copy checks each key's bytes itself, and verify checks it after
  if (ports.v3ControlPlane === undefined) {
    if (controlExpected.size > 0) {
      bump("control_plane.unchecked", controlExpected.size);
    }
  } else {
    started = now();
    const note = (mismatch: MigrationMismatch) => {
      if (findings.notes.length < MISMATCH_LIST_CAP) {
        findings.notes.push(mismatch);
      }
    };
    for await (const key of ports.v3ControlPlane(signal)) {
      signal.throwIfAborted();
      bump("v3.control_plane");
      const entry = controlExpected.get(key.path);
      if (entry === undefined) {
        const mismatch: MigrationMismatch = {
          check: "commit",
          path: key.path,
          actual: key.sha256,
          detail: "a target control plane key no manifest entry moved",
        };
        if (key.changedAfterSwitch) note(mismatch);
        else findings.add(mismatch);
        continue;
      }
      controlExpected.delete(key.path);
      if (entry.sha256 !== key.sha256) {
        const mismatch: MigrationMismatch = {
          check: "commit",
          path: key.path,
          expected: entry.sha256,
          actual: key.sha256,
          detail:
            "the target control plane key's bytes are not the moved file's",
        };
        if (key.changedAfterSwitch) note(mismatch);
        else findings.add(mismatch);
      }
    }
    for (const [path, entry] of controlExpected) {
      const mismatch: MigrationMismatch = {
        check: "commit",
        path,
        expected: entry.sha256,
        detail: "a moved control plane key the target does not hold",
      };
      // a live control plane drops keys (leases, parked work) after the switch
      if (afterSwitch !== undefined) note(mismatch);
      else findings.add(mismatch);
    }
    durationsMs.control_plane = Math.round(now() - started);
  }

  // v2 through its repositories: every version moved or excluded
  started = now();
  const seen = new Set<string>();
  // by the name's directory: a version the bucket lost whole has no directory for the repositories to list
  const heldByName = new Map<string, Set<number>>();
  for (const path of ports.cacheHeldLost ?? []) {
    const segments = path.split("/");
    const version = segments.at(-2);
    if (
      segments.length < 3 || segments.at(-1) === "latest" ||
      !/^[0-9]+$/.test(version ?? "")
    ) continue;
    const dir = segments.slice(0, -2).join("/");
    const versions = heldByName.get(dir) ?? new Set<number>();
    versions.add(Number(version));
    heldByName.set(dir, versions);
  }
  const remedyOf = (held: boolean): MigrationRepair =>
    held ? "restore_from_cache" : "v2_index_damage";
  const accounted = (
    path: string,
    sha256: string | undefined,
    kind: string,
    derived: V2ExclusionReason | undefined,
    held = false,
  ): VerifiedManifestEntry | undefined => {
    seen.add(path);
    const entry = byPath.get(path);
    if (entry === undefined) {
      findings.add({
        check: "v2_enumeration",
        path,
        actual: sha256,
        detail: sha256 === undefined
          ? `the v2 repositories list this ${kind}, but it is missing and the manifest does not account for it`
          : `the v2 repositories hold this ${kind}, which the manifest does not account for`,
        ...(sha256 === undefined ? { repair: remedyOf(held) } : {}),
      });
      return undefined;
    }
    if (entry.excluded !== undefined) {
      bump(`v2.excluded.${entry.excluded.reason}`);
      // an operator may exclude anything; any other reason is v2's to show
      if (
        entry.excluded.reason !== "excluded_by_operator" &&
        entry.excluded.reason !== derived
      ) {
        findings.add({
          check: "v2_enumeration",
          path,
          expected: derived ?? "moved",
          actual: entry.excluded.reason,
          detail:
            `the manifest excludes this ${kind} for a reason v2 does not show`,
        });
      }
      return undefined;
    }
    if (derived !== undefined) {
      findings.add({
        check: "v2_enumeration",
        path,
        expected: derived,
        actual: entry.moved?.kind,
        detail: `the manifest moves this ${kind}, which v2 shows as ${derived}`,
      });
      return undefined;
    }
    if (entry.moved !== undefined && !DATA_KINDS.has(entry.moved.kind)) {
      findings.add({
        check: "v2_enumeration",
        path,
        detail:
          `the manifest moves this ${kind} as ${entry.moved.kind}, not as data`,
      });
      return undefined;
    }
    if (sha256 !== undefined && entry.sha256 !== sha256) {
      findings.add({
        check: "v2_enumeration",
        path,
        expected: sha256,
        actual: entry.sha256,
        detail: `the manifest's hash of this ${kind} is not v2's bytes`,
      });
    }
    return entry;
  };
  for await (const name of ports.v2Names(signal)) {
    signal.throwIfAborted();
    bump("v2.names");
    let partition: string | undefined;
    const moved: number[] = [];
    // as doctor judges it: a version with any file the cache still holds waits for its restore
    const heldVersions =
      heldByName.get(name.latestPath.split("/").slice(0, -1).join("/")) ??
        new Set<number>();
    // doctor leaves the whole name whose marker names such a version for the restore
    // a marker the bucket lost is read from its cache copy, as doctor reads it
    const marker = name.latestMarker ??
      ports.cacheHeldMarkers?.get(name.latestPath);
    const markerHeld = marker !== undefined && heldVersions.has(marker);
    for (const version of name.versions) {
      bump("v2.versions");
      if (version.unreadable !== undefined) {
        seen.add(version.rawPath);
        seen.add(version.metadataPath);
        findings.add({
          check: "v2_enumeration",
          path: version.metadataPath,
          detail:
            `the v2 repository lists this version but cannot read it: ${version.unreadable}`,
        });
        continue;
      }
      const held = markerHeld || heldVersions.has(version.version);
      const raw = accounted(
        version.rawPath,
        version.rawSha256,
        "version's raw",
        version.exclusion,
        held,
      );
      const metadata = accounted(
        version.metadataPath,
        version.metadataSha256,
        "version's metadata",
        version.exclusion,
        held,
      );
      if (raw === undefined || metadata === undefined) continue;
      partition = raw.moved!.partition;
      if (partition === undefined) continue;
      moved.push(version.version);
      // catalog: the version's metadata as v3 projects it
      const projected = catalogOf.get(partition)?.get(
        `${name.name}\0${version.version}`,
      );
      bump("catalog.versions");
      if (projected === undefined) {
        findings.add({
          check: "catalog",
          path: version.metadataPath,
          partition,
          detail:
            `v3 has no catalog version ${version.version} of ${name.name}`,
        });
        continue;
      }
      if (projected.createdAt !== version.createdAt) {
        findings.add({
          check: "catalog",
          path: version.metadataPath,
          partition,
          expected: version.createdAt,
          actual: projected.createdAt,
          detail: "createdAt differs",
        });
      }
      if (canonicalTags(projected.tags) !== canonicalTags(version.tags)) {
        findings.add({
          check: "catalog",
          path: version.metadataPath,
          partition,
          expected: canonicalTags(version.tags),
          actual: canonicalTags(projected.tags),
          detail: "tags differ",
        });
      }
    }
    // every version v2 holds, left behind or not, counts toward the next number
    const highestV2 = name.versions.reduce(
      (high, v) => Math.max(high, v.version),
      0,
    );
    const floorPartition = partition ??
      ports.partitionOfModel?.(name.type, name.modelId);
    if (floorPartition !== undefined && highestV2 > 0) {
      raiseMustExceed(floorPartition, name.name, highestV2);
    }
    if (partition === undefined) continue;
    const v3Versions = [...(versionsOf.get(partition)?.get(name.name) ?? [])]
      .sort((a, b) => a - b);
    const v2Versions = [...moved].sort((a, b) => a - b);
    if (v3Versions.join(",") !== v2Versions.join(",")) {
      findings.add({
        check: "commit",
        partition,
        key: name.name,
        expected: v2Versions.join(","),
        actual: v3Versions.join(","),
        detail: "the live versions differ from the moved ones",
      });
    }
    seen.add(name.latestPath);
    const operatorExcluded = (version: number) => {
      const named = name.versions.find((v) => v.version === version);
      return named !== undefined &&
        byPath.get(named.metadataPath)?.excluded?.reason ===
          "excluded_by_operator";
    };
    const latestEntry = byPath.get(name.latestPath);
    if (latestEntry?.moved !== undefined) {
      // copied as it is, a marker naming a version left behind reads as gone
      if (name.latest !== undefined && !moved.includes(name.latest)) {
        findings.add({
          check: "commit",
          path: name.latestPath,
          partition,
          key: name.name,
          expected: v2Versions.join(","),
          actual: String(name.latest),
          detail: "latest names a version the migration does not move",
          ...(operatorExcluded(name.latest)
            ? {}
            : { repair: remedyOf(markerHeld) }),
        });
      }
      const v3Latest = latestOf.get(partition)?.get(name.name);
      if (v3Latest !== name.latest) {
        findings.add({
          check: "commit",
          path: name.latestPath,
          partition,
          key: name.name,
          expected: String(name.latest),
          actual: String(v3Latest),
          detail: "the latest version differs",
          // only a marker out of step with the versions v2 moves is v2 damage
          ...(name.latest !== v2Versions.at(-1) &&
              !(name.latest !== undefined && operatorExcluded(name.latest))
            ? { repair: remedyOf(markerHeld) }
            : {}),
        });
      }
    }
  }
  // the floors: v3 must never give out a number v2 would not
  if (ports.v2Floors !== undefined) {
    for await (const floor of ports.v2Floors(signal)) {
      bump("v2.floors");
      raiseMustExceed(floor.partition, floor.name, floor.floor, floor.path);
    }
  }
  // checked whenever floors are supplied: a target with no partitions at all
  // still owes v2's floors
  if (ports.v2Floors !== undefined || highWaterOf.size > 0) {
    for (const { partition, name, floor, path } of mustExceed.values()) {
      const highWater = highWaterOf.get(partition)?.get(name) ?? 0;
      bump("v3.floors_checked");
      if (
        highWater < floor && (highWaterOf.get(partition)?.size ?? 0) === 0
      ) {
        // a model with no data has nothing to carry its floor; the cut-over
        // refuses that unless the operator accepts it
        if (findings.notes.length < MISMATCH_LIST_CAP) {
          findings.notes.push({
            check: "version_floor",
            ...(path === undefined ? {} : { path }),
            partition,
            key: name,
            expected: String(floor),
            actual: String(highWater),
            detail:
              "dropped: no data in the model to carry the floor, so v3 may reuse these numbers",
          });
        }
      } else if (highWater < floor) {
        findings.add({
          check: "version_floor",
          ...(path === undefined ? {} : { path }),
          partition,
          key: name,
          expected: String(floor),
          actual: String(highWater),
          detail: "v3 would number a new version where v2 never would",
        });
      } else if (highWater > floor && afterSwitch === undefined) {
        findings.add({
          check: "version_floor",
          ...(path === undefined ? {} : { path }),
          partition,
          key: name,
          expected: String(floor),
          actual: String(highWater),
          detail: "v3 holds back more version numbers than v2 did",
        });
      }
    }
  }
  // the reverse: data the manifest moved that the v2 repositories never showed
  for (const [path, entry] of byPath) {
    if (
      entry.moved !== undefined && DATA_KINDS.has(entry.moved.kind) &&
      !seen.has(path)
    ) {
      findings.add({
        check: "v2_enumeration",
        path,
        partition: entry.moved.partition,
        key: entry.moved.key,
        detail: "the manifest moves data the v2 repositories do not hold",
      });
    }
  }
  durationsMs.v2_enumeration = Math.round(now() - started);

  // the same for every other kind, through each kind's own repository
  if (ports.v2Records !== undefined) {
    started = now();
    const counted = new Map<string, number>();
    const countKey = (kind: string, directory: string) =>
      `${kind}\0${directory}`;
    for await (const record of ports.v2Records(signal)) {
      signal.throwIfAborted();
      bump(`v2.records.${record.kind}`);
      if ("failure" in record) {
        findings.add({
          check: "v2_enumeration",
          detail:
            `the v2 ${record.kind} repository could not list its records: ${record.failure}`,
        });
        continue;
      }
      if ("shadowedBy" in record) {
        seen.add(record.path);
        const entry = byPath.get(record.path);
        if (
          entry?.moved?.kind === record.kind && entry.sha256 === record.sha256
        ) {
          if (findings.notes.length < MISMATCH_LIST_CAP) {
            findings.notes.push({
              check: "v2_enumeration",
              path: record.path,
              detail:
                `moved as it is, though v2's repository reads ${record.shadowedBy} for the same id instead`,
            });
          }
        } else {
          findings.add({
            check: "v2_enumeration",
            path: record.path,
            expected: record.sha256,
            actual: entry?.sha256,
            detail:
              `a ${record.kind} shadowed by ${record.shadowedBy} that the manifest does not move faithfully`,
          });
        }
        continue;
      }
      if ("count" in record) {
        counted.set(countKey(record.kind, record.directory), record.count);
        continue;
      }
      seen.add(record.path);
      const entry = byPath.get(record.path);
      if (entry === undefined) {
        findings.add({
          check: "v2_enumeration",
          path: record.path,
          actual: record.sha256,
          detail:
            `the v2 repositories hold this ${record.kind}, which the manifest does not account for`,
        });
        continue;
      }
      if (entry.excluded?.reason === "excluded_by_operator") continue;
      if (entry.moved?.kind !== record.kind) {
        findings.add({
          check: "v2_enumeration",
          path: record.path,
          expected: record.kind,
          actual: entry.moved?.kind ?? entry.excluded?.reason,
          detail: "the manifest does not move this record as its kind",
        });
        continue;
      }
      if (entry.sha256 !== record.sha256) {
        findings.add({
          check: "v2_enumeration",
          path: record.path,
          expected: record.sha256,
          actual: entry.sha256,
          detail: "the manifest's hash of this record is not v2's bytes",
        });
      }
    }
    // kinds a repository only counts: the manifest moves as many per directory
    const movedCounts = new Map<string, number>();
    for (const [path, entry] of byPath) {
      const kind = entry.moved?.kind;
      if (kind === undefined || DATA_KINDS.has(kind)) continue;
      if (kind === "run_start") {
        const key = countKey(kind, path.slice(0, path.lastIndexOf("/")));
        movedCounts.set(key, (movedCounts.get(key) ?? 0) + 1);
        seen.add(path);
      } else if (kind === "auto_definition") {
        const key = countKey(kind, "auto-definitions");
        movedCounts.set(key, (movedCounts.get(key) ?? 0) + 1);
        seen.add(path);
      }
    }
    for (const key of new Set([...counted.keys(), ...movedCounts.keys()])) {
      if ((counted.get(key) ?? 0) !== (movedCounts.get(key) ?? 0)) {
        const [kind, directory] = key.split("\0");
        findings.add({
          check: "v2_enumeration",
          path: directory,
          expected: String(counted.get(key) ?? 0),
          actual: String(movedCounts.get(key) ?? 0),
          detail: `the v2 repository lists ${
            counted.get(key) ?? 0
          } ${kind} records here, the manifest moves ${
            movedCounts.get(key) ?? 0
          }`,
        });
      }
    }
    for (const [path, entry] of byPath) {
      const kind = entry.moved?.kind;
      if (kind === undefined || DATA_KINDS.has(kind) || seen.has(path)) {
        continue;
      }
      findings.add({
        check: "v2_enumeration",
        path,
        partition: entry.moved!.partition,
        key: entry.moved!.key,
        detail: `the manifest moves a ${kind} no v2 repository holds`,
      });
    }
    durationsMs.v2_records = Math.round(now() - started);
  }

  return {
    ok: findings.count === 0,
    mismatches: findings.listed,
    notes: findings.notes,
    unlisted: findings.unlisted,
    checked,
    durationsMs,
  };
}

function canonicalTags(tags: Readonly<Record<string, string>>): string {
  return JSON.stringify(
    Object.keys(tags).sort().map((key) => [key, tags[key]]),
  );
}

/** how a name at the v2 datastore's root is handled; undefined refuses */
export type RootEntryClass =
  | { readonly kind: "synced" }
  | { readonly kind: "excluded"; readonly reason: string };

/** a covered root name may appear after the walk: the run's own directory does */
export function rootCoverageMismatches(
  names: readonly string[],
  classify: (name: string) => RootEntryClass | undefined,
): MigrationMismatch[] {
  const mismatches: MigrationMismatch[] = [];
  for (const name of [...names].sort()) {
    if (classify(name) !== undefined) continue;
    mismatches.push({
      check: "v2_enumeration",
      path: name,
      detail:
        "the v2 datastore holds this at its root, and no rule says whether it moves",
    });
  }
  return mismatches;
}
