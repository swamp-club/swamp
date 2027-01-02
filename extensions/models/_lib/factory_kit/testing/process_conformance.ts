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

import { assert, assertEquals } from "@std/assert";
import { ITEM_HOUSEKEEPING } from "../lib/lifecycle.ts";

export interface ProcessTransition {
  from: "*" | readonly string[];
  to?: string;
  limit?: unknown;
  requires?: { when: string };
}

/** What a factory exports for its process: the lifecycle and one list. */
export interface Process {
  lifecycle: {
    states: readonly string[];
    final?: readonly string[];
    transitions: Readonly<Record<string, ProcessTransition>>;
    timers?: readonly {
      in: string;
      after: string;
      run: string;
      maxLate?: string;
    }[];
    triggers?: readonly {
      on: { schedule: string } | { transition: { to: string; type?: string } };
      signal?: unknown;
    }[];
  };
  /**
   * The states in which the factory itself is doing something, and so can get
   * stuck. Waiting for a person is one when the stage first does something that
   * can fail, such as sending the request.
   */
  workingStates: readonly string[];
  /**
   * States that send a signal and still are not working ones, as when a signal
   * only copies the state to a tracker.
   */
  nonWorkingStages?: readonly string[];
  /**
   * Says that nothing in this process starts by itself: a person, or the agent
   * they talk to, makes every move. It then has no working states, which are
   * an empty list, and no timer or trigger.
   */
  drivenBy?: "person";
  /** Says that approvals count here which `swamp serve` has not checked. */
  uncheckedApprovals?: true;
  /**
   * Transitions that go around an approval on purpose: for small changes that
   * need none, or to give an item up. Each goes where an approval leads, or to
   * a final state, since what comes after it is not looked at again.
   */
  withoutApproval?: readonly string[];
}

/** Where an item goes when a stage fails, for a person to look at. */
const NEEDS_ATTENTION = "needs_attention";

/** The item's own methods; every other one is a stage method of the factory. */
const ITEM_METHODS: readonly string[] = [...ITEM_HOUSEKEEPING, "open"];

