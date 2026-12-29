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

import { parseDataDuration } from "../data/duration.ts";
import {
  enteredStates,
  isInvalidLifecycle,
  type LifecycleDefinition,
  resolveLifecycle,
  triggerStates,
} from "./lifecycle.ts";
import { triggerLabel } from "./lifecycle_trigger_firing.ts";
import type { LifecycleAttachment } from "./model.ts";
import { ModelType } from "./model_type.ts";

export type LifecycleFindingKind =
  | "timer_cycle"
  | "trigger_cycle"
  | "timer_never_armed"
  | "signal_workflow_missing"
  | "signal_key_undeclared"
  | "signal_grant_missing";

export interface LifecycleFinding {
  kind: LifecycleFindingKind;
  /** the type whose lifecycle declares it; the first type of a cycle across types */
  type: string;
  message: string;
}

export interface LifecycleOfType {
  type: string;
  lifecycle: LifecycleDefinition;
}

function hours(ms: number): string {
  const h = ms / 3_600_000;
  return Number.isInteger(h) ? `${h}h` : `${Math.round(ms / 60_000)}m`;
}

function transitionTo(
  lifecycle: LifecycleDefinition,
  method: string,
): string | undefined {
  return Object.hasOwn(lifecycle.transitions, method)
    ? lifecycle.transitions[method].to
    : undefined;
}

/** a timer moving a behavior from the state it is in to `to` */
interface TimerMove {
  in: string;
  run: string;
  to: string;
  ms: number;
  /** a limit's use: "counts" takes the transition's to, "used_up" its then */
  limit?: "counts" | "used_up";
  /** the states that start the limit's count again */
  resetOn: readonly string[];
}

function timerMoves(lifecycle: LifecycleDefinition): TimerMove[] {
  const moves: TimerMove[] = [];
  for (const timer of lifecycle.timers ?? []) {
    const to = transitionTo(lifecycle, timer.run);
    if (to === undefined || to === timer.in) continue;
    let ms: number;
    try {
      ms = parseDataDuration(timer.after);
    } catch {
      continue;
    }
    const { limit } = lifecycle.transitions[timer.run];
    const resetOn = limit?.resetOn ?? [];
    const move = { in: timer.in, run: timer.run, ms, resetOn };
    if (limit === undefined) {
      moves.push({ ...move, to });
      continue;
    }
    moves.push({ ...move, to, limit: "counts" });
    // the count is always zero in a resetOn state, so then is never taken there
    if (!resetOn.includes(timer.in)) {
      moves.push({ ...move, to: limit.then, limit: "used_up" });
    }
  }
  return moves;
}

function timersLead(
  moves: readonly TimerMove[],
  from: string,
  to: string,
  avoiding: readonly string[] = [],
): boolean {
  if (avoiding.includes(from)) return false;
  const reached = new Set([from]);
  // a Set visits what is added while it is walked
  for (const state of reached) {
    for (const move of moves) {
      if (move.in === state && !avoiding.includes(move.to)) {
        reached.add(move.to);
      }
    }
  }
  return reached.has(to);
}

function canRepeat(move: TimerMove, moves: readonly TimerMove[]): boolean {
  if (!timersLead(moves, move.to, move.in)) return false;
  if (move.limit === undefined) return true;
  if (move.limit === "counts") {
    return move.resetOn.some((state) =>
      timersLead(moves, move.to, state) && timersLead(moves, state, move.in)
    );
  }
  // the count stays used up all the way round, or the loop can use it up again
  return timersLead(moves, move.to, move.in, move.resetOn) ||
    moves.some((other) =>
      other.limit === "counts" && other.run === move.run &&
      timersLead(moves, move.to, other.in) &&
      timersLead(moves, other.to, move.in)
    );
}

// drops moves the others cannot repeat until none drops; every endless loop is in the rest
function endlessTimerMoves(lifecycle: LifecycleDefinition): TimerMove[] {
  let moves = timerMoves(lifecycle);
  while (true) {
    const kept = moves.filter((move) => canRepeat(move, moves));
    if (kept.length === moves.length) return kept;
    moves = kept;
  }
}

