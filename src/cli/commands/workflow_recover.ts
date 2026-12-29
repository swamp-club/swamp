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

import { Command } from "@cliffy/command";
import {
  type CommandContext,
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  requireInitializedRepoReadOnly,
  requireInitializedRepoUnlocked,
} from "../repo_context.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import {
  formatCommandTarget,
  requestNewerServerResponse,
  resolveServerTokenFromOptions,
  TOKEN_DESCRIPTION,
  withRemoteOptions,
} from "../remote_run.ts";
import {
  workflowRecover,
  type WorkflowRecoverData,
  type WorkflowRecoverInput,
} from "../../libswamp/workflows/recover.ts";
import type { WorkflowRecoverResponse } from "../../serve/protocol.ts";
import { WorkflowRecoverReplySchema } from "../../serve/reply_schemas.ts";
import { OPERATOR_CLAIM_STALE_MS } from "../../domain/workflows/continuation_claim.ts";
import type { RecoveryAssessment } from "../../domain/workflows/recovery_assessment.ts";
import {
  localOwnerLiveness,
  RunTrackerStore,
} from "../../infrastructure/persistence/run_tracker_store.ts";
import { swampPath } from "../../infrastructure/persistence/paths.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

const RECOVER_SERVER_DESCRIPTION =
  "Recover the run on the 'swamp serve' server (ws:// or http://) that holds it; no local repo required. Only this flag sends the recovery to serve: an address from SWAMP_SERVE_URL, SWAMP_SERVER_URL or .swamp.yaml does not. For proxy/tunnel pass-through headers see SWAMP_SERVE_EXTRA_HEADERS.";

async function recoverLocally(
  cliCtx: CommandContext,
  repoDirOption: string | undefined,
  input: WorkflowRecoverInput,
): Promise<WorkflowRecoverData> {
  const opened = {
    repoDir: resolveRepoDir(repoDirOption),
    outputMode: cliCtx.outputMode,
  };
  // an assessment writes nothing, so it takes no v3 writer lease and answers
  // while serve holds it
  const { repoDir, repoContext } = input.assessOnly
    ? await requireInitializedRepoReadOnly(opened)
    : await requireInitializedRepoUnlocked(opened);
  const runTracker = RunTrackerStore.fromSwampDir(swampPath(repoDir));
  let result: WorkflowRecoverData | undefined;
  try {
    for await (
      const event of workflowRecover({
        workflowRepo: repoContext.workflowRepo,
        runRepo: repoContext.workflowRunRepo,
        outputRepo: repoContext.outputRepo,
        runTracker,
        ownerLiveness: localOwnerLiveness(),
        claims: repoContext.continuationClaims,
        // no push, so the run saves stage into the root instead of reaching
        // the hook through signalChange's fallback
        inRootUnit: (fn) =>
          input.assessOnly
            ? fn()
            : runCommandInRootUnit(repoContext, { push: undefined }, fn),
      }, input)
    ) {
      if (event.kind === "completed") result = event.data;
    }
  } finally {
    runTracker.close();
  }
  return result!;
}

async function recoverOnServer(
  server: string,
  options: AnyOptions,
  input: WorkflowRecoverInput,
): Promise<WorkflowRecoverData> {
  const token = await resolveServerTokenFromOptions(server, options);
  const response = await requestNewerServerResponse<WorkflowRecoverResponse>(
    "recovering a run through serve",
    { server, token },
    { type: "workflow.recover", payload: input },
    WorkflowRecoverReplySchema,
  );
  return response.data;
}

