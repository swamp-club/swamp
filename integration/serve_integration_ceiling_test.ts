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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { Ceiling } from "../src/domain/access/ceiling.ts";
import {
  INTEGRATION_CEILING_GRANT_ID,
} from "../src/domain/access/grant_based_access_decision_service.ts";
import { IntegrationDirectory } from "../src/domain/access/integration_directory.ts";
import {
  integrationCredentialHash,
} from "../src/domain/access/integration_credential.ts";
import {
  integrationDefinitionName,
} from "../src/domain/models/access/integration_model.ts";
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import type { DelegationRecord } from "../src/domain/models/access/delegation_model.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  type AccessCaller,
  type ConnectionContext,
  refuseIntegrationCaller,
} from "../src/serve/handlers/shared.ts";
import { decideRunCancel } from "../src/serve/run_cancel_authorization.ts";
import "../src/domain/models/models.ts";
import { createVault } from "./serve_run_vault_scope_harness.ts";
import {
  CALLER,
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  saveData,
  saveGatedWorkflow,
  saveModel,
  saveOutput,
  saveRun,
  sendRequest,
  type ServeRepo,
  testDelegationOf,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const CLIENT = "integration:app";

const ALL = ["approve", "read", "run", "signal"];

function ceiling(
  ...entries: { actions: string[]; resource: string }[]
): Ceiling {
  return Ceiling.parse({ version: 1, ceiling: entries });
}

const ADMIN = grant({
  actions: ["admin"],
  resource: { kind: "access", pattern: "*" },
});

const WORKFLOWS = grant({
  actions: ["read", "run", "approve", "signal", "write"],
  resource: { kind: "workflow", pattern: "*" },
});

function ctxWith(
  repo: ServeRepo,
  grants: ReturnType<typeof grant>[],
  standing: () => Ceiling | "revoked",
  options: { restrictedCommands?: string[]; consented?: Ceiling } = {},
): { ctx: ConnectionContext; events: AuditEvent[] } {
  const events: AuditEvent[] = [];
  const { consented, ...rest } = options;
  const ctx = createServeCtx(repo, grants, {
    ...rest,
    ...(consented
      ? {
        delegations: {
          standingOf: () => ({ kind: "standing", ceiling: consented }),
          recordOf: (id) => ({ integrationId: id }) as DelegationRecord,
        },
      }
      : {}),
    integrations: {
      standingOf: () => {
        const now = standing();
        return now === "revoked"
          ? { kind: "revoked" }
          : { kind: "active", ceiling: now };
      },
    },
  });
  (ctx as { auditEmitter?: unknown }).auditEmitter = {
    emit: (event: AuditEvent) => events.push(event),
    durableStalled: false,
  };
  (ctx as { instanceId?: string }).instanceId = "test";
  return { ctx, events };
}

function send(
  ctx: ConnectionContext,
  type: string,
  payload: Record<string, unknown>,
  client: string | undefined = CLIENT,
): Promise<Frame[]> {
  return sendRequest(ctx, { type, id: crypto.randomUUID(), payload }, CALLER, {
    client,
    awaitRuns: false,
  });
}

function refused(frames: Frame[]): boolean {
  return errorFrame(frames)?.error?.code === "unauthorized";
}

const CALLER_ACCESS: AccessCaller = {
  principal: CALLER,
  collectives: [],
  groups: [],
  sourceIp: "127.0.0.1",
  client: CLIENT,
  delegation: testDelegationOf(CLIENT),
  agent: undefined,
};

Deno.test("ceiling: an admin person with an empty ceiling is refused, and the audit event names the principal, client and ceiling", async () => {
  await withServeRepo(async (repo) => {
    const { ctx, events } = ctxWith(repo, [ADMIN], () => Ceiling.empty());
    assert(refused(await send(ctx, "access.token.list", {})));
    const denied = events.filter((event) => event.outcome === "denied");
    assert(denied.length > 0, JSON.stringify(events));
    assertEquals(denied[0].client, CLIENT);
    assertEquals(denied[0].principalId, CALLER.id);
    assertEquals(
      JSON.stringify(denied[0]).includes(INTEGRATION_CEILING_GRANT_ID),
      true,
      JSON.stringify(denied[0]),
    );
    assertEquals(
      refused(await send(ctx, "access.token.list", {}, "direct:token")),
      false,
    );
  });
});

Deno.test("ceiling: lists show only what the ceiling allows, and refuse without read", async () => {
  await withServeRepo(async (repo) => {
    await saveGatedWorkflow(repo, "seen", "gate");
    await saveGatedWorkflow(repo, "hidden", "gate");
    let current = ceiling({ actions: ["read"], resource: "workflow:seen" });
    const { ctx } = ctxWith(repo, [WORKFLOWS], () => current);
    const body = JSON.stringify(await send(ctx, "workflow.search", {}));
    assert(body.includes("seen"), body);
    assert(!body.includes("hidden"), body);
    assert(
      refused(await send(ctx, "workflow.get", { workflowIdOrName: "hidden" })),
    );
    current = ceiling({ actions: ["run"], resource: "workflow:seen" });
    assert(refused(await send(ctx, "workflow.search", {})));
    assert(
      refused(await send(ctx, "workflow.get", { workflowIdOrName: "seen" })),
    );
  });
});

Deno.test("ceiling: the commit feed is refused for an integration token and audited", async () => {
  await withServeRepo(async (repo) => {
    const wide = ceiling({ actions: ALL, resource: "workflow:*" });
    const { ctx, events } = ctxWith(repo, [ADMIN, WORKFLOWS], () => wide);
    assert(refused(await send(ctx, "commits.head", {})));
    assert(refused(await send(ctx, "commits.subscribe", { cursor: 0 })));
    assertEquals(
      events.filter((e) => e.outcome === "denied" && e.client === CLIENT)
        .length,
      2,
    );
    assertEquals(
      errorFrame(await send(ctx, "commits.head", {}, "direct:cli"))?.error
        ?.code ===
        "unauthorized",
      false,
    );
  });
});

Deno.test("ceiling: workflow.signal is refused without signal in the ceiling, by key", async () => {
  await withServeRepo(async (repo) => {
    await saveGatedWorkflow(repo, "signalled", "gate");
    const { ctx, events } = ctxWith(
      repo,
      [WORKFLOWS],
      () => ceiling({ actions: ["run", "read"], resource: "workflow:*" }),
    );
    const frames = await send(ctx, "workflow.signal", {
      workflow: "signalled",
      key: "a-key",
      payload: {},
    });
    assert(errorFrame(frames), JSON.stringify(frames));
    assert(
      events.some((e) =>
        e.outcome === "denied" &&
        JSON.stringify(e).includes(INTEGRATION_CEILING_GRANT_ID)
      ),
      JSON.stringify(events),
    );
  });
});

Deno.test("ceiling: run in a ceiling can cancel, and without it a cancel reads as a missing run and is audited", async () => {
  await withServeRepo(async (repo) => {
    const workflow = await saveGatedWorkflow(repo, "cancelled", "gate");
    const run = await saveRun(repo, workflow);
    let current = ceiling({ actions: ["run"], resource: "workflow:cancelled" });
    const { ctx, events } = ctxWith(repo, [WORKFLOWS], () => current);
    assertEquals(
      await decideRunCancel(ctx, CALLER_ACCESS, run.id, crypto.randomUUID()),
      "allowed",
    );
    current = ceiling({ actions: ["read"], resource: "workflow:cancelled" });
    assertEquals(
      await decideRunCancel(ctx, CALLER_ACCESS, run.id, crypto.randomUUID()),
      "refused",
    );
    const denied = events.filter((e) => e.outcome === "denied");
    assertEquals(denied.at(-1)?.client, CLIENT);
    assertEquals(denied.at(-1)?.principalId, CALLER.id);
    const notFound = await send(ctx, "workflow.cancel", {
      runId: "11111111-1111-4111-8111-999999999999",
      workflowIdOrName: "cancelled",
    });
    const asRefused = await send(ctx, "workflow.cancel", {
      runId: run.id,
      workflowIdOrName: "cancelled",
    });
    const message = (frames: Frame[]) =>
      errorFrame(frames)?.error?.message?.replace(/[0-9a-f-]{36}/g, "<id>");
    assertEquals(message(asRefused), message(notFound));
  });
});

Deno.test("ceiling: a restricted workflow.cancel is refused for an integration token, even for an admin person", async () => {
  await withServeRepo(async (repo) => {
    const workflow = await saveGatedWorkflow(repo, "restricted", "gate");
    const run = await saveRun(repo, workflow);
    const wide = ceiling({ actions: ALL, resource: "workflow:*" });
    const { ctx } = ctxWith(repo, [ADMIN, WORKFLOWS], () => wide, {
      restrictedCommands: ["workflow.cancel"],
    });
    assert(
      refused(
        await send(ctx, "workflow.cancel", {
          runId: run.id,
          workflowIdOrName: "restricted",
        }),
      ),
    );
    assertEquals(
      refused(
        await send(ctx, "workflow.cancel", {
          runId: run.id,
          workflowIdOrName: "restricted",
        }, "direct:token"),
      ),
      false,
    );
  });
});

Deno.test("ceiling: with the widest ceiling, behavior requests are refused though grants allow them", async () => {
  await withServeRepo(async (repo) => {
    const { ctx } = ctxWith(
      repo,
      [
        ADMIN,
        WORKFLOWS,
        grant({
          actions: ["read", "write", "run"],
          resource: { kind: "model", pattern: "*" },
        }),
      ],
      () => ceiling({ actions: ALL, resource: "workflow:*" }),
    );
    for (
      const [type, payload] of [
        ["model.search", {}],
        ["model.get", { modelIdOrName: "m" }],
        ["model.method.run", { modelIdOrName: "m", methodName: "x" }],
        ["model.create", { typeArg: "x/y", name: "m" }],
      ] as const
    ) {
      assert(
        refused(await send(ctx, type, payload)),
        type,
      );
    }
  });
});

const DATA_READ = grant({
  actions: ["read"],
  resource: { kind: "data", pattern: "*" },
});

const MODEL_READ = grant({
  actions: ["read"],
  resource: { kind: "model", pattern: "*" },
});

Deno.test("ceiling: a data entry lets an integration read only the data it names, and only where grants allow", async () => {
  await withServeRepo(async (repo) => {
    const teamA = await saveModel(repo, "team-a-db");
    const teamB = await saveModel(repo, "team-b-db");
    await saveData(repo, teamA, "a-rows");
    await saveData(repo, teamB, "b-rows");
    const dataCeiling = ceiling({
      actions: ["read"],
      resource: "data:team-a-*",
    });
    const { ctx } = ctxWith(repo, [DATA_READ, MODEL_READ], () => dataCeiling, {
      consented: dataCeiling,
    });
    const got = await send(ctx, "data.get", {
      modelIdOrName: "team-a-db",
      dataName: "a-rows",
    });
    assertEquals(errorFrame(got), undefined, JSON.stringify(got));
    assert(
      refused(
        await send(ctx, "data.get", {
          modelIdOrName: "team-b-db",
          dataName: "b-rows",
        }),
      ),
    );
    assert(
      refused(await send(ctx, "data.list", { modelIdOrName: "team-b-db" })),
    );
    for (
      const [type, payload] of [
        ["data.list", { modelIdOrName: "team-a-db" }],
        ["data.search", {}],
        ["data.query", { predicate: "true" }],
        ["data.versions", { modelIdOrName: "team-a-db", dataName: "a-rows" }],
      ] as const
    ) {
      const frames = await send(ctx, type, payload);
      const body = JSON.stringify(frames);
      assertEquals(errorFrame(frames), undefined, `${type}: ${body}`);
      assert(body.includes("a-rows"), `${type}: ${body}`);
      assert(!body.includes("b-rows"), `${type}: ${body}`);
    }
    // a data entry reaches no behavior, and grants a ceiling cannot add
    assert(
      refused(await send(ctx, "model.get", { modelIdOrName: "team-a-db" })),
    );
    assert(
      refused(
        await send(ctx, "data.delete", {
          modelIdOrName: "team-a-db",
          dataName: "a-rows",
        }),
      ),
    );
    const ungranted = ctxWith(repo, [MODEL_READ], () => dataCeiling, {
      consented: dataCeiling,
    }).ctx;
    assert(
      refused(
        await send(ungranted, "data.get", {
          modelIdOrName: "team-a-db",
          dataName: "a-rows",
        }),
      ),
    );
    const workflowsOnly = ctxWith(
      repo,
      [DATA_READ, MODEL_READ],
      () => ceiling({ actions: ALL, resource: "workflow:*" }),
    ).ctx;
    assert(
      refused(
        await send(workflowsOnly, "data.get", {
          modelIdOrName: "team-a-db",
          dataName: "a-rows",
        }),
      ),
    );
    assert(refused(await send(workflowsOnly, "data.search", {})));
  });
});

Deno.test("ceiling: a data entry reaches reports, output contents only beside a behavior entry, and a consented ceiling without it asks to link again", async () => {
  await withServeRepo(async (repo) => {
    const teamA = await saveModel(repo, "team-a-db");
    await saveData(repo, teamA, "a-rows");
    const output = await saveOutput(repo, teamA);
    const dataCeiling = ceiling({
      actions: ["read"],
      resource: "data:team-a-*",
    });
    const { ctx } = ctxWith(repo, [DATA_READ, MODEL_READ], () => dataCeiling, {
      consented: dataCeiling,
    });
    const reports = await send(ctx, "report.search", {});
    assertEquals(errorFrame(reports), undefined, JSON.stringify(reports));
    // output contents need both the behavior and its data
    const both = ceiling(
      { actions: ["read"], resource: "data:team-a-*" },
      { actions: ["read"], resource: "behavior:team-a-*" },
    );
    const withBoth = ctxWith(repo, [DATA_READ, MODEL_READ], () => both, {
      consented: both,
    }).ctx;
    for (const kind of ["model.output.data", "model.output.logs"]) {
      const payload = { outputIdArg: output.id };
      assert(refused(await send(ctx, kind, payload)), kind);
      const frames = await send(withBoth, kind, payload);
      assertEquals(
        refused(frames),
        false,
        `${kind}: ${JSON.stringify(frames)}`,
      );
    }
    // outputs are a behavior read, which this ceiling lacks
    assert(
      refused(
        await send(ctx, "model.output.get", {
          outputIdOrModelName: output.id,
        }),
      ),
    );
    const narrower = ctxWith(repo, [DATA_READ, MODEL_READ], () => dataCeiling, {
      consented: ceiling({ actions: ALL, resource: "workflow:*" }),
    }).ctx;
    const linked = await send(narrower, "data.get", {
      modelIdOrName: "team-a-db",
      dataName: "a-rows",
    });
    assertEquals(
      errorFrame(linked)?.error?.code,
      "consent_required",
      JSON.stringify(linked),
    );
  });
});

Deno.test("ceiling: a data:* entry never reaches a vault, though data grants admit the person directly", async () => {
  await withServeRepo(async (repo) => {
    await createVault(repo.repoDir, "prod", "s3cret-value");
    const everyData = ceiling({ actions: ["read"], resource: "data:*" });
    const { ctx } = ctxWith(repo, [DATA_READ], () => everyData, {
      consented: everyData,
    });
    for (
      const [type, payload] of [
        ["vault.get", { vaultNameOrId: "prod" }],
        ["vault.describe", { vaultNameOrId: "prod" }],
        ["vault.list-keys", { vaultName: "prod" }],
        ["vault.inspect", { vaultName: "prod", key: "password" }],
        ["vault.read-secret", { vaultName: "prod", secretKey: "password" }],
        ["vault.audit-trail", { vaultName: "prod" }],
      ] as const
    ) {
      const through = await send(ctx, type, payload);
      assert(refused(through), `${type}: ${JSON.stringify(through)}`);
      const direct = await send(ctx, type, payload, "direct:token");
      assertEquals(
        errorFrame(direct),
        undefined,
        `${type}: ${JSON.stringify(direct)}`,
      );
    }
    const listed = JSON.stringify(await send(ctx, "vault.search", {}));
    assert(!listed.includes("prod"), listed);
    const listedDirect = JSON.stringify(
      await send(ctx, "vault.search", {}, "direct:token"),
    );
    assert(listedDirect.includes("prod"), listedDirect);
  });
});

const MODEL_RUN = grant({
  actions: ["read", "run", "write"],
  resource: { kind: "model", pattern: "*" },
});

Deno.test("ceiling: a behavior entry reads and runs only the behaviors it names, and never writes or reads their data", async () => {
  await withServeRepo(async (repo) => {
    const teamA = await saveModel(repo, "team-a-db");
    await saveModel(repo, "team-b-db");
    await saveData(repo, teamA, "a-rows");
    const output = await saveOutput(repo, teamA);
    const behaviors = ceiling({
      actions: ["read", "run"],
      resource: "behavior:team-a-*",
    });
    const { ctx } = ctxWith(repo, [MODEL_RUN, DATA_READ], () => behaviors, {
      consented: behaviors,
    });
    const type = repo.modelType.normalized;
    for (
      const [kind, payload] of [
        ["model.get", { modelIdOrName: "team-a-db" }],
        ["model.method.describe", {
          modelIdOrName: "team-a-db",
          methodName: "noop",
        }],
        ["model.output.get", { outputIdOrModelName: output.id }],
        ["model.method.history.get", { outputIdOrModelName: "team-a-db" }],
        ["model.validate", { modelIdOrName: "team-a-db" }],
        ["model.type.describe", { typeArg: type }],
      ] as const
    ) {
      const frames = await send(ctx, kind, payload);
      assertEquals(
        errorFrame(frames),
        undefined,
        `${kind}: ${JSON.stringify(frames)}`,
      );
    }
    for (
      const kind of [
        "model.search",
        "model.output.search",
        "model.method.history.search",
      ]
    ) {
      const body = JSON.stringify(await send(ctx, kind, {}));
      assert(body.includes("team-a-db"), `${kind}: ${body}`);
      assert(!body.includes("team-b-db"), `${kind}: ${body}`);
    }
    const ran = await sendRequest(
      ctx,
      {
        type: "model.method.run",
        id: crypto.randomUUID(),
        payload: { modelIdOrName: "team-a-db", methodName: "noop" },
      },
      CALLER,
      { client: CLIENT, awaitRuns: true },
    );
    assertEquals(errorFrame(ran), undefined, JSON.stringify(ran));
    for (
      const [kind, payload] of [
        ["model.get", { modelIdOrName: "team-b-db" }],
        ["model.method.run", {
          modelIdOrName: "team-b-db",
          methodName: "noop",
        }],
        ["model.delete", { modelIdOrName: "team-a-db" }],
        ["model.create", { typeArg: type, name: "team-a-new" }],
        // running a type directly, whether it would save a definition or not
        ["model.method.run", {
          modelIdOrName: "team-a-db",
          methodName: "noop",
          typeArg: type,
          definitionName: "team-a-db",
        }],
        ["model.method.run", {
          modelIdOrName: "team-a-new",
          methodName: "noop",
          typeArg: type,
          definitionName: "team-a-new",
        }],
        // output contents and logs are data reads, which this ceiling lacks
        ["model.output.data", { outputIdArg: output.id }],
        ["model.output.logs", { outputIdArg: output.id }],
        ["data.get", { modelIdOrName: "team-a-db", dataName: "a-rows" }],
      ] as const
    ) {
      const frames = await send(ctx, kind, payload);
      assert(refused(frames), `${kind}: ${JSON.stringify(frames)}`);
    }
    const readOnly = ceiling({ actions: ["read"], resource: "model:team-a-*" });
    const reader = ctxWith(repo, [MODEL_RUN], () => readOnly, {
      consented: readOnly,
    }).ctx;
    assert(
      refused(
        await send(reader, "model.method.run", {
          modelIdOrName: "team-a-db",
          methodName: "noop",
        }),
      ),
    );
  });
});

Deno.test("ceiling: a vault expression in behavior run inputs is refused for an integration token", async () => {
  await withServeRepo(async (repo) => {
    await saveModel(repo, "team-a-db");
    const behaviors = ceiling({ actions: ["run"], resource: "model:team-a-*" });
    const { ctx } = ctxWith(repo, [MODEL_RUN], () => behaviors, {
      consented: behaviors,
    });
    const payload = {
      modelIdOrName: "team-a-db",
      methodName: "noop",
      inputs: { value: "${{ vault.get('prod', 'password') }}" },
    };
    const through = await send(ctx, "model.method.run", payload);
    assertEquals(errorFrame(through)?.error?.code, "unauthorized");
    assert(
      JSON.stringify(through).includes("cannot read a vault"),
      JSON.stringify(through),
    );
    const direct = await send(ctx, "model.method.run", payload, "direct:token");
    // the person alone passes authorization and the run starts resolving
    assertEquals(refused(direct), false, JSON.stringify(direct));
    assert(
      JSON.stringify(direct).includes('"kind":"model_resolved"'),
      JSON.stringify(direct),
    );
    const literal = await send(ctx, "model.method.run", {
      ...payload,
      literalInputs: true,
    });
    assert(
      !JSON.stringify(literal).includes("cannot read a vault"),
      JSON.stringify(literal),
    );
  });
});

Deno.test("ceiling: a behavior run entry cannot run a type directly, even under behavior:*", async () => {
  await withServeRepo(async (repo) => {
    await saveModel(repo, "team-a-db");
    const every = ceiling({ actions: ["read", "run"], resource: "behavior:*" });
    const { ctx } = ctxWith(repo, [MODEL_RUN], () => every, {
      consented: every,
    });
    const type = repo.modelType.normalized;
    for (
      const [label, payload, message] of [
        ["direct type execution", {
          modelIdOrName: "team-a-new",
          typeArg: type,
          definitionName: "team-a-new",
          methodName: "noop",
        }, "can only run an existing behavior"],
        ["definitionName alone", {
          modelIdOrName: "team-a-db",
          definitionName: "team-a-db",
          methodName: "noop",
        }, "can only run an existing behavior"],
      ] as const
    ) {
      const through = await send(ctx, "model.method.run", payload);
      assertEquals(errorFrame(through)?.error?.code, "unauthorized", label);
      assert(JSON.stringify(through).includes(message), label);
    }
    const created = await send(
      ctx,
      "model.get",
      { modelIdOrName: "team-a-new" },
      "direct:token",
    );
    assertStringIncludes(
      JSON.stringify(created),
      "Behavior not found: team-a-new",
    );
    const direct = await send(ctx, "model.method.run", {
      modelIdOrName: "team-a-new",
      typeArg: type,
      definitionName: "team-a-new",
      methodName: "noop",
    }, "direct:token");
    assert(
      !JSON.stringify(direct).includes("can only run an existing behavior"),
      JSON.stringify(direct),
    );
  });
});

Deno.test("ceiling: a vault expression in workflow inputs stays inert for an integration token", async () => {
  await withServeRepo(async (repo) => {
    await saveGatedWorkflow(repo, "inputs", "gate");
    const expression = "${{ vault.get('v', 'k') }}";
    const { ctx } = ctxWith(
      repo,
      [WORKFLOWS],
      () => ceiling({ actions: ALL, resource: "workflow:*" }),
    );
    const evaluated = JSON.stringify(
      await send(ctx, "workflow.evaluate", {
        workflowIdOrName: "inputs",
        inputs: { value: expression },
      }),
    );
    assert(!evaluated.includes("vault_not_found"), evaluated);
    assert(!evaluated.includes("Vault"), evaluated);
    const ran = await send(ctx, "workflow.run", {
      workflowIdOrName: "inputs",
      inputs: { value: expression },
    });
    assert(!JSON.stringify(ran).includes("Vault"), JSON.stringify(ran));
  });
});

Deno.test("refuseIntegrationCaller: refuses and audits an integration, and passes a direct caller", async () => {
  await withServeRepo((repo) => {
    const wide = ceiling({ actions: ALL, resource: "workflow:*" });
    const { ctx, events } = ctxWith(repo, [ADMIN], () => wide);
    assertEquals(
      refuseIntegrationCaller(CALLER_ACCESS, "r1", "datastore-api", ctx),
      true,
    );
    assertEquals(events.at(-1)?.client, CLIENT);
    assertEquals(events.at(-1)?.outcome, "denied");
    assertEquals(
      refuseIntegrationCaller(
        { ...CALLER_ACCESS, client: "direct:token" },
        "r2",
        "datastore-api",
        ctx,
      ),
      false,
    );
    return Promise.resolve();
  });
});

Deno.test("directory: a registered integration applies through the real behavior path, and a revoke needs no grant reload", async () => {
  await withServeRepo(async (repo) => {
    const directory = new IntegrationDirectory(
      repo.repoContext.unifiedDataRepo,
      {
        eventBus: repo.repoContext.eventBus,
      },
    );
    await directory.reload();
    const ctx = createServeCtx(repo, [ADMIN, WORKFLOWS], {
      integrations: directory,
    });
    (ctx as { integrationDirectory?: unknown }).integrationDirectory =
      directory;
    await saveGatedWorkflow(repo, "live", "gate");
    const search = () => send(ctx, "workflow.search", {});
    assert(refused(await search()), "unknown before it is registered");

    const type = "@swamp/integration";
    const name = integrationDefinitionName("app");
    const registered = await sendRequest(
      ctx,
      {
        type: "model.method.run",
        id: crypto.randomUUID(),
        payload: {
          modelIdOrName: type,
          typeArg: type,
          definitionName: name,
          methodName: "register",
          inputs: {
            id: "app",
            name: "App",
            ceiling: {
              version: 1,
              ceiling: [{ actions: ["read"], resource: "workflow:*" }],
            },
            credentialHash: await integrationCredentialHash("swi1.app.secret"),
          },
        },
      },
      CALLER,
      { client: "direct:token", awaitRuns: false },
    );
    assertEquals(errorFrame(registered), undefined, JSON.stringify(registered));
    assertEquals(directory.standingOf("app").kind, "active");
    assertEquals(refused(await search()), false);

    const revoked = await sendRequest(
      ctx,
      {
        type: "model.method.run",
        id: crypto.randomUUID(),
        payload: { modelIdOrName: name, methodName: "revoke", inputs: {} },
      },
      CALLER,
      { client: "direct:token", awaitRuns: false },
    );
    assertEquals(errorFrame(revoked), undefined, JSON.stringify(revoked));
    assertEquals(directory.standingOf("app").kind, "revoked");
    assert(refused(await search()), "refused at once, with no reload");
    await directory.dispose();
  });
});

Deno.test("directory: on the detached path serve always uses, a revoke applies before the reply and audits its digests", async () => {
  await withServeRepo(async (repo) => {
    const directory = new IntegrationDirectory(
      repo.repoContext.unifiedDataRepo,
      {
        eventBus: repo.repoContext.eventBus,
      },
    );
    await directory.reload();
    const ctx = createServeCtx(repo, [ADMIN, WORKFLOWS], {
      integrations: directory,
      detached: true,
    });
    const events: AuditEvent[] = [];
    (ctx as { auditEmitter?: unknown }).auditEmitter = {
      emit: (event: AuditEvent) => events.push(event),
      durableStalled: false,
    };
    (ctx as { integrationDirectory?: unknown }).integrationDirectory =
      directory;
    await saveGatedWorkflow(repo, "live", "gate");
    const search = () => send(ctx, "workflow.search", {});
    assert(refused(await search()), "unknown before it is registered");

    const type = "@swamp/integration";
    const name = integrationDefinitionName("app");
    const registered = await sendRequest(
      ctx,
      {
        type: "model.method.run",
        id: crypto.randomUUID(),
        payload: {
          modelIdOrName: type,
          typeArg: type,
          definitionName: name,
          methodName: "register",
          inputs: {
            id: "app",
            name: "App",
            ceiling: {
              version: 1,
              ceiling: [{ actions: ["read"], resource: "workflow:*" }],
            },
            credentialHash: await integrationCredentialHash("swi1.app.secret"),
          },
        },
      },
      CALLER,
      { client: "direct:token", awaitRuns: false },
    );
    assertEquals(errorFrame(registered), undefined, JSON.stringify(registered));
    assertEquals(directory.standingOf("app").kind, "active");
    assertEquals(refused(await search()), false);

    const revoked = await sendRequest(
      ctx,
      {
        type: "model.method.run",
        id: crypto.randomUUID(),
        payload: { modelIdOrName: name, methodName: "revoke", inputs: {} },
      },
      CALLER,
      { client: "direct:token", awaitRuns: false },
    );
    assertEquals(errorFrame(revoked), undefined, JSON.stringify(revoked));
    assertEquals(directory.standingOf("app").kind, "revoked");
    assert(refused(await search()), "refused at once, with no reload");
    const detail = events.map((event) => event.detail).find((text) =>
      text?.includes("state=revoked")
    );
    assert(detail?.includes("ceiling=sha256:"), JSON.stringify(events));
    await directory.dispose();
  });
});

for (const detached of [true, false]) {
  Deno.test(`directory: the audit names an integration's state when its run read the same text from a vault (detached: ${detached})`, async () => {
    await withServeRepo(async (repo) => {
      await createVault(repo.repoDir, "same", "active");
      const ctx = createServeCtx(repo, undefined, { detached });
      const events: AuditEvent[] = [];
      (ctx as { auditEmitter?: unknown }).auditEmitter = {
        emit: (event: AuditEvent) => events.push(event),
        durableStalled: false,
      };
      const type = "@swamp/integration";
      const frames = await sendRequest(
        ctx,
        {
          type: "model.method.run",
          id: crypto.randomUUID(),
          payload: {
            modelIdOrName: type,
            typeArg: type,
            definitionName: integrationDefinitionName("app"),
            methodName: "register",
            inputs: {
              id: "app",
              name: "${{ vault.get('same', 'password') }}",
              ceiling: { version: 1, ceiling: [] },
              credentialHash: await integrationCredentialHash(
                "swi1.app.secret",
              ),
            },
          },
        },
        CALLER,
        { client: "direct:token" },
      );
      assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
      assert(JSON.stringify(frames).includes('"state":"***"'), "still masked");
      const details = events.map((event) => event.detail ?? "");
      assert(
        details.some((text) => text.startsWith("state=active ceiling=")),
        JSON.stringify(events),
      );
    });
  });
}

Deno.test("the record: model delete and data delete refuse it, so a revoked id stays reserved", async () => {
  await withServeRepo(async (repo) => {
    const directory = new IntegrationDirectory(
      repo.repoContext.unifiedDataRepo,
    );
    await directory.reload();
    const ctx = createServeCtx(repo, [
      ADMIN,
      grant({
        actions: ["read", "write", "run"],
        resource: { kind: "model", pattern: "*" },
      }),
      grant({
        actions: ["read", "write"],
        resource: { kind: "data", pattern: "*" },
      }),
    ], { integrations: directory });
    (ctx as { integrationDirectory?: unknown }).integrationDirectory =
      directory;
    const type = "@swamp/integration";
    const name = integrationDefinitionName("kept");
    const direct = (kind: string, payload: Record<string, unknown>) =>
      sendRequest(
        ctx,
        { type: kind, id: crypto.randomUUID(), payload },
        CALLER,
        {
          client: "direct:token",
          awaitRuns: false,
        },
      );
    assertEquals(
      errorFrame(
        await direct("model.method.run", {
          modelIdOrName: type,
          typeArg: type,
          definitionName: name,
          methodName: "register",
          inputs: {
            id: "kept",
            name: "Kept",
            ceiling: { version: 1, ceiling: [] },
            credentialHash: await integrationCredentialHash("swi1.kept.s"),
          },
        }),
      ),
      undefined,
    );
    for (
      const [kind, payload] of [
        ["model.delete", { modelIdOrName: name, force: true }],
        ["data.delete", { modelIdOrName: name, dataName: "integration-main" }],
        ["data.rename", {
          modelIdOrName: name,
          oldName: "integration-main",
          newName: "elsewhere",
        }],
      ] as const
    ) {
      const frames = await direct(kind, payload);
      const message = errorFrame(frames)?.error?.message ?? "";
      assert(
        message.includes("reserved"),
        `${kind}: ${JSON.stringify(frames)}`,
      );
    }
    assertEquals(directory.standingOf("kept").kind, "active");
    await directory.dispose();
  });
});

Deno.test("access.integration.list: admin only, one current row per integration, and no hash", async () => {
  await withServeRepo(async (repo) => {
    const directory = new IntegrationDirectory(
      repo.repoContext.unifiedDataRepo,
    );
    await directory.reload();
    const ctx = createServeCtx(repo, [ADMIN], { integrations: directory });
    (ctx as { integrationDirectory?: unknown }).integrationDirectory =
      directory;
    const type = "@swamp/integration";
    const name = integrationDefinitionName("listed");
    const hash = await integrationCredentialHash("swi1.listed.s");
    const direct = (kind: string, payload: Record<string, unknown>) =>
      sendRequest(
        ctx,
        { type: kind, id: crypto.randomUUID(), payload },
        CALLER,
        {
          client: "direct:token",
          awaitRuns: false,
        },
      );
    await direct("model.method.run", {
      modelIdOrName: type,
      typeArg: type,
      definitionName: name,
      methodName: "register",
      inputs: {
        id: "listed",
        name: "Listed",
        ceiling: { version: 1, ceiling: [] },
        credentialHash: hash,
      },
    });
    await direct("model.method.run", {
      modelIdOrName: name,
      methodName: "setCeiling",
      inputs: {
        ceiling: {
          version: 1,
          ceiling: [{ actions: ["read"], resource: "workflow:*" }],
        },
      },
    });
    await direct("model.method.run", {
      modelIdOrName: name,
      methodName: "revoke",
      inputs: {},
    });
    const frames = await direct("access.integration.list", {});
    const reply = frames.find((f) => f.type === "access.integration.list");
    assert(reply, JSON.stringify(frames));
    const rows = (reply.payload as {
      data: { integrations: { id: string; state: string }[] };
    }).data.integrations;
    assertEquals(rows.map((r) => [r.id, r.state]), [["listed", "revoked"]]);
    assertEquals(JSON.stringify(reply).includes(hash), false);
    assertEquals(JSON.stringify(reply).includes("credentialHash"), false);
    const person = createServeCtx(repo, [WORKFLOWS], {
      integrations: directory,
    });
    assert(
      refused(
        await sendRequest(
          person,
          {
            type: "access.integration.list",
            id: crypto.randomUUID(),
            payload: {},
          },
          CALLER,
          { client: "direct:token", awaitRuns: false },
        ),
      ),
    );
    await directory.dispose();
  });
});
