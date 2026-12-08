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
import { isAbsolute } from "@std/path";
import { Ceiling } from "../src/domain/access/ceiling.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import type { IntegrationLookup } from "../src/domain/access/integration_directory.ts";
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import { createReadAuthorizer } from "../src/serve/admin_auth.ts";
import type { HealthSnapshot } from "../src/serve/health_collector.ts";
import {
  createHealthResourceResolver,
  readHealthFor,
} from "../src/serve/health_snapshot_view.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { createMcpRoute } from "../src/serve/mcp/mcp_route.ts";
import { resetRateLimitState } from "../src/serve/rate_limiter.ts";
import type { ServerTokenAuthResult } from "../src/serve/token_auth.ts";
import {
  CALLER,
  createServeCtx,
  grant,
  saveModel,
  saveWorkflow,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";

type Era = "modern" | "legacy";

function callerToken(
  extra: Partial<ServerTokenAuthResult> = {},
): ServerTokenAuthResult {
  return {
    ok: true,
    principalId: `${CALLER.kind}:${CALLER.id}`,
    collectives: [],
    groups: [],
    tokenName: "mcp-test",
    tokenCreatedAt: "2026-11-01T00:00:00.000Z",
    client: "direct:token",
    ...extra,
  } as ServerTokenAuthResult;
}

function healthFixture(): HealthSnapshot {
  return {
    instanceId: "i1",
    deploymentMode: "local",
    remoteOnly: false,
    uptimeMs: 1,
    ready: true,
    activeRuns: [
      {
        runId: "r1",
        kind: "workflow-run",
        resourceName: "deploy",
        durationMs: 1,
        principalId: "user:x",
      },
      {
        runId: "r2",
        kind: "workflow-run",
        resourceName: "secret",
        durationMs: 1,
        principalId: "user:y",
      },
    ],
    workers: [],
    scheduling: { enabled: false, schedules: [] },
    webhooks: [],
    components: [],
  } as unknown as HealthSnapshot;
}

function routeFor(
  repo: ServeRepo,
  ctx: ConnectionContext,
  token: ServerTokenAuthResult = callerToken(),
) {
  return createMcpRoute({
    ctx,
    enabled: () => true,
    authenticate: () => Promise.resolve(token),
    origin: () => ({ bindHost: "127.0.0.1", tlsEnabled: false }),
    readHealth: (principal) =>
      readHealthFor(
        createReadAuthorizer(principal, {
          authMode: ctx.authConfig.mode,
          policySnapshotLoader: ctx.policySnapshotLoader ?? null,
        }),
        {
          collect: () => Promise.resolve(healthFixture()),
          resources: createHealthResourceResolver(repo.repoContext),
          signal: new AbortController().signal,
        },
      ),
  });
}

function call(era: Era, name: string, args: Record<string, unknown>): Request {
  const params: Record<string, unknown> = { name, arguments: args };
  const headers: Record<string, string> = {
    authorization: "Bearer mcp-test.secret",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (era === "modern") {
    params._meta = {
      "io.modelcontextprotocol/protocolVersion": MODERN,
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    headers["mcp-protocol-version"] = MODERN;
    headers["mcp-method"] = "tools/call";
    headers["mcp-name"] = name;
  } else {
    headers["mcp-protocol-version"] = LEGACY;
  }
  return new Request("http://127.0.0.1:8080/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params,
    }),
  });
}

type ToolResult = {
  content: { text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

async function resultOf(response: Response): Promise<ToolResult> {
  assertEquals(response.status, 200);
  const text = await response.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  const rpc = JSON.parse(data === undefined ? text : data.slice(6));
  return rpc.result as ToolResult;
}

async function withWorkflows(
  fn: (repo: ServeRepo) => Promise<void>,
): Promise<void> {
  resetRateLimitState();
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "m");
    await saveWorkflow(repo, "deploy", model);
    await saveWorkflow(repo, "secret", model);
    await fn(repo);
  });
}

const READS_DEPLOY = [
  grant({
    actions: ["read"],
    resource: { kind: "workflow", pattern: "deploy" },
  }),
];

