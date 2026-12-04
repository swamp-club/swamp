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

import type { MigrateV3Event } from "../../libswamp/datastores/migrate_v3.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";

const seconds = (ms: number) => Number((ms / 1000).toFixed(1));

class LogDatastoreMigrateV3Renderer implements Renderer<MigrateV3Event> {
  handlers(): EventHandlers<MigrateV3Event> {
    const logger = getSwampLogger(["datastore", "migrate-v3"]);
    return {
      started: (e) => {
        switch (e.action) {
          case "rehearse":
            logger
              .info`Rehearsing migration ${e.runId}: v2 at ${e.v2Root} to v3 at ${e.targetPath}; v2 keeps serving`;
            break;
          case "cutover":
            if (e.external) {
              logger
                .warn`The v2 datastore at ${e.v2Root} is outside this checkout: stop every other checkout and host that uses it first; they would go on writing v2 after the switch`;
            }
            logger
              .info`Cutting over migration ${e.runId}: v2 at ${e.v2Root} is frozen until v3 at ${e.targetPath} is verified and switched in`;
            break;
          case "revert":
            logger.info`Switching migration ${e.runId} back to v2`;
            break;
          case "verify":
            logger
              .info`Verifying migration ${e.runId}: the live v3 datastore against v2 as it was frozen`;
            break;
        }
      },
      completed: (e) => {
        const data = e.data;
        switch (data.action) {
          case "rehearse": {
            logger
              .info`Built and verified ${data.versions} data versions and ${data.records} other records in ${
              seconds(data.walkMs + data.buildMs + data.verifyMs)
            }s (list ${seconds(data.walkMs)}s, build ${
              seconds(data.buildMs)
            }s, verify ${seconds(data.verifyMs)}s)`;
            logger
              .info`Read ${data.filesRead} files, ${data.bytesRead} bytes`;
            for (const refusal of data.refusals.slice(0, 20)) {
              logger.warn`Cannot move: ${refusal}`;
            }
            if (data.refusals.length > 20) {
              logger.warn`… and ${data.refusals.length - 20} more`;
            }
            if (data.refusals.length > 0) {
              logger
                .warn`Cut-over refuses until these ${data.refusals.length} records are resolved`;
            }
            break;
          }
          case "cutover":
            logger
              .info`Switched to v3 at ${data.targetPath}: ${data.versions} data versions and ${data.records} other records, ${data.changedSinceRehearsal} changed since the rehearsal`;
            logger.info`Writes were frozen for ${seconds(data.freezeMs)}s`;
            logger
              .info`To switch back: swamp datastore migrate-v3 revert --run ${data.runId}`;
            break;
          case "revert":
            logger
              .info`Switched back to v2: ${data.restored} paths restored`;
            if (data.v3SetAside !== undefined) {
              logger
                .info`Records written in the checkout after the switch were set aside in ${data.v3SetAside}`;
            }
            if (
              data.commitsAfterSwitch !== undefined &&
              data.commitsAfterSwitch > 0
            ) {
              logger
                .warn`${data.commitsAfterSwitch} commits were written on v3 after the switch; they stay in the v3 datastore and are not on v2`;
            }
            if (data.finishedCutover) {
              logger
                .info`The cut-over that stopped part-way is undone; run cutover again when ready`;
            }
            break;
          case "verify": {
            const total = Object.values(data.durationsMs).reduce(
              (sum, ms) => sum + ms,
              0,
            );
            for (const mismatch of data.mismatches.slice(0, 20)) {
              logger.error`${mismatch.check}: ${mismatch.detail} ${
                mismatch.path ?? mismatch.key ?? ""
              }`;
            }
            const more = data.mismatches.length - 20 + data.unlisted;
            if (more > 0) logger.error`… and ${more} more mismatches`;
            if (data.switchCursor === undefined) {
              logger
                .warn`The run recorded no switch point, so only what later writes can add or move is treated as theirs`;
            }
            if (data.notes.length > 0) {
              logger
                .info`${data.notes.length} differences come from ${data.commitsAfterSwitch} commits made after the switch`;
            }
            if (data.ok) {
              logger
                .info`v3 at ${data.targetPath} holds everything v2 held at the freeze; verified in ${
                seconds(total)
              }s`;
            }
            break;
          }
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class JsonDatastoreMigrateV3Renderer implements Renderer<MigrateV3Event> {
  handlers(): EventHandlers<MigrateV3Event> {
    return {
      started: () => {},
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

export function createDatastoreMigrateV3Renderer(
  mode: OutputMode,
): Renderer<MigrateV3Event> {
  switch (mode) {
    case "json":
      return new JsonDatastoreMigrateV3Renderer();
    case "log":
      return new LogDatastoreMigrateV3Renderer();
  }
}
