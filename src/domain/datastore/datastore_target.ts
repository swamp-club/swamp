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

import { createHash } from "node:crypto";

/** where a repository's records go, with every config expression resolved */
export interface DatastoreTarget {
  readonly type: string;
  readonly datastorePath: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly namespace?: string;
}

/**
 * any config difference makes two targets differ, a tuning key included: taking
 * one datastore for two costs a redundant push, two for one loses the records
 */
export function isSameDatastoreTarget(
  a: DatastoreTarget,
  b: DatastoreTarget,
): boolean {
  return a.type === b.type &&
    a.datastorePath === b.datastorePath &&
    (a.namespace ?? "") === (b.namespace ?? "") &&
    canonical(a.config) === canonical(b.config);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const members = Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, member]) => `${JSON.stringify(key)}:${canonical(member)}`);
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** the settings that say which bucket a first-party type reaches */
const BUCKET_LOCATION_KEYS: Readonly<Record<string, readonly string[]>> = {
  "@swamp/s3-datastore": ["bucket", "prefix", "endpoint"],
  "@swamp/gcs-datastore": ["bucket", "prefix", "apiEndpoint"],
};

/**
 * names the remote a local cache belongs to; the namespace is left out, since
 * one cache holds them all. A type not listed above counts its whole config, so
 * the caller masks its sensitive fields first
 */
export function datastoreLocationKey(
  type: string,
  config: Record<string, unknown>,
): string {
  const keys = BUCKET_LOCATION_KEYS[type];
  const location = keys === undefined
    ? config
    : Object.fromEntries(keys.map((key) => [key, config[key] || undefined]));
  return createHash("sha256")
    .update(canonical([type, location]))
    .digest("hex")
    .slice(0, 16);
}
