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
import { UserError } from "../errors.ts";
import { canonicalJson } from "../expressions/expression_references.ts";
import { ignoredTaskKeyMessage } from "./unknown_keys.ts";
import {
  Workflow,
  type WorkflowData,
  workflowNameViolation,
} from "./workflow.ts";

/** of the draft as JSON; serve holds a caller's workflow to it too */
export const WORKFLOW_DRAFT_MAX_BYTES = 256 * 1024;

export type WorkflowDraftContent = Omit<WorkflowData, "id">;

/** what a method gives: a workflow that is not saved yet */
export interface WorkflowDraft {
  readonly workflow: Workflow;
  /** the one form that is shown, digested, sent and saved */
  readonly content: WorkflowDraftContent;
  readonly warnings: readonly string[];
  readonly digest: string;
}

const DraftResourceSchema = z.object({
  workflow: z.record(z.string(), z.unknown()),
  warnings: z.array(z.string()).default([]),
}).strict();

export class WorkflowDraftError extends UserError {
  constructor(reason: string) {
    super(reason, "invalid_workflow_draft");
    this.name = "WorkflowDraftError";
  }
}

/** the attributes of the one resource the method wrote */
export async function readWorkflowDraft(
  name: string,
  attributes: unknown,
): Promise<WorkflowDraft> {
  const parsed = DraftResourceSchema.safeParse(attributes);
  if (!parsed.success) {
    throw new WorkflowDraftError(
      `The method's result is not a workflow draft. It must hold 'workflow', and may hold 'warnings', a list of texts: ${
        issuesOf(parsed.error)
      }`,
    );
  }
  const { workflow: raw, warnings } = parsed.data;
  const workflow = workflowOfDraft(name, raw);
  const content = contentOf(workflow);
  return {
    workflow,
    content,
    warnings,
    digest: await digestOf({ name, workflow: content, warnings }),
  };
}

/**
 * the name and a new id are set before parsing, so what is authorized is what
 * is saved, whatever the draft says they are
 */
export function workflowOfDraft(
  name: string,
  raw: Readonly<Record<string, unknown>>,
): Workflow {
  const violation = workflowNameViolation(name);
  if (violation) {
    throw new WorkflowDraftError(
      `Invalid workflow name: ${name}. ${violation}`,
    );
  }
  const size = new TextEncoder().encode(JSON.stringify(raw)).length;
  if (size > WORKFLOW_DRAFT_MAX_BYTES) {
    throw new WorkflowDraftError(
      `The draft is too large: a workflow draft may be at most ${
        WORKFLOW_DRAFT_MAX_BYTES / 1024
      } KiB`,
    );
  }
  let workflow: Workflow;
  try {
    workflow = Workflow.fromData(
      { ...raw, name, id: crypto.randomUUID() } as Parameters<
        typeof Workflow.fromData
      >[0],
    );
  } catch (error) {
    throw new WorkflowDraftError(
      `The draft is not a valid workflow: ${
        error instanceof z.ZodError
          ? issuesOf(error)
          : error instanceof Error
          ? error.message
          : String(error)
      }`,
    );
  }
  const dropped = [
    ...workflow.ignoredTaskKeys.map(ignoredTaskKeyMessage),
    ...droppedKeys(raw, contentOf(workflow)).map((path) =>
      `Unknown key at ${path}`
    ),
  ];
  if (dropped.length > 0) {
    throw new WorkflowDraftError(
      `The draft has keys that a workflow doesn't take: ${dropped.join("; ")}`,
    );
  }
  return workflow;
}

function contentOf(workflow: Workflow): WorkflowDraftContent {
  const { id: _id, ...content } = JSON.parse(
    JSON.stringify(workflow.toData()),
  ) as WorkflowData;
  return content;
}

const TASK_PATH = /^jobs\[\d+\]\.steps\[\d+\]\.task$/;

/** loading drops some unknown keys without an error, such as in a trigger */
function droppedKeys(raw: unknown, kept: unknown, path = ""): string[] {
  if (Array.isArray(raw)) {
    const list = Array.isArray(kept) ? kept : [];
    return raw.flatMap((item, i) =>
      droppedKeys(item, list[i], `${path}[${i}]`)
    );
  }
  if (raw === null || typeof raw !== "object") return [];
  const held = (kept ?? {}) as Record<string, unknown>;
  return Object.entries(raw).flatMap(([key, value]) => {
    if (value === undefined || (path === "" && key === "id")) return [];
    const at = path === "" ? key : `${path}.${key}`;
    if (Object.hasOwn(held, key)) return droppedKeys(value, held[key], at);
    // a task's keys may be renamed on load; ignoredTaskKeys names its strays
    return TASK_PATH.test(path) ? [] : [at];
  });
}

function issuesOf(error: z.ZodError): string {
  return error.issues.map((issue) =>
    issue.path.length > 0
      ? `${issue.path.join(".")}: ${issue.message}`
      : issue.message
  ).join("; ");
}

async function digestOf(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
