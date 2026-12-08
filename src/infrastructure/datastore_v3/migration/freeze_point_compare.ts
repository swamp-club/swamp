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

import type { FrozenEntry, V2BucketFreezePoint } from "./v2_bucket_reader.ts";

export type FreezePointChangeKind =
  | "namespace"
  | "fingerprint"
  | "index_object"
  | "entry"
  | "control_plane"
  | "root_control_plane";

export interface FreezePointChange {
  readonly kind: FreezePointChangeKind;
  /** the index object, entry relPath or control-plane key that changed */
  readonly key: string;
  readonly detail: string;
}

export class RehearsalFreezePointError extends Error {
  constructor() {
    super(
      "Only an authoritative freeze point, read under the freeze, can tell a late write: a rehearsal's was read while v2 was open",
    );
    this.name = "RehearsalFreezePointError";
  }
}

/**
 * Every way the remote now differs from what was frozen; empty means no late
 * write that v2 would serve. `now` is a fresh read through the same members.
 */
export function compareFreezePoint(
  frozen: V2BucketFreezePoint,
  now: V2BucketFreezePoint,
): FreezePointChange[] {
  if (frozen.mode !== "authoritative") throw new RehearsalFreezePointError();
  const changes: FreezePointChange[] = [];
  // a read of another namespace proves nothing about this one
  if (frozen.namespace !== now.namespace) {
    changes.push({
      kind: "namespace",
      key: "",
      detail: `${frozen.namespace ?? "(root)"} -> ${now.namespace ?? "(root)"}`,
    });
  }
  if (frozen.fingerprint !== now.fingerprint) {
    changes.push({
      kind: "fingerprint",
      key: "",
      detail: `${frozen.fingerprint} -> ${now.fingerprint}`,
    });
  }
  // present on one side only is a change: its key set moves with the layout
  if (
    (frozen.indexVersions === undefined) !== (now.indexVersions === undefined)
  ) {
    changes.push({
      kind: "index_object",
      key: "",
      detail: frozen.indexVersions === undefined
        ? "index object versions appeared"
        : "index object versions disappeared",
    });
  }
  compareMaps(
    "index_object",
    frozen.indexVersions ?? {},
    now.indexVersions ?? {},
    (a, b) => a === b ? undefined : `version ${a} -> ${b}`,
    changes,
  );
  compareMaps(
    "entry",
    byRelPath(frozen.entries),
    byRelPath(now.entries),
    entryDifference,
    changes,
  );
  compareMaps(
    "control_plane",
    frozen.controlPlane,
    now.controlPlane,
    planeDifference,
    changes,
  );
  compareMaps(
    "root_control_plane",
    frozen.rootControlPlane ?? {},
    now.rootControlPlane ?? {},
    planeDifference,
    changes,
  );
  return changes.sort((a, b) =>
    a.kind === b.kind
      ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
      : (a.kind < b.kind ? -1 : 1)
  );
}

function compareMaps<T>(
  kind: FreezePointChangeKind,
  frozen: Readonly<Record<string, T>>,
  now: Readonly<Record<string, T>>,
  differ: (a: T, b: T) => string | undefined,
  changes: FreezePointChange[],
): void {
  for (const key of Object.keys(frozen)) {
    if (!Object.hasOwn(now, key)) {
      changes.push({ kind, key, detail: "removed" });
      continue;
    }
    const detail = differ(frozen[key], now[key]);
    if (detail !== undefined) changes.push({ kind, key, detail });
  }
  for (const key of Object.keys(now)) {
    if (!Object.hasOwn(frozen, key)) {
      changes.push({ kind, key, detail: "added" });
    }
  }
}

function byRelPath(
  entries: readonly FrozenEntry[],
): Record<string, FrozenEntry> {
  const map: Record<string, FrozenEntry> = {};
  for (const entry of entries) map[entry.relPath] = entry;
  return map;
}

function entryDifference(a: FrozenEntry, b: FrozenEntry): string | undefined {
  const parts: string[] = [];
  if (a.objectKey !== b.objectKey) parts.push("object key");
  if (a.size !== b.size) parts.push("size");
  if (a.sha256 !== b.sha256) parts.push("sha256");
  // the only signal for an upload whose index commit never ran
  if (a.version !== b.version) {
    parts.push(
      a.version === undefined
        ? "object appeared"
        : b.version === undefined
        ? "object vanished"
        : "object version",
    );
  }
  return parts.length === 0 ? undefined : parts.join(", ");
}

function planeDifference(
  a: { readonly sha256: string; readonly version?: string },
  b: { readonly sha256: string; readonly version?: string },
): string | undefined {
  if (a.sha256 !== b.sha256) return "content";
  // a rewrite of the same bytes is still a write
  if (
    a.version !== undefined && b.version !== undefined &&
    a.version !== b.version
  ) {
    return "version";
  }
  return undefined;
}
