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

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import { stringify as stringifyYaml } from "@std/yaml";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { serverRequestPayloadFields } from "../src/serve/connection.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import {
  type Definition,
  Definition as DefinitionEntity,
} from "../src/domain/definitions/definition.ts";
import { ModelOutput } from "../src/domain/models/model_output.ts";
import { Data } from "../src/domain/data/data.ts";
import { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { z } from "zod";
import type { Workflow } from "../src/domain/workflows/workflow.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import { createWorkflowId } from "../src/domain/workflows/workflow_id.ts";
import { RunEventBuffer } from "../src/serve/run_event_buffer.ts";
import { VaultConfig } from "../src/domain/vaults/vault_config.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  saveData,
  saveGatedWorkflow,
  saveModel,
  saveOutput,
  saveRun,
  saveRunStepData,
  saveRunWithData,
  saveWorkflow,
  saveWorkflowData,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const IDENTIFIER_FIELD =
  /(IdOrName|IdOrModelName|IdOrWorkflow)$|^(outputIdArg|workflowName|definitionName|vaultNameOrId)$/;

/**
 * request types not covered here, each with the issue that owns how it
 * authorizes; remove an entry when its issue lands, never add one without an
 * owner
 */
const EXEMPT: Record<string, string> = {};

const IGNORES_IDENTIFIER: Record<string, string> = {
  "workflow.schema":
    "returns the workflow schema; workflowIdOrName is accepted but unused",
};

const ACTIONS: Grant["actions"] = ["read", "write", "run", "approve"];

const GRANTS: Grant[] = (["model", "data", "workflow"] as const).flatMap((
  kind,
) => [
  grant({ actions: ACTIONS, resource: { kind, pattern: "*" } }),
  grant({
    effect: "deny",
    actions: ACTIONS,
    resource: { kind, pattern: "prod-*" },
  }),
]);

interface Fixtures {
  repo: ServeRepo;
  ctx: ConnectionContext;
  admin: ConnectionContext;
  prodModel: Definition;
  devModel: Definition;
  prodWorkflow: Workflow;
  devWorkflow: Workflow;
  prodGated: Workflow;
  devGated: Workflow;
}

const TAG_GRANTS: Grant[] = (["model", "data", "workflow"] as const).flatMap((
  kind,
) => [
  grant({ actions: ACTIONS, resource: { kind, pattern: "*" } }),
  grant({
    effect: "deny",
    actions: ACTIONS,
    resource: { kind, pattern: "*" },
    condition: '"env" in tags && tags.env == "prod"',
  }),
]);

async function withFixtures(
  fn: (f: Fixtures) => Promise<void>,
  grants: Grant[] = GRANTS,
) {
  await withServeRepo(async (repo) => {
    const prodModel = await saveModel(repo, "prod-db", { env: "prod" });
    const devModel = await saveModel(repo, "dev-db");
    await saveData(repo, prodModel, "state");
    await saveData(repo, devModel, "state");
    await fn({
      repo,
      ctx: createServeCtx(repo, grants),
      admin: createServeCtx(repo),
      prodModel,
      devModel,
      prodWorkflow: await saveWorkflow(repo, "prod-flow", prodModel, {
        env: "prod",
      }),
      devWorkflow: await saveWorkflow(repo, "dev-flow", devModel),
      prodGated: await saveGatedWorkflow(repo, "prod-gated", "gate", {
        env: "prod",
      }),
      devGated: await saveGatedWorkflow(repo, "dev-gated", "gate"),
    });
  });
}

function request(type: string, payload: Record<string, unknown>) {
  return { type, id: crypto.randomUUID(), payload };
}

async function suspend(f: Fixtures, workflow: Workflow): Promise<string> {
  const frames = await sendRequest(
    f.admin,
    request("workflow.run", { workflowIdOrName: workflow.name }),
  );
  const started = frames.find((frame) =>
    (frame.event as { kind?: string } | undefined)?.kind === "started"
  );
  const runId = (started?.event as { runId?: string } | undefined)?.runId;
  assert(runId, `${workflow.name} started a run`);
  return runId;
}

async function approve(f: Fixtures, workflow: Workflow, runId: string) {
  const frames = await sendRequest(
    f.admin,
    request("workflow.approve", {
      workflowIdOrName: workflow.name,
      stepName: "gate",
      runId,
    }),
  );
  assertEquals(errorFrame(frames), undefined, "approved for setup");
}

async function runStatus(f: Fixtures, workflow: Workflow, runId: string) {
  const run = await f.repo.repoContext.workflowRunRepo.findById(
    createWorkflowId(workflow.id),
    runId as never,
  );
  return run?.status;
}

function streamError(frames: Frame[]): unknown {
  return frames.map((frame) =>
    frame.event as { kind?: string; error?: unknown } | undefined
  ).find((event) => event?.kind === "error")?.error;
}

function assertDenied(frames: Frame[], resource: string) {
  const error = errorFrame(frames);
  assertEquals(error?.error?.code, "unauthorized", JSON.stringify(frames));
  assertStringIncludes(error!.error!.message, resource);
  assertEquals(
    frames.filter((frame) => frame.type === "event").length,
    0,
    "a refused request streams nothing",
  );
}

function assertAllowed(frames: Frame[], type: string) {
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  assertEquals(streamError(frames), undefined, JSON.stringify(frames));
  const last = frames.at(-1);
  if (last?.type === "done") return;
  assertEquals(last?.type, type, JSON.stringify(frames));
}

interface Case {
  send: (f: Fixtures, target: "prod" | "dev") => Promise<Frame[]>;
  deniedAs: string;
  unchanged?: (f: Fixtures) => Promise<void>;
  refused?: (frames: Frame[]) => void;
}

const model = (f: Fixtures, t: "prod" | "dev") =>
  t === "prod" ? f.prodModel : f.devModel;
const workflow = (f: Fixtures, t: "prod" | "dev") =>
  t === "prod" ? f.prodWorkflow : f.devWorkflow;
const gated = (f: Fixtures, t: "prod" | "dev") =>
  t === "prod" ? f.prodGated : f.devGated;

function withPauseStore(f: Fixtures): ConnectionContext {
  return {
    ...f.ctx,
    controlPlaneStore: new FileSystemControlPlaneStore(
      swampPath(f.repo.repoDir),
    ),
  };
}

function simple(
  type: string,
  payload: (f: Fixtures, t: "prod" | "dev") => Record<string, unknown>,
  deniedAs: string,
  unchanged?: (f: Fixtures) => Promise<void>,
): Case {
  return {
    send: (f, t) => sendRequest(f.ctx, request(type, payload(f, t))),
    deniedAs,
    unchanged,
  };
}

/**
 * output reads resolve a 3+ hex character id prefix across every model's
 * outputs
 */
async function outputPrefix(f: Fixtures, model: Definition): Promise<string> {
  return (await saveOutput(f.repo, model)).id.slice(0, 8);
}

async function runPrefix(f: Fixtures, workflow: Workflow): Promise<string> {
  return (await saveRun(f.repo, workflow)).id.slice(0, 8);
}

function historyRead(
  type: string,
  payload: (f: Fixtures, t: "prod" | "dev") => Promise<Record<string, unknown>>,
  deniedAs: string,
): Case {
  return {
    send: async (f, t) =>
      await sendRequest(f.ctx, request(type, await payload(f, t))),
    deniedAs,
  };
}

const prodModelKept = async (f: Fixtures) => {
  assertNotEquals(
    await f.repo.repoContext.definitionRepo.findByNameGlobal("prod-db"),
    null,
  );
};
const prodDataKept = async (f: Fixtures) => {
  const versions = await f.repo.repoContext.unifiedDataRepo.listVersions(
    f.repo.modelType,
    f.prodModel.id,
    "state",
  );
  assertEquals(versions.length, 1);
};
const prodWorkflowKept = async (f: Fixtures) => {
  assertNotEquals(
    await f.repo.repoContext.workflowRepo.findByName("prod-flow"),
    null,
  );
};

async function vaults(
  f: Fixtures,
): Promise<{ prod: VaultConfig; dev: VaultConfig }> {
  const repo = f.repo.repoContext.vaultConfigRepo;
  const ensure = async (name: string) => {
    const found = await repo.findByName(name);
    if (found) return found;
    const vault = VaultConfig.create(
      crypto.randomUUID(),
      name,
      "local_encryption",
      {},
    );
    await repo.save(vault);
    return vault;
  };
  return { prod: await ensure("prod-vault"), dev: await ensure("dev-vault") };
}

/**
 * vaults carry no tags, so the tags deny has no vault to catch; vault cases
 * send under a deny on vault:prod-* or on data:prod-* instead
 */
const vaultGrants = (denied: "vault" | "data"): Grant[] => [
  grant({ actions: ACTIONS, resource: { kind: "data", pattern: "*" } }),
  grant({
    effect: "deny",
    actions: ACTIONS,
    resource: { kind: denied, pattern: "prod-*" },
  }),
];

function vaultById(
  type: string,
  payload: (vault: VaultConfig) => Record<string, unknown>,
  unchanged?: (f: Fixtures) => Promise<void>,
): Case {
  return {
    send: async (f, t) => {
      const { prod, dev } = await vaults(f);
      const vault = t === "prod" ? prod : dev;
      const byVaultDeny = await sendRequest(
        createServeCtx(f.repo, vaultGrants("vault")),
        request(type, payload(vault)),
      );
      if (t === "prod") assertDenied(byVaultDeny, "vault:prod-vault");
      else assertAllowed(byVaultDeny, type);
      return await sendRequest(
        createServeCtx(f.repo, vaultGrants("data")),
        request(type, payload(vault)),
      );
    },
    deniedAs: "data:prod-vault",
    unchanged,
  };
}

const CASES: Record<string, Case> = {
  "vault.get": vaultById("vault.get", (v) => ({ vaultNameOrId: v.id })),
  "vault.describe": vaultById(
    "vault.describe",
    (v) => ({ vaultNameOrId: v.id }),
  ),
  "vault.edit": vaultById(
    "vault.edit",
    (v) => ({
      vaultNameOrId: v.id,
      content: stringifyYaml({
        ...v.toData(),
        auditReads: true,
      } as unknown as Record<string, unknown>),
    }),
    async (f) => {
      const prod = await f.repo.repoContext.vaultConfigRepo.findByName(
        "prod-vault",
      );
      assertEquals(prod?.auditReads, false);
    },
  ),
  "model.method.run": simple(
    "model.method.run",
    (f, t) => ({ modelIdOrName: model(f, t).id, methodName: "noop" }),
    "model:prod-db",
  ),
  "model.method.describe": simple(
    "model.method.describe",
    (f, t) => ({ modelIdOrName: model(f, t).id, methodName: "noop" }),
    "model:prod-db",
  ),
  "model.get": simple(
    "model.get",
    (f, t) => ({ modelIdOrName: model(f, t).id }),
    "model:prod-db",
  ),
  "model.validate": simple(
    "model.validate",
    (f, t) => ({ modelIdOrName: model(f, t).id }),
    "model:prod-db",
  ),
  "model.evaluate": simple(
    "model.evaluate",
    (f, t) => ({ modelIdOrName: model(f, t).id }),
    "model:prod-db",
  ),
  "model.delete": {
    send: async (f, t) => {
      // dev-db is referenced by dev-flow, so delete an unreferenced one.
      const target = t === "prod"
        ? f.prodModel
        : await saveModel(f.repo, "dev-spare");
      return await sendRequest(
        f.ctx,
        request("model.delete", { modelIdOrName: target.id, force: true }),
      );
    },
    deniedAs: "model:prod-db",
    unchanged: prodModelKept,
  },
  "model.lifecycle.set": {
    send: async (f, t) => {
      if (t === "prod") {
        return await sendRequest(
          f.ctx,
          request("model.lifecycle.set", {
            modelIdOrName: f.prodModel.id,
            state: "done",
          }),
        );
      }
      // an allowed set needs a behavior whose type has a lifecycle
      const type = ModelType.create(
        `test/lifecycle-${crypto.randomUUID().slice(0, 8)}`,
      );
      withMockedEnv(
        {},
        () =>
          modelRegistry.register({
            type,
            version: "2026.12.12.1",
            methods: {
              finish: {
                description: "Finish",
                arguments: z.object({}),
                execute: () => Promise.resolve({}),
              },
            },
            lifecycle: {
              states: ["draft", "done"],
              initial: "draft",
              final: ["done"],
              transitions: { finish: { from: ["draft"], to: "done" } },
            },
          }),
      );
      try {
        const spare = DefinitionEntity.create({
          name: "dev-lifecycle",
          type: type.normalized,
        });
        await f.repo.repoContext.definitionRepo.save(type, spare);
        return await sendRequest(
          f.ctx,
          request("model.lifecycle.set", {
            modelIdOrName: spare.id,
            state: "done",
          }),
        );
      } finally {
        modelRegistry.invalidateType(type);
      }
    },
    deniedAs: "model:prod-db",
  },
  "model.edit": simple(
    "model.edit",
    (f, t) => ({
      modelIdOrName: model(f, t).id,
      content: stringifyYaml({
        ...JSON.parse(JSON.stringify(model(f, t).toData())),
        tags: { edited: "true" },
      }),
    }),
    "model:prod-db",
    async (f) => {
      const prod = await f.repo.repoContext.definitionRepo.findByNameGlobal(
        "prod-db",
      );
      assertEquals(prod?.definition.tags, { env: "prod" });
    },
  ),
  "data.get": simple(
    "data.get",
    (f, t) => ({ modelIdOrName: model(f, t).id, dataName: "state" }),
    "data:prod-db",
  ),
  "data.list": simple(
    "data.list",
    (f, t) => ({ modelIdOrName: model(f, t).id }),
    "data:prod-db",
  ),
  "data.versions": simple(
    "data.versions",
    (f, t) => ({ modelIdOrName: model(f, t).id, dataName: "state" }),
    "data:prod-db",
  ),
  "model.lifecycle.history": simple(
    "model.lifecycle.history",
    (f, t) => ({ modelIdOrName: model(f, t).id }),
    "data:prod-db",
  ),
  "data.delete": simple(
    "data.delete",
    (f, t) => ({ modelIdOrName: model(f, t).id, dataName: "state" }),
    "data:prod-db",
    prodDataKept,
  ),
  "data.rename": simple(
    "data.rename",
    (f, t) => ({
      modelIdOrName: model(f, t).id,
      oldName: "state",
      newName: "renamed",
    }),
    "data:prod-db",
    prodDataKept,
  ),
  "workflow.run": simple(
    "workflow.run",
    (f, t) => ({ workflowIdOrName: workflow(f, t).id }),
    "workflow:prod-flow",
  ),
  "model.output.get": historyRead(
    "model.output.get",
    async (f, t) => ({
      outputIdOrModelName: await outputPrefix(f, model(f, t)),
    }),
    "model:prod-db",
  ),
  "model.output.data": historyRead(
    "model.output.data",
    async (f, t) => ({ outputIdArg: await outputPrefix(f, model(f, t)) }),
    "model:prod-db",
  ),
  "model.output.logs": historyRead(
    "model.output.logs",
    async (f, t) => ({ outputIdArg: await outputPrefix(f, model(f, t)) }),
    "model:prod-db",
  ),
  "model.method.history.get": historyRead(
    "model.method.history.get",
    async (f, t) => ({
      outputIdOrModelName: await outputPrefix(f, model(f, t)),
    }),
    "model:prod-db",
  ),
  "model.method.history.logs": historyRead(
    "model.method.history.logs",
    async (f, t) => ({
      outputIdOrModelName: await outputPrefix(f, model(f, t)),
    }),
    "model:prod-db",
  ),
  "workflow.history.get": historyRead(
    "workflow.history.get",
    async (f, t) => ({ workflowIdOrName: await runPrefix(f, workflow(f, t)) }),
    "workflow:prod-flow",
  ),
  "workflow.history.logs": historyRead(
    "workflow.history.logs",
    async (f, t) => ({ runIdOrWorkflow: await runPrefix(f, workflow(f, t)) }),
    "workflow:prod-flow",
  ),
  "workflow.get": simple(
    "workflow.get",
    (f, t) => ({ workflowIdOrName: workflow(f, t).id }),
    "workflow:prod-flow",
  ),
  "workflow.validate": simple(
    "workflow.validate",
    (f, t) => ({ workflowIdOrName: workflow(f, t).id }),
    "workflow:prod-flow",
  ),
  "workflow.evaluate": simple(
    "workflow.evaluate",
    (f, t) => ({ workflowIdOrName: workflow(f, t).id }),
    "workflow:prod-flow",
  ),
  "workflow.delete": simple(
    "workflow.delete",
    (f, t) => ({ workflowIdOrName: workflow(f, t).id }),
    "workflow:prod-flow",
    prodWorkflowKept,
  ),
  "workflow.edit": simple(
    "workflow.edit",
    (f, t) => ({
      workflowIdOrName: workflow(f, t).id,
      content: stringifyYaml({
        ...JSON.parse(JSON.stringify(workflow(f, t).toData())),
        tags: { edited: "true" },
      }),
    }),
    "workflow:prod-flow",
    async (f) => {
      const prod = await f.repo.repoContext.workflowRepo.findByName(
        "prod-flow",
      );
      assertEquals(prod?.tags, f.prodWorkflow.tags);
    },
  ),
  "workflow.trigger.set": simple(
    "workflow.trigger.set",
    (f, t) => ({ workflowName: workflow(f, t).id, schedule: "0 * * * *" }),
    "workflow:prod-flow",
  ),
  "workflow.trigger.get": simple(
    "workflow.trigger.get",
    (f, t) => ({ workflowName: workflow(f, t).id }),
    "workflow:prod-flow",
  ),
  "workflow.schedule.pause": {
    send: async (f, t) => {
      // Only a scheduled workflow can be paused: schedule it through a
      // serve.yaml override.
      await sendRequest(
        f.admin,
        request("workflow.trigger.set", {
          workflowName: workflow(f, t).name,
          schedule: "0 * * * *",
        }),
      );
      return await sendRequest(
        withPauseStore(f),
        request("workflow.schedule.pause", {
          workflowIdOrName: workflow(f, t).id,
          reason: "hold",
        }),
      );
    },
    deniedAs: "workflow:prod-flow",
  },
  "workflow.schedule.resume": {
    send: (f, t) =>
      sendRequest(
        withPauseStore(f),
        request("workflow.schedule.resume", {
          workflowIdOrName: workflow(f, t).id,
        }),
      ),
    deniedAs: "workflow:prod-flow",
  },
  "workflow.trigger.remove": {
    send: async (f, t) => {
      // A trigger override must exist for its removal to succeed.
      await sendRequest(
        f.admin,
        request("workflow.trigger.set", {
          workflowName: workflow(f, t).id,
          schedule: "0 * * * *",
        }),
      );
      return await sendRequest(
        f.ctx,
        request("workflow.trigger.remove", {
          workflowName: workflow(f, t).id,
        }),
      );
    },
    deniedAs: "workflow:prod-flow",
  },
  "workflow.approve": {
    send: async (f, t) => {
      const runId = await suspend(f, gated(f, t));
      return await sendRequest(
        f.ctx,
        request("workflow.approve", {
          workflowIdOrName: gated(f, t).id,
          stepName: "gate",
          runId,
        }),
      );
    },
    deniedAs: "workflow:prod-gated",
  },
  "workflow.reject": {
    send: async (f, t) => {
      const runId = await suspend(f, gated(f, t));
      return await sendRequest(
        f.ctx,
        request("workflow.reject", {
          workflowIdOrName: gated(f, t).id,
          stepName: "gate",
          runId,
        }),
      );
    },
    deniedAs: "workflow:prod-gated",
  },
  "workflow.recover": {
    send: async (f, t) => {
      const target = workflow(f, t);
      const run = WorkflowRun.create(target);
      run.start();
      run.interrupt("server_crash");
      await f.repo.repoContext.workflowRunRepo.save(target.id, run);
      return await sendRequest(
        f.ctx,
        request("workflow.recover", {
          workflowIdOrName: target.id,
          runId: run.id,
          acknowledgeUnknown: true,
        }),
      );
    },
    deniedAs: "workflow:prod-flow",
  },
  "workflow.resume": {
    send: async (f, t) => {
      const runId = await suspend(f, gated(f, t));
      await approve(f, gated(f, t), runId);
      return await sendRequest(
        f.ctx,
        request("workflow.resume", {
          workflowIdOrName: gated(f, t).id,
          runId,
        }),
      );
    },
    deniedAs: "workflow:prod-gated",
  },
  "workflow.cancel": {
    // Cancel authorizes the workflow the run belongs to, silently: a refused
    // caller gets the same reply as a missing run. It needs the run registry.
    send: async (f, t) => {
      const runId = await suspend(f, gated(f, t));
      const frames = await sendRequest(
        createServeCtx(f.repo, GRANTS, { detached: true }),
        request("workflow.cancel", {
          workflowIdOrName: gated(f, t).id,
          runId,
        }),
      );
      assertEquals(
        await runStatus(f, gated(f, t), runId),
        t === "prod" ? "suspended" : "cancelled",
      );
      return frames;
    },
    deniedAs: "workflow:prod-gated",
    refused: (frames) =>
      assertEquals(
        errorFrame(frames)?.error?.code,
        "workflow_cancel_failed",
      ),
  },
};

Deno.test("serve id-deny conformance: every request naming a resource has a case or an owning-issue exemption", () => {
  const named = [
    ...new Map([
      ...serverRequestPayloadFields({ federationHub: true }),
      ...serverRequestPayloadFields({ federationMember: true }),
    ]),
  ]
    .filter(([, fields]) =>
      fields.some((field) => IDENTIFIER_FIELD.test(field))
    )
    .map(([type]) => type)
    .filter((type) => !IGNORES_IDENTIFIER[type])
    .sort();
  const uncovered = named.filter((type) => !CASES[type] && !EXEMPT[type]);
  assertEquals(
    uncovered,
    [],
    "Add a case to CASES — or, only with an owning issue, to EXEMPT — for " +
      "each request type that names a resource",
  );
  const stale = [...Object.keys(CASES), ...Object.keys(EXEMPT)]
    .filter((type) => !named.includes(type));
  const knownTypes = [
    ...new Map([
      ...serverRequestPayloadFields({ federationHub: true }),
      ...serverRequestPayloadFields({ federationMember: true }),
    ]),
  ]
    .map(([type]) => type);
  assertEquals(
    Object.keys(IGNORES_IDENTIFIER).filter((type) =>
      !knownTypes.includes(type)
    ),
    [],
    "IGNORES_IDENTIFIER must name real request types",
  );
  assertEquals(stale, [], "CASES and EXEMPT must name real request types");
  const both = Object.keys(CASES).filter((type) => EXEMPT[type]);
  assertEquals(both, [], "A covered type must not also be exempt");
});

for (const [type, testCase] of Object.entries(CASES)) {
  Deno.test(`serve id-deny conformance: ${type} by the UUID of a denied resource is refused on its name`, async () => {
    await withFixtures(async (f) => {
      const frames = await testCase.send(f, "prod");
      if (testCase.refused) testCase.refused(frames);
      else assertDenied(frames, testCase.deniedAs);
      await testCase.unchanged?.(f);
    });
  });

  Deno.test(`serve id-deny conformance: ${type} by the UUID of an allowed resource succeeds`, async () => {
    await withFixtures(async (f) => {
      assertAllowed(await testCase.send(f, "dev"), type);
    });
  });

  Deno.test(`serve id-deny conformance: ${type} is refused by a tags deny on the resource, and an untagged one is not`, async () => {
    await withFixtures(async (f) => {
      const frames = await testCase.send(f, "prod");
      if (testCase.refused) testCase.refused(frames);
      else assertDenied(frames, testCase.deniedAs);
      await testCase.unchanged?.(f);
    }, TAG_GRANTS);
    await withFixtures(async (f) => {
      assertAllowed(await testCase.send(f, "dev"), type);
    }, TAG_GRANTS);
  });
}

Deno.test("serve id-deny conformance: runs by UUID on the detached path are refused on the resource's name", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, GRANTS, { detached: true });
    assertDenied(
      await sendRequest(
        ctx,
        request("model.method.run", {
          modelIdOrName: f.prodModel.id,
          methodName: "noop",
        }),
      ),
      "model:prod-db",
    );
    assertDenied(
      await sendRequest(
        ctx,
        request("workflow.run", { workflowIdOrName: f.prodWorkflow.id }),
      ),
      "workflow:prod-flow",
    );
    assertAllowed(
      await sendRequest(
        ctx,
        request("model.method.run", {
          modelIdOrName: f.devModel.id,
          methodName: "noop",
        }),
      ),
      "model.method.run",
    );
    assertAllowed(
      await sendRequest(
        ctx,
        request("workflow.run", { workflowIdOrName: f.devWorkflow.id }),
      ),
      "workflow.run",
    );
  });
});

