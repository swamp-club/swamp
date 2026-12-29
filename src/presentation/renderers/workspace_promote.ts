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

import { bold, cyan, dim, green, red, yellow } from "@std/fmt/colors";
import {
  escapeControlCharacters,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";
import type {
  NotSentReason,
  PromotionAction,
  SendRefusal,
  SendRefusalReason,
} from "../../domain/promotion/promotion_plan.ts";
import type { UnresolvedStepReference } from "../../domain/promotion/step_references.ts";
import { quoteShellWord } from "../../domain/shell_word.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { userErrorFromSwampError } from "../../libswamp/errors.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type {
  HostedWorkspaceStep,
  IncomparableItem,
  LocalCopyReport,
  PromotedItem,
  PromoteOutcome,
  PromotePlanData,
  PromoteQuestion,
  WorkspacePromoteEvent,
} from "../../libswamp/workspace/promote.ts";
import type {
  PauseKeptReason,
  SettledPause,
} from "../../libswamp/workspace/promotion_pauses.ts";
import type {
  PromotionStep,
  PromotionStop,
  SentItem,
} from "../../libswamp/workspace/promotion_send.ts";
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
  name_refused: "the server would refuse to create it under this name",
  cannot_compare: "cannot be compared with the server's",
  server_version_newer: "the server's version is newer",
  existing_vault: "the server has a vault of this name and another type",
  type_differs: "the server's is of another type",
};

const REFUSED_SENDS: Readonly<Record<SendRefusalReason, string>> = {
  ...REASONS,
  unknown_item: "it is not in the workspace or in what was last sent",
  not_sendable_state:
    "only a conflict, or an item removed on the server, is sent this way",
};

const KEPT: Readonly<Record<PauseKeptReason, string>> = {
  not_listed:
    "the server lists no such workflow to you: it was deleted, or you may not read it",
  refused: "the server refused to show it",
  no_definition: "the server did not give its definition",
  unparseable: "the server's does not parse",
  not_the_item_asked_for: "the server answered with another item",
  unresolved_step_id: "a step of it names an id that does not resolve",
};

