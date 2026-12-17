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

import { assertEquals } from "@std/assert";
import {
  allowedMethodsFrom,
  decideTransition,
  describeLifecycleSelect,
  isUnrecordedIntent,
  type LifecycleDefinition,
  LifecycleDefinitionSchema,
  lifecycleFieldsUsed,
  lifecycleGraph,
  type LifecycleRecord,
  LifecycleRecordSchema,
  lifecycleRefusal,
  lifecycleSetCommand,
  lifecycleView,
  nextLifecycleCounts,
  resolvedLifecycleGraph,
  resolveLifecycle,
  unknownLifecycleFields,
  unreadableRecordRefusal,
  validateLifecycle,
} from "./lifecycle.ts";
import { ModelType } from "./model_type.ts";

const OWNER = "@acme/change";

function change(): LifecycleDefinition {
  return {
    states: ["draft", "in_review", "approved"],
    initial: "draft",
    final: ["approved"],
    transitions: {
      submit: { from: ["draft"], to: "in_review" },
      approve: { from: ["in_review"], to: "approved" },
      reject: { from: ["in_review"], to: "draft" },
      touch: { from: "*" },
      reopen: { from: ["approved"], to: "draft" },
    },
  };
}

function record(
  state: string,
  owner = OWNER,
  method: string | null = "submit",
): LifecycleRecord {
  return {
    state,
    previousState: null,
    method,
    lifecycleOwner: owner,
    transitionedAt: "2026-12-11T00:00:00.000Z",
  };
}

function codes(lifecycle: LifecycleDefinition): string[] {
  return validateLifecycle(lifecycle).map((i) => i.code);
}

function gate(
  method: string,
  rec: LifecycleRecord | undefined,
  kind: "action" | "read" | "list" | undefined = "action",
  lifecycle = change(),
) {
  return decideTransition({
    resolved: { lifecycle, owner: OWNER },
    record: rec,
    method,
    kind,
  });
}

Deno.test("validateLifecycle: a valid lifecycle has no issues", () => {
  assertEquals(validateLifecycle(change()), []);
});

Deno.test("validateLifecycle: a duplicate state is refused", () => {
  const l = change();
  l.states = [...l.states, "draft"];
  assertEquals(codes(l), ["duplicate_state"]);
});

Deno.test("validateLifecycle: an initial state outside states is refused", () => {
  assertEquals(codes({ ...change(), initial: "new" }), [
    "initial_not_in_states",
  ]);
});

Deno.test("validateLifecycle: a final state outside states is refused", () => {
  assertEquals(codes({ ...change(), final: ["approved", "gone"] }), [
    "final_not_in_states",
  ]);
});

Deno.test("validateLifecycle: an initial state that is final is refused", () => {
  assertEquals(codes({ ...change(), final: ["approved", "draft"] }), [
    "initial_is_final",
  ]);
});

Deno.test("validateLifecycle: a from state outside states is refused", () => {
  const l = change();
  l.transitions = { ...l.transitions, x: { from: ["nowhere"], to: "draft" } };
  assertEquals(codes(l), ["from_not_in_states"]);
});

Deno.test("validateLifecycle: a to state outside states is refused", () => {
  const l = change();
  l.transitions = { ...l.transitions, x: { from: ["draft"], to: "nowhere" } };
  assertEquals(codes(l), ["to_not_in_states"]);
});

Deno.test("validateLifecycle: a non-final state with no way out is refused", () => {
  assertEquals(
    codes({
      states: ["a", "b", "done"],
      initial: "a",
      final: ["done"],
      transitions: { go: { from: ["a"], to: "done" } },
    }),
    ["no_way_out"],
  );
});

Deno.test("validateLifecycle: a same-state or no-to transition is not a way out", () => {
  assertEquals(
    codes({
      states: ["a", "done"],
      initial: "a",
      final: ["done"],
      transitions: {
        stay: { from: ["a"], to: "a" },
        poke: { from: "*" },
      },
    }),
    ["no_way_out"],
  );
});

Deno.test("validateLifecycle: a star transition is a way out of every non-final state", () => {
  assertEquals(
    codes({
      states: ["a", "b", "done"],
      initial: "a",
      final: ["done"],
      transitions: { finish: { from: "*", to: "done" } },
    }),
    [],
  );
});

Deno.test("validateLifecycle: reports every issue at once", () => {
  assertEquals(
    codes({
      states: ["a", "a"],
      initial: "z",
      final: ["a"],
      transitions: { go: { from: ["q"], to: "r" } },
    }),
    [
      "duplicate_state",
      "initial_not_in_states",
      "from_not_in_states",
      "to_not_in_states",
    ],
  );
});