/** each distinct endless cycle once, as its states from the smallest, with the shortest time around it */
function timerCycles(
  lifecycle: LifecycleDefinition,
): Array<{ states: string[]; ms: number }> {
  const edges = new Map<string, Array<{ to: string; ms: number }>>();
  for (const move of endlessTimerMoves(lifecycle)) {
    const list = edges.get(move.in) ?? [];
    list.push({ to: move.to, ms: move.ms });
    edges.set(move.in, list);
  }
  const found = new Map<string, { states: string[]; ms: number }>();
  const walk = (
    start: string,
    at: string,
    path: string[],
    ms: number,
  ): void => {
    for (const edge of edges.get(at) ?? []) {
      if (edge.to === start) {
        const key = [...path].sort().join("\u0000");
        const total = ms + edge.ms;
        const known = found.get(key);
        if (known === undefined || total < known.ms) {
          const i = path.indexOf([...path].sort()[0]);
          found.set(key, {
            states: [...path.slice(i), ...path.slice(0, i)],
            ms: total,
          });
        }
      } else if (!path.includes(edge.to)) {
        walk(start, edge.to, [...path, edge.to], ms + edge.ms);
      }
    }
  };
  for (const start of edges.keys()) walk(start, start, [start], 0);
  return [...found.values()];
}

function neverArmed(of: LifecycleOfType): LifecycleFinding[] {
  const entered = enteredStates(of.lifecycle);
  const findings: LifecycleFinding[] = [];
  for (const timer of of.lifecycle.timers ?? []) {
    if (entered.has(timer.in)) continue;
    const why = timer.in === of.lifecycle.initial
      ? `"${timer.in}" is the initial state and no transition returns to it`
      : `no transition enters "${timer.in}"`;
    findings.push({
      kind: "timer_never_armed",
      type: of.type,
      message:
        `Timer on "${timer.in}" running "${timer.run}" never arms: ${why}; ` +
        `it arms only after behavior lifecycle set.`,
    });
  }
  return findings;
}

function normalizedType(type: string): string {
  try {
    return ModelType.create(type).normalized;
  } catch {
    return type;
  }
}

/** a trigger firing on the node `on` and moving a behavior of `type` to `to` */
interface TriggerMove {
  type: string;
  on: string;
  /** the states the trigger fires from */
  fires: readonly string[];
  to: string;
  /** for a move a limit ends: the states that start its count again */
  resetOn?: readonly string[];
}

function node(type: string, state: string): string {
  return `${type}\u0000${state}`;
}

function triggerMoves(lifecycles: readonly LifecycleOfType[]): TriggerMove[] {
  const moves: TriggerMove[] = [];
  for (const { type, lifecycle } of lifecycles) {
    for (const trigger of lifecycle.triggers ?? []) {
      if (!("transition" in trigger.on) || trigger.run === undefined) continue;
      const to = transitionTo(lifecycle, trigger.run);
      if (to === undefined) continue;
      const { limit } = lifecycle.transitions[trigger.run];
      const watched = normalizedType(trigger.on.transition.type ?? type);
      const move = {
        type,
        on: node(watched, trigger.on.transition.to),
        fires: triggerStates(lifecycle, trigger),
      };
      if (limit === undefined) {
        moves.push({ ...move, to });
      } else {
        moves.push({ ...move, to, resetOn: limit.resetOn ?? [] });
        moves.push({ ...move, to: limit.then });
      }
    }
  }
  return moves;
}

function canFireAgain(
  move: TriggerMove,
  moves: readonly TriggerMove[],
): boolean {
  const reached = new Set([move.to]);
  // a Set visits what is added while it is walked
  for (const state of reached) {
    for (const other of moves) {
      if (other.type === move.type && other.fires.includes(state)) {
        reached.add(other.to);
      }
    }
  }
  return move.fires.some((state) => reached.has(state));
}

// drops moves the others cannot repeat until none drops; every endless loop is in the rest
function endlessMoves(lifecycles: readonly LifecycleOfType[]): TriggerMove[] {
  let moves = triggerMoves(lifecycles);
  while (true) {
    const kept = moves.filter((move) =>
      moves.some((m) => node(m.type, m.to) === move.on) &&
      canFireAgain(move, moves) &&
      (move.resetOn === undefined ||
        moves.some((m) => m.type === move.type && move.resetOn!.includes(m.to)))
    );
    if (kept.length === moves.length) return kept;
    moves = kept;
  }
}

