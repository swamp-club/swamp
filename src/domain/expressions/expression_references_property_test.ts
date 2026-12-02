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
import fc from "fast-check";
import { CelEvaluator } from "../../infrastructure/cel/cel_evaluator.ts";
import {
  analyzeExpression,
  MODEL_SCOPED_DATA_ACCESSORS,
  type SyncDataRead,
} from "./expression_references.ts";

const modelName = fc.stringMatching(/^[a-z][a-z0-9]{0,6}(-[a-z0-9]{1,4})?$/);
/**
 * CEL does not parse these words as a member name after `model.`, so dot
 * access to them fails closed (pinned in expression_references_test.ts).
 */
const CEL_NON_MEMBER_WORDS = new Set(["in", "true", "false", "null"]);
const dotAccessibleName = modelName.filter((n) => !CEL_NON_MEMBER_WORDS.has(n));
const accessor = fc.constantFrom(...MODEL_SCOPED_DATA_ACCESSORS);

const computed = fc.oneof(
  fc.constantFrom(
    "inputs.target",
    "self.globalArguments.target",
    'env.TARGET + ""',
  ),
  modelName.map((n) => `"${n}" + inputs.suffix`),
  modelName.map((n) => `inputs.flag ? "${n}" : "other"`),
);

Deno.test("analyzeExpression: a literal model argument is a data target, never data-wide", () => {
  fc.assert(
    fc.property(modelName, accessor, (name, fn) => {
      const r = analyzeExpression(`data.${fn}("${name}", "spec")`);
      assertEquals([...r.dataTargets], [name]);
      assertEquals(r.dataWide, false);
    }),
  );
});

Deno.test("analyzeExpression: any computed model argument is data-wide", () => {
  fc.assert(
    fc.property(computed, accessor, (arg, fn) => {
      assertEquals(
        analyzeExpression(`data.${fn}(${arg}, "spec")`).dataWide,
        true,
      );
    }),
  );
});

Deno.test("analyzeExpression: whitespace does not change the analysis", () => {
  const space = fc.stringMatching(/^[ \t\n]{0,3}$/);
  fc.assert(
    fc.property(modelName, accessor, space, space, (name, fn, a, b) => {
      const plain = analyzeExpression(`data.${fn}("${name}", "spec")`);
      const spaced = analyzeExpression(
        `${a}data${b}.${fn}(${a}"${name}"${b},"spec"${a})${b}`,
      );
      assertEquals([...spaced.dataTargets], [...plain.dataTargets]);
      assertEquals(spaced.dataWide, plain.dataWide);
    }),
  );
});

Deno.test("analyzeExpression: hyphenated dot access and bracket access agree", () => {
  fc.assert(
    fc.property(dotAccessibleName, (name) => {
      const dot = analyzeExpression(`model.${name}.resource.spec.x`);
      const bracket = analyzeExpression(`model["${name}"].resource.spec.x`);
      assertEquals([...dot.dataTargets], [name]);
      assertEquals([...bracket.dataTargets], [name]);
    }),
  );
});

type ResourceMap = Record<
  string,
  Record<string, { attributes: { v: number } }>
>;

const specKey = fc.constantFrom("a", "b", "c");
const instanceKey = fc.constantFrom("x", "y", "z");
const resourceMap: fc.Arbitrary<ResourceMap> = fc.dictionary(
  specKey,
  fc.dictionary(
    instanceKey,
    fc.integer({ min: 0, max: 99 }).map((v) => ({ attributes: { v } })),
  ),
);

const R = "model.big.resource";
const selectionExpression: fc.Arbitrary<string> = fc.oneof(
  fc.tuple(specKey, instanceKey).map(([s, i]) => `${R}.${s}.${i}.attributes.v`),
  fc.tuple(specKey, instanceKey).map(([s, i]) =>
    `${R}["${s}"]["${i}"].attributes.v`
  ),
  fc.tuple(specKey, instanceKey).map(([s, i]) =>
    `${R}[?"${s}"][?"${i}"].?attributes.?v.orValue(-1)`
  ),
  fc.tuple(specKey, instanceKey).map(([s, i]) =>
    `${R}["${s}"][["${i}"][0]].attributes.v`
  ),
  fc.tuple(specKey, instanceKey).map(([s, i]) =>
    `${R}[["${s}"][0]]["${i}"].attributes.v`
  ),
  specKey.map((s) => `${R}["${s}"].map(k, ${R}["${s}"][k].attributes.v)`),
  specKey.map((s) => `${R}.${s}.map(k, ${R}.${s}[k].attributes.v)`),
  fc.constant(`${R}.map(s, ${R}[s].map(k, ${R}[s][k].attributes.v))`),
  fc.tuple(specKey, instanceKey).map(([s, i]) =>
    `cel.bind(r, ${R}["${s}"], r["${i}"].attributes.v)`
  ),
  specKey.map((s) => `cel.bind(r, ${R}, r["${s}"].x.attributes.v)`),
  fc.tuple(specKey, instanceKey).map(([s, i]) => `"${i}" in ${R}["${s}"]`),
  specKey.map((s) => `has(${R}.${s})`),
  fc.constant(`${R}.size()`),
  fc.tuple(specKey, instanceKey).map(([s, i]) =>
    `[${R}["${s}"]["${i}"]][0].attributes.v`
  ),
);
const expression = fc.array(selectionExpression, {
  minLength: 1,
  maxLength: 3,
}).map((parts) => `[${parts.join(", ")}]`);

/** what a lazy datastore holds when only the read set was downloaded */
function downloadedOnly(
  map: ResourceMap,
  read: SyncDataRead | undefined,
): ResourceMap {
  const pruned: ResourceMap = {};
  for (const [spec, instances] of Object.entries(map)) {
    pruned[spec] = {};
    for (const [instance, record] of Object.entries(instances)) {
      const kept = read !== undefined && (read.allResources ||
        read.resourceSpecs.has(spec) ||
        (read.resourceInstances.get(spec)?.has(instance) ?? false));
      pruned[spec][instance] = kept
        ? record
        : { attributes: {} as { v: number } };
    }
  }
  return pruned;
}

async function outcome(
  evaluator: CelEvaluator,
  cel: string,
  resource: ResourceMap,
): Promise<unknown> {
  try {
    return await evaluator.evaluateAsync(cel, {
      model: { big: { resource } },
    });
  } catch (error) {
    return { failed: error instanceof Error ? error.message : String(error) };
  }
}

Deno.test("analyzeExpression: an expression reads the same with only its resource read set downloaded", async () => {
  const evaluator = new CelEvaluator();
  await fc.assert(
    fc.asyncProperty(resourceMap, expression, async (map, cel) => {
      const read = analyzeExpression(cel).syncDataReads.get("big");
      assertEquals(
        await outcome(evaluator, cel, downloadedOnly(map, read)),
        await outcome(evaluator, cel, map),
        cel,
      );
    }),
    { numRuns: 300 },
  );
});
