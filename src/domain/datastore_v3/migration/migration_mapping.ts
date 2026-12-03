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

import { parse as parseYaml } from "@std/yaml";
import { ModelType } from "../../models/model_type.ts";
import type { TypedChange } from "../commit_log_unit_of_work.ts";
import { type PartitionKey, partitionOf } from "../partition_key.ts";
import { RecordKey } from "../record_key.ts";
import {
  AutoDefinitionChanges,
  ConfigChanges,
  LockfileChanges,
  ModelChanges,
  RunChanges,
  RunSnapshotChanges,
  RunStartChanges,
} from "../repository_changes.ts";
import type { V2MovedKind } from "./v2_manifest.ts";

/** where one non-data v2 record lands in v3, read from its path and bytes */
export type V2RecordTarget =
  | {
    readonly kind: "output";
    readonly type: string;
    readonly modelId: string;
    readonly outputId: string;
    readonly method: string;
    readonly file: string;
  }
  | {
    readonly kind: "definition_evaluated";
    readonly type: string;
    readonly modelId: string;
  }
  | { readonly kind: "workflow_evaluated"; readonly name: string }
  | {
    readonly kind: "run_record" | "run_start" | "run_snapshot";
    readonly workflowId: string;
    readonly runId: string;
  }
  | { readonly kind: "auto_definition"; readonly id: string }
  | {
    readonly kind: "config_definition" | "config_workflow" | "config_vault";
    readonly name: string;
  }
  | { readonly kind: "lockfile" };

export class MigrationMappingError extends Error {
  constructor(readonly path: string, detail: string) {
    super(`${path}: ${detail}`);
    this.name = "MigrationMappingError";
  }
}

function fieldsOf(path: string, bytes: Uint8Array): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseYaml(new TextDecoder().decode(bytes));
  } catch (error) {
    throw new MigrationMappingError(
      path,
      `not YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new MigrationMappingError(path, "not a YAML mapping");
  }
  return parsed as Record<string, unknown>;
}

function text(
  path: string,
  fields: Record<string, unknown>,
  field: string,
): string {
  const value = fields[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new MigrationMappingError(path, `has no ${field}`);
  }
  return value;
}

/** the record's v3 home; non-data kinds only, data moves by name */
export function v2RecordTarget(
  kind: Exclude<
    V2MovedKind,
    "data_raw" | "data_metadata" | "data_latest" | "control_plane"
  >,
  path: string,
  bytes: Uint8Array,
): V2RecordTarget {
  const segments = path.split("/");
  const file = segments[segments.length - 1];
  switch (kind) {
    case "output": {
      const fields = fieldsOf(path, bytes);
      return {
        kind,
        type: segments.slice(1, -2).join("/"),
        modelId: text(path, fields, "definitionId"),
        outputId: text(path, fields, "id"),
        method: segments[segments.length - 2],
        file,
      };
    }
    case "definition_evaluated":
      return {
        kind,
        type: segments.slice(1, -1).join("/"),
        modelId: text(path, fieldsOf(path, bytes), "id"),
      };
    case "workflow_evaluated":
      return { kind, name: text(path, fieldsOf(path, bytes), "name") };
    case "run_record":
      return {
        kind,
        workflowId: segments[1],
        runId: file.slice("workflow-run-".length, -".yaml".length),
      };
    case "run_start":
      return { kind, workflowId: segments[1], runId: segments[3] };
    case "run_snapshot":
      return {
        kind,
        workflowId: text(path, fieldsOf(path, bytes), "id"),
        runId: segments[2],
      };
    case "auto_definition":
      return { kind, id: text(path, fieldsOf(path, bytes), "id") };
    case "config_definition":
    case "config_workflow":
    case "config_vault":
      return { kind, name: text(path, fieldsOf(path, bytes), "name") };
    case "lockfile":
      return { kind };
  }
}

export function partitionOfTarget(target: V2RecordTarget): PartitionKey {
  switch (target.kind) {
    case "output":
    case "definition_evaluated":
      return partitionOf({
        kind: "model",
        type: ModelType.create(target.type),
        id: target.modelId,
      });
    case "workflow_evaluated":
    case "config_workflow":
      return partitionOf({
        kind: "config",
        definitionKind: "workflow",
        name: target.kind === "workflow_evaluated" ? target.name : target.name,
      });
    case "config_definition":
      return partitionOf({
        kind: "config",
        definitionKind: "model",
        name: target.name,
      });
    case "config_vault":
      return partitionOf({
        kind: "config",
        definitionKind: "vault",
        name: target.name,
      });
    case "run_record":
    case "run_start":
    case "run_snapshot":
      return partitionOf({
        kind: "run",
        workflowId: target.workflowId,
        runId: target.runId,
      });
    case "auto_definition":
      return partitionOf({ kind: "definition", id: target.id });
    case "lockfile":
      return partitionOf({ kind: "lockfile" });
  }
}

/** the change v3's own repository would stage for this record */
export function changeForTarget(
  target: V2RecordTarget,
  path: string,
  bytes: Uint8Array,
): TypedChange {
  const key = RecordKey.create(path);
  switch (target.kind) {
    case "output":
      return new ModelChanges(ModelType.create(target.type), target.modelId)
        .writeOutput(target.outputId, target.method, target.file, bytes);
    case "definition_evaluated":
      return new ModelChanges(ModelType.create(target.type), target.modelId)
        .writeEvaluatedDefinition(key, bytes);
    case "workflow_evaluated":
      return new ConfigChanges("workflow", target.name).write(
        "evaluated-workflow.save",
        key,
        bytes,
      );
    case "config_definition":
      return new ConfigChanges("model", target.name).write(
        "definition.create",
        key,
        bytes,
      );
    case "config_workflow":
      return new ConfigChanges("workflow", target.name).write(
        "definition.create",
        key,
        bytes,
      );
    case "config_vault":
      return new ConfigChanges("vault", target.name).write(
        "definition.create",
        key,
        bytes,
      );
    case "run_record":
      return new RunChanges(target.workflowId, target.runId).write(
        "run.create",
        key,
        bytes,
      );
    case "run_start":
      return new RunStartChanges(target.workflowId, target.runId).write(
        key,
        bytes,
      );
    case "run_snapshot":
      return new RunSnapshotChanges(target.workflowId, target.runId).write(
        key,
        bytes,
      );
    case "auto_definition":
      return new AutoDefinitionChanges(target.id).write(key, bytes);
    case "lockfile":
      return new LockfileChanges().write(key, bytes);
  }
}
