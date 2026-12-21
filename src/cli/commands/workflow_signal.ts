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
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createWorkflowSignalDeps,
  signalRefusalKind,
  workflowSignal,
  type WorkflowSignalAddress,
  type WorkflowSignalData,
  type WorkflowSignalPendingData,
  type WorkflowSignalStartedData,
} from "../../libswamp/workflows/signal.ts";
import { userErrorFromSwampError } from "../../libswamp/errors.ts";
import {
  type CommandContext,
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  libSwampContextForRepo,
  requireInitializedRepoUnlocked,
  signalWaitsOf,
} from "../repo_context.ts";
import { errorPaths, markErrorPaths, UserError } from "../../domain/errors.ts";
import {
  signalRefusalFromDetails,
  SignalRefusedUserError,
} from "../../domain/workflows/signal_refused_user_error.ts";
import type { SwampError } from "../../libswamp/errors.ts";
import {
  commandTargetOf,
  DECIDED_ON_SERVE_OPTION_TEXTS,
  requestNewerServerResponse,
  requireSignalScope,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  ServerResponseError,
  withRemoteOptions,
} from "../remote_run.ts";
import type {
  WorkflowSignalAcceptedResponseData,
  WorkflowSignalPayload,
  WorkflowSignalPendingResponseData,
  WorkflowSignalResponse,
  WorkflowSignalResponseData,
  WorkflowSignalStartedResponseData,
} from "../../serve/protocol.ts";
import { WorkflowSignalReplySchema } from "../../serve/reply_schemas.ts";
import { SERVER_WAITS_COMMAND } from "../../serve/protocol.ts";
import {
  IDEMPOTENCY_KEY_FORM,
  isIdempotencyKey,
  isWaitKey,
  SIGNAL_WORKFLOW_MAX_LENGTH,
  WAIT_KEY_FORM,
} from "../../domain/workflows/signal_wait.ts";
import {
  isWaitScope,
  WAIT_SCOPE_FORM,
} from "../../domain/workflows/wait_scope.ts";
import { normalizeWaitId } from "../../domain/workflows/signal_wait_records.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { escapeControlCharacters } from "../../domain/control_characters.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

/**
 * Parses the `--payload` flag. The payload must be JSON; what it may contain
 * is decided by the wait's schema, not here.
 */
