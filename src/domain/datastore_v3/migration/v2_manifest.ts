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

import { isCarriedControlKey } from "../../datastore/control_plane_carry.ts";
import { markErrorPaths } from "../../errors.ts";
import {
  ALWAYS_LOCAL_SUBDIRS,
  isCatalogFileName,
  isRepoLocalStreamSubdir,
  isRunLogFile,
  SALVAGED_V2_DATA_DIR,
} from "../../datastore/datastore_config.ts";

export const V2_MOVED_KINDS = [
  "data_raw",
  "data_metadata",
  "data_latest",
  "output",
  "definition_evaluated",
  "workflow_evaluated",
  "run_record",
  "run_start",
  "run_snapshot",
  "auto_definition",
  "config_definition",
  "config_workflow",
  "config_vault",
  "lockfile",
  // serve's control plane: copied file by file into the target's _control,
  // never committed, so it has no partition
  "control_plane",
] as const;

export type V2MovedKind = typeof V2_MOVED_KINDS[number];

export const V2_EXCLUSION_REASONS = [
  "pending_version",
  "incomplete_version",
  "legacy_metadata",
  "metadata_name_mismatch",
  "version_floor",
  "lock",
  "temp",
  "catalog",
  "catalog_writers",
  "orphan_run_snapshot",
  "stream_directory",
  "always_local",
  "run_log",
  "excluded_by_operator",
  "unrecognised",
] as const;

export type V2ExclusionReason = typeof V2_EXCLUSION_REASONS[number];

/** a migration refuses while any entry carries one of these */
export const REFUSING_EXCLUSIONS: ReadonlySet<V2ExclusionReason> = new Set([
  "legacy_metadata",
  "metadata_name_mismatch",
  "unrecognised",
]);

export interface V2Fingerprint {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs?: number;
  readonly ino?: number;
}

export interface V2DataCoordinates {
  readonly type: string;
  readonly modelId: string;
  readonly name: string;
  /** absent for a name's latest marker and its version floor */
  readonly version?: number;
}

export interface V2MovedRecord {
  readonly kind: V2MovedKind;
  /** the v3 PartitionKey, once the record's partition is known */
  readonly partition?: string;
  /** the v3 RecordKey; v3 keys mirror v2's relative paths */
  readonly key: string;
}

export interface V2Exclusion {
  readonly reason: V2ExclusionReason;
  readonly detail?: string;
}

export interface V2ManifestEntry {
  /** relative to the v2 datastore root, "/"-separated */
  readonly path: string;
  readonly moved?: V2MovedRecord;
  readonly excluded?: V2Exclusion;
  readonly fingerprint: V2Fingerprint;
  readonly sha256?: string;
  readonly data?: V2DataCoordinates;
}

export type V2Classification =
  | {
    readonly moved: { readonly kind: V2MovedKind };
    readonly data?: V2DataCoordinates;
  }
  | {
    readonly excluded: V2Exclusion;
    readonly data?: V2DataCoordinates;
  };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = /^[1-9][0-9]*$/;
const VERSION_FLOOR_SUFFIX = "..version-floor";
const LOCK_NAMES = new Set([".lock", ".datastore.lock"]);
const LOCK_DIRS = new Set(["workflow-run-claims", "lock-queues"]);

function excluded(
  reason: V2ExclusionReason,
  detail?: string,
  data?: V2DataCoordinates,
): V2Classification {
  return {
    excluded: detail === undefined ? { reason } : { reason, detail },
    ...(data !== undefined ? { data } : {}),
  };
}

function moved(
  kind: V2MovedKind,
  data?: V2DataCoordinates,
): V2Classification {
  return { moved: { kind }, ...(data !== undefined ? { data } : {}) };
}