Deno.test("serve id-deny conformance: a workflow named with another workflow's UUID is authorized and acted on as itself", async () => {
  await withFixtures(async (f) => {
    // Named with prod-flow's id. Names win over ids, so a request for that
    // string means this workflow — authorized and acted on as this one,
    // never as prod-flow.
    const impostor = await saveWorkflow(f.repo, f.prodWorkflow.id, f.devModel);

    const got = await sendRequest(
      f.ctx,
      request("workflow.get", { workflowIdOrName: f.prodWorkflow.id }),
    );
    assertAllowed(got, "workflow.get");
    assertEquals(
      (got.at(-1)?.payload?.data as { id?: string } | undefined)?.id,
      impostor.id,
    );

    const ran = await sendRequest(
      f.ctx,
      request("workflow.run", { workflowIdOrName: f.prodWorkflow.id }),
    );
    assertAllowed(ran, "workflow.run");
    const started = ran.find((frame) =>
      (frame.event as { kind?: string } | undefined)?.kind === "started"
    )?.event as { workflowName?: string } | undefined;
    assertEquals(started?.workflowName, impostor.name);

    const deleted = await sendRequest(
      f.ctx,
      request("workflow.delete", { workflowIdOrName: f.prodWorkflow.id }),
    );
    assertAllowed(deleted, "workflow.delete");
    await prodWorkflowKept(f);
    assertEquals(
      await f.repo.repoContext.workflowRepo.findById(
        createWorkflowId(impostor.id),
      ),
      null,
    );
  });
});