export function parseSignalPayload(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new UserError(
      `--payload is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function parseSignalAddress(
  waitId: string | undefined,
  options: { workflow?: string; key?: string; scope?: string },
): WorkflowSignalAddress {
  const { workflow, key, scope } = options;
  if (scope !== undefined && (workflow === undefined || key === undefined)) {
    throw new UserError(
      waitId !== undefined
        ? "--scope goes with --workflow and --key: a wait ID already names one wait."
        : "--scope goes with --workflow and --key: it names one item of a key.",
    );
  }
  if (scope !== undefined && !isWaitScope(scope)) {
    throw new UserError(`--scope must be ${WAIT_SCOPE_FORM}.`);
  }
  if (waitId !== undefined && workflow === undefined && key === undefined) {
    return { waitId };
  }
  if (waitId === undefined && workflow !== undefined && key !== undefined) {
    return { workflow, key, ...(scope !== undefined ? { scope } : {}) };
  }
  throw new UserError(
    waitId === undefined && workflow === undefined && key === undefined
      ? "Name the wait to signal: give its wait ID, or --workflow with --key."
      : waitId !== undefined
      ? "Give a wait ID, or --workflow with --key, not both."
      : "Give --workflow and --key together: the key is one a wait_for_signal step of that workflow declares.",
  );
}

/**
 * Checks the `--idempotency-key` flag. The key is kept on the signal's
 * receipt, so only a narrow form is taken.
 */
export function parseIdempotencyKey(
  raw: string | undefined,
): string | undefined {
  if (raw === undefined || isIdempotencyKey(raw)) return raw;
  throw new UserError(
    `--idempotency-key must be ${IDEMPOTENCY_KEY_FORM}.`,
  );
}

/**
 * Renders a delivered signal in log or JSON mode. The command to run next
 * goes through writeOutput, not the logger, so it can be copied as printed.
 * `--quiet` hides it, as it hides the logger's info lines. `commandTarget`
 * is appended to that command in both modes, so it reaches the same
 * repository from another directory. `via` says whether serve answered, and so
 * may act on the run itself after a nested run finished.
 */
export function renderSignalResult(
  cliCtx: CommandContext,
  result: WorkflowSignalData,
  commandTarget = "",
  via: "local" | "serve" = "local",
): void {
  const data = {
    ...result,
    resumeCommand: `${result.resumeCommand}${commandTarget}`,
  };
  if (cliCtx.outputMode === "json") {
    console.log(JSON.stringify(data));
    return;
  }
  const resumeCommand = escapeControlCharacters(data.resumeCommand);
  const resumeHint = data.nestedRuns === "finished" && via === "local"
    ? `Its nested runs have finished, but swamp serve does not move a parent past a nested run after a local signal. Resume the run: ${resumeCommand}`
    : `swamp serve resumes the run by itself where auto-resume applies. Otherwise: ${resumeCommand}`;
  const unreadHint = via === "serve"
    ? `The server has no copy yet of a nested run the run waits on. swamp serve fetches it where it can, and resumes the run by itself if that run has finished and auto-resume applies. ` +
      `Otherwise, once it has finished: ${resumeCommand}`
    : `The run waits on a nested run this host has no copy of, so it cannot tell whether that run finished. ` +
      `Once it has, resume the run where it is: ${resumeCommand}`;
  if (data.key === undefined) {
    cliCtx.logger
      .info`Signalled step ${data.stepName} in workflow ${data.workflowName}`;
  } else if (data.scope !== undefined) {
    cliCtx.logger
      .info`Signalled step ${data.stepName} in workflow ${data.workflowName}: wait ${data.waitId} holding key ${data.key} for scope ${data.scope}, signal ${data.signal.id}`;
  } else {
    // By key the caller never typed the wait ID, so the line names the wait
    // that took the signal and the receipt.
    cliCtx.logger
      .info`Signalled step ${data.stepName} in workflow ${data.workflowName}: wait ${data.waitId} holding key ${data.key}, signal ${data.signal.id}`;
  }
  if (cliCtx.verbosity === "quiet") return;
  if (data.duplicate) {
    writeOutput(
      `A signal with this idempotency key was already received at ${
        escapeControlCharacters(data.signal.receivedAt)
      } and settled the wait. This one was not delivered again.` +
        // The reply that was lost is where the sender would have read this.
        (data.awaitingResume
          ? ` If the run was not resumed since: ${resumeCommand}`
          : ""),
    );
    return;
  }
  if (data.taken) {
    // The step took the signal as it opened its wait, or another reader gave
    // it to a wait that was open already. Only the run tells the two apart.
    writeOutput(
      data.awaitingResume
        ? `The step's wait took the signal while its run was suspended. ${resumeHint}`
        : !data.runRecordAvailable
        ? `The step's wait took the signal. This host has no copy of the run, so it cannot tell whether the run went on by itself. ` +
          `Check with "swamp workflow waits", and if the run is suspended resume it where it is: ${resumeCommand}`
        : data.nestedRuns === "unread"
        ? `The step's wait took the signal. ${unreadHint}`
        : "The step took the signal, and its run has nothing to resume: it went on without waiting, or it still waits on something else.",
    );
    return;
  }
  // The step shows as waiting until the resume applies the signal.
  writeOutput(
    data.awaitingResume
      ? resumeHint
      : !data.runRecordAvailable
      ? `This host has no copy of the run, so it cannot tell whether the run still waits on something else. ` +
        `Check with "swamp workflow waits", then resume where the run is: ${resumeCommand}`
      : data.nestedRuns === "unread"
      ? unreadHint
      : `The run still waits on something else. Once that settles: ${resumeCommand}`,
  );
}

/**
 * a server names the key and workflow only to a caller who may read the
 * workflow; nothing is said of a run, since none took the signal
 */
