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

import { getLogger } from "@logtape/logtape";
import { catchUpServeReadModel } from "./datastore_api.ts";

const logger = getLogger(["swamp", "serve", "retention"]);

type ServeV3 = Parameters<typeof catchUpServeReadModel>[0];

/**
 * one retention batch as serve runs it: its unit inside the gate, then serve's
 * read model caught up inside the gate, so the next commit's reply pays for at
 * most what landed since
 */
export function serveRetentionBatch(deps: {
  readonly gated: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly unit: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly v3: () => ServeV3 | undefined;
}): <T>(fn: () => Promise<T>) => Promise<T> {
  return (fn) =>
    deps.gated(async () => {
      const result = await deps.unit(fn);
      try {
        const v3 = deps.v3();
        if (v3 !== undefined) await catchUpServeReadModel(v3);
      } catch (error) {
        // the next commit's reply catches up instead, paying for this batch
        logger
          .warn`Catching serve up after a retention batch failed; the next commit's reply catches up: ${error}`;
      }
      return result;
    });
}
