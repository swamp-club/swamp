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
import { UserError } from "../errors.ts";
import {
  inferMethodKind,
  isMutatingKind,
  type MethodKind,
  type ModelDefinition,
  modelRegistry,
} from "./model.ts";
import { ModelType } from "./model_type.ts";
import { parseDataDuration } from "../data/duration.ts";
import { isValidCronExpression } from "../cron_expression.ts";
import { matchSingleExpression } from "../expressions/expression_scanner.ts";
import { parsesAsCel } from "../expressions/cel_grammar.ts";
import { armedTimers } from "./lifecycle_timer_due.ts";
import {
  type LifecycleRequires,
  requiresIssues,
  type RequiresOutcome,
} from "./lifecycle_requires.ts";
import { type SignalIssueCode, signalIssues } from "./lifecycle_signal.ts";

export interface LifecycleTransitionLimit {
  /** how many times the method may move the item to its to */
  times: number;
  /** where the method moves the item once times is used up */
  then: string;
  /** entering one of these sets the method's count back to zero */
  resetOn?: readonly string[];
}

export interface LifecycleTransition {
  /** "*" holds every state except the final ones */
  from: readonly string[] | "*";
  /** absent means the state stays */
  to?: string;
  limit?: LifecycleTransitionLimit;
  /** checked by the gate after the state check; the run is refused unless it is true */
  requires?: LifecycleRequires;
}

/** what adopt may see of the behavior it gives a state to: its own data, read only */
export interface AdoptContext {
  readonly behavior: { readonly id: string; readonly name: string };
  readResource(
    instanceName: string,
    version?: number,
  ): Promise<Record<string, unknown> | null>;
}

/** returns a declared state, or undefined for initial */
export type AdoptFunction = (
  context: AdoptContext,
) => string | undefined | Promise<string | undefined>;

/** run `run` once the behavior has been in `in` for `after` */
export interface LifecycleTimer {
  in: string;
  after: string;
  run: string;
  /** a firing later than this past its due time is skipped */
  maxLate?: string;
}

export interface LifecycleSignal {
  /** a name or id in the same workspace */
  workflow: string;
  key: string;
  /** one ${{ }} expression naming which item the signal is for */
  scope?: string;
  /** literals and ${{ }} expressions */
  payload?: Readonly<Record<string, unknown>>;
}

interface LifecycleTriggerEvent {
  on:
    | { schedule: string }
    | { transition: { to: string; type?: string; target?: string } };
  /** limits the states it fires from; absent, the states `run` may run from */
  in?: readonly string[];
}

/**
 * run `run`, or send `signal`, when `on` happens: a schedule slot, this
 * behavior reaching `to`, or a behavior of another type reaching `to`, whose
 * `target` names the definitions of this type it applies to
 */
export type LifecycleTrigger =
  & LifecycleTriggerEvent
  & (
    | { run: string; signal?: undefined }
    | { signal: LifecycleSignal; run?: undefined }
  );

export interface LifecycleDefinition {
  states: readonly string[];
  initial: string;
  final: readonly string[];
  transitions: Readonly<Record<string, LifecycleTransition>>;
  /** called only for a behavior with no record */
  adopt?: AdoptFunction;
  timers?: readonly LifecycleTimer[];
  triggers?: readonly LifecycleTrigger[];
}

const StateNameSchema = z.string().min(1);

const TransitionSchema = z.object({
  from: z.union([z.literal("*"), z.array(StateNameSchema)]),
  to: StateNameSchema.optional(),
  // strict, so a typo inside a limit is refused rather than ignored
  limit: z.object({
    times: z.number().int().min(1),
    then: StateNameSchema,
    resetOn: z.array(StateNameSchema).min(1).optional(),
  }).strict().optional(),
  requires: z.object({
    when: z.string().min(1),
    message: z.string().min(1).optional(),
  }).strict().optional(),
});

const TimerSchema = z.object({
  in: StateNameSchema,
  after: z.string().min(1),
  run: z.string().min(1),
  maxLate: z.string().min(1).optional(),
});

const TriggerShapeSchema = z.object({
  // strict, so an `on` that names both a schedule and a transition is refused
  on: z.union([
    z.object({ schedule: z.string().min(1) }).strict(),
    z.object({
      transition: z.object({
        to: StateNameSchema,
        type: z.string().min(1).optional(),
        target: z.string().min(1).optional(),
      }).strict(),
    }).strict(),
  ]),
  in: z.array(StateNameSchema).min(1).optional(),
  run: z.string().min(1).optional(),
  signal: z.object({
    workflow: z.string().min(1),
    key: z.string(),
    scope: z.string().optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  }).strict().optional(),
});

const TriggerSchema = TriggerShapeSchema.transform(
  ({ run, signal, ...event }, ctx): LifecycleTrigger => {
    if (run !== undefined && signal === undefined) return { ...event, run };
    if (signal !== undefined && run === undefined) return { ...event, signal };
    ctx.addIssue({
      code: "custom",
      message: run === undefined
        ? "a trigger needs run (a method) or signal (a workflow signal) (trigger_action_missing)"
        : "a trigger takes run or signal, not both (trigger_action_both)",
    });
    return z.NEVER;
  },
);

const LifecycleShapeSchema = z.object({
  states: z.array(StateNameSchema).min(1),
  initial: StateNameSchema.optional(),
  final: z.array(StateNameSchema).optional(),
  transitions: z.record(z.string().min(1), TransitionSchema),
  // the loader registers the parsed export, so an unlisted key would be dropped
  adopt: z.custom<AdoptFunction>((value) => typeof value === "function")
    .optional(),
  timers: z.array(TimerSchema).optional(),
  triggers: z.array(TriggerSchema).optional(),
});

// only finds unknown keys for now; parsing through it would refuse them
const StrictLifecycleShapeSchema = LifecycleShapeSchema.extend({
  transitions: z.record(z.string().min(1), TransitionSchema.strict()),
  timers: z.array(TimerSchema.strict()).optional(),
  triggers: z.array(TriggerShapeSchema.strict()).optional(),
}).strict();

/** shape only; graph rules live in validateLifecycle */
export const LifecycleDefinitionSchema = LifecycleShapeSchema.transform((
  { initial, final, ...rest },
) => ({
  ...rest,
  initial: initial ?? rest.states[0],
  final: final ?? statesWithNoWayOut(rest.states, rest.transitions),
}));

export interface LifecycleRecord {
  state: string;
  previousState: string | null;
  /** null when set by hand rather than by a method run */
  method: string | null;
  lifecycleOwner: string;
  transitionedAt: string;
  /** the run that wrote it; absent when set by hand */
  runId?: string;
  /** the trigger chain whose run wrote it; absent for any other run */
  chain?: LifecycleChain;
  /** per method with a limit, the times it moved the item to its to */
  counts?: Record<string, number>;
  /** set when the item went to a limit's then instead of to */
  limited?: true;
}

export interface LifecycleChain {
  id: string;
  depth: number;
}

/** a woken run's latest wake: that signal's chain, or none for a person's */
export interface WokenChain {
  readonly chain?: LifecycleChain;
}