export function renderPendingSignalResult(
  cliCtx: CommandContext,
  data: WorkflowSignalPendingData | WorkflowSignalPendingResponseData,
): void {
  if (cliCtx.outputMode === "json") {
    console.log(JSON.stringify({ ...data, pending: true }));
    return;
  }
  if (data.heldForRun) {
    cliCtx.logger
      .info`Signal ${data.signal.id} is held until the item's busy run ends`;
  } else if (
    data.key !== undefined && data.workflowName !== undefined &&
    data.scope !== undefined
  ) {
    cliCtx.logger
      .info`Signal ${data.signal.id} is held for key ${data.key} and scope ${data.scope} of workflow ${data.workflowName} until ${data.heldUntil}`;
  } else if (data.key !== undefined && data.workflowName !== undefined) {
    cliCtx.logger
      .info`Signal ${data.signal.id} is held for key ${data.key} of workflow ${data.workflowName} until ${data.heldUntil}`;
  } else {
    cliCtx.logger
      .info`Signal ${data.signal.id} is held until ${data.heldUntil}`;
  }
  if (cliCtx.verbosity === "quiet") return;
  if (data.duplicate) {
    writeOutput(
      `A signal with this idempotency key was already received at ${
        escapeControlCharacters(data.signal.receivedAt)
      } and is the one held. Nothing more was stored.`,
    );
    return;
  }
  if (data.heldForRun) {
    writeOutput(
      "A run that this workflow's signal trigger started holds the item and is busy. It takes the signal when it waits on the key; if it ends without taking it, the signal starts the item's next run.",
    );
    return;
  }
  writeOutput(
    `No wait holds the key${
      data.scope !== undefined ? " for that scope" : ""
    } yet. A step that opens its wait by then takes the signal and does not wait; after that the signal is ignored.`,
  );
  // A retry after a lost reply is held as a second signal. The wait that
  // last held the key says whether the first one landed.
  const last = data.lastWait;
  if (last?.settledAs === "accepted") {
    writeOutput(
      `The last wait under the key${
        data.scope !== undefined ? " for that scope" : ""
      } was settled by ${
        last.receipt
          ? `signal ${escapeControlCharacters(last.receipt.id)}`
          : "a signal"
      } at ${
        escapeControlCharacters(last.settledAt)
      }. If this is a retry of a signal sent at about that time, the first one landed and this one is held for the next run.`,
    );
  }
}

const SIGNAL_WAIT_ID_MAX_LENGTH = 64;

/**
 * the server accepts only a UUID wait ID and a bounded workflow and key, and
 * answers anything else as malformed, which reads as needing an upgrade; such
 * an address names no wait, so answer it locally
 */
export function remoteSignalPayload(
  address: WorkflowSignalAddress,
  payload: unknown,
  idempotencyKey?: string,
): WorkflowSignalPayload {
  const keyed = idempotencyKey !== undefined ? { idempotencyKey } : {};
  if ("waitId" in address) {
    // sent as typed, so serve's refusals name it as the local ones do; serve
    // finds the wait by its normalized form and takes at most 64 characters
    const id = normalizeWaitId(address.waitId);
    if (id === undefined) {
      throw new SignalRefusedUserError(
        `Signal wait not found: ${address.waitId}`,
        "not_found",
        "unknown",
      );
    }
    return {
      waitId: address.waitId.length <= SIGNAL_WAIT_ID_MAX_LENGTH
        ? address.waitId
        : id,
      payload,
      ...keyed,
    };
  }
  if (
    address.workflow.length === 0 ||
    address.workflow.length > SIGNAL_WORKFLOW_MAX_LENGTH ||
    !isWaitKey(address.key)
  ) {
    // Named as the local command names a key address: quoted, with control
    // characters replaced so typed text cannot write to the terminal.
    const shown = (text: string) =>
      // deno-lint-ignore no-control-regex
      text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
    throw new SignalRefusedUserError(
      `Signal wait not found: key "${shown(address.key)}" of workflow "${
        shown(address.workflow)
      }"` +
        (address.workflow.length > SIGNAL_WORKFLOW_MAX_LENGTH
          ? `. A workflow whose name is over ${SIGNAL_WORKFLOW_MAX_LENGTH} characters is signalled by its ID.`
          : "") +
        // The server answers a key in the wrong form as one no step
        // declares; the command knows why, and says so.
        (!isWaitKey(address.key)
          ? `. No step can declare that key: a key is ${WAIT_KEY_FORM}.`
          : ""),
      "not_found",
      "unknown",
    );
  }
  return {
    workflow: address.workflow,
    key: address.key,
    ...(address.scope !== undefined ? { scope: address.scope } : {}),
    payload,
    // This command reads a pending reply; a server holds no signal for a
    // client that does not say so.
    acceptsPending: true,
    // Nor does it answer one with the receipt alone.
    acceptsReceipt: true,
    // Nor one that tells it the signal started a run.
    acceptsStarted: true,
    ...keyed,
  };
}