function triggerCycles(lifecycles: readonly LifecycleOfType[]): string[][] {
  const edges = new Map<string, Set<string>>();
  for (const { type, on, to } of endlessMoves(lifecycles)) {
    const set = edges.get(on) ?? new Set();
    set.add(node(type, to));
    edges.set(on, set);
  }
  const found = new Map<string, string[]>();
  const walk = (start: string, at: string, path: string[]): void => {
    for (const next of edges.get(at) ?? []) {
      if (next === start) {
        const types = new Set(path.map((n) => n.split("\u0000")[0]));
        // a loop within one type is refused when the lifecycle loads
        if (types.size < 2) continue;
        const key = [...path].sort().join("\u0001");
        if (!found.has(key)) {
          const i = path.indexOf([...path].sort()[0]);
          found.set(key, [...path.slice(i), ...path.slice(0, i)]);
        }
      } else if (!path.includes(next)) {
        walk(start, next, [...path, next]);
      }
    }
  };
  for (const start of edges.keys()) walk(start, start, [start]);
  return [...found.values()];
}

export function lifecycleFindings(
  lifecycles: readonly LifecycleOfType[],
): LifecycleFinding[] {
  const findings: LifecycleFinding[] = [];
  for (const of of lifecycles) {
    for (const cycle of timerCycles(of.lifecycle)) {
      findings.push({
        kind: "timer_cycle",
        type: of.type,
        message: `Timers move a behavior around ${
          [...cycle.states, cycle.states[0]].map((s) => `"${s}"`).join(" -> ")
        } forever, once every ${hours(cycle.ms)} at the soonest.`,
      });
    }
    for (const finding of neverArmed(of)) findings.push(finding);
  }
  for (const cycle of triggerCycles(lifecycles)) {
    const [type] = cycle[0].split("\u0000");
    findings.push({
      kind: "trigger_cycle",
      type,
      message: `Triggers fire each other forever across types: ${
        [...cycle, cycle[0]].map((n) => {
          const [t, s] = n.split("\u0000");
          return `${t} "${s}"`;
        }).join(" -> ")
      }.`,
    });
  }
  return findings;
}

/** a lazy type is not loaded for this, so its own lifecycle goes unchecked */
export function lifecyclesWithTimersOrTriggers(
  types: readonly ModelType[],
  lifecycleOf: (type: ModelType) => LifecycleDefinition | undefined,
): LifecycleOfType[] {
  const out: LifecycleOfType[] = [];
  for (const type of types) {
    const resolved = resolveLifecycle({ type, lifecycle: lifecycleOf(type) });
    if (resolved === undefined || isInvalidLifecycle(resolved)) continue;
    const { lifecycle } = resolved;
    if (!lifecycle.timers?.length && !lifecycle.triggers?.length) continue;
    out.push({ type: type.normalized, lifecycle });
  }
  return out;
}

export interface DeclaredSignalTrigger {
  type: string;
  /** the trigger as its runs and audit events name it */
  label: string;
  workflow: string;
  key: string;
}

/**
 * reads every attached lifecycle itself, since resolveLifecycle has no answer
 * for a type whose attachments select different behaviors
 */
export function declaredSignalTriggers(
  types: readonly ModelType[],
  lifecycleOf: (type: ModelType) => LifecycleDefinition | undefined,
  attachmentsOf: (type: ModelType) => Iterable<LifecycleAttachment>,
): DeclaredSignalTrigger[] {
  const found = new Map<string, DeclaredSignalTrigger>();
  for (const type of types) {
    const own = lifecycleOf(type);
    const lifecycles = own !== undefined
      ? [own]
      : [...attachmentsOf(type)].flatMap((a) =>
        a.refusal === undefined && a.lifecycle !== undefined
          ? [a.lifecycle]
          : []
      );
    for (const lifecycle of lifecycles) {
      for (const trigger of lifecycle.triggers ?? []) {
        if (trigger.signal === undefined) continue;
        const { workflow, key } = trigger.signal;
        const label = triggerLabel(trigger);
        found.set(JSON.stringify([type.normalized, label]), {
          type: type.normalized,
          label,
          workflow,
          key,
        });
      }
    }
  }
  return [...found.values()];
}
