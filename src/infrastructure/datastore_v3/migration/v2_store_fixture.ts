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

import { join } from "@std/path";
import { Data } from "../../../domain/data/data.ts";
import { ModelType } from "../../../domain/models/model_type.ts";
import { CatalogStore } from "../../persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../../persistence/unified_data_repository.ts";
import { swampPath } from "../../persistence/paths.ts";
import { ModelOutput } from "../../../domain/models/model_output.ts";
import {
  createDefinitionId,
  Definition,
} from "../../../domain/definitions/definition.ts";
import { Workflow } from "../../../domain/workflows/workflow.ts";
import { Job } from "../../../domain/workflows/job.ts";
import { Step } from "../../../domain/workflows/step.ts";
import { StepTask } from "../../../domain/workflows/step_task.ts";
import { WorkflowRun } from "../../../domain/workflows/workflow_run.ts";
import { StepStart } from "../../../domain/workflows/step_start.ts";
import { VaultConfig } from "../../../domain/vaults/vault_config.ts";
import { YamlOutputRepository } from "../../persistence/yaml_output_repository.ts";
import { YamlWorkflowRunRepository } from "../../persistence/yaml_workflow_run_repository.ts";
import { YamlEvaluatedDefinitionRepository } from "../../persistence/yaml_evaluated_definition_repository.ts";
import { YamlEvaluatedWorkflowRepository } from "../../persistence/yaml_evaluated_workflow_repository.ts";
import { YamlDefinitionRepository } from "../../persistence/yaml_definition_repository.ts";
import { YamlWorkflowRepository } from "../../persistence/yaml_workflow_repository.ts";
import { YamlVaultConfigRepository } from "../../persistence/yaml_vault_config_repository.ts";
import { LockfileRepository } from "../../persistence/lockfile_repository.ts";

/** one step a v2 store went through, replayable through v2's own writers */
/** records beside data, each written by the v2 repository that owns it */
export type V2RecordStep =
  | { readonly kind: "output"; readonly model: number }
  | { readonly kind: "run"; readonly workflow: number }
  | { readonly kind: "evaluated_definition"; readonly model: number }
  | { readonly kind: "evaluated_workflow"; readonly workflow: number }
  | { readonly kind: "config_definition"; readonly model: number }
  | { readonly kind: "config_workflow"; readonly workflow: number }
  | { readonly kind: "config_vault"; readonly vault: number }
  | { readonly kind: "auto_definition"; readonly model: number }
  | { readonly kind: "lockfile"; readonly extension: number };

export const V2_RECORD_STEP_KINDS: readonly V2RecordStep["kind"][] = [
  "output",
  "run",
  "evaluated_definition",
  "evaluated_workflow",
  "config_definition",
  "config_workflow",
  "config_vault",
  "auto_definition",
  "lockfile",
];

export type V2StoreStep =
  | V2RecordStep
  | {
    readonly kind: "save";
    readonly model: number;
    readonly name: number;
    readonly bytes: number;
    readonly keep: number;
  }
  | { readonly kind: "append"; readonly model: number; readonly name: number }
  | {
    readonly kind: "delete_version";
    readonly model: number;
    readonly name: number;
    readonly back: number;
  }
  | {
    readonly kind: "delete_name";
    readonly model: number;
    readonly name: number;
  }
  | {
    readonly kind: "rename";
    readonly model: number;
    readonly name: number;
    readonly to: number;
  }
  | { readonly kind: "gc"; readonly model: number }
  | {
    readonly kind: "legacy_latest";
    readonly model: number;
    readonly name: number;
  };

