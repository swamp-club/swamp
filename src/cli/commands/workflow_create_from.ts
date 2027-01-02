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

import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { escapeHiddenCharactersInText } from "../../domain/control_characters.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { quoteShellWord } from "../../domain/shell_word.ts";
import {
  readWorkflowDraft,
  type WorkflowDraft,
} from "../../domain/workflows/workflow_draft.ts";
import { reviewWorkflowDraft } from "../../domain/workflows/workflow_draft_review.ts";
import { workflowNameViolation } from "../../domain/workflows/workflow.ts";
import { registerShutdownHandler } from "../../infrastructure/process/shutdown_handlers.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { userErrorFromSwampError } from "../../libswamp/errors.ts";
import {
  createModelMethodDescribeDeps,
  modelMethodDescribe,
  type ModelMethodDescribeData,
} from "../../libswamp/models/method_describe.ts";
import type { ModelMethodRunView } from "../../libswamp/models/model_method_run_view.ts";
import type { ModelMethodRunEvent } from "../../libswamp/models/run.ts";
import { consumeStream, type EventHandlers } from "../../libswamp/stream.ts";
import type { ModelMethodRunRenderer } from "../../presentation/renderers/model_method_run.ts";
import {
  renderWorkflowDraft,
  renderWorkflowDraftDeclined,
  type WorkflowDraftData,
  workflowDraftLines,
} from "../../presentation/renderers/workflow_draft.ts";
import type { ModelMethodDescribeResponse } from "../../serve/protocol.ts";
import { ModelMethodDescribeReplySchema } from "../../serve/reply_schemas.ts";
import { type CommandContext, resolveRepoDir } from "../context.ts";
import { mergeInputArgs, parseInputs } from "../input_parser.ts";
import { promptConfirmation, stdinIsInteractive } from "../prompt_helpers.ts";
import {
  requestServerResponse,
  requireWorkflowDrafts,
  runModelMethodOverServer,
} from "../remote_run.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import { runMethodInCheckout } from "./model_method_run.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

interface ServerTarget {
  server: string;
  token?: string;
}

interface DraftSource {
  behavior: string;
  method: string;
}

const LAST_OUTPUT_LINES = 20;

/** the draft to save, or undefined when it was only shown */
export async function draftWorkflow(
  cliCtx: CommandContext,
  options: AnyOptions,
  name: string,
  target: ServerTarget | undefined,
): Promise<WorkflowDraft | undefined> {
  const violation = workflowNameViolation(name);
  if (violation) {
    throw new UserError(`Invalid workflow name: ${name}. ${violation}`);
  }
  const from = options.from as string;
  const source = draftSource(from);
  if (target) await requireWorkflowDrafts(target);
  assertDrafts(from, await describeMethod(options, source, cliCtx, target));

  const capture = new DraftRunCapture(cliCtx);
  if (target) {
    await runOnServer(target, options, source, capture);
  } else {
    await runMethodInCheckout(
      // quiet keeps the hint about a first run out of this command
      { ...options, quiet: true },
      source.behavior,
      source.method,
      {},
      "behavior",
      () => capture,
    );
  }
  // the run has ended and let go of its locks before anyone is asked
  const draft = await readWorkflowDraft(name, capture.attributes(from));

  const digest = options.digest as string | undefined;
  if (digest !== undefined) {
    if (digest === draft.digest) return draft;
    throw new UserError(
      `The draft is not the one that was reviewed, so nothing was saved. Its digest is now ${draft.digest}. Review it again: run the command without --digest.`,
      "workflow_draft_changed",
    );
  }

  const data: WorkflowDraftData = {
    name,
    from,
    saved: false,
    digest: draft.digest,
    workflow: draft.content,
    warnings: draft.warnings,
    ...reviewWorkflowDraft(draft.workflow),
  };
  if (cliCtx.outputMode === "log" && stdinIsInteractive()) {
    const yes = await promptConfirmation(
      `Save this workflow as '${name}'?`,
      [...workflowDraftLines(data), ""],
    );
    if (yes) return draft;
    renderWorkflowDraftDeclined();
    return undefined;
  }
  renderWorkflowDraft(
    data,
    cliCtx.outputMode,
    saveCommand(name, options, draft.digest),
  );
  if (cliCtx.outputMode === "log") Deno.exitCode = 1;
  return undefined;
}

/** the method is what follows the last dot */
function draftSource(from: string): DraftSource {
  const dot = from.lastIndexOf(".");
  if (from.startsWith("@")) {
    throw new UserError(
      `--from takes the name of a behavior, not a type: ${from}. Create a behavior of that type first, then use <behavior>.<method>.`,
    );
  }
  if (dot < 1 || dot === from.length - 1) {
    throw new UserError(
      `--from takes <behavior>.<method>, such as 'my-agent.draft', not '${from}'.`,
    );
  }
  return { behavior: from.slice(0, dot), method: from.slice(dot + 1) };
}

