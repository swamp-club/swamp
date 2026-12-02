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

import { UserError } from "../errors.ts";
import { canonicalJson } from "../expressions/expression_references.ts";
import { CalVer } from "../models/calver.ts";
import { extensionOrder } from "./extension_order.ts";
import { ItemDigest } from "./item_digest.ts";
import {
  type DigestsByKey,
  drawPromotionDiff,
  type PromotionState,
} from "./promotion_diff.ts";
import {
  PROMOTION_ITEM_KINDS,
  type PromotionItem,
  promotionItemKey,
  type PromotionItemKind,
} from "./promotion_item.ts";

export type PromotionAction =
  | "none"
  | "pull"
  | "create"
  | "edit"
  | "create_and_edit";

/** found while the workspace's items are collected */
export type PromotionHold =
  | "vault_rule"
  /** nothing shows what the behavior holds or the vault needs */
  | "type_not_loaded"
  | "vault_needs_config"
  | "unresolved_step_id"
  /** a create on the server would refuse the name */
  | "name_refused";

/** holds with or without `--send` */
export type PromotionBlock =
  | PromotionHold
  | "cannot_compare"
  | "server_version_newer"
  | "existing_vault"
  | "type_differs";

export type NotSentReason =
  | PromotionBlock
  | "conflict"
  | "removed_here"
  | "removed_there"
  | "server_changed";

export type SendRefusalReason =
  | PromotionBlock
  | "unknown_item"
  | "not_sendable_state";

export interface PlannedItem {
  readonly key: string;
  readonly kind: PromotionItemKind;
  readonly name: string;
  /** undefined for an item of the workspace when a side's digest is unknown */
  readonly state: PromotionState | undefined;
  readonly localDigest: ItemDigest | undefined;
  readonly serverDigest: ItemDigest | undefined;
  readonly action: PromotionAction;
  readonly addsSchedule: boolean;
  /** undefined when the item is sent or in sync */
  readonly reason: NotSentReason | undefined;
  /** in the workspace, not in sync, not sent and not known to be what was last sent */
  readonly unsentChange: boolean;
}

export interface SendRefusal {
  readonly key: string;
  readonly reason: SendRefusalReason;
}

export interface PromotionPlanInput {
  readonly local: {
    readonly items: readonly PromotionItem[];
    /** by item key; one with no item is in the workspace, with an unknown digest */
    readonly held: ReadonlyMap<string, PromotionHold>;
    /** extension names to names, without versions */
    readonly dependencies: ReadonlyMap<string, readonly string[]>;
  };
  readonly sent: DigestsByKey;
  readonly server: {
    readonly items: readonly PromotionItem[];
    /** item keys on the server and not comparable, even when among the items */
    readonly unreadable: ReadonlySet<string>;
  };
  readonly send: ReadonlySet<string>;
}

export class PromotionPlan {
  constructor(
    /** in the order they are sent */
    readonly items: readonly PlannedItem[],
    readonly refusedSends: readonly SendRefusal[],
  ) {}

  equals(other: PromotionPlan): boolean {
    return canonicalJson([this.items, this.refusedSends]) ===
      canonicalJson([other.items, other.refusedSends]);
  }
}

type ItemsByKey = ReadonlyMap<string, PromotionItem>;

function byKey(
  side: "workspace" | "server",
  items: readonly PromotionItem[],
): ItemsByKey {
  const keyed = new Map<string, PromotionItem>();
  for (const item of items) {
    if (keyed.has(item.key)) {
      throw new UserError(
        `A promotion plan was given the ${side}'s "${item.key}" twice.`,
      );
    }
    keyed.set(item.key, item);
  }
  return keyed;
}

function digests(items: ItemsByKey): DigestsByKey {
  return new Map([...items].map(([key, item]) => [key, ItemDigest.of(item)]));
}

function parseKey(key: string): { kind: PromotionItemKind; name: string } {
  const kind = PROMOTION_ITEM_KINDS.find((kind) => key.startsWith(`${kind}:`));
  if (kind === undefined) {
    throw new UserError(`"${key}" is not the key of a promotion item.`);
  }
  return { kind, name: key.slice(kind.length + 1) };
}

function versionBlock(
  local: PromotionItem,
  server: PromotionItem,
): PromotionBlock | undefined {
  const here = local.content.version as string;
  const there = server.content.version as string;
  if (!CalVer.isValid(here) || !CalVer.isValid(there)) return "cannot_compare";
  switch (CalVer.compare(CalVer.create(here), CalVer.create(there))) {
    case 1:
      return undefined;
    case -1:
      return "server_version_newer";
    case 0:
      return "cannot_compare";
  }
}