Deno.test("LifecycleDefinitionSchema: parses a valid block", () => {
  assertEquals(LifecycleDefinitionSchema.safeParse(change()).success, true);
});

function withTimersAndTriggers(): Record<string, unknown> {
  return {
    ...change(),
    timers: [{ in: "in_review", after: "72h", run: "reject" }],
    triggers: [{ on: { schedule: "0 * * * *" }, run: "touch" }],
  };
}

function unknownPaths(raw: unknown): string[] {
  return unknownLifecycleFields(raw).map((issue) => {
    assertEquals(issue.code, "unknown_field");
    return /^Lifecycle field "(.+?)"/.exec(issue.message)?.[1] ?? "";
  });
}

Deno.test("unknownLifecycleFields: a lifecycle with only known keys has none", () => {
  assertEquals(unknownLifecycleFields(withTimersAndTriggers()), []);
});

Deno.test("unknownLifecycleFields: names an unknown key at each of the four levels by its path", () => {
  const base = withTimersAndTriggers();
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ ...base, limits: 3 }, "limits"],
    [{
      ...base,
      transitions: {
        ...change().transitions,
        approve: { from: ["in_review"], to: "approved", require: "x" },
      },
    }, "transitions.approve.require"],
    [{
      ...base,
      timers: [{ in: "in_review", after: "72h", run: "reject", every: "1h" }],
    }, "timers.0.every"],
    [{
      ...base,
      triggers: [{ on: { schedule: "0 * * * *" }, run: "touch", signal: {} }],
    }, "triggers.0.signal"],
  ];
  for (const [raw, path] of cases) {
    assertEquals(unknownPaths(raw), [path]);
    assertEquals(LifecycleDefinitionSchema.safeParse(raw).success, true);
  }
});

Deno.test("unknownLifecycleFields: reports every unknown key at once", () => {
  const raw = {
    ...withTimersAndTriggers(),
    extra: true,
    transitions: {
      ...change().transitions,
      submit: { from: ["draft"], to: "in_review", retries: {}, guard: {} },
    },
  };
  assertEquals(
    unknownPaths(raw).sort(),
    ["extra", "transitions.submit.guard", "transitions.submit.retries"],
  );
});

Deno.test("unknownLifecycleFields: the parse drops an unknown key and refuses nothing", () => {
  const raw = {
    ...withTimersAndTriggers(),
    transitions: {
      ...change().transitions,
      approve: { from: ["in_review"], to: "approved", require: "x" },
    },
  };
  const parsed = LifecycleDefinitionSchema.safeParse(raw);
  const clean = LifecycleDefinitionSchema.safeParse(withTimersAndTriggers());
  assertEquals(parsed.success, true);
  assertEquals(parsed.data, clean.data);
});

Deno.test("unknownLifecycleFields: an extra key on a trigger's on stays refused by the parse", () => {
  const raw = {
    ...change(),
    triggers: [{ on: { schedule: "0 * * * *", when: "x" }, run: "touch" }],
  };
  assertEquals(unknownPaths(raw), ["triggers.0.on.when"]);
  assertEquals(LifecycleDefinitionSchema.safeParse(raw).success, false);
});

Deno.test("LifecycleDefinitionSchema: refuses a from that is neither star nor a list", () => {
  const l = { ...change(), transitions: { x: { from: "draft" } } };
  assertEquals(LifecycleDefinitionSchema.safeParse(l).success, false);
});

Deno.test("LifecycleDefinitionSchema: refuses empty states and empty names", () => {
  assertEquals(
    LifecycleDefinitionSchema.safeParse({ ...change(), states: [] }).success,
    false,
  );
  assertEquals(
    LifecycleDefinitionSchema.safeParse({ ...change(), initial: "" }).success,
    false,
  );
});

Deno.test("decideTransition: allows a listed method and returns its target", () => {
  assertEquals(gate("submit", record("draft")), {
    outcome: "allowed",
    from: "draft",
    to: "in_review",
  });
});

Deno.test("decideTransition: a transition with no to keeps the state", () => {
  assertEquals(gate("touch", record("in_review")), {
    outcome: "allowed",
    from: "in_review",
  });
});

Deno.test("decideTransition: no record means the initial state", () => {
  assertEquals(gate("submit", undefined), {
    outcome: "allowed",
    from: "draft",
    to: "in_review",
  });
  assertEquals(gate("approve", undefined).outcome, "wrong_state");
});

Deno.test("decideTransition: wrong_state for a from that does not hold the state", () => {
  assertEquals(gate("approve", record("draft")), {
    outcome: "wrong_state",
    state: "draft",
    allowedMethods: [
      { method: "submit", to: "in_review" },
      { method: "touch" },
    ],
  });
});

