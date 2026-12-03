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

import { createHash } from "node:crypto";
import { walk } from "@std/fs";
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

/**
 * every non-data record v2 holds, as its own repository lists it: by path and
 * bytes where the repository names the file, by count where it only lists
 */
/**
 * every non-data record v2 holds, as its own repository lists it: by path and
 * bytes where the repository names the file, by count where it only lists; a
 * repository that cannot read its records is reported, never skipped
 */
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
      yield {
        kind: "run_start",
        directory: relativeOf(
          join(datastoreRoot, "workflow-runs", workflowId, "starts", run.id),
        ),
        count: starts.length,
      };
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

  const evaluatedDefinitions = new YamlEvaluatedDefinitionRepository(
    repoDir,
    join(datastoreRoot, "definitions-evaluated"),
  );
  for (
    const { definition, type } of await evaluatedDefinitions.findAllGlobal()
  ) {
    yield await record(
      "definition_evaluated",
      evaluatedDefinitions.getPath(type, definition.id),
    );
  }
  for (const workflow of await evaluatedWorkflows.findAll()) {
    yield await record(
      "workflow_evaluated",
      evaluatedWorkflows.getPath(workflow.id),
    );
  }

  const definitions = new YamlDefinitionRepository(
    repoDir,
    undefined,
    join(datastoreRoot, "config", "models"),
    join(datastoreRoot, "auto-definitions"),
  );
  const configured = await definitions.findAllGlobal();
  for (const { definition, type } of configured) {
    yield await record(
      "config_definition",
      definitions.getPath(type, definition.id),
    );
  }
  const all = await definitions.findAllIncludingAutoGlobal();
  const auto = all.length - configured.length;
  if (auto > 0) {
    yield {
      kind: "auto_definition",
      directory: "auto-definitions",
      count: auto,
    };
  }

  const workflows = new YamlWorkflowRepository(
    repoDir,
    undefined,
    join(datastoreRoot, "config", "workflows"),
  );
  for (const workflow of await workflows.findAll()) {
    yield await record("config_workflow", workflows.getPath(workflow.id));
  }

  const vaults = new YamlVaultConfigRepository(
    repoDir,
    undefined,
    join(datastoreRoot, "config", "vaults"),
  );
  for (const vault of await vaults.findAll()) {
    yield await record("config_vault", vaults.getPath(vault.type, vault.id));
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