/** the stored record is repo data, so its shape is checked before it decides */
export const LifecycleRecordSchema = z.object({
  state: z.string().min(1),
  previousState: z.string().nullable(),
  method: z.string().nullable(),
  lifecycleOwner: z.string().min(1),
  transitionedAt: z.string(),
  runId: z.string().min(1).optional(),
  // another binary's malformed chain starts a new one rather than refusing runs
  chain: z.object({
    id: z.string().min(1),
    depth: z.number().int().positive(),
  }).optional().catch(undefined),
  // a malformed count restarts the counts rather than making the state unreadable
  counts: z.record(z.string(), z.number().int().nonnegative()).optional()
    .catch(undefined),
  limited: z.literal(true).optional().catch(undefined),
});

export const LIFECYCLE_RECORD_NAME = "_lifecycle";

/** the run tag of a run its limit moved to then instead of to */
export const LIFECYCLE_LIMITED_TAG = "swamp.lifecycle.limited";
export const LIFECYCLE_INTENT_NAME = "_lifecycle_intent";

/** names swamp writes for a behavior whose type has a lifecycle */
export function isLifecycleReservedName(name: string): boolean {
  return name === LIFECYCLE_RECORD_NAME || name === LIFECYCLE_INTENT_NAME;
}

/** loads the type only for a reserved name, so other names cost nothing */
export async function typeReservesLifecycleName(
  type: ModelType,
  name: string,
): Promise<boolean> {
  if (!isLifecycleReservedName(name)) return false;
  const def = await lifecycleTypeDefinition(type);
  return lifecycleReservesName({ type, lifecycle: def?.lifecycle }, name);
}

/**
 * the one decision on a reserved name, for writers, delete and rename alike:
 * an own lifecycle, an attached one, or one refused as invalid reserves it
 */
export function lifecycleReservesName(
  source: LifecycleSource,
  name: string,
): boolean {
  return isLifecycleReservedName(name) &&
    resolveLifecycle(source) !== undefined;
}

/** a repo extension type is unknown to the lazy index until every extension loads */
export function lifecycleTypeDefinition(
  type: ModelType,
): Promise<ModelDefinition | undefined> {
  return modelRegistry.getOrLoad(type);
}

export function lifecycleNameRefusal(name: string, type: ModelType): Error {
  return new UserError(
    `Data "${name}" is the lifecycle record of a ${type.normalized} ` +
      `behavior: swamp keeps it, so it cannot be changed this way.`,
    LIFECYCLE_ERROR_CODES.reserved,
  );
}

/**
 * written under the lock before a transitioning method body runs; an unsettled
 * intent no record answers is a run that stopped before its transition
 */
export const LifecycleIntentSchema = z.object({
  runId: z.string().min(1),
  method: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  startedAt: z.string(),
  settled: z.boolean(),
});

export type LifecycleIntent = z.infer<typeof LifecycleIntentSchema>;

/** the one rule for a lost transition: an unsettled intent the latest record does not answer */
export function isUnrecordedIntent(
  intent: LifecycleIntent | undefined,
  record: LifecycleRecord | undefined,
): intent is LifecycleIntent {
  return intent !== undefined && !intent.settled &&
    record?.runId !== intent.runId;
}

export const LIFECYCLE_ERROR_CODES = {
  wrongState: "wrong_state",
  lifecycleChanged: "lifecycle_changed",
  lifecycleInvalid: "lifecycle_invalid",
  transitionLost: "lifecycle_transition_lost",
  remoteUnsupported: "lifecycle_remote_unsupported",
  stateUnknown: "lifecycle_state_unknown",
  notSelected: "lifecycle_not_selected",
  reserved: "lifecycle_reserved",
  requiresNotMet: "requires_not_met",
  requiresFailed: "requires_failed",
} as const;

/** the repair a person runs; quoted so a name with spaces stays one argument */
export function lifecycleSetCommand(behavior?: string): string {
  if (behavior === undefined) {
    return "swamp behavior lifecycle set <behavior> <state>";
  }
  // a leading dash is quoted but not made safe: the CLI still reads it as a flag
  const quoted = /^[A-Za-z0-9._@\/][A-Za-z0-9._@\/-]*$/.test(behavior)
    ? behavior
    : `'${behavior.replaceAll("'", "'\\''")}'`;
  return `swamp behavior lifecycle set ${quoted} <state>`;
}

export type LifecycleIssueCode =
  | "duplicate_state"
  | "initial_not_in_states"
  | "final_not_in_states"
  | "initial_is_final"
  | "from_not_in_states"
  | "to_not_in_states"
  | "no_way_out"
  | "timer_state_unknown"
  | "timer_method_unknown"
  | "timer_not_from_state"
  | "timer_keeps_state"
  | "timer_after_invalid"
  | "timer_max_late_invalid"
  | "duplicate_timer"
  | "trigger_state_unknown"
  | "trigger_method_unknown"
  | "trigger_not_from_state"
  | "trigger_keeps_state"
  | "trigger_cycle"
  | "trigger_schedule_invalid"
  | "trigger_target_missing"
  | "trigger_target_invalid"
  | "trigger_target_unexpected"
  | "trigger_in_unexpected"
  | "trigger_signal_cross_type"
  | SignalIssueCode
  | "duplicate_trigger"
  | "unknown_field"
  | "limit_needs_to"
  | "limit_then_unknown"
  | "limit_then_is_to"
  | "limit_reset_is_to"
  | "limit_reset_unknown"
  | "requires_invalid"
  | "requires_root_refused";

export interface LifecycleIssue {
  code: LifecycleIssueCode;
  message: string;
}

