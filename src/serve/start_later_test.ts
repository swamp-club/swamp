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
import {
  AppendUnrecordedError,
  CommitUnreachableError,
} from "../domain/datastore_v3/commit_log_unit_of_work.ts";
import {
  V3StorageUnreachableError,
  WriterFencedError,
} from "../domain/datastore_v3/writer_lease.ts";
import { UserError } from "../domain/errors.ts";
import { AssignedRunIdError } from "../domain/workflows/accepted_run.ts";
import { StepStartUnrecordedError } from "../domain/workflows/step_start.ts";
import { ReadModelCatchUpUnreachableError } from "../domain/datastore_v3/read_model.ts";
import { RunTrackedElsewhereError } from "../domain/models/run_tracker_repository.ts";
import { ServeUnreachableError } from "../infrastructure/datastore_v3/serve_upstream_errors.ts";
import { mayStartLater } from "./start_later.ts";

const START = { workflowId: "w", workflowName: "flow", runId: "r" };

Deno.test("mayStartLater: true when the storage or the lead failed the run, false when the run itself failed", () => {
  const down = new Error("bucket down");
  const later: unknown[] = [
    new CommitUnreachableError(down),
    new CommitUnreachableError(down, { denied: true }),
    new WriterFencedError(1, 2),
    new AssignedRunIdError("r", "it is already recorded"),
    new StepStartUnrecordedError(down, START),
    new StepStartUnrecordedError(new WriterFencedError(1, 2), START),
    new UserError("outer", "x"),
    new V3StorageUnreachableError("/ds", down),
    new ReadModelCatchUpUnreachableError(down),
    new ServeUnreachableError("http://serve", "maybe", down),
    new RunTrackedElsewhereError("r", 1),
  ];
  (later[6] as Error).cause = new CommitUnreachableError(down);
  for (const error of later) assertEquals(mayStartLater(error), true);

  const refused = new StepStartUnrecordedError(
    new AppendUnrecordedError(new UserError("too large", "too_large"), true),
    START,
  );
  for (const error of [undefined, down, refused, new UserError("bad input")]) {
    assertEquals(mayStartLater(error), false);
  }
});