for (const era of ["modern", "legacy"] as const) {
  Deno.test(`serve /mcp (${era}): workflow_search answers only the workflows the grants let the token read`, async () => {
    await withWorkflows(async (repo) => {
      const route = routeFor(repo, createServeCtx(repo, READS_DEPLOY));
      const result = await resultOf(
        await route.handle(call(era, "workflow_search", {}), "10.0.0.1"),
      );
      assertEquals(result.isError, undefined);
      const names = (result.structuredContent?.results as { name: string }[])
        .map((w) => w.name);
      assertEquals(names, ["deploy"]);
      assertEquals(result.structuredContent?.total, 1);
    });
  });

  Deno.test(`serve /mcp (${era}): workflow_get answers a readable workflow and refuses one the grants do not cover`, async () => {
    await withWorkflows(async (repo) => {
      const route = routeFor(repo, createServeCtx(repo, READS_DEPLOY));
      const readable = await resultOf(
        await route.handle(
          call(era, "workflow_get", { workflow: "deploy" }),
          "10.0.0.1",
        ),
      );
      assertEquals(readable.isError, undefined);
      assertEquals(readable.structuredContent?.name, "deploy");
      // the workflow file is named within the repo, never by its host path
      const path = String(readable.structuredContent?.path);
      assert(path.endsWith(".yaml") && !isAbsolute(path), path);
      assertEquals(readable.content[0].text.includes(repo.repoDir), false);

      const hidden = await resultOf(
        await route.handle(
          call(era, "workflow_get", { workflow: "secret" }),
          "10.0.0.1",
        ),
      );
      assertEquals(hidden.isError, true);
      assertEquals(hidden.content[0].text.includes("jobs"), false);
    });
  });

  Deno.test(`serve /mcp (${era}): health is narrowed to the runs the token may read`, async () => {
    await withWorkflows(async (repo) => {
      const route = routeFor(repo, createServeCtx(repo, READS_DEPLOY));
      const result = await resultOf(
        await route.handle(call(era, "health", {}), "10.0.0.1"),
      );
      const runs = result.structuredContent?.activeRuns as {
        resourceName: string;
        principalId: string | null;
      }[];
      assertEquals(runs.map((r) => r.resourceName), ["deploy"]);
      assertEquals(runs[0].principalId, null);
    });
  });
}

for (const era of ["modern", "legacy"] as const) {
  Deno.test(`serve /mcp (${era}): workflow_search filters by its query before paging, and a query that matches nothing returns nothing`, async () => {
    await withWorkflows(async (repo) => {
      const route = routeFor(
        repo,
        createServeCtx(repo, [
          grant({
            actions: ["read"],
            resource: { kind: "workflow", pattern: "*" },
          }),
        ]),
      );
      const none = await resultOf(
        await route.handle(
          call(era, "workflow_search", { query: "zzqx-nomatch" }),
          "10.0.0.6",
        ),
      );
      assertEquals(none.isError, undefined);
      assertEquals(none.structuredContent, {
        results: [],
        total: 0,
        warnings: [],
      });

      const one = await resultOf(
        await route.handle(
          call(era, "workflow_search", { query: "SEC", limit: 1 }),
          "10.0.0.6",
        ),
      );
      assertEquals(
        (one.structuredContent?.results as { name: string }[]).map((w) =>
          w.name
        ),
        ["secret"],
      );
      assertEquals(one.structuredContent?.total, 1);
    });
  });
}

async function withQueryWorkflows(
  fn: (repo: ServeRepo) => Promise<void>,
): Promise<void> {
  resetRateLimitState();
  await withServeRepo(async (repo) => {
    const web = await saveModel(repo, "web-server");
    const db = await saveModel(repo, "db");
    await saveWorkflow(repo, "deploy-web", web, { team: "platform" });
    await saveWorkflow(repo, "deploy-db", db);
    await saveWorkflow(repo, "backup-web", web);
    await fn(repo);
  });
}

