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
import {
  createFakeEventUpstream,
  type FakeEventUpstream,
} from "@swamp-club/swamp-testing";
import { z } from "zod";
import {
  EVENT_SOURCE_PRINCIPAL,
  SIGNAL_TRIGGER_PRINCIPAL,
} from "../src/domain/access/service_principal.ts";
import type { EventSource } from "../src/domain/event_sources/event_source.ts";
import { eventSourceTypeRegistry } from "../src/domain/event_sources/event_source_type_registry.ts";
import type { SourcePlacement } from "../src/domain/remote/source_placement.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import type { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import { createWorkflowId } from "../src/domain/workflows/workflow_id.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import type { EventSourceHost } from "../src/serve/event_sources/event_source_host.ts";
import { createServeEventSources } from "../src/serve/event_sources/event_source_wiring.ts";
import type { SourcePlacements } from "../src/serve/event_sources/source_placements.ts";
import {
  loadServeConfig,
  type MergedServeOptions,
  mergeServeOptions,
} from "../src/serve/serve_config.ts";
import { grant, type ServeRepo } from "./serve_request_harness.ts";
import { serveCtx, settled, type TrackedCtx } from "./serve_signal_harness.ts";

export const ORDER_KEY = "order-event";

const serviceGrant = (name: string, actions: Grant["actions"]): Grant =>
  grant({
    subject: { kind: "service", name },
    actions,
    resource: { kind: "workflow", pattern: "*" },
  });

export const EVENT_GRANTS: Grant[] = [
  serviceGrant(EVENT_SOURCE_PRINCIPAL.id, ["signal"]),
  serviceGrant(SIGNAL_TRIGGER_PRINCIPAL.id, ["run", "read", "write"]),
];

/** one run per order, which then waits, so what an event started stays to be counted */
export async function orderWorkflow(
  repo: Pick<ServeRepo, "repoContext">,
  autoResume = false,
): Promise<Workflow> {
  const workflow = Workflow.create({
    name: `fulfil-${crypto.randomUUID().slice(0, 8)}`,
    autoResume,
    inputs: {
      required: ["order", "total"],
      properties: { order: { type: "string" }, total: { type: "number" } },
    },
    trigger: {
      signal: {
        key: ORDER_KEY,
        scope: "order",
        inputs: { total: "${{ signal.payload.total }}" },
      },
    },
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "shipped",
        task: StepTask.waitForSignal(
          3600,
          { type: "object", properties: {} },
          "shipped",
          undefined,
          "order",
        ),
      })],
    })],
  });
  await runInRootUnitOfWork(
    repo.repoContext,
    { flush: undefined },
    () => repo.repoContext.workflowRepo.save(workflow),
  );
  return workflow;
}

export async function runsOf(
  repo: Pick<ServeRepo, "repoContext">,
  workflow: Workflow,
): Promise<WorkflowRun[]> {
  return await repo.repoContext.workflowRunRepo.findAllByWorkflowId(
    createWorkflowId(workflow.id),
  );
}

export interface EventSourceSpec extends SourcePlacement {
  readonly name?: string;
  readonly type: string;
  readonly workflow: string;
  readonly config?: Record<string, unknown>;
  readonly filter?: string;
  readonly key?: string;
}

