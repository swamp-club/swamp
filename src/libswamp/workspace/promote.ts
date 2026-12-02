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
  PromotionPlan,
  SendRefusal,
} from "../../domain/promotion/promotion_plan.ts";
import { drawPromotionPlan } from "../../domain/promotion/promotion_plan.ts";
import type { PromotionItemKind } from "../../domain/promotion/promotion_item.ts";
import type { PromotionState } from "../../domain/promotion/promotion_diff.ts";
import {
  type PendingPause,
  PromotionRecord,
  type PromotionRecordKey,
  promotionRecordKey,
  type PromotionRecordRead,
  type PromotionRecordRepository,
} from "../../domain/promotion/promotion_record.ts";
import {
  type PromotionTarget,
  promotionTarget,
} from "../../domain/promotion/promotion_target.ts";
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
  dropPauses,
  type PromotionRecordWriter,
  type SettledPause,
  settlePendingPauses,
} from "./promotion_pauses.ts";
import {
  type PromotionSendResult,
  type PromotionStop,
  sendPromotion,
  type SentItem,
} from "./promotion_send.ts";
import {
  type PromotionHost,
  type PromotionHostedWorkspace,
  PromotionRefusedError,
  type PromotionServer,
} from "./promotion_server.ts";
import {
  type PromotionServerItems,
  readPromotionServer,
  type UnreadableServerItem,
} from "./read_promotion_server.ts";
import {
  loadWorkspaceRegistry,
  parseWorkspaceNameWithCode,
} from "./workspace_store.ts";

export interface LocalCopyReport {
  /** "unchecked" has no copy, or a provider that cannot be asked for one file */
  readonly status: "not_applicable" | "unchecked" | "compared";
  /** the config tier the paths are in; null unless compared */
  readonly directory: string | null;
  readonly differing: readonly string[];
  readonly missing: readonly string[];
}

export interface WorkspacePromoteDeps {
  readonly records: PromotionRecordRepository;
  readonly collect: () => Promise<PromotionCollectionResult>;
  readonly compareLocalCopy: () => Promise<LocalCopyReport>;
  readonly host: PromotionHost;
  readonly openServer: (workspaceAddress: string) => PromotionServer;
  /** asked once the plan was shown, and only when something would be sent */
  readonly confirm: () => Promise<boolean>;
  /** the key names of a vault of the workspace, never a value */
  readonly localVaultKeys: (vault: string) => Promise<readonly string[]>;
}

export interface WorkspacePromoteInput {
  readonly workspace: string;
  /** a repo with none has no usable record */
  readonly repoId: string | undefined;
  /** the host's, normalized */
  readonly serverAddress: string;
  /** the flags the commands it names need to reach the host */
  readonly commandTarget: string;
  /** the same for a server of another address */
  readonly commandTargetOf: (address: string) => string;
  readonly requestedName?: string;
  readonly existing: boolean;
  readonly dryRun: boolean;
  /** answers for the person asked */
  readonly yes: boolean;
  /** item keys */
  readonly send: readonly string[];
  /** names of workflows */
  readonly dropPauses: readonly string[];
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
  /** null unless the item is held for a name the server would refuse to create */
  readonly nameRule: string | null;
  readonly addsSchedule: boolean;
  readonly unsentChange: boolean;
  /** paths of arguments that hold anything but a vault reference, never a value */
  readonly refusedArguments: readonly string[];
  readonly unresolvedSteps: readonly UnresolvedStepReference[];
  readonly computedSteps: readonly StepReferencePlace[];
  /** null unless the server has the item and it cannot be compared */
  readonly incomparable: IncomparableItem | null;
}

export interface PromotePlanData {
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
  /** when there is one, nothing is sent */
  readonly refusedSends: readonly SendRefusal[];
  /** workflows whose schedule an earlier promote sent and is not known to have paused */
  readonly pendingPauses: readonly string[];
}

export interface VaultKeysMissing {
  readonly vault: string;
  /** names the workspace's vault has and the server's lacks */
  readonly keys: readonly string[];
}

export interface LostPauses {
  readonly serverWorkspace: string;
  /** what a command needs to reach that server workspace, with its leading space */
  readonly workspaceTarget: string;
  readonly workflows: readonly string[];
}

