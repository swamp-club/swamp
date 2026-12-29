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
import { z } from "zod";
import { Definition } from "../domain/definitions/definition.ts";
import { ExpressionEvaluationService } from "../domain/expressions/expression_evaluation_service.ts";
import type { LifecycleTrigger } from "../domain/models/lifecycle.ts";
import { YamlDefinitionRepository } from "../infrastructure/persistence/yaml_definition_repository.ts";
import { createTriggerTargetResolver } from "./lifecycle_trigger_target_resolver.ts";
import type { TriggerTargetResolution } from "./lifecycle_trigger_target.ts";

const SOURCE_TYPE = "@acme/release";
const TARGET_TYPE = "@acme/change";
const KNOWN = ["change-a", "change-b"];

const SCHEMA = z.object({
  change: z.string(),
  changes: z.array(z.string()),
  count: z.number(),
  token: z.string().meta({ sensitive: true }),
  creds: z.object({ key: z.string().meta({ sensitive: true }) }),
});

async function resolve(
  target: string,
): Promise<{ result: TriggerTargetResolution; evaluated: number }> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-trigger-target-" });
  try {
    const pass = new ExpressionEvaluationService(
      new YamlDefinitionRepository(repoDir),
      repoDir,
    ).passEvaluatorFor(undefined, {
      location: "trigger.target",
      secretResult: "refuse",
    });
    let evaluated = 0;
    const resolver = createTriggerTargetResolver({
      evaluate: (cel, context) => {
        evaluated++;
        return pass.evaluateAsync(cel, context);
      },
      globalArgumentsSchema: (type) =>
        type === SOURCE_TYPE ? SCHEMA : undefined,
      findDefinitions: (_type, names) =>
        Promise.resolve(
          names.filter((n) => KNOWN.includes(n)).map((name) => ({
            id: `id-${name}`,
            name,
          })),
        ),
    });
    const trigger: LifecycleTrigger = {
      on: { transition: { type: SOURCE_TYPE, to: "shipped", target } },
      run: "close",
    };
    const result = await resolver({
      trigger,
      targetType: TARGET_TYPE,
      source: {
        id: "rel-1",
        name: "release-1",
        type: SOURCE_TYPE,
        version: 3,
        record: {
          state: "shipped",
          previousState: "ready",
          method: "ship",
          lifecycleOwner: SOURCE_TYPE,
          transitionedAt: "2026-12-14T00:00:00.000Z",
        },
        definition: Definition.create({
          name: "release-1",
          tags: { team: "change-b" },
          globalArguments: {
            change: "change-a",
            changes: ["change-a", "change-b", "change-a", "gone"],
            count: 2,
            token: "change-a",
            creds: { key: "change-b" },
          },
        }),
      },
    });
    return { result, evaluated };
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

Deno.test("trigger target: a name from the source behavior targets that definition", async () => {
  assertEquals((await resolve("${{ self.globalArguments.change }}")).result, {
    kind: "targets",
    targets: [{ id: "id-change-a", name: "change-a" }],
    missing: [],
  });
  assertEquals((await resolve("${{ self.tags.team }}")).result, {
    kind: "targets",
    targets: [{ id: "id-change-b", name: "change-b" }],
    missing: [],
  });
});

Deno.test("trigger target: a list is de-duplicated, and a name with no definition is reported missing", async () => {
  assertEquals((await resolve("${{ self.globalArguments.changes }}")).result, {
    kind: "targets",
    targets: [
      { id: "id-change-a", name: "change-a" },
      { id: "id-change-b", name: "change-b" },
    ],
    missing: ["gone"],
  });
});

Deno.test("trigger target: an empty list targets nothing", async () => {
  assertEquals((await resolve("${{ [] }}")).result, {
    kind: "targets",
    targets: [],
    missing: [],
  });
});

Deno.test("trigger target: a result that is not a name or a list of names is refused as target_invalid", async () => {
  for (
    const target of [
      "${{ self.globalArguments.count }}",
      '${{ ["change-a", 1] }}',
      '${{ "" }}',
      "${{ self.tags }}",
    ]
  ) {
    const { result } = await resolve(target);
    assertEquals(
      result.kind === "refused" && result.reason,
      "target_invalid",
      target,
    );
  }
});

Deno.test("trigger target: an expression that fails to evaluate is refused as target_failed", async () => {
  for (
    const target of [
      "${{ self.globalArguments.absent.deeper }}",
      "${{ self.globalArguments.change + 1 }}",
    ]
  ) {
    const { result } = await resolve(target);
    assertEquals(
      result.kind === "refused" && result.reason,
      "target_failed",
      target,
    );
  }
});

Deno.test("trigger target: reading any root but self is refused before anything is evaluated", async () => {
  for (
    const [target, root] of [
      ['${{ vault.get("prod", "token") }}', "vault"],
      ["${{ env.CHANGE }}", "env"],
      ['${{ data.latest("other", "state").attributes.name }}', "data"],
      ["${{ model.other.input.name }}", "model"],
      ["${{ inputs.change }}", "inputs"],
    ]
  ) {
    const { result, evaluated } = await resolve(target);
    assertEquals(evaluated, 0, target);
    if (result.kind !== "refused") throw new Error(`${target}: not refused`);
    assertEquals(result.reason, "target_failed");
    assertStringIncludes(result.message, root);
  }
});

Deno.test("trigger target: a sensitive global argument, or one holding a sensitive part, is never visible to a target", async () => {
  for (
    const target of [
      "${{ self.globalArguments.token }}",
      "${{ self.globalArguments.creds.key }}",
    ]
  ) {
    const { result } = await resolve(target);
    assertEquals(
      result.kind === "refused" && result.reason,
      "target_failed",
      target,
    );
  }
  assertEquals(
    (await resolve(
      '${{ has(self.globalArguments.token) ? "change-a" : "change-b" }}',
    ))
      .result,
    {
      kind: "targets",
      targets: [{ id: "id-change-b", name: "change-b" }],
      missing: [],
    },
  );
});

Deno.test("trigger target: text that is not one expression is refused as target_invalid", async () => {
  for (const target of ["change-a", "${{ self.name }} and ${{ self.id }}"]) {
    const { result, evaluated } = await resolve(target);
    assertEquals(evaluated, 0, target);
    assertEquals(
      result.kind === "refused" && result.reason,
      "target_invalid",
      target,
    );
  }
});

Deno.test("trigger target: a name is looked up without the spaces around it", async () => {
  assertEquals((await resolve('${{ " change-a " }}')).result, {
    kind: "targets",
    targets: [{ id: "id-change-a", name: "change-a" }],
    missing: [],
  });
});