/** settings as serve reads them from a serve.yaml with these sources */
export async function eventSettings(
  repoDir: string,
  specs: readonly EventSourceSpec[],
  options: { readonly noEventSources?: boolean } = {},
): Promise<MergedServeOptions> {
  const path = join(repoDir, ".swamp", "serve.yaml");
  await Deno.mkdir(join(repoDir, ".swamp"), { recursive: true });
  await Deno.writeTextFile(
    path,
    JSON.stringify({
      version: 2,
      "event-sources": specs.map((spec) => ({
        name: spec.name ?? "orders",
        type: spec.type,
        ...(spec.target !== undefined ? { target: spec.target } : {}),
        ...(spec.labels !== undefined ? { labels: spec.labels } : {}),
        ...(spec.platform !== undefined ? { platform: spec.platform } : {}),
        ...(spec.config ? { config: spec.config } : {}),
        signal: {
          workflow: spec.workflow,
          key: spec.key ?? ORDER_KEY,
          ...(spec.filter !== undefined ? { filter: spec.filter } : {}),
          scope: "${{ event.attributes.orderId }}",
          payload: { total: "${{ event.body.total }}" },
        },
      })),
    }),
  );
  return mergeServeOptions(
    loadServeConfig(path, repoDir),
    options.noEventSources ? { eventSources: false } : {},
    new Set(options.noEventSources ? ["event-sources"] : []),
    () => undefined,
  );
}

/** receives, emits, and acknowledges only what emit has resolved */
export function upstreamSource(upstream: FakeEventUpstream): EventSource {
  return {
    async run({ emit, signal }) {
      while (!signal.aborted) {
        const message = await upstream.receive(signal);
        await emit({
          id: String(message.key),
          body: message.body,
          ...(message.attributes ? { attributes: message.attributes } : {}),
        });
        upstream.acknowledge(message);
      }
    },
  };
}

export interface RegisteredSource {
  readonly type: string;
  readonly upstream: FakeEventUpstream;
  readonly created: Record<string, unknown>[];
  [Symbol.dispose](): void;
}

export function registerUpstreamType(
  wrap: (source: EventSource) => EventSource = (source) => source,
): RegisteredSource {
  const type = `@acme/orders-${crypto.randomUUID().slice(0, 8)}`;
  const upstream = createFakeEventUpstream();
  const created: Record<string, unknown>[] = [];
  eventSourceTypeRegistry.register({
    type,
    name: "Orders",
    description: "Emits orders",
    configSchema: z.record(z.string(), z.unknown()),
    create: (config) => {
      created.push(config);
      return wrap(upstreamSource(upstream));
    },
    origin: { kind: "pulled", extensionName: type },
  });
  return {
    type,
    upstream,
    created,
    [Symbol.dispose]: () => eventSourceTypeRegistry.invalidateType(type),
  };
}

export interface EventServe {
  readonly ctx: TrackedCtx;
  readonly host: EventSourceHost;
  readonly audit: AuditEvent[];
  readonly jsonLines: string[];
  leads: boolean;
  trusted: string[];
  [Symbol.asyncDispose](): Promise<void>;
}

export function eventServe(
  repo: ServeRepo,
  settings: MergedServeOptions,
  options: {
    readonly grants?: Grant[];
    readonly adjust?: (ctx: TrackedCtx) => void;
    readonly placements?: Pick<SourcePlacements, "take">;
  } = {},
): EventServe {
  const audit: AuditEvent[] = [];
  const jsonLines: string[] = [];
  const instanceId = `serve-${crypto.randomUUID().slice(0, 8)}`;
  const ctx = Object.assign(
    serveCtx(repo, options.grants ?? EVENT_GRANTS, audit),
    {
      serveOptions: settings,
      instanceId,
      signalStartOwner: { instanceId, pid: Deno.pid },
    },
  );
  options.adjust?.(ctx);
  const serve: EventServe = {
    ctx,
    audit,
    jsonLines,
    leads: true,
    trusted: ["acme"],
    host: createServeEventSources({
      ctx,
      settings,
      repoDir: repo.repoDir,
      datastoreConfig: repo.datastoreConfig,
      defaultVault: undefined,
      leads: () => serve.leads,
      trustedCollectives: () => serve.trusted,
      placements: options.placements ?? { take: () => ({ kind: "serve" }) },
      writeJsonLine: (line) => jsonLines.push(line),
    }),
    async [Symbol.asyncDispose]() {
      await serve.host.stop();
      await settled(ctx);
    },
  };
  return serve;
}
