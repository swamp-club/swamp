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
  /** asked before a suspended workspace is started, or after the plan was shown when something would be written */
  readonly confirm: (question: PromoteQuestion) => Promise<boolean>;
  /** the key names of a vault of the workspace, never a value */
  readonly localVaultKeys: (vault: string) => Promise<readonly string[]>;
  /** why no credential here could sign in to the workspace at the address, before it exists */
  readonly workspaceSignInGap: (address: string) => Promise<string | undefined>;
  /** for the wait until a workspace started on the server is ready */
  readonly clock: {
    readonly now: () => number;
    readonly sleep: (ms: number) => Promise<void>;
  };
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
  /** the host is reached at a loopback or unspecified address, or this machine's own name */
  readonly hostOnThisMachine: boolean;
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
  /** the server has no workspace of the name, so the promote creates it */
  readonly creates: boolean;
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
  /** this promote created the server workspace */
  readonly created: boolean;
  /** this promote started the server workspace */
  readonly resumed: boolean;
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

export type HostedWorkspaceStep = "created" | "resumed" | "waiting" | "ready";

export type PromoteQuestion =
  | { readonly kind: "send" }
  | { readonly kind: "create"; readonly name: string }
  | { readonly kind: "start"; readonly name: string };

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
  | { kind: "workspace"; step: HostedWorkspaceStep; name: string }
  /** the person asked would not start a suspended workspace, so nothing was sent */
  | { kind: "start_declined"; name: string; droppedPauses: readonly string[] }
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
  if (hosted === null) {
    yield* promoteToNew(deps, input, here, {
      workspace,
      repoId,
      droppedPauses,
    });
    return;
  }
  requireNotThisWorkspace(hosted, workspace, input);
  if (target.needsExisting && !input.existing) {
    throw new UserError(
      `The server already has a workspace "${serverName}", and nothing records that this one was promoted to it. If it is yours, pass --existing; otherwise give another name with --name.${
        here.record.kind === "other_repo"
          ? " A record of an earlier repository of this workspace's name was found and not used."
          : ""
      }${
        createPendingFor(here)
          ? " An earlier promote started to create it and stopped before the server confirmed the create, so this cannot tell whether that create made it."
          : ""
      }`,
      "already_exists",
    );
  }
  // a workspace reached only by --existing is not started by a promote, unless this repo began its create
  const ours = !target.needsExisting || createPendingFor(here);
  let resumed = false;
  if (!ours) {
    requireReady(hosted, serverName, input.commandTarget);
  } else if (dryRun) {
    // a wait only reads, so a dry run waits where a promote would
    if (hosted.wanted === "suspended" || stopsTheWait(hosted)) {
      requireReady(hosted, serverName, input.commandTarget, true);
    } else if (!isReady(hosted)) {
      yield* waitUntilReady(deps, serverName, input);
    }
  } else {
    const brought = yield* bringUp(deps, hosted, input);
    if (brought === "declined") {
      if (droppedPauses.length > 0) {
        yield { kind: "pauses", settled: [], dropped: droppedPauses };
      }
      yield { kind: "start_declined", name: serverName, droppedPauses };
      return;
    }
    resumed = brought === "resumed";
  }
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
          ...planData(drawn, input, address, pendingOf(here), false),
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
    const planned = planData(first, input, address, [], false);
    const outcome: PromoteOutcome = {
      workspaceTarget: input.commandTargetOf(address),
      declined: false,
      created: false,
      resumed,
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
        if (!await deps.confirm({ kind: "send" })) {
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
      lostPauses = lostPausesOf(replaced, serverName, input);
      if (lostPauses !== null) yield { kind: "pauses_lost", ...lostPauses };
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

interface PromoteStart {
  readonly workspace: string;
  readonly repoId: string | undefined;
  readonly droppedPauses: readonly string[];
}

/** longer than the host's own ready timeout and rescan, so the host says ready or failed first */
const READY_WAIT_MS = 180_000;
const READY_POLL_MS = 1_000;

const NOTHING_ON_SERVER: PromotionServerItems = {
  items: [],
  unreadable: new Map(),
  computed: new Map(),
};

// the record starts before the create, so a run stopped after it carries on, with --existing only after a create whose reply was lost
async function* promoteToNew(
  deps: WorkspacePromoteDeps,
  input: WorkspacePromoteInput,
  here: HereSide,
  { workspace, repoId, droppedPauses }: PromoteStart,
): AsyncGenerator<WorkspacePromoteEvent> {
  const { serverAddress } = input;
  const { serverName } = here.target;
  const address = hostedWorkspaceAddress(serverAddress, serverName);
  // drawn as the record this promote starts reads, so the draw after the wait compares with it
  const fresh: HereSide = {
    ...here,
    target: { serverName, needsExisting: false, sent: new Map() },
  };
  const first = drawFor(fresh, NOTHING_ON_SERVER, input.send);
  await requireSignInTo(deps, input, serverName, "created");
  if (input.dryRun) {
    yield {
      kind: "completed",
      data: {
        dryRun: true,
        ...planData(first, input, address, pendingOf(here), true),
      },
    };
    return;
  }
  if (repoId === undefined) throw new Error("A send has a repoId");
  if (droppedPauses.length > 0) {
    yield { kind: "pauses", settled: [], dropped: droppedPauses };
  }
  const planned = planData(first, input, address, [], true);
  const outcome: PromoteOutcome = {
    workspaceTarget: input.commandTargetOf(address),
    declined: false,
    created: false,
    resumed: false,
    sent: [],
    newerThere: [],
    reloadRefused: null,
    stopped: null,
    settledPauses: [],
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
  if (!input.yes) {
    // the connection could be lost, or its token lapse, while the person decides
    await deps.host.close();
    if (!await deps.confirm({ kind: "create", name: serverName })) {
      yield ended({ declined: true });
      return;
    }
  }

  const started = PromotionRecord.start({
    ...promotionRecordKey(workspace, serverAddress),
    repoId,
    serverName,
    createPending: true,
  });
  const replaced = await deps.records.start(started);
  await createWorkspace(deps, input, started, replaced);
  await deps.records.update(
    started,
    repoId,
    (record) => record.confirmCreate(),
  );
  yield { kind: "workspace", step: "created", name: serverName };
  await resume(deps.host, serverName, input);
  yield { kind: "workspace", step: "resumed", name: serverName };
  yield* waitUntilReady(deps, serverName, input);
  await deps.host.close();

  const server = deps.openServer(address);
  try {
    const drawn = await drawAgain(deps, input, server, first, workspace);
    const writer: PromotionRecordWriter = {
      update: (change) => deps.records.update(started, repoId, change),
    };
    const pauseReason =
      `sent by 'swamp workspace promote ${workspace}' with a schedule the server did not have`;
    const { collection } = drawn.here;
    const result = await sendPromotion({
      server,
      record: writer,
      plan: drawn.plan,
      items: collection.local.items,
      channels: collection.channels,
      sentBefore: undefined,
      pauseReason,
      reloadCommand: `swamp serve reload${input.commandTargetOf(address)}`,
    });
    // carried from a gone server workspace of this name; a send's own pause of the workflow replaced its entry
    const carried = started.pendingPauses;
    const settledPauses = carried.length === 0
      ? []
      : await settlePendingPauses(server, writer, carried, pauseReason);
    if (settledPauses.length > 0) {
      yield { kind: "pauses", settled: settledPauses, dropped: [] };
    }
    const lostPauses = lostPausesOf(replaced, serverName, input);
    if (lostPauses !== null) yield { kind: "pauses_lost", ...lostPauses };
    yield ended({
      ...result,
      created: true,
      resumed: true,
      settledPauses,
      lostPauses,
      ...(result.stopped === null
        ? await compareVaultKeys(deps, server, drawn, result)
        : {}),
    });
  } finally {
    await server.close();
  }
}

/** a refused create puts back the record its start replaced, unless that record names the workspace now taken; one that may have landed keeps it pending */
async function createWorkspace(
  deps: WorkspacePromoteDeps,
  { serverAddress }: WorkspacePromoteInput,
  started: PromotionRecord,
  replaced: PromotionRecord | null,
): Promise<void> {
  const name = started.serverName;
  try {
    await deps.host.createWorkspace(name);
  } catch (error) {
    if (!(error instanceof PromotionRefusedError)) throw error;
    // the name is another's now, so no record of this repo may vouch for it, nor count it as begun here
    const putBack = error.code === "already_exists" &&
        replaced?.serverName === name
      ? null
      : replaced;
    let unrecorded = "";
    try {
      await deps.records.abandon(started, putBack);
    } catch (recordError) {
      // the refusal is what the person must see; the record's trouble is told beside it
      unrecorded = ` The promotion record could not be put back: ${
        recordError instanceof Error ? recordError.message : String(recordError)
      }`;
    }
    throw createRefused(error, name, serverAddress, unrecorded);
  }
}

function createRefused(
  error: PromotionRefusedError,
  name: string,
  serverAddress: string,
  unrecorded: string,
): UserError {
  switch (error.code) {
    case "already_exists":
      return new UserError(
        `The server at ${serverAddress} did not create workspace "${name}": the name was taken after this promote looked, so nothing was sent. If that workspace is yours, run this again with --existing; otherwise give another name with --name. ${error.message}${unrecorded}`,
        error.code,
      );
    case "unauthorized":
      return new UserError(
        `Creating workspace "${name}" on the server at ${serverAddress} needs write on workspace:${name} there, so nothing was sent. ${error.message}${unrecorded}`,
        error.code,
      );
    default:
      return new UserError(`${error.message}${unrecorded}`, error.code);
  }
}

// operator_workspace: a resume, by one who is not a root admin, of a repo the host's user registered or whose owner it cannot read
const STOPS_AFTER_CREATE: ReadonlySet<string> = new Set([
  "unauthorized",
  "operator_workspace",
]);

async function resume(
  host: PromotionHost,
  name: string,
  { serverAddress, commandTarget }: WorkspacePromoteInput,
): Promise<void> {
  try {
    await host.resumeWorkspace(name);
  } catch (error) {
    if (
      !(error instanceof PromotionRefusedError) ||
      !STOPS_AFTER_CREATE.has(error.code ?? "")
    ) throw error;
    const who = error.code === "operator_workspace"
      ? "one of the root's admins"
      : `admin on workspace:${name}`;
    throw new UserError(
      `Workspace "${name}" on the server at ${serverAddress} is not started, and starting it needs ${who}: a started workspace runs its code as the host's user. ${error.message}\nHave an admin run: swamp serve workspace resume ${name}${commandTarget}\nThen run this same command again: it carries on from there.`,
      "workspace_not_started",
    );
  }
}

/** a workspace that is ready is left as it is; a suspended one is started only once the person says yes */
async function* bringUp(
  deps: WorkspacePromoteDeps,
  hosted: PromotionHostedWorkspace,
  input: WorkspacePromoteInput,
): AsyncGenerator<WorkspacePromoteEvent, "running" | "resumed" | "declined"> {
  const { name } = hosted;
  if (isReady(hosted)) return "running";
  const suspended = hosted.wanted === "suspended";
  if (suspended) await requireSignInTo(deps, input, name, "started");
  if (suspended) {
    if (!input.yes) {
      // the connection could be lost, or its token lapse, while the person decides
      await deps.host.close();
      if (!await deps.confirm({ kind: "start", name })) return "declined";
    }
    await resume(deps.host, name, input);
    yield { kind: "workspace", step: "resumed", name };
  } else if (stopsTheWait(hosted)) {
    requireReady(hosted, name, input.commandTarget);
  }
  yield* waitUntilReady(
    deps,
    name,
    input,
    suspended && hosted.state === "failed",
  );
  return suspended ? "resumed" : "running";
}

/** a workspace this cannot sign in to is never created or started, since nothing could then be sent to it */
async function requireSignInTo(
  deps: WorkspacePromoteDeps,
  { serverAddress }: WorkspacePromoteInput,
  name: string,
  would: "created" | "started",
): Promise<void> {
  const gap = await deps.workspaceSignInGap(
    hostedWorkspaceAddress(serverAddress, name),
  );
  if (gap === undefined) return;
  throw new UserError(
    `Workspace "${name}" on the server would be ${would}, but nothing here can sign in to it to send, so it was not ${would}. ${gap}`,
    "workspace_sign_in_required",
  );
}

function createPendingFor({ record, target }: HereSide): boolean {
  return record.kind === "found" && record.record.createPending &&
    record.record.serverName === target.serverName;
}

/** failedBefore: the state a resume just cleared, which the host reports until it rescans */
async function* waitUntilReady(
  deps: WorkspacePromoteDeps,
  name: string,
  input: WorkspacePromoteInput,
  failedBefore = false,
): AsyncGenerator<WorkspacePromoteEvent> {
  yield { kind: "workspace", step: "waiting", name };
  const deadline = deps.clock.now() + READY_WAIT_MS;
  let staleFailure = failedBefore;
  for (;;) {
    await deps.clock.sleep(READY_POLL_MS);
    const hosted = await lookAtWorkspace(deps.host, name, input);
    if (hosted === null) {
      throw new UserError(
        `Workspace "${name}" was removed from the server at ${input.serverAddress} while this waited for it to start, so nothing was sent.`,
        "workspace_not_ready",
      );
    }
    if (isReady(hosted)) {
      yield { kind: "workspace", step: "ready", name };
      return;
    }
    if (hosted.state !== "failed") staleFailure = false;
    const stale = staleFailure && hosted.wanted !== "suspended" &&
      hosted.wanted !== "deleted";
    if (!stale && stopsTheWait(hosted)) {
      requireReady(hosted, name, input.commandTarget);
    }
    if (deps.clock.now() >= deadline) {
      throw new UserError(
        `Workspace "${name}" on the server was not ready within ${
          READY_WAIT_MS / 1_000
        } seconds (${
          hosted.state ?? "no state yet"
        }), so nothing was sent. Run this again to keep waiting. See its state with: swamp serve workspace get ${name}${input.commandTarget}`,
        "workspace_not_ready",
      );
    }
  }
}

// as requireReady reads it: a wanted file that cannot be read does not stop a ready workspace
function isReady({ state, wanted }: PromotionHostedWorkspace): boolean {
  return state === "ready" && wanted !== "suspended" && wanted !== "deleted";
}

function stopsTheWait({ state, wanted }: PromotionHostedWorkspace): boolean {
  return wanted === "suspended" || wanted === "deleted" || state === "failed";
}

// the host shares this machine's registry, so the name is this workspace's own entry there
function requireNotThisWorkspace(
  { owner, name }: PromotionHostedWorkspace,
  workspace: string,
  { hostOnThisMachine, serverAddress }: WorkspacePromoteInput,
): void {
  if (!hostOnThisMachine || owner !== "operator" || name !== workspace) return;
  throw new UserError(
    `The host at ${serverAddress} runs on this machine and serves the workspaces of its registry in place, so its workspace "${name}" is this one. Promote it under another name with --name.`,
    "same_machine_host",
  );
}

function lostPausesOf(
  replaced: PromotionRecord | null,
  serverName: string,
  { serverAddress, commandTargetOf }: WorkspacePromoteInput,
): LostPauses | null {
  if (replaced === null || replaced.serverName === serverName) return null;
  const lost = replaced.pendingPauses;
  if (lost.length === 0) return null;
  return {
    serverWorkspace: replaced.serverName,
    workspaceTarget: commandTargetOf(
      hostedWorkspaceAddress(serverAddress, replaced.serverName),
    ),
    workflows: lost.map(({ workflow }) => workflow),
  };
}

// starting the new record would forget them, and this connection cannot reach their schedules
function requireNoPausesElsewhere(
  { record, target }: HereSide,
  workspace: string,
): void {
  if (record.kind !== "found" || !target.needsExisting) return;
  const { serverName, pendingPauses } = record.record;
  // the same server workspace: a start carries them
  if (serverName === target.serverName) return;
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
  return drawFor(here, onServer, send);
}

function drawFor(
  here: HereSide,
  onServer: PromotionServerItems,
  send: readonly string[],
): Drawn {
  const { collection, target } = here;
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
  creates: boolean,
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
    creates,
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
  { serverAddress }: WorkspacePromoteInput,
): Promise<PromotionHostedWorkspace | null> {
  try {
    return await host.getWorkspace(name);
  } catch (error) {
    if (!(error instanceof PromotionRefusedError)) throw error;
    const explained = (message: string, code = error.code) =>
      new UserError(message, code);
    switch (error.code) {
      case "not_found":
        return null;
      case "unauthorized":
        throw explained(
          `The root at ${serverAddress} does not show you workspace "${name}", so this cannot tell whether it exists, and nothing was created. You need read on workspace:${name} there, and write as well if it does not exist yet. ${error.message}`,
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

/** ours: a promote without --dry-run would start it itself */
function requireReady(
  { state, wanted, reason }: PromotionHostedWorkspace,
  name: string,
  commandTarget: string,
  ours = false,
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
    throw fail(
      ours
        ? `is suspended. A promote without --dry-run starts it, which needs admin on workspace:${name}, or an admin starts it with: ${resume}`
        : `is suspended. An admin starts it with: ${resume}`,
    );
  }
  if (state === "failed") {
    throw fail(
      `has failed${
        reason === null ? "" : ` (${reason})`
      }. See why with: ${look}. An admin starts it again with: ${resume}`,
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