/** shared by walk and verifier; what only the freeze knows the caller applies */
export function classifyV2Path(path: string): V2Classification {
  const segments = path.split("/");
  const top = segments[0];
  const base = segments[segments.length - 1];
  if (base === ".DS_Store") return excluded("always_local", "a Finder file");
  if (top === CONTROL_PLANE_DIR) {
    if (base.endsWith(".tmp")) return excluded("temp");
    // v2 never namespaces its control plane: ns/ means v3 has written here
    if (segments[1] === "ns") {
      return excluded("unrecognised", "a v3 control plane inside v2's");
    }
    if (segments.length < 2) return excluded("unrecognised");
    // the one carry rule every move of a plane uses
    if (!isCarriedControlKey(segments.slice(1).join("/"))) {
      return excluded(
        "always_local",
        "a control-plane record that stays with the old datastore: a dead serve's active runs or a datastore's own bookkeeping",
      );
    }
    return moved("control_plane");
  }
  if (isRepoLocalStreamSubdir(top)) return excluded("stream_directory");
  if ((ALWAYS_LOCAL_SUBDIRS as readonly string[]).includes(top)) {
    return excluded("always_local");
  }
  if (LOCK_NAMES.has(base) || LOCK_DIRS.has(top)) return excluded("lock");
  if (segments.includes(".catalog-writers")) return excluded("catalog_writers");
  if (top === "data" && segments.length === 2 && isCatalogFileName(base)) {
    return excluded("catalog");
  }
  // the per-workflow run index is derived from the runs, and its .lock is an
  // flock file left on disk after release, so neither is a held lock
  if (
    top === "workflow-runs" && segments.length === 3 &&
    base.startsWith(".runs-index.")
  ) {
    return excluded("catalog", "run index, rebuilt from the runs");
  }
  if (base.endsWith(".tmp")) return excluded("temp");
  if (segments.length >= 2 && isRunLogFile(top, base)) {
    return excluded("run_log");
  }
  switch (top) {
    case "data":
      return classifyData(segments);
    case "outputs":
      return base.endsWith(".yaml") && segments.length >= 4
        ? moved("output")
        : excluded("unrecognised");
    case "definitions-evaluated":
      return base.endsWith(".yaml") && segments.length >= 3
        ? moved("definition_evaluated")
        : excluded("unrecognised");
    case "workflows-evaluated":
      if (
        segments.length === 4 && segments[1] === "runs" &&
        base === "evaluated-workflow.yaml"
      ) {
        return moved("run_snapshot");
      }
      return segments.length === 2 && base.startsWith("workflow-") &&
          base.endsWith(".yaml")
        ? moved("workflow_evaluated")
        : excluded("unrecognised");
    case "workflow-runs":
      if (
        segments.length === 3 && base.startsWith("workflow-run-") &&
        base.endsWith(".yaml")
      ) {
        return moved("run_record");
      }
      return segments.length === 5 && segments[2] === "starts" &&
          base.endsWith(".yaml")
        ? moved("run_start")
        : excluded("unrecognised");
    case "auto-definitions":
      return base.endsWith(".yaml") && segments.length >= 3
        ? moved("auto_definition")
        : excluded("unrecognised");
    case "config":
      return classifyConfig(segments);
    default:
      return excluded("unrecognised");
  }
}

function classifyData(segments: readonly string[]): V2Classification {
  const at = segments.findIndex((segment, i) => i > 1 && UUID.test(segment));
  if (at < 0 || segments.length < at + 2) return excluded("unrecognised");
  const type = segments.slice(1, at).join("/");
  const modelId = segments[at].toLowerCase();
  const rest = segments.slice(at + 1);
  if (rest.length === 1 && rest[0].endsWith(VERSION_FLOOR_SUFFIX)) {
    const name = rest[0].slice(0, -VERSION_FLOOR_SUFFIX.length);
    return excluded("version_floor", undefined, { type, modelId, name });
  }
  if (rest.length === 2 && rest[1] === "latest") {
    return moved("data_latest", { type, modelId, name: rest[0] });
  }
  if (rest.length === 3) {
    const [name, version, file] = rest;
    if (!VERSION.test(version)) {
      return excluded("unrecognised", `version directory ${version}`);
    }
    const data = { type, modelId, name, version: Number(version) };
    if (file === "raw") return moved("data_raw", data);
    if (file === "metadata.yaml") return moved("data_metadata", data);
  }
  return excluded("unrecognised");
}

