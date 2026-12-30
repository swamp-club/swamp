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
  PartitionKey,
  partitionOf,
} from "../../domain/datastore_v3/partition_key.ts";
import {
  setRefusedDefinitions,
  type StoppedCreate,
} from "../persistence/refused_definitions.ts";
import type { V3Datastore } from "./v3_datastore.ts";

/**
 * which creates were refused for good, and whether data of theirs landed, by
 * this checkout's own copy: serve is never asked. A definition the log has had
 * is not refused, so one deleted since is never taken for one
 */
export async function refreshRefusedDefinitions(
  handle: Pick<
    V3Datastore,
    "repoDir" | "namespace" | "commitStore" | "outbox"
  >,
): Promise<void> {
  const { namespace, commitStore, outbox } = handle;
  const ids = new Set<string>();
  const withoutData = new Set<string>();
  const stopped = new Map<string, StoppedCreate>();
  const known: string[] = [];
  for (const create of await outbox.refusedCreates(namespace)) {
    const { id, kind, type } = create;
    const landed = async (partition: PartitionKey) =>
      (await commitStore.head(namespace, partition)).seq > 0;
    if (await landed(partitionOf({ kind: "definition", id }))) {
      known.push(id);
      continue;
    }
    if (kind === "stopped") {
      stopped.set(id, create);
      continue;
    }
    ids.add(id);
    // without its type its data cannot be looked for, and is left out too
    if (
      type === undefined || !await landed(PartitionKey.forModel(type, id))
    ) withoutData.add(id);
  }
  setRefusedDefinitions(handle.repoDir, namespace, {
    ids,
    withoutData,
    stopped,
  });
  if (known.length > 0) await outbox.forgetRefusedCreates(namespace, known);
}