for (const era of ["modern", "legacy"] as const) {
  Deno.test(`serve /mcp (${era}): workflow_search takes several words, quoted phrases and the uses: and tag: filters`, async () => {
    await withQueryWorkflows(async (repo) => {
      const route = routeFor(
        repo,
        createServeCtx(repo, [
          grant({
            actions: ["read"],
            resource: { kind: "workflow", pattern: "*" },
          }),
        ]),
      );
      const search = async (args: Record<string, unknown>) => {
        const result = await resultOf(
          await route.handle(call(era, "workflow_search", args), "10.0.0.7"),
        );
        assertEquals(result.isError, undefined);
        return {
          names: (result.structuredContent?.results as { name: string }[])
            .map((w) => w.name).sort(),
          total: result.structuredContent?.total,
        };
      };

      assertEquals((await search({ query: "web deploy" })).names, [
        "deploy-web",
      ]);
      assertEquals((await search({ query: '"deploy-web"' })).names, [
        "deploy-web",
      ]);
      assertEquals((await search({ query: '"web deploy"' })).names, []);
      assertEquals((await search({ query: "uses:db" })).names, ["deploy-db"]);
      assertEquals(
        (await search({ query: "uses:web-server tag:team=platform" })).names,
        ["deploy-web"],
      );
      const paged = await search({ query: "uses:web-server", limit: 1 });
      assertEquals(paged.names.length, 1);
      assertEquals(paged.total, 2);
    });
  });
}

const CEILING_WITHOUT_DEPLOY: IntegrationLookup = {
  standingOf: () => ({
    kind: "active",
    ceiling: Ceiling.parse({
      version: 1,
      ceiling: [{ actions: ["read"], resource: "workflow:other" }],
    }),
  }),
};

Deno.test("serve /mcp: a delegated token is held to its integration's ceiling, for workflows and for health", async () => {
  await withWorkflows(async (repo) => {
    const ctx = createServeCtx(repo, READS_DEPLOY, {
      integrations: CEILING_WITHOUT_DEPLOY,
    });
    const route = routeFor(
      repo,
      ctx,
      callerToken({ client: "integration:slack", delegation: "slack" }),
    );
    const got = await resultOf(
      await route.handle(
        call("modern", "workflow_get", { workflow: "deploy" }),
        "10.0.0.2",
      ),
    );
    assertEquals(got.isError, true);

    const health = await resultOf(
      await route.handle(call("modern", "health", {}), "10.0.0.2"),
    );
    assertEquals(health.structuredContent?.activeRuns, []);
  });
});

Deno.test("serve /mcp: a tool call's audit event carries the token's own client", async () => {
  await withWorkflows(async (repo) => {
    const ctx = createServeCtx(repo, READS_DEPLOY);
    const events: AuditEvent[] = [];
    (ctx as { auditEmitter?: unknown }).auditEmitter = {
      emit: (event: AuditEvent) => events.push(event),
      durableStalled: false,
    };
    (ctx as { instanceId?: string }).instanceId = "test-instance";
    const route = routeFor(repo, ctx, callerToken({ client: "direct:cli" }));
    await resultOf(
      await route.handle(
        call("modern", "workflow_get", { workflow: "deploy" }),
        "10.0.0.3",
      ),
    );
    const response = events.find((e) => e.stage === "response");
    assertEquals(response?.client, "direct:cli");
    assertEquals(response?.principalId, CALLER.id);
  });
});

Deno.test("serve /mcp: a failed token is locked out after five tries from one address", async () => {
  await withWorkflows(async (repo) => {
    const route = routeFor(
      repo,
      createServeCtx(repo, READS_DEPLOY),
      {
        ok: false,
        error: "Unauthorized: invalid token",
        reason: "secret-mismatch",
      },
    );
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const response = await route.handle(
        call("modern", "health", {}),
        "10.0.0.4",
      );
      statuses.push(response.status);
      await response.body?.cancel();
    }
    assertEquals(statuses.slice(0, 5), [401, 401, 401, 401, 401]);
    assertEquals(statuses[5], 429);
  });
});

Deno.test("serve /mcp: another workspace's name is refused with the address that answers it", async () => {
  await withWorkflows(async (repo) => {
    const route = createMcpRoute({
      ctx: createServeCtx(repo, READS_DEPLOY),
      enabled: () => true,
      authenticate: () => Promise.resolve(callerToken()),
      origin: () => ({ bindHost: "127.0.0.1", tlsEnabled: false }),
      readHealth: () => Promise.resolve({}),
      workspace: "edge-dns",
      hostAddress: "https://serve.acme.internal",
    });
    const result = await resultOf(
      await route.handle(
        call("modern", "workflow_search", { workspace: "cost-reports" }),
        "10.0.0.5",
      ),
    );
    assertEquals(result.isError, true);
    assertStringIncludes(
      result.content[0].text,
      "https://serve.acme.internal/w/cost-reports/mcp",
    );
  });
});

