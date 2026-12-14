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
import type { LifecycleDefinition } from "./lifecycle.ts";
import { lifecycleFindings } from "./lifecycle_doctor.ts";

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

Deno.test("lifecycleFindings: triggers that fire each other across types are a cycle; a loop inside one type is left to the load check", () => {
  const two = (
    watched: string,
    to: string,
    run: string,
  ): LifecycleDefinition => ({
    states: ["idle", "busy"],
    initial: "idle",
    final: [],
    transitions: {
      start: { from: ["idle"], to: "busy" },
      stop: { from: ["busy"], to: "idle" },
    },
    triggers: [{
      on: {
        transition: { type: watched, to, target: "${{ self.name }}" },
      },
      run,
    }],
  });
  const findings = lifecycleFindings([
    { type: "@acme/a", lifecycle: two("@acme/b", "busy", "start") },
    { type: "@acme/b", lifecycle: two("@acme/a", "busy", "start") },
  ]);
  assertEquals(findings, [{
    kind: "trigger_cycle",
    type: "@acme/a",
    message:
      'Triggers fire each other forever across types: @acme/a "busy" -> @acme/b "busy" -> @acme/a "busy".',
  }]);
  assertEquals(
    lifecycleFindings([{
      type: "@acme/a",
      lifecycle: two("@acme/a", "busy", "start"),
    }]),
    [],
  );
});

Deno.test("lifecycleFindings: a lifecycle without timers or triggers has nothing to report", () => {
  assertEquals(
    lifecycleFindings([{ type: "@acme/change", lifecycle: lifecycle() }]),
    [],
  );
});
