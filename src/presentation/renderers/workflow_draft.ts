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

import { bold, cyan, dim, yellow } from "@std/fmt/colors";
import { stringify as stringifyYaml } from "@std/yaml";
import {
  escapeHiddenCharacters,
  escapeHiddenCharactersInText,
} from "../../domain/control_characters.ts";
import type { WorkflowDraftContent } from "../../domain/workflows/workflow_draft.ts";
import type {
  WorkflowDraftNotice,
  WorkflowDraftRun,
} from "../../domain/workflows/workflow_draft_review.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import type { OutputMode } from "../output/output.ts";

export interface WorkflowDraftData {
  name: string;
  /** the behavior and method that drafted it */
  from: string;
  saved: false;
  digest: string;
  workflow: WorkflowDraftContent;
  /** the method's own words, which swamp doesn't check */
  warnings: readonly string[];
  runs: readonly WorkflowDraftRun[];
  notices: readonly WorkflowDraftNotice[];
}

const heading = (text: string) => bold(cyan(text));

/** the notices come last, so they are right above the question */
export function workflowDraftLines(data: WorkflowDraftData): string[] {
  const lines = [
    `${heading("Draft:")} ${bold(escapeHiddenCharacters(data.name))} ${
      dim(`(from ${escapeHiddenCharacters(data.from)}, not saved)`)
    }`,
    "",
    heading("It runs:"),
    ...(data.runs.length === 0 ? [`  ${dim("nothing")}`] : data.runs.map(
      (run) =>
        `  ${escapeHiddenCharacters(run.at)} ${dim("-")} ${runTarget(run)}`,
    )),
    "",
    heading("Workflow:"),
    ...indented(stringifyYaml(data.workflow as Record<string, unknown>)),
  ];
  if (data.warnings.length > 0) {
    lines.push(
      "",
      `${heading("The method says:")} ${dim("(not checked by swamp)")}`,
    );
    for (const warning of data.warnings) {
      for (const line of indented(warning)) lines.push(line);
    }
  }
  if (data.notices.length > 0) {
    lines.push("", heading("Before you save it:"));
    for (const { message, at } of data.notices) {
      lines.push(
        `  ${yellow("!")} ${message} ${
          dim(`(${at.map(escapeHiddenCharacters).join("; ")})`)
        }`,
      );
    }
  }
  return lines;
}

export function renderWorkflowDraft(
  data: WorkflowDraftData,
  mode: OutputMode,
  saveCommand: string,
): void {
  if (mode === "json") {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  writeOutput(
    [
      ...workflowDraftLines(data),
      "",
      heading("To save it:"),
      `  ${escapeHiddenCharacters(saveCommand)}`,
    ].join("\n"),
  );
}

export function renderWorkflowDraftDeclined(): void {
  writeOutput("Not saved.");
}

function runTarget(run: WorkflowDraftRun): string {
  const target = escapeHiddenCharacters(run.target);
  const method = run.method === undefined
    ? ""
    : `.${escapeHiddenCharacters(run.method)}`;
  const kind = run.kind === "workflow"
    ? dim(" (workflow)")
    : run.kind === "new_behavior"
    ? dim(` (a new behavior of type ${escapeHiddenCharacters(run.type ?? "")})`)
    : "";
  return `${bold(`${target}${method}`)}${kind}`;
}

function indented(text: string): string[] {
  return escapeHiddenCharactersInText(text).trimEnd().split("\n")
    .map((line) => line === "" ? "" : `  ${line}`);
}
