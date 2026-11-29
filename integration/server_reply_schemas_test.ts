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

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import type { z } from "zod";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { captureRaw } from "../src/presentation/output/terminal_output_test_helpers.ts";
import * as schemas from "../src/serve/reply_schemas.ts";
import { createDataListRenderer } from "../src/presentation/renderers/data_list.ts";
import { createDatastoreStatusRenderer } from "../src/presentation/renderers/datastore_status.ts";
import { createDatastoreSetupRenderer } from "../src/presentation/renderers/datastore_setup.ts";
import { createDoctorExtensionsRenderer } from "../src/presentation/renderers/doctor_extensions.ts";
import { createDoctorDatastoresRenderer } from "../src/presentation/renderers/doctor_datastores.ts";
import { createAuditTimelineRenderer } from "../src/presentation/renderers/audit_timeline.ts";
import { createWorkflowHistoryGetRenderer } from "../src/presentation/renderers/workflow_history_get.ts";
import { createWorkflowRunSearchRenderer } from "../src/presentation/renderers/workflow_run_search.tsx";
import { createWorkflowHistorySearchRenderer } from "../src/presentation/renderers/workflow_history_search.tsx";
import { createModelValidateRenderer } from "../src/presentation/renderers/model_validate.ts";
import { createModelOutputSearchRenderer } from "../src/presentation/renderers/model_output_search.tsx";
import { createExtensionListRenderer } from "../src/presentation/renderers/extension_list.ts";
import { createExtensionUpdateRenderer } from "../src/presentation/renderers/extension_update.ts";
import { createSummariseRenderer } from "../src/presentation/renderers/summarise.ts";
import { renderWorkflowScheduleList } from "../src/presentation/renderers/workflow_schedule.ts";
import { createAccessGroupIdpRenderer } from "../src/presentation/renderers/access_group.ts";
import {
  renderWorkerList,
  renderWorkerVerify,
} from "../src/presentation/output/worker_output.ts";
import {
  renderMemberList,
  renderMemberTokenList,
} from "../src/presentation/output/serve_member_output.ts";
import { renderAuditLog } from "../src/presentation/output/audit_log_output.ts";
import { renderAuditAlerts } from "../src/presentation/output/audit_alerts_output.ts";
import { serveRunHistoryOf } from "../src/cli/commands/run.ts";
import { MalformedServerReplyError } from "../src/cli/remote_run.ts";

await initializeLogging({});

type Json = unknown;
interface Case {
  schema: z.ZodType;
  /** only what the schema requires, with one entry in every list */
  minimal: Json;
  render: (reply: never) => unknown;
}

const list = { interactive: false };
const registry = { registry: "model", status: "pass" };
const item = {
  name: "n",
  version: 1,
  contentType: "t",
  createdAt: "2026-01-01",
};
const found = { runId: "r", workflowName: "w", status: "s" };

// deno-lint-ignore no-explicit-any
const done = (renderer: any, data: unknown, more: object = {}) =>
  renderer.handlers().completed({ kind: "completed", data, ...more });

