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
import type {
  LifecycleDefinition,
  LifecycleTransition,
  LifecycleTrigger,
} from "./lifecycle.ts";
import {
  declaredSignalTriggers,
  lifecycleFindings,
} from "./lifecycle_doctor.ts";
import type { LifecycleAttachment } from "./model.ts";
import { ModelType } from "./model_type.ts";

function lifecycle(
  extra: Partial<LifecycleDefinition> = {},
): LifecycleDefinition {
  return {
    states: ["draft", "review", "done"],
    initial: "draft",
    final: ["done"],
    transitions: {
      submit: { from: ["review"], to: "review" },
      escalate: { from: ["review"], to: "done" },
      reopen: { from: ["done"], to: "review" },
    },
    ...extra,
  };
}

Deno.test("lifecycleFindings: a timer on the initial state no transition returns to never arms, and says so plainly", () => {
  assertEquals(
    lifecycleFindings([{
      type: "@acme/change",
      lifecycle: lifecycle({
        timers: [{ in: "draft", after: "72h", run: "escalate" }],
      }),
    }]),
    [{
      kind: "timer_never_armed",
      type: "@acme/change",
      message:
        'Timer on "draft" running "escalate" never arms: "draft" is the initial state and no transition returns to it; it arms only after behavior lifecycle set.',
    }],
  );
});

Deno.test("lifecycleFindings: a timer on a state no transition enters never arms; one a transition enters does", () => {
  const findings = lifecycleFindings([{
    type: "@acme/change",
    lifecycle: {
      ...lifecycle(),
      states: ["draft", "review", "parked", "done"],
      transitions: {
        submit: { from: ["draft"], to: "review" },
        escalate: { from: ["review", "parked"], to: "done" },
      },
      timers: [
        { in: "parked", after: "1h", run: "escalate" },
        { in: "review", after: "1h", run: "escalate" },
      ],
    },
  }]);
  assertEquals(findings.map((f) => f.message), [
    'Timer on "parked" running "escalate" never arms: no transition enters "parked"; it arms only after behavior lifecycle set.',
  ]);
});

function parking(
  from: LifecycleTransition["from"],
  resetOn?: string[],
): LifecycleDefinition {
  return lifecycle({
    states: ["draft", "review", "parked", "done"],
    transitions: {
      submit: {
        from,
        to: "review",
        limit: { times: 3, then: "parked", ...(resetOn && { resetOn }) },
      },
      reopen: { from: ["review"], to: "draft" },
      escalate: { from: ["review", "parked"], to: "done" },
    },
    timers: [{ in: "parked", after: "72h", run: "escalate" }],
  });
}

Deno.test("lifecycleFindings: a timer on a state only a limit's then enters does arm", () => {
  for (
    const lifecycle of [
      parking(["draft"]),
      parking(["draft", "review"], ["draft"]),
      parking("*", ["draft", "parked"]),
    ]
  ) {
    assertEquals(lifecycleFindings([{ type: "@acme/change", lifecycle }]), []);
  }
});

Deno.test("lifecycleFindings: a timer on the initial state does arm when only a limit's then returns to it", () => {
  assertEquals(
    lifecycleFindings([{
      type: "@acme/change",
      lifecycle: lifecycle({
        transitions: {
          submit: { from: ["draft"], to: "review" },
          revise: {
            from: ["review"],
            to: "review",
            limit: { times: 3, then: "draft" },
          },
          approve: { from: ["review"], to: "done" },
        },
        timers: [{ in: "draft", after: "72h", run: "submit" }],
      }),
    }]),
    [],
  );
});

Deno.test("lifecycleFindings: a timer never arms when its state is a limit's then that resetOn keeps from being taken", () => {
  const all = parking("*", ["draft", "parked"]);
  for (
    const lifecycle of [
      parking(["draft"], ["draft"]),
      { ...all, final: ["review", "done"] },
    ]
  ) {
    assertEquals(
      lifecycleFindings([{ type: "@acme/change", lifecycle }]).map((f) =>
        f.message
      ),
      [
        'Timer on "parked" running "escalate" never arms: no transition enters "parked"; it arms only after behavior lifecycle set.',
      ],
    );
  }
});

