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

import {
  ServerVersionReplySchema,
  WorkflowTriggerSetReplySchema,
} from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { join } from "@std/path";
import {
  readServeConfigFile,
  SERVE_CONFIG_PATH,
  type TriggerOverrideEntry,
  validateTriggerOverrideEntry,
  writeServeConfigFile,
} from "../../serve/serve_config.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { renderWorkflowTriggerSet } from "../../presentation/renderers/workflow_trigger_set.ts";
import { UserError } from "../../domain/errors.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import {
  SERVE_CAPABILITY_SCHEDULE_CATCH_UP,
  SERVE_CAPABILITY_SCHEDULE_TIMEZONE,
  type WorkflowTriggerSetResponse,
} from "../../serve/protocol.ts";
import {
  type ScheduleCatchUp,
  ScheduleCatchUpSchema,
} from "../../domain/workflows/schedule_catch_up.ts";
import {
  isValidScheduleTimeZone,
  SCHEDULE_TIME_ZONE_MESSAGE,
} from "../../domain/workflows/schedule_time_zone.ts";

export function parseTimezoneFlag(
  timezone: string | undefined,
): string | undefined {
  if (timezone === undefined) return undefined;
  if (!isValidScheduleTimeZone(timezone)) {
    throw new UserError(
      `Invalid --timezone '${timezone}': ${SCHEDULE_TIME_ZONE_MESSAGE}`,
    );
  }
  return timezone;
}

export function parseCatchUpFlags(
  policy: string | undefined,
  maxDelay: string | undefined,
): ScheduleCatchUp | undefined {
  if (policy === undefined) {
    if (maxDelay !== undefined) {
      throw new UserError(
        "--catch-up-max-delay requires --catch-up latest",
      );
    }
    return undefined;
  }
  const parsed = ScheduleCatchUpSchema.safeParse({
    policy,
    ...(maxDelay !== undefined ? { maxDelay } : {}),
  });
  if (!parsed.success) {
    if (policy !== "none" && policy !== "latest") {
      throw new UserError(
        `Invalid --catch-up '${policy}': expected none or latest`,
      );
    }
    if (policy === "none") {
      throw new UserError(
        "--catch-up-max-delay applies only to --catch-up latest",
      );
    }
    if (maxDelay === undefined) {
      throw new UserError(
        "--catch-up latest requires --catch-up-max-delay (e.g. 6h)",
      );
    }
    const reason = (parsed.error.issues[0]?.message ?? "invalid").replace(
      /^maxDelay /,
      "",
    );
    throw new UserError(
      `Invalid --catch-up-max-delay '${maxDelay}': ${reason}`,
    );
  }
  return parsed.data;
}