const GUIDANCE = {
  description: "Use when a member asks to deploy a service.",
  body: "# Deploy\n\nConfirm the service and environment first.",
};

async function withGuidedWorkflows(
  fn: (repo: ServeRepo) => Promise<void>,
): Promise<void> {
  resetRateLimitState();
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "m");
    for (const name of ["deploy", "secret"]) {
      await repo.repoContext.workflowRepo.save(Workflow.create({
        name,
        guidance: GUIDANCE,
        jobs: [Job.create({
          name: "main",
          steps: [Step.create({
            name: "noop",
            task: StepTask.modelMethod(model.name, "noop"),
          })],
        })],
      }));
    }
    await saveWorkflow(repo, "plain", model);
    await fn(repo);
  });
}

const READS_DEPLOY_AND_PLAIN = [
  grant({
    actions: ["read"],
    resource: { kind: "workflow", pattern: "deploy" },
  }),
  grant({
    actions: ["read"],
    resource: { kind: "workflow", pattern: "plain" },
  }),
];

for (const era of ["modern", "legacy"] as const) {
  Deno.test(`serve /mcp (${era}): workflow_get returns a readable workflow's guidance and refuses an unreadable one's`, async () => {
    await withGuidedWorkflows(async (repo) => {
      const route = routeFor(
        repo,
        createServeCtx(repo, READS_DEPLOY_AND_PLAIN),
      );
      const readable = await resultOf(
        await route.handle(
          call(era, "workflow_get", { workflow: "deploy" }),
          "10.0.0.7",
        ),
      );
      assertEquals(readable.isError, undefined);
      assertEquals(readable.structuredContent?.guidance, GUIDANCE);

      const plain = await resultOf(
        await route.handle(
          call(era, "workflow_get", { workflow: "plain" }),
          "10.0.0.7",
        ),
      );
      assertEquals(plain.isError, undefined);
      assertEquals(plain.structuredContent?.guidance, undefined);

      const hidden = await resultOf(
        await route.handle(
          call(era, "workflow_get", { workflow: "secret" }),
          "10.0.0.7",
        ),
      );
      assertEquals(hidden.isError, true);
      assertEquals(hidden.structuredContent, undefined);
      assertEquals(hidden.content[0].text.includes(GUIDANCE.body), false);
      assertEquals(
        hidden.content[0].text.includes(GUIDANCE.description),
        false,
      );
    });
  });

  Deno.test(`serve /mcp (${era}): workflow_search shows the guidance description only for readable workflows`, async () => {
    await withGuidedWorkflows(async (repo) => {
      const route = routeFor(
        repo,
        createServeCtx(repo, READS_DEPLOY_AND_PLAIN),
      );
      const result = await resultOf(
        await route.handle(call(era, "workflow_search", {}), "10.0.0.8"),
      );
      const results = result.structuredContent?.results as {
        name: string;
        guidance?: { description: string };
      }[];
      assertEquals(results.map((w) => w.name), ["deploy", "plain"]);
      assertEquals(results[0].guidance, { description: GUIDANCE.description });
      assertEquals(results[1].guidance, undefined);
      assertEquals(
        JSON.stringify(result.structuredContent).includes(GUIDANCE.body),
        false,
      );
    });
  });
}

Deno.test("serve /mcp: a delegated token whose ceiling excludes a workflow gets neither its guidance nor its search entry", async () => {
  await withGuidedWorkflows(async (repo) => {
    const ctx = createServeCtx(repo, READS_DEPLOY_AND_PLAIN, {
      integrations: CEILING_WITHOUT_DEPLOY,
    });
    const route = routeFor(
      repo,
      ctx,
      callerToken({ client: "integration:slack", delegation: "slack" }),
    );
    const got = await resultOf(
      await route.handle(
        call("modern", "workflow_get", { workflow: "deploy" }),
        "10.0.0.9",
      ),
    );
    assertEquals(got.isError, true);
    assertEquals(got.content[0].text.includes(GUIDANCE.description), false);

    const found = await resultOf(
      await route.handle(call("modern", "workflow_search", {}), "10.0.0.9"),
    );
    assertEquals(
      JSON.stringify(found.structuredContent).includes(GUIDANCE.description),
      false,
    );
  });
});
