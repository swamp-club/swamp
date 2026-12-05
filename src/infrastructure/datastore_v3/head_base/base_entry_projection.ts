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
 * The entries to send for `entry`: none when the caller may not read it, else
 * the entry, after its partition's when that was not sent yet. Every mark is
 * read from `marks`, the store the entry itself came from.
 */
export async function projectBaseEntry(
  entry: CompactedBaseEntry,
  announced: Set<string>,
  marks: BaseMarksSource,
  filter: BaseReadFilter | undefined,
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
  const partition = PartitionKey.parse(owner);
  if (filter !== undefined) {
    const required = entry.kind === "record" || entry.kind === "file"
      ? await baseRecordReadAccessOf(
        partition,
        RecordKey.create(entry.key),
        filter.resolver,
      )
      : await baseDataReadAccessOf(partition, filter.resolver);
    if (!filter.mayRead(required)) return undefined;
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
