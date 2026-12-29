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

import type { DatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import {
  type NameProblems,
  nameProblemsIn,
} from "../../domain/datastore_v3/definition_claims.ts";
import {
  MODEL_PARTITION_RANGE,
  PartitionKey,
  partitionOf,
} from "../../domain/datastore_v3/partition_key.ts";
import { isControlPlaneModelType } from "../../domain/models/control_plane_types.ts";
import { refusedDefinitionsOf } from "../persistence/refused_definitions.ts";
import type { V3Datastore } from "./v3_datastore.ts";
import { getManagedConfigBase } from "../persistence/paths.ts";
import type { UnknownName } from "./definition_name_claim.ts";
import {
  planV3ConfigAdoption,
  type SkippedConfigFile,
} from "./v3_config_adoption.ts";
import {
  type V3DatastoreConfig,
  v3DatastoreConfigOf,
  v3DatastoreFor,
} from "./v3_repo_context.ts";

export interface BehaviorNameReport extends NameProblems {
  /** this repo's models/ files left out because their name is held */
  readonly heldFiles: readonly SkippedConfigFile[];
  /** definitions whose content is lost, so their names are not kept */
  readonly unknown: readonly UnknownName[];
  readonly orphaned: readonly OrphanedBehavior[];
}

/** data a member recorded under an id whose definition never landed */
export interface OrphanedBehavior {
  readonly id: string;
  readonly type: string;
  readonly name?: string;
  readonly recordedBy: readonly string[];
  /** this checkout has the refused create, so a run here brings it back */
  readonly here: boolean;
}

/** read-only: this checkout's copy of the log, and its models/ files */
export async function inspectBehaviorNames(
  options: {
    readonly repoDir: string;
    readonly datastoreConfig: DatastoreConfig;
    /** a member's own copy of serve's log, which its config does not name */
    readonly location?: V3DatastoreConfig;
  },
): Promise<BehaviorNameReport> {
  const { repoDir } = options;
  const location = options.location ??
    await v3DatastoreConfigOf(repoDir, options.datastoreConfig);
  const handle = v3DatastoreFor(repoDir, location);
  const { definitionNames } = handle;
  const { definitions, unknown } = await definitionNames.all(
    new AbortController().signal,
  );
  const configBase = getManagedConfigBase(repoDir);
  const problems = {
    ...nameProblemsIn(definitions),
    unknown,
    orphaned: await orphanedBehaviors(
      handle,
      new Set(definitions.map(({ id }) => id)),
      configBase !== undefined,
    ),
  };
  if (configBase === undefined) return { ...problems, heldFiles: [] };
  const plan = await planV3ConfigAdoption(repoDir, location, configBase);
  return {
    ...problems,
    heldFiles: plan.skipped.filter(({ reason }) => reason === "name-held"),
  };
}

export async function orphanedBehaviors(
  { repoDir, namespace, readModel, commitStore, catalogStore }: Pick<
    V3Datastore,
    "repoDir" | "namespace" | "readModel" | "commitStore" | "catalogStore"
  >,
  live: ReadonlySet<string>,
  /** else models/ is not in the log, and another checkout's may hold the id */
  authoredAreLogged: boolean,
): Promise<OrphanedBehavior[]> {
  const refused = refusedDefinitionsOf(repoDir, namespace)?.ids;
  const writers = Map.groupBy(
    await readModel.memberWritersIn(namespace, MODEL_PARTITION_RANGE),
    ({ partition }) => partition,
  );
  const everLanded = async (partition: PartitionKey) =>
    (await commitStore.head(namespace, partition)).seq > 0;
  const orphaned: OrphanedBehavior[] = [];
  for (const [partition, rows] of writers) {
    const { identity } = PartitionKey.parse(partition);
    if (identity.kind !== "model") continue;
    const { id, type } = identity;
    const here = refused?.has(id) === true;
    if (live.has(id) || (!here && !authoredAreLogged)) continue;
    // neither has a definition a member could have failed to save
    if (type === "workflow" || isControlPlaneModelType(type)) continue;
    // one that landed and is gone was deleted, and is not brought back
    if (await everLanded(partitionOf({ kind: "definition", id }))) continue;
    const names = catalogStore.recordedNames(type, id, namespace)
      .filter((name) => name !== "");
    const authored = await Promise.all(
      names.map((name) =>
        everLanded(
          partitionOf({ kind: "config", definitionKind: "model", name }),
        )
      ),
    );
    // a deleted authored behavior's partition is found by its name alone
    if (!here && authored.includes(true)) continue;
    orphaned.push({
      id,
      type,
      ...(names.length === 0 ? {} : { name: names.at(-1)! }),
      recordedBy: rows.map(({ writer }) => writer),
      here,
    });
  }
  return orphaned;
}
