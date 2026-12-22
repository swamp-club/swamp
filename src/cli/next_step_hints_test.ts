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
import { NEXT_STEP_LINES, nextStepToShow } from "./next_step_hints.ts";

const terminal = { interactive: true, logMode: true, quiet: false };

Deno.test("nextStepToShow: shows a milestone's line once, in an interactive log-mode terminal", () => {
  assertEquals(
    nextStepToShow("behavior_run", terminal, []),
    NEXT_STEP_LINES.behavior_run,
  );
  assertEquals(
    nextStepToShow("behavior_run", terminal, ["behavior_run"]),
    null,
  );
  assertEquals(
    nextStepToShow("workflow_run", terminal, ["behavior_run"]),
    NEXT_STEP_LINES.workflow_run,
  );
});

Deno.test("nextStepToShow: stays silent for pipes, json and quiet runs", () => {
  assertEquals(
    nextStepToShow("vault_put", { ...terminal, interactive: false }, []),
    null,
  );
  assertEquals(
    nextStepToShow("vault_put", { ...terminal, logMode: false }, []),
    null,
  );
  assertEquals(
    nextStepToShow("vault_put", { ...terminal, quiet: true }, []),
    null,
  );
});