export interface V2StoreFixture {
  /** the repository directory; the v2 datastore is its .swamp */
  readonly repoDir: string;
  readonly datastoreRoot: string;
  readonly types: readonly ModelType[];
  readonly modelIds: readonly string[];
  /** replays more steps into the same store, as writers during a rehearsal */
  apply(steps: readonly V2StoreStep[]): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

const TYPES = ["test/fixture", "@swamp/aws/ec2"].map((t) =>
  ModelType.create(t)
);
const MODEL_IDS = [
  "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a11",
  "5f1e2d3c-4b5a-4968-8778-695a4b3c2d1e",
  "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d",
];
const NAMES = ["vpc", "subnet", "state", "report"];

function bytesOf(
  step: { model: number; name: number },
  n: number,
  salt: string,
) {
  // deterministic, distinct per step, sized to cross the inline limit at times
  const text = `${salt}:${step.model}:${step.name}:`.padEnd(
    Math.max(1, n),
    String.fromCharCode(97 + (n % 26)),
  );
  return new TextEncoder().encode(text);
}

/** a v2 store built by v2's real writers, in a temp directory of its own */
export async function v2StoreFixture(
  steps: readonly V2StoreStep[],
): Promise<V2StoreFixture> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-v2-fixture-" });
  const datastoreRoot = swampPath(repoDir);
  await Deno.mkdir(join(datastoreRoot, "data"), { recursive: true });
  let salt = 0;
  const workflows = new Map<number, Workflow>();
  const definitionOf = (model: number) => {
    const { type, modelId } = target({ model });
    return {
      type,
      definition: Definition.create({
        id: modelId,
        name: `${NAMES[model % NAMES.length]}-def`,
        typeVersion: "1",
      }),
    };
  };
  const target = (step: { model: number }) => ({
    type: TYPES[step.model % TYPES.length],
    modelId: MODEL_IDS[step.model % MODEL_IDS.length],
  });
  // a connection only while steps run: Windows refuses to move .swamp/data
  // while a handle under it is open
  const apply = async (more: readonly V2StoreStep[]) => {
    const catalog = new CatalogStore(
      join(datastoreRoot, "data", "_catalog.db"),
    );
    try {
      await applySteps(
        more,
        new FileSystemUnifiedDataRepository(repoDir, undefined, catalog),
      );
    } finally {
      catalog.close();
    }
  };
  const applySteps = async (
    more: readonly V2StoreStep[],
    repo: FileSystemUnifiedDataRepository,
  ) => {
    for (const step of more) {
      const { type, modelId } = target("model" in step ? step : { model: 0 });
      const name = "name" in step ? NAMES[step.name % NAMES.length] : "";
      // record steps never fail by design, so their errors are not swallowed
      if (await applyRecordStep(repoDir, step, workflows, definitionOf)) {
        continue;
      }
      try {
        switch (step.kind) {
          case "save": {
            const data = Data.create({
              name,
              contentType: "text/plain",
              lifetime: "infinite",
              garbageCollection: Math.max(1, step.keep),
              tags: { type: "resource", fixture: String(step.model) },
              ownerDefinition: {
                ownerType: "model-method",
                ownerRef: `${type.normalized}:fixture`,
              },
            });
            await repo.save(
              type,
              modelId,
              data,
              bytesOf(step, step.bytes, `${salt++}`),
            );
            break;
          }
          case "append":
            await repo.append(
              type,
              modelId,
              name,
              bytesOf(step, 8, `+${salt++}`),
            );
            break;
          case "delete_version": {
            const versions = await repo.listVersions(type, modelId, name);
            const version = versions[versions.length - 1 - step.back];
            if (version !== undefined) {
              await repo.delete(type, modelId, name, version);
            }
            break;
          }
          case "delete_name":
            await repo.delete(type, modelId, name);
            break;
          case "rename": {
            // v2 writes a second rename of a name under the wrong name
            const own = await repo.ownLatestVersion(type, modelId, name);
            if (
              own !== null &&
              (await repo.findByName(type, modelId, name, own))?.isRenamed
            ) break;
            await repo.rename(
              type,
              modelId,
              name,
              NAMES[step.to % NAMES.length],
            );
            break;
          }
          case "gc":
            await repo.collectGarbage(type, modelId);
            break;
          case "legacy_latest": {
            const dir = join(
              datastoreRoot,
              "data",
              type.toDirectoryPath(),
              modelId,
              name,
            );
            const versions = await repo.listVersions(type, modelId, name);
            const latest = versions[versions.length - 1];
            if (latest === undefined) break;
            await Deno.remove(join(dir, "latest")).catch(() => {});
            await Deno.symlink(String(latest), join(dir, "latest"), {
              type: "dir",
            });
            break;
          }
        }
      } catch (error) {
        // a step v2 itself refuses (an append with nothing to append to) is
        // part of a random history, not a fixture failure
        if (!(error instanceof Error)) throw error;
      }
    }
  };
  await apply(steps);
  return {
    repoDir,
    datastoreRoot,
    types: TYPES,
    modelIds: MODEL_IDS,
    apply,
    async [Symbol.asyncDispose]() {
      await Deno.remove(repoDir, { recursive: true }).catch((error) => {
        if (Deno.build.os !== "windows") throw error;
      });
    },
  };
}