export function parseInputFlag(
  input: string,
): { key: string; value: string } {
  const equalsIndex = input.indexOf("=");
  if (equalsIndex === -1 || equalsIndex === 0) {
    throw new UserError(
      `Invalid --input format: '${input}'. Expected key=value.`,
    );
  }
  return {
    key: input.substring(0, equalsIndex),
    value: input.substring(equalsIndex + 1),
  };
}

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const workflowTriggerSetCommand = withRemoteOptions(
  new Command()
    .name("set")
    .description(
      "Set a trigger override for a workflow in serve.yaml, replacing any existing override (schedule, time zone, inputs and catch-up)",
    )
    .example(
      "Override schedule",
      'swamp workflow trigger set scan-cves --schedule "0 3 * * *"',
    )
    .example(
      "Override schedule with inputs",
      'swamp workflow trigger set @swamp/cve/researcher/scan --schedule "0 12 * * 1" --input channel=#security',
    )
    .example(
      "Read the schedule in a given time zone",
      'swamp workflow trigger set daily-report --schedule "0 7 * * *" --timezone Europe/Berlin',
    )
    .example(
      "Catch up a fire missed while serve was down",
      'swamp workflow trigger set monthly-maintenance --schedule "0 9 1 * *" --catch-up latest --catch-up-max-delay 6h',
    )
    .arguments("<workflow_name:string>")
    .option(
      "--schedule <cron:string>",
      "Cron expression for the trigger schedule",
      { required: true },
    )
    .option(
      "--timezone <zone:string>",
      "IANA time zone the schedule is read in (e.g. Europe/Berlin); the serve host's zone when omitted",
    )
    .option(
      "--input <value:string>",
      "Input values (key=value, repeatable; JSON syntax not supported)",
      {
        collect: true,
      },
    )
    .option(
      "--catch-up <policy:string>",
      "On startup, fire a schedule missed while serve was down: none or latest",
    )
    .option(
      "--catch-up-max-delay <duration:string>",
      "With --catch-up latest, catch up a missed fire only if it is at most this late (e.g. 6h, 2d; max 31d)",
    )
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    ),
).action(async function (options: AnyOptions, workflowName: string) {
  const cliCtx = createContext(options as GlobalOptions, [
    "workflow",
    "trigger",
    "set",
  ]);

  const inputs: Record<string, unknown> = {};
  if (options.input) {
    for (const raw of options.input as string[]) {
      const { key, value } = parseInputFlag(raw);
      inputs[key] = value;
    }
  }

  const catchUp = parseCatchUpFlags(
    options.catchUp as string | undefined,
    options.catchUpMaxDelay as string | undefined,
  );

  const timezone = parseTimezoneFlag(options.timezone as string | undefined);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    // an older server drops catchUp and timezone and saves the override
    // without them, so the probe comes first and asks the leader, which saves
    // the override; a catch-up of none is probed too, or it is lost
    if (catchUp || timezone) {
      const version = await requestServerResponse<
        { version: string; capabilities?: string[] }
      >(
        { server, token },
        { type: "server.version", payload: { leader: true } },
        ServerVersionReplySchema,
      );
      if (
        catchUp &&
        !version.capabilities?.includes(SERVE_CAPABILITY_SCHEDULE_CATCH_UP)
      ) {
        throw new UserError(
          `The server (swamp ${version.version}) does not support --catch-up, so it would save the override without its catch-up. Upgrade swamp serve, or run without --server.`,
        );
      }
      if (
        timezone &&
        !version.capabilities?.includes(SERVE_CAPABILITY_SCHEDULE_TIMEZONE)
      ) {
        throw new UserError(
          `The server (swamp ${version.version}) does not support --timezone, so it would read the schedule in its own zone. Upgrade swamp serve, or run without --server.`,
        );
      }
    }
    const response = await requestServerResponse<WorkflowTriggerSetResponse>(
      { server, token },
      {
        type: "workflow.trigger.set",
        payload: {
          workflowName,
          schedule: options.schedule as string,
          ...(timezone ? { timezone } : {}),
          ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
          ...(catchUp ? { catchUp } : {}),
        },
      },
      WorkflowTriggerSetReplySchema,
    );
    renderWorkflowTriggerSet(cliCtx.outputMode, {
      workflowName: response.data.workflowName,
      entry: response.data.entry,
    });
    return;
  }

  const repoDir = resolveRepoDir(options.repoDir);

  const entryWithInputs: TriggerOverrideEntry = {
    schedule: options.schedule as string,
    ...(timezone ? { timezone } : {}),
    ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
    ...(catchUp ? { catchUp } : {}),
  };

  const configPath = join(repoDir, SERVE_CONFIG_PATH);
  validateTriggerOverrideEntry(entryWithInputs, configPath, workflowName);

  cliCtx.logger.debug`Setting trigger override for workflow ${workflowName}`;

  const config = await readServeConfigFile(repoDir) ?? {};
  const triggers = config.triggers ?? {};
  triggers[workflowName] = entryWithInputs;
  config.triggers = triggers;

  await writeServeConfigFile(repoDir, config);

  renderWorkflowTriggerSet(cliCtx.outputMode, {
    workflowName,
    entry: entryWithInputs,
  });

  cliCtx.logger.debug("Workflow trigger set command completed");
});
