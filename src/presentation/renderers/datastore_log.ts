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

import type { DatastoreLogEvent } from "../../libswamp/datastores/log.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";

export interface DatastoreLogRendererOptions {
  /** the serve read through, without credentials, so a hint pasted reads the same log */
  server?: string;
}

class LogDatastoreLogRenderer implements Renderer<DatastoreLogEvent> {
  constructor(private readonly options: DatastoreLogRendererOptions) {}

  handlers(): EventHandlers<DatastoreLogEvent> {
    const server = this.options.server;
    const logger = getSwampLogger(["datastore", "log"]);
    return {
      completed: (e) => {
        const data = e.data;
        logger
          .info`Commit log of ${data.source}: head cursor ${data.headCursor}, compacted through ${data.compactedThrough}`;
        if (data.entries.length === 0) {
          if (data.since !== undefined) {
            logger.info`No commits after cursor ${data.since}`;
          } else {
            logger.info`No commits stored above the compaction point`;
          }
          return;
        }
        for (const entry of data.entries) {
          const { cursor, at, subject, effect, ops, namespace } = entry;
          if (entry.principal !== undefined && namespace === "") {
            logger
              .info`${cursor} at ${at}: ${subject} (${effect}) by ${entry.principal}; ops: ${ops}`;
          } else if (entry.principal !== undefined) {
            logger
              .info`${cursor} at ${at}: ${subject} in namespace ${namespace} (${effect}) by ${entry.principal}; ops: ${ops}`;
          } else if (namespace === "") {
            logger
              .info`${cursor} at ${at}: ${subject} (${effect}) by a process on ${entry.host}; ops: ${ops}`;
          } else {
            logger
              .info`${cursor} at ${at}: ${subject} in namespace ${namespace} (${effect}) by a process on ${entry.host}; ops: ${ops}`;
          }
        }
        if (data.nextCursor !== undefined && server === undefined) {
          logger
            .info`More commits follow: swamp datastore log --since ${data.nextCursor}`;
        } else if (data.nextCursor !== undefined) {
          logger
            .info`More commits follow: swamp datastore log --since ${data.nextCursor} --server ${server}`;
        } else if (data.olderCursor !== undefined && server === undefined) {
          logger
            .info`Older commits are stored: swamp datastore log --since ${data.olderCursor}`;
        } else if (data.olderCursor !== undefined) {
          logger
            .info`Older commits are stored: swamp datastore log --since ${data.olderCursor} --server ${server}`;
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class JsonDatastoreLogRenderer implements Renderer<DatastoreLogEvent> {
  handlers(): EventHandlers<DatastoreLogEvent> {
    return {
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

export function createDatastoreLogRenderer(
  mode: OutputMode,
  options: DatastoreLogRendererOptions = {},
): Renderer<DatastoreLogEvent> {
  switch (mode) {
    case "json":
      return new JsonDatastoreLogRenderer();
    case "log":
      return new LogDatastoreLogRenderer(options);
  }
}