Deno.test("decideTransition: wrong_state for a mutating method with no transition", () => {
  const d = gate("deploy", record("draft"));
  assertEquals(d.outcome, "wrong_state");
});

Deno.test("decideTransition: a method with no kind is mutating", () => {
  assertEquals(
    gate("deploy", record("draft"), undefined).outcome,
    "wrong_state",
  );
});

Deno.test("decideTransition: inherited names never match a transition", () => {
  assertEquals(gate("constructor", record("draft")).outcome, "wrong_state");
  assertEquals(gate("toString", record("draft")).outcome, "wrong_state");
});

Deno.test("decideTransition: read and list always run and never move state", () => {
  for (const kind of ["read", "list"] as const) {
    assertEquals(gate("show", record("approved"), kind), {
      outcome: "allowed",
    });
    assertEquals(gate("show", record("approved", "@other/type"), kind), {
      outcome: "allowed",
    });
    assertEquals(gate("show", record("gone"), kind), { outcome: "allowed" });
  }
});

Deno.test("decideTransition: star never runs from a final state", () => {
  assertEquals(gate("touch", record("approved")), {
    outcome: "wrong_state",
    state: "approved",
    allowedMethods: [{ method: "reopen", to: "draft" }],
  });
});

Deno.test("decideTransition: a final state listed explicitly in from may run", () => {
  assertEquals(gate("reopen", record("approved")), {
    outcome: "allowed",
    from: "approved",
    to: "draft",
  });
});

Deno.test("decideTransition: a record set by hand is read like any other", () => {
  assertEquals(gate("approve", record("in_review", OWNER, null)), {
    outcome: "allowed",
    from: "in_review",
    to: "approved",
  });
});

Deno.test("decideTransition: lifecycle_changed when the recorded state is gone", () => {
  assertEquals(gate("submit", record("archived")), {
    outcome: "lifecycle_changed",
    reason: "state_missing",
    state: "archived",
    recordedOwner: OWNER,
    resolvedOwner: OWNER,
  });
});

Deno.test("decideTransition: lifecycle_changed when the owner differs", () => {
  assertEquals(gate("submit", record("draft", "@other/type")), {
    outcome: "lifecycle_changed",
    reason: "owner_changed",
    state: "draft",
    recordedOwner: "@other/type",
    resolvedOwner: OWNER,
  });
});

Deno.test("resolveLifecycle: undefined for a type without a lifecycle", () => {
  assertEquals(
    resolveLifecycle({ type: ModelType.create("@acme/plain") }),
    undefined,
  );
});

Deno.test("resolveLifecycle: the owner is the normalized type", () => {
  const lifecycle = change();
  const a = resolveLifecycle({
    type: ModelType.create("@Acme/Change"),
    lifecycle,
  });
  const b = resolveLifecycle({
    type: ModelType.create("@acme/change"),
    lifecycle,
  });
  if ((a && "invalid" in a) || (b && "invalid" in b)) {
    throw new Error("invalid");
  }
  assertEquals(a?.owner, b?.owner);
  assertEquals(a?.lifecycle, lifecycle);
});

Deno.test("allowedMethodsFrom: lists star and explicit transitions for a state", () => {
  assertEquals(allowedMethodsFrom(change(), "in_review"), [
    { method: "approve", to: "approved" },
    { method: "reject", to: "draft" },
    { method: "touch" },
  ]);
});

const SUBJECT = { behavior: "my-change", method: "approve" };

Deno.test("LifecycleRecordSchema: parses a record and refuses a malformed one", () => {
  assertEquals(LifecycleRecordSchema.safeParse(record("draft")).success, true);
  assertEquals(
    LifecycleRecordSchema.safeParse({ ...record("draft"), state: 3 }).success,
    false,
  );
  assertEquals(
    LifecycleRecordSchema.safeParse({ state: "draft" }).success,
    false,
  );
});

Deno.test("lifecycleRefusal: none for an allowed decision", () => {
  assertEquals(lifecycleRefusal({ outcome: "allowed" }, SUBJECT), undefined);
});

Deno.test("lifecycleRefusal: wrong_state names the state and the allowed methods", () => {
  const error = lifecycleRefusal(gate("approve", record("draft")), SUBJECT);
  assertEquals(error?.code, "wrong_state");
  assertEquals(
    error?.message,
    'Method "approve" cannot run on "my-change" in state "draft". ' +
      'Methods allowed from it: submit (to "in_review"), touch.',
  );
});

Deno.test("lifecycleRefusal: wrong_state from a state nothing leaves says so", () => {
  const lifecycle = change();
  lifecycle.transitions = { submit: { from: ["draft"], to: "in_review" } };
  const error = lifecycleRefusal(
    gate("submit", record("approved"), "action", lifecycle),
    SUBJECT,
  );
  assertEquals(
    error?.message.endsWith("No method runs from this state."),
    true,
  );
});