/** warned when the lifecycle loads, never refused */
export function unknownLifecycleFields(raw: unknown): LifecycleIssue[] {
  const parsed = StrictLifecycleShapeSchema.safeParse(raw);
  if (parsed.success) return [];
  return parsed.error.issues.flatMap((issue) =>
    issue.code === "unrecognized_keys"
      ? issue.keys.map((key) => {
        const path = [...issue.path, key].map(String).join(".");
        return {
          code: "unknown_field" as const,
          message: `Lifecycle field "${path}" is not recognised by this ` +
            `swamp and is ignored (unknown_field); check its spelling or ` +
            `remove it.`,
        };
      })
      : []
  );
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

const MIN_TIMER_DURATION_MS = 60_000;

function isTimerDuration(value: string): boolean {
  try {
    return parseDataDuration(value) >= MIN_TIMER_DURATION_MS;
  } catch {
    return false;
  }
}

function timerIssues(
  lifecycle: LifecycleDefinition,
  states: ReadonlySet<string>,
  finals: ReadonlySet<string>,
): LifecycleIssue[] {
  const issues: LifecycleIssue[] = [];
  const seen = new Set<string>();
  for (const timer of lifecycle.timers ?? []) {
    const label = `Timer on "${timer.in}" running "${timer.run}"`;
    if (!states.has(timer.in)) {
      issues.push({
        code: "timer_state_unknown",
        message: `${label}: "${timer.in}" is not in states.`,
      });
    }
    const transition = transitionFor(lifecycle, timer.run);
    if (transition === undefined) {
      issues.push({
        code: "timer_method_unknown",
        message: `${label}: "${timer.run}" is not a transition.`,
      });
    } else {
      if (states.has(timer.in) && !fromHolds(transition, timer.in, finals)) {
        issues.push({
          code: "timer_not_from_state",
          message: `${label}: "${timer.run}" cannot run from "${timer.in}".`,
        });
      }
      if (transition.to === undefined || transition.to === timer.in) {
        issues.push({
          code: "timer_keeps_state",
          message: `${label}: "${timer.run}" must move out of "${timer.in}".`,
        });
      } else if (limitKeepsState(transition, timer.in)) {
        issues.push({
          code: "timer_keeps_state",
          message:
            `${label}: once its limit is used up, "${timer.run}" moves to "${timer.in}", so the timer would never stop; give the limit another then.`,
        });
      }
    }
    if (!isTimerDuration(timer.after)) {
      issues.push({
        code: "timer_after_invalid",
        message:
          `${label}: after "${timer.after}" must be a duration of at least 1m, such as 30m, 72h or 7d.`,
      });
    }
    if (timer.maxLate !== undefined && !isTimerDuration(timer.maxLate)) {
      issues.push({
        code: "timer_max_late_invalid",
        message:
          `${label}: maxLate "${timer.maxLate}" must be a duration of at least 1m, such as 30m, 72h or 7d.`,
      });
    }
    const key = JSON.stringify([timer.in, timer.run]);
    if (seen.has(key)) {
      issues.push({
        code: "duplicate_timer",
        message: `${label} is declared more than once.`,
      });
    }
    seen.add(key);
  }
  return issues;
}

/**
 * the states a trigger fires from: a same-type transition fires in its `to`;
 * otherwise the declared `in`, or every state `run` may run from, which for a
 * signal is every state that is not final
 */
export function triggerStates(
  lifecycle: LifecycleDefinition,
  trigger: LifecycleTrigger,
): string[] {
  if ("transition" in trigger.on && trigger.on.transition.type === undefined) {
    return [trigger.on.transition.to];
  }
  if (trigger.in !== undefined) return [...trigger.in];
  const finals = new Set(lifecycle.final);
  if (trigger.signal !== undefined) {
    return lifecycle.states.filter((state) => !finals.has(state));
  }
  const transition = transitionFor(lifecycle, trigger.run);
  if (transition === undefined) return [];
  return lifecycle.states.filter((state) =>
    fromHolds(transition, state, finals)
  );
}

function describeTrigger(trigger: LifecycleTrigger): string {
  const action = trigger.signal === undefined
    ? `running "${trigger.run}"`
    : `signalling "${trigger.signal.workflow}"`;
  if ("schedule" in trigger.on) {
    return `Trigger on schedule "${trigger.on.schedule}" ${action}`;
  }
  const { type, to } = trigger.on.transition;
  return type === undefined
    ? `Trigger on reaching "${to}" ${action}`
    : `Trigger on ${type} reaching "${to}" ${action}`;
}

/** a target is one ${{ }} expression whose CEL parses; it is never evaluated */
function isTargetExpression(target: string): boolean {
  const span = matchSingleExpression(target.trim(), { exact: true });
  return span !== null && parsesAsCel(span.inner.trim());
}

function normalizedTypeName(type: string): string {
  try {
    return ModelType.create(type).normalized;
  } catch {
    return type;
  }
}

/**
 * a transition trigger whose `type` is one this lifecycle applies to: another
 * behavior of that type reaching `to` runs `run` on the targets, so its loops
 * are visible here too
 */
function isOwnTypeTrigger(
  trigger: LifecycleTrigger,
  ownTypes: ReadonlySet<string>,
): boolean {
  return "transition" in trigger.on &&
    trigger.on.transition.type !== undefined &&
    ownTypes.has(normalizedTypeName(trigger.on.transition.type));
}

// fields in a fixed order and in sorted, so two triggers that fire alike match;
// claims are keyed by a hash of this, so a run trigger's key must never change
export function triggerKey(trigger: LifecycleTrigger): string {
  const on = eventParts(trigger);
  const states = trigger.in === undefined
    ? null
    : [...new Set(trigger.in)].sort();
  if (trigger.signal === undefined) {
    return JSON.stringify([...on, states, trigger.run]);
  }
  // without the payload, so editing it does not signal an old event again
  const { workflow, key, scope } = trigger.signal;
  return JSON.stringify([
    ...on,
    states,
    null,
    [workflow, key, scope ?? null],
  ]);
}

/** the event a trigger fires on, whatever it then does */
export function triggerEventKey(trigger: LifecycleTrigger): string {
  return JSON.stringify(eventParts(trigger));
}

/**
 * its place among the signal triggers on the same event, 0 for the first: an
 * edit to its action keeps it, so the event is not signalled again
 */
export function signalTriggerPosition(
  lifecycle: Pick<LifecycleDefinition, "triggers">,
  trigger: LifecycleTrigger,
): number {
  const event = triggerEventKey(trigger);
  const alike = (lifecycle.triggers ?? []).filter((t) =>
    t.signal !== undefined && triggerEventKey(t) === event
  );
  return Math.max(0, alike.indexOf(trigger));
}

function eventParts({ on }: LifecycleTrigger): (string | null)[] {
  return "schedule" in on ? [on.schedule, null, null, null] : [
    null,
    on.transition.to,
    on.transition.type ?? null,
    on.transition.target ?? null,
  ];
}

function triggerIssues(
  lifecycle: LifecycleDefinition,
  states: ReadonlySet<string>,
  finals: ReadonlySet<string>,
  ownTypes: ReadonlySet<string>,
): LifecycleIssue[] {
  const issues: LifecycleIssue[] = [];
  const seen = new Set<string>();
  for (const trigger of lifecycle.triggers ?? []) {
    const label = describeTrigger(trigger);
    const invalid = trigger.signal === undefined
      ? []
      : signalIssues(trigger.signal);
    for (const { code, message } of invalid) {
      issues.push({ code, message: `${label}: ${message}` });
    }
    // undefined for a signal, which skips the checks on the method
    const transition = trigger.run === undefined
      ? undefined
      : transitionFor(lifecycle, trigger.run);
    if (trigger.run !== undefined && transition === undefined) {
      issues.push({
        code: "trigger_method_unknown",
        message: `${label}: "${trigger.run}" is not a transition.`,
      });
    }
    const sameType = "transition" in trigger.on &&
      trigger.on.transition.type === undefined;
    if ("schedule" in trigger.on) {
      if (!isValidCronExpression(trigger.on.schedule)) {
        issues.push({
          code: "trigger_schedule_invalid",
          message:
            `${label}: "${trigger.on.schedule}" is not a valid cron expression.`,
        });
      }
    } else if (sameType) {
      const { to, target } = trigger.on.transition;
      if (!states.has(to)) {
        issues.push({
          code: "trigger_state_unknown",
          message: `${label}: "${to}" is not in states.`,
        });
      }
      if (trigger.in !== undefined) {
        issues.push({
          code: "trigger_in_unexpected",
          message:
            `${label}: it fires in "${to}", so it takes no in; remove in.`,
        });
      }
      if (target !== undefined) {
        issues.push({
          code: "trigger_target_unexpected",
          message:
            `${label}: target names definitions of another type; remove it, or add the type it applies to.`,
        });
      }
      if (transition !== undefined) {
        if (states.has(to) && !fromHolds(transition, to, finals)) {
          issues.push({
            code: "trigger_not_from_state",
            message: `${label}: "${trigger.run}" cannot run from "${to}".`,
          });
        }
        if (transition.to === undefined || transition.to === to) {
          issues.push({
            code: "trigger_keeps_state",
            message:
              `${label}: "${trigger.run}" must move out of "${to}", or every run would fire it again.`,
          });
        } else if (limitKeepsState(transition, to)) {
          issues.push({
            code: "trigger_keeps_state",
            message:
              `${label}: once its limit is used up, "${trigger.run}" moves to "${to}", so every run would fire it again; give the limit another then.`,
          });
        }
      }
    } else if (trigger.signal !== undefined) {
      issues.push({
        code: "trigger_signal_cross_type",
        message:
          `${label}: a signal trigger fires on its own behavior's transition; declare it in the lifecycle of ${trigger.on.transition.type}, with no type in its on.transition.`,
      });
    } else {
      const { target } = trigger.on.transition;
      if (target === undefined) {
        issues.push({
          code: "trigger_target_missing",
          message:
            `${label}: a trigger on another type needs a target naming the definitions it applies to.`,
        });
      } else if (!isTargetExpression(target)) {
        issues.push({
          code: "trigger_target_invalid",
          message:
            `${label}: target "${target}" must be one \${{ }} expression.`,
        });
      }
      if (isOwnTypeTrigger(trigger, ownTypes)) {
        const { to } = trigger.on.transition;
        if (!states.has(to)) {
          issues.push({
            code: "trigger_state_unknown",
            message: `${label}: "${to}" is not in states.`,
          });
        }
        if (transition?.to === to) {
          issues.push({
            code: "trigger_keeps_state",
            message:
              `${label}: "${trigger.run}" moves its targets into "${to}", so each run would fire it again.`,
          });
        } else if (
          transition !== undefined && limitKeepsState(transition, to) &&
          triggerStates(lifecycle, trigger).includes(to)
        ) {
          issues.push({
            code: "trigger_keeps_state",
            message:
              `${label}: once its limit is used up, "${trigger.run}" moves its targets into "${to}", so each run would fire it again; give the limit another then.`,
          });
        }
      }
    }
    if (!sameType && trigger.in !== undefined) {
      for (const state of trigger.in) {
        if (!states.has(state)) {
          issues.push({
            code: "trigger_state_unknown",
            message: `${label}: "${state}" is not in states.`,
          });
        } else if (
          transition !== undefined && !fromHolds(transition, state, finals)
        ) {
          issues.push({
            code: "trigger_not_from_state",
            message: `${label}: "${trigger.run}" cannot run from "${state}".`,
          });
        }
      }
    }
    if (invalid.length > 0) continue;
    const key = triggerKey(trigger);
    if (seen.has(key)) {
      issues.push({
        code: "duplicate_trigger",
        message: trigger.signal === undefined
          ? `${label} is declared more than once.`
          : `${label} is declared more than once with the same key and scope (payloads are not compared).`,
      });
    }
    seen.add(key);
  }
  const cycle = sameTypeTriggerCycle(lifecycle, ownTypes);
  if (cycle !== undefined) {
    issues.push({
      code: "trigger_cycle",
      message: `Triggers on reaching a state form a cycle${
        describeCycle(lifecycle, cycle)
      }; each run would fire the next.`,
    });
  }
  return issues;
}

function describeCycle(
  lifecycle: LifecycleDefinition,
  cycle: readonly string[],
): string {
  const visited = new Set(cycle);
  if (visited.size === cycle.length - 1) {
    return `: ${cycle.map((state) => `"${state}"`).join(" → ")}`;
  }
  const states = lifecycle.states.filter((state) => visited.has(state));
  return ` through ${states.map((state) => `"${state}"`).join(", ")}`;
}

interface TriggerMove {
  from: string;
  method: string;
  transition: LifecycleTransition;
  /** set for a trigger naming its own type: it runs on other definitions, whose counts are unknown */
  typed: boolean;
  /** a typed trigger may name the item that fired it, when its method can run there */
  onSelf: boolean;
}

function sameTypeTriggerCycle(
  lifecycle: LifecycleDefinition,
  ownTypes: ReadonlySet<string>,
): string[] | undefined {
  const moves: TriggerMove[] = [];
  for (const trigger of lifecycle.triggers ?? []) {
    if (!("transition" in trigger.on) || trigger.run === undefined) continue;
    const { to: from, type } = trigger.on.transition;
    if (type !== undefined && !isOwnTypeTrigger(trigger, ownTypes)) continue;
    const transition = transitionFor(lifecycle, trigger.run);
    if (transition === undefined) continue;
    const typed = type !== undefined;
    const onSelf = triggerStates(lifecycle, trigger).includes(from);
    moves.push({ from, method: trigger.run, transition, typed, onSelf });
  }
  moves.sort((a, b) => a.from < b.from ? -1 : a.from > b.from ? 1 : 0);
  return unlimitedTriggerCycle(moves) ??
    limitedTriggerCycle(lifecycle, moves.filter((move) => move.onSelf));
}

// a loop no limit can end: every step is unlimited, or one runs on other definitions
function unlimitedTriggerCycle(
  moves: readonly TriggerMove[],
): string[] | undefined {
  const edges = moves.flatMap(({ from, transition, typed }) =>
    transition.to === undefined || transition.to === from ? [] : [{
      from,
      to: transition.to,
      typed,
      endless: typed || transition.limit === undefined,
    }]
  );
  const endless = edges.filter((edge) => edge.endless);
  for (const edge of endless) {
    const back = pathBetween(edge.typed ? edges : endless, edge.to, edge.from);
    if (back !== undefined) return [edge.from, ...back];
  }
  return undefined;
}

function pathBetween(
  edges: readonly { from: string; to: string }[],
  start: string,
  goal: string,
): string[] | undefined {
  const paths = [[start]];
  const seen = new Set([start]);
  for (const path of paths) {
    const at = path[path.length - 1];
    if (at === goal) return path;
    for (const { from, to } of edges) {
      if (from !== at || seen.has(to)) continue;
      seen.add(to);
      paths.push([...path, to]);
    }
  }
  return undefined;
}

// times has no upper bound; a loop longer than this is left to the chain limits
const MAX_STEPS_PER_START = 1_000;
const MAX_TRIGGER_WALK_STEPS = 10_000;

interface TriggerWalkPoint {
  state: string;
  counts?: Readonly<Record<string, number>>;
}

// a loop is the same state with the same counts; a move that keeps the state is trigger_keeps_state
function limitedTriggerCycle(
  lifecycle: LifecycleDefinition,
  moves: readonly TriggerMove[],
): string[] | undefined {
  const edges = moves.flatMap((move) =>
    leavesTo(move.transition)
      .filter((to) => to !== move.from)
      .map((to) => ({ from: move.from, to, move }))
  );
  const looping = new Set(
    edges.filter(({ from, to }) => pathBetween(edges, to, from) !== undefined)
      .map(({ move }) => move),
  );
  const limited = new Map(
    [...looping].flatMap(({ method, transition }) =>
      transition.limit === undefined ? [] : [[method, transition] as const]
    ),
  );
  if (limited.size === 0) return undefined;

  const movesFrom = ({ state, counts }: TriggerWalkPoint): TriggerWalkPoint[] =>
    [...looping].flatMap(({ from, method, transition }) => {
      if (from !== state) return [];
      const to = targetOf(transition, method, counts);
      if (to === undefined || to === state) return [];
      const usedUp = limitUsedUp(transition, method, counts);
      return [{
        state: to,
        counts: nextLifecycleCounts(lifecycle, counts, method, to, usedUp),
      }];
    });
  const keyOf = ({ state, counts }: TriggerWalkPoint): string =>
    JSON.stringify([
      state,
      [...limited.keys()].map((method) =>
        counts !== undefined && Object.hasOwn(counts, method)
          ? counts[method]
          : 0
      ),
    ]);

  const done = new Set<string>();
  const states = [...new Set([...looping].map(({ from }) => from))];
  let steps = 0;
  for (const start of triggerWalkStarts(states, limited)) {
    if (++steps > MAX_TRIGGER_WALK_STEPS) return undefined;
    const startKey = keyOf(start);
    if (done.has(startKey)) continue;
    const path = [{
      key: startKey,
      state: start.state,
      next: movesFrom(start),
    }];
    const depths = new Map([[startKey, 0]]);
    const lastStep = steps + MAX_STEPS_PER_START;
    while (path.length > 0 && steps < lastStep) {
      const at = path[path.length - 1];
      const move = at.next.shift();
      if (move === undefined) {
        path.pop();
        depths.delete(at.key);
        done.add(at.key);
        continue;
      }
      const key = keyOf(move);
      const seenAt = depths.get(key);
      if (seenAt !== undefined) {
        return [...path.slice(seenAt).map((p) => p.state), move.state];
      }
      if (done.has(key)) continue;
      steps++;
      depths.set(key, path.length);
      path.push({ key, state: move.state, next: movesFrom(move) });
    }
  }
  return undefined;
}

// every limit used up goes first, so a loop through then is found however large times is
function* triggerWalkStarts(
  states: readonly string[],
  limited: ReadonlyMap<string, LifecycleTransition>,
): Generator<TriggerWalkPoint> {
  const methods = [...limited];
  for (let mix = 0; mix < 2 ** methods.length; mix++) {
    for (const state of states) {
      const usedUp = methods.filter(([, { limit }], i) =>
        Math.floor(mix / 2 ** i) % 2 === 0 && !limit?.resetOn?.includes(state)
      );
      yield {
        state,
        counts: Object.fromEntries(
          usedUp.map(([method, { limit }]) => [method, limit!.times]),
        ),
      };
    }
  }
}

/** entering a resetOn state clears the count, so then is never taken from one */
function limitKeepsState(
  transition: LifecycleTransition,
  state: string,
): boolean {
  const limit = transition.limit;
  return limit !== undefined && limit.then === state &&
    !limit.resetOn?.includes(state);
}

/** where a transition can move the item: its to, and its limit's then */
function leavesTo(transition: LifecycleTransition): string[] {
  return [
    ...(transition.to === undefined ? [] : [transition.to]),
    ...(transition.limit === undefined ? [] : [transition.limit.then]),
  ];
}

/** a limit's then counts only when the method can run from a state that keeps its count */
export function enteredStates(lifecycle: LifecycleDefinition): Set<string> {
  const finals = new Set(lifecycle.final);
  const entered = new Set<string>();
  for (const transition of Object.values(lifecycle.transitions)) {
    const { to, limit } = transition;
    if (to !== undefined) entered.add(to);
    if (limit === undefined) continue;
    const canUseUp = lifecycle.states.some((state) =>
      fromHolds(transition, state, finals) && !limit.resetOn?.includes(state)
    );
    if (canUseUp) entered.add(limit.then);
  }
  return entered;
}

function limitIssues(
  lifecycle: LifecycleDefinition,
  states: ReadonlySet<string>,
): LifecycleIssue[] {
  const issues: LifecycleIssue[] = [];
  for (const [method, transition] of Object.entries(lifecycle.transitions)) {
    const limit = transition.limit;
    if (limit === undefined) continue;
    if (transition.to === undefined) {
      issues.push({
        code: "limit_needs_to",
        message:
          `Method "${method}" has a limit but no to: a limit counts moves to a state.`,
      });
    }
    if (!states.has(limit.then)) {
      issues.push({
        code: "limit_then_unknown",
        message:
          `Method "${method}"'s limit moves to "${limit.then}", which is not in states.`,
      });
    }
    if (limit.then === transition.to) {
      issues.push({
        code: "limit_then_is_to",
        message:
          `Method "${method}"'s limit then is its own to "${limit.then}", so the limit changes nothing.`,
      });
    }
    for (const state of limit.resetOn ?? []) {
      if (state === transition.to) {
        issues.push({
          code: "limit_reset_is_to",
          message:
            `Method "${method}"'s limit resets on its own to "${state}", so the count would reset on every run.`,
        });
      } else if (!states.has(state)) {
        issues.push({
          code: "limit_reset_unknown",
          message:
            `Method "${method}"'s limit resets on "${state}", which is not in states.`,
        });
      }
    }
  }
  return issues;
}

/**
 * the default for an omitted final: with "*" read as every state, a state
 * left out here always has a way out, so the default never meets no_way_out
 */
export function statesWithNoWayOut(
  states: readonly string[],
  transitions: Readonly<Record<string, LifecycleTransition>>,
): string[] {
  const none = new Set<string>();
  return states.filter((state) =>
    !Object.values(transitions).some((t) =>
      leavesTo(t).some((to) => to !== state) && fromHolds(t, state, none)
    )
  );
}

/** returns every issue found; an empty list means the lifecycle is valid */
export function validateLifecycle(
  lifecycle: LifecycleDefinition,
  options: {
    /** the types the lifecycle applies to, so a trigger on one is checked for loops */
    ownTypes?: readonly string[];
  } = {},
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

  for (const issue of limitIssues(lifecycle, states)) issues.push(issue);
  for (const [method, transition] of Object.entries(lifecycle.transitions)) {
    if (transition.requires === undefined) continue;
    for (const issue of requiresIssues(method, transition.requires)) {
      issues.push(issue);
    }
  }

  // a transition that keeps the state does not count as a way out
  for (const state of states) {
    if (finals.has(state)) continue;
    const leaves = Object.values(lifecycle.transitions).some((t) =>
      leavesTo(t).some((to) => to !== state) && fromHolds(t, state, finals)
    );
    if (!leaves) {
      issues.push({
        code: "no_way_out",
        message: `State "${state}" is not final but no method moves out of it.`,
      });
    }
  }

  if (lifecycle.timers !== undefined) {
    for (const issue of timerIssues(lifecycle, states, finals)) {
      issues.push(issue);
    }
  }

  if (lifecycle.triggers !== undefined) {
    const ownTypes = new Set(
      (options.ownTypes ?? []).map((type) => normalizedTypeName(type)),
    );
    for (const issue of triggerIssues(lifecycle, states, finals, ownTypes)) {
      issues.push(issue);
    }
  }

  return issues;
}

export interface LifecycleSource {
  type: ModelType;
  lifecycle?: LifecycleDefinition;
}

/** which definitions of its types an attached lifecycle applies to */
export interface LifecycleSelect {
  name?: string;
  tags?: Readonly<Record<string, string>>;
}

export const LifecycleSelectSchema = z.object({
  name: z.string().min(1).optional(),
  tags: z.record(z.string(), z.string()).optional(),
});

/** the definition a lifecycle is resolved for */
export interface LifecycleSubjectDefinition {
  name: string;
  tags: Readonly<Record<string, string>>;
}

// the grant pattern rules (resourceSelectorMatches): exact, *, or a trailing *
// prefix; a test pins the two together, since domain/models cannot import them
function namePatternMatches(pattern: string, name: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) return name.startsWith(pattern.slice(0, -1));
  return pattern === name;
}

