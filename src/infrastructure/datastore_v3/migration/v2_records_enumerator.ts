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

import { isCarriedControlKey } from "../../../domain/datastore/control_plane_carry.ts";
import { createHash } from "node:crypto";
import { walk } from "@std/fs";
import { parse as parseYaml } from "@std/yaml";
import { classifyV2Path } from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import { ModelType } from "../../../domain/models/model_type.ts";
import { join, relative, SEPARATOR } from "@std/path";
import type { V2RecordView } from "../../../domain/datastore_v3/migration/migration_verifier.ts";
import { FileSystemControlPlaneStore } from "../../persistence/fs_control_plane_store.ts";
import { swampPath } from "../../persistence/paths.ts";
import { YamlDefinitionRepository } from "../../persistence/yaml_definition_repository.ts";
import { YamlEvaluatedDefinitionRepository } from "../../persistence/yaml_evaluated_definition_repository.ts";
import { YamlEvaluatedWorkflowRepository } from "../../persistence/yaml_evaluated_workflow_repository.ts";
import { YamlOutputRepository } from "../../persistence/yaml_output_repository.ts";
import { YamlVaultConfigRepository } from "../../persistence/yaml_vault_config_repository.ts";
import { YamlWorkflowRepository } from "../../persistence/yaml_workflow_repository.ts";
import { YamlWorkflowRunRepository } from "../../persistence/yaml_workflow_run_repository.ts";

