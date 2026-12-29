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
import fc from "fast-check";
import { vaultlessRefusingEvaluate } from "../expressions/expression_evaluation_service.ts";
import { valueHoldsDelimiter } from "../expressions/expression_parser.ts";
import { RESERVED_PAYLOAD_KEYS } from "../signal_form.ts";
import { lifecycleExpressionRoot } from "./lifecycle_requires.ts";
import { evaluateSignal, signalIssues } from "./lifecycle_signal.ts";

const evaluate = (payload: Record<string, unknown>, owner = "alice") =>
  evaluateSignal(
    { workflow: "deploy", key: "ready", payload },
    {
      self: {
        id: "b1",
        name: "change-1",
        version: 1,
        tags: {},
        globalArguments: { owner },
      },
      lifecycle: lifecycleExpressionRoot("approved", undefined),
    },
    vaultlessRefusingEvaluate(),
  );

const arbText = fc.oneof(
  fc.string(),
  fc.constantFrom("${{ self.name }}", "a ${{ self.name }}", "${{", "${{ x"),
);

Deno.test("evaluateSignal: a payload of JSON literals is sent unchanged", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.dictionary(fc.string(), fc.jsonValue()),
      async (generated) => {
        // as a definition stores it, so a negative zero is already a zero
        const payload = JSON.parse(JSON.stringify(generated));
        fc.pre(!valueHoldsDelimiter(payload));
        assertEquals(await evaluate(payload), { kind: "ready", payload });
      },
    ),
  );
});

Deno.test("evaluateSignal: a ready payload never holds expression text, wherever it came from", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.dictionary(arbText, fc.oneof(arbText, fc.array(arbText))),
      arbText,
      async (generated, owner) => {
        const outcome = await evaluate(
          { ...generated, owner: "${{ self.globalArguments.owner }}" },
          owner,
        );
        assertEquals(
          outcome.kind === "ready" && valueHoldsDelimiter(outcome.payload),
          false,
        );
      },
    ),
  );
});

const INPUTS = {
  self: { id: "b1", name: "n", version: 1, tags: {}, globalArguments: {} },
  lifecycle: { state: "s", previousState: null, since: null, counts: {} },
};

const arbExpressionText = fc.oneof(
  fc.string(),
  fc.constantFrom(
    "${{ self.name }}",
    " ${{ lifecycle.state }} ",
    "a ${{ self.name }}",
    "${{ self.data.x }}",
    "${{ env.HOME }}",
    "${{ self. }}",
    "${{",
  ),
);
const arbPayload = fc.dictionary(
  arbExpressionText,
  fc.letrec((tie) => ({
    value: fc.oneof(
      { maxDepth: 4 },
      arbExpressionText,
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
      fc.array(tie("value"), { maxLength: 3 }),
      fc.dictionary(arbExpressionText, tie("value"), { maxKeys: 3 }),
    ),
  })).value,
  { maxKeys: 4 },
);

const holdsReservedKey = (value: unknown): boolean =>
  value !== null && typeof value === "object" &&
  Object.entries(value).some(([key, item]) =>
    RESERVED_PAYLOAD_KEYS.includes(key) || holdsReservedKey(item)
  );

Deno.test("signalIssues: a payload it accepts evaluates to plain data, and one it refuses for its expressions never leaves", async () => {
  await fc.assert(fc.asyncProperty(arbPayload, async (value) => {
    const signal = { workflow: "w", key: "k", payload: value };
    // delivery refuses these, not the evaluation
    fc.pre(!holdsReservedKey(value));
    const accepted = signalIssues(signal).length === 0;
    const evaluated = await evaluateSignal(
      signal,
      INPUTS,
      vaultlessRefusingEvaluate(),
    );
    assertEquals(evaluated.kind === "ready", accepted);
    if (evaluated.kind === "ready") {
      assert(!valueHoldsDelimiter(evaluated.payload));
    }
  }));
});

Deno.test("signalIssues: a payload with no expression in it is accepted and sent as declared", async () => {
  await fc.assert(fc.asyncProperty(arbPayload, async (value) => {
    fc.pre(!valueHoldsDelimiter(value) && !holdsReservedKey(value));
    const signal = { workflow: "w", key: "k", payload: value };
    assertEquals(signalIssues(signal), []);
    const evaluated = await evaluateSignal(
      signal,
      INPUTS,
      vaultlessRefusingEvaluate(),
    );
    assertEquals(evaluated, { kind: "ready", payload: value });
  }));
});
