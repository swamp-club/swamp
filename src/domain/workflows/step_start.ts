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

import { createHash } from "node:crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import { z } from "zod";
import { UserError } from "../errors.ts";
import { StepRunSchema } from "./workflow_run.ts";

export const STEP_STARTS_DIR = "starts";

const StepEndSchema = z.object({
  // the attempt the step ran in, named by its time and compared for equality
  // only: a resume may reset the step on a machine whose clock differs
  attempt: z.number().int().nonnegative(),
  step: StepRunSchema.refine(
    (step) => step.status === "succeeded" || step.status === "failed",
    "a journalled end is of a step that succeeded or failed",
  ),
}).strict();

export type StepEndData = z.infer<typeof StepEndSchema>;

const StepStartSchema = z.object({
  workflowId: z.string().min(1),
  runId: z.string().min(1),
  jobName: z.string().min(1),
  stepName: z.string().min(1),
  startedAt: z.number().int().nonnegative(),
  // a reader that predates it refuses the entry and counts the step as cut off
  end: StepEndSchema.optional(),
}).strict().refine(
  (start) =>
    start.end === undefined ||
    (start.end.step.stepName === start.stepName &&
      start.end.step.startedAt !== undefined &&
      Date.parse(start.end.step.startedAt) === start.startedAt),
  "a journalled end is of the start it names",
);

export type StepStartData = z.infer<typeof StepStartSchema>;

/**
 * A step's start, recorded before its method runs; a run's committed starts
 * are its start journal, which recovery reads with the run's record.
 */
export class StepStart {
  readonly workflowId: string;
  readonly runId: string;
  readonly jobName: string;
  readonly stepName: string;
  /** epoch ms, the start time the step's record carries */
  readonly startedAt: number;
  /** how the step ended, as the run's record says it; undefined for a start */
  readonly end: StepEndData | undefined;

  private constructor(data: StepStartData) {
    this.workflowId = data.workflowId;
    this.runId = data.runId;
    this.jobName = data.jobName;
    this.stepName = data.stepName;
    this.startedAt = data.startedAt;
    this.end = data.end;
  }

  static create(data: StepStartData): StepStart {
    return new StepStart(StepStartSchema.parse(data));
  }

  /** refuses any field beyond a start's own, so nothing else rides in one */
  static fromYaml(content: string): StepStart {
    return StepStart.create(StepStartSchema.parse(parseYaml(content)));
  }

  get digest(): string {
    return createHash("sha256")
      .update(JSON.stringify([
        this.jobName,
        this.stepName,
        this.startedAt,
        ...(this.end === undefined ? [] : ["end"]),
      ]))
      .digest("hex");
  }

  /** one start of one step has one name, and its end another, so neither overwrites */
  get fileName(): string {
    return `${this.digest}.yaml`;
  }

  toYaml(): string {
    // through JSON, which drops the undefined fields YAML refuses
    return stringifyYaml(JSON.parse(JSON.stringify(this.toData())));
  }

  toData(): StepStartData {
    return {
      workflowId: this.workflowId,
      runId: this.runId,
      jobName: this.jobName,
      stepName: this.stepName,
      startedAt: this.startedAt,
      ...(this.end === undefined ? {} : { end: this.end }),
    };
  }

  equals(other: StepStart): boolean {
    return this.workflowId === other.workflowId &&
      this.runId === other.runId && this.jobName === other.jobName &&
      this.stepName === other.stepName && this.startedAt === other.startedAt &&
      JSON.stringify(this.end) === JSON.stringify(other.end);
  }
}

/**
 * the datastore's commit-unreachable code, so the command exits as a commit
 * that never reached storage does
 */
export const STEP_START_UNRECORDED_CODE = "datastore_v3_commit_unreachable";

export interface UnrecordedStart {
  readonly workflowId: string;
  readonly workflowName: string;
  readonly runId: string;
  /** undefined when the run's move into running is what could not commit */
  readonly stepName?: string;
  readonly jobName?: string;
  /** set when the start that could not commit was a nested run's */
  readonly nestedRunId?: string;
}

/** endLanded: whether the run's failed record committed, so resume, not recover */
export class StepStartUnrecordedError extends UserError {
  constructor(
    cause: unknown,
    readonly start: UnrecordedStart,
    readonly endLanded?: boolean,
    readonly endFailure?: unknown,
  ) {
    const refusal = refusalOf(cause);
    const what = start.stepName === undefined
      ? `the start of workflow run ${start.runId}`
      : start.nestedRunId !== undefined
      ? `a step start in nested run ${start.nestedRunId}, under step ` +
        `${start.stepName} of workflow run ${start.runId}`
      : `the start of step ${start.stepName} of workflow run ${start.runId}`;
    const next = refusal !== undefined
      ? start.stepName === undefined
        ? `No step of it ran. If swamp workflow history shows the run as ` +
          `running, run swamp workflow recover ${start.workflowName} --run ` +
          `${start.runId} before resuming it.`
        : endLanded === true
        ? `The run is recorded as failed.`
        : `The run is still recorded as running; run swamp workflow ` +
          `recover ${start.workflowName} --run ${start.runId} before ` +
          `resuming it.`
      : start.stepName === undefined
      ? `No step of it ran. Once the datastore is reachable, if swamp ` +
        `workflow history shows the run as running, run swamp workflow ` +
        `recover ${start.workflowName} --run ${start.runId}, then resume ` +
        `it; otherwise run swamp workflow run ${start.workflowName} again.`
      : endLanded === true
      ? `The run is recorded as failed; once the datastore is reachable, ` +
        `run swamp workflow resume ${start.workflowName} --run ${start.runId} ` +
        `to carry on from that step.`
      : `The run is still recorded as running; once the datastore is ` +
        `reachable, run swamp workflow recover ${start.workflowName} --run ` +
        `${start.runId}, then resume it.`;
    const end = endFailure === undefined
      ? ""
      : ` Committing the run's end also failed: ${messageOf(endFailure)}.`;
    const failed = refusal !== undefined
      ? `The datastore refused ${what} (${messageOf(refusal.error)})`
      : `Swamp could not commit ${what} (${messageOf(cause)})`;
    super(
      `${failed}, so the run ` +
        `stopped before ${
          start.stepName === undefined
            ? "its first step"
            : start.nestedRunId !== undefined
            ? "the nested run's step"
            : "that step"
        } ran; steps already running finished and no new step started.` +
        `${end} ${next}`,
      refusal?.code ?? STEP_START_UNRECORDED_CODE,
    );
    this.name = "StepStartUnrecordedError";
    this.cause = cause;
  }

  withEnd(landed: boolean, failure?: unknown): StepStartUnrecordedError {
    return new StepStartUnrecordedError(
      this.cause,
      this.start,
      landed,
      failure,
    );
  }
}

/** read structurally, so this domain error never imports the serve adapter */
function refusalOf(
  cause: unknown,
): { readonly error: unknown; readonly code: string } | undefined {
  const outer = cause as { refused?: unknown; cause?: unknown } | undefined;
  if (outer?.refused !== true) return undefined;
  const inner = outer.cause as
    | { code?: unknown; reason?: unknown }
    | undefined;
  const code = typeof inner?.code === "string" && inner.code !== ""
    ? inner.code
    : typeof inner?.reason === "string"
    ? `commit_${inner.reason}`
    : "commit_refused";
  return { error: outer.cause, code };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
