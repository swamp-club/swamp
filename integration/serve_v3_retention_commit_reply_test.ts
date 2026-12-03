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

import "../src/domain/models/models.ts";
import { assert, assertEquals } from "@std/assert";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { MEMBER, withScratch } from "./serve_upstream_fixtures.ts";

await initializeLogging({});

Deno.test({
  name:
    "serve retention: a versionLimits pass leaves serve's read model nothing to replay, so the next commit's reply does not pay for the pass (swamp-club#5374)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: MEMBER });
      // four names, each 20 versions past its declared limit of 10
      for (const name of ["a", "b", "c", "d"]) {
        const wrote = await serve.write(name, crypto.randomUUID(), 30);
        assertEquals(wrote.errors, []);
      }
      const pass = await serve.retain();
      assert(pass.removed >= 80, JSON.stringify(pass));
      assertEquals(pass.backlog, 0, JSON.stringify(pass));
    });
  },
});
