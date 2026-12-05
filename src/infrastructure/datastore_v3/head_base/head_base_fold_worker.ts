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

/// <reference lib="deno.worker" />

import { Commit } from "../../../domain/datastore_v3/commit.ts";
import { observedBaseEntryFromJSON } from "../../../domain/datastore_v3/observed_base.ts";
import { HeadBaseFolder } from "./head_base_fold.ts";
import type { FoldRequest } from "./head_base_folder_port.ts";

let folder: HeadBaseFolder | undefined;

async function handle(request: FoldRequest): Promise<unknown> {
  switch (request.op) {
    case "open":
      folder = new HeadBaseFolder(request.dir, request.namespace);
      return undefined;
    case "beginSeed":
      folder!.beginSeed();
      return undefined;
    case "addSeed":
      folder!.addSeed(
        request.entries.map((entry) =>
          observedBaseEntryFromJSON(entry, request.namespace)
        ),
      );
      return undefined;
    case "finishSeed":
      await folder!.finishSeed(request.point, request.rows);
      return undefined;
    case "append": {
      const changes = [];
      for (const change of request.changes) {
        changes.push({
          cursor: change.cursor,
          commit: await Commit.fromJSON(change.commit),
        });
      }
      await folder!.append(changes);
      return undefined;
    }
    case "fold":
      return await folder!.fold();
    case "close":
      await folder?.close();
      folder = undefined;
      return undefined;
  }
}

self.onmessage = (
  event: MessageEvent<{ id: number; request: FoldRequest }>,
) => {
  const { id, request } = event.data;
  handle(request).then(
    (result) => self.postMessage({ id, result }),
    (error) =>
      self.postMessage({
        id,
        error: error instanceof Error ? error.message : String(error),
      }),
  );
};

self.postMessage({ kind: "loaded" });