export interface PromoteOutcome {
  /** what a command needs to reach the server workspace, with its leading space */
  readonly workspaceTarget: string;
  /** the person asked said no */
  readonly declined: boolean;
  readonly sent: readonly SentItem[];
  readonly newerThere: readonly string[];
  readonly reloadRefused: string | null;
  readonly stopped: PromotionStop | null;
  readonly settledPauses: readonly SettledPause[];
  readonly droppedPauses: readonly string[];
  /** pending pauses a replaced record held for another server workspace */
  readonly lostPauses: LostPauses | null;
  readonly missingVaultKeys: readonly VaultKeysMissing[];
  /** vaults whose keys one side could not list */
  readonly uncheckedVaults: readonly string[];
}

export type WorkspacePromoteData =
  & PromotePlanData
  & ({ readonly dryRun: true } | ({ readonly dryRun: false } & PromoteOutcome));

/** whether a change of the workspace is left that a promote was to send */
export function promoteFailed(data: WorkspacePromoteData): boolean {
  if (data.refusedSends.length > 0) return true;
  if (data.dryRun || data.declined) return false;
  return data.stopped !== null || data.newerThere.length > 0 ||
    data.lostPauses !== null || data.reloadRefused !== null ||
    data.items.some(({ unsentChange }) => unsentChange);
}

export type WorkspacePromoteEvent =
  /** what became of pending pauses, which happens before anything is shown */
  | {
    kind: "pauses";
    settled: readonly SettledPause[];
    dropped: readonly string[];
  }
  /** shown before anything is sent, and before the person is asked */
  | { kind: "planned"; data: PromotePlanData }
  /** pauses that are no longer recorded anywhere, whose schedules may be running */
  | ({ kind: "pauses_lost" } & LostPauses)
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

/** draws the plan of a promote, and sends it unless it is a dry run */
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
        yield* promote(deps, input);
      } catch (error) {
        yield workspaceErrorEvent(error);
      }
    })(),
  );
}

/** what the workspace's own machine says, before any request */
interface HereSide {
  readonly record: PromotionRecordRead;
  readonly target: PromotionTarget;
  readonly collection: PromotionCollection;
  readonly localCopy: LocalCopyReport;
}

interface Drawn {
  readonly here: HereSide;
  readonly onServer: PromotionServerItems;
  readonly plan: PromotionPlan;
}

