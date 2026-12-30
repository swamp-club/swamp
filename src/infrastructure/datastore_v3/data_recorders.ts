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

import type {
  OrphanRecorders,
  RecordersCaller,
  RecordersOf,
} from "../../domain/data/data_lifecycle_service.ts";
import { ANONYMOUS_PRINCIPAL } from "../../domain/access/principal.ts";
import { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";
import { getSwampLogger } from "../logging/logger.ts";
import {
  refusedDefinitionsOf,
  refusedUnknownError,
} from "../persistence/refused_definitions.ts";
import type { V3Datastore } from "./v3_datastore.ts";

const logger = getSwampLogger(["datastore", "v3", "recorders"]);

const UNKNOWN = "unknown";
/** what the commit log calls a commit no member forwarded */
const SERVE = "";

export function dataRecordersOf(
  handle: Pick<
    V3Datastore,
    | "repoDir"
    | "namespace"
    | "readModel"
    | "commitStore"
    | "serveUpstreamStore"
    | "servePrincipal"
  >,
): (caller?: RecordersCaller) => RecordersOf {
  const { repoDir, namespace, readModel, commitStore } = handle;
  const member = handle.serveUpstreamStore !== undefined;
  return ({ principal, throughServe = false } = {}) => async (type, id) => {
    const refused = refusedDefinitionsOf(repoDir, namespace);
    const held = refused?.ids.has(id) === true;
    const unknown = refused?.unknown === true;
    const team = member || throughServe || commitStore.owner() !== undefined;
    // a member whose own name serve never gave cannot tell its data apart
    const own = member
      ? handle.servePrincipal
      : throughServe
      ? principal
      : SERVE;
    let writers: readonly (string | null)[];
    let unread = false;
    try {
      const partition = PartitionKey.forModel(type.normalized, id);
      writers = await readModel.writersOf(namespace, partition);
    } catch (error) {
      logger.debug`Could not read who recorded the data of ${id}: ${error}`;
      writers = [null];
      unread = true;
    }
    if (!team && !held && !unknown && !unread && !writers.some(isNamed)) {
      return undefined;
    }
    const others = unknown ||
      writers.some((writer) => writer === null || writer !== own);
    const reason: OrphanRecorders["leaveOut"] = held
      ? "refused_create"
      : others || !team || writers.length === 0
      ? "recorded_by_others"
      : undefined;
    const recordedBy = writers.map((writer) =>
      writer === null ? UNKNOWN : writer === SERVE ? "serve" : writer
    ).sort();
    return {
      recordedBy: recordedBy.length === 0 ? [UNKNOWN] : recordedBy,
      ...(reason === undefined ? {} : { leaveOut: reason }),
      ...(unknown ? { refusal: refusedUnknownError(id) } : {}),
    };
  };
}

/** not serve, nobody known, or the one name all share without sign-in */
function isNamed(writer: string | null): boolean {
  return writer !== null && writer !== SERVE && writer !== ANONYMOUS_PRINCIPAL;
}