/**
 * Renders a signal delivered through a server. The server names the
 * workflow, the run and the step only to a caller who may read the
 * workflow; one who may only signal gets the receipt.
 */
export function renderRemoteSignalResult(
  cliCtx: CommandContext,
  data: WorkflowSignalResponseData,
  commandTarget: string,
): void {
  if (
    data.workflowId !== undefined && data.workflowName !== undefined &&
    data.runId !== undefined && data.jobName !== undefined &&
    data.stepName !== undefined && data.resumeCommand !== undefined
  ) {
    renderSignalResult(
      cliCtx,
      {
        waitId: data.waitId,
        ...(data.key !== undefined ? { key: data.key } : {}),
        ...(data.scope !== undefined ? { scope: data.scope } : {}),
        workflowId: data.workflowId,
        workflowName: data.workflowName,
        runId: data.runId,
        jobName: data.jobName,
        stepName: data.stepName,
        signal: data.signal,
        awaitingResume: data.awaitingResume ?? false,
        runRecordAvailable: data.runRecordAvailable ?? false,
        ...(data.nestedRuns !== undefined
          ? { nestedRuns: data.nestedRuns }
          : {}),
        resumeCommand: data.resumeCommand,
        ...(data.taken ? { taken: true as const } : {}),
        ...(data.duplicate ? { duplicate: true as const } : {}),
      },
      commandTarget,
      "serve",
    );
    return;
  }
  if (cliCtx.outputMode === "json") {
    console.log(JSON.stringify(data));
    return;
  }
  cliCtx.logger
    .info`Signal ${data.signal.id} delivered to wait ${data.waitId}`;
  if (cliCtx.verbosity === "quiet") return;
  if (data.duplicate) {
    writeOutput(
      `A signal with this idempotency key was already received at ${
        escapeControlCharacters(data.signal.receivedAt)
      } and settled the wait. This one was not delivered again.`,
    );
    return;
  }
  // The server does not say which run this was, or whether its step took
  // the signal as it opened its wait and went on.
  writeOutput(
    "If the run is suspended at this wait, the signal takes effect when it is next resumed, by someone who may resume it.",
  );
}

/**
 * for a caller who may signal a workflow but not read it, on a key whose step
 * sets acceptEarly; the server does not say whether a wait took the signal or
 * it is held, so neither does this
 */
export function renderAcceptedSignalResult(
  cliCtx: CommandContext,
  data: WorkflowSignalAcceptedResponseData,
): void {
  if (cliCtx.outputMode === "json") {
    console.log(JSON.stringify({ ...data, accepted: true }));
    return;
  }
  cliCtx.logger.info`Signal ${data.signal.id} accepted`;
  if (cliCtx.verbosity === "quiet") return;
  if (data.duplicate) {
    writeOutput(
      `A signal with this idempotency key was already received at ${
        escapeControlCharacters(data.signal.receivedAt)
      }. Nothing more was done with this one.`,
    );
    return;
  }
  writeOutput(
    "The server does not tell this token whether a step was waiting. A step that waits on the key takes the signal; otherwise it is held for a step that opens its wait in time.",
  );
}

/**
 * a signal for a workflow's signal trigger key that started a run of its item;
 * only serve starts one
 */