function blockOf(
  { local, server, unreadable, hold }: {
    local: PromotionItem | undefined;
    server: PromotionItem | undefined;
    unreadable: boolean;
    hold: PromotionHold | undefined;
  },
): PromotionBlock | undefined {
  const exists = unreadable || server !== undefined;
  // a vault's type and config, and any item's name, are checked only to create it
  const onlyToCreate = hold === "vault_needs_config" ||
    hold === "name_refused" ||
    (hold === "type_not_loaded" && local?.kind === "vault");
  const held = onlyToCreate && exists ? undefined : hold;
  if (local === undefined || unreadable) return held ?? "cannot_compare";
  if (server === undefined) return held;
  switch (local.kind) {
    case "extension":
      return versionBlock(local, server) ?? held;
    case "vault":
      return "existing_vault";
    case "behavior":
      return local.content.type === server.content.type ? held : "type_differs";
    case "workflow":
      return held;
  }
}

function actionOf(kind: PromotionItemKind, exists: boolean): PromotionAction {
  switch (kind) {
    case "extension":
      return "pull";
    case "vault":
      return "create";
    case "behavior":
    case "workflow":
      return exists ? "edit" : "create_and_edit";
  }
}

function hasSchedule(workflow: PromotionItem | undefined): boolean {
  const trigger = workflow?.content.trigger as
    | { schedule?: string }
    | undefined;
  return trigger?.schedule !== undefined;
}

function needsSend(
  state: PromotionState | undefined,
): state is "conflict" | "removed_there" {
  return state === "conflict" || state === "removed_there";
}

export function drawPromotionPlan(input: PromotionPlanInput): PromotionPlan {
  const { sent, send } = input;
  const { held, dependencies } = input.local;
  const { unreadable } = input.server;
  const local = byKey("workspace", input.local.items);
  // what cannot be compared must never read as a missing or a known item
  const server = byKey(
    "server",
    input.server.items.filter(({ key }) => !unreadable.has(key)),
  );

  const localDigests = digests(local);
  const serverDigests = digests(server);
  const diff = drawPromotionDiff({
    local: localDigests,
    sent,
    server: serverDigests,
  });

  function stateOf(key: string): PromotionState | undefined {
    if (!local.has(key) && held.has(key)) return undefined;
    if (!unreadable.has(key)) return diff.get(key);
    return local.has(key) ? undefined : "removed_here";
  }

  function decide(
    key: string,
    state: PromotionState | undefined,
  ): Pick<PlannedItem, "action" | "reason"> {
    if (
      state === "in_sync" || state === "server_own"
    ) return { action: "none", reason: undefined };
    if (state === "removed_here" || state === "server_changed") {
      return { action: "none", reason: state };
    }
    const block = blockOf({
      local: local.get(key),
      server: server.get(key),
      unreadable: unreadable.has(key),
      hold: held.get(key),
    });
    if (block !== undefined) return { action: "none", reason: block };
    if (needsSend(state) && !send.has(key)) {
      return { action: "none", reason: state };
    }
    return {
      action: actionOf(parseKey(key).kind, server.has(key)),
      reason: undefined,
    };
  }

  function plan(key: string): PlannedItem {
    const { kind, name } = parseKey(key);
    const state = stateOf(key);
    const { action, reason } = decide(key, state);
    const localDigest = localDigests.get(key);
    const sentDigest = sent.get(key);
    const unchanged = localDigest !== undefined && sentDigest !== undefined &&
      localDigest.equals(sentDigest);
    return {
      key,
      kind,
      name,
      state,
      localDigest,
      serverDigest: serverDigests.get(key),
      action,
      addsSchedule: kind === "workflow" && action !== "none" &&
        hasSchedule(local.get(key)) && !hasSchedule(server.get(key)),
      reason,
      unsentChange: reason !== undefined && !unchanged &&
        (local.has(key) || held.has(key)),
    };
  }

  // the server's own items are left out, so a new one there is the same plan
  const keys = [...new Set([...local.keys(), ...sent.keys(), ...held.keys()])]
    .sort();
  const extensions = extensionOrder(
    keys.map(parseKey).filter(({ kind }) => kind === "extension")
      .map(({ name }) => name),
    dependencies,
  ).map((name) => promotionItemKey("extension", name));
  const ordered = PROMOTION_ITEM_KINDS.flatMap((kind) =>
    kind === "extension"
      ? extensions
      : keys.filter((key) => parseKey(key).kind === kind)
  );

  const items = ordered.map(plan);
  const planned = new Map(items.map((item) => [item.key, item]));
  const refusedSends = [...send].sort().flatMap((key): SendRefusal[] => {
    const reason = sendRefusal(planned.get(key));
    return reason === undefined ? [] : [{ key, reason }];
  });
  return new PromotionPlan(items, refusedSends);
}

function sendRefusal(
  item: PlannedItem | undefined,
): SendRefusalReason | undefined {
  if (item === undefined) return "unknown_item";
  switch (item.reason) {
    case undefined:
      return needsSend(item.state) ? undefined : "not_sendable_state";
    case "conflict":
    case "removed_here":
    case "removed_there":
    case "server_changed":
      return "not_sendable_state";
    default:
      return item.reason;
  }
}
