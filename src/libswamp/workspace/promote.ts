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

import { UserError } from "../../domain/errors.ts";
import type {
  NotSentReason,
  PlannedItem,
  PromotionAction,
} from "../../domain/promotion/promotion_plan.ts";
import { drawPromotionPlan } from "../../domain/promotion/promotion_plan.ts";
import type { PromotionItemKind } from "../../domain/promotion/promotion_item.ts";
import type { PromotionState } from "../../domain/promotion/promotion_diff.ts";
import {
  promotionRecordKey,
  type PromotionRecordRead,
  type PromotionRecordRepository,
} from "../../domain/promotion/promotion_record.ts";
import { promotionTarget } from "../../domain/promotion/promotion_target.ts";
import type {
  StepReference,
  UnresolvedStepReference,
} from "../../domain/promotion/step_references.ts";
import { hostedWorkspaceAddress } from "../../domain/workspace/workspace_address.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import type {
  ExtensionRefusalReason,
  PromotionCollection,
  PromotionCollectionResult,
  WorkspaceRefusals,
} from "./collect_promotion_items.ts";
import {
  summarizeWorkspace,
  type WorkspaceDeps,
  workspaceErrorEvent,
  workspaceNotFound,
} from "./deps.ts";
import {
  type PromotionHost,
  type PromotionHostedWorkspace,
  PromotionRefusedError,
} from "./promotion_server.ts";
import {
  type PromotionServerItems,
  type PromotionServerReader,
  readPromotionServer,
  type UnreadableServerItem,
} from "./read_promotion_server.ts";
import {
  loadWorkspaceRegistry,
  parseWorkspaceNameWithCode,
} from "./workspace_store.ts";

/** how the files a promote reads compare with the datastore's */
export interface LocalCopyReport {
  /** "unchecked" is a provider that cannot be asked for one file */
  readonly status: "not_applicable" | "unchecked" | "compared";
  /** paths within the config tier */
  readonly differing: readonly string[];
  /** paths within the config tier that the datastore lacks */
  readonly missing: readonly string[];
}

export interface WorkspacePromoteDeps {
  readonly records: Pick<PromotionRecordRepository, "find">;
  readonly collect: () => Promise<PromotionCollectionResult>;
  readonly compareLocalCopy: () => Promise<LocalCopyReport>;
  readonly host: PromotionHost;
  readonly openServer: (
    workspaceAddress: string,
  ) => PromotionServerReader & { close(): Promise<void> };
}

export interface WorkspacePromoteInput {
  readonly workspace: string;
  /** a repo with none has no usable record */
  readonly repoId: string | undefined;
  /** the host's, normalized */
  readonly serverAddress: string;
  /** the flags the commands it names need to reach the host */
  readonly commandTarget: string;
  readonly requestedName?: string;
  readonly existing: boolean;
}

/** where a reference is, without its text, which an expression can fill with anything */
export type StepReferencePlace = Pick<StepReference, "job" | "step" | "field">;

export interface IncomparableItem {
  readonly reason: UnreadableServerItem["reason"];
  readonly code?: string;
  readonly unresolved: readonly UnresolvedStepReference[];
}

export interface PromotedItem {
  readonly key: string;
  readonly kind: PromotionItemKind;
  readonly name: string;
  /** null when a side's digest is not known */
  readonly state: PromotionState | null;
  readonly action: PromotionAction;
  /** null when the item would be sent or is in sync */
  readonly reason: NotSentReason | null;
  /** whether the server has an item of this key, comparable or not */
  readonly onServer: boolean;
  /** null unless the item is held for its type */
  readonly unloadedType: string | null;
  readonly addsSchedule: boolean;
  readonly unsentChange: boolean;
  /** paths of arguments that hold anything but a vault reference, never a value */
  readonly refusedArguments: readonly string[];
  readonly unresolvedSteps: readonly UnresolvedStepReference[];
  readonly computedSteps: readonly StepReferencePlace[];
  /** null unless the server has the item and it cannot be compared */
  readonly incomparable: IncomparableItem | null;
}

export interface WorkspacePromoteData {
  readonly dryRun: true;
  readonly workspace: string;
  readonly server: string;
  readonly serverName: string;
  readonly address: string;
  readonly record: PromotionRecordRead["kind"];
  readonly localCopy: LocalCopyReport;
  readonly items: readonly PromotedItem[];
  /** an extension would be pulled, so the server may have to reload */
  readonly reloadMayFollow: boolean;
  /** names of extensions whose copy on the server would be replaced */
  readonly replacedExtensions: readonly string[];
}

