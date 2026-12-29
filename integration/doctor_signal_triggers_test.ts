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

import "../src/domain/models/models.ts";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { z } from "zod";
import { openLocalSignalTriggerContext } from "../src/cli/commands/doctor_extensions.ts";
import { LIFECYCLE_TRIGGER_PRINCIPAL } from "../src/domain/access/service_principal.ts";
import { Data } from "../src/domain/data/data.ts";
import {
  type Grant,
  GRANT_MODEL_TYPE,
} from "../src/domain/models/access/grant_model.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { extensionMemberDoctorDeps } from "../src/libswamp/extensions/doctor.ts";
import { checkSignalTriggers } from "../src/libswamp/extensions/doctor_signal_triggers.ts";
import { handleDoctorExtensions } from "../src/serve/handlers/admin_handlers.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { createSignalSender } from "../src/serve/signal_sender.ts";
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import type { AuditEmitter } from "../src/domain/serve_audit/audit_emitter.ts";
import {
  CALLER,
  createServeCtx,
  grant,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const SENDER_GRANT: Partial<Grant> = {
  subject: { kind: "service", name: LIFECYCLE_TRIGGER_PRINCIPAL.id },
  actions: ["signal"],
};

function deployWorkflow(name: string): Workflow {
  return Workflow.create({
    name,
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "gate",
        task: StepTask.waitForSignal(
          60,
          { type: "object", properties: {} },
          "go",
        ),
      })],
    })],
  });
}

function trigger(workflow: string) {
  return { type: "@acme/change", label: "l", workflow, key: "go" };
}

async function saveGrant(repo: ServeRepo, stored: Grant): Promise<void> {
  await repo.repoContext.unifiedDataRepo.save(
    GRANT_MODEL_TYPE,
    crypto.randomUUID(),
    Data.create({
      name: "grant-main",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      tags: { type: "resource" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
    }),
    new TextEncoder().encode(JSON.stringify(stored)),
  );
}

Deno.test("doctor signal triggers: a local run and signal delivery agree on the grants stored in a repo", async () => {
  await withServeRepo(async (repo) => {
    const names = {
      allowed: "deploy-allowed",
      denied: "deploy-denied",
      ungranted: "deploy-ungranted",
    };
    const saved: Record<string, Workflow> = {};
    for (const name of Object.values(names)) {
      saved[name] = deployWorkflow(name);
      await repo.repoContext.workflowRepo.save(saved[name]);
    }
    const on = (pattern: string) => ({ kind: "workflow" as const, pattern });
    const grants = [
      grant({ ...SENDER_GRANT, resource: on(names.allowed) }),
      grant({ ...SENDER_GRANT, resource: on(names.denied) }),
      grant({
        ...SENDER_GRANT,
        effect: "deny",
        resource: on(names.denied),
      }),
    ];
    for (const stored of grants) await saveGrant(repo, stored);
    const sender = createSignalSender(createServeCtx(repo, grants));

    // with no grant on every workflow, delivery refuses an absent one as forbidden
    const cases: [target: string, code: string, findings: string[]][] = [
      [names.allowed, "no_open_wait", []],
      [saved[names.allowed].id, "no_open_wait", []],
      [names.denied, "forbidden", ["signal_grant_missing"]],
      [names.ungranted, "forbidden", ["signal_grant_missing"]],
      [saved[names.ungranted].id, "forbidden", ["signal_grant_missing"]],
      ["absent", "forbidden", ["signal_workflow_missing"]],
    ];
    for (const [target, code, kinds] of cases) {
      const sent = await sender.send({
        sender: LIFECYCLE_TRIGGER_PRINCIPAL,
        workflow: target,
        key: "go",
        payload: {},
        idempotencyKey: `lt:${crypto.randomUUID()}`,
        chain: { id: "c:v1", depth: 1 },
      }, new AbortController().signal);
      assertEquals(
        sent.outcome === "refused" ? sent.code : sent.outcome,
        code,
        target,
      );
      const { findings, skipped } = await checkSignalTriggers(
        [trigger(target)],
        () => openLocalSignalTriggerContext(repo.repoDir, "json"),
      );
      assertEquals(skipped, undefined);
      assertEquals(findings.map((f) => f.kind), kinds, target);
    }
  });
});

Deno.test("doctor signal triggers: a broken workflow file and an unreadable grant do not hide other findings", async () => {
  await withServeRepo(async (repo) => {
    await repo.repoContext.workflowRepo.save(deployWorkflow("deploy"));
    const dir = join(repo.repoDir, "workflows");
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      join(dir, "workflow-broken.yaml"),
      "id: 550e8400-e29b-41d4-a716-446655440003\nname: broken\njobs: []\n",
    );
    const check = () =>
      checkSignalTriggers(
        [trigger("broken"), trigger("deploy")],
        () => openLocalSignalTriggerContext(repo.repoDir, "json"),
      );
    assertEquals((await check()).findings.map((f) => f.kind), [
      "signal_workflow_missing",
      "signal_grant_missing",
    ]);
    await saveGrant(repo, { nonsense: true } as unknown as Grant);
    const { findings, skipped } = await check();
    assertEquals(findings.map((f) => f.kind), ["signal_workflow_missing"]);
    assertStringIncludes(skipped ?? "", "signal grants");
  });
});