/** both parts must match when both are given; no select matches everything */
export function lifecycleSelectMatches(
  select: LifecycleSelect | undefined,
  definition: LifecycleSubjectDefinition,
): boolean {
  if (select === undefined) return true;
  if (
    select.name !== undefined &&
    !namePatternMatches(select.name, definition.name)
  ) {
    return false;
  }
  for (const [key, value] of Object.entries(select.tags ?? {})) {
    if (
      !Object.hasOwn(definition.tags, key) || definition.tags[key] !== value
    ) {
      return false;
    }
  }
  return true;
}

export interface ResolvedLifecycle {
  lifecycle: LifecycleDefinition;
  owner: string;
  /** an attached lifecycle's select, absent when it applies to every definition */
  select?: LifecycleSelect;
}

/** an attached lifecycle that cannot be used: the type's mutating methods are refused */
export interface InvalidLifecycle {
  invalid: string;
  /** the attaching extensions, sorted */
  owners: string[];
}

export function isInvalidLifecycle(
  resolution: ResolvedLifecycle | InvalidLifecycle,
): resolution is InvalidLifecycle {
  return "invalid" in resolution;
}

/**
 * in memory only; undefined for a type without a lifecycle. A type's own
 * lifecycle wins; an attached one applies only when exactly one extension
 * attaches it and it loaded valid, and every other attachment is invalid
 */