export type WorkspacePromoteEvent =
  | { kind: "completed"; data: WorkspacePromoteData }
  | { kind: "error"; error: SwampError };

/** the folder the registry names, when it holds a repo */
export async function promotedWorkspaceFolder(
  deps: WorkspaceDeps,
  workspace: string,
): Promise<string> {
  const name = parseWorkspaceNameWithCode(workspace);
  const registry = await loadWorkspaceRegistry(deps, { readOnly: true });
  const entry = registry.get(name);
  if (!entry) throw workspaceNotFound(name);
  const { folder } = await summarizeWorkspace(deps, entry);
  if (folder === "ok") return entry.path;
  throw new UserError(
    folder === "missing"
      ? `The folder of workspace "${name}" is missing, so there is nothing to promote. Run 'swamp workspace get ${name}' to see where it was.`
      : `The folder of workspace "${name}" is not a swamp repo, so it cannot be promoted. Run 'swamp workspace get ${name}' to see where it is.`,
    folder === "missing" ? "workspace_folder_missing" : "not_a_repo",
  );
}

/** draws the plan of a promote and sends nothing that writes */
export async function* workspacePromote(
  ctx: LibSwampContext,
  deps: WorkspacePromoteDeps,
  input: WorkspacePromoteInput,
): AsyncIterable<WorkspacePromoteEvent> {
  yield* withGeneratorSpan(
    "swamp.workspace.promote",
    {},
    (async function* () {
      try {
        ctx.logger
          .debug`Planning the promotion of workspace ${input.workspace}`;
        yield {
          kind: "completed" as const,
          data: await planPromotion(deps, input),
        };
      } catch (error) {
        yield workspaceErrorEvent(error);
      }
    })(),
  );
}

async function planPromotion(
  deps: WorkspacePromoteDeps,
  input: WorkspacePromoteInput,
): Promise<WorkspacePromoteData> {
  const workspace = parseWorkspaceNameWithCode(input.workspace);
  const { serverAddress, repoId, requestedName } = input;
  const record: PromotionRecordRead = repoId === undefined
    ? { kind: "absent" }
    : await deps.records.find(
      promotionRecordKey(workspace, serverAddress),
      repoId,
    );
  const target = promotionTarget({
    workspace,
    record,
    ...(requestedName === undefined ? {} : { requestedName }),
  });

  const collected = await deps.collect();
  if (!collected.ok) throw workspaceRefused(workspace, collected.refusals);
  const { collection } = collected;
  const localCopy = await deps.compareLocalCopy();

  const { serverName } = target;
  const hosted = await lookAtWorkspace(deps.host, serverName, input);
  if (target.needsExisting && !input.existing) {
    throw new UserError(
      `The server already has a workspace "${serverName}", and nothing records that this one was promoted to it. If it is yours, pass --existing; otherwise give another name with --name.${
        record.kind === "other_repo"
          ? " A record of an earlier repository of this workspace's name was found and not used."
          : ""
      }`,
      "already_exists",
    );
  }
  requireReady(hosted, serverName, input.commandTarget);
  await deps.host.close();

  const address = hostedWorkspaceAddress(serverAddress, serverName);
  const server = deps.openServer(address);
  let onServer: PromotionServerItems;
  try {
    onServer = await readPromotionServer(
      server,
      new Set([
        ...collection.local.items.map(({ key }) => key),
        ...collection.local.held.keys(),
        ...target.sent.keys(),
      ]),
    );
  } finally {
    await server.close();
  }

  const plan = drawPromotionPlan({
    local: collection.local,
    sent: target.sent,
    server: {
      items: onServer.items,
      unreadable: new Set(onServer.unreadable.keys()),
    },
    send: new Set(),
  });
  const pulls = plan.items.filter(({ action }) => action === "pull");
  return {
    dryRun: true,
    workspace,
    server: serverAddress,
    serverName,
    address,
    record: record.kind,
    localCopy,
    items: plan.items.map((item) => described(item, collection, onServer)),
    reloadMayFollow: pulls.length > 0,
    replacedExtensions: pulls
      .filter(({ serverDigest }) => serverDigest !== undefined)
      .map(({ name }) => name),
  };
}