function classifyConfig(segments: readonly string[]): V2Classification {
  if (segments.length === 2 && segments[1] === "upstream_extensions.json") {
    return moved("lockfile");
  }
  // a managed-config checkout keeps its pulled extension sources here
  if (segments[1] === "pulled-extensions") return excluded("always_local");
  if (!segments[segments.length - 1].endsWith(".yaml")) {
    return excluded("unrecognised");
  }
  switch (segments[1]) {
    case "models":
      return segments.length >= 4
        ? moved("config_definition")
        : excluded("unrecognised");
    case "workflows":
      return segments.length === 3
        ? moved("config_workflow")
        : excluded("unrecognised");
    case "vaults":
      return segments.length >= 4
        ? moved("config_vault")
        : excluded("unrecognised");
    default:
      return excluded("unrecognised");
  }
}

export interface V2ManifestCounts {
  readonly moved: Readonly<Record<V2MovedKind, number>>;
  readonly excluded: Readonly<Record<V2ExclusionReason, number>>;
}

export interface V2ManifestDelta {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
}

export class V2Manifest {
  readonly #entries: ReadonlyMap<string, V2ManifestEntry>;

  private constructor(entries: ReadonlyMap<string, V2ManifestEntry>) {
    this.#entries = entries;
  }

  static fromEntries(entries: readonly V2ManifestEntry[]): V2Manifest {
    const byPath = new Map<string, V2ManifestEntry>();
    for (const entry of entries) {
      assertEntry(entry);
      if (byPath.has(entry.path)) {
        throw markErrorPaths(
          new Error(`The v2 manifest lists ${entry.path} twice`),
          [entry.path],
        );
      }
      byPath.set(entry.path, entry);
    }
    return new V2Manifest(
      new Map([...byPath].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
    );
  }

  entries(): readonly V2ManifestEntry[] {
    return [...this.#entries.values()];
  }

  get(path: string): V2ManifestEntry | undefined {
    return this.#entries.get(path);
  }

  get size(): number {
    return this.#entries.size;
  }

  moved(): readonly V2ManifestEntry[] {
    return this.entries().filter((entry) => entry.moved !== undefined);
  }

  excluded(): readonly V2ManifestEntry[] {
    return this.entries().filter((entry) => entry.excluded !== undefined);
  }

  refusals(): readonly V2ManifestEntry[] {
    return this.excluded().filter((entry) =>
      REFUSING_EXCLUSIONS.has(entry.excluded!.reason)
    );
  }

  counts(): V2ManifestCounts {
    const moved = Object.fromEntries(
      V2_MOVED_KINDS.map((kind) => [kind, 0]),
    ) as Record<V2MovedKind, number>;
    const excluded = Object.fromEntries(
      V2_EXCLUSION_REASONS.map((reason) => [reason, 0]),
    ) as Record<V2ExclusionReason, number>;
    for (const entry of this.#entries.values()) {
      if (entry.moved !== undefined) moved[entry.moved.kind]++;
      else excluded[entry.excluded!.reason]++;
    }
    return { moved, excluded };
  }

  /** by fingerprint, and by sha256 where both sides read the bytes */
  delta(newer: V2Manifest): V2ManifestDelta {
    const added: string[] = [];
    const changed: string[] = [];
    const removed: string[] = [];
    for (const [path, entry] of newer.#entries) {
      const before = this.#entries.get(path);
      if (before === undefined) added.push(path);
      else if (differs(before, entry)) changed.push(path);
    }
    for (const path of this.#entries.keys()) {
      if (!newer.#entries.has(path)) removed.push(path);
    }
    return { added, changed, removed };
  }

  toJSON(): { readonly v: 1; readonly entries: readonly V2ManifestEntry[] } {
    return { v: 1, entries: this.entries() };
  }

  static fromJSON(json: unknown): V2Manifest {
    if (
      typeof json !== "object" || json === null ||
      (json as { v?: unknown }).v !== 1 ||
      !Array.isArray((json as { entries?: unknown }).entries)
    ) {
      throw new Error("Not a v2 manifest (expected { v: 1, entries: [...] })");
    }
    return V2Manifest.fromEntries(
      (json as { entries: V2ManifestEntry[] }).entries,
    );
  }
}

function differs(before: V2ManifestEntry, after: V2ManifestEntry): boolean {
  if (
    before.sha256 !== undefined && after.sha256 !== undefined &&
    before.sha256 !== after.sha256
  ) {
    return true;
  }
  const a = before.fingerprint;
  const b = after.fingerprint;
  return a.size !== b.size || a.mtimeMs !== b.mtimeMs ||
    a.ctimeMs !== b.ctimeMs || a.ino !== b.ino;
}

function assertEntry(entry: V2ManifestEntry): void {
  if (
    typeof entry.path !== "string" || entry.path.length === 0 ||
    entry.path.startsWith("/") || entry.path.split("/").includes("..")
  ) {
    throw markErrorPaths(
      new Error(`A v2 manifest path must be relative: ${entry.path}`),
      [entry.path],
    );
  }
  if ((entry.moved === undefined) === (entry.excluded === undefined)) {
    throw markErrorPaths(
      new Error(
        `A v2 manifest entry is either moved or excluded: ${entry.path}`,
      ),
      [entry.path],
    );
  }
  if (
    entry.moved !== undefined && !V2_MOVED_KINDS.includes(entry.moved.kind)
  ) {
    throw markErrorPaths(new Error(`Unknown moved kind for ${entry.path}`), [
      entry.path,
    ]);
  }
  if (
    entry.excluded !== undefined &&
    !V2_EXCLUSION_REASONS.includes(entry.excluded.reason)
  ) {
    throw markErrorPaths(
      new Error(`Unknown exclusion reason for ${entry.path}`),
      [entry.path],
    );
  }
}

export const CONTROL_PLANE_DIR = "_control";
const WALKED_LOCK_DIRS = ["server-token-locks", "workflow-run-claims"];
const HEALTH_CHECK_PREFIX = ".swamp-health-check-";

/** a name at the v2 datastore's root: walked, or left in place for a reason */
export type V2RootEntry =
  | { readonly kind: "walked" }
  | {
    readonly kind: "excluded";
    readonly reason: V2ExclusionReason;
    readonly detail: string;
  };

const STAYS_IN_CHECKOUT = "stays in the checkout, where v3 reads it too";
const ROOT_EXCLUSIONS: Readonly<Record<string, V2RootEntry>> = {
  ".datastore.lock": {
    kind: "excluded",
    reason: "lock",
    detail: "v2's global lock",
  },
  ".DS_Store": {
    kind: "excluded",
    reason: "always_local",
    detail: "a Finder file",
  },
  // a shared datastore's writer registry, which v2 keeps at its root
  ".catalog-writers": {
    kind: "excluded",
    reason: "catalog_writers",
    detail:
      "the shared datastore's catalog writer registry, rebuilt from the data",
  },
  ".catalog-export.json": {
    kind: "excluded",
    reason: "catalog",
    detail: "a catalog export, rebuilt from the data",
  },
  "datastore-format.json": {
    kind: "excluded",
    reason: "catalog",
    detail: "the v2 format marker",
  },
  "run_tracker.db": {
    kind: "excluded",
    reason: "always_local",
    detail: STAYS_IN_CHECKOUT,
  },
  "run_tracker.db-wal": {
    kind: "excluded",
    reason: "always_local",
    detail: STAYS_IN_CHECKOUT,
  },
  "run_tracker.db-shm": {
    kind: "excluded",
    reason: "always_local",
    detail: STAYS_IN_CHECKOUT,
  },
  "_extension_catalog.db": {
    kind: "excluded",
    reason: "catalog",
    detail: "rebuilt from installed extensions",
  },
  "_extension_catalog.db-wal": {
    kind: "excluded",
    reason: "catalog",
    detail: "rebuilt from installed extensions",
  },
  "_extension_catalog.db-shm": {
    kind: "excluded",
    reason: "catalog",
    detail: "rebuilt from installed extensions",
  },
  "_read_model_v3": {
    kind: "excluded",
    reason: "catalog",
    detail: "a v3 read model, rebuilt from the log",
  },
  "_catalog_v3.db": {
    kind: "excluded",
    reason: "catalog",
    detail: "a v3 catalog, rebuilt from the log",
  },
  "deno-runner": {
    kind: "excluded",
    reason: "always_local",
    detail: "an extension's own cached runtime; " + STAYS_IN_CHECKOUT,
  },
  "migrate-v3": {
    kind: "excluded",
    reason: "always_local",
    detail: "this migration's own run records",
  },
  // a pid file outlives a serve that crashed; the process scan refuses a live one
  "serve.pid": {
    kind: "excluded",
    reason: "always_local",
    detail: "a serve's pid file",
  },
  "serve.pid.json": {
    kind: "excluded",
    reason: "always_local",
    detail: "an older swamp's pid file",
  },
  "_output_summaries": {
    kind: "excluded",
    reason: "catalog",
    detail: "the output summary index, never synced; " + STAYS_IN_CHECKOUT,
  },
  "retention-last-attempt.json": {
    kind: "excluded",
    reason: "always_local",
    detail: "the retention pass's hourly gate",
  },
  "serve.yaml": {
    kind: "excluded",
    reason: "always_local",
    detail: "serve's config, with its federation block; " + STAYS_IN_CHECKOUT,
  },
  "_datastore_v3_copies": {
    kind: "excluded",
    reason: "catalog",
    detail: "v3 local copies, rebuilt",
  },
};

/** swamp's own local directories at a checkout's .swamp root */
const LOCAL_ROOT_DIRS = [
  "pulled-extensions",
  "webhook-bundles",
  "audit-sink-bundles",
  "event-source-bundles",
  "audit-wal",
  "app-dev",
  "definitions",
  "workflows",
  "vault",
  "inputs",
  "inputs-evaluated",
  "resources",
  "datastore-bundles",
  "cache",
  "start",
  "pre-v3-records",
  SALVAGED_V2_DATA_DIR,
  "managed-config-lockfile-unpublished",
  "repos",
  "deno",
  "deno-cache",
  "source",
  "log",
  "workspaces",
  "litestream",
  "worker-daemon-cache",
  "lock-queues",
];

/**
 * one table for the walk and the verifier; undefined is a name no rule
 * covers, which refuses the migration
 */
export function classifyV2RootName(
  name: string,
  walked: readonly string[],
): V2RootEntry | undefined {
  // a lock directory outlives its locks: only a .lock file inside is held
  if (
    walked.includes(name) || name === CONTROL_PLANE_DIR ||
    WALKED_LOCK_DIRS.includes(name)
  ) {
    return { kind: "walked" };
  }
  const known = Object.hasOwn(ROOT_EXCLUSIONS, name)
    ? ROOT_EXCLUSIONS[name]
    : undefined;
  if (known !== undefined) return known;
  // a health probe's file, left when its own remove failed
  if (name.startsWith(HEALTH_CHECK_PREFIX)) {
    return {
      kind: "excluded",
      reason: "temp",
      detail: "a health probe's file",
    };
  }
  if (LOCAL_ROOT_DIRS.includes(name)) {
    return {
      kind: "excluded",
      reason: "always_local",
      detail: STAYS_IN_CHECKOUT,
    };
  }
  return undefined;
}

const RUN_SNAPSHOT =
  /^workflows-evaluated\/runs\/([^/]+)\/evaluated-workflow\.yaml$/;
const RUN_RECORD = /^workflow-runs\/[^/]+\/workflow-run-(.+)\.yaml$/;

/**
 * a run's snapshot is written before its record, so a run killed between the
 * two leaves a snapshot no run names; v2 sweeps these, so they stay behind
 */
export function excludeOrphanRunSnapshots(
  entries: readonly V2ManifestEntry[],
): V2ManifestEntry[] {
  const runs = new Set<string>();
  for (const entry of entries) {
    if (entry.moved?.kind !== "run_record") continue;
    const id = RUN_RECORD.exec(entry.path)?.[1];
    if (id !== undefined) runs.add(id);
  }
  return entries.map((entry) => {
    if (entry.moved?.kind !== "run_snapshot") return entry;
    const id = RUN_SNAPSHOT.exec(entry.path)?.[1];
    if (id === undefined || runs.has(id)) return entry;
    return {
      path: entry.path,
      excluded: {
        reason: "orphan_run_snapshot",
        detail:
          `the snapshot of run ${id}, which no run record names; v2 sweeps these`,
      },
      fingerprint: entry.fingerprint,
      ...(entry.sha256 !== undefined ? { sha256: entry.sha256 } : {}),
    };
  });
}