const NOTE_READ = /self\.data\[\s*["'](note-[^"']*)["']\s*\]/g;
const NOTE_NAME = /^note-[a-z][a-z0-9]*(-[a-z0-9]+)*-[a-z][a-z0-9_]*$/;
const CREATED_AT = /\.\s*createdAt\b|\[\s*["']createdAt["']\s*\]/;
const HAS_ON_INDEX = /\bhas\(\s*self\s*\.\s*data\s*\[/;

/** Whether a condition that asks for fresh work misses a case that throws. */
function freshnessGap(when: string): string | undefined {
  if (!/\b(judgedAt|verifiedAt)\b/.test(when)) return;
  if (!/\blifecycle\.since\b/.test(when)) return;
  // One quote style, so a gate may read with one and guard with the other.
  const text = when.replaceAll(/\s+/g, "").replaceAll("'", '"');
  const note = String.raw`self\.data\["[^"]*"\]\.attributes`;
  for (const [read] of text.matchAll(new RegExp(`${note}\\.judgedAt`, "g"))) {
    if (!text.includes(`${read}!=null`)) return "judgedAt != null";
  }
  const verified = new RegExp(
    String
      .raw`(${note}\.summary\.verifiedAt)(?:\["([^"]*)"\]|\.(\w+))`,
    "g",
  );
  for (const [, map, quoted, plain] of text.matchAll(verified)) {
    const name = quoted ?? plain;
    if (!text.includes(`"${name}"in${map}`)) {
      return `"${name}" in ${map.split(".").at(-1)}`;
    }
  }
  if (!text.includes("lifecycle.since==null")) return "lifecycle.since == null";
}

/** Whether the condition compares this field of the note's summary with 0. */
function requiresZero(when: string, note: string, field: string): boolean {
  const name = note.replace(/[^a-z0-9_]/g, "\\$&");
  const read =
    `self\\.data\\[\\s*["']${name}["']\\s*\\]\\.attributes\\.summary\\.${field}`;
  return new RegExp(
    `${read}\\s*(==|<=)\\s*0(?![\\d.])|${read}\\s*<\\s*1(?![\\d.])`,
  )
    .test(when);
}

/** Whether the condition asks for some verifier's pass by its name. */
function requiresNamedPass(when: string, note: string): boolean {
  const text = when.replaceAll(/\s+/g, "").replaceAll("'", '"');
  const read = `self.data["${note}"].attributes.summary.verifiers`
    .replaceAll(/[^\w]/g, "\\$&");
  return new RegExp(`${read}(\\["[^"]+"\\]|\\.\\w+)=="pass"`).test(text);
}

/**
 * How a condition asks what a decision is not. `needs_person` is not "no"
 * either, so such a gate opens when nobody could decide.
 */
const NOT_AN_OUTCOME = (() => {
  const text = String.raw`(?:"[^"]*"|\w+)`;
  const read = String
    .raw`self\.data\["note-decision-[^"]*"\]\.attributes\.summary\.outcomes(?:\["[^"]*"\]|\.\w+)`;
  return new RegExp(
    `${read}!=|${text}!=${read}|!\\(*${read}|!\\(+${text}==${read}`,
  );
})();

/**
 * How a condition asks when a decision was made. It holds for its version
 * however old it is, so an item that was put back to work would be stuck.
 */
const FRESH_DECISION = (() => {
  const time = String
    .raw`self\.data\["note-decision-[^"]*"\]\.attributes\.(?:judgedAt|summary\.decidedAt(?:\["[^"]*"\]|\.\w+))`;
  const since = String.raw`lifecycle\.since`;
  const compared = String.raw`\)*[<>]=?\(*(?:timestamp\()?`;
  return new RegExp(`${time}${compared}${since}|${since}${compared}${time}`);
})();

/** Whether a condition requires that this field of the note is true. */
function requiresTrue(when: string, note: string, field: string): boolean {
  const read = `self.data["${note}"].attributes.${field}`
    .replaceAll(/[^\w]/g, "\\$&");
  return new RegExp(`(?<!!\\(*)${read}(?!==false|!=true)\\b`)
    .test(when.replaceAll(/\s+/g, "").replaceAll("'", '"'));
}

/**
 * What a condition requires, clause by clause, with one quote style and no
 * spaces. Undefined when something else could open it: an `||` or a `? :` outside
 * a clause.
 */
function clausesOf(condition: string): string[] | undefined {
  const text = condition.replaceAll(/\s+/g, "").replaceAll("'", '"')
    .replace(/^\$\{\{(.*)\}\}$/, "$1");
  const clauses: string[] = [];
  let [depth, start, isQuoted, isWrapped] = [0, 0, false, text.startsWith("(")];
  for (let at = 0; at < text.length; at++) {
    const one = text[at];
    if (one === '"') isQuoted = !isQuoted;
    if (isQuoted) continue;
    if ("([{".includes(one)) depth++;
    if (")]}".includes(one)) depth--;
    if (depth > 0) continue;
    if (at < text.length - 1) isWrapped = false;
    // `a.?b` only looks something up.
    if (text.startsWith("||", at) || one === "?" && text[at - 1] !== ".") {
      return undefined;
    }
    if (text.startsWith("&&", at)) {
      clauses.push(text.slice(start, at));
      start = ++at + 1;
    }
  }
  if (isWrapped) return clausesOf(text.slice(1, -1));
  clauses.push(text.slice(start));
  if (clauses.length === 1) return clauses;
  const inner = clauses.map((clause) =>
    clause.startsWith("(") ? clausesOf(clause) ?? [clause] : [clause]
  );
  return inner.flat();
}

/**
 * Refuses a comment, and text that is written in another way than "so". With
 * those nothing here can tell where a text ends, and an || could look like a
 * part of one.
 */
function assertPlainText(when: string, reader: string): void {
  assert(
    !/['\\]|"""/.test(when) &&
      !/\b[rb]{1,2}""|\/\//i.test(when.replaceAll(/"[^"]*"/g, '""')),
    `${reader}, so its condition must write every text in plain double quotes, without ', \\, """, a prefix such as r" or a // comment`,
  );
}

/** What a transition wants a kind's approval to be: `asked` is not rejected. */
type Wanted = "approved" | "rejected" | "asked";

/** The approvals a condition reads, each in the one form that is allowed. */
function approvalsIn(
  method: string,
  when: string,
  uncheckedApprovals?: true,
): Map<string, Wanted> {
  const wanted = new Map<string, Wanted>();
  const notes = new Set(
    [...when.matchAll(/note-approval-[a-z0-9_]+/g)].map(([note]) => note),
  );
  if (notes.size === 0) return wanted;
  assertPlainText(when, `approvals: "${method}" reads an approval`);
  const clauses = clausesOf(when);
  assert(
    clauses,
    `approvals: "${method}" has an || or a ? beside its approval, which could open it without; put that in brackets of its own`,
  );
  for (const note of notes) {
    const read = `self.data["${note}"]`;
    const summary = `${read}.attributes.summary`;
    const states: Record<string, Wanted> = {
      [`${summary}.state=="approved"`]: "approved",
      [`${summary}.state=="rejected"`]: "rejected",
      [`${summary}.statein["waiting","approved"]`]: "asked",
      [`${summary}.statein["approved","waiting"]`]: "asked",
    };
    const checked = [
      `!${summary}.unchecked`,
      `!(${summary}.unchecked)`,
      `${summary}.unchecked==false`,
    ];
    const present = [
      `${read}!=null`,
      `${read}.attributes.current`,
      `"summary"in${read}.attributes`,
    ];
    const own = clauses.filter((clause) =>
      new RegExp(`${note}(?![a-z0-9_])`).test(clause)
    );
    for (const clause of own) {
      assert(
        clause in states || checked.includes(clause) ||
          present.includes(clause),
        `approvals: "${method}" reads "${note}" in a form that cannot be checked: ${clause}. Write it as the approval README does`,
      );
    }
    for (const clause of present) {
      assert(
        own.includes(clause),
        `approvals: "${method}" reads "${note}" without ${clause}, so an answer about another version could count`,
      );
    }
    const said = own.filter((clause) => clause in states);
    assert(
      said.length === 1,
      `approvals: "${method}" must say once which state it wants "${note}" to have`,
    );
    const state = states[said[0]];
    assert(
      state !== "approved" || uncheckedApprovals ||
        own.some((clause) => checked.includes(clause)),
      `approvals: "${method}" takes "${note}" as approved without !summary.unchecked, so anybody at a computer could approve; set uncheckedApprovals if that is meant`,
    );
    wanted.set(note, state);
  }
  return wanted;
}

/**
 * The rules for waiting for people, and the states that only wait for them. In
 * such a state the item must never wait for an answer that no longer counts.
 *
 * What lies behind an approval must not be reached without it, by any path and
 * also not the end: a transition that gives an item up says so in
 * `withoutApproval`. A note whose name is put together, as in
 * `"note-approval-" + kind`, is not seen.
 */
function waitingForApproval({
  lifecycle: { states, transitions, final = [] },
  uncheckedApprovals,
  withoutApproval = [],
}: Process): string[] {
  const all = Object.entries(transitions).map(([method, one]) => ({
    ...{ method, to: one.to },
    from: one.from === "*"
      ? states.filter((state) => !final.includes(state))
      : one.from,
    isFromAll: one.from === "*",
    wants: approvalsIn(method, one.requires?.when ?? "", uncheckedApprovals),
  }));
  const led = all.filter(({ wants }) =>
    [...wants.values()].includes("approved")
  )
    .map(({ to }) => to);
  for (const method of withoutApproval) {
    const to = transitions[method]?.to;
    assert(
      to !== undefined,
      `approvals: "${method}" in withoutApproval is no transition`,
    );
    assert(
      final.includes(to) || led.includes(to),
      `approvals: "${method}" in withoutApproval goes to "${to}", which is neither final nor where an approval leads, so what comes after it could go around the approval too`,
    );
  }
  /** Every state there is a way to from these, by some of the transitions. */
  const reachable = (from: readonly string[], ways: typeof all) => {
    const reached = new Set(from);
    for (const state of reached) {
      for (const way of ways) {
        if (way.to !== undefined && way.from.includes(state)) {
          reached.add(way.to);
        }
      }
    }
    return reached;
  };
  const start = all.find(({ method }) => method === "open")?.from ?? [];
  const waiting = new Set<string>();
  const waitsFor = new Set<string>();
  for (const note of new Set(all.flatMap(({ wants }) => [...wants.keys()]))) {
    const gates = all.filter(({ wants }) => wants.get(note) === "approved");
    const others = all.filter((way) =>
      !gates.includes(way) && !withoutApproval.includes(way.method)
    );
    // Where an item can be without its approval.
    const free = reachable(start, others);
    for (const { method, isFromAll } of gates) {
      assert(
        !isFromAll,
        `approvals: "${method}" takes an approved item on from "*"; name the state that waits`,
      );
    }
    // Behind the gate: a state that is reached after it, and otherwise only by
    // ways without which the item would still come to wait for its approval.
    const behind = gates.flatMap(({ to }) => to ?? []);
    const isLoose = ({ from }: { from: readonly string[] }) =>
      from.some((state) => free.has(state));
    for (const to of new Set(others.flatMap(({ to }) => to ?? []))) {
      if (to === NEEDS_ATTENTION) continue;
      const loose = others.filter((way) => way.to === to && isLoose(way));
      const rest = others.filter((way) => !loose.includes(way));
      if (loose.length === 0 || !reachable(behind, rest).has(to)) continue;
      const without = reachable(start, rest);
      assert(
        without.has(to) ||
          !gates.some(({ from }) => from.some((state) => without.has(state))),
        `approvals: "${
          loose.map(({ method }) => method).join('" or "')
        }" enters "${to}" without the approval in "${note}", which an item otherwise has there; require it there too, or list it in withoutApproval if that is meant`,
      );
    }
    // And the end, whatever way leads there.
    for (const to of reachable(behind, others)) {
      const last = others.find((way) => way.to === to && isLoose(way));
      assert(
        !final.includes(to) || !last,
        `approvals: an item can come to "${to}" by "${last?.method}" without ever having the approval in "${note}"; require it on every way there, or list the one that is meant in withoutApproval, as for giving an item up`,
      );
    }
    // Elsewhere a gate asks whether an approval it has still stands.
    // In needs_attention a person has the item, so it waits for no answer.
    const waits = gates.flatMap(({ from }) => from)
      .filter((state) => state !== NEEDS_ATTENTION && free.has(state));
    for (const state of waits) {
      waiting.add(state);
      waitsFor.add(`${note} ${state}`);
      for (const { method, to, wants } of all) {
        assert(
          to !== state || ["asked", "approved"].includes(wants.get(note) ?? ""),
          `approvals: "${method}" enters "${state}" without requiring that "${note}" is there and its state is in ["waiting", "approved"], so the item could wait for an answer that nobody was asked for`,
        );
      }
      assert(
        others.some(({ from, isFromAll, to, wants }) =>
          !isFromAll && from.includes(state) && to !== undefined &&
          to !== state && to !== NEEDS_ATTENTION && !wants.has(note) &&
          reachable([to], others).has(state)
        ),
        `approvals: "${state}" has no way back that needs no answer, for when the version must change`,
      );
    }
  }
  for (const { method, to, wants } of all) {
    for (const [note, state] of wants) {
      assert(
        state !== "asked" || waitsFor.has(`${note} ${to}`),
        `approvals: "${method}" goes on while "${note}" is still waiting, and "${to}" does not wait for it`,
      );
    }
  }
  const advance = transitions.advance?.from ?? [];
  for (const state of waiting) {
    assert(
      advance !== "*" && !advance.includes(state),
      `approvals: "advance" can run in "${state}", so the item could wait for an answer about a version it has left; take the state out of its from`,
    );
  }
  return [...waiting];
}

/**
 * Whether the condition can only hold when this value is true: it is one of the
 * parts that a plain chain of && joins.
 */
function demands(when: string, value: string): boolean {
  const text = when.replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, "$1")
    .replaceAll(/\s+/g, "")
    .replaceAll(/\["(attributes|current|summary|complete)"\]/g, ".$1");
  const parts = [""];
  let depth = 0;
  for (const [token] of text.matchAll(/"[^"]*"|&&|\|\||[^]/g)) {
    if (/^[([{]$/.test(token)) depth++;
    if (/^[)\]}]$/.test(token)) depth--;
    if (depth === 0 && (token === "||" || token === "?")) return false;
    if (depth === 0 && token === "&&") parts.push("");
    else parts[parts.length - 1] += token;
  }
  return parts.some((part) =>
    [value, `${value}==true`, `true==${value}`].includes(part) ||
    /^\(.*\)$/.test(part) && demands(part.slice(1, -1), value)
  );
}

/**
 * Runs `process@1` on a factory's process. `prefix` is the factory's own: stage
 * methods are `<prefix>_<transition>`, since two factories in one repository
 * cannot both add a method of the same name.
 *
 * Conditions are matched as text, so write them as the README does.
 */
export function assertProcessConformance(
  process: Process,
  prefix: string,
): void {
  const { states, transitions, final = [], timers = [], triggers = [] } =
    process.lifecycle;

  // approvals: an answer is about the item's version, and there is one to give.
  const waiting = waitingForApproval(process);

  // housekeeping: ledgers can write to the item in every state.
  for (const method of ITEM_HOUSEKEEPING) {
    const transition = transitions[method];
    assert(transition, `housekeeping: "${method}" is not declared`);
    assert(
      transition.from !== "*",
      `housekeeping: "${method}" from "*" leaves out the final states; use itemHousekeeping(states)`,
    );
    const missing = states.filter((s) =>
      !transition.from.includes(s) &&
      !(method === "advance" && waiting.includes(s))
    );
    assertEquals(missing, [], `housekeeping: "${method}" cannot run in`);
    assert(
      transition.to === undefined && transition.requires === undefined &&
        transition.limit === undefined,
      `housekeeping: "${method}" must not move the item or have a condition`,
    );
  }

  // open: the way in.
  assert(
    transitions.open?.to !== undefined,
    'open: the process has no "open" transition to its first state',
  );

  for (const [method, { requires, to }] of Object.entries(transitions)) {
    if (!ITEM_METHODS.includes(method)) {
      assert(
        method.startsWith(`${prefix}_`),
        `stage methods: "${method}" does not start with "${prefix}_"`,
      );
    }
    const when = requires?.when ?? "";
    assert(
      !HAS_ON_INDEX.test(when),
      `gates: "${method}" uses has() on self.data["..."], which always fails; test for the note with != null`,
    );
    assert(
      !CREATED_AT.test(when),
      `gates: "${method}" reads createdAt, which summary and repin move without anything being judged again; use judgedAt`,
    );
    assert(
      !NOT_AN_OUTCOME.test(
        when.replaceAll(/\s+/g, "").replaceAll("'", '"'),
      ),
      `gates: "${method}" asks what a decision is not, which needs_person also is not; name the outcome with ==`,
    );
    assert(
      !FRESH_DECISION.test(when.replaceAll(/\s+/g, "").replaceAll("'", '"')),
      `gates: "${method}" compares a decision with lifecycle.since, which stops an item that is put back to work; a decision holds for its version, so require current and the outcome, and start a new round to decide again`,
    );
    const gap = freshnessGap(when);
    assert(
      !gap,
      `gates: "${method}" compares with lifecycle.since without ${gap}`,
    );
    const notes = new Set([...when.matchAll(NOTE_READ)].map((m) => m[1]));
    for (const note of notes) {
      assert(
        NOTE_NAME.test(note),
        `gates: "${method}" reads "${note}", which is not note-<ledger>-<subject kind>`,
      );
      assert(
        !note.startsWith("note-decision-") || !/\boutcomes\b/.test(when) ||
          requiresTrue(when, note, "current"),
        `gates: "${method}" reads a decision in "${note}" without its current, so one about an earlier version would count`,
      );
      assert(
        !note.startsWith("note-plan-") || !/\bsummary\b/.test(when) ||
          requiresTrue(when, note, "current"),
        `gates: "${method}" reads a plan in "${note}" without its current, so an earlier version would count`,
      );
      if (note.startsWith("note-attestation-")) {
        assertPlainText(
          when,
          `gates: "${method}" reads an attestation in "${note}"`,
        );
      }
      // It is current too while it is written, and when something was missing.
      for (const field of ["current", "summary.complete"]) {
        assert(
          !note.startsWith("note-attestation-") || to === NEEDS_ATTENTION ||
            demands(when, `self.data["${note}"].attributes.${field}`),
          `gates: "${method}" reads an attestation in "${note}" and does not demand its ${field} in a plain "... && ${field} == true", so an earlier or unfinished one could count; only a way to ${NEEDS_ATTENTION} may do without`,
        );
      }
      if (
        !note.startsWith("note-findings-") ||
        !requiresZero(when, note, "blocking")
      ) continue;
      // An earlier stage names the checks it relies on: a pass by name says that
      // one reported and could run.
      if (requiresNamedPass(when, note)) continue;
      // Nothing blocks when no checker reported, or when one failed to run.
      for (const field of ["missingVerifiers", "errored"]) {
        assert(
          requiresZero(when, note, field),
          `gates: "${method}" takes "${note}" as clean without checking ${field} == 0, or a pass by a verifier's name`,
        );
      }
    }
  }

  // stalls: a failed or silent stage always ends up in front of a person.
  const stalled = `${prefix}_stalled`;
  const { workingStates, nonWorkingStages = [], drivenBy } = process;
  if (drivenBy === "person") {
    for (
      const [what, declared] of Object.entries({
        triggers,
        timers,
        workingStates,
        nonWorkingStages,
      })
    ) {
      assert(
        declared.length === 0,
        `stalls: drivenBy "person" says that nothing starts by itself, but ${what} is not empty; empty it, or leave drivenBy out`,
      );
    }
  }
  assert(
    workingStates.length > 0 || drivenBy === "person",
    'stalls: workingStates is empty, so nothing notices a stage that is stuck; if only a person moves the items, say drivenBy: "person"',
  );
  for (const state of nonWorkingStages) {
    assert(
      states.includes(state) && !workingStates.includes(state),
      `stalls: "${state}" in nonWorkingStages is not a state, or is a working one`,
    );
  }
  for (const { on, signal } of triggers) {
    if (!signal || !("transition" in on) || on.transition.type) continue;
    const { to } = on.transition;
    assert(
      workingStates.includes(to) || nonWorkingStages.includes(to),
      `stalls: entering "${to}" signals a stage, so list it in workingStates, or in nonWorkingStages if nothing there can get stuck`,
    );
  }
  for (const state of workingStates) {
    assert(states.includes(state), `stalls: "${state}" is not a state`);
    assert(!final.includes(state), `stalls: "${state}" is final`);
    const transition = transitions[stalled];
    assert(
      transition?.to === NEEDS_ATTENTION &&
        (transition.from === "*" || transition.from.includes(state)),
      `stalls: "${stalled}" does not take "${state}" to ${NEEDS_ATTENTION}`,
    );
    const when = (transition.requires?.when ?? "").replaceAll(/\s+/g, "")
      .replaceAll("'", '"');
    assert(
      when.includes('!("state"inargs)||args.state==lifecycle.state'),
      `stalls: "${stalled}" must refuse a stage the item has left, with !("state" in args) || args.state == lifecycle.state`,
    );
    assert(
      timers.some((timer) => timer.in === state && timer.run === stalled),
      `stalls: "${state}" has no timer that runs "${stalled}"`,
    );
  }

  // attention: a person can put the item back to work, with fresh limits.
  if (states.includes(NEEDS_ATTENTION)) {
    assert(
      !final.includes(NEEDS_ATTENTION),
      `attention: ${NEEDS_ATTENTION} is final, so nothing can resume`,
    );
    assert(
      Object.entries(transitions).some(([method, { from, to }]) =>
        method !== stalled && from !== "*" && from.includes(NEEDS_ATTENTION) &&
        to !== undefined && to !== NEEDS_ATTENTION
      ),
      `attention: no transition resumes from ${NEEDS_ATTENTION}`,
    );
    for (const [method, { limit }] of Object.entries(transitions)) {
      if (limit === undefined) continue;
      const reset = limit as { resetOn?: readonly string[] } | null;
      assert(
        reset?.resetOn?.includes(NEEDS_ATTENTION),
        `attention: the limit on "${method}" does not reset on ${NEEDS_ATTENTION}`,
      );
    }
  }
}

/** The method of a process that `@swamp/factory/drive` asks. */
export interface NextMethod {
  kind?: string;
  arguments: { parse(value: unknown): unknown };
  // deno-lint-ignore no-explicit-any -- each process types its own context
  execute(args: any, context: any): Promise<unknown>;
}

const UNITS: Readonly<Record<string, number>> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};
const milliseconds = (time: string) => {
  const [, count, unit] = time.match(/^(\d+)([mhd])$/) ?? [];
  assert(unit, `next: a timer's "${time}" is not like 30m, 2h or 1d`);
  return Number(count) * UNITS[unit];
};

/**
 * `process@1` for the method that says what comes next: in every state it
 * answers what the declared triggers and timers say, so `drive` does what serve
 * would. An item it has just dealt with is `stopped`, or `drive` would start a
 * stage again and again.
 */
export async function assertNextConformance(
  { lifecycle }: Pick<Process, "lifecycle">,
  method: NextMethod,
): Promise<void> {
  const { states, final = [], timers = [], triggers = [] } = lifecycle;
  // Only `@swamp/factory/heal` needs it, so one without it is fine.
  const working = states.flatMap((state) => {
    const stage = triggers.some(({ on }) =>
      "transition" in on && on.transition.to === state && !on.transition.type
    );
    const own = timers.filter((timer) => timer.in === state)
      .map(({ after, maxLate }) => ({
        after,
        ...(maxLate ? { maxLate } : {}),
      }));
    return !final.includes(state) && (stage || own.length > 0)
      ? [{ state, stage, timers: own }]
      : [];
  });
  assertEquals(
    method.kind,
    "read",
    "next: it is not of the kind read, so the lifecycle would have to name it",
  );
  const runs = (all: typeof triggers) =>
    all.flatMap((trigger) => "run" in trigger ? [String(trigger.run)] : []);
  // `drive` takes any method with such a name, and trusts it to only answer.
  for (
    const method of [
      ...Object.keys(lifecycle.transitions),
      ...timers.map(({ run }) => run),
      ...runs(triggers),
    ]
  ) {
    assert(
      !method.endsWith("_next"),
      `next: "${method}" can move the item, so its name must not end in _next: whoever may run drive could name it`,
    );
  }
  // `drive` asks and then runs, and the item can move in between.
  for (
    const method of new Set([
      ...timers.map(({ run }) => run),
      ...runs(triggers.filter(({ on }) => "transition" in on)),
    ])
  ) {
    const when = lifecycle.transitions[method]?.requires?.when ?? "";
    assert(
      /args\.since\s*==\s*lifecycle\.since/.test(when),
      `next: "${method}" does not require that args.since is lifecycle.since, so drive could run it on an item that has moved`,
    );
  }
  const ENTRY = 7;
  const ask = async (state: string, waited: number, after = "") => {
    const transitionedAt = new Date(Date.now() - waited).toISOString();
    let answer: Record<string, unknown> | undefined;
    await method.execute(method.arguments.parse({ after }), {
      definition: { name: "item-1" },
      lifecycle: { state },
      readModelData: () =>
        Promise.resolve([{
          name: "_lifecycle",
          version: ENTRY,
          attributes: {
            state,
            transitionedAt,
          },
        }]),
      writeResource: (
        _spec: string,
        name: string,
        data: Record<string, unknown>,
      ) => {
        answer = data;
        return Promise.resolve({ name });
      },
    });
    assert(answer, `next: it saves no answer in "${state}"`);
    assertEquals(
      answer.since,
      transitionedAt,
      `next: in "${state}" it does not say since when the item is in it`,
    );
    if ("working" in answer) {
      assertEquals(
        answer.working,
        working,
        `next: "working" is not the states that a stage or a timer moves on from`,
      );
    }
    return answer;
  };
  for (const state of states) {
    const trigger = triggers.find(({ on }) =>
      "transition" in on && on.transition.to === state && !on.transition.type
    ) as { run?: string; signal?: { workflow?: string } } | undefined;
    const own = timers.filter((timer) => timer.in === state);
    const soonest = Math.min(
      ...own.map(({ after }) => milliseconds(after)),
    );
    const expected = {
      action: final.includes(state)
        ? "ended"
        : trigger?.run
        ? "method"
        : trigger?.signal
        ? "workflow"
        : "wait",
      method: trigger?.run ?? "",
      workflow: trigger?.run ? "" : trigger?.signal?.workflow ?? "",
    };
    const pick = ({ action, method, workflow }: Record<string, unknown>) => ({
      action,
      method,
      workflow,
    });
    const fresh = await ask(state, 0);
    assertEquals(
      pick(fresh),
      expected,
      `next: in "${state}" it does not answer what the triggers say`,
    );
    assertEquals(
      [fresh.state, fresh.entry],
      [state, String(ENTRY)],
      `next: in "${state}" it does not say which entry it answers for`,
    );
    if (expected.action === "workflow" || expected.action === "method") {
      assertEquals(
        (await ask(state, 0, String(ENTRY))).action,
        "stopped",
        `next: in "${state}" it would start again what it has just started`,
      );
    }
    if (own.length === 0) continue;
    const due = own.find(({ after }) => milliseconds(after) === soonest)!;
    const late = await ask(state, soonest + 1_000);
    assertEquals(
      [late.action, late.method, late.workflow],
      ["method", due.run, ""],
      `next: in "${state}" it does not run the timer that is overdue`,
    );
  }
}
