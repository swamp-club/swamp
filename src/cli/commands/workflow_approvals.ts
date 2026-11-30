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

import { fanOutGatePromptText } from "../../domain/workflows/fan_out_gates.ts";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createWorkflowApprovalsDeps,
  type ExpiredApproval,
  type PendingApproval,
  workflowApprovals,
  type WorkflowApprovalsEvent,
} from "../../libswamp/workflows/approvals.ts";
import { userErrorFromSwampError } from "../../libswamp/errors.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import type { CommandContext } from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import { checkUnmigratedNamespaceData } from "../resolve_datastore.ts";
import {
  formatCommandTarget,
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { WorkflowApprovalsResponse } from "../../serve/protocol.ts";
import { WorkflowApprovalsReplySchema } from "../../serve/reply_schemas.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import { quoteShellWord } from "../../domain/shell_word.ts";
import { YamlEvaluatedWorkflowRepository } from "../../infrastructure/persistence/yaml_evaluated_workflow_repository.ts";
import { SWAMP_SUBDIRS } from "../../infrastructure/persistence/paths.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

function formatInputsDigest(
  inputs: Readonly<Record<string, unknown>>,
): string | undefined {
  const keys = Object.keys(inputs);
  if (keys.length === 0) return undefined;
  const pairs = keys.sort().map((k) => {
    const v = inputs[k];
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return `${k}=${s}`;
  });
  const digest = pairs.join(", ");
  return digest.length > 80 ? digest.slice(0, 77) + "..." : digest;
}

/**
 * The command that cancels a suspended run. A run a serve instance started
 * is refused by a local cancel, so it gets the `--server` form, with a
 * placeholder when no server was named.
 */
function cancelCommand(
  run: { workflowName: string; runId: string; serveStarted: boolean },
  target: string,
): string {
  const runId = quoteShellWord(run.runId);
  if (target) return `swamp workflow cancel --run ${runId}${target}`;
  if (run.serveStarted) {
    return `swamp workflow cancel --run ${runId} --server <url>`;
  }
  return `swamp workflow cancel ${
    quoteShellWord(run.workflowName)
  } --run ${runId}`;
}

function renderExpired(
  cliCtx: CommandContext,
  expired: ExpiredApproval[],
  target: string,
): void {
  if (expired.length === 0) return;
  const quiet = cliCtx.verbosity === "quiet";
  cliCtx.logger.info(
    "Expired gates ({count}): past their timeout, so they can only be cancelled",
    { count: expired.length },
  );
  for (const item of expired) {
    cliCtx.logger.info(
      "{workflowName} / {stepName} — expired",
      { workflowName: item.workflowName, stepName: item.stepName },
    );
    cliCtx.logger.info("  Run:          {runId}", { runId: item.runId });
    cliCtx.logger.info(
      "  Suspended at: {suspendedAt}",
      { suspendedAt: item.suspendedAt },
    );
    cliCtx.logger.info(
      "  Expired at:   {expiredAt} (timeout {timeoutSeconds}s)",
      { expiredAt: item.expiredAt, timeoutSeconds: item.timeoutSeconds },
    );
    if (item.canCancel === false) {
      cliCtx.logger.info(
        "  You can't cancel this run on this server",
      );
    } else if (!quiet) {
      writeOutput(`  ${cancelCommand(item, target)}`);
    }
    if (item.parentRun) {
      if (item.parentWaiting === false) {
        cliCtx.logger.info(
          "  Nested run of {parentWorkflow} ({parentRunId}): the parent no longer waits on it",
          {
            parentWorkflow: item.parentRun.workflowName,
            parentRunId: item.parentRun.runId,
          },
        );
      } else if (!quiet) {
        const parentName = escapeControlCharacters(item.parentRun.workflowName);
        if (item.canCancel === false) {
          writeOutput(`  Nested run of ${parentName}: the parent waits on it`);
        } else {
          const cancelParent = item.parentRun.canCancel === false
            ? ""
            : `; cancel it with ${cancelCommand(item.parentRun, target)}`;
          writeOutput(
            `  Nested run of ${parentName}: the parent stays suspended after this cancel${cancelParent}`,
          );
        }
      }
    }
  }
}

function decisionRefusal(item: PendingApproval): string | undefined {
  if (item.canDecide !== false) return undefined;
  const condition = item.canDecideReason === "grant-condition";
  if (item.canCancel === false) {
    return condition
      ? "  You can't decide or cancel this run: a grant condition refuses you, so someone else must decide it"
      : "  You can't decide or cancel this run on this server";
  }
  return condition
    ? "  You can't decide this run: a grant condition refuses you, for example if you started it"
    : "  You can't decide this run on this server";
}

export function renderApprovals(
  cliCtx: CommandContext,
  pending: PendingApproval[],
  expired: ExpiredApproval[] = [],
  server?: string,
): void {
  const target = formatCommandTarget({ server });
  if (cliCtx.outputMode === "json") {
    console.log(JSON.stringify({ approvals: pending, expired }, null, 2));
  } else {
    if (pending.length === 0) {
      cliCtx.logger.info("No workflows awaiting approval");
    } else {
      for (const item of pending) {
        const inputsDigest = formatInputsDigest(item.inputs);
        cliCtx.logger.info(
          "{workflowName} / {stepName} — {prompt}",
          {
            workflowName: item.workflowName,
            stepName: item.stepName,
            prompt: item.prompt ?? "(no prompt)",
          },
        );
        cliCtx.logger.info(
          "  Run:          {runId}",
          { runId: item.runId },
        );
        if (item.suspendedAt) {
          cliCtx.logger.info(
            "  Suspended at: {suspendedAt}",
            { suspendedAt: item.suspendedAt },
          );
        }
        if (inputsDigest) {
          cliCtx.logger.info(
            "  Inputs:       {inputs}",
            { inputs: inputsDigest },
          );
        }
        // the first line repeats the prompt above
        for (
          const line of item.fanOutGate !== undefined
            ? fanOutGatePromptText(item.fanOutGate).split("\n").slice(1)
            : []
        ) {
          writeOutput(`  ${escapeControlCharacters(line)}`);
        }
        const refusal = decisionRefusal(item);
        if (refusal) cliCtx.logger.info(refusal);
        // serve always answers canCancel, so a refusal without it is an older
        // serve, whose CLI cancel needs admin
        const cancelMayBeRefused = item.canDecide === false &&
          item.canCancel === undefined;
        if (cancelMayBeRefused) {
          cliCtx.logger.info("  This server may refuse a cancel without admin");
        }
        const mayCancel = item.canCancel !== false;
        // commands go through writeOutput because LogTape quotes values and the
        // pretty sink wraps lines, breaking copy-pasted commands; step names
        // are shell-quoted since any non-empty string is valid
        const quiet = cliCtx.verbosity === "quiet";
        const workflow = quoteShellWord(item.workflowName);
        const step = quoteShellWord(item.stepName);
        const runId = quoteShellWord(item.runId);
        // A serve instance fetches a parent record it does not hold before
        // it decides, so a record missing there may only not be local yet.
        const parentGone = item.parentMissing === true && server === undefined;
        if (item.parentEnded || parentGone || item.canDecide === false) {
          // the run above it ended, its record is gone, or this caller is
          // refused on this run: only the cancel is offered, to who may use it
          if (!quiet && mayCancel) {
            writeOutput(
              `  ${
                cancelCommand(
                  { ...item, serveStarted: item.serveStarted === true },
                  target,
                )
              }`,
            );
          }
        } else if (!quiet) {
          writeOutput(
            `  swamp workflow approve ${workflow} ${step} --run ${runId}${target}`,
          );
          writeOutput(
            `  swamp workflow reject  ${workflow} ${step} --run ${runId}${target}`,
          );
          if (item.canResume !== false) {
            writeOutput(
              `  After approval: swamp workflow resume ${workflow} --run ${runId}${target}`,
            );
          }
        }
        if (item.parentRun) {
          if (parentGone) {
            cliCtx.logger.info(
              mayCancel
                ? "  Nested run of {parentWorkflow} ({parentRunId}): the parent run's record no longer exists, so this run cannot continue. Cancel it, or restore the record"
                : "  Nested run of {parentWorkflow} ({parentRunId}): the parent run's record no longer exists, so this run cannot continue",
              {
                parentWorkflow: item.parentRun.workflowName,
                parentRunId: item.parentRun.runId,
              },
            );
          } else if (item.parentMissing) {
            cliCtx.logger.info(
              "  Nested run of {parentWorkflow} ({parentRunId}): the server holds no record of the parent run. Approve and reject fetch it first and are refused if there is none; resume is refused until the server has it",
              {
                parentWorkflow: item.parentRun.workflowName,
                parentRunId: item.parentRun.runId,
              },
            );
          } else if (item.parentEnded) {
            cliCtx.logger.info(
              mayCancel
                ? "  Nested run of {parentWorkflow} ({parentRunId}): the parent ended or moved on, so this gate can no longer be decided. Cancel this run"
                : "  Nested run of {parentWorkflow} ({parentRunId}): the parent ended or moved on, so this gate can no longer be decided",
              {
                parentWorkflow: item.parentRun.workflowName,
                parentRunId: item.parentRun.runId,
              },
            );
          } else if (item.parentWaiting === false) {
            cliCtx.logger.info(
              "  Nested run of {parentWorkflow} ({parentRunId}): the parent no longer waits on it",
              {
                parentWorkflow: item.parentRun.workflowName,
                parentRunId: item.parentRun.runId,
              },
            );
          } else if (!quiet && item.parentRun.canResume === false) {
            writeOutput(
              `  Nested run of ${
                escapeControlCharacters(item.parentRun.workflowName)
              }: once this run finishes, someone who holds run on it must resume it`,
            );
          } else if (!quiet) {
            writeOutput(
              `  Nested run of ${
                escapeControlCharacters(item.parentRun.workflowName)
              }: once this run finishes, swamp workflow resume ${
                quoteShellWord(item.parentRun.workflowName)
              } --run ${quoteShellWord(item.parentRun.runId)}${target}`,
            );
          }
        }
      }
    }
    renderExpired(cliCtx, expired, target);
  }
}

export const workflowApprovalsCommand = withRemoteOptions(
  new Command()
    .name("approvals")
    .description(
      "List all workflow runs awaiting manual approval, and gates that expired",
    )
    .example("List pending approvals", "swamp workflow approvals")
    .example(
      "List via server",
      "swamp workflow approvals --server ws://localhost:9090",
    )
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    ),
).action(async function (options: AnyOptions) {
  const cliCtx = createContext(options as GlobalOptions, [
    "workflow",
    "approvals",
  ]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<WorkflowApprovalsResponse>(
      { server, token },
      {
        type: "workflow.approvals",
        payload: {},
      },
      WorkflowApprovalsReplySchema,
    );
    // An older serve sends no expired list.
    const data = response.data as {
      approvals?: PendingApproval[];
      expired?: ExpiredApproval[];
    };
    renderApprovals(
      cliCtx,
      data.approvals ?? [],
      data.expired ?? [],
      options.server as string | undefined,
    );
    return;
  }

  // read-only: it never takes the v3 writer lease, which would start a
  // replication lineage on a bucket
  const { repoDir, repoContext, datastoreResolver } =
    await requireInitializedRepoReadOnly({
      repoDir: resolveRepoDir(options.repoDir),
      outputMode: cliCtx.outputMode,
    });

  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  const runRepo = repoContext.workflowRunRepo;
  const evaluatedRepo = new YamlEvaluatedWorkflowRepository(
    repoDir,
    datastoreResolver.resolvePath(SWAMP_SUBDIRS.workflowsEvaluated),
  );
  const deps = createWorkflowApprovalsDeps(
    repoContext.workflowRepo,
    runRepo,
    (workflowId, signal) =>
      runRepo.findByStatus(workflowId, "suspended", signal),
    (workflowId) => evaluatedRepo.findById(workflowId),
  );

  let pending: PendingApproval[] = [];
  let expired: ExpiredApproval[] = [];
  await consumeStream<WorkflowApprovalsEvent>(
    workflowApprovals(ctx, deps),
    {
      resolving: () => {},
      completed: (e) => {
        pending = e.data.approvals;
        expired = e.data.expired;
      },
      error: (e) => {
        throw userErrorFromSwampError(e.error);
      },
    },
  );

  renderApprovals(cliCtx, pending, expired);

  if (pending.length === 0) {
    const datastoreConfig = datastoreResolver.config();
    const unmigrated = await checkUnmigratedNamespaceData(datastoreConfig);
    if (unmigrated.length > 0) {
      cliCtx.logger.warn(
        "Un-migrated data found at root level ({dirs}). " +
          "Run 'swamp datastore namespace migrate' to preview, " +
          'then --confirm to move data under the "{namespace}" namespace.',
        { dirs: unmigrated.join(", "), namespace: datastoreConfig.namespace },
      );
    }
  }
});