const CASES: Record<string, Case> = {
  "data list": {
    schema: schemas.DataListReplySchema,
    minimal: {
      data: {
        modelName: "m",
        modelType: "t",
        groups: [{ type: "g", items: [item] }],
      },
    },
    render: (r: { data: never }) => done(createDataListRenderer("log"), r.data),
  },
  "data list of a workflow": {
    schema: schemas.DataListReplySchema,
    minimal: {
      data: {
        workflowId: "w",
        workflowName: "w",
        runId: "run",
        groups: [{
          type: "g",
          items: [{ name: "n", version: 1, modelName: "m" }],
        }],
      },
    },
    render: (r: { data: never }) => done(createDataListRenderer("log"), r.data),
  },
  "datastore status": {
    schema: schemas.DatastoreStatusReplySchema,
    minimal: {
      data: {
        type: "t",
        healthy: false,
        message: "m",
        latencyMs: 1,
        directories: ["d"],
      },
    },
    render: (r: { data: never }) =>
      done(createDatastoreStatusRenderer("log"), r.data),
  },
  "datastore setup": {
    schema: schemas.DatastoreSetupReplySchema,
    minimal: {
      data: {
        type: "t",
        filesCopied: 1,
        bytesCopied: 1,
        directoriesMigrated: ["d"],
        errors: ["e"],
      },
    },
    render: (r: { data: never }) =>
      done(createDatastoreSetupRenderer("log"), r.data),
  },
  "doctor extensions": {
    schema: schemas.DoctorExtensionsReplySchema,
    minimal: {
      data: {
        overallStatus: "pass",
        registries: {
          model: registry,
          vault: registry,
          datastore: registry,
          report: registry,
        },
        orphanFiles: [{ extensionName: "e", path: "p" }],
        warnings: [{ sourcePath: "p", category: "c", message: "m" }],
        recentTransitions: [{
          source: { canonicalPath: "p" },
          toState: "Indexed",
          reason: "r",
        }],
      },
    },
    // deno-lint-ignore no-explicit-any
    render: (r: any) =>
      createDoctorExtensionsRenderer("log", { verbose: true }).handlers()
        .completed({
          kind: "completed",
          report: { ...r.data, memberCollisions: [], missingExtensions: [] },
        }),
  },
  "doctor datastores": {
    schema: schemas.DoctorDatastoresReplySchema,
    minimal: {
      data: {
        datastoreType: "t",
        healthFindings: [{ passed: true, message: "m" }],
        vaultMismatchFindings: [{ vaultName: "v", vaultType: "t" }],
      },
    },
    render: (r: { data: never }) =>
      done(createDoctorDatastoresRenderer("log"), r.data),
  },
  "audit timeline": {
    schema: schemas.AuditTimelineReplySchema,
    minimal: {
      data: {
        status: "timeline",
        timeline: { entries: [{ timestamp: "2026-01-01", summary: "s" }] },
      },
    },
    render: (r: { data: never }) =>
      done(createAuditTimelineRenderer("log"), r.data),
  },
  "audit log": {
    schema: schemas.AuditQueryReplySchema,
    minimal: { events: [{}] },
    render: (r: never) => renderAuditLog(r, "log"),
  },
  "audit alerts": {
    schema: schemas.AuditAlertsReplySchema,
    minimal: { rules: [{ name: "n", state: "armed" }] },
    render: (r: never) => renderAuditAlerts(r, "log"),
  },
  "member list": {
    schema: schemas.MemberListReplySchema,
    minimal: {
      members: [{
        name: "n",
        role: "r",
        status: "s",
        joinedAt: "j",
        fingerprint: { swampVersion: "v" },
      }],
    },
    render: (r: never) => renderMemberList(r, "log"),
  },
  "member token list": {
    schema: schemas.MemberTokenListReplySchema,
    minimal: { tokens: [{ memberName: "n", state: "unused", expiresAt: "e" }] },
    render: (r: never) => renderMemberTokenList(r, "log"),
  },
  "workflow schedule list": {
    schema: schemas.WorkflowScheduleListReplySchema,
    minimal: {
      data: {
        schedules: [{
          workflowName: "w",
          schedule: "* * * * *",
          nextRun: "n",
        }],
      },
    },
    render: (r: { data: never }) => renderWorkflowScheduleList("log", r.data),
  },
  "workflow run search": {
    schema: schemas.WorkflowRunSearchReplySchema,
    minimal: { data: { results: [found] } },
    render: (r: { data: never }) =>
      done(createWorkflowRunSearchRenderer("log", undefined, list), r.data),
  },
  "workflow history search": {
    schema: schemas.WorkflowHistorySearchReplySchema,
    minimal: { data: { results: [found] } },
    render: (r: { data: never }) =>
      done(createWorkflowHistorySearchRenderer("log", undefined, list), r.data),
  },
  "workflow history get": {
    schema: schemas.WorkflowHistoryGetReplySchema,
    minimal: {
      data: {
        id: "i",
        workflowName: "w",
        status: "failed",
        jobs: [{
          name: "j",
          status: "failed",
          steps: [{ name: "s", status: "failed" }],
        }],
      },
    },
    render: (r: { data: never }) =>
      done(createWorkflowHistoryGetRenderer("log"), r.data),
  },
  "model validate": {
    schema: schemas.ModelValidateReplySchema,
    minimal: {
      data: {
        modelName: "m",
        type: "t",
        passed: false,
        validations: [{ name: "v", passed: false }],
      },
    },
    render: (r: { data: never }) =>
      done(createModelValidateRenderer("log"), r.data),
  },
  "model output search": {
    schema: schemas.ModelOutputSearchReplySchema,
    minimal: {
      data: {
        results: [{
          definitionId: "d",
          type: "t",
          methodName: "m",
          status: "s",
          startedAt: "at",
        }],
      },
    },
    render: (r: { data: never }) =>
      done(
        createModelOutputSearchRenderer("log", undefined, undefined, list),
        r.data,
      ),
  },
  "extension list": {
    schema: schemas.ExtensionListReplySchema,
    minimal: {
      data: {
        extensions: [{ name: "n", version: "v", files: ["f"] }],
      },
    },
    render: (r: { data: never }) =>
      done(createExtensionListRenderer("log", true), r.data),
  },
  "extension update": {
    schema: schemas.ExtensionUpdateReplySchema,
    minimal: {
      data: {
        extensions: [{ name: "n", status: "updated" }],
        summary: {},
      },
    },
    render: (r: { data: never }) =>
      done(createExtensionUpdateRenderer("log"), r.data, { mode: "update" }),
  },
  "worker list": {
    schema: schemas.WorkerListReplySchema,
    minimal: {
      data: {
        workers: [{
          name: "n",
          status: "s",
          labels: {},
          platform: "p",
          arch: "a",
          lastSeenAt: "l",
          capacity: 1,
          activeDispatchIds: ["d"],
        }],
      },
    },
    render: (r: { data: never }) => renderWorkerList(r.data, "log"),
  },
  "worker verify": {
    schema: schemas.WorkerVerifyReplySchema,
    minimal: {
      data: {
        workers: [{ name: "n", status: "fail" }],
        total: 1,
        passed: 0,
        failed: 1,
      },
    },
    render: (r: { data: never }) => renderWorkerVerify(r.data, "log"),
  },
  "summarise": {
    schema: schemas.SummariseReplySchema,
    minimal: {
      data: {
        status: "summary",
        sinceLabel: "l",
        summary: {
          methodExecutions: [{
            modelName: "m",
            type: "t",
            methods: [{
              method: "m",
              runs: [{ startedAt: "s", status: "failed", triggeredBy: "t" }],
            }],
          }],
          workflows: [{
            workflowName: "w",
            runs: [{
              status: "failed",
              steps: [{ jobName: "j", stepName: "s", status: "failed" }],
            }],
          }],
          data: { byModelType: [{ modelType: "t" }] },
        },
      },
    },
    render: (r: { data: never }) =>
      done(createSummariseRenderer("log", "verbose"), r.data),
  },
  "group list-idp": {
    schema: schemas.AccessGroupListIdpReplySchema,
    minimal: { groups: [{ name: "n", lastSeenAt: "l" }] },
    render: (r: { groups: never }) =>
      createAccessGroupIdpRenderer("log").renderList(r.groups),
  },
  "run doctor": {
    schema: schemas.RunDoctorReplySchema,
    minimal: { reaped: 1 },
    render: () => {},
  },
  "grant list": {
    schema: schemas.AccessGrantListReplySchema,
    minimal: { grants: [{}] },
    render: () => {},
  },
  "group list": {
    schema: schemas.AccessGroupListReplySchema,
    minimal: { groups: [{}] },
    render: () => {},
  },
  "run history": {
    schema: schemas.RunHistoryReplySchema,
    minimal: {
      runs: [{
        id: "i",
        runKind: "workflow",
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        heartbeatAt: "2026-01-01T00:00:00Z",
      }],
    },
    render: async (r: never) =>
      assertEquals(
        (await serveRunHistoryOf(() => Promise.resolve(r))).kind,
        "shown",
      ),
  },
};

