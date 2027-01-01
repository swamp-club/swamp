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

import { containsExpression } from "../expressions/expression_parser.ts";
import { containsVaultExpression } from "../expressions/expression_evaluation_service.ts";
import { analyzeWorkflowExpressions } from "./step_targets.ts";
import type { Workflow } from "./workflow.ts";

export interface WorkflowDraftRun {
  /** job and step, or where the expression is */
  readonly at: string;
  readonly kind: "behavior" | "new_behavior" | "workflow";
  /** the behavior or workflow, which may be an expression */
  readonly target: string;
  readonly method?: string;
  /** the type of a behavior that the step creates */
  readonly type?: string;
  readonly inputs?: string | Readonly<Record<string, unknown>>;
  /** decided only when the workflow runs */
  readonly computed: boolean;
}

export type WorkflowDraftNoticeCode =
  | "schedule"
  | "signal"
  | "vault"
  | "env"
  | "guidance"
  | "computed_run"
  | "unreadable_expression";

export interface WorkflowDraftNotice {
  readonly code: WorkflowDraftNoticeCode;
  readonly message: string;
  /** where in the workflow */
  readonly at: readonly string[];
}

export interface WorkflowDraftReview {
  readonly runs: readonly WorkflowDraftRun[];
  readonly notices: readonly WorkflowDraftNotice[];
}

/** swamp's own reading of a draft, which the method that wrote it can't change */
export function reviewWorkflowDraft(workflow: Workflow): WorkflowDraftReview {
  const expressions = analyzeWorkflowExpressions(workflow).map((e) => ({
    ...e,
    paths: e.paths.map(readablePath),
  }));
  const runs: WorkflowDraftRun[] = [
    ...stepRuns(workflow),
    ...expressions.flatMap(({ paths, references }) =>
      references.runTargets.map(({ model, method }) => ({
        at: paths.join(", "),
        kind: "behavior" as const,
        target: model,
        method,
        computed: false,
      }))
    ),
  ];

  const notices: WorkflowDraftNotice[] = [];
  const notice = (
    code: WorkflowDraftNoticeCode,
    message: string,
    at: readonly string[],
  ) => {
    if (at.length > 0) notices.push({ code, message, at });
  };
  const readable = expressions.filter((e) => !e.references.unanalyzable);
  const pathsOf = (list: typeof expressions) => list.flatMap((e) => e.paths);

  notice(
    "schedule",
    "It runs by itself, on a schedule",
    workflow.schedule === undefined ? [] : ["trigger.schedule"],
  );
  notice(
    "signal",
    "A signal can start it",
    workflow.signalTrigger === undefined ? [] : ["trigger.signal"],
  );
  notice(
    "vault",
    "It reads secrets from a vault",
    pathsOf(readable.filter((e) => containsVaultExpression(celOf(e.raw)))),
  );
  notice(
    "env",
    "It reads environment variables of the machine it runs on",
    pathsOf(readable.filter((e) => e.references.usesEnv)),
  );
  notice(
    "computed_run",
    "What it runs is decided only when it runs",
    [
      ...runs.filter((run) => run.computed).map((run) => run.at),
      ...pathsOf(readable.filter((e) => e.references.runsComputed)),
    ],
  );
  notice(
    "guidance",
    "It has instructions that AI agents will follow",
    workflow.guidance === undefined ? [] : ["guidance"],
  );
  notice(
    "unreadable_expression",
    "swamp can't tell what these expressions read or run",
    pathsOf(expressions.filter((e) => e.references.unanalyzable)),
  );
  return { runs, notices };
}

const NAMED = String.raw`\[(\["(?:[^"\\]|\\.)*",\d+\])\]`;
const JOB_PATH = new RegExp(`^jobs${NAMED}(?:\\.steps${NAMED})?\\.?`);

/** `main / look: task.inputs.key`, from jobs and steps by name and position */
function readablePath(path: string): string {
  const match = JOB_PATH.exec(path);
  if (!match) return path;
  const names = match.slice(1).filter((named) => named !== undefined)
    .map((named) => String(JSON.parse(named)[0]));
  return [names.join(" / "), path.slice(match[0].length)]
    .filter((part) => part !== "").join(": ");
}

/** an assert's raw text is the bare expression */
function celOf(raw: string): string {
  return raw.startsWith("${{") && raw.endsWith("}}")
    ? raw.slice(3, -2).trim()
    : raw;
}

function stepRuns(workflow: Workflow): WorkflowDraftRun[] {
  return workflow.jobs.flatMap((job) =>
    job.steps.flatMap((step): WorkflowDraftRun[] => {
      const task = step.task.data;
      const at = `${job.name} / ${step.name}`;
      if (task.type === "workflow") {
        return [{
          at,
          kind: "workflow",
          target: task.workflowIdOrName,
          ...(task.inputs ? { inputs: task.inputs } : {}),
          computed: containsExpression(task.workflowIdOrName),
        }];
      }
      if (task.type !== "model_method") return [];
      const names = [
        task.modelIdOrName,
        task.modelType,
        task.modelName,
        task.methodName,
      ];
      return [{
        at,
        kind: task.modelIdOrName ? "behavior" : "new_behavior",
        target: task.modelIdOrName ?? task.modelName ?? "",
        method: task.methodName,
        ...(task.modelIdOrName ? {} : { type: task.modelType }),
        ...(task.inputs ? { inputs: task.inputs } : {}),
        computed: names.some((name) =>
          name !== undefined && containsExpression(name)
        ),
      }];
    })
  );
}