function described(
  {
    key,
    kind,
    name,
    state,
    action,
    reason,
    serverDigest,
    addsSchedule,
    unsentChange,
  }: PlannedItem,
  collection: PromotionCollection,
  onServer: PromotionServerItems,
): PromotedItem {
  const unreadable = onServer.unreadable.get(key);
  const computed = [
    ...collection.computed.get(key) ?? [],
    ...onServer.computed.get(key) ?? [],
  ].map(({ job, step, field }) => ({ job, step, field }));
  return {
    key,
    kind,
    name,
    state: state ?? null,
    action,
    reason: reason ?? null,
    onServer: serverDigest !== undefined || unreadable !== undefined,
    unloadedType: collection.unloadedTypes.get(key) ?? null,
    addsSchedule,
    unsentChange,
    refusedArguments: collection.refusedPaths.get(key) ?? [],
    unresolvedSteps: collection.unresolved.get(key) ?? [],
    computedSteps: uniquePlaces(computed),
    incomparable: unreadable ?? null,
  };
}

function uniquePlaces(
  places: readonly StepReferencePlace[],
): StepReferencePlace[] {
  return [
    ...new Map(
      places.map((place) => [JSON.stringify(place), place]),
    ).values(),
  ];
}

async function lookAtWorkspace(
  host: PromotionHost,
  name: string,
  { serverAddress, commandTarget }: WorkspacePromoteInput,
): Promise<PromotionHostedWorkspace> {
  try {
    return await host.getWorkspace(name);
  } catch (error) {
    if (!(error instanceof PromotionRefusedError)) throw error;
    const explained = (message: string, code = error.code) =>
      new UserError(message, code);
    switch (error.code) {
      case "not_found":
        throw explained(
          `The server at ${serverAddress} has no workspace "${name}". Create it with: swamp serve workspace create ${name}${commandTarget}, have an admin start it with: swamp serve workspace resume ${name}${commandTarget}, and run this again with --existing.`,
        );
      case "unauthorized":
        throw explained(
          `The root at ${serverAddress} does not show you workspace "${name}", so this cannot tell whether it exists. You need read on workspace:${name} there. ${error.message}`,
        );
      case "not_a_host_root":
        throw explained(
          `${serverAddress} is not a host's root, so it answers no workspace requests. Pass --server the swamp serve host's own address.`,
        );
      case "invalid_request":
        throw explained(
          `${serverAddress} does not answer workspace requests: it is not a swamp serve host's root, or it runs a swamp that predates them.`,
          "unsupported_by_server",
        );
      default:
        throw error;
    }
  }
}

function requireReady(
  { state, wanted }: PromotionHostedWorkspace,
  name: string,
  commandTarget: string,
): void {
  const stopping = wanted === "suspended" || wanted === "deleted";
  if (state === "ready" && !stopping) return;
  const look = `swamp serve workspace get ${name}${commandTarget}`;
  const resume = `swamp serve workspace resume ${name}${commandTarget}`;
  const fail = (what: string) =>
    new UserError(
      `Workspace "${name}" on the server ${what}`,
      "workspace_not_ready",
    );
  if (wanted === "deleted") {
    throw fail(`is being removed. See what is left with: ${look}`);
  }
  if (wanted === "suspended") {
    throw fail(`is suspended. An admin starts it with: ${resume}`);
  }
  if (state === "failed") {
    throw fail(
      `has failed. See why with: ${look}. An admin starts it again with: ${resume}`,
    );
  }
  throw fail(
    `is not ready (${
      state ?? "unknown"
    }). Run this again once it is. See its state with: ${look}`,
  );
}

const EXTENSION_REFUSALS: Readonly<Record<ExtensionRefusalReason, string>> = {
  "mismatch": "its files differ from the ones it was pulled with",
  "no-anchor": "the lockfile has no checksum to compare its files with",
  "no-exact-version": "the lockfile does not pin it to an exact version",
  "other-version-on-disk":
    "its files are of another version than the lockfile pins",
};

function workspaceRefused(
  workspace: string,
  { extensions, localCode, duplicated }: WorkspaceRefusals,
): UserError {
  const lines = [
    ...extensions.map(({ name, reason }) =>
      `extension ${name}: ${EXTENSION_REFUSALS[reason]}`
    ),
    ...localCode.files.map((file) => `${file}: local extension code`),
    ...localCode.mounts.map((mount) =>
      `${mount}: an extension source mounted by .swamp-sources.yaml`
    ),
    ...duplicated.map(({ kind, name }) =>
      `${kind} ${name}: more than one has this name`
    ),
  ];
  return new UserError(
    `Workspace "${workspace}" cannot be promoted:\n${
      lines.map((line) => `  ${line}`).join("\n")
    }`,
    "workspace_refused",
  );
}
