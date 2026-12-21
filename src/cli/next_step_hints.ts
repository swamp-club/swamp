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

import { join } from "@std/path";
import { dim } from "@std/fmt/colors";
import { atomicWriteTextFile } from "../infrastructure/persistence/atomic_write.ts";
import { getSwampConfigDir } from "../infrastructure/persistence/paths.ts";
import { writeOutput } from "../infrastructure/logging/logger.ts";

export type Milestone = "behavior_run" | "workflow_run" | "vault_put";

export const NEXT_STEP_LINES: Readonly<Record<Milestone, string>> = {
  behavior_run:
    "Next: chain it with another behavior in a workflow (ask your agent, or `swamp workflow create`). See every run with `swamp dashboard`.",
  workflow_run:
    "Next: keep any credentials it needs in a vault with `swamp vault put`, then ask your agent to run it on a schedule.",
  vault_put:
    'Next: use it in a behavior with ${{ vault.get("<vault>", "<key>") }}, so the secret never sits in a file.',
};

const SHOWN_FILE = "next-steps-shown.json";

export interface NextStepContext {
  readonly interactive: boolean;
  readonly logMode: boolean;
  readonly quiet: boolean;
}

/** which milestones get a line now; each is shown once per user */
export function nextStepToShow(
  milestone: Milestone,
  context: NextStepContext,
  shown: readonly string[],
): string | null {
  if (!context.interactive || !context.logMode || context.quiet) return null;
  if (shown.includes(milestone)) return null;
  return NEXT_STEP_LINES[milestone];
}

/** prints the milestone's one-time line; a failure here never fails the command */
export async function showNextStepOnce(
  milestone: Milestone,
  context: NextStepContext,
  configDir: string = getSwampConfigDir(),
): Promise<void> {
  try {
    const path = join(configDir, SHOWN_FILE);
    let shown: string[] = [];
    try {
      const parsed = JSON.parse(await Deno.readTextFile(path));
      if (Array.isArray(parsed?.shown)) {
        shown = parsed.shown.filter((s: unknown) => typeof s === "string");
      }
    } catch {
      shown = [];
    }
    const line = nextStepToShow(milestone, context, shown);
    if (line === null) return;
    writeOutput("");
    writeOutput(dim(line));
    await Deno.mkdir(configDir, { recursive: true });
    await atomicWriteTextFile(
      path,
      JSON.stringify({ shown: [...shown, milestone] }) + "\n",
    );
  } catch {
    // a hint is never worth a failed command
  }
}