function paths(
  value: Json,
  at: (string | number)[] = [],
): (string | number)[][] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([k, v]) => {
    const key = Array.isArray(value) ? Number(k) : k;
    const below = paths(v, [...at, key]);
    return Array.isArray(value) ? below : [[...at, key], ...below];
  });
}

function changed(
  value: Json,
  path: (string | number)[],
  change: (parent: Record<string | number, Json>, key: string | number) => void,
): Json {
  const copy = structuredClone(value);
  let parent = copy as Record<string | number, Json>;
  for (const key of path.slice(0, -1)) {
    parent = parent[key] as Record<string | number, Json>;
  }
  change(parent, path.at(-1)!);
  return copy;
}

for (const [name, { schema, minimal, render }] of Object.entries(CASES)) {
  Deno.test(`reply schema of ${name}: its renderer prints the smallest reply it accepts`, async () => {
    assert(schema.safeParse(minimal).success);
    let result: unknown;
    captureRaw(() => {
      result = render(minimal as never);
    });
    await result;
  });

  Deno.test(`reply schema of ${name}: a missing or wrong-typed required field is refused`, () => {
    for (const path of paths(minimal)) {
      const dropped = changed(minimal, path, (p, k) => delete p[k]);
      assert(!schema.safeParse(dropped).success, `dropped ${path.join(".")}`);
      const wrong = changed(minimal, path, (p, k) => p[k] = () => {});
      assert(!schema.safeParse(wrong).success, `wrong ${path.join(".")}`);
    }
  });

  Deno.test(`reply schema of ${name}: fields a newer serve adds are accepted`, () => {
    const objects = [[], ...paths(minimal)].filter((path) => {
      let at: Json = minimal;
      for (const key of path) at = (at as Record<string | number, Json>)[key];
      return typeof at === "object" && at !== null && !Array.isArray(at) &&
        Object.keys(at).length > 0;
    });
    fc.assert(
      fc.property(
        fc.constantFrom(...objects),
        fc.jsonValue(),
        (path, value) => {
          const more = changed(
            minimal,
            [...path, "addedByANewerServe"],
            (p, k) => {
              p[k] = value;
            },
          );
          assert(schema.safeParse(more).success, path.join("."));
        },
      ),
      { numRuns: 50 },
    );
  });
}