const STEPS: Readonly<Record<PromotionStep, string>> = {
  list: "listing",
  read: "reading",
  pull: "pulling",
  reload: "reloading the server",
  create: "creating",
  edit: "changing",
  pause: "pausing the schedule of",
  record: "recording",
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
  { reason, incomparable, onServer, unloadedType, nameRule }: PromotedItem,
): string {
  if (reason === "name_refused" && nameRule !== null) {
    return `${REASONS.name_refused}. ${nameRule} Rename it here to send it`;
  }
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

function heldText(item: PromotedItem): string {
  const { reason, key } = item;
  const sendable = reason === "conflict" || reason === "removed_there";
  return `  ${reasonText(item)}${
    sendable ? `; sent only with --send ${shown(key)}` : ""
  }`;
}

function refusedSendLines(refused: readonly SendRefusal[]): string[] {
  if (refused.length === 0) return [];
  return [
    "",
    yellow("--send was refused, so nothing is sent:"),
    ...refused.map(({ key, reason }) =>
      `${yellow("!")} ${shown(key)}  ${REFUSED_SENDS[reason]}`
    ),
  ];
}

function pendingPauseLines(workflows: readonly string[]): string[] {
  if (workflows.length === 0) return [];
  return [
    "",
    yellow(
      "An earlier promote sent a schedule for these workflows, and it is not known to be paused:",
    ),
    ...workflows.map((workflow) =>
      `${yellow("!")} workflow ${bold(shown(workflow))}`
    ),
    dim(
      "    A promote that sends pauses each first. --drop-pause <workflow> forgets one",
    ),
  ];
}

/** repoTarget is appended to a command as it is, with its leading space */
export function workspacePromoteLines(
  data: PromotePlanData,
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
    data.creates
      ? [
        `The server has no workspace ${
          shown(data.serverName)
        }: it would be created and started, then sent to.`,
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
    held.flatMap((item) => itemLines(item, yellow("!"), heldText(item))),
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
    pendingPauseLines(data.pendingPauses),
    refusedSendLines(data.refusedSends),
  ];
  return lines.flat();
}

function sentLines(
  { kind, name, action, alreadyPulled, schedulePaused }: SentItem,
  workspaceTarget: string,
): string[] {
  const how = alreadyPulled ? "already there" : ACTIONS[action];
  return [
    `${green("+")} ${kind} ${bold(shown(name))}${dim(`  ${how}`)}${
      schedulePaused ? "  its schedule is paused" : ""
    }`,
    ...(schedulePaused
      ? [
        dim(
          `    resume it once the server is ready: swamp workflow schedule resume ${
            shown(quoteShellWord(name))
          }${shown(workspaceTarget)}`,
        ),
      ]
      : []),
  ];
}

function settledLine({ workflow, outcome, reason, code }: SettledPause) {
  const name = `workflow ${bold(shown(workflow))}`;
  switch (outcome) {
    case "paused":
      return `${
        green("+")
      } ${name}  its schedule, sent by an earlier promote, is paused now`;
    case "already_paused":
    case "no_schedule":
    case "replaced":
      return undefined;
    case "kept":
      return `${
        yellow("!")
      } ${name}  its schedule, sent by an earlier promote, is not known to be paused${
        reason === null ? "" : `: ${KEPT[reason]}`
      }${code === null ? "" : ` (${shown(code)})`}`;
  }
}

function stopLines(
  { key, step, message, mayHaveLanded }: PromotionStop,
): string[] {
  return [
    "",
    red(`Stopped ${STEPS[step]}${key === null ? "" : ` ${shown(key)}`}`),
    `  ${escapeControlCharactersInText(message)}`,
    ...(mayHaveLanded
      ? [
        "  The server may have done it all the same. This promote does not retry it, and the next one compares first.",
      ]
      : []),
    "  What was sent stays sent. Run this again to go on.",
  ];
}

function vaultKeyLines(
  { missingVaultKeys, uncheckedVaults }: PromoteOutcome,
): string[][] {
  return [
    missingVaultKeys.length === 0
      ? []
      : ["", yellow("The server's vaults lack these keys:")],
    missingVaultKeys.flatMap(({ vault, keys }) => [
      `${yellow("!")} vault ${bold(shown(vault))}`,
      ...keys.map((name) => dim(`    ${shown(name)}`)),
    ]),
    uncheckedVaults.length === 0 ? [] : [
      "",
      `The keys of these vaults were not compared: ${
        uncheckedVaults.map(shown).join(", ")
      }`,
    ],
  ];
}

/** what became of pending pauses, before the plan is shown */
export function pauseLines(
  settled: readonly SettledPause[],
  dropped: readonly string[],
): string[] {
  return [
    ...settled.map(settledLine).filter((line) => line !== undefined),
    ...dropped.map((workflow) =>
      `${yellow("!")} workflow ${
        bold(shown(workflow))
      }  its pending pause was dropped`
    ),
  ];
}

/** what a promote that was not a dry run did */
export function promoteOutcomeLines(
  data: PromotePlanData & PromoteOutcome,
): string[] {
  const key = (name: string) => bold(cyan(`${name}:`));
  if (data.declined) return ["Nothing was sent."];
  if (data.refusedSends.length > 0) return [];
  return [
    data.sent.length > 0
      ? [
        `${key("Sent")} ${data.sent.length}`,
        ...data.sent.flatMap((item) => sentLines(item, data.workspaceTarget)),
      ]
      : data.stopped === null
      ? ["Nothing to send."]
      : [],
    data.newerThere.map((item) =>
      `${yellow("!")} ${
        shown(item)
      }  not sent: what depends on it installed a newer version there`
    ),
    data.reloadRefused === null ? [] : [
      yellow(
        `An earlier promote pulled extensions, and the server did not reload for this one: ${
          escapeControlCharactersInText(data.reloadRefused)
        }`,
      ),
      dim(
        "  Their types may not be loaded there. Each promote asks again until its reload succeeds, so a promote by someone with admin on the server workspace clears this.",
      ),
    ],
    data.stopped === null ? [] : stopLines(data.stopped),
    ...vaultKeyLines(data),
  ].flat();
}

const HOSTED_STEPS: Readonly<Record<HostedWorkspaceStep, string>> = {
  created: "created",
  resumed: "asked to start",
  waiting: "starting; waiting until it is ready",
  ready: "ready",
};

export function hostedWorkspaceStepLine(
  step: HostedWorkspaceStep,
  name: string,
): string {
  return `Workspace ${bold(shown(name))} ${HOSTED_STEPS[step]}`;
}

export function promoteQuestionText(question: PromoteQuestion): string {
  switch (question.kind) {
    case "send":
      return "Send this?";
    case "create":
      return `Create workspace ${
        shown(question.name)
      } on the server, start it, and send this?`;
    case "start":
      return `Workspace ${
        shown(question.name)
      } on the server is suspended. Start it, so this can compare and send?`;
  }
}

export function createWorkspacePromoteHandlers(
  mode: OutputMode,
  repoTarget: string,
): EventHandlers<WorkspacePromoteEvent> {
  const write = (lines: readonly string[]) => {
    if (mode === "log" && lines.length > 0) writeOutput(lines.join("\n"));
  };
  return {
    pauses: ({ settled, dropped }) => write(pauseLines(settled, dropped)),
    workspace: ({ step, name }) => write([hostedWorkspaceStepLine(step, name)]),
    start_declined: ({ name, droppedPauses }) => {
      if (mode === "json") {
        console.log(JSON.stringify({
          startDeclined: true,
          serverName: name,
          droppedPauses,
        }));
      } else {
        write([
          `Workspace ${
            bold(shown(name))
          } on the server was left suspended, so nothing was compared or sent.`,
        ]);
      }
    },
    planned: ({ data }) => write(workspacePromoteLines(data, repoTarget)),
    pauses_lost: ({ serverWorkspace, workspaceTarget, workflows }) =>
      write([
        yellow(
          `The record this replaces held a pending pause for: ${
            workflows.map(shown).join(", ")
          }, sent to server workspace ${
            shown(serverWorkspace)
          }. Their schedules may be running, and this promote cannot pause them.`,
        ),
        dim(`  swamp workflow schedule list${shown(workspaceTarget)}`),
      ]),
    completed: ({ data }) => {
      if (mode === "json") {
        console.log(JSON.stringify(data, null, 2));
      } else if (data.dryRun) {
        write([
          ...workspacePromoteLines(data, repoTarget),
          "",
          "Dry run: nothing was sent.",
        ]);
      } else {
        write(promoteOutcomeLines(data));
      }
    },
    error: ({ error }) => {
      throw userErrorFromSwampError(error);
    },
  };
}