export function resolveLifecycle(
  source: LifecycleSource,
  definition?: LifecycleSubjectDefinition,
): ResolvedLifecycle | InvalidLifecycle | undefined {
  if (source.lifecycle !== undefined) {
    return { lifecycle: source.lifecycle, owner: source.type.normalized };
  }
  const { expected, applied } = modelRegistry.lifecycleAttachmentsOf(
    source.type,
  );
  const attachers = new Map<string, string>();
  for (const [sourcePath, attacher] of expected) {
    attachers.set(sourcePath, attacher.owner);
  }
  for (const [sourcePath, attachment] of applied) {
    // the catalog guessed from a key that was not a lifecycle
    if (attachment.lifecycle === undefined && !attachment.refusal) {
      attachers.delete(sourcePath);
      continue;
    }
    // without a definition, as for a type-level question, every select counts
    if (
      definition !== undefined &&
      !lifecycleSelectMatches(attachment.select, definition)
    ) {
      attachers.delete(sourcePath);
      continue;
    }
    attachers.set(sourcePath, attachment.owner);
  }
  if (attachers.size === 0) return undefined;
  const owners = [...new Set(attachers.values())].sort();
  const type = source.type.normalized;
  if (attachers.size > 1) {
    const subject = definition === undefined
      ? `Behavior type "${type}" has`
      : `"${definition.name}" (a ${type} behavior) is selected by`;
    return {
      invalid: `${subject} lifecycles attached by more than one extension ` +
        `(${owners.join(", ")}); remove all but one, or narrow their select.`,
      owners,
    };
  }
  const [[sourcePath, owner]] = [...attachers];
  const attachment = applied.get(sourcePath);
  if (attachment === undefined) {
    return {
      invalid: `Extension "${owner}" attaches a lifecycle to behavior type ` +
        `"${type}" but failed to load, so its lifecycle could not be checked.`,
      owners,
    };
  }
  if (attachment.refusal !== undefined || !attachment.lifecycle) {
    return { invalid: attachment.refusal ?? "", owners };
  }
  return {
    lifecycle: attachment.lifecycle,
    owner: attachment.owner,
    ...(attachment.select === undefined ? {} : { select: attachment.select }),
  };
}