Deno.test("serve id-deny conformance: a tag-conditioned deny applies to a model requested by UUID", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, [
      grant({ actions: ACTIONS, resource: { kind: "model", pattern: "*" } }),
      grant({
        effect: "deny",
        actions: ACTIONS,
        resource: { kind: "model", pattern: "*" },
        condition: '"env" in tags && tags.env == "prod"',
      }),
    ]);
    assertDenied(
      await sendRequest(
        ctx,
        request("model.get", { modelIdOrName: f.prodModel.id }),
      ),
      "model:prod-db",
    );
    assertAllowed(
      await sendRequest(
        ctx,
        request("model.get", { modelIdOrName: f.devModel.id }),
      ),
      "model.get",
    );
  });
});

function registerRun(
  ctx: ConnectionContext,
  run: {
    kind: "method-run" | "workflow-run";
    resourceName: string;
    resourceId?: string;
    methodName?: string;
  },
): { runId: string; controller: AbortController } {
  const runId = crypto.randomUUID();
  const controller = new AbortController();
  const buffer = new RunEventBuffer(16);
  buffer.finish({ kind: "done" });
  ctx.activeRunRegistry!.register({
    runId,
    ...run,
    buffer,
    controller,
    startedAt: new Date(),
    completion: Promise.resolve(),
    principalId: null,
  });
  return { runId, controller };
}