export function renderStartedSignalResult(
  cliCtx: CommandContext,
  data: WorkflowSignalStartedResponseData | WorkflowSignalStartedData,
  commandTarget = "",
): void {
  if (cliCtx.outputMode === "json") {
    console.log(JSON.stringify({ ...data, started: true }));
    return;
  }
  cliCtx.logger.info`Signal ${data.signal.id} started run ${data.runId}`;
  if (cliCtx.verbosity === "quiet") return;
  writeOutput(
    data.duplicate
      ? `A signal with this idempotency key already started run ${
        escapeControlCharacters(data.runId)
      } of workflow ${
        escapeControlCharacters(data.workflowName)
      }. Nothing more was done with this one.`
      : `No run of workflow ${
        escapeControlCharacters(data.workflowName)
      } was waiting on key ${escapeControlCharacters(data.key)}${
        data.scope !== undefined
          ? ` for scope ${JSON.stringify(escapeControlCharacters(data.scope))}`
          : ""
      }, so the signal started run ${escapeControlCharacters(data.runId)}.`,
  );
  writeOutput(
    `Follow it: swamp workflow history get ${
      escapeControlCharacters(data.runId)
    }${commandTarget}`,
  );
}

export function signalUserError(error: SwampError): UserError {
  const plain = userErrorFromSwampError(error);
  const refusal = signalRefusalKind(error) === undefined
    ? undefined
    : signalRefusalFromDetails(error.details);
  if (!refusal) return plain;
  return markErrorPaths(
    new SignalRefusedUserError(
      plain.message,
      plain.code,
      refusal.refusal,
      refusal.lastWait,
      refusal.pending,
    ),
    errorPaths(plain),
  );
}

/** a refusal through serve carries the code the same refusal has locally */
const LOCAL_REFUSAL_CODE: Readonly<Record<string, string>> = {
  workflow_signal_refused: "validation_failed",
  not_found: "not_found",
};

export function remoteSignalUserError(
  error: unknown,
  commandTarget = "",
): unknown {
  if (!(error instanceof ServerResponseError)) return error;
  const code = error.code !== undefined &&
      Object.hasOwn(LOCAL_REFUSAL_CODE, error.code)
    ? LOCAL_REFUSAL_CODE[error.code]
    : undefined;
  if (code === undefined) return error;
  const refusal = signalRefusalFromDetails(error.details);
  if (!refusal) return error;
  const message = error.serverMessage.replaceAll(
    SERVER_WAITS_COMMAND,
    `swamp workflow waits${commandTarget}`,
  );
  // A caller who may only signal gets a fixed sentence that names no time.
  const until = refusal.pending?.heldUntil;
  return new SignalRefusedUserError(
    until !== undefined && !message.includes(until)
      ? `${message} The earlier signal is held until ${until}.`
      : message,
    code,
    refusal.refusal,
    refusal.lastWait,
    refusal.pending,
  );
}

