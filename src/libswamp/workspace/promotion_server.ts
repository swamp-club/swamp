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
import {
  PromotionItem,
  type PromotionItemContent,
} from "../../domain/promotion/promotion_item.ts";
import type {
  ReferenceTargets,
  StepReference,
  UnresolvedStepReference,
} from "../../domain/promotion/step_references.ts";

export interface PromotionItemRef {
  /** the server's own id, which the workspace's item does not share */
  readonly id: string;
  readonly name: string;
}

export interface PromotionBehaviorRef extends PromotionItemRef {
  readonly type: string;
}

export interface PromotionVaultRef {
  readonly name: string;
  readonly type: string;
}

export interface PromotionExtensionRef {
  readonly name: string;
  readonly version: string;
}

export interface PromotionListing<T extends { readonly name: string }> {
  readonly items: readonly T[];
  /** names more than one item holds, so none of them can be compared */
  readonly duplicated: ReadonlySet<string>;
}

export interface PromotionSchedule {
  readonly workflowId: string;
  readonly workflowName: string;
  readonly schedule: string | null;
  readonly paused: boolean;
}

export interface PromotionExtensionPull extends PromotionExtensionRef {
  readonly channel?: string;
  readonly force?: boolean;
}

export interface PromotionReload {
  readonly reloaded: boolean;
  readonly errors: readonly string[];
}

export interface PromotionHostedWorkspace {
  readonly name: string;
  readonly address: string;
  readonly wanted: string | null;
  readonly state: string | null;
  readonly reason: string | null;
  /** operator: a repo the host's user registered; null from a root that predates it */
  readonly owner: "host" | "operator" | null;
}

export type IncomparableReason =
  | "no_definition"
  | "unparseable"
  | "not_the_item_asked_for"
  | "unresolved_step_id";

export type PromotionItemRead =
  | {
    readonly ok: true;
    readonly id: string;
    readonly item: PromotionItem;
    readonly computed: readonly StepReference[];
  }
  | {
    readonly ok: false;
    readonly reason: IncomparableReason;
    readonly unresolved: readonly UnresolvedStepReference[];
  };

export type PromotionScheduleRead =
  | {
    readonly ok: true;
    /** the stored one, whatever the serve has loaded; undefined for none */
    readonly schedule: string | undefined;
  }
  | { readonly ok: false; readonly reason: IncomparableReason };

/** the serve answered with an error; a write behind one may still have landed */
export class PromotionRefusedError extends UserError {}

export interface PromotionServer {
  listBehaviors(): Promise<PromotionListing<PromotionBehaviorRef>>;
  listWorkflows(): Promise<PromotionListing<PromotionItemRef>>;
  listVaults(): Promise<PromotionListing<PromotionVaultRef>>;
  listExtensions(): Promise<PromotionListing<PromotionExtensionRef>>;
  readBehavior(ref: PromotionBehaviorRef): Promise<PromotionItemRead>;
  readWorkflow(
    ref: PromotionItemRef,
    targets: ReferenceTargets,
  ): Promise<PromotionItemRead>;
  readSchedule(ref: PromotionItemRef): Promise<PromotionScheduleRead>;
  createBehavior(type: string, name: string): Promise<void>;
  editBehavior(
    ref: PromotionItemRef,
    content: PromotionItemContent,
  ): Promise<void>;
  createWorkflow(name: string): Promise<void>;
  editWorkflow(
    ref: PromotionItemRef,
    content: PromotionItemContent,
  ): Promise<void>;
  createVault(type: string, name: string): Promise<void>;
  listVaultKeys(name: string): Promise<readonly string[]>;
  pullExtension(pull: PromotionExtensionPull): Promise<PromotionReload>;
  reload(): Promise<PromotionReload>;
  listSchedules(): Promise<readonly PromotionSchedule[]>;
  pauseSchedule(ref: PromotionItemRef, reason: string): Promise<void>;
  /** the next request reconnects with a new token; a lost connection stays lost */
  close(): Promise<void>;
}

export interface PromotionHost {
  getWorkspace(name: string): Promise<PromotionHostedWorkspace>;
  createWorkspace(name: string): Promise<void>;
  resumeWorkspace(name: string): Promise<void>;
  close(): Promise<void>;
}

export function promotionListing<T extends { readonly name: string }>(
  items: readonly T[],
): PromotionListing<T> {
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const { name } of items) {
    if (seen.has(name)) duplicated.add(name);
    seen.add(name);
  }
  return { items, duplicated };
}

function incomparable(
  reason: IncomparableReason,
  unresolved: readonly UnresolvedStepReference[] = [],
): PromotionItemRead {
  return { ok: false, reason, unresolved };
}

interface ItemReply extends PromotionItemRef {
  readonly definition?: Record<string, unknown> | null;
}

// the serve looks a name up before an id, so an item named for the id answers too
function answers(reply: ItemReply, ref: PromotionItemRef): boolean {
  return reply.id === ref.id && reply.name === ref.name;
}

export function readServerBehavior(
  reply: ItemReply & { readonly type: string },
  ref: PromotionItemRef,
): PromotionItemRead {
  if (!answers(reply, ref)) return incomparable("not_the_item_asked_for");
  if (!reply.definition) return incomparable("no_definition");
  let item: PromotionItem;
  try {
    item = PromotionItem.behavior(reply.type, reply.definition);
  } catch {
    // a parse error can quote a value of the definition
    return incomparable("unparseable");
  }
  if (item.name !== ref.name) return incomparable("not_the_item_asked_for");
  return { ok: true, id: ref.id, item, computed: [] };
}

export function readServerWorkflow(
  reply: ItemReply,
  ref: PromotionItemRef,
  targets: ReferenceTargets,
): PromotionItemRead {
  if (!answers(reply, ref)) return incomparable("not_the_item_asked_for");
  if (!reply.definition) return incomparable("no_definition");
  let parsed: ReturnType<typeof PromotionItem.workflow>;
  try {
    parsed = PromotionItem.workflow(reply.definition, targets);
  } catch {
    // a parse error can quote a value of the definition
    return incomparable("unparseable");
  }
  if (!parsed.ok) return incomparable("unresolved_step_id", parsed.unresolved);
  if (parsed.item.name !== ref.name) {
    return incomparable("not_the_item_asked_for");
  }
  return { ok: true, id: ref.id, item: parsed.item, computed: parsed.computed };
}

/** needs no step of the workflow to resolve, unlike a read of the whole item */
export function readServerSchedule(
  reply: ItemReply,
  ref: PromotionItemRef,
): PromotionScheduleRead {
  if (!answers(reply, ref)) {
    return { ok: false, reason: "not_the_item_asked_for" };
  }
  if (!reply.definition) return { ok: false, reason: "no_definition" };
  const { trigger } = reply.definition;
  if (trigger === undefined || trigger === null) {
    return { ok: true, schedule: undefined };
  }
  if (typeof trigger !== "object") return { ok: false, reason: "unparseable" };
  const { schedule } = trigger as { schedule?: unknown };
  if (schedule === undefined || schedule === null) {
    return { ok: true, schedule: undefined };
  }
  return typeof schedule === "string"
    ? { ok: true, schedule }
    : { ok: false, reason: "unparseable" };
}