Deno.test("serve id-deny conformance: cancelling a run recorded under a raw UUID is authorized on the resolved name", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, GRANTS, { detached: true });
    const audit: AuditEvent[] = [];
    (ctx as { auditEmitter?: unknown }).auditEmitter = {
      emit: (event: AuditEvent) => audit.push(event),
    };
    const { runId, controller } = registerRun(ctx, {
      kind: "method-run",
      resourceName: f.prodModel.id,
    });

    const frames = await sendRequest(
      ctx,
      { type: "cancel", id: runId },
      undefined,
      { awaitRuns: false },
    );

    // a refused bare cancel is silent, like one for an unknown id, so the
    // resource it was checked on is read from the audited denial rather than a
    // reply
    await waitFor(
      () => audit.some((event) => event.outcome === "denied"),
      "the cancel's denial to be audited",
    );
    assertEquals(frames, [], JSON.stringify(frames));
    const denial = audit.find((event) => event.outcome === "denied");
    assertEquals(denial?.resourceKind, "model");
    assertEquals(denial?.resourceName, "prod-db");
    assertEquals(controller.signal.aborted, false);
  });
});

Deno.test("serve id-deny conformance: attaching to a run authorizes the resource with the recorded id, whatever its recorded name", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, GRANTS, { detached: true });
    // Recorded under an allowed name, but the id is prod-flow's — as when a
    // workflow is renamed mid-run and another takes its old name.
    const prod = registerRun(ctx, {
      kind: "workflow-run",
      resourceName: "dev-flow",
      resourceId: f.prodWorkflow.id,
    });
    assertDenied(
      await sendRequest(
        ctx,
        request("run.attach", { runId: prod.runId }),
        undefined,
        { awaitRuns: false },
      ),
      "workflow:prod-flow",
    );

    const dev = registerRun(ctx, {
      kind: "workflow-run",
      resourceName: "dev-flow",
      resourceId: f.devWorkflow.id,
    });
    const attached = await sendRequest(
      ctx,
      request("run.attach", { runId: dev.runId }),
      undefined,
      { awaitRuns: false },
    );
    assertEquals(errorFrame(attached), undefined, JSON.stringify(attached));
    assertEquals(attached[0]?.type, "run.attached");
  });
});

Deno.test("serve id-deny conformance: a run started by UUID is recorded under the resource's name and id", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, GRANTS, { detached: true });
    const registered: { resourceName: string; resourceId?: string }[] = [];
    const register = ctx.activeRunRegistry!.register.bind(
      ctx.activeRunRegistry!,
    );
    ctx.activeRunRegistry!.register = (run) => {
      registered.push({
        resourceName: run.resourceName,
        resourceId: run.resourceId,
      });
      register(run);
    };

    await sendRequest(
      ctx,
      request("model.method.run", {
        modelIdOrName: f.devModel.id,
        methodName: "noop",
      }),
    );
    await sendRequest(
      ctx,
      request("workflow.run", { workflowIdOrName: f.devWorkflow.id }),
    );

    assertEquals(registered, [
      { resourceName: "dev-db", resourceId: f.devModel.id },
      { resourceName: "dev-flow", resourceId: f.devWorkflow.id },
    ]);
  });
});

Deno.test("serve id-deny conformance: a run's cancel fails, rather than proceeding, when its resource cannot be looked up", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, GRANTS, { detached: true });
    const { runId, controller } = registerRun(ctx, {
      kind: "workflow-run",
      resourceName: "dev-flow",
      resourceId: f.devWorkflow.id,
    });
    const failing = () => Promise.reject(new Error("repository unavailable"));
    ctx.repoContext = {
      ...ctx.repoContext,
      workflowRepo: {
        ...ctx.repoContext.workflowRepo,
        findById: failing,
        findByName: failing,
      },
    } as ConnectionContext["repoContext"];

    const frames = await sendRequest(
      ctx,
      { type: "cancel", id: runId },
      undefined,
      { awaitRuns: false },
    );

    assertEquals(errorFrame(frames)?.error?.code, "run_cancel_failed");
    assertEquals(controller.signal.aborted, false);
  });
});

Deno.test("serve id-deny conformance: an empty name runs the every-resource form, over only what the caller may read", async () => {
  await withFixtures(async (f) => {
    // libswamp treats an empty name as absent, so it is never authorized as a
    // resource named empty; it runs over only what the caller may read: dev-*
    // grants see dev-db and dev-flow, never prod
    const ctx = createServeCtx(f.repo, [
      grant({
        actions: ACTIONS,
        resource: { kind: "model", pattern: "dev-*" },
      }),
      grant({
        actions: ACTIONS,
        resource: { kind: "workflow", pattern: "dev-*" },
      }),
    ]);
    for (
      const [type, field, visible] of [
        ["model.validate", "modelIdOrName", "dev-db"],
        ["model.evaluate", "modelIdOrName", "dev-db"],
        ["workflow.validate", "workflowIdOrName", "dev-flow"],
        ["workflow.evaluate", "workflowIdOrName", "dev-flow"],
      ] as const
    ) {
      for (const payload of [{ [field]: "" }, {}]) {
        const frames = await sendRequest(ctx, request(type, payload));
        const label = `${type} ${JSON.stringify(payload)}`;
        assertEquals(errorFrame(frames), undefined, label);
        const reply = JSON.stringify(frames.find((fr) => fr.type === type));
        assert(reply.includes(visible), `${label}: ${reply}`);
        assert(!reply.includes("prod-"), `${label}: ${reply}`);
      }
    }
  });
});

Deno.test("serve id-deny conformance: validate and evaluate everything are refused without any read grant", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, [
      grant({ actions: ACTIONS, resource: { kind: "data", pattern: "*" } }),
    ]);
    for (
      const [type, kind] of [
        ["model.validate", "model"],
        ["model.evaluate", "model"],
        ["workflow.validate", "workflow"],
        ["workflow.evaluate", "workflow"],
      ] as const
    ) {
      const error = errorFrame(await sendRequest(ctx, request(type, {})));
      assertEquals(error?.error?.code, "unauthorized", type);
      assert(error!.error!.message.includes(kind), error!.error!.message);
    }
  });
});

Deno.test("serve id-deny conformance: an empty data model name takes the every-model form, as libswamp reads it", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, [
      grant({ actions: ACTIONS, resource: { kind: "data", pattern: "dev-*" } }),
    ]);

    // data.get: never authorized as a model named "". With a read grant for
    // the kind it reaches libswamp, which reports the missing name.
    const got = errorFrame(
      await sendRequest(
        ctx,
        request("data.get", { modelIdOrName: "", dataName: "state" }),
      ),
    );
    assertEquals(got?.error?.code, "data_get_failed");
    assertStringIncludes(got!.error!.message, "behavior name or --workflow");

    // data.list: takes the any-grant path whose results are filtered per
    // item, not a named check on "".
    const listed = errorFrame(
      await sendRequest(ctx, request("data.list", { modelIdOrName: "" })),
    );
    assertNotEquals(listed?.error?.code, "unauthorized");
  });
});

