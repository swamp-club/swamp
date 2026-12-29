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
import { getManagedConfigBase } from "../persistence/paths.ts";
import type { UnknownName } from "./definition_name_claim.ts";
import {
  planV3ConfigAdoption,
  type SkippedConfigFile,
} from "./v3_config_adoption.ts";
import { v3DatastoreConfigOf, v3DatastoreFor } from "./v3_repo_context.ts";

export interface BehaviorNameReport extends NameProblems {
  /** this repo's models/ files left out because their name is held */
  readonly heldFiles: readonly SkippedConfigFile[];
  /** definitions whose content is lost, so their names are not kept */
  readonly unknown: readonly UnknownName[];
}

/** read-only: this checkout's copy of the log, and its models/ files */
export async function inspectBehaviorNames(
  options: {
    readonly repoDir: string;
    readonly datastoreConfig: DatastoreConfig;
  },
): Promise<BehaviorNameReport> {
  const { repoDir } = options;
  const location = await v3DatastoreConfigOf(repoDir, options.datastoreConfig);
  const { definitionNames } = v3DatastoreFor(repoDir, location);
  const { definitions, unknown } = await definitionNames.all(
    new AbortController().signal,
  );
  const problems = { ...nameProblemsIn(definitions), unknown };
  const configBase = getManagedConfigBase(repoDir);
  if (configBase === undefined) return { ...problems, heldFiles: [] };
  const plan = await planV3ConfigAdoption(repoDir, location, configBase);
  return {
    ...problems,
    heldFiles: plan.skipped.filter(({ reason }) => reason === "name-held"),
  };
}