Deno.test("lifecycleFindings: a timer cycle is reported once, with the shortest time around it", () => {
  const findings = lifecycleFindings([{
    type: "@acme/change",
    lifecycle: {
      states: ["draft", "review", "done"],
      initial: "draft",
      final: ["done"],
      transitions: {
        submit: { from: ["draft"], to: "review" },
        bounce: { from: ["review"], to: "draft" },
        resubmit: { from: ["draft"], to: "review" },
        finish: { from: ["review"], to: "done" },
      },
      timers: [
        { in: "draft", after: "30h", run: "resubmit" },
        { in: "draft", after: "2h", run: "submit" },
        { in: "review", after: "1h", run: "bounce" },
      ],
    },
  }]);
  assertEquals(findings, [{
    kind: "timer_cycle",
    type: "@acme/change",
    message:
      'Timers move a behavior around "draft" -> "review" -> "draft" forever, once every 3h at the soonest.',
  }]);
});

function limitedTimers(
  limit: LifecycleTransition["limit"],
  timers: LifecycleDefinition["timers"] = [
    { in: "draft", after: "1h", run: "begin" },
    { in: "work", after: "1h", run: "back" },
  ],
): string[] {
  return lifecycleFindings([{
    type: "@acme/change",
    lifecycle: {
      states: ["draft", "work", "gave_up", "done"],
      initial: "draft",
      final: ["done"],
      transitions: {
        begin: { from: ["draft"], to: "work", limit },
        beginAgain: { from: ["draft"], to: "work" },
        back: { from: ["work"], to: "draft" },
        retry: { from: ["gave_up"], to: "draft" },
        finish: { from: ["gave_up"], to: "done" },
      },
      timers,
    },
  }]).filter((f) => f.kind === "timer_cycle").map((f) => f.message);
}

function timerLoop(other: string, time: string): string {
  return `Timers move a behavior around "draft" -> "${other}" -> "draft" forever, once every ${time} at the soonest.`;
}

Deno.test("lifecycleFindings: a transition limit ends a timer loop unless the loop resets its count", () => {
  assertEquals(limitedTimers({ times: 3, then: "gave_up" }), []);
  assertEquals(
    limitedTimers({ times: 3, then: "gave_up", resetOn: ["done"] }),
    [],
  );
  assertEquals(
    limitedTimers({ times: 3, then: "gave_up", resetOn: ["draft"] }),
    [timerLoop("work", "2h")],
  );
});

Deno.test("lifecycleFindings: a timer loop through the state a used-up limit moves to is reported, and the loop the limit ends is not", () => {
  const timers = [
    { in: "draft", after: "1h", run: "begin" },
    { in: "work", after: "1h", run: "back" },
    { in: "gave_up", after: "4h", run: "retry" },
  ];
  assertEquals(
    limitedTimers({ times: 3, then: "gave_up" }, timers),
    [timerLoop("gave_up", "5h")],
  );
});

Deno.test("lifecycleFindings: timer loops that go on only by resetting each other's limit are each reported", () => {
  const timers = [
    { in: "draft", after: "1h", run: "begin" },
    { in: "work", after: "1h", run: "back" },
    { in: "gave_up", after: "4h", run: "retry" },
  ];
  assertEquals(
    limitedTimers(
      { times: 3, then: "gave_up", resetOn: ["gave_up"] },
      timers,
    ).sort(),
    [timerLoop("gave_up", "5h"), timerLoop("work", "2h")],
  );
});

Deno.test("lifecycleFindings: a timer loop through a limit's then is not reported when the count cannot be used up again", () => {
  const timers = [
    { in: "draft", after: "1h", run: "begin" },
    { in: "gave_up", after: "4h", run: "retry" },
  ];
  assertEquals(
    limitedTimers({ times: 3, then: "gave_up" }, timers),
    [timerLoop("gave_up", "5h")],
  );
  for (const resetOn of ["draft", "gave_up"]) {
    assertEquals(
      limitedTimers({ times: 3, then: "gave_up", resetOn: [resetOn] }, timers),
      [],
    );
  }
});

Deno.test("lifecycleFindings: the time around a timer loop leaves out a quicker timer its limit ends", () => {
  assertEquals(
    limitedTimers({ times: 3, then: "gave_up" }, [
      { in: "draft", after: "1h", run: "begin" },
      { in: "draft", after: "9h", run: "beginAgain" },
      { in: "work", after: "1h", run: "back" },
    ]),
    [timerLoop("work", "10h")],
  );
});