const WORKFLOW_IDS = [
  "5f1e2d3c-4b5a-4968-8778-695a4b3c2d1e",
  "6a2f3e4d-5c6b-4a79-9889-7a6b5c4d3e2f",
];

function workflowFor(index: number, workflows: Map<number, Workflow>) {
  const slot = index % WORKFLOW_IDS.length;
  let workflow = workflows.get(slot);
  if (workflow === undefined) {
    workflow = Workflow.create({
      id: WORKFLOW_IDS[slot],
      name: `wf-${slot}`,
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.waitForSignal(60, { type: "object" }),
            }),
          ],
        }),
      ],
    });
    workflows.set(slot, workflow);
  }
  return workflow;
}

async function applyRecordStep(
  repoDir: string,
  step: V2StoreStep,
  workflows: Map<number, Workflow>,
  definitionOf: (
    model: number,
  ) => { type: ModelType; definition: Definition },
): Promise<boolean> {
  const config = (dir: string) => swampPath(repoDir, "config", dir);
  switch (step.kind) {
    case "output": {
      const { type, definition } = definitionOf(step.model);
      const output = ModelOutput.create({
        definitionId: createDefinitionId(definition.id),
        methodName: "run",
        provenance: {
          definitionHash: "fixture",
          modelVersion: "1",
          triggeredBy: "workflow",
        },
      });
      await new YamlOutputRepository(repoDir, swampPath(repoDir, "outputs"))
        .save(type, "run", output);
      return true;
    }
    case "run": {
      const workflow = workflowFor(step.workflow, workflows);
      const run = WorkflowRun.create(workflow);
      run.start();
      const runs = new YamlWorkflowRunRepository(repoDir);
      await runs.save(workflow.id, run);
      await runs.writeStepStart(StepStart.create({
        workflowId: workflow.id,
        runId: run.id,
        jobName: "main",
        stepName: "gate",
        startedAt: Date.now(),
      }));
      await new YamlEvaluatedWorkflowRepository(
        repoDir,
        swampPath(repoDir, "workflows-evaluated"),
      ).saveForRun(
        run.id,
        workflow,
      );
      return true;
    }
    case "evaluated_definition": {
      const { type, definition } = definitionOf(step.model);
      await new YamlEvaluatedDefinitionRepository(
        repoDir,
        swampPath(repoDir, "definitions-evaluated"),
      ).save(
        type,
        definition,
        undefined,
      );
      return true;
    }
    case "evaluated_workflow":
      await new YamlEvaluatedWorkflowRepository(
        repoDir,
        swampPath(repoDir, "workflows-evaluated"),
      ).save(
        workflowFor(step.workflow, workflows),
        undefined,
      );
      return true;
    case "config_definition": {
      const { type, definition } = definitionOf(step.model);
      await new YamlDefinitionRepository(
        repoDir,
        undefined,
        config("models"),
        false,
      ).save(type, definition);
      return true;
    }
    case "config_workflow":
      await new YamlWorkflowRepository(repoDir, undefined, config("workflows"))
        .save(workflowFor(step.workflow, workflows));
      return true;
    case "config_vault":
      await new YamlVaultConfigRepository(
        repoDir,
        undefined,
        config("vaults"),
      ).save(
        VaultConfig.create(
          `00000000-0000-4000-8000-00000000000${step.vault % 10}`,
          `vault-${step.vault % 10}`,
          "local_encryption",
          { auto_generate: true },
        ),
      );
      return true;
    case "auto_definition": {
      const { type, definition } = definitionOf(step.model);
      await new YamlDefinitionRepository(
        repoDir,
        undefined,
        swampPath(repoDir, "auto-definitions"),
        false,
      ).save(type, definition);
      return true;
    }
    case "lockfile": {
      const lockfile = await LockfileRepository.create(
        join(config(""), "upstream_extensions.json"),
      );
      await lockfile.writeEntry(
        `@fixture/ext-${step.extension % 3}`,
        "1.0.0",
        [],
      );
      return true;
    }
    default:
      return false;
  }
}