/** each attached lifecycle that selects some definitions of the type, and how */
export function attachedLifecycleSelects(
  type: ModelType,
): Array<{ owner: string; select: LifecycleSelect }> {
  const { applied } = modelRegistry.lifecycleAttachmentsOf(type);
  return [...applied.values()]
    .filter((a) => a.lifecycle !== undefined && a.select !== undefined)
    .map((a) => ({ owner: a.owner, select: a.select! }))
    .sort((x, y) => x.owner < y.owner ? -1 : x.owner > y.owner ? 1 : 0);
}

/** a select as a person writes it: name prod-*, tag env=prod */
export function describeLifecycleSelect(select: LifecycleSelect): string {
  const parts = [
    ...(select.name === undefined ? [] : [`name ${select.name}`]),
    ...Object.entries(select.tags ?? {}).map(([k, v]) => `tag ${k}=${v}`),
  ];
  return parts.length > 0 ? parts.join(", ") : "any definition";
}

/** a reason set before a further sentence, so one that ends in a period is not given a second */
export function reasonClause(reason: string): string {
  return reason.replace(/\.+$/, "");
}

export function invalidLifecycleRefusal(
  invalid: InvalidLifecycle,
  subject: RefusalSubject,
): UserError {
  return new UserError(
    `Method "${subject.method}" on "${subject.behavior}" is refused: ` +
      invalid.invalid,
    LIFECYCLE_ERROR_CODES.lifecycleInvalid,
  );
}

export interface AllowedMethod {
  method: string;
  to?: string;
  requires?: true;
}

function limitUsedUp(
  transition: LifecycleTransition,
  method: string,
  counts: Readonly<Record<string, number>> | undefined,
): boolean {
  if (transition.limit === undefined || counts === undefined) return false;
  return Object.hasOwn(counts, method) &&
    counts[method] >= transition.limit.times;
}

/** where running the method moves the item now: then once its limit is used up */
function targetOf(
  transition: LifecycleTransition,
  method: string,
  counts: Readonly<Record<string, number>> | undefined,
): string | undefined {
  return limitUsedUp(transition, method, counts)
    ? transition.limit!.then
    : transition.to;
}

export function allowedMethodsFrom(
  lifecycle: LifecycleDefinition,
  state: string,
  counts?: Readonly<Record<string, number>>,
): AllowedMethod[] {
  const finals = new Set(lifecycle.final);
  return Object.entries(lifecycle.transitions)
    .filter(([, t]) => fromHolds(t, state, finals))
    .map(([method, t]) => {
      const to = targetOf(t, method, counts);
      return {
        method,
        ...(to === undefined ? {} : { to }),
        ...(t.requires === undefined ? {} : { requires: true as const }),
      };
    });
}

/**
 * the counts the next record carries: a method whose resetOn holds the new
 * state starts again, and a limited method that reached its to adds one
 */
export function nextLifecycleCounts(
  lifecycle: LifecycleDefinition,
  previous: Readonly<Record<string, number>> | undefined,
  method: string,
  state: string,
  limited: boolean,
): Record<string, number> | undefined {
  const counts: Record<string, number> = {};
  for (const [name, transition] of Object.entries(lifecycle.transitions)) {
    const limit = transition.limit;
    if (limit === undefined) continue;
    if (limit.resetOn?.includes(state)) continue;
    const before = previous !== undefined && Object.hasOwn(previous, name)
      ? previous[name]
      : 0;
    const moved = name === method && !limited && state === transition.to;
    const count = before + (moved ? 1 : 0);
    if (count > 0) counts[name] = count;
  }
  return Object.keys(counts).length > 0 ? counts : undefined;
}

export interface GateInput {
  resolved: ResolvedLifecycle;
  record: LifecycleRecord | undefined;
  /** adopt's state for a behavior with no record */
  adopted?: string;
  method: string;
  kind: MethodKind | undefined;
}