Deno.test("serve id-deny conformance: cancelling a run whose workflow was deleted is not judged by a newcomer that took its name", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, [
      grant({ actions: ACTIONS, resource: { kind: "workflow", pattern: "*" } }),
      grant({
        effect: "deny",
        actions: ACTIONS,
        resource: { kind: "workflow", pattern: "*" },
        condition: '"env" in tags && tags.env == "prod"',
      }),
    ], { detached: true });
    const original = await saveWorkflow(f.repo, "reused", f.devModel);
    const { runId, controller } = registerRun(ctx, {
      kind: "workflow-run",
      resourceName: "reused",
      resourceId: original.id,
    });
    controller.signal.addEventListener(
      "abort",
      () => ctx.activeRunRegistry!.deregister(runId),
    );
    await f.repo.repoContext.workflowRepo.delete(original.id);
    await saveWorkflow(f.repo, "reused", f.devModel, { env: "prod" });

    await sendRequest(
      ctx,
      request("workflow.cancel", { runId }),
      undefined,
      { awaitRuns: false },
    );

    // The run is authorized on its own workflow — gone, so on its recorded
    // name — never on the newcomer's tags.
    assertEquals(controller.signal.aborted, true);
  });
});

async function copyDefinitionAs(
  f: Fixtures,
  source: Definition,
  name: string,
): Promise<void> {
  const path = f.repo.repoContext.definitionRepo.getPath(
    f.repo.modelType,
    source.id,
  );
  await Deno.writeTextFile(
    join(dirname(path), `${name}.yaml`),
    (await Deno.readTextFile(path)).replace(
      `name: ${source.name}`,
      `name: ${name}`,
    ),
  );
}

Deno.test("serve id-deny conformance: a model sharing a denied model's id is acted on as itself, never as the denied one", async () => {
  await withFixtures(async (f) => {
    // safe-model is a copied file that kept prod-db's id. A scan of the
    // definitions leaves the id cache pointing at whichever file came last.
    await copyDefinitionAs(f, f.prodModel, "safe-model");
    await f.repo.repoContext.definitionRepo.findByNameGlobal("safe-model");
    await f.repo.repoContext.definitionRepo.findByNameGlobal("prod-db");

    const got = await sendRequest(
      f.ctx,
      request("model.get", { modelIdOrName: "safe-model" }),
    );
    assertAllowed(got, "model.get");
    assertEquals(
      (got.at(-1)?.payload?.data as { name?: string } | undefined)?.name,
      "safe-model",
    );

    const deleted = await sendRequest(
      f.ctx,
      request("model.delete", { modelIdOrName: "safe-model", force: true }),
    );
    assertAllowed(deleted, "model.delete");
    await prodModelKept(f);
    assertEquals(
      await f.repo.repoContext.definitionRepo.findByNameGlobal("safe-model"),
      null,
    );
  });
});

Deno.test("serve id-deny conformance: a workflow sharing a denied workflow's id is acted on as itself, never as the denied one", async () => {
  await withFixtures(async (f) => {
    const workflowRepo = f.repo.repoContext.workflowRepo;
    const path = workflowRepo.getPath(f.prodWorkflow.id);
    await Deno.writeTextFile(
      join(dirname(path), "workflow-safe-flow.yaml"),
      (await Deno.readTextFile(path)).replace(
        "name: prod-flow",
        "name: safe-flow",
      ),
    );
    await workflowRepo.findByName("safe-flow");
    await workflowRepo.findByName("prod-flow");

    const got = await sendRequest(
      f.ctx,
      request("workflow.get", { workflowIdOrName: "safe-flow" }),
    );
    assertAllowed(got, "workflow.get");
    assertEquals(
      (got.at(-1)?.payload?.data as { name?: string } | undefined)?.name,
      "safe-flow",
    );

    const deleted = await sendRequest(
      f.ctx,
      request("workflow.delete", { workflowIdOrName: "safe-flow" }),
    );
    assertAllowed(deleted, "workflow.delete");
    await prodWorkflowKept(f);
  });
});

async function copyWorkflowAs(f: Fixtures, name: string): Promise<void> {
  const workflowRepo = f.repo.repoContext.workflowRepo;
  const path = workflowRepo.getPath(f.prodWorkflow.id);
  await Deno.writeTextFile(
    join(dirname(path), `workflow-${name}.yaml`),
    (await Deno.readTextFile(path)).replace(
      "name: prod-flow",
      `name: ${name}`,
    ),
  );
}

Deno.test("serve id-deny conformance: a hex-named model shadowed by an output prefix is authorized as the output's owner", async () => {
  await withFixtures(async (f) => {
    const prodOutput = await saveOutput(f.repo, f.prodModel);
    const prefix = prodOutput.id.slice(0, 8);
    // An allowed model whose name is the prefix: the read still matches the
    // output first, so the name must not be what is authorized.
    await saveModel(f.repo, prefix);
    for (
      const [type, field] of [
        ["model.output.get", "outputIdOrModelName"],
        ["model.method.history.get", "outputIdOrModelName"],
        ["model.method.history.logs", "outputIdOrModelName"],
      ] as const
    ) {
      assertDenied(
        await sendRequest(f.ctx, request(type, { [field]: prefix })),
        "model:prod-db",
      );
    }
  });
});

Deno.test("serve id-deny conformance: an output shared with a denied copy is refused, by prefix and by the copy's name", async () => {
  await withFixtures(async (f) => {
    await copyDefinitionAs(f, f.prodModel, "safe-model");
    const prodOutput = await saveOutput(f.repo, f.prodModel);
    for (
      const value of [prodOutput.id.slice(0, 8), "safe-model"]
    ) {
      assertDenied(
        await sendRequest(
          f.ctx,
          request("model.output.get", { outputIdOrModelName: value }),
        ),
        "model:prod-db",
      );
    }
  });
});

Deno.test("serve id-deny conformance: a run recorded by a denied workflow is refused when read by a copy's name", async () => {
  await withFixtures(async (f) => {
    await copyWorkflowAs(f, "safe-flow");
    await saveRun(f.repo, f.prodWorkflow);
    for (
      const [type, field] of [
        ["workflow.history.get", "workflowIdOrName"],
        ["workflow.history.logs", "runIdOrWorkflow"],
      ] as const
    ) {
      assertDenied(
        await sendRequest(f.ctx, request(type, { [field]: "safe-flow" })),
        "workflow:prod-flow",
      );
    }
  });
});

Deno.test("serve id-deny conformance: a tag-conditioned deny applies to an output requested by prefix", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, [
      grant({ actions: ACTIONS, resource: { kind: "model", pattern: "*" } }),
      grant({
        effect: "deny",
        actions: ACTIONS,
        resource: { kind: "model", pattern: "*" },
        condition: '"env" in tags && tags.env == "prod"',
      }),
    ]);
    assertDenied(
      await sendRequest(
        ctx,
        request("model.output.get", {
          outputIdOrModelName: await outputPrefix(f, f.prodModel),
        }),
      ),
      "model:prod-db",
    );
    assertAllowed(
      await sendRequest(
        ctx,
        request("model.output.get", {
          outputIdOrModelName: await outputPrefix(f, f.devModel),
        }),
      ),
      "model.output.get",
    );
  });
});

Deno.test("serve id-deny conformance: an output of a deleted model is authorized on its definition id", async () => {
  await withFixtures(async (f) => {
    const prefix = await outputPrefix(f, f.prodModel);
    await f.repo.repoContext.definitionRepo.delete(
      f.repo.modelType,
      f.prodModel.id,
      f.prodModel.name,
    );
    const ctx = createServeCtx(f.repo, [
      grant({ actions: ACTIONS, resource: { kind: "model", pattern: "*" } }),
      grant({
        effect: "deny",
        actions: ACTIONS,
        resource: { kind: "model", pattern: f.prodModel.id },
      }),
    ]);
    assertDenied(
      await sendRequest(
        ctx,
        request("model.output.get", { outputIdOrModelName: prefix }),
      ),
      `model:${f.prodModel.id}`,
    );
  });
});

Deno.test("serve id-deny conformance: a run of a deleted workflow is authorized on its recorded name", async () => {
  await withFixtures(async (f) => {
    const prefix = await runPrefix(f, f.prodWorkflow);
    await f.repo.repoContext.workflowRepo.delete(
      f.prodWorkflow.id,
      f.prodWorkflow.name,
    );
    assertDenied(
      await sendRequest(
        f.ctx,
        request("workflow.history.get", { workflowIdOrName: prefix }),
      ),
      "workflow:prod-flow",
    );
  });
});

const PROD_OUTPUT = "abc00000-0000-4000-8000-000000000001";
const DEV_OUTPUT = "abc11111-0000-4000-8000-000000000001";
const PROD_RUN = "abd00000-0000-4000-8000-000000000001";
const DEV_RUN = "abd11111-0000-4000-8000-000000000001";

