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

import { bold, cyan, dim, green, yellow } from "@std/fmt/colors";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import type {
  NotSentReason,
  PromotionAction,
} from "../../domain/promotion/promotion_plan.ts";
import type { UnresolvedStepReference } from "../../domain/promotion/step_references.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { userErrorFromSwampError } from "../../libswamp/errors.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type {
  IncomparableItem,
  LocalCopyReport,
  PromotedItem,
  WorkspacePromoteData,
  WorkspacePromoteEvent,
} from "../../libswamp/workspace/promote.ts";
import type { OutputMode } from "../output/output.ts";

const shown = escapeControlCharacters;

const ACTIONS: Readonly<Record<Exclude<PromotionAction, "none">, string>> = {
  pull: "pull",
  create: "create",
  edit: "change",
  create_and_edit: "create",
};

const REASONS: Readonly<Record<NotSentReason, string>> = {
  conflict: "differs from the server's, and neither is what was last sent",
  removed_here: "removed here; removals are not sent",
  removed_there: "removed on the server",
  server_changed: "changed on the server, not here",
  vault_rule:
    "a sensitive argument holds something other than a vault reference",
  type_not_loaded:
    "its type is not loaded here or cannot be read, so it cannot be checked. Pull the extension that has it, or see why it does not load with: swamp doctor extensions",
  vault_needs_config: "its type needs config, so create it on the server",
  unresolved_step_id:
    "a step names an id that does not resolve to one item here",
  cannot_compare: "cannot be compared with the server's",
  server_version_newer: "the server's version is newer",
  existing_vault: "the server has a vault of this name and another type",
  type_differs: "the server's is of another type",
};

const UNRESOLVED: Readonly<Record<UnresolvedStepReference["reason"], string>> =
  {
    not_found: "names nothing",
    ambiguous: "names more than one item",
    unusable_name: "names an item whose name cannot stand for it",
  };

const INCOMPARABLE: Readonly<Record<IncomparableItem["reason"], string>> = {
  no_definition:
    "the server did not give its definition: you may lack write on it, it may hold a sensitive value that is not a vault reference or be of a type not loaded there, or the server may run an older swamp",
  unparseable: "the server's does not parse",
  not_the_item_asked_for: "the server answered with another item",
  unresolved_step_id:
    "a step on the server names an id that does not resolve to one item there",
  duplicated: "the server has more than one of this name",
  refused: "the server refused to show it",
};

function reasonText(
  { reason, incomparable, onServer, unloadedType }: PromotedItem,
): string {
  if (reason === "conflict" && !onServer) {
    return "changed here, and removed on the server since it was last sent";
  }
  if (reason === "type_not_loaded" && unloadedType !== null) {
    return REASONS.type_not_loaded.replace(
      "its type",
      () => `its type ${shown(unloadedType)}`,
    );
  }
  if (reason === "cannot_compare" && incomparable !== null) {
    const { reason: why, code } = incomparable;
    return `${REASONS.cannot_compare}: ${INCOMPARABLE[why]}${
      code === undefined ? "" : ` (${shown(code)})`
    }`;
  }
  return reason === null ? "" : REASONS[reason];
}

function detailLines(item: PromotedItem): string[] {
  const steps = [
    ...item.unresolvedSteps,
    ...item.incomparable?.unresolved ?? [],
  ];
  return [
    ...item.refusedArguments.map((path) => `argument ${shown(path)}`),
    ...steps.map(({ job, step, field, value, reason }) =>
      `job ${shown(job)}, step ${shown(step)}: ${field} ${shown(value)} ${
        UNRESOLVED[reason]
      }`
    ),
    ...item.computedSteps.map(({ job, step, field }) =>
      `job ${shown(job)}, step ${
        shown(step)
      }: ${field} is computed, so it is compared as written`
    ),
    ...(item.addsSchedule
      ? ["adds a schedule, which would be paused once sent"]
      : []),
  ];
}

function itemLines(item: PromotedItem, mark: string, text: string): string[] {
  return [
    `${mark} ${item.kind} ${bold(shown(item.name))}${text}`,
    ...detailLines(item).map((line) => dim(`    ${line}`)),
  ];
}

function localCopyLines(
  { status, directory, differing, missing }: LocalCopyReport,
  repoTarget: string,
): string[] {
  if (status === "unchecked") {
    return [
      "",
      yellow("The local copy was not compared with the workspace's datastore."),
    ];
  }
  if (differing.length === 0 && missing.length === 0) return [];
  return [
    "",
    yellow("The local copy differs from the workspace's datastore:"),
    ...(directory === null ? [] : [dim(`  in ${shown(directory)}`)]),
    ...differing.map((path) => `${yellow("!")} ${shown(path)}  differs`),
    ...missing.map((path) =>
      `${yellow("!")} ${shown(path)}  is not in the datastore`
    ),
    "Each is behind the datastore, or holds an edit that was never published; the two cannot be told apart. Copy them aside first, since either command acts on the whole datastore and can lose a version:",
    `  swamp datastore sync --pull${repoTarget}`,
    dim(
      "    takes the datastore's, replacing local edits. A file the datastore lacks may stay or be removed",
    ),
    `  swamp datastore sync --push${repoTarget}`,
    dim(
      "    publishes the local ones, and may replace newer ones there. It may not send a file edited by hand: save that one again through swamp",
    ),
  ];
}

/** repoTarget is appended to a command as it is, with its leading space */
export function workspacePromoteLines(
  data: WorkspacePromoteData,
  repoTarget: string,
): string[] {
  const inSync = data.items.filter(({ state }) => state === "in_sync");
  const sent = data.items.filter(({ action }) => action !== "none");
  const held = data.items.filter(({ reason }) => reason !== null);
  const key = (name: string) => bold(cyan(`${name}:`));
  const lines = [
    [
      `${key("Workspace")} ${bold(data.workspace)}`,
      `${key("Server")} ${shown(data.address)}`,
    ],
    data.record === "other_repo"
      ? [
        yellow(
          "A record of an earlier repository of this name was found and not used.",
        ),
      ]
      : [],
    localCopyLines(data.localCopy, repoTarget),
    ["", `${key("Would be sent")} ${sent.length}`],
    sent.flatMap((item) =>
      itemLines(
        item,
        green("+"),
        dim(`  ${ACTIONS[item.action as Exclude<PromotionAction, "none">]}`),
      )
    ),
    [`${key("Would not be sent")} ${held.length}`],
    held.flatMap((item) =>
      itemLines(item, yellow("!"), `  ${reasonText(item)}`)
    ),
    [`${key("In sync")} ${inSync.length}`],
    inSync.filter((item) => detailLines(item).length > 0)
      .flatMap((item) => itemLines(item, dim("="), "")),
    data.reloadMayFollow
      ? ["", "A reload of the server may follow the extension pulls."]
      : [],
    data.replacedExtensions.length > 0
      ? [
        `An upgrade replaces the server's copy, edits included: ${
          data.replacedExtensions.map(shown).join(", ")
        }`,
      ]
      : [],
    ["", "Dry run: nothing was sent."],
  ];
  return lines.flat();
}

export function createWorkspacePromoteHandlers(
  mode: OutputMode,
  repoTarget: string,
): EventHandlers<WorkspacePromoteEvent> {
  return {
    completed: ({ data }) => {
      if (mode === "json") {
        console.log(JSON.stringify(data, null, 2));
      } else {
        writeOutput(workspacePromoteLines(data, repoTarget).join("\n"));
      }
    },
    error: ({ error }) => {
      throw userErrorFromSwampError(error);
    },
  };
}