export type GateDecision =
  | { outcome: "allowed"; from?: string; to?: string; limited?: true }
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

  const state = record?.state ?? input.adopted ?? lifecycle.initial;
  const transition = transitionFor(lifecycle, input.method);
  if (
    transition === undefined ||
    !fromHolds(transition, state, new Set(lifecycle.final))
  ) {
    return {
      outcome: "wrong_state",
      state,
      allowedMethods: allowedMethodsFrom(lifecycle, state, record?.counts),
    };
  }
  if (limitUsedUp(transition, input.method, record?.counts)) {
    return {
      outcome: "allowed",
      from: state,
      to: transition.limit!.then,
      limited: true,
    };
  }
  return transition.to === undefined
    ? { outcome: "allowed", from: state }
    : { outcome: "allowed", from: state, to: transition.to };
}

export interface RefusalSubject {
  behavior: string;
  method: string;
}

function describeAllowed(allowed: AllowedMethod[]): string {
  if (allowed.length === 0) return "No method runs from this state.";
  const names = allowed.map((a) =>
    a.to === undefined ? a.method : `${a.method} (to "${a.to}")`
  );
  return `Methods allowed from it: ${names.join(", ")}.`;
}

/** undefined when the decision allows the run */
export function lifecycleRefusal(
  decision: GateDecision,
  subject: RefusalSubject,
): UserError | undefined {
  switch (decision.outcome) {
    case "allowed":
      return undefined;
    case "wrong_state":
      return new UserError(
        `Method "${subject.method}" cannot run on "${subject.behavior}" ` +
          `in state "${decision.state}". ${
            describeAllowed(decision.allowedMethods)
          }`,
        LIFECYCLE_ERROR_CODES.wrongState,
      );
    case "lifecycle_changed":
      return new UserError(
        decision.reason === "state_missing"
          ? `"${subject.behavior}" is recorded in state "${decision.state}", ` +
            `which its lifecycle no longer has.`
          : `"${subject.behavior}" was recorded by the lifecycle of ` +
            `"${decision.recordedOwner}", but the lifecycle of ` +
            `"${decision.resolvedOwner}" applies now.`,
        LIFECYCLE_ERROR_CODES.lifecycleChanged,
      );
  }
}

/** a stored record that does not parse is refused like a changed lifecycle */
export function unreadableRecordRefusal(
  subject: RefusalSubject,
  unreadable: string = LIFECYCLE_RECORD_NAME,
): UserError {
  return new UserError(
    `"${subject.behavior}" has a ${unreadable} record swamp cannot read, so ` +
      `method "${subject.method}" is refused. Set its state with: ` +
      lifecycleSetCommand(subject.behavior),
    LIFECYCLE_ERROR_CODES.lifecycleChanged,
  );
}

export function lostTransitionRefusal(
  subject: RefusalSubject,
  intent: LifecycleIntent,
): UserError {
  return new UserError(
    `"${subject.behavior}" has a lost transition: method "${intent.method}" ` +
      `started at ${intent.startedAt} to move it from "${intent.from}" to ` +
      `"${intent.to}", but its transition was never recorded. Method ` +
      `"${subject.method}" is refused so that work is not run again. Set the ` +
      `state the behavior is really in with: ` +
      lifecycleSetCommand(subject.behavior),
    LIFECYCLE_ERROR_CODES.transitionLost,
  );
}

export function remoteTransitionRefusal(subject: RefusalSubject): UserError {
  return new UserError(
    `Method "${subject.method}" on "${subject.behavior}" moves its lifecycle ` +
      `state and cannot run with remote placement yet: a lost transition ` +
      `could not be detected for a remote step. Run it without placement.`,
    LIFECYCLE_ERROR_CODES.remoteUnsupported,
  );
}

/** a condition that is false or fails refuses the run before its body */
export function requiresRefusal(
  outcome: Exclude<RequiresOutcome, { kind: "met" }>,
  subject: RefusalSubject,
): UserError {
  return new UserError(
    `Method "${subject.method}" on "${subject.behavior}" is refused: ` +
      outcome.message,
    outcome.kind === "not_met"
      ? LIFECYCLE_ERROR_CODES.requiresNotMet
      : LIFECYCLE_ERROR_CODES.requiresFailed,
  );
}

export interface LifecycleViewMethod {
  method: string;
  /** empty when the method keeps the state */
  to: string[];
  /** the transition has a condition the gate checks; it is not evaluated here */
  requires?: true;
}

/** reading takes no lock, so this is a run in progress or a lost transition */
export interface PendingTransitionView {
  method: string;
  from: string;
  to: string;
  startedAt: string;
  note: string;
}

export interface LifecycleViewTimer {
  in: string;
  after: string;
  run: string;
  maxLate?: string;
  /** a timer arms only from a record in its state: a behavior with none has no time to measure from */
  armed: boolean;
  dueAt?: string;
}

export interface LifecycleViewLimit {
  method: string;
  times: number;
  used: number;
  then: string;
  resetOn?: string[];
}

export interface LifecycleView {
  /** null when the record cannot be read or adopt fails; error then says so */
  state: string | null;
  /** set when the behavior has no record and adopt gave the state */
  adopted?: true;
  /** null before the first record: a definition records no creation time */
  since: string | null;
  isFinal: boolean;
  allowedMethods: LifecycleViewMethod[];
  pendingTransition?: PendingTransitionView;
  error?: string;
  /** whose lifecycle applies: the type, or the attaching extension */
  owner?: string;
  /** the attached lifecycle's select, when it chooses definitions */
  select?: LifecycleSelect;
  /** absent when the lifecycle declares none */
  timers?: LifecycleViewTimer[];
  /** absent when no transition has a limit */
  limits?: LifecycleViewLimit[];
  /** only when asked for: get output is fed back to edit */
  graph?: LifecycleGraph;
}

/** an attached lifecycle that cannot be used is shown with why, never as none */
export function invalidLifecycleView(invalid: InvalidLifecycle): LifecycleView {
  return {
    state: null,
    since: null,
    isFinal: false,
    allowedMethods: [],
    error: invalid.invalid,
  };
}

/** a record that does not parse is shown as such, never as the initial state */
export function unreadableLifecycleView(
  behavior: string,
  unreadable: typeof LIFECYCLE_RECORD_NAME | typeof LIFECYCLE_INTENT_NAME,
): LifecycleView {
  return {
    state: null,
    since: null,
    isFinal: false,
    allowedMethods: [],
    error: `The ${unreadable} data of "${behavior}" cannot be read, so its ` +
      `state is unknown. Set it with: ${lifecycleSetCommand(behavior)}`,
  };
}

export type AdoptedView =
  | { kind: "adopted"; state: string }
  | { kind: "invalid"; reason: string };