Deno.test("doctor signal triggers: serve's doctor reports a declared trigger by its own auth mode and grants, and audits no denial", async () => {
  await withServeRepo(async (repo) => {
    const type = repo.modelType;
    const base = modelRegistry.get(type)!;
    modelRegistry.invalidateType(type);
    modelRegistry.register({
      ...base,
      methods: {
        approve: {
          description: "approve",
          arguments: z.object({}),
          execute: () => Promise.resolve({}),
        },
      },
      lifecycle: {
        states: ["draft", "approved"],
        initial: "draft",
        final: ["approved"],
        transitions: { approve: { from: ["draft"], to: "approved" } },
        triggers: [{
          on: { transition: { to: "approved" } },
          signal: { workflow: "deploy", key: "go" },
        }],
      },
    });
    assertEquals(
      extensionMemberDoctorDeps({ findByKind: () => [] }).getSignalTriggers!()
        .filter((t) => t.type === type.normalized).map((t) => t.workflow),
      ["deploy"],
    );
    await repo.repoContext.workflowRepo.save(deployWorkflow("deploy"));

    const admin = grant({
      subject: { kind: "user", name: CALLER.id },
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    });
    const allow = grant({
      ...SENDER_GRANT,
      resource: { kind: "workflow", pattern: "deploy" },
    });
    const doctor = async (grants?: Grant[]) => {
      const sent: string[] = [];
      const audit: AuditEvent[] = [];
      const ctx = {
        ...createServeCtx(repo, grants),
        auditEmitter: {
          emit: (event: AuditEvent) => audit.push(event),
        } as unknown as AuditEmitter,
      } as ConnectionContext;
      await handleDoctorExtensions(
        {
          readyState: WebSocket.OPEN,
          send: (data: string) => sent.push(data),
          close() {},
        } as unknown as WebSocket,
        ctx,
        "req-doctor",
        new AbortController(),
        CALLER,
      );
      const reply = JSON.parse(sent[0]);
      assertEquals(reply.type, "doctor.extensions");
      assertEquals(audit, []);
      const findings: { kind: string; type: string; message: string }[] =
        reply.payload.data.lifecycleFindings ?? [];
      return findings.filter((f) => f.type === type.normalized);
    };
    const missing = await doctor([admin]);
    assertEquals(missing.map((f) => f.kind), ["signal_grant_missing"]);
    assertEquals(missing[0].message.includes("serve's settings"), false);
    assertEquals(await doctor([admin, allow]), []);
    assertEquals(await doctor(), []);
  });
});
