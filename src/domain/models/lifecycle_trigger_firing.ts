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
import {
  type LifecycleChain,
  type LifecycleTrigger,
  triggerEventKey,
  triggerKey,
  type WokenChain,
} from "./lifecycle.ts";
import { TIMER_SKIP_REASONS } from "./lifecycle_timer.ts";
import { principalToString } from "../access/principal.ts";
import { LIFECYCLE_TRIGGER_PRINCIPAL } from "../access/service_principal.ts";

/** the trigger a trigger-started run fired for */
export const TRIGGER_TAG = "swamp.lifecycle.trigger";

/** the event it fired on: a schedule slot, or the source record's version */
export const TRIGGER_EVENT_TAG = "swamp.lifecycle.trigger.event";

export const TRIGGER_DEPTH_TAG = "swamp.lifecycle.trigger.depth";

/** the chain of trigger firings the run belongs to */
export const TRIGGER_CHAIN_TAG = "swamp.lifecycle.trigger.chain";

/** the backstop for a chain the repeat limit does not stop first */
export const MAX_TRIGGER_DEPTH = 100;

/** distinct depths one trigger may fire at on one behavior in one chain */
export const MAX_TRIGGER_REPEATS = 10;

export const TRIGGER_SKIP_REASONS = [
  ...TIMER_SKIP_REASONS,
  "claim_failed",
  "trigger_chain_too_deep",
  "trigger_chain_repeated",
  "target_missing",
  "target_invalid",
  "target_failed",
] as const;

export type TriggerSkipReason = typeof TRIGGER_SKIP_REASONS[number];

/** stable across loads while the trigger's declaration is unchanged, a signal's payload aside */
export function triggerId(trigger: LifecycleTrigger): string {
  return shortHash(triggerKey(trigger));
}

/**
 * for a signal's idempotency key: delivery compares those within one workflow,
 * key and scope value, so an edit that reaches the same item is a duplicate.
 * position tells apart the signal triggers on one event; the first adds nothing
 */
export function triggerEventId(
  trigger: LifecycleTrigger,
  position = 0,
): string {
  const event = triggerEventKey(trigger);
  return shortHash(position === 0 ? event : JSON.stringify([event, position]));
}

// FNV-1a: a short key component, not a security boundary
function shortHash(text: string): string {
  let hash = 0x811c9dc5;
  for (const char of text) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function triggerLabel(trigger: LifecycleTrigger): string {
  const action = trigger.signal === undefined
    ? trigger.run
    : `signal ${trigger.signal.workflow}/${trigger.signal.key}`;
  if ("schedule" in trigger.on) {
    return `schedule ${trigger.on.schedule} -> ${action}`;
  }
  const { type, to } = trigger.on.transition;
  return `${type ?? "self"} reaching ${to} -> ${action}`;
}

export function triggerRunTags(
  trigger: LifecycleTrigger,
  event: string,
  chain: LifecycleChain,
): Record<string, string> {
  return {
    [TRIGGER_TAG]: triggerLabel(trigger),
    [TRIGGER_EVENT_TAG]: event,
    [TRIGGER_DEPTH_TAG]: String(chain.depth),
    [TRIGGER_CHAIN_TAG]: chain.id,
  };
}

const TRIGGER_INITIATOR = principalToString(LIFECYCLE_TRIGGER_PRINCIPAL);

/**
 * a chain decides refusals, so only the trigger service's own runs and their
 * nested runs may name one by tag; once a signal wakes a run, its wake decides
 */
export function trustedRunChain(
  initiatedBy: string | undefined,
  tags: Record<string, string> | undefined,
  woken?: WokenChain,
): LifecycleChain | undefined {
  if (woken !== undefined) return woken.chain && { ...woken.chain };
  return initiatedBy === TRIGGER_INITIATOR ? parseChainTags(tags) : undefined;
}

/** a woken run's steps show the chain they carry, and none once it is cleared */
export function wokenChainTags(
  tags: Record<string, string> | undefined,
  woken: WokenChain | undefined,
): Record<string, string> | undefined {
  if (woken === undefined) return tags;
  const {
    [TRIGGER_CHAIN_TAG]: _chain,
    [TRIGGER_DEPTH_TAG]: _depth,
    ...rest
  } = tags ?? {};
  return woken.chain
    ? {
      ...rest,
      [TRIGGER_DEPTH_TAG]: String(woken.chain.depth),
      [TRIGGER_CHAIN_TAG]: woken.chain.id,
    }
    : rest;
}

/** the chain a run's tags name, only when both its id and depth are well formed */
export function parseChainTags(
  tags: Record<string, string> | undefined,
): LifecycleChain | undefined {
  const id = tags?.[TRIGGER_CHAIN_TAG];
  const depthText = tags?.[TRIGGER_DEPTH_TAG];
  if (!id || depthText === undefined || !/^[1-9][0-9]*$/.test(depthText)) {
    return undefined;
  }
  const depth = Number(depthText);
  return Number.isSafeInteger(depth) ? { id, depth } : undefined;
}