Deno.test("reply schemas: a run date that cannot be formatted is refused", () => {
  const bad = structuredClone(CASES["run history"].minimal) as {
    runs: { startedAt: string }[];
  };
  bad.runs[0].startedAt = "not a date";
  assert(!schemas.RunHistoryReplySchema.safeParse(bad).success);
});

Deno.test("serveRunHistoryOf: a reply that cannot be read is not reported as an unreachable serve", async () => {
  const error = new MalformedServerReplyError(
    "http://localhost:1",
    "run.history",
    { code: "custom", message: "expected array", path: ["runs"], input: 1 },
  );
  assertEquals(await serveRunHistoryOf(() => Promise.reject(error)), {
    kind: "absent",
    reason: "serve sent a reply this client cannot read",
  });
});

Deno.test("MalformedServerReplyError: a reply no branch of a union accepts names the field, not just invalid input", () => {
  const parsed = schemas.ModelValidateReplySchema.safeParse({
    data: {
      modelName: "m",
      type: "t",
      passed: true,
      validations: [{ name: 7, passed: true }],
    },
  });
  assert(!parsed.success);
  const error = new MalformedServerReplyError(
    "http://localhost:1",
    "model.validate",
    parsed.error.issues[0],
  );
  assert(error.message.includes("at data.validations.0.name"), error.message);
});

Deno.test("reply schemas: a checkout's datastore status reads only serve's leases and quarantine", () => {
  const { DatastoreServeSectionReplySchema: schema } = schemas;
  assert(schema.safeParse({ data: {} }).success);
  assert(!schema.safeParse({ data: { explicitLeases: "x" } }).success);
  assert(!schema.safeParse({ data: { quarantine: [{}] } }).success);
});

Deno.test("reply schemas: a null where a command tests only for undefined is refused", () => {
  const schema = schemas.RunDoctorReplySchema;
  const [history] = (CASES["run history"].minimal as { runs: object[] }).runs;
  const reply = (progress: unknown) => ({
    reaped: 0,
    activeRuns: [{ ...history, progress }],
  });
  assert(schema.safeParse(reply(undefined)).success);
  assert(!schema.safeParse(reply(null)).success);
});
