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

import { z } from "zod";
import { parseDataDuration } from "../data/duration.ts";
import { MAX_RETENTION_MS } from "../retention/retention_policy.ts";

/**
 * how long this workflow's finished runs, their logs, snapshots and wait
 * records are kept, in place of the repository's garbageCollection.workflowRuns
 */
export const WorkflowGarbageCollectionSchema = z.string({
  error: "workflow garbageCollection takes a duration like 14d",
}).superRefine((value, ctx) => {
  let ms: number;
  try {
    ms = parseDataDuration(value);
  } catch {
    ctx.addIssue({
      code: "custom",
      message:
        "workflow garbageCollection must be a duration like 1h, 14d, 2w or 1mo",
    });
    return;
  }
  if (ms <= 0) {
    ctx.addIssue({
      code: "custom",
      message: "workflow garbageCollection must be greater than zero",
    });
  } else if (ms > MAX_RETENTION_MS) {
    ctx.addIssue({
      code: "custom",
      message: "workflow garbageCollection must be at most 1000y",
    });
  }
});