Deno.test("lifecycleRefusal: lifecycle_changed for a missing state and a changed owner", () => {
  const missing = lifecycleRefusal(gate("submit", record("gone")), SUBJECT);
  assertEquals(missing?.code, "lifecycle_changed");
  assertEquals(missing?.message.includes('state "gone"'), true);
  const owner = lifecycleRefusal(
    gate("submit", record("draft", "@other/type")),
    SUBJECT,
  );
  assertEquals(owner?.code, "lifecycle_changed");
  assertEquals(owner?.message.includes('"@other/type"'), true);
});

Deno.test("unreadableRecordRefusal: refuses with lifecycle_changed", () => {
  assertEquals(unreadableRecordRefusal(SUBJECT).code, "lifecycle_changed");
});

Deno.test("lifecycleView: no record shows the initial state with no since", () => {
  const view = lifecycleView(change(), undefined, undefined, [
    "submit",
    "touch",
  ]);
  assertEquals(view, {
    state: "draft",
    since: null,
    isFinal: false,
    allowedMethods: [
      { method: "submit", to: ["in_review"] },
      { method: "touch", to: [] },
    ],
  });
});

Deno.test("lifecycleView: a record gives the state, since and final flag, and lists only the type's methods", () => {
  const rec = { ...record("approved"), runId: "r1" };
  const view = lifecycleView(change(), rec, undefined, ["reopen"]);
  assertEquals(view.state, "approved");
  assertEquals(view.since, rec.transitionedAt);
  assertEquals(view.isFinal, true);
  assertEquals(view.allowedMethods, [{ method: "reopen", to: ["draft"] }]);
});

Deno.test("lifecycleView: an unsettled intent no record answers is a pending transition", () => {
  const intent = {
    runId: "r2",
    method: "submit",
    from: "draft",
    to: "in_review",
    startedAt: "2026-12-12T00:00:00.000Z",
    settled: false,
  };
  const pending = lifecycleView(change(), undefined, intent, ["submit"])
    .pendingTransition;
  assertEquals(pending?.method, "submit");
  assertEquals(pending?.note.includes("A run may be in progress"), true);

  for (
    const [rec, settled] of [
      [{ ...record("in_review"), runId: "r2" }, false],
      [undefined, true],
    ] as const
  ) {
    assertEquals(
      lifecycleView(change(), rec, { ...intent, settled }, ["submit"])
        .pendingTransition,
      undefined,
    );
  }
});

Deno.test("lifecycleGraph: undefined without a lifecycle", () => {
  assertEquals(
    lifecycleGraph({ type: ModelType.create("@acme/plain") }, {}),
    undefined,
  );
});

Deno.test("lifecycleGraph: the graph and both kinds of mismatch", () => {
  const graph = lifecycleGraph(
    { type: ModelType.create("@acme/change"), lifecycle: change() },
    {
      submit: {},
      approve: {},
      deploy: {},
      show: { kind: "read" },
      get: {},
    },
  );
  if (graph && "error" in graph) throw new Error(graph.error);
  assertEquals(graph?.owner, "@acme/change");
  assertEquals(graph?.initial, "draft");
  assertEquals(graph?.transitions[0], {
    method: "submit",
    from: ["draft"],
    to: "in_review",
  });
  assertEquals(graph?.methodsWithoutTransition, ["deploy"]);
  assertEquals(graph?.transitionsWithoutMethod, ["reject", "touch", "reopen"]);
});

Deno.test("lifecycleSetCommand: quotes a name that would read as a flag or holds spaces", () => {
  assertEquals(
    lifecycleSetCommand("my-change"),
    "swamp behavior lifecycle set my-change <state>",
  );
  assertEquals(
    lifecycleSetCommand("-rf"),
    "swamp behavior lifecycle set '-rf' <state>",
  );
  assertEquals(
    lifecycleSetCommand("it's here"),
    "swamp behavior lifecycle set 'it'\\''s here' <state>",
  );
});

Deno.test("decideTransition: with no record, the adopted state decides the run", () => {
  const resolved = { lifecycle: change(), owner: OWNER };
  assertEquals(
    decideTransition({
      resolved,
      record: undefined,
      adopted: "in_review",
      method: "approve",
      kind: undefined,
    }),
    { outcome: "allowed", from: "in_review", to: "approved" },
  );
  assertEquals(
    decideTransition({
      resolved,
      record: undefined,
      adopted: "in_review",
      method: "submit",
      kind: undefined,
    }).outcome,
    "wrong_state",
  );
});