Deno.test("lifecycleFindings: triggers that move each other's targets back into a state they fire from loop forever across types", () => {
  const two = (
    watched: string,
    run: string,
  ): LifecycleDefinition => ({
    states: ["idle", "busy"],
    initial: "idle",
    final: [],
    transitions: {
      start: { from: ["idle"], to: "busy" },
      bump: { from: ["busy"], to: "busy" },
    },
    triggers: [{
      on: {
        transition: { type: watched, to: "busy", target: "${{ self.name }}" },
      },
      run,
    }],
  });
  const loop = [{
    kind: "trigger_cycle",
    type: "@acme/a",
    message:
      'Triggers fire each other forever across types: @acme/a "busy" -> @acme/b "busy" -> @acme/a "busy".',
  }];
  assertEquals(
    lifecycleFindings([
      { type: "@acme/a", lifecycle: two("@acme/b", "bump") },
      { type: "@acme/b", lifecycle: two("@acme/a", "bump") },
    ]),
    loop,
  );
  // the watched type is matched however it is spelled, as the load check does
  assertEquals(
    lifecycleFindings([
      { type: "@acme/a", lifecycle: two("@Acme/B", "bump") },
      { type: "@acme/b", lifecycle: two("@acme/a", "bump") },
    ]),
    loop,
  );
  // start runs only from idle, so each target moves once and the chain stops
  assertEquals(
    lifecycleFindings([
      { type: "@acme/a", lifecycle: two("@acme/b", "start") },
      { type: "@acme/b", lifecycle: two("@acme/a", "start") },
    ]),
    [],
  );
  assertEquals(
    lifecycleFindings([{
      type: "@acme/a",
      lifecycle: two("@acme/a", "bump"),
    }]),
    [],
  );
});

function reaching(to: string, run: string, type?: string): LifecycleTrigger {
  return {
    on: {
      transition: type === undefined
        ? { to }
        : { to, type, target: "${{ self.name }}" },
    },
    run,
  };
}

function restarting(
  watched: string,
  extra: Partial<LifecycleDefinition> = {},
): LifecycleDefinition {
  return {
    states: ["idle", "busy"],
    initial: "idle",
    final: [],
    transitions: {
      start: { from: ["idle"], to: "busy" },
      reset: { from: ["busy"], to: "idle" },
    },
    triggers: [reaching("busy", "reset"), reaching("busy", "start", watched)],
    ...extra,
  };
}

const RESTART_LOOP = [{
  kind: "trigger_cycle" as const,
  type: "@acme/a",
  message:
    'Triggers fire each other forever across types: @acme/a "busy" -> @acme/b "busy" -> @acme/a "busy".',
}];

Deno.test("lifecycleFindings: triggers loop forever when another trigger moves the behavior back before the next firing", () => {
  assertEquals(
    lifecycleFindings([
      { type: "@acme/a", lifecycle: restarting("@acme/b") },
      { type: "@acme/b", lifecycle: restarting("@acme/a") },
    ]),
    RESTART_LOOP,
  );
});

Deno.test("lifecycleFindings: a behavior may get back through several triggers", () => {
  const cooling = (watched: string) =>
    restarting(watched, {
      states: ["idle", "busy", "cooling"],
      transitions: {
        start: { from: ["idle"], to: "busy" },
        cool: { from: ["busy"], to: "cooling" },
        reset: { from: ["cooling"], to: "idle" },
      },
      triggers: [
        reaching("busy", "cool"),
        reaching("cooling", "reset"),
        reaching("busy", "start", watched),
      ],
    });
  assertEquals(
    lifecycleFindings([
      { type: "@acme/a", lifecycle: cooling("@acme/b") },
      { type: "@acme/b", lifecycle: cooling("@acme/a") },
    ]),
    RESTART_LOOP,
  );
});

Deno.test("lifecycleFindings: a method back that no trigger runs does not make a loop", () => {
  const byHand = (watched: string) =>
    restarting(watched, { triggers: [reaching("busy", "start", watched)] });
  assertEquals(
    lifecycleFindings([
      { type: "@acme/a", lifecycle: byHand("@acme/b") },
      { type: "@acme/b", lifecycle: byHand("@acme/a") },
    ]),
    [],
  );
});

Deno.test("lifecycleFindings: a move back that can happen only once does not make a loop", () => {
  assertEquals(
    lifecycleFindings([
      {
        type: "@acme/a",
        lifecycle: restarting("@acme/b", {
          triggers: [
            reaching("done", "reset", "@acme/c"),
            reaching("busy", "start", "@acme/b"),
          ],
        }),
      },
      { type: "@acme/b", lifecycle: restarting("@acme/a") },
      {
        type: "@acme/c",
        lifecycle: {
          states: ["idle", "done"],
          initial: "idle",
          final: ["done"],
          transitions: { finish: { from: ["idle"], to: "done" } },
          triggers: [reaching("busy", "finish", "@acme/a")],
        },
      },
    ]),
    [],
  );
});

