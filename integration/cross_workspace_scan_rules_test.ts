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

import { assert } from "@std/assert";
import { join } from "@std/path";
import {
  assertPinnedSet,
  ROOT,
  staticImportClosure,
} from "./arch_fitness_helpers.ts";

const SCAN_MODULES = [
  "src/domain/models/workspace_behavior_source.ts",
  "src/infrastructure/persistence/definition_file_parse.ts",
  "src/infrastructure/persistence/definition_scan_source.ts",
  "src/infrastructure/persistence/behavior_index.ts",
  "src/infrastructure/persistence/behavior_index_text.ts",
  "src/infrastructure/persistence/indexed_behavior_source.ts",
  "src/domain/workflows/workspace_workflow_source.ts",
  "src/infrastructure/persistence/workflow_file_parse.ts",
  "src/infrastructure/persistence/workflow_scan_source.ts",
];

const FORBIDDEN = [
  "src/domain/extensions/extension_loader.ts",
  "src/domain/extensions/extension_auto_resolver.ts",
  "src/domain/models/model.ts",
  "src/domain/models/models.ts",
  "src/domain/datastore/datastore_type_registry.ts",
  "src/cli/resolve_datastore.ts",
  "src/cli/datastore_expression_resolver.ts",
  "src/cli/repo_context.ts",
  "src/infrastructure/persistence/yaml_workflow_repository.ts",
];

// Only what loads counts here: every libswamp generator names LibSwampContext
// and SwampError, whose type-only imports reach these modules and load nothing.
const SERVICE_MODULES = [
  "src/libswamp/workspace/cross_workspace_search.ts",
  "src/libswamp/workspace/cross_workspace_scan.ts",
  "src/libswamp/workspace/cross_workspace_workflow_search.ts",
];

async function forbiddenReached(
  entry: string,
  options: { runtimeOnly?: boolean } = {},
): Promise<string[]> {
  const closure = await staticImportClosure(entry, options);
  return FORBIDDEN.filter((module) => closure.has(module))
    .map((module) => `${entry} -> ${module}`);
}

Deno.test("cross-workspace scan: no scan module reaches the extension loader or the datastore resolver", async () => {
  const reaching: string[] = [];
  for (const entry of SCAN_MODULES) {
    reaching.push(...await forbiddenReached(entry));
  }
  assertPinnedSet(
    reaching,
    [],
    "cross-workspace scan modules whose static import closure reaches an extension loader, registry or datastore resolver",
    "A scan reads another, possibly untrusted, workspace's YAML and nothing\n" +
      "else: loading its extensions or resolving its datastore would run its\n" +
      "code. Move what the scan needs out of the module that pulls these in.",
  );
});

Deno.test("cross-workspace scan: the rule sees every module and catches one that reaches the auto-resolver", async () => {
  for (const module of [...SCAN_MODULES, ...FORBIDDEN]) {
    const stat = await Deno.stat(join(ROOT, module));
    assert(stat.isFile, `${module} exists`);
  }
  const entry = "src/infrastructure/persistence/yaml_definition_repository.ts";
  assert(
    (await forbiddenReached(entry)).includes(
      `${entry} -> src/domain/extensions/extension_auto_resolver.ts`,
    ),
    "yaml_definition_repository.ts reaches the auto-resolver, so the check must report it",
  );
});

Deno.test("cross-workspace search: the service never loads the extension loader, the datastore resolver or repo context", async () => {
  const reaching: string[] = [];
  for (const entry of SERVICE_MODULES) {
    reaching.push(...await forbiddenReached(entry, { runtimeOnly: true }));
  }
  assertPinnedSet(
    reaching,
    [],
    "cross-workspace search modules whose runtime import closure reaches an extension loader, registry, datastore resolver or repo context",
    "The search reaches another workspace only through WorkspaceBehaviorSource;\n" +
      "loading that workspace's extensions, datastore or repo context would run\n" +
      "its code. Move what the service needs out of the module that pulls these in.",
  );
});

Deno.test("cross-workspace search: the runtime rule sees the service and catches a module that loads the auto-resolver", async () => {
  for (const module of SERVICE_MODULES) {
    const stat = await Deno.stat(join(ROOT, module));
    assert(stat.isFile, `${module} exists`);
  }
  const entry = "src/cli/direct_type_resolver.ts";
  assert(
    (await forbiddenReached(entry, { runtimeOnly: true })).includes(
      `${entry} -> src/domain/extensions/extension_auto_resolver.ts`,
    ),
    "direct_type_resolver.ts loads the auto-resolver, so the runtime check must report it",
  );
});