Deno.test("decideTransition: a record wins over an adopted state", () => {
  assertEquals(
    decideTransition({
      resolved: { lifecycle: change(), owner: OWNER },
      record: record("draft"),
      adopted: "in_review",
      method: "submit",
      kind: undefined,
    }),
    { outcome: "allowed", from: "draft", to: "in_review" },
  );
});

Deno.test("lifecycleView: an adopted state is shown and marked adopted", () => {
  const view = lifecycleView(
    change(),
    undefined,
    undefined,
    ["approve", "reject", "touch"],
    "legacy",
    { kind: "adopted", state: "in_review" },
  );
  assertEquals(view.state, "in_review");
  assertEquals(view.adopted, true);
  assertEquals(view.since, null);
  assertEquals(view.allowedMethods.map((m) => m.method).sort(), [
    "approve",
    "reject",
    "touch",
  ]);
});

Deno.test("lifecycleView: a failing adopt shows an error, never the initial state", () => {
  const view = lifecycleView(
    change(),
    undefined,
    undefined,
    ["submit"],
    "legacy",
    { kind: "invalid", reason: "adopt threw: boom" },
  );
  assertEquals(view.state, null);
  assertEquals(view.allowedMethods, []);
  assertEquals(view.adopted, undefined);
  assertEquals(view.error?.includes("adopt threw: boom"), true);
  assertEquals(
    view.error?.includes("swamp behavior lifecycle set legacy <state>"),
    true,
  );
});

Deno.test("lifecycleView: with a record, adopt's result is ignored", () => {
  const view = lifecycleView(
    change(),
    record("approved"),
    undefined,
    [],
    "legacy",
    { kind: "invalid", reason: "adopt threw: boom" },
  );
  assertEquals([view.state, view.adopted, view.error], [
    "approved",
    undefined,
    undefined,
  ]);
});

Deno.test("isUnrecordedIntent: only an unsettled intent the latest record does not carry", () => {
  const intent = {
    runId: "run-1",
    method: "submit",
    from: "draft",
    to: "review",
    startedAt: "2026-12-12T00:00:00.000Z",
    settled: false,
  };
  const record: LifecycleRecord = {
    state: "review",
    previousState: "draft",
    method: "submit",
    lifecycleOwner: "@test/x",
    transitionedAt: "2026-12-12T00:00:01.000Z",
    runId: "run-1",
  };
  assertEquals(isUnrecordedIntent(undefined, record), false);
  assertEquals(
    isUnrecordedIntent({ ...intent, settled: true }, undefined),
    false,
  );
  assertEquals(isUnrecordedIntent(intent, record), false);
  assertEquals(isUnrecordedIntent(intent, undefined), true);
  assertEquals(isUnrecordedIntent(intent, { ...record, runId: "run-0" }), true);
  const { runId: _set, ...byHand } = record;
  assertEquals(isUnrecordedIntent(intent, { ...byHand, method: null }), true);
});

Deno.test("lifecycleView: a failing adopt's error names adopt once, with no doubled period", () => {
  const view = lifecycleView(
    change(),
    undefined,
    undefined,
    ["submit"],
    "legacy",
    { kind: "invalid", reason: "adopt threw: boom." },
  );
  assertEquals(view.error?.includes("adopt cannot give"), false);
  assertEquals(
    view.error?.includes("cannot be adopted: adopt threw: boom. "),
    true,
  );
  assertEquals(view.error?.includes(".."), false);
  assertEquals(
    view.error?.startsWith('the state of "legacy" cannot be adopted'),
    true,
  );
});

Deno.test("describeLifecycleSelect: an empty select reads any definition", () => {
  assertEquals(describeLifecycleSelect({}), "any definition");
  assertEquals(describeLifecycleSelect({ tags: {} }), "any definition");
  assertEquals(
    describeLifecycleSelect({ name: "prod-*", tags: { env: "prod" } }),
    "name prod-*, tag env=prod",
  );
});

Deno.test("lifecycleGraph: timers and triggers are listed when declared, each trigger with the states it fires from", () => {
  const graph = lifecycleGraph(
    {
      type: ModelType.create("@acme/change"),
      lifecycle: {
        ...change(),
        timers: [{ in: "in_review", after: "72h", run: "reject" }],
        triggers: [
          { on: { schedule: "0 9 * * 1" }, run: "reject" },
          { on: { schedule: "0 9 * * 2" }, in: ["in_review"], run: "touch" },
          { on: { transition: { to: "approved" } }, run: "reopen" },
        ],
      },
    },
    { submit: {}, approve: {}, reject: {}, touch: {}, reopen: {} },
  );
  if (graph === undefined || "error" in graph) throw new Error("no graph");
  assertEquals(graph.timers, [{
    in: "in_review",
    after: "72h",
    run: "reject",
  }]);
  assertEquals(graph.triggers, [
    { on: { schedule: "0 9 * * 1" }, in: ["in_review"], run: "reject" },
    { on: { schedule: "0 9 * * 2" }, in: ["in_review"], run: "touch" },
    { on: { transition: { to: "approved" } }, in: ["approved"], run: "reopen" },
  ]);
});