Deno.test("lifecycleFindings: a transition limit ends a loop unless the loop resets its count", () => {
  const limited = (resetOn?: string[]) =>
    lifecycleFindings([
      {
        type: "@acme/a",
        lifecycle: restarting("@acme/b", {
          states: ["idle", "busy", "parked"],
          final: ["parked"],
          transitions: {
            start: {
              from: ["idle"],
              to: "busy",
              limit: { times: 3, then: "parked", ...(resetOn && { resetOn }) },
            },
            reset: { from: ["busy"], to: "idle" },
          },
        }),
      },
      { type: "@acme/b", lifecycle: restarting("@acme/a") },
    ]);
  assertEquals(limited(), []);
  assertEquals(limited(["parked"]), []);
  assertEquals(limited(["idle"]), RESTART_LOOP);
});

Deno.test("lifecycleFindings: a loop through the state a used-up limit moves to is reported", () => {
  assertEquals(
    lifecycleFindings([
      {
        type: "@acme/a",
        lifecycle: restarting("@acme/b", {
          states: ["idle", "busy", "parked"],
          transitions: {
            start: {
              from: ["idle"],
              to: "busy",
              limit: { times: 3, then: "parked" },
            },
            reset: { from: ["busy", "parked"], to: "idle" },
          },
          triggers: [
            reaching("busy", "reset"),
            reaching("parked", "reset"),
            reaching("busy", "start", "@acme/b"),
          ],
        }),
      },
      {
        type: "@acme/b",
        lifecycle: restarting("@acme/a", {
          triggers: [
            reaching("busy", "reset"),
            reaching("parked", "start", "@acme/a"),
          ],
        }),
      },
    ]).map((f) => f.message),
    [
      'Triggers fire each other forever across types: @acme/a "parked" -> @acme/b "busy" -> @acme/a "parked".',
    ],
  );
});

Deno.test("lifecycleFindings: a lifecycle without timers or triggers has nothing to report", () => {
  assertEquals(
    lifecycleFindings([{ type: "@acme/change", lifecycle: lifecycle() }]),
    [],
  );
});

const CHANGE = ModelType.create("@acme/change");

function signalling(workflow: string, scope?: string): LifecycleTrigger {
  return {
    on: { transition: { to: "done" } },
    signal: { workflow, key: "go", ...(scope === undefined ? {} : { scope }) },
  };
}

function attachment(
  extra: Partial<LifecycleAttachment>,
): LifecycleAttachment {
  return { sourcePath: "a.ts", owner: "@acme/a", ...extra };
}

Deno.test("declaredSignalTriggers: lists a type's own signal triggers, leaving out run triggers", () => {
  assertEquals(
    declaredSignalTriggers(
      [CHANGE],
      () =>
        lifecycle({
          triggers: [
            { on: { schedule: "0 9 * * *" }, run: "submit" },
            signalling("deploy"),
          ],
        }),
      () => [],
    ),
    [{
      type: "@acme/change",
      label: "self reaching done -> signal deploy/go",
      workflow: "deploy",
      key: "go",
    }],
  );
});

Deno.test("declaredSignalTriggers: lists every usable attached lifecycle's triggers, and none of a refused one", () => {
  const triggers = declaredSignalTriggers(
    [CHANGE],
    () => undefined,
    () => [
      attachment({ lifecycle: lifecycle({ triggers: [signalling("one")] }) }),
      attachment({ lifecycle: lifecycle({ triggers: [signalling("two")] }) }),
      attachment({
        lifecycle: lifecycle({ triggers: [signalling("three")] }),
        refusal: "invalid",
      }),
      attachment({}),
    ],
  );
  assertEquals(triggers.map((t) => t.workflow), ["one", "two"]);
});

Deno.test("declaredSignalTriggers: a type's own lifecycle leaves attached ones out, and triggers alike but for scope are listed once", () => {
  const triggers = declaredSignalTriggers(
    [CHANGE],
    () =>
      lifecycle({
        triggers: [
          signalling("deploy"),
          signalling("deploy", "${{ self.name }}"),
        ],
      }),
    () => [
      attachment({ lifecycle: lifecycle({ triggers: [signalling("one")] }) }),
    ],
  );
  assertEquals(triggers.map((t) => t.workflow), ["deploy"]);
});