export function lifecycleView(
  lifecycle: LifecycleDefinition,
  record: LifecycleRecord | undefined,
  intent: LifecycleIntent | undefined,
  typeMethods: readonly string[],
  behavior?: string,
  adopted?: AdoptedView,
): LifecycleView {
  if (record === undefined && adopted?.kind === "invalid") {
    return {
      state: null,
      since: null,
      isFinal: false,
      allowedMethods: [],
      error:
        `the state of "${behavior ?? "this behavior"}" cannot be adopted: ` +
        `${
          reasonClause(adopted.reason)
        }. Mutating methods are refused until adopt is ` +
        `fixed or the state is set with: ${lifecycleSetCommand(behavior)}`,
    };
  }
  const adoptedState = record === undefined && adopted?.kind === "adopted"
    ? adopted.state
    : undefined;
  const state = record?.state ?? adoptedState ?? lifecycle.initial;
  const present = new Set(typeMethods);
  const view: LifecycleView = {
    state,
    ...(adoptedState !== undefined ? { adopted: true as const } : {}),
    since: record?.transitionedAt ?? null,
    isFinal: lifecycle.final.includes(state),
    allowedMethods: allowedMethodsFrom(lifecycle, state, record?.counts)
      .filter((m) => present.has(m.method))
      .map((m) => ({
        method: m.method,
        to: m.to === undefined ? [] : [m.to],
        ...(m.requires ? { requires: true as const } : {}),
      })),
  };
  if (lifecycle.timers !== undefined && lifecycle.timers.length > 0) {
    const due = new Map(
      armedTimers(lifecycle, record).map((a) => [a.timer, a.dueAt]),
    );
    view.timers = lifecycle.timers.map((timer) => {
      const dueAt = due.get(timer);
      return {
        in: timer.in,
        after: timer.after,
        run: timer.run,
        ...(timer.maxLate === undefined ? {} : { maxLate: timer.maxLate }),
        armed: dueAt !== undefined,
        ...(dueAt === undefined ? {} : { dueAt: dueAt.toISOString() }),
      };
    });
  }
  const limits = Object.entries(lifecycle.transitions).flatMap((
    [method, transition],
  ) => {
    const limit = transition.limit;
    if (limit === undefined) return [];
    const counts = record?.counts;
    return [{
      method,
      times: limit.times,
      used: counts !== undefined && Object.hasOwn(counts, method)
        ? counts[method]
        : 0,
      then: limit.then,
      ...(limit.resetOn === undefined ? {} : { resetOn: [...limit.resetOn] }),
    }];
  });
  if (limits.length > 0) view.limits = limits;
  if (isUnrecordedIntent(intent, record)) {
    view.pendingTransition = {
      method: intent.method,
      from: intent.from,
      to: intent.to,
      startedAt: intent.startedAt,
      note: `A run may be in progress, or the transition was lost. If no run ` +
        `is in progress, set the real state with: ` +
        lifecycleSetCommand(behavior),
    };
  }
  return view;
}

export interface LifecycleGraphTransition {
  method: string;
  from: string[] | "*";
  to?: string;
  limit?: LifecycleTransitionLimit;
  requires?: LifecycleRequires;
}

/** a trigger as type describe shows it: `in` is where it actually fires */
export type LifecycleGraphTrigger =
  & {
    on: LifecycleTrigger["on"];
    in: string[];
  }
  & (
    | { run: string; signal?: undefined }
    | { signal: LifecycleSignal; run?: undefined }
  );

export interface LifecycleGraph {
  owner: string;
  select?: LifecycleSelect;
  states: string[];
  initial: string;
  final: string[];
  transitions: LifecycleGraphTransition[];
  /** mutating methods the type has that no transition names */
  methodsWithoutTransition: string[];
  /** transitions naming a method the type does not have */
  transitionsWithoutMethod: string[];
  /** absent when the lifecycle declares none */
  timers?: LifecycleTimer[];
  /** absent when the lifecycle declares none */
  triggers?: LifecycleGraphTrigger[];
}

export interface LifecycleGraphError {
  error: string;
  owners: string[];
  select?: LifecycleSelect;
}

export function lifecycleGraph(
  source: LifecycleSource,
  methods: Readonly<Record<string, { kind?: MethodKind }>>,
): LifecycleGraph | LifecycleGraphError | undefined {
  const resolved = resolveLifecycle(source);
  if (resolved === undefined) return undefined;
  if (isInvalidLifecycle(resolved)) {
    return { error: resolved.invalid, owners: resolved.owners };
  }
  return resolvedLifecycleGraph(resolved, methods);
}

/**
 * every lifecycle attached to a type, each with its select, when two or more
 * attach and one selects: they may apply to different definitions
 */
export function attachedLifecycleGraphs(
  source: LifecycleSource,
  methods: Readonly<Record<string, { kind?: MethodKind }>>,
): Array<LifecycleGraph | LifecycleGraphError> | undefined {
  if (source.lifecycle !== undefined) return undefined;
  const { expected, applied } = modelRegistry.lifecycleAttachmentsOf(
    source.type,
  );
  const sources = new Set([...expected.keys(), ...applied.keys()]);
  for (const [sourcePath, attachment] of applied) {
    if (attachment.lifecycle === undefined && !attachment.refusal) {
      sources.delete(sourcePath);
    }
  }
  const selecting = [...sources].some((s) =>
    applied.get(s)?.select !== undefined
  );
  if (sources.size < 2 || !selecting) return undefined;
  return [...sources].sort().map((sourcePath) => {
    const attachment = applied.get(sourcePath);
    const owner = attachment?.owner ?? expected.get(sourcePath)!.owner;
    const select = attachment?.select;
    const shown = select === undefined ? {} : { select };
    if (attachment === undefined) {
      return {
        error: `Extension "${owner}" failed to load, so its lifecycle could ` +
          `not be checked.`,
        owners: [owner],
      };
    }
    if (attachment.refusal !== undefined || !attachment.lifecycle) {
      return { error: attachment.refusal ?? "", owners: [owner], ...shown };
    }
    return resolvedLifecycleGraph(
      { lifecycle: attachment.lifecycle, owner, ...shown },
      methods,
    );
  });
}

export function resolvedLifecycleGraph(
  resolved: ResolvedLifecycle,
  methods: Readonly<Record<string, { kind?: MethodKind }>>,
): LifecycleGraph {
  const { lifecycle, owner } = resolved;
  const named = Object.keys(lifecycle.transitions);
  return {
    owner,
    ...(resolved.select === undefined ? {} : { select: resolved.select }),
    states: [...lifecycle.states],
    initial: lifecycle.initial,
    final: [...lifecycle.final],
    transitions: Object.entries(lifecycle.transitions).map(([method, t]) => ({
      method,
      from: t.from === "*" ? "*" : [...t.from],
      ...(t.to === undefined ? {} : { to: t.to }),
      ...(t.limit === undefined ? {} : { limit: t.limit }),
      ...(t.requires === undefined ? {} : { requires: t.requires }),
    })),
    methodsWithoutTransition: Object.entries(methods)
      .filter(([name, m]) =>
        isMutatingKind(inferMethodKind(name, m)) &&
        !Object.hasOwn(lifecycle.transitions, name)
      )
      .map(([name]) => name),
    transitionsWithoutMethod: named.filter((name) =>
      !Object.hasOwn(methods, name)
    ),
    ...(lifecycle.timers === undefined || lifecycle.timers.length === 0
      ? {}
      : { timers: lifecycle.timers.map((timer) => ({ ...timer })) }),
    ...(lifecycle.triggers === undefined || lifecycle.triggers.length === 0
      ? {}
      : {
        triggers: lifecycle.triggers.map((trigger) => {
          const event = {
            on: trigger.on,
            in: triggerStates(lifecycle, trigger),
          };
          return trigger.signal === undefined
            ? { ...event, run: trigger.run }
            : { ...event, signal: trigger.signal };
        }),
      }),
  };
}