Deno.test("lifecycleGraph: a lifecycle without timers or triggers has neither key", () => {
  const graph = lifecycleGraph(
    { type: ModelType.create("@acme/change"), lifecycle: change() },
    {},
  );
  if (graph === undefined || "error" in graph) throw new Error("no graph");
  assertEquals("timers" in graph, false);
  assertEquals("triggers" in graph, false);
});

Deno.test("lifecycleView: each timer shows whether it is armed and when it is due, from the record", () => {
  const timed: LifecycleDefinition = {
    ...change(),
    timers: [
      { in: "in_review", after: "72h", run: "reject", maxLate: "1h" },
      { in: "draft", after: "1h", run: "submit" },
    ],
  };
  const rec = {
    ...record("in_review"),
    transitionedAt: "2026-12-14T00:00:00.000Z",
  };
  assertEquals(lifecycleView(timed, rec, undefined, []).timers, [
    {
      in: "in_review",
      after: "72h",
      run: "reject",
      maxLate: "1h",
      armed: true,
      dueAt: "2026-12-17T00:00:00.000Z",
    },
    { in: "draft", after: "1h", run: "submit", armed: false },
  ]);
  // no record means no time to measure from, even in a timer's state
  assertEquals(
    lifecycleView(timed, undefined, undefined, []).timers?.map((t) => t.armed),
    [false, false],
  );
  assertEquals("timers" in lifecycleView(change(), rec, undefined, []), false);
});

Deno.test("lifecycleFieldsUsed: lists every key at each of the four levels, once", () => {
  assertEquals(
    lifecycleFieldsUsed({
      states: ["a", "b"],
      transitions: {
        go: { from: ["a"], to: "b", limit: { times: 3 } },
        stay: { from: "*" },
      },
      timers: [{ in: "a", after: "1h", run: "go" }],
      triggers: [{ on: { schedule: "0 * * * *" }, run: "go", signal: {} }],
    }),
    [
      "lifecycle.states",
      "lifecycle.timers",
      "lifecycle.transitions",
      "lifecycle.triggers",
      "timer.after",
      "timer.in",
      "timer.run",
      "transition.from",
      "transition.limit",
      "transition.to",
      "trigger.on",
      "trigger.run",
      "trigger.signal",
    ],
  );
});

Deno.test("lifecycleFieldsUsed: a lifecycle that is absent or not an object uses nothing", () => {
  for (const raw of [undefined, null, "x", [], 3]) {
    assertEquals(lifecycleFieldsUsed(raw), []);
  }
  assertEquals(
    lifecycleFieldsUsed({ transitions: "x", timers: {}, triggers: [null, 1] }),
    ["lifecycle.timers", "lifecycle.transitions", "lifecycle.triggers"],
  );
});

Deno.test("LifecycleRecordSchema: a chain round-trips, a record without one has none, and a malformed one is dropped while the record stays readable", () => {
  const base = {
    state: "review",
    previousState: "draft",
    method: "submit",
    lifecycleOwner: "@test/change",
    transitionedAt: "2026-12-17T00:00:00.000Z",
    runId: "run-1",
  };
  assertEquals(
    LifecycleRecordSchema.parse({ ...base, chain: { id: "b1:v2", depth: 3 } })
      .chain,
    { id: "b1:v2", depth: 3 },
  );
  assertEquals(LifecycleRecordSchema.parse(base).chain, undefined);
  for (
    const chain of [
      { id: "", depth: 1 },
      { id: "b1:v2", depth: 0 },
      { id: "b1:v2", depth: 1.5 },
      { id: "b1:v2" },
      "b1:v2",
      null,
    ]
  ) {
    const parsed = LifecycleRecordSchema.safeParse({ ...base, chain });
    assertEquals(parsed.success, true, JSON.stringify(chain));
    assertEquals(parsed.data?.chain, undefined, JSON.stringify(chain));
    assertEquals(parsed.data?.state, "review");
  }
});

function deploy(limit: Record<string, unknown> = {}): LifecycleDefinition {
  return {
    states: ["deploying", "failed", "deployed", "needs_attention"],
    initial: "deploying",
    final: ["deployed"],
    transitions: {
      fail: { from: ["deploying"], to: "failed" },
      succeed: { from: ["deploying"], to: "deployed" },
      retry: {
        from: ["failed"],
        to: "deploying",
        limit: {
          times: 3,
          then: "needs_attention",
          resetOn: ["deployed"],
          ...limit,
        },
      },
      resume: { from: ["needs_attention"], to: "deploying" },
    },
  } as LifecycleDefinition;
}