const AMBIGUOUS_READS = [
  ["model.output.get", "outputIdOrModelName", "abc"],
  ["model.output.data", "outputIdArg", "abc"],
  ["model.output.logs", "outputIdArg", "abc"],
  ["model.method.history.get", "outputIdOrModelName", "abc"],
  ["model.method.history.logs", "outputIdOrModelName", "abc"],
  ["workflow.history.get", "workflowIdOrName", "abd"],
  ["workflow.history.logs", "runIdOrWorkflow", "abd"],
] as const;

function ambiguousIds(frames: Frame[], prefix: string): string[] {
  const message = errorFrame(frames)?.error?.message ?? "";
  const [head, ...ids] = message.split("\n");
  assertEquals(
    head,
    `Ambiguous ID prefix "${prefix}" matches:`,
    JSON.stringify(frames),
  );
  return ids.map((id) => id.trim()).sort();
}

Deno.test("serve id-deny conformance: an ambiguous prefix lists only the outputs and runs the caller may read (swamp-club#2743)", async () => {
  await withFixtures(async (f) => {
    await saveOutput(f.repo, f.prodModel, PROD_OUTPUT);
    await saveOutput(f.repo, f.devModel, DEV_OUTPUT);
    await saveRun(f.repo, f.prodWorkflow, PROD_RUN);
    await saveRun(f.repo, f.devWorkflow, DEV_RUN);
    for (const [type, field, prefix] of AMBIGUOUS_READS) {
      const frames = await sendRequest(
        f.ctx,
        request(type, { [field]: prefix }),
      );
      assertEquals(
        ambiguousIds(frames, prefix),
        [prefix === "abc" ? DEV_OUTPUT : DEV_RUN],
        type,
      );
      // Unauthenticated serve, like the CLI, still lists every match.
      assertEquals(
        ambiguousIds(
          await sendRequest(f.admin, request(type, { [field]: prefix })),
          prefix,
        ),
        prefix === "abc" ? [PROD_OUTPUT, DEV_OUTPUT] : [PROD_RUN, DEV_RUN],
        type,
      );
    }
  });
});

Deno.test("serve id-deny conformance: an ambiguous prefix matching only denied outputs or runs is refused on their owner (swamp-club#2743)", async () => {
  await withFixtures(async (f) => {
    await saveOutput(f.repo, f.prodModel, PROD_OUTPUT);
    await saveOutput(f.repo, f.prodModel, DEV_OUTPUT);
    await saveRun(f.repo, f.prodWorkflow, PROD_RUN);
    await saveRun(f.repo, f.prodWorkflow, DEV_RUN);
    for (const [type, field, prefix] of AMBIGUOUS_READS) {
      assertDenied(
        await sendRequest(f.ctx, request(type, { [field]: prefix })),
        prefix === "abc" ? "model:prod-db" : "workflow:prod-flow",
      );
    }
  });
});

Deno.test("serve id-deny conformance: a data deny drops an output from an ambiguous data or logs read only (swamp-club#2743)", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, [
      grant({ actions: ACTIONS, resource: { kind: "model", pattern: "*" } }),
      grant({ actions: ACTIONS, resource: { kind: "data", pattern: "*" } }),
      grant({
        effect: "deny",
        actions: ACTIONS,
        resource: { kind: "data", pattern: "prod-*" },
      }),
    ]);
    await saveOutput(f.repo, f.prodModel, PROD_OUTPUT);
    await saveOutput(f.repo, f.devModel, DEV_OUTPUT);
    for (const [type, field, prefix] of AMBIGUOUS_READS) {
      if (prefix !== "abc") continue;
      const content = type === "model.output.data" ||
        type === "model.output.logs";
      assertEquals(
        ambiguousIds(
          await sendRequest(ctx, request(type, { [field]: prefix })),
          prefix,
        ),
        content ? [DEV_OUTPUT] : [PROD_OUTPUT, DEV_OUTPUT],
        type,
      );
    }
  });
});

Deno.test("serve id-deny conformance: output data and logs need a data read on the output's model (swamp-club#2739)", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, [
      grant({ actions: ACTIONS, resource: { kind: "model", pattern: "*" } }),
      grant({ actions: ACTIONS, resource: { kind: "data", pattern: "*" } }),
      grant({
        effect: "deny",
        actions: ACTIONS,
        resource: { kind: "data", pattern: "prod-*" },
      }),
    ]);
    const prodPrefix = await outputPrefix(f, f.prodModel);
    const devPrefix = await outputPrefix(f, f.devModel);
    for (const type of ["model.output.data", "model.output.logs"]) {
      assertDenied(
        await sendRequest(ctx, request(type, { outputIdArg: prodPrefix })),
        "data:prod-db",
      );
      assertAllowed(
        await sendRequest(ctx, request(type, { outputIdArg: devPrefix })),
        type,
      );
    }
    assertDenied(
      await sendRequest(
        ctx,
        request("data.get", { modelIdOrName: "prod-db", dataName: "state" }),
      ),
      "data:prod-db",
    );
    // Output metadata is not data content: a model read is enough.
    assertAllowed(
      await sendRequest(
        ctx,
        request("model.output.get", { outputIdOrModelName: prodPrefix }),
      ),
      "model.output.get",
    );
  });
});

Deno.test("serve id-deny conformance: an output whose model's type is not registered is never read by prefix", async () => {
  await withFixtures(async (f) => {
    const uninstalled = ModelType.create(
      `@acme/uninstalled-${crypto.randomUUID().slice(0, 8)}`,
    );
    const definition = DefinitionEntity.create({
      name: "prod-acme",
      type: uninstalled.normalized,
      globalArguments: {},
    });
    await f.repo.repoContext.definitionRepo.save(uninstalled, definition);
    const output = ModelOutput.create({
      definitionId: definition.id,
      methodName: "noop",
      status: "succeeded",
      provenance: {
        definitionHash: "hash",
        modelVersion: "1",
        triggeredBy: "manual",
      },
    });
    await f.repo.repoContext.outputRepo.save(uninstalled, "noop", output);
    // outputs are only listed for registered types, so the prefix matches
    // nothing and prod-acme's output is not returned; were it listed, prod-acme
    // would own it, as the owner lookup walks unregistered types too
    const prefix = output.id.slice(0, 8);
    const frames = await sendRequest(
      f.ctx,
      request("model.output.get", { outputIdOrModelName: prefix }),
    );
    assertEquals(errorFrame(frames)?.error, {
      code: "model_output_get_failed",
      message: `Output or behavior not found: ${prefix}`,
    });
  });
});

async function mixedRun(f: Fixtures) {
  const prodState = await saveData(f.repo, f.prodModel, "prod-state");
  const devState = await saveData(f.repo, f.devModel, "dev-state");
  const mix = await saveWorkflow(f.repo, "mix-flow", f.devModel);
  const run = await saveRunWithData(f.repo, mix, [prodState, devState]);
  return { mix, run };
}

Deno.test("serve id-deny conformance: workflow-scoped data.get is refused on the owner of the item it returns", async () => {
  await withFixtures(async (f) => {
    const { mix, run } = await mixedRun(f);
    for (
      const scope of [
        { workflowName: "mix-flow" },
        { workflowName: mix.id },
        { workflowName: "mix-flow", runId: run.id },
      ]
    ) {
      assertDenied(
        await sendRequest(
          f.ctx,
          request("data.get", { ...scope, dataName: "prod-state" }),
        ),
        "data:prod-db",
      );
      assertAllowed(
        await sendRequest(
          f.ctx,
          request("data.get", { ...scope, dataName: "dev-state" }),
        ),
        "data.get",
      );
    }
  });
});

Deno.test("serve id-deny conformance: workflow-scoped data.get honours grants scoped to named resources", async () => {
  await withFixtures(async (f) => {
    await mixedRun(f);
    const ctx = createServeCtx(f.repo, [
      grant({
        actions: ["read"],
        resource: { kind: "workflow", pattern: "mix-flow" },
      }),
      grant({
        actions: ["read"],
        resource: { kind: "data", pattern: "dev-db" },
      }),
    ]);
    assertAllowed(
      await sendRequest(
        ctx,
        request("data.get", {
          workflowName: "mix-flow",
          dataName: "dev-state",
        }),
      ),
      "data.get",
    );
    assertDenied(
      await sendRequest(
        ctx,
        request("data.get", {
          workflowName: "mix-flow",
          dataName: "prod-state",
        }),
      ),
      "data:prod-db",
    );
  });
});