async function* promote(
  deps: WorkspacePromoteDeps,
  input: WorkspacePromoteInput,
): AsyncGenerator<WorkspacePromoteEvent> {
  const workspace = parseWorkspaceNameWithCode(input.workspace);
  const { serverAddress, dryRun } = input;
  const repoId = dryRun ? input.repoId : requireRepoId(input.repoId, workspace);
  const key = promotionRecordKey(workspace, serverAddress);
  const droppedPauses = await dropRecordedPauses(deps, input, key);

  const here = await readHere(deps, input, workspace);
  requireNoPausesElsewhere(here, workspace);
  if (!dryRun) requireCurrentCopy(here.localCopy, workspace);

  const { target } = here;
  const { serverName } = target;
  const hosted = await lookAtWorkspace(deps.host, serverName, input);
  if (target.needsExisting && !input.existing) {
    throw new UserError(
      `The server already has a workspace "${serverName}", and nothing records that this one was promoted to it. If it is yours, pass --existing; otherwise give another name with --name.${
        here.record.kind === "other_repo"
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
  try {
    if (dryRun) {
      const drawn = await draw(server, here, input.send);
      yield {
        kind: "completed",
        data: {
          dryRun,
          ...planData(drawn, input, address, pendingOf(here)),
        },
      };
      return;
    }
    if (repoId === undefined) throw new Error("A send has a repoId");
    const writer: PromotionRecordWriter = {
      update: (change) => deps.records.update(key, repoId, change),
    };
    const pauseReason =
      `sent by 'swamp workspace promote ${workspace}' with a schedule the server did not have`;
    const settledPauses = await settlePendingPauses(
      server,
      writer,
      pendingOf(here),
      pauseReason,
    );
    if (settledPauses.length > 0 || droppedPauses.length > 0) {
      yield { kind: "pauses", settled: settledPauses, dropped: droppedPauses };
    }
    const first = await draw(server, here, input.send);
    // settling has just tried each pending pause, and its outcome says why one was kept
    const planned = planData(first, input, address, []);
    const outcome: PromoteOutcome = {
      workspaceTarget: input.commandTargetOf(address),
      declined: false,
      sent: [],
      newerThere: [],
      reloadRefused: null,
      stopped: null,
      settledPauses,
      droppedPauses,
      lostPauses: null,
      missingVaultKeys: [],
      uncheckedVaults: [],
    };
    yield { kind: "planned", data: planned };
    const ended = (
      changes: Partial<PromoteOutcome>,
    ): WorkspacePromoteEvent => ({
      kind: "completed",
      data: { dryRun: false, ...planned, ...outcome, ...changes },
    });
    if (planned.refusedSends.length > 0) {
      yield ended({});
      return;
    }

    let drawn = first;
    if (first.plan.items.some(({ action }) => action !== "none")) {
      if (!input.yes) {
        // the connection could be lost, or its token lapse, while the person decides
        await server.close();
        if (!await deps.confirm()) {
          yield ended({ declined: true });
          return;
        }
      }
      drawn = await drawAgain(deps, input, server, first, workspace);
    }

    const begins = target.needsExisting;
    let lostPauses: LostPauses | null = null;
    let carriedPauses: readonly SettledPause[] = [];
    if (begins) {
      const started = PromotionRecord.start({ ...key, repoId, serverName });
      const replaced = await deps.records.start(started);
      const carried = started.pendingPauses;
      if (carried.length > 0) {
        carriedPauses = await settlePendingPauses(
          server,
          writer,
          carried,
          pauseReason,
        );
        yield { kind: "pauses", settled: carriedPauses, dropped: [] };
      }
      const lost = replaced === null || replaced.serverName === serverName
        ? []
        : replaced.pendingPauses;
      if (lost.length > 0 && replaced !== null) {
        lostPauses = {
          serverWorkspace: replaced.serverName,
          workspaceTarget: input.commandTargetOf(
            hostedWorkspaceAddress(serverAddress, replaced.serverName),
          ),
          workflows: lost.map(({ workflow }) => workflow),
        };
        yield { kind: "pauses_lost", ...lostPauses };
      }
    }
    const { collection } = drawn.here;
    const result: PromotionSendResult = await sendPromotion({
      server,
      record: writer,
      plan: drawn.plan,
      items: collection.local.items,
      channels: collection.channels,
      sentBefore: begins ? undefined : target.sent,
      pauseReason,
      reloadCommand: `swamp serve reload${input.commandTargetOf(address)}`,
    });
    yield ended({
      ...result,
      settledPauses: [...settledPauses, ...carriedPauses],
      lostPauses,
      ...(result.stopped === null
        ? await compareVaultKeys(deps, server, drawn, result)
        : {}),
    });
  } finally {
    await server.close();
  }
}

// starting the new record would forget them, and this connection cannot reach their schedules
function requireNoPausesElsewhere(
  { record, target }: HereSide,
  workspace: string,
): void {
  if (record.kind !== "found" || !target.needsExisting) return;
  const { serverName, pendingPauses } = record.record;
  if (pendingPauses.length === 0) return;
  const workflows = pendingPauses.map(({ workflow }) => `"${workflow}"`)
    .join(", ");
  throw new UserError(
    `The promotion record of workspace "${workspace}" names server workspace "${serverName}", where the schedules of ${workflows} were sent and may not be paused, so nothing was sent. Promote to it again with --name ${serverName} to pause them, or, if you know they are paused, drop them with --drop-pause.`,
    "pauses_pending_elsewhere",
  );
}

function requireRepoId(repoId: string | undefined, workspace: string): string {
  if (repoId !== undefined && repoId !== "") return repoId;
  throw new UserError(
    `Workspace "${workspace}" has no repoId in its .swamp.yaml, so what is sent could not be recorded, and nothing was sent.`,
    "no_repo_id",
  );
}

const FILES_NAMED = 10;

function requireCurrentCopy(
  { differing, missing }: LocalCopyReport,
  workspace: string,
): void {
  const files = [...differing, ...missing];
  if (files.length === 0) return;
  const named = files.slice(0, FILES_NAMED).map((file) => `  ${file}`);
  if (files.length > named.length) {
    named.push(`  and ${files.length - named.length} more`);
  }
  throw new UserError(
    `The local copy of workspace "${workspace}" differs from its datastore, so nothing was sent:\n${
      named.join("\n")
    }\nEach is behind the datastore, or was never published there. Run this with --dry-run to see the ways out.`,
    "local_copy_differs",
  );
}

async function readHere(
  deps: WorkspacePromoteDeps,
  input: WorkspacePromoteInput,
  workspace: string,
): Promise<HereSide> {
  const { repoId, requestedName, serverAddress } = input;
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
  return {
    record,
    target,
    collection: collected.collection,
    localCopy: await deps.compareLocalCopy(),
  };
}

async function draw(
  server: PromotionServer,
  here: HereSide,
  send: readonly string[],
): Promise<Drawn> {
  const { collection, target } = here;
  const onServer = await readPromotionServer(
    server,
    new Set([
      ...collection.local.items.map(({ key }) => key),
      ...collection.local.held.keys(),
      ...target.sent.keys(),
    ]),
  );
  const plan = drawPromotionPlan({
    local: collection.local,
    sent: target.sent,
    server: {
      items: onServer.items,
      unreadable: new Set(onServer.unreadable.keys()),
    },
    send: new Set(send),
  });
  return { here, onServer, plan };
}

/**
 * a clean comparison between two equal collections shows that what is sent is
 * what the datastore holds, so the comparison comes before the collection
 */
async function drawAgain(
  deps: WorkspacePromoteDeps,
  input: WorkspacePromoteInput,
  server: PromotionServer,
  first: Drawn,
  workspace: string,
): Promise<Drawn> {
  requireCurrentCopy(await deps.compareLocalCopy(), workspace);
  const here = await readHere(
    { ...deps, compareLocalCopy: () => Promise.resolve(first.here.localCopy) },
    input,
    workspace,
  );
  const again = await draw(server, here, input.send);
  const { target } = first.here;
  if (
    here.target.serverName !== target.serverName ||
    here.target.needsExisting !== target.needsExisting ||
    !again.plan.equals(first.plan)
  ) {
    throw new UserError(
      "The workspace or the server changed after the plan was drawn, so nothing was sent. Run this again to see the plan.",
      "plan_changed",
    );
  }
  return again;
}

function pendingOf({ record, target }: HereSide): readonly PendingPause[] {
  // a record this promote replaces has its pauses settled once the new one starts, or told as lost
  return record.kind === "found" && !target.needsExisting
    ? record.record.pendingPauses
    : [];
}

async function dropRecordedPauses(
  { records }: WorkspacePromoteDeps,
  { repoId, dropPauses: names }: WorkspacePromoteInput,
  key: PromotionRecordKey,
): Promise<readonly string[]> {
  if (names.length === 0 || repoId === undefined) return [];
  const unique = [...new Set(names)];
  await records.update(key, repoId, (record) => dropPauses(record, unique));
  return unique;
}

async function compareVaultKeys(
  { localVaultKeys }: WorkspacePromoteDeps,
  server: PromotionServer,
  { here, plan, onServer }: Drawn,
  { sent }: PromotionSendResult,
): Promise<Pick<PromoteOutcome, "missingVaultKeys" | "uncheckedVaults">> {
  const missingVaultKeys: VaultKeysMissing[] = [];
  const uncheckedVaults: string[] = [];
  const there = new Set([
    ...sent.map(({ key }) => key),
    ...onServer.items.map(({ key }) => key),
    ...onServer.unreadable.keys(),
  ]);
  const vaults = plan.items.filter(({ key, kind, localDigest }) =>
    kind === "vault" && there.has(key) &&
    (localDigest !== undefined || here.collection.local.held.has(key))
  );
  for (const { name } of vaults) {
    try {
      const held = new Set(await server.listVaultKeys(name));
      const keys = (await localVaultKeys(name)).filter((key) => !held.has(key));
      if (keys.length > 0) missingVaultKeys.push({ vault: name, keys });
    } catch {
      // a provider's error can name anything, and everything was already sent
      uncheckedVaults.push(name);
    }
  }
  return { missingVaultKeys, uncheckedVaults };
}

function planData(
  { here, onServer, plan }: Drawn,
  { workspace, serverAddress }: WorkspacePromoteInput,
  address: string,
  pending: readonly PendingPause[],
): PromotePlanData {
  const pulls = plan.items.filter(({ action }) => action === "pull");
  return {
    workspace,
    server: serverAddress,
    serverName: here.target.serverName,
    address,
    record: here.record.kind,
    localCopy: here.localCopy,
    items: plan.items.map((item) => described(item, here.collection, onServer)),
    reloadMayFollow: pulls.length > 0,
    replacedExtensions: pulls
      .filter(({ serverDigest }) => serverDigest !== undefined)
      .map(({ name }) => name),
    refusedSends: plan.refusedSends,
    pendingPauses: pending.map(({ workflow }) => workflow),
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
    nameRule: collection.nameRules.get(key) ?? null,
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
