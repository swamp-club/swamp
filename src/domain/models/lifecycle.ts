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

import { z } from "zod";
import { isMutatingKind, type MethodKind } from "./model.ts";
import type { ModelType } from "./model_type.ts";

export const LIFECYCLES_GATE_VARIABLE = "SWAMP_EXPERIMENTAL_LIFECYCLES";

export function isLifecyclesEnabled(
  env: (name: string) => string | undefined,
): boolean {
  return env(LIFECYCLES_GATE_VARIABLE) === "1";
}

export interface LifecycleTransition {
  /** "*" holds every state except the final ones */
  from: readonly string[] | "*";
  /** absent means the state stays */
  to?: string;
}

export interface LifecycleDefinition {
  states: readonly string[];
  initial: string;
  final: readonly string[];
  transitions: Readonly<Record<string, LifecycleTransition>>;
}

const StateNameSchema = z.string().min(1);

/** shape only; graph rules live in validateLifecycle */
export const LifecycleDefinitionSchema = z.object({
  states: z.array(StateNameSchema).min(1),
  initial: StateNameSchema,
  final: z.array(StateNameSchema),
  transitions: z.record(
    z.string().min(1),
    z.object({
      from: z.union([z.literal("*"), z.array(StateNameSchema)]),
      to: StateNameSchema.optional(),
    }),
  ),
});

export interface LifecycleRecord {
  state: string;
  previousState: string | null;
  /** null when set by hand rather than by a method run */
  method: string | null;
  lifecycleOwner: string;
  transitionedAt: string;
}

export const LIFECYCLE_ERROR_CODES = {
  wrongState: "wrong_state",
  lifecycleChanged: "lifecycle_changed",
  lifecycleInvalid: "lifecycle_invalid",
} as const;

export type LifecycleIssueCode =
  | "duplicate_state"
  | "initial_not_in_states"
  | "final_not_in_states"
  | "initial_is_final"
  | "from_not_in_states"
  | "to_not_in_states"
  | "no_way_out";

export interface LifecycleIssue {
  code: LifecycleIssueCode;
  message: string;
}

function transitionFor(
  lifecycle: LifecycleDefinition,
  method: string,
): LifecycleTransition | undefined {
  // an inherited name such as constructor is never a declared transition
  return Object.hasOwn(lifecycle.transitions, method)
    ? lifecycle.transitions[method]
    : undefined;
}

function fromHolds(
  transition: LifecycleTransition,
  state: string,
  finals: ReadonlySet<string>,
): boolean {
  if (transition.from === "*") return !finals.has(state);
  return transition.from.includes(state);
}

/** returns every issue found; an empty list means the lifecycle is valid */
export function validateLifecycle(
  lifecycle: LifecycleDefinition,
): LifecycleIssue[] {
  const issues: LifecycleIssue[] = [];
  const states = new Set<string>();
  for (const state of lifecycle.states) {
    if (states.has(state)) {
      issues.push({
        code: "duplicate_state",
        message: `State "${state}" is listed more than once.`,
      });
    }
    states.add(state);
  }
  const finals = new Set(lifecycle.final);

  if (!states.has(lifecycle.initial)) {
    issues.push({
      code: "initial_not_in_states",
      message: `Initial state "${lifecycle.initial}" is not in states.`,
    });
  }
  for (const state of finals) {
    if (!states.has(state)) {
      issues.push({
        code: "final_not_in_states",
        message: `Final state "${state}" is not in states.`,
      });
    }
  }
  if (finals.has(lifecycle.initial)) {
    issues.push({
      code: "initial_is_final",
      message: `Initial state "${lifecycle.initial}" cannot be final.`,
    });
  }

  for (const [method, transition] of Object.entries(lifecycle.transitions)) {
    if (transition.from !== "*") {
      for (const state of transition.from) {
        if (!states.has(state)) {
          issues.push({
            code: "from_not_in_states",
            message:
              `Method "${method}" lists from state "${state}", which is not in states.`,
          });
        }
      }
    }
    if (transition.to !== undefined && !states.has(transition.to)) {
      issues.push({
        code: "to_not_in_states",
        message:
          `Method "${method}" moves to "${transition.to}", which is not in states.`,
      });
    }
  }

  // a transition that keeps the state does not count as a way out
  for (const state of states) {
    if (finals.has(state)) continue;
    const leaves = Object.values(lifecycle.transitions).some((t) =>
      t.to !== undefined && t.to !== state && fromHolds(t, state, finals)
    );
    if (!leaves) {
      issues.push({
        code: "no_way_out",
        message: `State "${state}" is not final but no method moves out of it.`,
      });
    }
  }

  return issues;
}

export interface LifecycleSource {
  type: ModelType;
  lifecycle?: LifecycleDefinition;
}

export interface ResolvedLifecycle {
  lifecycle: LifecycleDefinition;
  owner: string;
}

/** in memory only; undefined for a type without a lifecycle */
export function resolveLifecycle(
  source: LifecycleSource,
): ResolvedLifecycle | undefined {
  if (source.lifecycle === undefined) return undefined;
  return { lifecycle: source.lifecycle, owner: source.type.normalized };
}

export interface AllowedMethod {
  method: string;
  to?: string;
}

export function allowedMethodsFrom(
  lifecycle: LifecycleDefinition,
  state: string,
): AllowedMethod[] {
  const finals = new Set(lifecycle.final);
  return Object.entries(lifecycle.transitions)
    .filter(([, t]) => fromHolds(t, state, finals))
    .map(([method, t]) =>
      t.to === undefined ? { method } : { method, to: t.to }
    );
}

export interface GateInput {
  resolved: ResolvedLifecycle;
  record: LifecycleRecord | undefined;
  method: string;
  kind: MethodKind | undefined;
}

export type GateDecision =
  | { outcome: "allowed"; from?: string; to?: string }
  | {
    outcome: "wrong_state";
    state: string;
    allowedMethods: AllowedMethod[];
  }
  | {
    outcome: "lifecycle_changed";
    reason: "state_missing" | "owner_changed";
    state: string;
    recordedOwner: string;
    resolvedOwner: string;
  };

export function decideTransition(input: GateInput): GateDecision {
  if (!isMutatingKind(input.kind)) return { outcome: "allowed" };

  const { lifecycle, owner } = input.resolved;
  const record = input.record;
  if (record !== undefined) {
    if (!lifecycle.states.includes(record.state)) {
      return {
        outcome: "lifecycle_changed",
        reason: "state_missing",
        state: record.state,
        recordedOwner: record.lifecycleOwner,
        resolvedOwner: owner,
      };
    }
    if (record.lifecycleOwner !== owner) {
      return {
        outcome: "lifecycle_changed",
        reason: "owner_changed",
        state: record.state,
        recordedOwner: record.lifecycleOwner,
        resolvedOwner: owner,
      };
    }
  }

  const state = record?.state ?? lifecycle.initial;
  const transition = transitionFor(lifecycle, input.method);
  if (
    transition === undefined ||
    !fromHolds(transition, state, new Set(lifecycle.final))
  ) {
    return {
      outcome: "wrong_state",
      state,
      allowedMethods: allowedMethodsFrom(lifecycle, state),
    };
  }
  return transition.to === undefined
    ? { outcome: "allowed", from: state }
    : { outcome: "allowed", from: state, to: transition.to };
}