async function sha256Of(path: string): Promise<string | undefined> {
  try {
    return createHash("sha256").update(await Deno.readFile(path)).digest(
      "hex",
    );
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

/** a repository that cannot read its records is reported, never skipped */
export async function* v2RecordsFromRepositories(
  repoDir: string,
  datastoreRoot: string,
  signal: AbortSignal,
): AsyncIterable<V2RecordView> {
  let kind = "output";
  try {
    for await (const record of recordsOf(repoDir, datastoreRoot, signal)) {
      kind = record.kind;
      yield record;
    }
  } catch (error) {
    if (signal.aborted) throw error;
    yield {
      kind,
      failure: error instanceof Error ? error.message : String(error),
    };
  }
}

async function* recordsOf(
  repoDir: string,
  datastoreRoot: string,
  signal: AbortSignal,
): AsyncIterable<V2RecordView> {
  const relativeOf = (path: string) =>
    relative(datastoreRoot, path).split(SEPARATOR).join("/");
  const record = async (
    kind: string,
    path: string,
  ): Promise<V2RecordView> => ({
    kind,
    path: relativeOf(path),
    sha256: await sha256Of(path),
  });

  const outputs = new YamlOutputRepository(
    repoDir,
    join(datastoreRoot, "outputs"),
  );
  // findAllGlobal lists only the types the model registry has loaded, so an
  // uninstalled extension's outputs would drop out: list every type directory
  const outputsRoot = join(datastoreRoot, "outputs");
  const outputTypes = new Set<string>();
  try {
    for await (
      const file of walk(outputsRoot, { includeDirs: false, exts: [".yaml"] })
    ) {
      const segments = relative(outputsRoot, file.path).split(SEPARATOR);
      if (segments.length >= 3) {
        outputTypes.add(segments.slice(0, -2).join("/"));
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  for (const name of [...outputTypes].sort()) {
    signal.throwIfAborted();
    let type: ModelType;
    try {
      type = ModelType.create(name);
    } catch {
      continue;
    }
    for (const output of await outputs.findAll(type)) {
      yield await record(
        "output",
        outputs.getPath(type, output.methodName, output),
      );
    }
  }

  // the repository only counts these; each file is still hashed by its path
  async function* filesOfKind(directory: string, kind: string) {
    try {
      for await (const file of walk(directory, { includeDirs: false })) {
        signal.throwIfAborted();
        const path = relativeOf(file.path);
        const classified = classifyV2Path(path);
        if (!("moved" in classified) || classified.moved.kind !== kind) {
          continue;
        }
        yield await record(kind, file.path);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }

  const runs = new YamlWorkflowRunRepository(
    repoDir,
    undefined,
    join(datastoreRoot, "workflow-runs"),
  );
  const evaluatedWorkflows = new YamlEvaluatedWorkflowRepository(
    repoDir,
    join(datastoreRoot, "workflows-evaluated"),
  );
  for (const { run, workflowId } of await runs.findAllGlobal()) {
    signal.throwIfAborted();
    yield await record("run_record", runs.getPath(workflowId, run.id));
    const starts = await runs.findStepStarts(workflowId, run.id);
    if (starts.length > 0) {
      const directory = join(
        datastoreRoot,
        "workflow-runs",
        workflowId,
        "starts",
        run.id,
      );
      yield {
        kind: "run_start",
        directory: relativeOf(directory),
        count: starts.length,
      };
      yield* filesOfKind(directory, "run_start");
    }
    if (await evaluatedWorkflows.findByRunId(run.id) !== null) {
      yield await record(
        "run_snapshot",
        join(
          datastoreRoot,
          "workflows-evaluated",
          "runs",
          run.id,
          "evaluated-workflow.yaml",
        ),
      );
    }
  }

  // the file each listed id was read from, per kind, for the shadow scan
  const listed = new Map<string, Map<string, string>>();
  const noteListed = (kind: string, id: string, path: string) => {
    let ids = listed.get(kind);
    if (ids === undefined) listed.set(kind, ids = new Map());
    ids.set(id, relativeOf(path));
  };

  const evaluatedDefinitions = new YamlEvaluatedDefinitionRepository(
    repoDir,
    join(datastoreRoot, "definitions-evaluated"),
  );
  for (
    const { definition, type } of await evaluatedDefinitions.findAllGlobal()
  ) {
    const path = evaluatedDefinitions.getPath(type, definition.id);
    noteListed("definition_evaluated", definition.id, path);
    yield await record("definition_evaluated", path);
  }
  for (const workflow of await evaluatedWorkflows.findAll()) {
    const path = evaluatedWorkflows.getPath(workflow.id);
    noteListed("workflow_evaluated", workflow.id, path);
    yield await record("workflow_evaluated", path);
  }

  const definitions = new YamlDefinitionRepository(
    repoDir,
    undefined,
    join(datastoreRoot, "config", "models"),
    join(datastoreRoot, "auto-definitions"),
  );
  const configured = await definitions.findAllGlobal();
  for (const { definition, type } of configured) {
    const path = definitions.getPath(type, definition.id);
    noteListed("config_definition", definition.id, path);
    yield await record("config_definition", path);
  }
  const all = await definitions.findAllIncludingAutoGlobal();
  const auto = all.length - configured.length;
  if (auto > 0) {
    yield {
      kind: "auto_definition",
      directory: "auto-definitions",
      count: auto,
    };
    yield* filesOfKind(
      join(datastoreRoot, "auto-definitions"),
      "auto_definition",
    );
  }

  const workflows = new YamlWorkflowRepository(
    repoDir,
    undefined,
    join(datastoreRoot, "config", "workflows"),
  );
  for (const workflow of await workflows.findAll()) {
    const path = workflows.getPath(workflow.id);
    noteListed("config_workflow", workflow.id, path);
    yield await record("config_workflow", path);
  }

  const vaults = new YamlVaultConfigRepository(
    repoDir,
    undefined,
    join(datastoreRoot, "config", "vaults"),
  );
  for (const vault of await vaults.findAll()) {
    yield await record("config_vault", vaults.getPath(vault.type, vault.id));
  }

  // a renamed record leaves its old file behind, and the repository, keyed by
  // id, lists only one: the others are named, never mistaken for unknown
  for (
    const [kind, dir] of [
      ["definition_evaluated", "definitions-evaluated"],
      ["workflow_evaluated", "workflows-evaluated"],
      ["config_definition", "config/models"],
      ["config_workflow", "config/workflows"],
    ] as const
  ) {
    const ids = listed.get(kind);
    if (ids === undefined) continue;
    const reported = new Set(ids.values());
    try {
      for await (
        const file of walk(join(datastoreRoot, dir), {
          includeDirs: false,
          exts: [".yaml"],
        })
      ) {
        signal.throwIfAborted();
        const path = relativeOf(file.path);
        if (reported.has(path)) continue;
        const classified = classifyV2Path(path);
        if (!("moved" in classified) || classified.moved.kind !== kind) {
          continue;
        }
        let id: unknown;
        try {
          id = (parseYaml(await Deno.readTextFile(file.path)) as {
            id?: unknown;
          })?.id;
        } catch {
          continue;
        }
        const shadowedBy = typeof id === "string" ? ids.get(id) : undefined;
        if (shadowedBy === undefined) continue;
        yield { kind, path, sha256: await sha256Of(file.path), shadowedBy };
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }

  // serve's control plane, through the store serve itself reads it with; the
  // default layout keeps it in the checkout's .swamp beside the datastore's
  const controlRoots = [...new Set([datastoreRoot, swampPath(repoDir)])];
  const controlSeen = new Map<string, string | undefined>();
  for (const root of controlRoots) {
    const controlStore = new FileSystemControlPlaneStore(root);
    for (const key of await controlStore.list("")) {
      signal.throwIfAborted();
      if (key.endsWith(".tmp")) continue;
      // v2 never namespaces its control plane: ns/ is v3's, written into it
      if (key.startsWith("ns/")) {
        yield {
          kind: "control_plane",
          failure:
            `_control/${key} is a v3 namespaced control plane key, which a v2 datastore never holds`,
        };
        continue;
      }
      // what the carry rule keeps behind is not v2's to move
      if (!isCarriedControlKey(key)) continue;
      const bytes = await controlStore.get(key);
      const sha256 = bytes === null
        ? undefined
        : createHash("sha256").update(bytes).digest("hex");
      const path = `_control/${key}`;
      if (controlSeen.has(path) && controlSeen.get(path) !== sha256) {
        yield {
          kind: "control_plane",
          failure: `${path} differs between ${
            controlRoots.join(" and ")
          }, so no one copy is v2's`,
        };
        continue;
      }
      if (controlSeen.has(path)) continue;
      controlSeen.set(path, sha256);
      yield { kind: "control_plane", path, sha256 };
    }
  }

  const lockfile = join(datastoreRoot, "config", "upstream_extensions.json");
  const lockfileSha = await sha256Of(lockfile);
  if (lockfileSha !== undefined) {
    yield { kind: "lockfile", path: relativeOf(lockfile), sha256: lockfileSha };
  }
}