async function describeMethod(
  options: AnyOptions,
  source: DraftSource,
  cliCtx: CommandContext,
  target: ServerTarget | undefined,
): Promise<ModelMethodDescribeData> {
  if (target) {
    const response = await requestServerResponse<ModelMethodDescribeResponse>(
      target,
      {
        type: "model.method.describe",
        payload: { modelIdOrName: source.behavior, methodName: source.method },
      },
      ModelMethodDescribeReplySchema,
    );
    return response.data as unknown as ModelMethodDescribeData;
  }
  const { repoDir } = await requireInitializedRepoReadOnly({
    repoDir: resolveRepoDir(options.repoDir),
    outputMode: cliCtx.outputMode,
  });
  await modelRegistry.ensureLoaded();
  let described: ModelMethodDescribeData | undefined;
  await consumeStream(
    modelMethodDescribe(
      createLibSwampContext({ logger: cliCtx.logger }),
      createModelMethodDescribeDeps(repoDir),
      source.behavior,
      source.method,
    ),
    {
      resolving: () => {},
      completed: (e) => {
        described = e.data;
      },
      error: (e) => {
        throw userErrorFromSwampError(e.error);
      },
    },
  );
  if (!described) throw new UserError(`Can't describe ${source.method}`);
  return described;
}

function assertDrafts(from: string, described: ModelMethodDescribeData): void {
  const { kind, kindSource } = described.method;
  if (kindSource === "declared" && (kind === "read" || kind === "list")) return;
  throw new UserError(
    `${from} can't draft a workflow: --from runs only a method whose type declares it as 'read' or 'list', and this one ${
      kindSource === "declared" ? `is '${kind}'` : "declares no kind"
    }. It was not run.`,
    "not_a_read_method",
  );
}

async function runOnServer(
  target: ServerTarget,
  options: AnyOptions,
  source: DraftSource,
  capture: DraftRunCapture,
): Promise<void> {
  const { inputs } = await parseInputs({ input: mergeInputArgs(options) });
  const abort = new AbortController();
  const shutdown = registerShutdownHandler({
    handler: () => abort.abort(),
    forceExitOnRepeat: true,
    stopsCatchUps: true,
    leaveHangup: true,
  });
  try {
    await consumeStream(
      runModelMethodOverServer({
        ...target,
        signal: abort.signal,
        payload: {
          modelIdOrName: source.behavior,
          methodName: source.method,
          inputs,
          lastEvaluated: false,
        },
      }) as AsyncIterable<ModelMethodRunEvent>,
      capture.handlers(),
    );
  } finally {
    shutdown.dispose();
  }
}

/** shows none of the run but its warnings, and keeps what it gave */
class DraftRunCapture implements ModelMethodRunRenderer {
  #run: ModelMethodRunView | undefined;
  readonly #output: string[] = [];

  constructor(private readonly cliCtx: CommandContext) {}

  handlers(): EventHandlers<ModelMethodRunEvent> {
    const ended = (e: { run: ModelMethodRunView }) => {
      this.#run = e.run;
    };
    return {
      validating_inputs: () => {},
      resolving_model: () => {},
      auto_created: () => {},
      definition_brought_back: () => {},
      definition_refused_before: () => {},
      global_args_updated: () => {},
      global_args_run_only: () => {},
      definition_tags_not_applied: () => {},
      model_resolved: () => {},
      env_var_warning: () => {},
      evaluating_expressions: () => {},
      executing: () => {},
      method_output: (e) => {
        this.#output.push(e.line);
        if (this.#output.length > LAST_OUTPUT_LINES) this.#output.shift();
      },
      method_event: (e) => {
        if ("message" in e.event && typeof e.event.message === "string") {
          this.cliCtx.logger.warn("{message}", {
            message: escapeHiddenCharactersInText(e.event.message),
          });
        }
      },
      data_artifact_saved: () => {},
      report_started: () => {},
      report_completed: () => {},
      report_failed: () => {},
      completed: ended,
      cancelled: ended,
      auto_gc_started: () => {},
      auto_gc_completed: () => {},
      error: (e) => {
        throw userErrorFromSwampError(e.error);
      },
    };
  }

  runFailed(): boolean {
    return this.#run !== undefined && this.#run.status !== "succeeded";
  }

  attributes(from: string): Record<string, unknown> {
    const run = this.#run;
    if (run?.status !== "succeeded") {
      const why = run?.status === "cancelled" ? "was cancelled" : "failed";
      throw markErrorPaths(
        new UserError(
          [
            `${from} ${why}, so there is no draft.`,
            ...this.#output,
            ...(run?.logFile ? [`Full output: ${run.logFile}`] : []),
          ].join("\n"),
        ),
        [run?.logFile],
      );
    }
    const resources = run.dataArtifacts.filter(({ tags }) =>
      tags?.type === "resource"
    );
    if (resources.length !== 1) {
      throw new UserError(
        `${from} must give exactly one resource, the draft. It gave ${resources.length}.`,
        "invalid_workflow_draft",
      );
    }
    const [{ attributes }] = resources;
    if (attributes === undefined) {
      throw new UserError(
        `${from} gave a draft that is too large to read from its run.`,
        "invalid_workflow_draft",
      );
    }
    return attributes;
  }
}

function saveCommand(
  name: string,
  options: AnyOptions,
  digest: string,
): string {
  const words = ["swamp", "workflow", "create", name, "--from", options.from];
  for (const input of mergeInputArgs(options) ?? []) {
    words.push("--input", input);
  }
  for (
    const [flag, value] of [
      ["--server", options.server],
      ["--repo-dir", options.repoDir],
    ]
  ) {
    if (value !== undefined) words.push(flag, value);
  }
  return [...words, "--digest", digest].map(quoteShellWord).join(" ");
}
