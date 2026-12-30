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

import { parse as parseYaml } from "@std/yaml";
import { join } from "@std/path";
import type { PutOp } from "../../domain/datastore_v3/op.ts";
import { autoDefinitionFacts } from "../../domain/datastore_v3/refused_create.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import { Definition } from "../../domain/definitions/definition.ts";
import {
  restoreNamespace,
  SOLO_NAMESPACE,
} from "../../domain/data/namespace.ts";
import type {
  RefusedCreateFound,
  RefusedCreateRecovery,
} from "../../domain/definitions/refused_create_recovery.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { getSwampLogger } from "../logging/logger.ts";
import {
  refusedDefinitionsOf,
  refusedUnknownError,
} from "../persistence/refused_definitions.ts";
import { v3CacheRoot, type V3Datastore } from "./v3_datastore.ts";

const logger = getSwampLogger(["datastore", "v3", "refused-creates"]);

type RecoveryStore = Pick<
  V3Datastore,
  | "repoDir"
  | "namespace"
  | "outbox"
  | "chunkStore"
  | "catalogStore"
>;

export function refusedCreateRecovery(
  store: RecoveryStore,
  { offline, refresh }: {
    readonly offline: () => boolean;
    readonly refresh: () => Promise<void>;
  },
): RefusedCreateRecovery {
  const { repoDir, namespace, outbox } = store;
  return {
    async find(type, id): Promise<RefusedCreateFound | undefined> {
      const refused = refusedDefinitionsOf(repoDir, namespace);
      if (refused?.unknown === true) {
        return { kind: "unknown", error: refusedUnknownError(id) };
      }
      if (refused?.ids.has(id) !== true) return undefined;
      if (offline()) return { kind: "offline" };
      const queued = await queuedDefinitions(store, id);
      const last = queued.at(-1);
      const definition = last?.text === undefined
        ? undefined
        : definitionIn(last.text, last.key, type);
      if (last === undefined || definition === undefined) {
        return { kind: "unreadable" };
      }
      const path = join(
        v3CacheRoot(repoDir, namespace),
        ...last.key.split("/"),
      );
      const file = await textIfPresent(path);
      if (file !== undefined && !queued.some(({ text }) => text === file)) {
        return { kind: "edited", path };
      }
      const recordedAt = newestDataOf(store, type, id);
      return {
        kind: "ready",
        definition,
        type: ModelType.create(type),
        ...(recordedAt === undefined ? {} : { recordedAt }),
      };
    },
    async refusedBefore(type, name) {
      if (
        refusedDefinitionsOf(repoDir, namespace) === undefined || !offline()
      ) {
        return false;
      }
      return (await outbox.refusedCreates(namespace)).some((create) =>
        create.kind === "refused" && create.type === type &&
        create.name === name
      );
    },
    // the outbox tells, not the local copy of the log, which shows a
    // forwarded commit only once it catches up
    async saved(id) {
      const partition = partitionOf({ kind: "definition", id });
      const { entries } = await outbox.entries();
      if (
        entries.some(({ state, commit }) =>
          state !== "rejected" && commit.namespace === namespace &&
          commit.partition.equals(partition)
        )
      ) return false;
      await outbox.forgetRefusedCreates(namespace, [id]);
      await refresh();
      return true;
    },
    refresh,
  };
}

/**
 * undefined when the content is no definition, or it or its key says another
 * type than the data is recorded under
 */
function definitionIn(
  text: string,
  key: string,
  type: string,
): Definition | undefined {
  try {
    const data = parseYaml(text) as Record<string, unknown>;
    const said = [data.type, autoDefinitionFacts([key]).type]
      .filter((value) => value !== undefined);
    if (
      said.some((value) =>
        ModelType.create(value as string).normalized !== type
      )
    ) {
      return undefined;
    }
    return Definition.fromData(
      data as Parameters<typeof Definition.fromData>[0],
    );
  } catch (error) {
    logger.debug`What was queued at ${key} is no definition: ${error}`;
    return undefined;
  }
}

/** every content queued for the definition, oldest first; no text if unread */
async function queuedDefinitions(
  { namespace, outbox, chunkStore }: RecoveryStore,
  id: string,
): Promise<{ key: string; text?: string }[]> {
  const space = namespace === "" ? SOLO_NAMESPACE : restoreNamespace(namespace);
  const partition = partitionOf({ kind: "definition", id });
  const found: { key: string; text?: string }[] = [];
  const { entries } = await outbox.entries();
  for (
    const { commit } of [...entries].sort((a, b) => a.sequence - b.sequence)
  ) {
    if (
      commit.namespace !== namespace || !commit.partition.equals(partition)
    ) continue;
    for (const op of commit.ops) {
      if (op.kind !== "put") continue;
      try {
        found.push({
          key: op.key.toString(),
          text: await textOf(
            op,
            (blob) =>
              new Response(
                chunkStore.read(space, blob, new AbortController().signal),
              ).text(),
          ),
        });
      } catch (error) {
        logger
          .warn`Could not read what was queued for the definition ${id}: ${error}`;
        found.push({ key: op.key.toString() });
      }
    }
  }
  return found;
}

function textOf(
  { content }: PutOp,
  read: (blob: Extract<PutOp["content"], { blob: unknown }>["blob"]) => Promise<
    string
  >,
): Promise<string> {
  return "blob" in content ? read(content.blob) : Promise.resolve(
    new TextDecoder().decode(Uint8Array.fromBase64(content.inline)),
  );
}

async function textIfPresent(path: string): Promise<string | undefined> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

function newestDataOf(
  { catalogStore, namespace }: RecoveryStore,
  type: string,
  id: string,
): string | undefined {
  let newest: string | undefined;
  for (
    const { created_at } of catalogStore.iterateFiltered(
      "namespace = ? AND type_normalized = ? AND model_id = ? AND is_latest = 1",
      [namespace, type, id],
    )
  ) {
    if (newest === undefined || created_at > newest) newest = created_at;
  }
  return newest;
}
