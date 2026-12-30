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
import type { RefusedCreate } from "../../domain/datastore_v3/refused_create.ts";
import { UserError } from "../../domain/errors.ts";
import { getSwampLogger } from "../logging/logger.ts";
import {
  markRefusedUnknown,
  type RefusedDefinitions,
  setRefusedDefinitions,
  startRefusedRead,
  type StoppedCreate,
} from "../persistence/refused_definitions.ts";
import type { V3Datastore } from "./v3_datastore.ts";

const logger = getSwampLogger(["datastore", "v3", "refused-creates"]);

type RefreshStore = Pick<
  V3Datastore,
  "repoDir" | "namespace" | "commitStore" | "outbox"
>;

/**
 * which creates were refused for good, and whether data of theirs landed, by
 * this checkout's own copy: serve is never asked. A definition the log has had
 * is not refused, so one deleted since is never taken for one.
 *
 * a reader goes on without an outbox it cannot read; every other failure, and
 * every failure of a writer, stops the command
 */
export async function refreshRefusedDefinitions(
  handle: RefreshStore,
  { reader = false }: { readonly reader?: boolean } = {},
): Promise<void> {
  const { repoDir, namespace, outbox } = handle;
  const read = startRefusedRead();
  let creates: readonly RefusedCreate[];
  try {
    creates = await outbox.refusedCreates(namespace);
  } catch (error) {
    const first = markRefusedUnknown(repoDir, namespace, read);
    if (!reader || error instanceof UserError) throw error;
    if (first) {
      const cause = error instanceof Error ? error.message : String(error);
      logger
        .warn`Could not read this checkout's queue of unsent changes, so behaviors the datastore refused may be shown. Prune and other writes are refused until this is fixed: ${cause}`;
    }
    return;
  }
  let known: readonly string[];
  try {
    const { landed, ...refused } = await judged(handle, creates);
    known = landed;
    setRefusedDefinitions(repoDir, namespace, refused, read);
  } catch (error) {
    markRefusedUnknown(repoDir, namespace, read);
    throw error;
  }
  if (known.length === 0) return;
  try {
    await outbox.forgetRefusedCreates(namespace, known);
  } catch (error) {
    // the log says the same of them at the next read
    logger.debug`Could not record which refused creates have landed: ${error}`;
  }
}

/**
 * also after a resend cut short, which may have refused some: its own error is
 * the one to report, and a failed read leaves the list unknown
 */
export async function resendThenRefresh(
  handle: RefreshStore,
  resend: () => Promise<void>,
): Promise<void> {
  try {
    await resend();
  } finally {
    try {
      await refreshRefusedDefinitions(handle);
    } catch (error) {
      logger
        .debug`Could not read which creates were refused after a resend: ${error}`;
    }
  }
}

async function judged(
  { namespace, commitStore }: RefreshStore,
  creates: readonly RefusedCreate[],
): Promise<RefusedDefinitions & { readonly landed: readonly string[] }> {
  const ids = new Set<string>();
  const withoutData = new Set<string>();
  const stopped = new Map<string, StoppedCreate>();
  const known: string[] = [];
  for (const create of creates) {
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
  return { ids, withoutData, stopped, landed: known };
}
