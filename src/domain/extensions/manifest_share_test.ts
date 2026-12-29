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

import { assertEquals } from "@std/assert";
import { shareCollectTypeProblem } from "./manifest_share.ts";

Deno.test("shareCollectTypeProblem: a share collects only with a type of its own collective", () => {
  assertEquals(
    shareCollectTypeProblem("@swamp/instance-sbom", "@swamp/instance-sbom"),
    undefined,
  );
  assertEquals(
    shareCollectTypeProblem("@swamp/instance-sbom", "@Swamp/Other-Type"),
    undefined,
  );
  assertEquals(
    shareCollectTypeProblem("@acme/x", "@swamp/instance-sbom") !== undefined,
    true,
  );
  assertEquals(
    shareCollectTypeProblem("@swamp/instance-sbom", "swamp/server-token") !==
      undefined,
    true,
  );
  assertEquals(
    shareCollectTypeProblem("@acme/x", "command/shell") !== undefined,
    true,
  );
});
