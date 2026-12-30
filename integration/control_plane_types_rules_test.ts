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

/**
 * control-plane records are owned by the access kind and unreadable from
 * expressions, both keyed on CONTROL_PLANE_MODEL_TYPES; a swamp/* type left out
 * would store records a data:* grant reaches
 */

import { assertEquals } from "@std/assert";
import { relative } from "@std/path";
import {
  assertPinnedSet,
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
  toPosixPath,
} from "./arch_fitness_helpers.ts";
import {
  CONTROL_PLANE_MODEL_TYPES,
  TYPES_NAMED_WITHIN_TYPE,
} from "../src/domain/models/control_plane_types.ts";
import { modelRegistry } from "../src/domain/models/models.ts";

/** Built-in swamp/* types that hold user data; each holds no secret material. */
const USER_DATA_SWAMP_TYPES: readonly string[] = [
  "swamp/serve-member",
  "swamp/serve-share",
];

const SWAMP_TYPE_DEFINITION = /ModelType\.create\(\s*["'](swamp\/[^"']+)["']/g;

Deno.test("control-plane types: every built-in swamp/* model type is in CONTROL_PLANE_MODEL_TYPES", async () => {
  const found: string[] = [];
  for await (const file of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(file);
    for (const match of source.matchAll(SWAMP_TYPE_DEFINITION)) {
      if (USER_DATA_SWAMP_TYPES.includes(match[1])) continue;
      if (!CONTROL_PLANE_MODEL_TYPES.includes(match[1])) {
        found.push(`${toPosixPath(relative(SRC_DIR, file))}: ${match[1]}`);
      }
    }
  }
  assertEquals(
    found,
    [],
    "These built-in swamp/* types are missing from CONTROL_PLANE_MODEL_TYPES",
  );
});

Deno.test("control-plane types: each listed type is defined by a built-in model", async () => {
  const defined = new Set<string>();
  for await (const file of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(file);
    for (const match of source.matchAll(SWAMP_TYPE_DEFINITION)) {
      defined.add(match[1]);
    }
  }
  assertEquals(
    CONTROL_PLANE_MODEL_TYPES.filter((type) => !defined.has(type)),
    [],
  );
});

function registeredSwampTypesOutsideTheLists(): string[] {
  return modelRegistry.types()
    .map((type) => type.normalized)
    .filter((type) => type.startsWith("swamp/"))
    .filter((type) =>
      !CONTROL_PLANE_MODEL_TYPES.includes(type) &&
      !USER_DATA_SWAMP_TYPES.includes(type)
    );
}

Deno.test("control-plane types: every registered built-in swamp/* type is in CONTROL_PLANE_MODEL_TYPES", () => {
  // The source scan above only sees literal type strings; the registry sees
  // every built-in type however it is defined.
  assertEquals(registeredSwampTypesOutsideTheLists(), []);
});

Deno.test("control-plane types: none has global arguments, so a run-only one never applies to them", () => {
  assertEquals(
    CONTROL_PLANE_MODEL_TYPES.filter((type) =>
      modelRegistry.get(type)?.globalArguments !== undefined
    ),
    [],
  );
});

Deno.test("control-plane types: models.ts registers swamp/serve-member like the other built-in types", () => {
  assertEquals(modelRegistry.has("swamp/serve-member"), true);
  assertEquals(modelRegistry.isBuiltIn("swamp/serve-member"), true);
  assertEquals(modelRegistry.has("swamp/serve-share"), true);
  assertEquals(modelRegistry.isBuiltIn("swamp/serve-share"), true);
  assertEquals(registeredSwampTypesOutsideTheLists(), []);
});

/**
 * Looked up by type and name somewhere, yet held against every type: nothing
 * creates one through that lookup.
 */
const LOOKED_UP_BY_TYPE_BUT_NOT_LISTED: readonly string[] = [
  // only `worker token create` makes one, and it looks the name up across
  // types; every other caller acts on a token it found, or on none
  "swamp/enrollment-token",
];

/**
 * Lookups by a type only the caller knows. A caller that creates through one
 * passes a listed type: the gateway, the dispatcher and the member records
 * name theirs where they call these. The others only read.
 */
const LOOKUPS_BY_A_TYPE_PASSED_IN: readonly string[] = [
  "src/domain/models/model_lookup.ts: findByName type",
  "src/domain/workflows/execution_service.ts: findByName modelType",
  "src/infrastructure/datastore_v3/trusted_evaluations.ts: findByName type",
  // reads an evaluated copy; nothing is created through it
  "src/infrastructure/persistence/yaml_evaluated_definition_repository.ts: findByName type",
  "src/libswamp/access/run_deps.ts: findByName type",
  "src/libswamp/worker/run_deps.ts: findByName type",
  "src/serve/capability_service.ts: findByName type",
  "src/serve/commit_read_filter.ts: findByName type",
  "src/serve/dispatch_service.ts: definitionType ModelType.create(input.typeArg)",
  "src/serve/federation/member_record_store.ts: definitionType type",
  "src/serve/lifecycle_trigger_target_resolver.ts: findByName modelType",
  "src/serve/worker_gateway.ts: definitionType ModelType.create(input.typeArg)",
];

/** the arguments of the call whose `(` is at `open` */
function callArguments(source: string, open: number): string[] {
  const args = [""];
  let depth = 0;
  for (let i = open + 1; i < source.length; i++) {
    const c = source[i];
    if (c === ")" && depth === 0) break;
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth--;
    if (c === "," && depth === 0) args.push("");
    else args[args.length - 1] += c;
  }
  return args.map((arg) => arg.trim()).filter((arg) => arg !== "");
}

/** every definition lookup scoped to a type: by constant, or by expression */
async function lookupsByType() {
  const valueOf = new Map<string, string>();
  const constants = new Set<string>();
  const passedIn = new Set<string>();
  for await (const file of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(file);
    for (
      const [, name, value] of source.matchAll(
        /const (\w+) = ModelType\.create\(\s*["'](swamp\/[^"']+)["']/g,
      )
    ) {
      valueOf.set(name, value);
    }
    const note = (kind: string, type: string) => {
      if (/^[A-Z][A-Z_]*$/.test(type)) constants.add(type);
      else passedIn.add(`${repoRelative(file)}: ${kind} ${type}`);
    };
    // a data lookup of this name also takes the model's id, a vault's no type
    for (const match of source.matchAll(/\.findByName\(/g)) {
      const args = callArguments(source, match.index + match[0].length - 1);
      if (args.length === 2 && /type/i.test(args[0])) {
        note("findByName", args[0]);
      }
    }
    for (
      const [, type] of source.matchAll(
        /[{,]\s*definitionType: ((?:[\w.]+)(?:\([^)]*\))?),?\s*\}/g,
      )
    ) {
      note("definitionType", type);
    }
    // what the gateway's and the dispatcher's runners are asked to run
    if (repoRelative(file).startsWith("src/serve/")) {
      for (
        const [, type] of source.matchAll(
          /\btypeArg: ([A-Z][A-Z_]*)\.normalized/g,
        )
      ) {
        constants.add(type);
      }
    }
  }
  return {
    types: new Set([...constants].map((name) => valueOf.get(name) ?? name)),
    passedIn: [...passedIn],
  };
}

Deno.test("control-plane types: a type looked up by type and name is in TYPES_NAMED_WITHIN_TYPE, or exempt for a stated reason", async () => {
  const { types } = await lookupsByType();
  assertPinnedSet(
    [...types],
    [...TYPES_NAMED_WITHIN_TYPE, ...LOOKED_UP_BY_TYPE_BUT_NOT_LISTED],
    "Types whose definitions are looked up by type and name",
    "A create of such a type does not see a definition of another type holding\n" +
      "its name, so the commit would refuse it for good, or recovery drop it. List the type in\n" +
      "TYPES_NAMED_WITHIN_TYPE, or exempt it here with the reason.",
  );
  assertEquals(
    TYPES_NAMED_WITHIN_TYPE.filter((type) =>
      LOOKED_UP_BY_TYPE_BUT_NOT_LISTED.includes(type)
    ),
    [],
  );
});

Deno.test("control-plane types: definition lookups by a type passed in are pinned", async () => {
  const { passedIn } = await lookupsByType();
  assertPinnedSet(
    passedIn,
    LOOKUPS_BY_A_TYPE_PASSED_IN,
    "Definition lookups by a type passed in",
    "If anything is created through this lookup, each type passed to it belongs\n" +
      "in TYPES_NAMED_WITHIN_TYPE.",
  );
});
