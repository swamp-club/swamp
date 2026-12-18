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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { vaultlessRefusingEvaluate } from "../expressions/expression_evaluation_service.ts";
import type { LifecycleSignal } from "./lifecycle.ts";
import { evaluateSignal, type SignalInputs } from "./lifecycle_signal.ts";

const INPUTS: SignalInputs = {
  self: {
    id: "b1",
    name: "change-1",
    version: 3,
    tags: { team: "ops" },
    globalArguments: {
      owner: "alice",
      size: 4,
      nested: { on: true },
      late: "${{ data.latest('x', 'y') }}",
    },
  },
  lifecycle: {
    state: "approved",
    previousState: "review",
    since: "2026-12-14T09:00:00.000Z",
    counts: { retry: 2 },
  },
};

const evaluate = (
  signal: Omit<LifecycleSignal, "workflow" | "key">,
) =>
  evaluateSignal(
    { workflow: "deploy", key: "ready", ...signal },
    INPUTS,
    vaultlessRefusingEvaluate(),
  );

Deno.test("evaluateSignal: literals pass through and expressions give plain values at any depth", async () => {
  assertEquals(
    await evaluate({
      scope: "${{ self.name }}",
      payload: {
        text: "plain",
        none: null,
        owner: "${{ self.globalArguments.owner }}",
        size: "${{ self.globalArguments.size + 1 }}",
        at: "${{ timestamp(lifecycle.since) }}",
        deep: { list: ["${{ lifecycle.counts.retry }}", false] },
        whole: "${{ self.globalArguments.nested }}",
      },
    }),
    {
      kind: "ready",
      scope: "change-1",
      payload: {
        text: "plain",
        none: null,
        owner: "alice",
        size: 5,
        at: "2026-12-14T09:00:00.000Z",
        deep: { list: [2, false] },
        whole: { on: true },
      },
    },
  );
});

Deno.test("evaluateSignal: no scope and no payload give an empty payload and no scope", async () => {
  assertEquals(await evaluate({}), { kind: "ready", payload: {} });
});

Deno.test("evaluateSignal: a root other than self and lifecycle, or the behavior's data, fails", async () => {
  for (const root of ["env.HOME", "vault.get('a', 'b')", "args.x", "data.x"]) {
    const outcome = await evaluate({ payload: { v: `\${{ ${root} }}` } });
    assertEquals(outcome.kind === "failed" && outcome.code, "payload_failed");
    assertStringIncludes(
      outcome.kind === "failed" ? outcome.message : "",
      "may read only self and lifecycle",
    );
  }
  const data = await evaluate({ payload: { v: "${{ self.data.x }}" } });
  assertEquals(data.kind === "failed" && data.code, "payload_failed");
});

Deno.test("evaluateSignal: expression text is never sent: mixed, malformed, in a key, or given by an argument", async () => {
  for (
    const payload of [
      { v: "change ${{ self.name }}" },
      { v: "${{ self. }}" },
      { "${{ self.name }}": 1 },
      { v: "${{ self.globalArguments.late }}" },
      { v: ["${{ self.globalArguments }}"] },
    ]
  ) {
    const outcome = await evaluate({ payload });
    assertEquals(
      outcome.kind === "failed" && outcome.code,
      "payload_failed",
      JSON.stringify(payload),
    );
  }
});

Deno.test("evaluateSignal: a number JSON cannot hold fails the payload", async () => {
  for (const cel of ["1152921504606846976", "1.0 / 0.0", "[0.0 / 0.0]"]) {
    const outcome = await evaluate({ payload: { v: `\${{ ${cel} }}` } });
    assertEquals(
      outcome.kind === "failed" && outcome.code,
      "payload_failed",
      cel,
    );
  }
});

Deno.test("evaluateSignal: a scope that is not a non-empty string, or fails, is refused", async () => {
  for (
    const scope of [
      "${{ self.version }}",
      "${{ '' }}",
      "${{ self.globalArguments.missing }}",
      "${{ self.globalArguments.late }}",
      "${{ env.HOME }}",
    ]
  ) {
    const outcome = await evaluate({ scope });
    assertEquals(
      outcome.kind === "failed" && outcome.code,
      "scope_failed",
      scope,
    );
  }
});
