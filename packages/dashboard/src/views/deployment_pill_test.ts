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
import { deploymentPill } from "./deployment_pill.ts";

Deno.test("deploymentPill: names the mode, never a run status", () => {
  assertEquals(deploymentPill("local"), { status: "idle", label: "local" });
  assertEquals(deploymentPill("durable"), {
    status: "succeeded",
    label: "durable",
  });
  assertEquals(deploymentPill("durable (limited)"), {
    status: "suspended",
    label: "limited",
  });
});

Deno.test("deploymentPill: shows an unknown mode as it came, uncoloured", () => {
  assertEquals(deploymentPill("clustered"), {
    status: "pending",
    label: "clustered",
  });
});