function renderAssessment(
  cliCtx: CommandContext,
  workflowName: string,
  assessment: RecoveryAssessment,
): void {
  if (cliCtx.outputMode === "json") {
    writeOutput(JSON.stringify(assessment, null, 2));
    return;
  }
  writeOutput(`Recovery assessment for "${workflowName}":`);
  writeOutput(`  Run ID: ${assessment.runId}`);
  writeOutput(`  Can auto-recover: ${assessment.canAutoRecover}`);
  if (assessment.reason) {
    writeOutput(`  Reason: ${assessment.reason}`);
  }
  // A failed definition check refuses recovery outright, so the
  // per-step hints would point at flags that cannot help; the reason
  // already names the way forward.
  const showStepHints = !assessment.fingerprintMismatch;
  if (assessment.guardedSteps.length > 0) {
    writeOutput(
      `  Guarded steps${showStepHints ? " (auto-recoverable)" : ""}: ${
        assessment.guardedSteps.join(", ")
      }`,
    );
  }
  if (assessment.unguardedSteps.length > 0) {
    writeOutput(
      `  Unguarded steps${
        showStepHints ? " (require --acknowledge-unknown)" : ""
      }: ${assessment.unguardedSteps.join(", ")}`,
    );
  }
}

function renderRecoverResult(
  cliCtx: CommandContext,
  workflowIdOrName: string,
  data: WorkflowRecoverData,
  server: string | undefined,
): void {
  if (data.outcome === "assessed") {
    renderAssessment(cliCtx, data.workflowName, data.assessment);
    return;
  }
  const { runId, tookOverFrom } = data;
  const target = server !== undefined
    ? formatCommandTarget({ server })
    : data.resumesOnServe
    ? " --server <url>"
    : "";
  const resumeCommand =
    `swamp workflow resume ${workflowIdOrName} --run ${runId}${target}`;
  if (cliCtx.outputMode === "json") {
    writeOutput(JSON.stringify(
      {
        recovered: true,
        runId,
        resumeCommand,
        ...(tookOverFrom !== undefined ? { tookOverFrom } : {}),
      },
      null,
      2,
    ));
    return;
  }
  if (tookOverFrom !== undefined) {
    writeOutput(
      `Took over run ${runId} from ${tookOverFrom}, which is not known to be running and held it for more than ${
        OPERATOR_CLAIM_STALE_MS / 60_000
      } minutes.`,
    );
  }
  writeOutput(`Recovered run ${runId} — unknown steps reset to pending.`);
  writeOutput(
    data.waits
      ? `The run waits for its approval or signal again. Once that is settled, a serve with auto-resume on continues it; otherwise resume with: ${resumeCommand}`
      : `Resume with: ${resumeCommand}`,
  );
}

export const workflowRecoverCommand = withRemoteOptions(
  new Command()
    .name("recover")
    .description(
      "Recover an interrupted workflow run from its last checkpoint. " +
        "Resets unknown steps to pending so 'swamp workflow resume' can re-execute them.",
    )
    .example(
      "Assess recovery eligibility",
      "swamp workflow recover deploy-pipeline --assess-only",
    )
    .example(
      "Recover and prepare for resume",
      "swamp workflow recover deploy-pipeline",
    )
    .example(
      "Acknowledge re-execution risk for unguarded steps",
      "swamp workflow recover deploy-pipeline --acknowledge-unknown",
    )
    .example(
      "Recover a run on a running swamp serve",
      "swamp workflow recover deploy-pipeline --run <run-id> --server <url>",
    )
    .arguments("<workflow_id_or_name:string>")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option("--run <run_id:string>", "Target a specific interrupted run ID")
    .option(
      "--acknowledge-unknown",
      "Accept re-execution risk for steps without guard expressions",
      { default: false },
    )
    .option(
      "--assess-only",
      "Show recovery assessment without modifying the run",
      { default: false },
    ),
  { server: RECOVER_SERVER_DESCRIPTION, token: TOKEN_DESCRIPTION },
).action(
  async function (options: AnyOptions, workflowIdOrName: string) {
    const cliCtx = createContext(options as GlobalOptions, [
      "workflow",
      "recover",
    ]);
    const input: WorkflowRecoverInput = {
      workflowIdOrName,
      runId: options.run as string | undefined,
      acknowledgeUnknown: options.acknowledgeUnknown === true,
      assessOnly: options.assessOnly === true,
    };
    // explicit only: a serve named by the environment must not move a
    // recovery that works on the local repository
    const server = options.server as string | undefined;
    const data = server !== undefined
      ? await recoverOnServer(server, options, input)
      : await recoverLocally(cliCtx, options.repoDir, input);
    renderRecoverResult(cliCtx, workflowIdOrName, data, server);
  },
);
