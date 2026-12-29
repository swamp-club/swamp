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
import { walk } from "@std/fs/walk";
import { join } from "@std/path";
import {
  collectFiles,
  findModuleReferences,
  parseBarrel,
} from "../scripts/unbarrel.ts";
import {
  assertPinnedSet,
  collectImportEdges,
  collectReferenceEdges,
  importsLayer,
  isUnder,
  repoRelative,
  resolveImport,
  ROOT,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

/**
 * Logging is a cross-cutting concern, not an infrastructure dependency.
 */
function isLoggingImport(filePath: string, importPath: string): boolean {
  return importsLayer(filePath, importPath, "infrastructure/logging");
}

/**
 * Tracing is a cross-cutting concern, not an infrastructure dependency.
 */
function isTracingImport(filePath: string, importPath: string): boolean {
  return importsLayer(filePath, importPath, "infrastructure/tracing");
}

function importsInfrastructure(filePath: string, importPath: string): boolean {
  if (!importsLayer(filePath, importPath, "infrastructure")) return false;
  if (isLoggingImport(filePath, importPath)) return false;
  if (isTracingImport(filePath, importPath)) return false;
  return true;
}

// pinned ratchet over the exact domain-to-infrastructure import edges, not a
// count or per-file, so a fixed violation cannot be traded for a new one;
// legacy debt that only shrinks
const PINNED_DOMAIN_INFRA_EDGES: readonly string[] = [
  "src/domain/access/policy_snapshot_loader.ts -> src/infrastructure/cel/cel_evaluator.ts",
  "src/domain/data/composite_data_query_service.ts -> src/infrastructure/persistence/catalog_store.ts",
  "src/domain/data/data_query_service.ts -> src/infrastructure/cel/cel_evaluator.ts",
  "src/domain/data/data_query_service.ts -> src/infrastructure/persistence/catalog_store.ts",
  "src/domain/data/data_record_mapper.ts -> src/infrastructure/persistence/catalog_store.ts",
  "src/domain/data/workflow_data_service.ts -> src/infrastructure/persistence/yaml_definition_repository.ts",
  "src/domain/expressions/expression_evaluation_service.ts -> src/infrastructure/cel/cel_evaluator.ts",
  "src/domain/expressions/expression_evaluation_service.ts -> src/infrastructure/persistence/yaml_definition_repository.ts",
  "src/domain/expressions/model_resolver.ts -> src/infrastructure/persistence/yaml_definition_repository.ts",
  "src/domain/expressions/model_resolver.ts -> src/infrastructure/persistence/yaml_output_repository.ts",
  "src/domain/expressions/model_resolver.ts -> src/infrastructure/vaults/vault_refresh.ts",
  "src/domain/extensions/bundle_location.ts -> src/infrastructure/persistence/canonicalize_path.ts",
  "src/domain/extensions/bundle_module.ts -> src/infrastructure/runtime/process_runtime.ts",
  "src/domain/extensions/datastore_kind_adapter.ts -> src/infrastructure/persistence/extension_catalog_store.ts",
  "src/domain/extensions/datastore_kind_adapter.ts -> src/infrastructure/persistence/paths.ts",
  "src/domain/extensions/extension.ts -> src/infrastructure/persistence/canonicalize_path.ts",
  "src/domain/extensions/extension.ts -> src/infrastructure/persistence/extension_catalog_store.ts",
  "src/domain/extensions/extension_loader.ts -> src/infrastructure/persistence/canonicalize_path.ts",
  "src/domain/extensions/extension_loader.ts -> src/infrastructure/persistence/extension_catalog_store.ts",
  "src/domain/extensions/extension_loader.ts -> src/infrastructure/persistence/extension_repository.ts",
  "src/domain/extensions/extension_loader.ts -> src/infrastructure/persistence/paths.ts",
  "src/domain/extensions/extension_loader.ts -> src/infrastructure/persistence/safe_path.ts",
  "src/domain/extensions/kind_adapter.ts -> src/infrastructure/persistence/extension_catalog_store.ts",
  "src/domain/extensions/loaded_bundles.ts -> src/infrastructure/runtime/process_runtime.ts",
  "src/domain/extensions/model_kind_adapter.ts -> src/infrastructure/persistence/canonicalize_path.ts",
  "src/domain/extensions/model_kind_adapter.ts -> src/infrastructure/persistence/extension_catalog_store.ts",
  "src/domain/extensions/model_kind_adapter.ts -> src/infrastructure/persistence/paths.ts",
  "src/domain/extensions/report_kind_adapter.ts -> src/infrastructure/persistence/extension_catalog_store.ts",
  "src/domain/extensions/report_kind_adapter.ts -> src/infrastructure/persistence/paths.ts",
  "src/domain/extensions/source.ts -> src/infrastructure/persistence/extension_catalog_store.ts",
  "src/domain/extensions/source_failure_recorder.ts -> src/infrastructure/persistence/extension_catalog_store.ts",
  "src/domain/extensions/source_location.ts -> src/infrastructure/persistence/canonicalize_path.ts",
  "src/domain/extensions/vault_kind_adapter.ts -> src/infrastructure/persistence/extension_catalog_store.ts",
  "src/domain/extensions/vault_kind_adapter.ts -> src/infrastructure/persistence/paths.ts",
  "src/domain/extensions/webhook_kind_adapter.ts -> src/infrastructure/persistence/extension_catalog_store.ts",
  "src/domain/extensions/webhook_kind_adapter.ts -> src/infrastructure/persistence/paths.ts",
  "src/domain/models/access/grant_model.ts -> src/infrastructure/cel/grant_condition_environment.ts",
  "src/domain/models/command/shell/shell_model.ts -> src/infrastructure/process/process_executor.ts",
  "src/domain/models/lifecycle_runs.ts -> src/infrastructure/runtime/process_runtime.ts",
  "src/domain/repo/primary_tool.ts -> src/infrastructure/persistence/repo_marker_repository.ts",
  "src/domain/repo/repo_service.ts -> src/infrastructure/assets/skill_assets.ts",
  "src/domain/repo/repo_service.ts -> src/infrastructure/persistence/atomic_write.ts",
  "src/domain/repo/repo_service.ts -> src/infrastructure/persistence/builtin_tool_skill_dirs_repository.ts",
  "src/domain/repo/repo_service.ts -> src/infrastructure/persistence/custom_tool_skill_dirs_repository.ts",
  "src/domain/repo/repo_service.ts -> src/infrastructure/persistence/custom_tools_repository.ts",
  "src/domain/repo/repo_service.ts -> src/infrastructure/persistence/paths.ts",
  "src/domain/repo/repo_service.ts -> src/infrastructure/persistence/repo_marker_repository.ts",
  "src/domain/repo/repo_service.ts -> src/infrastructure/persistence/telemetry_spool_migration.ts",
  "src/domain/repo/repo_service.ts -> src/infrastructure/persistence/upstream_extensions.ts",
  "src/domain/repo/skill_dirs.ts -> src/infrastructure/persistence/paths.ts",
  "src/domain/vaults/local_encryption_vault_provider.ts -> src/infrastructure/persistence/atomic_write.ts",
  "src/domain/vaults/local_encryption_vault_provider.ts -> src/infrastructure/persistence/paths.ts",
  "src/domain/vaults/local_encryption_vault_provider.ts -> src/infrastructure/persistence/safe_path.ts",
  "src/domain/vaults/local_encryption_vault_provider.ts -> src/infrastructure/security/file_security_check.ts",
  "src/domain/vaults/vault_service.ts -> src/infrastructure/persistence/jsonl_vault_audit_repository.ts",
  "src/domain/vaults/vault_service.ts -> src/infrastructure/persistence/yaml_vault_config_repository.ts",
  "src/domain/workflows/execution_service.ts -> src/infrastructure/cel/cel_evaluator.ts",
  "src/domain/workflows/execution_service.ts -> src/infrastructure/persistence/catalog_store.ts",
  "src/domain/workflows/execution_service.ts -> src/infrastructure/persistence/paths.ts",
  "src/domain/workflows/execution_service.ts -> src/infrastructure/persistence/repo_unit_of_work.ts",
  "src/domain/workflows/execution_service.ts -> src/infrastructure/persistence/unified_data_repository.ts",
  "src/domain/workflows/execution_service.ts -> src/infrastructure/persistence/yaml_definition_repository.ts",
  "src/domain/workflows/execution_service.ts -> src/infrastructure/persistence/yaml_evaluated_definition_repository.ts",
  "src/domain/workflows/execution_service.ts -> src/infrastructure/persistence/yaml_evaluated_workflow_repository.ts",
  "src/domain/workflows/execution_service.ts -> src/infrastructure/persistence/yaml_output_repository.ts",
  "src/domain/workflows/execution_service.ts -> src/infrastructure/stream/event_bridge.ts",
  "src/domain/workflows/execution_service.ts -> src/infrastructure/stream/merge.ts",
];

Deno.test(
  "collectImportEdges: domain→infrastructure imports match the pinned ratchet list",
  async () => {
    const edges = await collectImportEdges(
      join(SRC_DIR, "domain"),
      importsInfrastructure,
    );

    assertPinnedSet(
      edges,
      PINNED_DOMAIN_INFRA_EDGES,
      "Domain→Infrastructure imports",
      "The domain layer must not reach into infrastructure (dependency\n" +
        "inversion): define the port in the domain and implement it in\n" +
        "infrastructure instead. This list is frozen legacy debt — it may\n" +
        "shrink, never grow. Logging and tracing imports are exempt as\n" +
        "cross-cutting concerns.",
    );
  },
);

Deno.test(
  "collectImportEdges: presentation layer must not import infrastructure (excluding logging)",
  async () => {
    const edges = await collectImportEdges(
      join(SRC_DIR, "presentation"),
      importsInfrastructure,
    );

    assertEquals(
      edges.length,
      0,
      `Presentation→Infrastructure violations found (excluding logging):\n` +
        `${edges.join("\n")}\n\n` +
        `The presentation layer should go through the CLI/application layer, not reach into infrastructure.\n` +
        `Logging and tracing imports are excluded as cross-cutting concerns.`,
    );
  },
);

// pinned ratchet: serve sits beside the CLI, not on top of it; these borrowed
// CLI helpers are debt to hoist into a layer both can use, so no new edges
// appear
const PINNED_SERVE_CLI_EDGES: readonly string[] = [
  "src/serve/deps.ts -> src/cli/repo_context.ts",
  "src/serve/extension_reload.ts -> src/cli/resolve_models_dir.ts",
  "src/serve/handlers/admin_handlers.ts -> src/cli/create_extension_install_deps.ts",
  "src/serve/handlers/admin_handlers.ts -> src/cli/load_identity.ts",
  "src/serve/handlers/admin_handlers.ts -> src/cli/resolve_datastore.ts",
  "src/serve/handlers/admin_handlers.ts -> src/cli/resolve_models_dir.ts",
  "src/serve/handlers/model_handlers.ts -> src/cli/repo_context.ts",
  "src/serve/handlers/vault_handlers.ts -> src/cli/repo_context.ts",
  "src/serve/telemetry.ts -> src/cli/telemetry_integration.ts",
];

Deno.test(
  "collectImportEdges: serve→cli imports match the pinned ratchet list",
  async () => {
    const edges = await collectImportEdges(
      join(SRC_DIR, "serve"),
      (filePath, importPath) => importsLayer(filePath, importPath, "cli"),
    );

    assertPinnedSet(
      edges,
      PINNED_SERVE_CLI_EDGES,
      "Serve→CLI imports",
      "src/serve/ and src/cli/ are sibling delivery mechanisms — the server\n" +
        "must not depend on the CLI. Hoist the shared helper into a layer both\n" +
        "can depend on (src/libswamp/ or src/domain/) instead of adding a new\n" +
        "edge here. This list is frozen debt; it may shrink, never grow.",
    );
  },
);

// pinned ratchet: renderers are pure output formatters and must not import the
// CLI layer; two are type-only Verbosity imports, one pulls a dispatcher
const PINNED_PRESENTATION_CLI_EDGES: readonly string[] = [
  "src/presentation/renderers/datastore_namespace_list.ts -> src/cli/context.ts",
  "src/presentation/renderers/issue_create.ts -> src/cli/commands/extension_report_dispatcher.ts",
  "src/presentation/renderers/summarise.ts -> src/cli/context.ts",
];

Deno.test(
  "collectImportEdges: presentation→cli imports match the pinned ratchet list",
  async () => {
    const edges = await collectImportEdges(
      join(SRC_DIR, "presentation"),
      (filePath, importPath) => importsLayer(filePath, importPath, "cli"),
    );

    assertPinnedSet(
      edges,
      PINNED_PRESENTATION_CLI_EDGES,
      "Presentation→CLI imports",
      "Renderers are pure output formatters: the CLI calls presentation, not\n" +
        "the reverse. Pass what the renderer needs in as an argument, or move\n" +
        "the shared type into src/presentation/. This list is frozen debt; it\n" +
        "may shrink, never grow.",
    );
  },
);

// only cli_main.ts may import the CLI composition root, and only the composition
// root may import the route table: any other importer pulls the whole CLI into
// its module closure, so affectedCommands would name nearly every command
const CLI_COMPOSITION_ROOT = "src/cli/mod.ts";
const CLI_ROUTE_TABLE = "src/cli/root_routes.ts";

Deno.test(
  "collectReferenceEdges: nothing under src/ imports the CLI composition root",
  async () => {
    const edges = await collectReferenceEdges(
      SRC_DIR,
      (resolved) => resolved === CLI_COMPOSITION_ROOT,
    );

    assertEquals(
      edges.length,
      0,
      `Imports of ${CLI_COMPOSITION_ROOT} found:\n` +
        `${edges.join("\n")}\n\n` +
        `${CLI_COMPOSITION_ROOT} loads every command, so an importer depends on the whole CLI.\n` +
        `Import the name from the file that defines it instead.`,
    );
  },
);

Deno.test(
  "collectReferenceEdges: only the CLI composition root imports the route table",
  async () => {
    const edges = await collectReferenceEdges(
      SRC_DIR,
      (resolved) => resolved === CLI_ROUTE_TABLE,
    );

    assertEquals(
      edges,
      [`${CLI_COMPOSITION_ROOT} -> ${CLI_ROUTE_TABLE}`],
      `Imports of ${CLI_ROUTE_TABLE} other than ${CLI_COMPOSITION_ROOT}:\n` +
        `${edges.join("\n")}\n\n` +
        `${CLI_ROUTE_TABLE} names every command module, so an importer depends on the whole CLI.`,
    );
  },
);

// a group table names every subcommand of its group, so any importer other
// than its group modules would depend on the whole group
const GROUP_ROUTE_TABLES: ReadonlyArray<
  readonly [readonly string[], string]
> = [
  [["src/cli/commands/data.ts"], "src/cli/commands/data_routes.ts"],
  [["src/cli/commands/workflow.ts"], "src/cli/commands/workflow_routes.ts"],
  [
    [
      "src/cli/commands/behavior.ts",
      "src/cli/commands/model.ts",
      "src/cli/commands/model_method.ts",
    ],
    "src/cli/commands/model_routes.ts",
  ],
  [["src/cli/commands/extension.ts"], "src/cli/commands/extension_routes.ts"],
  [["src/cli/commands/vault.ts"], "src/cli/commands/vault_routes.ts"],
  [["src/cli/commands/datastore.ts"], "src/cli/commands/datastore_routes.ts"],
  [
    ["src/cli/commands/access.ts", "src/cli/commands/access_token.ts"],
    "src/cli/commands/access_routes.ts",
  ],
];

Deno.test(
  "collectReferenceEdges: only its group modules import a group route table",
  async () => {
    for (const [groups, table] of GROUP_ROUTE_TABLES) {
      const edges = await collectReferenceEdges(
        SRC_DIR,
        (resolved) => resolved === table,
      );
      assertEquals(
        [...edges].sort(),
        groups.map((group) => `${group} -> ${table}`).sort(),
        `Imports of ${table} other than ${groups.join(", ")}:\n${
          edges.join("\n")
        }\n\n` +
          `${table} names every subcommand of its group; build the group through ${
            groups.join(" or ")
          }.`,
      );
    }
  },
);

// the version command is a leaf only the route table imports: another importer
// puts it in that file's closure, so affectedCommands for an edit to it would
// name more than version
const VERSION_COMMAND = "src/cli/commands/version.ts";

Deno.test(
  "collectReferenceEdges: only the route table imports the version command",
  async () => {
    const edges = await collectReferenceEdges(
      SRC_DIR,
      (resolved) => resolved === VERSION_COMMAND,
    );

    assertEquals(
      edges,
      [`${CLI_ROUTE_TABLE} -> ${VERSION_COMMAND}`],
      `Imports of ${VERSION_COMMAND} other than ${CLI_ROUTE_TABLE}:\n` +
        `${edges.join("\n")}\n\n` +
        `Build constants live in src/infrastructure/runtime/build_info.ts; import them from there.`,
    );
  },
);

// libswamp mod.ts lists the public surface, not an import path: delivery code
// takes a name only if mod.ts exports it from that file, and nothing imports
// mod.ts, so deno info stays honest

const LIBSWAMP_BARREL = "src/libswamp/mod.ts";

async function libswampSurface(): Promise<Set<string>> {
  const barrelPath = join(ROOT, LIBSWAMP_BARREL);
  const barrel = parseBarrel(barrelPath, await Deno.readTextFile(barrelPath));
  const surface = new Set<string>();
  for (const origin of barrel.values()) {
    if (origin.bare) continue;
    surface.add(`${origin.name} from ${repoRelative(origin.module)}`);
  }
  return surface;
}

function surfaceViolations(
  filePath: string,
  source: string,
  surface: ReadonlySet<string>,
): string[] {
  const violations: string[] = [];
  for (const reference of findModuleReferences(filePath, source)) {
    const resolved = resolveImport(filePath, reference.specifier);
    if (resolved === undefined || !isUnder(resolved, "src/libswamp")) continue;
    const where = `${repoRelative(filePath)}:${reference.line}`;
    if (reference.names.length === 0) {
      violations.push(`${where} -> ${resolved} (${reference.kind})`);
      continue;
    }
    for (const name of reference.names) {
      if (surface.has(`${name} from ${resolved}`)) continue;
      violations.push(`${where} -> ${name} from ${resolved}`);
    }
  }
  return violations;
}

Deno.test(
  "libswamp surface: cli, presentation and serve import only what mod.ts exports",
  async () => {
    const surface = await libswampSurface();
    const violations: string[] = [];

    for (const layer of ["cli", "presentation", "serve"]) {
      for await (
        const entry of walk(join(SRC_DIR, layer), {
          exts: [".ts", ".tsx"],
          includeDirs: false,
        })
      ) {
        const source = await Deno.readTextFile(entry.path);
        if (!source.includes("libswamp/")) continue;
        violations.push(...surfaceViolations(entry.path, source, surface));
      }
    }

    assertEquals(
      violations.length,
      0,
      `CLI, presentation and serve code may import from a libswamp file only\n` +
        `the names ${LIBSWAMP_BARREL} exports from that file:\n` +
        `${violations.sort().join("\n")}\n\n` +
        `${LIBSWAMP_BARREL} is the list of what libswamp makes public. A name\n` +
        `missing from it is an internal that is free to move or change.\n` +
        `If the name should be public, add it to mod.ts — exported from the\n` +
        `file that defines it — and keep importing it from that file. Import\n` +
        `names individually: a namespace, default, side-effect or dynamic\n` +
        `import takes the whole module and cannot be checked against the list.`,
    );
  },
);

Deno.test("libswamp surface: surfaceViolations flags what the barrel does not export", () => {
  const surface = new Set(["run from src/libswamp/ops/run.ts"]);
  const file = join(SRC_DIR, "cli", "commands", "thing.ts");

  assertEquals(
    surfaceViolations(
      file,
      `import { run } from "../../libswamp/ops/run.ts";\n` +
        `import { run as alias } from "../../libswamp/ops/run.ts";\n` +
        `import { helper } from "../../libswamp/ops/run.ts";\n` +
        `import { run as moved } from "../../libswamp/ops/other.ts";\n` +
        `import * as ops from "../../libswamp/ops/run.ts";\n` +
        `const lazy = await import("../../libswamp/ops/run.ts");\n` +
        `let t: import("../../libswamp/ops/run.ts").Internal;\n` +
        `import { Shape } from "../../domain/shape.ts";\n`,
      surface,
    ),
    [
      "src/cli/commands/thing.ts:3 -> helper from src/libswamp/ops/run.ts",
      "src/cli/commands/thing.ts:4 -> run from src/libswamp/ops/other.ts",
      "src/cli/commands/thing.ts:5 -> src/libswamp/ops/run.ts (namespace)",
      "src/cli/commands/thing.ts:6 -> src/libswamp/ops/run.ts (dynamic)",
      "src/cli/commands/thing.ts:7 -> Internal from src/libswamp/ops/run.ts",
    ],
  );
});

// the one importer of the barrel; without it nothing would notice a re-export
// that stops resolving
const PINNED_BARREL_IMPORTERS: readonly string[] = [
  "src/libswamp/mod_test.ts",
];

Deno.test(
  "libswamp surface: nothing imports mod.ts",
  async () => {
    const barrelPath = join(ROOT, LIBSWAMP_BARREL);
    const importers = new Set<string>();

    for (const filePath of await collectFiles(ROOT)) {
      if (filePath === barrelPath) continue;
      const source = await Deno.readTextFile(filePath);
      if (!source.includes("mod.ts")) continue;
      for (const reference of findModuleReferences(filePath, source)) {
        if (resolveImport(filePath, reference.specifier) === LIBSWAMP_BARREL) {
          importers.add(repoRelative(filePath));
        }
      }
    }

    assertPinnedSet(
      [...importers].sort(),
      PINNED_BARREL_IMPORTERS,
      `Importers of ${LIBSWAMP_BARREL}`,
      `Import each name from the libswamp file that defines it — the file\n` +
        `${LIBSWAMP_BARREL} re-exports it from. An import of the barrel makes\n` +
        `the importer depend on every libswamp module, which hides what it\n` +
        `really uses from \`deno info\`. \`deno run unbarrel\` rewrites these\n` +
        `imports for you. This list is not debt to add to.`,
    );
  },
);

Deno.test(
  "legacyStore escape hatch must not be reintroduced (W4 CI guard)",
  async () => {
    const violations: string[] = [];

    for await (
      const entry of walk(SRC_DIR, {
        exts: [".ts", ".tsx"],
        includeDirs: false,
        skip: [/_test\.tsx?$/],
      })
    ) {
      const content = await Deno.readTextFile(entry.path);
      if (/\.legacyStore\b/.test(content)) {
        violations.push(repoRelative(entry.path));
      }
    }

    assertEquals(
      violations.length,
      0,
      `legacyStore references found (removed in W4):\n` +
        `${violations.sort().join("\n")}\n\n` +
        `Use typed ExtensionRepository methods instead.`,
    );
  },
);
