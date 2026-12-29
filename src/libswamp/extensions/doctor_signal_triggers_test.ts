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
import { GrantBasedAccessDecisionService } from "../../domain/access/grant_based_access_decision_service.ts";
import { PolicySnapshot } from "../../domain/access/policy_snapshot.ts";
import { createConditionEvaluator } from "../../domain/access/policy_snapshot_loader.ts";
import type { Grant } from "../../domain/models/access/grant_model.ts";
import type { DeclaredSignalTrigger } from "../../domain/models/lifecycle_doctor.ts";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import {
  checkSignalTriggers,
  type SignalTriggerContext,
  type SignalTriggerPolicy,
} from "./doctor_signal_triggers.ts";

function workflow(name: string, tags: Record<string, string> = {}): Workflow {
  return Workflow.create({
    name,
    tags,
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

function trigger(target: string, key = "go"): DeclaredSignalTrigger {
  return {
    type: "@acme/change",
    label: `self reaching approved -> signal ${target}/${key}`,
    workflow: target,
    key,
  };
}

function grant(overrides: Partial<Grant> = {}): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "service", name: "lifecycle-trigger" },
    effect: "allow",
    actions: ["signal"],
    resource: { kind: "workflow", pattern: "deploy" },
    state: "active",
    source: "method",
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function policy(
  grants: Grant[],
  options: { runImpliesSignal?: boolean; assumed?: boolean } = {},
): SignalTriggerPolicy {
  return {
    kind: "grants",
    service: new GrantBasedAccessDecisionService(
      new PolicySnapshot(grants, [], createConditionEvaluator()),
      { runImpliesSignal: options.runImpliesSignal ?? true },
    ),
    assumed: options.assumed ?? false,
  };
}

function contextOf(
  workflows: Workflow[],
  policy: SignalTriggerPolicy,
  extra: Partial<SignalTriggerContext> = {},
): () => Promise<SignalTriggerContext> {
  return () =>
    Promise.resolve({
      workflowRepo: {
        findByName: (name) =>
          name === "broken"
            ? Promise.reject(new Error("broken.yaml: jobs is required"))
            : Promise.resolve(workflows.find((w) => w.name === name) ?? null),
        findById: (id) =>
          Promise.resolve(workflows.find((w) => w.id === id) ?? null),
        findAll: () => Promise.resolve(workflows),
      },
      policy,
      ...extra,
    });
}

async function kinds(
  triggers: DeclaredSignalTrigger[],
  open: () => Promise<SignalTriggerContext>,
): Promise<string[]> {
  const { findings, skipped } = await checkSignalTriggers(triggers, open);
  assertEquals(skipped, undefined);
  return findings.map((f) => f.kind);
}

Deno.test("checkSignalTriggers: warns of a missing grant naming the type, trigger, workflow and grant, and not once it exists", async () => {
  const deploy = workflow("deploy");
  const { findings } = await checkSignalTriggers(
    [trigger("deploy")],
    contextOf([deploy], policy([])),
  );
  assertEquals(findings, [{
    kind: "signal_grant_missing",
    type: "@acme/change",
    message:
      'Trigger "self reaching approved -> signal deploy/go": no grant lets service:lifecycle-trigger signal workflow:deploy, so every firing is refused. Allow service:lifecycle-trigger the signal action on workflow:deploy.',
  }]);
  assertEquals(
    await kinds([trigger("deploy")], contextOf([deploy], policy([grant()]))),
    [],
  );
});

Deno.test("checkSignalTriggers: an id target is judged by a grant on the canonical name, and a name wins over an id", async () => {
  const deploy = workflow("deploy");
  assertEquals(
    await kinds([trigger(deploy.id)], contextOf([deploy], policy([grant()]))),
    [],
  );
  const { findings } = await checkSignalTriggers(
    [trigger(deploy.id)],
    contextOf([deploy], policy([])),
  );
  assertStringIncludes(findings[0].message, "workflow:deploy");
  const shadow = workflow(deploy.id);
  assertEquals(
    await kinds(
      [trigger(deploy.id)],
      contextOf([deploy, shadow], policy([grant()])),
    ),
    ["signal_grant_missing"],
  );
});

Deno.test("checkSignalTriggers: a deny refuses over an allow and is named", async () => {
  const deny = grant({ effect: "deny" });
  const { findings } = await checkSignalTriggers(
    [trigger("deploy")],
    contextOf([workflow("deploy")], policy([grant(), deny])),
  );
  assertEquals(findings.map((f) => f.kind), ["signal_grant_missing"]);
  assertStringIncludes(findings[0].message, `grant ${deny.id} denies`);
});

Deno.test("checkSignalTriggers: a run grant allows the signal unless the policy requires an explicit one", async () => {
  const run = grant({ actions: ["run"] });
  const open = (runImpliesSignal: boolean) =>
    contextOf([workflow("deploy")], policy([run], { runImpliesSignal }));
  assertEquals(await kinds([trigger("deploy")], open(true)), []);
  assertEquals(await kinds([trigger("deploy")], open(false)), [
    "signal_grant_missing",
  ]);
});

Deno.test("checkSignalTriggers: a condition reads the workflow's tags, and admin on access allows the signal", async () => {
  const conditional = policy([grant({ condition: 'tags.env == "prod"' })]);
  assertEquals(
    await kinds(
      [trigger("deploy")],
      contextOf([workflow("deploy", { env: "prod" })], conditional),
    ),
    [],
  );
  assertEquals(
    await kinds(
      [trigger("deploy")],
      contextOf([workflow("deploy", { env: "dev" })], conditional),
    ),
    ["signal_grant_missing"],
  );
  const admin = grant({
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  assertEquals(
    await kinds(
      [trigger("deploy")],
      contextOf([workflow("deploy")], policy([admin])),
    ),
    [],
  );
});

Deno.test("checkSignalTriggers: every workflow sharing the id must be allowed", async () => {
  const deploy = workflow("deploy");
  const copy = Workflow.fromData({ ...deploy.toData(), name: "deploy-copy" });
  const { findings } = await checkSignalTriggers(
    [trigger("deploy")],
    contextOf([deploy, copy], policy([grant()])),
  );
  assertEquals(findings.map((f) => f.kind), ["signal_grant_missing"]);
  assertStringIncludes(
    findings[0].message,
    'workflow "deploy-copy" has the same id as "deploy"',
  );
});

Deno.test("checkSignalTriggers: a missing workflow, one that cannot be read and an undeclared key each get their own finding", async () => {
  const { findings, skipped } = await checkSignalTriggers(
    [trigger("broken"), trigger("absent"), trigger("deploy", "other")],
    contextOf([workflow("deploy")], policy([grant()])),
  );
  assertEquals(skipped, undefined);
  assertEquals(findings.map((f) => f.kind), [
    "signal_workflow_missing",
    "signal_workflow_missing",
    "signal_key_undeclared",
  ]);
  assertStringIncludes(findings[0].message, "broken.yaml: jobs is required");
  assertStringIncludes(findings[1].message, '"absent"');
  assertStringIncludes(findings[2].message, "no new run can take the signal");
});

Deno.test("checkSignalTriggers: auth mode none needs no grant but still checks the workflow and key", async () => {
  assertEquals(
    await kinds(
      [trigger("deploy"), trigger("absent"), trigger("deploy", "other")],
      contextOf([workflow("deploy")], { kind: "open" }),
    ),
    ["signal_workflow_missing", "signal_key_undeclared"],
  );
});

Deno.test("checkSignalTriggers: unreadable grants skip only the grant check", async () => {
  const { findings, skipped } = await checkSignalTriggers(
    [trigger("deploy"), trigger("absent")],
    contextOf([workflow("deploy")], { kind: "unavailable", reason: "corrupt" }),
  );
  assertEquals(findings.map((f) => f.kind), ["signal_workflow_missing"]);
  assertStringIncludes(skipped ?? "", "corrupt");
});

Deno.test("checkSignalTriggers: a policy read without serve's settings says so", async () => {
  const { findings } = await checkSignalTriggers(
    [trigger("deploy")],
    contextOf([workflow("deploy")], policy([], { assumed: true })),
  );
  assertStringIncludes(findings[0].message, "auth mode none");
  assertStringIncludes(findings[0].message, "grants file");
});

Deno.test("checkSignalTriggers: opens nothing without a trigger, and a failed open is a skip", async () => {
  let opened = 0;
  const failing = () => {
    opened++;
    return Promise.reject(new Error("datastore unreachable"));
  };
  assertEquals(await checkSignalTriggers([], failing), { findings: [] });
  assertEquals(opened, 0);
  const { findings, skipped } = await checkSignalTriggers(
    [trigger("deploy")],
    failing,
  );
  assertEquals(findings, []);
  assertStringIncludes(skipped ?? "", "datastore unreachable");
});

Deno.test("checkSignalTriggers: disposes what it opened, also when the check throws", async () => {
  let disposed = 0;
  const dispose = () => {
    disposed++;
    return Promise.resolve();
  };
  const deploy = workflow("deploy");
  await checkSignalTriggers(
    [trigger("deploy")],
    contextOf([deploy], policy([]), { dispose }),
  );
  const throwing: SignalTriggerPolicy = {
    kind: "grants",
    assumed: false,
    service: {
      decide: () => {
        throw new Error("no decision");
      },
    },
  };
  const { skipped } = await checkSignalTriggers(
    [trigger("deploy")],
    contextOf([deploy], throwing, { dispose }),
  );
  assertStringIncludes(skipped ?? "", "no decision");
  assertEquals(disposed, 2);
});