function deployRecord(
  state: string,
  counts?: Record<string, number>,
): LifecycleRecord {
  return {
    ...record(state, OWNER, "fail"),
    ...(counts === undefined ? {} : { counts }),
  };
}

Deno.test("LifecycleDefinitionSchema: a limit parses, and a malformed or extra key in one is refused", () => {
  assertEquals(LifecycleDefinitionSchema.safeParse(deploy()).success, true);
  for (
    const limit of [
      { times: 0 },
      { times: 1.5 },
      { then: "" },
      { resetOn: [] },
      { reset: ["deployed"] },
    ]
  ) {
    assertEquals(
      LifecycleDefinitionSchema.safeParse(deploy(limit)).success,
      false,
    );
  }
});

Deno.test("validateLifecycle: each limit rule has its own issue code", () => {
  const with_ = (t: Record<string, unknown>) =>
    codes({
      ...deploy(),
      transitions: { ...deploy().transitions, retry: t },
    } as unknown as LifecycleDefinition);
  assertEquals(
    with_({ from: ["failed"], limit: { times: 1, then: "deploying" } })
      .includes("limit_needs_to"),
    true,
  );
  assertEquals(
    with_({ from: ["failed"], to: "deploying", limit: { times: 1, then: "x" } })
      .includes("limit_then_unknown"),
    true,
  );
  assertEquals(
    with_({
      from: ["failed"],
      to: "deploying",
      limit: { times: 1, then: "deploying" },
    }).includes("limit_then_is_to"),
    true,
  );
  assertEquals(
    with_({
      from: ["failed"],
      to: "deploying",
      limit: { times: 1, then: "needs_attention", resetOn: ["deploying"] },
    }).includes("limit_reset_is_to"),
    true,
  );
  assertEquals(
    with_({
      from: ["failed"],
      to: "deploying",
      limit: { times: 1, then: "needs_attention", resetOn: ["nope"] },
    }).includes("limit_reset_unknown"),
    true,
  );
  assertEquals(codes(deploy()), []);
});

Deno.test("validateLifecycle: a limit's then is a way out of its from states", () => {
  const lifecycle = {
    states: ["open", "stuck", "done"],
    initial: "open",
    final: ["done"],
    transitions: {
      poke: {
        from: ["open"],
        to: "open",
        limit: { times: 2, then: "stuck" },
      },
      finish: { from: ["stuck"], to: "done" },
    },
  } as LifecycleDefinition;
  assertEquals(codes(lifecycle), []);
  const parsed = LifecycleDefinitionSchema.parse({
    ...lifecycle,
    final: undefined,
  });
  assertEquals(parsed.final, ["done"]);
});

Deno.test("decideTransition: a limited method goes to to until its count reaches times, then to then", () => {
  const resolved = { lifecycle: deploy(), owner: OWNER };
  const decide = (counts?: Record<string, number>) =>
    decideTransition({
      resolved,
      record: deployRecord("failed", counts),
      method: "retry",
      kind: "action",
    });
  assertEquals(decide(), {
    outcome: "allowed",
    from: "failed",
    to: "deploying",
  });
  assertEquals(decide({ retry: 2 }), {
    outcome: "allowed",
    from: "failed",
    to: "deploying",
  });
  assertEquals(decide({ retry: 3 }), {
    outcome: "allowed",
    from: "failed",
    to: "needs_attention",
    limited: true,
  });
  assertEquals(decide({ other: 9 }).outcome, "allowed");
});

Deno.test("nextLifecycleCounts: counts a move to to, not a redirect, and resetOn starts the count again", () => {
  const lifecycle = deploy();
  assertEquals(
    nextLifecycleCounts(lifecycle, undefined, "retry", "deploying", false),
    { retry: 1 },
  );
  assertEquals(
    nextLifecycleCounts(
      lifecycle,
      { retry: 3 },
      "retry",
      "needs_attention",
      true,
    ),
    { retry: 3 },
  );
  assertEquals(
    nextLifecycleCounts(lifecycle, { retry: 2 }, "fail", "failed", false),
    { retry: 2 },
  );
  assertEquals(
    nextLifecycleCounts(lifecycle, { retry: 2 }, "succeed", "deployed", false),
    undefined,
  );
  assertEquals(
    nextLifecycleCounts(
      lifecycle,
      { retry: 2, gone: 4 },
      "fail",
      "failed",
      false,
    ),
    { retry: 2 },
  );
});

