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

import type { StartTask } from "./start_task.ts";

/**
 * briefs sit beside the agent instruction files where people and agents read
 * them, not in hidden state under .swamp/
 */
export const TASKS_DIR = "tasks";

/** the old single-brief path; only migration reads it */
export const LEGACY_BRIEF_PATH = "TASK.md";

/**
 * checked before reaching a launch prompt or file path, so nothing read from
 * disk can leave tasks/ or carry shell or quoting characters
 */
export const BRIEF_FILE_PATTERN = /^tasks\/[a-z0-9][a-z0-9-]*\.md$/;

export function isBriefFile(path: string): boolean {
  return BRIEF_FILE_PATTERN.test(path);
}

export const BRIEF_HEADER = "<!-- swamp start brief v1 -->";

/** pinned on both sides: the getting-started skill reads this section */
export const ABOUT_WORK_HEADING = "# About my work";

/** the line the swampify skill reads the page's address from; pinned on both sides */
export const SWAMPIFY_PAGE_LINE_PREFIX = "- Swampify page: ";

/**
 * The Swampify page for a workspace on the server a browser reached at
 * `origin`. Null for anything but a bare http(s) origin, since the result
 * lands in a file an agent reads.
 */
export function swampifyPageUrl(
  origin: string,
  workspaceName: string,
): string | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.origin !== origin) return null;
  return `${url.origin}/dashboard/w/${
    encodeURIComponent(workspaceName)
  }/swampify`;
}

/**
 * Renders the brief the agent reads. The task and the user's description of
 * their work go in verbatim; no other user input appears anywhere in it.
 */
export function renderBrief(input: {
  task: StartTask;
  workspacePath: string;
  harnessDisplayName: string;
  imported?: boolean;
  /** swampify briefs only; the line is left out without it */
  swampifyPageUrl?: string | null;
  aboutWork?: string;
  /** the guided flow's steps and About my work; without it, the earlier brief */
  guided?: boolean;
}): string {
  if (input.task.kind === "swampify") {
    // The Swampify task carries its own steps, and is always the user's repo.
    return [
      BRIEF_HEADER,
      "# Task",
      "",
      input.task.text,
      "",
      "# Context",
      "",
      `- Workspace: ${input.workspacePath}. This is the user's own swamp repo; leave files unrelated to the task alone.`,
      `- Agent: ${input.harnessDisplayName}`,
      ...(input.swampifyPageUrl
        ? [`${SWAMPIFY_PAGE_LINE_PREFIX}${input.swampifyPageUrl}`]
        : []),
      "",
    ].join("\n");
  }
  const workspaceLine = input.imported
    ? `- Workspace: ${input.workspacePath}. This is the user's existing project, registered as a Swamp workspace; leave files unrelated to the task alone.`
    : `- Workspace: ${input.workspacePath}. Created by \`swamp start\`; it holds only Swamp's files.`;
  return [
    BRIEF_HEADER,
    "# Task",
    "",
    input.task.text,
    "",
    "# Context",
    "",
    workspaceLine,
    `- Agent: ${input.harnessDisplayName}`,
    "",
    ...(input.guided && input.aboutWork
      ? [ABOUT_WORK_HEADING, "", input.aboutWork, ""]
      : []),
    "# How to work on this",
    "",
    "1. Before you run anything that touches a real system, confirm the target with",
    "   the user: which account, cluster, project or repository.",
    "2. Use the swamp-getting-started skill from its brief entry point.",
    ...(!input.guided
      ? [
        "3. Prefer a method that reads (get, list, describe) for the first run.",
        "4. Show the user the result in this conversation.",
      ]
      : [
        ...(input.aboutWork
          ? [
            '3. If the task asks what to automate, read "About my work" and suggest',
            "   three things to build, each backed by an existing extension and able",
            "   to start read-only; let the user pick one.",
          ]
          : ["3. Build the task as a behavior the user can rerun."]),
        "4. The first run reads only: a method such as get, list or check, against",
        "   one target, asking for no new credentials.",
        "5. After it, explain in one short paragraph what you built: the behavior's",
        "   name, what it recorded as data, and that `swamp dashboard` shows every run.",
      ]),
    "",
  ].join("\n");
}

export function briefTaskText(text: string): string | null {
  if (!isSwampBrief(text)) return null;
  const start = text.indexOf("\n# Task\n\n");
  const end = text.indexOf("\n\n# Context\n\n- Workspace: ");
  if (start === -1 || end === -1 || end < start) return null;
  return text.slice(start + "\n# Task\n\n".length, end);
}

export function isSwampBrief(text: string): boolean {
  return text.startsWith(BRIEF_HEADER);
}

export function briefFileName(createdAt: string, title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(
    /^-+|-+$/g,
    "",
  ).slice(0, 60).replace(/-+$/, "");
  return `${createdAt.slice(0, 10)}-${slug || "task"}.md`;
}