Deno.test("serve id-deny conformance: workflow-scoped data reads need read on the workflow before any run is looked up", async () => {
  await withFixtures(async (f) => {
    const { run } = await mixedRun(f);
    const ctx = createServeCtx(f.repo, [
      grant({ actions: ["read"], resource: { kind: "data", pattern: "*" } }),
    ]);
    for (
      const [type, payload] of [
        ["data.get", { workflowName: "mix-flow", dataName: "dev-state" }],
        ["data.get", {
          workflowName: "mix-flow",
          runId: "nope",
          dataName: "x",
        }],
        ["data.list", { workflowName: "mix-flow" }],
      ] as const
    ) {
      const frames = await sendRequest(ctx, request(type, payload));
      assertDenied(frames, "workflow:mix-flow");
      assert(!JSON.stringify(frames).includes(run.id), type);
    }
  });
});

Deno.test("serve id-deny conformance: workflow-scoped data.get never names a same-named item the caller cannot read (swamp-club#2948)", async () => {
  await withFixtures(async (f) => {
    const devState = await saveData(f.repo, f.devModel, "shared-state");
    const prodState = await saveData(f.repo, f.prodModel, "shared-state");
    const mix = await saveWorkflow(f.repo, "state-flow", f.devModel);
    await saveRunWithData(f.repo, mix, [devState, prodState]);
    const get = request("data.get", {
      workflowName: "state-flow",
      dataName: "shared-state",
    });
    const warningsOf = (frames: Frame[]) => {
      const reply = frames.find((fr) => fr.type === "data.get") as {
        payload?: { data?: { modelName?: string; warnings?: string[] } };
      };
      assertEquals(reply.payload?.data?.modelName, "dev-db");
      return reply.payload?.data?.warnings ?? [];
    };

    const restricted = await sendRequest(f.ctx, get);
    assertAllowed(restricted, "data.get");
    const hidden = warningsOf(restricted);
    assertEquals(hidden.length, 1, JSON.stringify(hidden));
    assert(!JSON.stringify(restricted).includes("prod-db"));

    const open = createServeCtx(f.repo, [
      grant({
        actions: ["read"],
        resource: { kind: "workflow", pattern: "*" },
      }),
      grant({ actions: ["read"], resource: { kind: "data", pattern: "*" } }),
    ]);
    const shown = warningsOf(await sendRequest(open, get));
    assertEquals(shown.length, 2, JSON.stringify(shown));
    assert(shown[1].includes("prod-db"), shown[1]);
  });
});

Deno.test("serve id-deny conformance: a workflow-scoped data.get names a same-named producer at another version (swamp-club#2948)", async () => {
  await withFixtures(async (f) => {
    const lintModel = await saveModel(f.repo, "lint-db");
    const save = async (model: Definition) => {
      const data = Data.create({
        name: "versioned",
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: { type: "resource", modelName: model.name },
        ownerDefinition: {
          ownerType: "model-method",
          ownerRef: `${f.repo.modelType.normalized}:${model.id}`,
        },
      });
      const saved = await f.repo.repoContext.unifiedDataRepo.save(
        f.repo.modelType,
        model.id,
        data,
        new TextEncoder().encode("{}"),
      );
      return { data, version: saved.version };
    };
    await save(f.devModel);
    const devV2 = await save(f.devModel);
    const lintV1 = await save(lintModel);
    assertEquals([devV2.version, lintV1.version], [2, 1]);

    const flow = await saveWorkflow(f.repo, "versioned-flow", f.devModel);
    const created = WorkflowRun.create(flow).toData();
    const artifact = (saved: { data: Data; version: number }) => ({
      dataId: saved.data.id,
      name: saved.data.name,
      version: saved.version,
      tags: { ...saved.data.tags },
    });
    await f.repo.repoContext.workflowRunRepo.save(
      flow.id,
      WorkflowRun.fromData({
        ...created,
        status: "succeeded",
        jobs: created.jobs.map((job) => ({
          ...job,
          status: "succeeded",
          steps: job.steps.map((step) => ({
            ...step,
            status: "succeeded",
            dataArtifacts: [artifact(devV2), artifact(lintV1)],
          })),
        })),
      }),
    );

    const open = createServeCtx(f.repo, [
      grant({
        actions: ["read"],
        resource: { kind: "workflow", pattern: "*" },
      }),
      grant({ actions: ["read"], resource: { kind: "data", pattern: "*" } }),
    ]);
    const frames = await sendRequest(
      open,
      request("data.get", {
        workflowName: "versioned-flow",
        dataName: "versioned",
      }),
    );
    assertAllowed(frames, "data.get");
    const reply = frames.find((fr) => fr.type === "data.get") as {
      payload?: {
        data?: {
          modelName?: string;
          version?: number;
          alternatives?: Array<{ modelName: string; version: number }>;
        };
      };
    };
    const data = reply.payload?.data;
    assertEquals([data?.modelName, data?.version], ["dev-db", 2]);
    assertEquals(
      data?.alternatives?.map((alt) => [alt.modelName, alt.version]),
      [["lint-db", 1]],
    );
  });
});

Deno.test("serve id-deny conformance: workflow-scope data is named, filtered and refused as its workflow", async () => {
  await withFixtures(async (f) => {
    const summary = await saveWorkflowData(f.repo, f.prodWorkflow, "summary");
    await saveRunWithData(f.repo, f.prodWorkflow, [], [summary]);
    const readAll = grant({
      actions: ["read"],
      resource: { kind: "workflow", pattern: "*" },
    });
    const denyProdData = grant({
      effect: "deny",
      actions: ["read"],
      resource: { kind: "data", pattern: "prod-*" },
    });
    const dataAll = grant({
      actions: ["read"],
      resource: { kind: "data", pattern: "*" },
    });

    const open = createServeCtx(f.repo, [readAll, dataAll]);
    const got = await sendRequest(
      open,
      request("data.get", { workflowName: "prod-flow", dataName: "summary" }),
    );
    assertAllowed(got, "data.get");
    const reply = got.find((fr) => fr.type === "data.get") as {
      payload?: { data?: { modelName?: string } };
    };
    assertEquals(reply.payload?.data?.modelName, "prod-flow");

    const denied = createServeCtx(f.repo, [readAll, dataAll, denyProdData]);
    assertDenied(
      await sendRequest(
        denied,
        request("data.get", { workflowName: "prod-flow", dataName: "summary" }),
      ),
      "data:prod-flow",
    );
    const listed = JSON.stringify(
      await sendRequest(
        denied,
        request("data.list", { workflowName: "prod-flow" }),
      ),
    );
    assert(!listed.includes('"summary"'), listed);
  });
});

Deno.test("serve id-deny conformance: a read by UUID is audited under the name it resolved to", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, GRANTS);
    const audit: AuditEvent[] = [];
    (ctx as { auditEmitter?: unknown }).auditEmitter = {
      emit: (event: AuditEvent) => audit.push(event),
    };
    await sendRequest(
      ctx,
      request("data.get", { modelIdOrName: f.devModel.id, dataName: "state" }),
    );
    await sendRequest(
      ctx,
      request("model.get", { modelIdOrName: f.devModel.id }),
    );
    const responses = audit.filter((event) => event.stage === "response");
    assertEquals(
      responses.map((event) => [event.action, event.resourceName]),
      [["data.get", "dev-db"], ["model.get", "dev-db"]],
    );
  });
});

Deno.test("serve id-deny conformance: cancelling a method run is judged with its method, as the run was", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, [
      ...(["model", "data", "workflow"] as const).map((kind) =>
        grant({ actions: ACTIONS, resource: { kind, pattern: "*" } })
      ),
      grant({
        effect: "deny",
        actions: ["run"],
        resource: { kind: "model", pattern: "*" },
        condition: 'methodName == "noop"',
      }),
    ], { detached: true });
    const run = (methodName: string) =>
      registerRun(ctx, {
        kind: "method-run",
        resourceName: f.devModel.name,
        resourceId: f.devModel.id,
        methodName,
      });

    const denied = run("noop");
    await sendRequest(ctx, { type: "cancel", id: denied.runId }, undefined, {
      awaitRuns: false,
    });
    assertEquals(denied.controller.signal.aborted, false);

    const allowed = run("sync");
    await sendRequest(ctx, { type: "cancel", id: allowed.runId }, undefined, {
      awaitRuns: false,
    });
    await waitFor(
      () => allowed.controller.signal.aborted,
      "the sync run to be cancelled",
    );
  });
});

Deno.test("serve id-deny conformance: a run attach is audited under its run id, not the model it authorized", async () => {
  await withFixtures(async (f) => {
    const ctx = createServeCtx(f.repo, GRANTS, { detached: true });
    const audit: AuditEvent[] = [];
    (ctx as { auditEmitter?: unknown }).auditEmitter = {
      emit: (event: AuditEvent) => audit.push(event),
    };
    const { runId } = registerRun(ctx, {
      kind: "method-run",
      resourceName: f.devModel.name,
      resourceId: f.devModel.id,
    });

    await sendRequest(ctx, request("run.attach", { runId }), undefined, {
      awaitRuns: false,
    });

    const attach = audit.find((event) =>
      event.action === "run.attach" && event.stage === "response"
    );
    assertEquals(attach?.resourceName, runId);
  });
});

