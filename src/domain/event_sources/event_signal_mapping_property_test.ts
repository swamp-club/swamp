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

import { assert, assertEquals, assertThrows } from "@std/assert";
import fc from "fast-check";
import { vaultlessRefusingEvaluate } from "../expressions/expression_evaluation_service.ts";
import { valueHoldsDelimiter } from "../expressions/expression_parser.ts";
import { isIdempotencyKey } from "../workflows/signal_wait.ts";
import {
  eventIdempotencyKey,
  EventSignalMapping,
  eventSignalMappingProblems,
} from "./event_signal_mapping.ts";

Deno.test("eventIdempotencyKey: distinct source and event pairs never share a key", () => {
  fc.assert(
    fc.property(
      fc.tuple(fc.string(), fc.string()),
      fc.tuple(fc.string(), fc.string()),
      ([source, id], [otherSource, otherId]) => {
        const key = eventIdempotencyKey(source, id);
        assert(isIdempotencyKey(key));
        assertEquals(
          key === eventIdempotencyKey(otherSource, otherId),
          source === otherSource && id === otherId,
        );
      },
    ),
  );
});

Deno.test("EventSignalMapping.create: refuses exactly what eventSignalMappingProblems reports", () => {
  const text = fc.oneof(
    fc.string(),
    fc.constantFrom("${{ event.id }}", "${{ self.x }}", "${{", "ok"),
  );
  fc.assert(
    fc.property(
      fc.record({ workflow: text, key: text }, {
        requiredKeys: ["workflow", "key"],
      }),
      fc.record({
        filter: text,
        scope: text,
        payload: fc.dictionary(fc.string(), fc.jsonValue()),
      }, { requiredKeys: [] }),
      (required, optional) => {
        const data = { ...required, ...optional } as {
          workflow: string;
          key: string;
        };
        if (eventSignalMappingProblems(data).length === 0) {
          EventSignalMapping.create(data);
        } else {
          assertThrows(() => EventSignalMapping.create(data));
        }
      },
    ),
  );
});

Deno.test("EventSignalMapping.map: no text of an event ever reaches the signal as an expression", async () => {
  const mapping = EventSignalMapping.create({
    workflow: "w",
    key: "k",
    payload: { value: "${{ event.body }}" },
  });
  const text = fc.oneof(
    fc.string(),
    fc.constantFrom("${{ event.id }}", "a ${{ 1 }} b", "${{"),
  );
  await fc.assert(
    fc.asyncProperty(text, async (body) => {
      const mapped = await mapping.map(
        "s",
        { id: "1", body, attributes: {} },
        vaultlessRefusingEvaluate(),
      );
      assertEquals(
        mapped,
        valueHoldsDelimiter(body)
          ? { kind: "failed", message: (mapped as { message: string }).message }
          : { kind: "signal", payload: { value: body } },
      );
    }),
  );
});