Deno.test("LifecycleRecordSchema: counts and limited are optional, and a malformed count reads as none", () => {
  const base = deployRecord("failed");
  assertEquals(LifecycleRecordSchema.parse(base).counts, undefined);
  assertEquals(
    LifecycleRecordSchema.parse({
      ...base,
      counts: { retry: 2 },
      limited: true,
    }),
    { ...base, counts: { retry: 2 }, limited: true },
  );
  const odd = LifecycleRecordSchema.safeParse({
    ...base,
    counts: { retry: -1 },
    limited: "yes",
  });
  assertEquals(odd.success, true);
  assertEquals(odd.data?.counts, undefined);
  assertEquals(odd.data?.limited, undefined);
});

Deno.test("lifecycleView: a used-up limit lists then as the method's target, and limits show times and used", () => {
  const methods = ["fail", "succeed", "retry", "resume"];
  const fresh = lifecycleView(
    deploy(),
    deployRecord("failed"),
    undefined,
    methods,
  );
  assertEquals(fresh.allowedMethods, [{ method: "retry", to: ["deploying"] }]);
  assertEquals(fresh.limits, [{
    method: "retry",
    times: 3,
    used: 0,
    then: "needs_attention",
    resetOn: ["deployed"],
  }]);
  const spent = lifecycleView(
    deploy(),
    deployRecord("failed", { retry: 3 }),
    undefined,
    methods,
  );
  assertEquals(spent.allowedMethods, [{
    method: "retry",
    to: ["needs_attention"],
  }]);
  assertEquals(spent.limits?.[0].used, 3);
  assertEquals(
    "limits" in lifecycleView(change(), undefined, undefined, []),
    false,
  );
});

Deno.test("lifecycleGraph: a transition's limit is shown as declared", () => {
  const graph = lifecycleGraph(
    { type: ModelType.create("@acme/deploy"), lifecycle: deploy() },
    {
      fail: { kind: "action" },
      succeed: { kind: "action" },
      retry: { kind: "action" },
      resume: { kind: "action" },
    },
  );
  if (graph === undefined || "error" in graph) throw new Error("no graph");
  assertEquals(
    graph.transitions.find((t) => t.method === "retry")?.limit,
    { times: 3, then: "needs_attention", resetOn: ["deployed"] },
  );
});

Deno.test("resolvedLifecycleGraph: is the graph lifecycleGraph gives for the same lifecycle", () => {
  const lifecycle = LifecycleDefinitionSchema.parse({
    states: ["open", "closed"],
    final: ["closed"],
    transitions: { close: { from: ["open"], to: "closed" } },
  });
  const type = ModelType.create("@test/resolved-graph");
  const methods = { close: {}, touch: {} };
  assertEquals(
    resolvedLifecycleGraph({ lifecycle, owner: type.normalized }, methods),
    lifecycleGraph({ type, lifecycle }, methods),
  );
});

Deno.test("validateLifecycle: a condition that does not parse, reads another root, or computes a data instance is refused", () => {
  const withRequires = (when: string) =>
    codes({
      ...change(),
      transitions: {
        ...change().transitions,
        approve: { from: ["in_review"], to: "approved", requires: { when } },
      },
    });
  assertEquals(withRequires("${{ self.data.review.attributes.ok }}"), []);
  assertEquals(withRequires("not an expression"), ["requires_invalid"]);
  assertEquals(withRequires("${{ env.X == '1' }}"), ["requires_root_refused"]);
  assertEquals(withRequires("${{ self.data[args.n].ok }}"), [
    "requires_invalid",
  ]);
});

Deno.test("lifecycleView and lifecycleGraph: a transition's condition is flagged, never evaluated, and shown as declared", () => {
  const requires = {
    when: "${{ self.data.review.attributes.blocking == 0 }}",
    message: "Blocked.",
  };
  const lifecycle: LifecycleDefinition = {
    ...change(),
    transitions: {
      ...change().transitions,
      approve: { from: ["in_review"], to: "approved", requires },
    },
  };
  const view = lifecycleView(
    lifecycle,
    record("in_review"),
    undefined,
    ["approve", "reject", "touch"],
  );
  assertEquals(view.allowedMethods.find((m) => m.method === "approve"), {
    method: "approve",
    to: ["approved"],
    requires: true,
  });
  assertEquals(
    "requires" in view.allowedMethods.find((m) => m.method === "reject")!,
    false,
  );
  const graph = lifecycleGraph(
    { type: ModelType.create("@acme/change"), lifecycle },
    { approve: { kind: "action" } },
  );
  if (graph === undefined || "error" in graph) throw new Error("no graph");
  assertEquals(
    graph.transitions.find((t) => t.method === "approve")?.requires,
    requires,
  );
});
