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

import { LOADED } from "./graph_worker.ts";

export type SpawnerMessage =
  | { readonly spawned: number }
  | { readonly failed: string };

declare const self: Worker;

self.onmessage = (event: MessageEvent<{ readonly spawns: number }>) => {
  spawnAll(event.data.spawns).then(
    (spawned) => self.postMessage({ spawned } satisfies SpawnerMessage),
    (error) =>
      self.postMessage({ failed: String(error) } satisfies SpawnerMessage),
  );
};

async function spawnAll(spawns: number): Promise<number> {
  for (let i = 0; i < spawns; i++) {
    await new Deno.Command("true").output();
  }
  return spawns;
}

self.postMessage(LOADED);