export const workflowSignalCommand = withRemoteOptions(
  new Command()
    .name("signal")
    .description(
      "Send a JSON message to a workflow step that waits for a signal. In team mode it goes to serve, which holds every wait: a workflow that waits for a signal is refused in a team member's checkout before it starts, so run it with --server, or from a trigger or schedule",
    )
    .example(
      "Answer a wait",
      `swamp workflow signal 6f1c0a52-3f0e-4c4b-9d53-2f6a7c1e8b90 --payload '{"verdict":"ship"}'`,
    )
    .example(
      "Answer the wait that holds a key",
      `swamp workflow signal --workflow release --key release-verdict --payload '{"verdict":"ship"}'`,
    )
    .example(
      "Answer the wait of one item, when runs wait on a key once per item",
      `swamp workflow signal --workflow change --key approved --scope CHG-1042 --payload '{"verdict":"ship"}'`,
    )
    .example(
      "Answer a wait a server holds",
      `swamp workflow signal 6f1c0a52-3f0e-4c4b-9d53-2f6a7c1e8b90 --payload '{"verdict":"ship"}' --server wss://swamp.example.com`,
    )
    .example(
      "Answer the wait that holds a key on a server",
      `swamp workflow signal --workflow release --key release-verdict --payload '{"verdict":"ship"}' --server wss://swamp.example.com`,
    )
    .arguments("[wait_id:string]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--workflow <id_or_name:string>",
      "With --key, in place of a wait ID: the workflow whose wait holds the key",
    )
    .option(
      "--key <key:string>",
      "With --workflow, in place of a wait ID: the key a wait_for_signal step declares. A step that sets acceptEarly holds a signal sent before its wait opens. Through --server, a key the workflow's signal trigger declares starts a run when none is waiting",
    )
    .option(
      "--scope <value:string>",
      "With --key, the item to signal, when the step sets scope: the value the run was given for the input the step names. Write --scope=<value> for one that starts with a dash",
    )
    .option(
      "--payload <json:string>",
      "The message, as a JSON object matching the wait's schema",
      { required: true },
    )
    .option(
      "--idempotency-key <key:string>",
      "Names this signal across retries (1-128 letters, digits, '.', ':', '-', '_'): one sent again with the same key after it was received is answered with the first, and is not delivered or held twice",
    ),
  DECIDED_ON_SERVE_OPTION_TEXTS,
)
  .action(async function (options: AnyOptions, waitId?: string) {
    const cliCtx = createContext(options as GlobalOptions, [
      "workflow",
      "signal",
    ]);
    const payload = parseSignalPayload(options.payload as string);
    const address = parseSignalAddress(waitId, {
      workflow: options.workflow as string | undefined,
      key: options.key as string | undefined,
      scope: options.scope as string | undefined,
    });
    const idempotencyKey = parseIdempotencyKey(
      options.idempotencyKey as string | undefined,
    );

    const server = resolveServeUrl(options.server as string | undefined);
    if (server) {
      const named = remoteSignalPayload(address, payload, idempotencyKey);
      const token = await resolveServerTokenFromOptions(server, options);
      if ("workflow" in named && named.scope !== undefined) {
        await requireSignalScope({ server, token });
      }
      let response: WorkflowSignalResponse;
      try {
        response = await requestNewerServerResponse<WorkflowSignalResponse>(
          // a server from before wait-key addressing takes a wait ID only
          "waitId" in named ? "signals" : "signalling by workflow and key",
          { server, token },
          { type: "workflow.signal", payload: named },
          WorkflowSignalReplySchema,
        );
      } catch (error) {
        throw remoteSignalUserError(error, commandTargetOf(options));
      }
      if (response.pending !== undefined) {
        renderPendingSignalResult(cliCtx, response.pending);
        return;
      }
      if (response.accepted !== undefined) {
        renderAcceptedSignalResult(cliCtx, response.accepted);
        return;
      }
      if (response.started !== undefined) {
        renderStartedSignalResult(
          cliCtx,
          response.started,
          commandTargetOf(options),
        );
        return;
      }
      // A reply of a kind added since this build has none of them.
      if (response.data === undefined) {
        throw new UserError(
          "The server answered the signal in a form this swamp cannot read; upgrade swamp here, then check what the signal did before sending it again.",
          "unsupported_by_client",
        );
      }
      renderRemoteSignalResult(cliCtx, response.data, commandTargetOf(options));
      return;
    }

    const { repoContext } = await requireInitializedRepoUnlocked({
      repoDir: resolveRepoDir(options.repoDir),
      outputMode: cliCtx.outputMode,
    });

    const ctx = libSwampContextForRepo(repoContext, { logger: cliCtx.logger });
    // A signal creates the wait's outcome record and never writes the run,
    // so it takes no claim and asks nothing of the run's owner.
    const deps = createWorkflowSignalDeps(
      repoContext.workflowRunRepo,
      signalWaitsOf(repoContext),
      repoContext.workflowRepo,
    );
    const commandTarget = commandTargetOf({ repoDir: options.repoDir });

    await consumeStream(
      workflowSignal(ctx, deps, {
        ...address,
        payload,
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      }),
      {
        resolving: () => {},
        completed: (e) => {
          renderSignalResult(cliCtx, e.data, commandTarget);
        },
        pending: (e) => {
          renderPendingSignalResult(cliCtx, e.data);
        },
        // This command builds its deps without startRun, so none arrives.
        started: (e) => {
          renderStartedSignalResult(cliCtx, e.data);
        },
        error: (e) => {
          throw signalUserError(e.error);
        },
      },
    );
  });