Deno.test("serve id-deny conformance: model.create with a type that does not parse gets an error reply", async () => {
  await withFixtures(async (f) => {
    const frames = await sendRequest(
      f.ctx,
      request("model.create", { typeArg: "", name: "new-model" }),
    );
    const error = errorFrame(frames);
    assert(error, `an error frame: ${JSON.stringify(frames)}`);
    assertNotEquals(error.error?.code, "unauthorized");
  });
});

// data.query's latestRun(workflow) resolves a workflow by name or id and reads
// its latest run, so it is authorized as a history read of that run

function latestRunQuery(workflow: string) {
  return request("data.query", {
    predicate: `workflowRunId == latestRun(${JSON.stringify(workflow)})`,
  });
}

Deno.test("serve id-deny conformance: latestRun by a denied workflow's UUID is refused, naming only the UUID", async () => {
  await withFixtures(async (f) => {
    const run = await saveRun(f.repo, f.prodWorkflow);
    await saveRunStepData(f.repo, f.devModel, run, "out");
    const frames = await sendRequest(f.ctx, latestRunQuery(f.prodWorkflow.id));
    const error = errorFrame(frames);
    assertEquals(error?.error?.code, "data_query_failed");
    assertEquals(
      error?.error?.message,
      `Workflow not found: ${f.prodWorkflow.id}`,
    );
    assert(!JSON.stringify(frames).includes(run.id));
    const devRun = await saveRun(f.repo, f.devWorkflow);
    await saveRunStepData(f.repo, f.devModel, devRun, "out");
    const allowed = await sendRequest(
      f.ctx,
      latestRunQuery(f.devWorkflow.id),
    );
    assertEquals(errorFrame(allowed), undefined, JSON.stringify(allowed));
    assertStringIncludes(JSON.stringify(allowed), devRun.id);
  });
});

Deno.test("serve id-deny conformance: latestRun by a copy's name is refused when the run was recorded by a denied workflow", async () => {
  await withFixtures(async (f) => {
    await copyWorkflowAs(f, "safe-flow");
    const run = await saveRun(f.repo, f.prodWorkflow);
    await saveRunStepData(f.repo, f.devModel, run, "out");
    const ctx = createServeCtx(f.repo, GRANTS);
    const audit: AuditEvent[] = [];
    (ctx as { auditEmitter?: unknown }).auditEmitter = {
      emit: (event: AuditEvent) => audit.push(event),
    };
    const frames = await sendRequest(ctx, latestRunQuery("safe-flow"));
    const error = errorFrame(frames);
    assertEquals(error?.error?.code, "data_query_failed");
    assertEquals(error?.error?.message, "Workflow not found: safe-flow");
    assert(!JSON.stringify(frames).includes(run.id));
    assert(
      audit.some((event) =>
        event.outcome === "denied" && event.resourceKind === "workflow" &&
        event.resourceName === "prod-flow"
      ),
      JSON.stringify(audit),
    );
  });
});

// data.query's model(name) resolves a model by name or id, so it is authorized
// as a model-scoped data.get of that model is

function modelQuery(model: string, fn = "model") {
  return request("data.query", {
    predicate: `${fn}(${JSON.stringify(model)})`,
  });
}

Deno.test("serve id-deny conformance: model() by a denied or missing model fails alike, naming only the argument", async () => {
  await withFixtures(async (f) => {
    const allowed = await sendRequest(f.ctx, modelQuery("dev-db"));
    assertEquals(errorFrame(allowed), undefined, JSON.stringify(allowed));
    assertStringIncludes(JSON.stringify(allowed), f.devModel.id);

    for (
      const [reference, label] of [
        ["prod-db", "denied by name"],
        [f.prodModel.id, "denied by id"],
        ["no-such-db", "missing"],
      ]
    ) {
      const frames = await sendRequest(f.ctx, modelQuery(reference));
      const error = errorFrame(frames);
      assertEquals(error?.error?.code, "data_query_failed", label);
      assertEquals(
        error?.error?.message,
        `Behavior not found: ${reference}`,
        label,
      );
      // Only the argument is echoed: the denied model's id never leaks
      // through a by-name reference.
      if (reference !== f.prodModel.id) {
        assert(!JSON.stringify(frames).includes(f.prodModel.id), label);
      }
    }

    const admin = await sendRequest(f.admin, modelQuery("prod-db"));
    assertEquals(errorFrame(admin), undefined, JSON.stringify(admin));
    assertStringIncludes(JSON.stringify(admin), f.prodModel.id);
  });
});

// behavior(x) is the behavior spelling of model(): collected with it and
// resolved by the same authorizing resolver, so it never reads what model() may
// not
Deno.test("serve id-deny conformance: behavior() is authorized exactly as model() is", async () => {
  await withFixtures(async (f) => {
    const allowed = await sendRequest(f.ctx, modelQuery("dev-db", "behavior"));
    assertEquals(errorFrame(allowed), undefined, JSON.stringify(allowed));
    assertStringIncludes(JSON.stringify(allowed), f.devModel.id);

    for (
      const [predicate, reference, label] of [
        ['behavior("prod-db")', "prod-db", "denied by name"],
        [`behavior("${f.prodModel.id}")`, f.prodModel.id, "denied by id"],
        ['behavior("no-such-db")', "no-such-db", "missing"],
        ['model("dev-db") || behavior("prod-db")', "prod-db", "mixed"],
        ['behavior("dev-db") || model("prod-db")', "prod-db", "mixed model"],
      ]
    ) {
      const frames = await sendRequest(
        f.ctx,
        request("data.query", { predicate }),
      );
      const error = errorFrame(frames);
      assertEquals(error?.error?.code, "data_query_failed", label);
      assertEquals(
        error?.error?.message,
        `Behavior not found: ${reference}`,
        label,
      );
      if (reference !== f.prodModel.id) {
        assert(!JSON.stringify(frames).includes(f.prodModel.id), label);
      }
    }

    const admin = await sendRequest(
      f.admin,
      modelQuery("prod-db", "behavior"),
    );
    assertEquals(errorFrame(admin), undefined, JSON.stringify(admin));
    assertStringIncludes(JSON.stringify(admin), f.prodModel.id);
  });
});

Deno.test("serve id-deny conformance: data.query by a renamed item's old name still filters by owner (swamp-club#2968)", async () => {
  await withFixtures(async (f) => {
    await f.repo.repoContext.unifiedDataRepo.rename(
      f.repo.modelType,
      f.prodModel.id,
      "state",
      "renamed-state",
    );
    const namesOf = async (ctx: ConnectionContext) => {
      const frames = await sendRequest(
        ctx,
        request("data.query", { predicate: 'name == "state"' }),
      );
      assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
      const reply = frames.find((fr) => fr.type === "data.query") as {
        payload?: {
          data?: { results?: Array<{ modelName: string; name: string }> };
        };
      };
      return (reply.payload?.data?.results ?? [])
        .map((r) => `${r.modelName}/${r.name}`).sort();
    };

    assertEquals(await namesOf(f.ctx), ["dev-db/state"]);
    assertEquals(await namesOf(f.admin), [
      "dev-db/state",
      "prod-db/renamed-state",
    ]);
  });
});

Deno.test("serve id-deny conformance: a direct run is authorized on the definition definitionName names (swamp-club#2672)", async () => {
  for (const grants of [GRANTS, TAG_GRANTS]) {
    for (const detached of [false, true]) {
      await withFixtures(async (f) => {
        const ctx = createServeCtx(f.repo, grants, { detached });
        const type = f.repo.modelType.normalized;
        const stored = (d: Definition) =>
          JSON.stringify([d.version, d.tags, d.globalArguments]);
        const before = stored(f.prodModel);
        for (const definitionName of ["prod-db", f.prodModel.id]) {
          assertDenied(
            await sendRequest(
              ctx,
              request("model.method.run", {
                modelIdOrName: "dev-db",
                typeArg: type,
                definitionName,
                methodName: "noop",
              }),
            ),
            "model:prod-db",
          );
        }
        const kept = await f.repo.repoContext.definitionRepo.findByNameGlobal(
          "prod-db",
        );
        assertEquals(kept && stored(kept.definition), before);

        assertAllowed(
          await sendRequest(
            ctx,
            request("model.method.run", {
              modelIdOrName: "dev-db",
              typeArg: type,
              definitionName: "dev-db",
              methodName: "noop",
            }),
          ),
          "model.method.run",
        );
      }, grants);
    }
  }
});
