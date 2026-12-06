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
  type AggregateResourceResolver,
  baseDataReadAccessOf,
  baseRecordReadAccessOf,
  partitionReadAccessOf,
  type RequiredAccess,
} from "../../../domain/datastore_v3/commit_authorization.ts";
import type {
  CompactedBaseEntry,
  CompactedPartitionMarks,
} from "../../../domain/datastore_v3/commit_store.ts";
import type { ObservedBaseEntry } from "../../../domain/datastore_v3/observed_base.ts";
import { modelRecordKind } from "../../../domain/datastore_v3/intent_key_paths.ts";
import { PartitionKey } from "../../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../../domain/datastore_v3/record_key.ts";

/** the store a base is read from: its partitions' marks come from it too */
export interface BaseMarksSource {
  compactedPartition(
    namespace: string,
    key: PartitionKey,
  ): Promise<CompactedPartitionMarks | undefined>;
}

/** decides one caller's reads; undefined projects the base whole */
export interface BaseReadFilter {
  readonly resolver: AggregateResourceResolver;
  mayRead(required: readonly RequiredAccess[]): boolean;
}

/** a compacted partition's entry, with its data names' marks only when the caller may read its data */
export async function projectCompactedPartition(
  namespace: string,
  partition: PartitionKey,
  marks: BaseMarksSource,
  filter: BaseReadFilter | undefined,
): Promise<ObservedBaseEntry | undefined> {
  const found = await marks.compactedPartition(namespace, partition);
  if (found === undefined) return undefined;
  const names = found.names.length > 0 &&
      (filter === undefined ||
        filter.mayRead(
          await baseDataReadAccessOf(partition, filter.resolver),
        ))
    ? found.names
    : [];
  return {
    kind: "partition",
    namespace,
    partition: partition.toString(),
    seq: found.seq,
    names,
  };
}

/**
 * what a stream may reuse across entries: parsed partition keys for its whole
 * life, and access decisions only for as long as the one filter they were made under
 */
export interface ProjectionCache {
  readonly partitions: Map<string, PartitionKey>;
  readonly decisions: Map<string, boolean>;
}

// the inputs a non-partition entry's required access is computed from, or
// undefined where the key itself decides it (config and definition partitions)
function decisionKey(
  entry: CompactedBaseEntry,
  owner: string,
  partition: PartitionKey,
): string | undefined {
  if (entry.kind !== "record" && entry.kind !== "file") return `data\0${owner}`;
  const identity = partition.identity;
  switch (identity.kind) {
    case "model":
      return `record\0${owner}\0${
        modelRecordKind(
          { type: identity.type, id: identity.id },
          RecordKey.create(entry.key),
        ) ?? "none"
      }`;
    case "run":
    case "lockfile":
      return `record\0${owner}`;
    default:
      return undefined;
  }
}

/**
 * The entries to send for `entry`: none when the caller may not read it, else
 * the entry, after its partition's when that was not sent yet. Every mark is
 * read from `marks`, the store the entry itself came from.
 */
export async function projectBaseEntry(
  entry: CompactedBaseEntry,
  announced: Set<string>,
  marks: BaseMarksSource,
  filter: BaseReadFilter | undefined,
  cache?: ProjectionCache,
): Promise<ObservedBaseEntry[] | undefined> {
  if (entry.kind === "partition") {
    const partition = PartitionKey.parse(entry.partition);
    if (
      filter !== undefined &&
      !filter.mayRead(await partitionReadAccessOf(partition, filter.resolver))
    ) {
      return undefined;
    }
    const found = await projectCompactedPartition(
      entry.namespace,
      partition,
      marks,
      filter,
    );
    if (found === undefined) return undefined;
    announced.add(entry.partition);
    return [found];
  }
  const owner = entry.kind === "file" ? entry.ownership.owner : entry.partition;
  let partition = cache?.partitions.get(owner);
  if (partition === undefined) {
    partition = PartitionKey.parse(owner);
    cache?.partitions.set(owner, partition);
  }
  if (filter !== undefined) {
    const key = cache === undefined
      ? undefined
      : decisionKey(entry, owner, partition);
    let readable = key === undefined ? undefined : cache?.decisions.get(key);
    if (readable === undefined) {
      const required = entry.kind === "record" || entry.kind === "file"
        ? await baseRecordReadAccessOf(
          partition,
          RecordKey.create(entry.key),
          filter.resolver,
        )
        : await baseDataReadAccessOf(partition, filter.resolver);
      readable = filter.mayRead(required);
      if (key !== undefined) cache?.decisions.set(key, readable);
    }
    if (!readable) return undefined;
  }
  if (announced.has(owner)) return [entry];
  announced.add(owner);
  const found = await projectCompactedPartition(
    entry.namespace,
    partition,
    marks,
    filter,
  );
  return found === undefined ? [entry] : [found, entry];
}
