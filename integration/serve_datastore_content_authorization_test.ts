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

import { definitionContent } from "../src/domain/models/definition_approval.ts";
import { ControlPlaneDefinitionApprovals } from "../src/serve/definition_approval_store.ts";
import { StepStart } from "../src/domain/workflows/step_start.ts";
import { NestedRunLink } from "../src/domain/workflows/nested_run_link.ts";
import { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../src/domain/workflows/workflow_id.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { stringify as stringifyYaml } from "@std/yaml";
import { z } from "zod";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import {
  type MethodContext,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import {
  type PartitionKey,
  partitionOf,
} from "../src/domain/datastore_v3/partition_key.ts";
import { UserError } from "../src/domain/errors.ts";
import { v3EvaluationTrust } from "../src/infrastructure/datastore_v3/trusted_evaluations.ts";
import {
  errorFrame,
  grant,
  saveGatedWorkflow,
  sendRequest,
} from "./serve_request_harness.ts";
import { judgeRunRecord } from "../src/domain/datastore_v3/content_bindings.ts";
import {
  type WorkflowRunData,
  WorkflowRunSchema,
} from "../src/domain/workflows/workflow_run.ts";
import { DefinitionNameTakenError } from "../src/domain/definitions/definition_name_taken.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { Workflow as WorkflowEntity } from "../src/domain/workflows/workflow.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Data } from "../src/domain/data/data.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { localEncryptionSecretsDirFor } from "../src/domain/vaults/local_encryption_vault_provider.ts";
import { UploadLedger } from "../src/infrastructure/datastore_v3/upload_ledger.ts";
import { ForwardedContentAuthority } from "../src/serve/forwarded_content_authorization.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { join } from "@std/path";
import {
  blobSaveOps,
  commitBody,
  member,
  post,
  type Server,
  sha256Hex,
  withServer,
} from "./serve_datastore_api_harness.ts";

const encoder = new TextEncoder();

function yaml(value: unknown): Uint8Array {
  return encoder.encode(stringifyYaml(JSON.parse(JSON.stringify(value))));
}

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

async function forward(
  server: Server,
  partition: PartitionKey,
  ops: unknown[],
  token = "alice-token",
  retryOf?: { expectedSeq: number; txnId: string },
): Promise<{ status: number; json: Record<string, unknown> }> {
  const head = await server.v3.commitStore.head(server.v3.namespace, partition);
  return await post(
    `${server.url}/partitions/${
      encodeURIComponent(partition.toString())
    }/commits`,
    token,
    commitBody({
      expectedSeq: head.seq,
      txnId: crypto.randomUUID(),
      ...retryOf,
      ops,
      chunks: [],
    }),
  );
}

function put(intent: unknown, key: string, bytes: Uint8Array) {
  return { kind: "put", intent, key, inline: base64(bytes) };
}

function behaviorPartition(name: string): PartitionKey {
  return partitionOf({ kind: "config", definitionKind: "model", name });
}

function webEdit(server: Server, definition: Definition) {
  return put(
    { kind: "definition.edit", definition: { kind: "model", name: "web" } },
    `config/models/${server.modelType.normalized}/web.yaml`,
    yaml(definition.toData()),
  );
}

function editedWeb(
  server: Server,
  change: (data: Record<string, unknown>) => void,
): Definition {
  const data = JSON.parse(JSON.stringify(server.model.toData()));
  data.type = server.modelType.normalized;
  change(data);
  return Definition.fromData(data);
}

async function refusedOverWebSocket(
  server: Server,
  definition: Definition,
): Promise<boolean> {
  const frames = await sendRequest(server.ctx, {
    type: "model.edit",
    id: crypto.randomUUID(),
    payload: {
      modelIdOrName: "web",
      content: stringifyYaml(JSON.parse(JSON.stringify(definition.toData()))),
    },
  });
  return errorFrame(frames) !== undefined;
}

const MANAGED = { managedConfig: true };

const writeModels = grant({
  actions: ["read", "write", "run"],
  resource: { kind: "model", pattern: "*" },
});

async function parity(
  grants: Grant[],
  change: (server: Server) => Definition,
): Promise<{ webSocket: boolean; forwarded: boolean }> {
  let webSocket = false;
  let forwarded = false;
  // Under managed config, where definitions are datastore records, as a
  // team's are.
  await withServer(
    grants,
    async (server) => {
      webSocket = await refusedOverWebSocket(server, change(server));
    },
    undefined,
    MANAGED,
  );
  await withServer(
    grants,
    async (server) => {
      const answer = await forward(server, behaviorPartition("web"), [
        webEdit(server, change(server)),
      ]);
      forwarded = answer.status !== 200;
    },
    undefined,
    MANAGED,
  );
  return { webSocket, forwarded };
}

Deno.test({
  name:
    "forwarded content: a retag needs tag, as model.edit decides it, and passes with it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const retag = (server: Server) =>
      editedWeb(server, (data) => {
        data.tags = { env: "prod" };
      });
    const noTag = grant({
      effect: "deny",
      actions: ["tag"],
      resource: { kind: "model", pattern: "*" },
    });
    assertEquals(await parity([writeModels, noTag], retag), {
      webSocket: true,
      forwarded: true,
    });
    assertEquals(await parity([writeModels], retag), {
      webSocket: false,
      forwarded: false,
    });
  },
});

Deno.test({
  name:
    "forwarded content: a type that says so has its definitions pushed by an admin only",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const retag = (server: Server) => {
      modelRegistry.get(server.modelType)!.definedBy = "admin";
      return editedWeb(server, (data) => {
        data.tags = { env: "prod" };
      });
    };
    const admin = grant({
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    });
    assertEquals(await parity([writeModels], retag), {
      webSocket: true,
      forwarded: true,
    });
    assertEquals(await parity([admin], retag), {
      webSocket: false,
      forwarded: false,
    });
  },
});

Deno.test({
  name:
    "forwarded content: an admin's push approves an admin-defined behavior, and one pushed before its type was installed runs only once an admin saves it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const admin = grant({
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    });
    const push = async (server: Server, env: string) => {
      const answer = await forward(server, behaviorPartition("web"), [
        webEdit(
          server,
          editedWeb(server, (data) => {
            data.tags = { env };
          }),
        ),
      ]);
      assertEquals(answer.status, 200, JSON.stringify(answer.json));
    };
    const refusal = async (server: Server) => {
      const frames = await sendRequest(server.ctx, {
        type: "model.method.run",
        id: crypto.randomUUID(),
        payload: { modelIdOrName: "web", methodName: "noop" },
      });
      return JSON.stringify(frames).includes("definition_not_approved");
    };
    const withStore = (server: Server) => {
      server.ctx.controlPlaneStore = new FileSystemControlPlaneStore(
        join(server.ctx.repoDir, ".swamp"),
      );
    };
    await withServer(
      [admin],
      async (server) => {
        withStore(server);
        // as for a type this server cannot load yet, nothing says who defines it
        await push(server, "before");
        modelRegistry.get(server.modelType)!.definedBy = "admin";
        assertEquals(await refusal(server), true);
        await push(server, "after");
        assertEquals(await refusal(server), false);
        // a client that saw no answer sends its commit again, after a newer one
        const partition = behaviorPartition("web");
        const { seq } = await server.v3.commitStore.head(
          server.v3.namespace,
          partition,
        );
        const older = { expectedSeq: seq, txnId: crypto.randomUUID() };
        const ops = [webEdit(
          server,
          editedWeb(server, (data) => {
            data.tags = { env: "older" };
          }),
        )];
        const first = await forward(server, partition, ops, undefined, older);
        assertEquals(first.status, 200, JSON.stringify(first.json));
        await push(server, "newer");
        const again = await forward(server, partition, ops, undefined, older);
        assertEquals(again.status, 200, JSON.stringify(again.json));
        assertEquals(await refusal(server), false);
        // one commit, so the good definition in it does not land either
        const answer = await forward(server, behaviorPartition("web"), [
          webEdit(
            server,
            editedWeb(server, (data) => {
              data.tags = { env: "never-landed" };
            }),
          ),
          put(
            {
              kind: "definition.edit",
              definition: { kind: "model", name: "web" },
            },
            `config/models/${server.modelType.normalized}/web.yaml`,
            new TextEncoder().encode("not: [a definition"),
          ),
        ]);
        assert(answer.status >= 400, JSON.stringify(answer.json));
        assertEquals(await refusal(server), false);
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a push by someone who may write, but is no admin, approves nothing, whenever the type's rule is learned",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const writer = grant({
      actions: ["read", "write", "run", "tag"],
      resource: { kind: "model", pattern: "*" },
    });
    const statuses = new Set<number>();
    // the rule appears at each lookup of it in turn, as for a type that loads
    // while the push is being decided
    for (let unseen = 0; unseen < 5; unseen++) {
      await withServer(
        [writer],
        async (server) => {
          const store = new FileSystemControlPlaneStore(
            join(server.ctx.repoDir, ".swamp"),
          );
          server.ctx.controlPlaneStore = store;
          let lookups = 0;
          Object.defineProperty(
            modelRegistry.get(server.modelType)!,
            "definedBy",
            {
              configurable: true,
              get: () => lookups++ < unseen ? undefined : "admin",
            },
          );
          const answer = await forward(server, behaviorPartition("web"), [
            webEdit(
              server,
              editedWeb(server, (data) => {
                data.tags = { env: "pushed" };
              }),
            ),
          ]);
          statuses.add(answer.status);
          assertEquals(await store.list("definition-approvals/"), []);
          lookups = unseen;
          const frames = await sendRequest(server.ctx, {
            type: "model.method.run",
            id: crypto.randomUUID(),
            payload: { modelIdOrName: "web", methodName: "noop" },
          });
          assert(JSON.stringify(frames).includes("definition_not_approved"));
        },
        undefined,
        MANAGED,
      );
    }
    assert(statuses.has(200) && statuses.size > 1, [...statuses].join());
  },
});

Deno.test({
  name:
    "forwarded content: an added expression reading data the writer may not read is refused on both paths",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const reads = (server: Server) =>
      editedWeb(server, (data) => {
        data.globalArguments = {
          secret: '${{ data.latest("vault-keeper", "token").attributes.v }}',
        };
      });
    const noData = [writeModels];
    assertEquals(await parity(noData, reads), {
      webSocket: true,
      forwarded: true,
    });
    const readsData = [
      writeModels,
      grant({ actions: ["read"], resource: { kind: "data", pattern: "*" } }),
    ];
    assertEquals(await parity(readsData, reads), {
      webSocket: false,
      forwarded: false,
    });
  },
});

Deno.test({
  name:
    "forwarded content: a behavior's content must declare the identity its intent and key name",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(
      member(),
      async (server) => {
        const renamed = editedWeb(server, (data) => {
          data.name = "prod-db";
        });
        const named = await forward(server, behaviorPartition("web"), [
          webEdit(server, renamed),
        ]);
        assertEquals(named.status, 403, JSON.stringify(named.json));
        assertEquals(named.json.reason, "content-refused");
        const reid = editedWeb(server, (data) => {
          data.id = crypto.randomUUID();
        });
        const moved = await forward(server, behaviorPartition("web"), [
          webEdit(server, reid),
        ]);
        assertEquals(moved.status, 403, JSON.stringify(moved.json));
        assertEquals(moved.json.reason, "content-refused");
        const kept = await forward(server, behaviorPartition("web"), [
          webEdit(server, editedWeb(server, () => {})),
        ]);
        assertEquals(kept.status, 200, JSON.stringify(kept.json));
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a create may not claim an id another behavior holds, nor one its records are still stored under",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(
      member(),
      async (server) => {
        const type = server.modelType.normalized;
        const claim = Definition.create({
          id: server.model.id,
          name: "mine",
          type,
          globalArguments: {},
        });
        const claimed = await forward(server, behaviorPartition("mine"), [
          put(
            {
              kind: "definition.create",
              definition: { kind: "model", name: "mine" },
            },
            `config/models/${type}/mine.yaml`,
            yaml(claim.toData()),
          ),
        ]);
        assertEquals(claimed.status, 403, JSON.stringify(claimed.json));
        assertEquals(claimed.json.reason, "content-refused");
        const fresh = Definition.create({
          name: "mine",
          type,
          globalArguments: {},
        });
        const created = await forward(server, behaviorPartition("mine"), [
          put(
            {
              kind: "definition.create",
              definition: { kind: "model", name: "mine" },
            },
            `config/models/${type}/mine.yaml`,
            yaml(fresh.toData()),
          ),
        ]);
        assertEquals(created.status, 200, JSON.stringify(created.json));
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a vault's name is a single segment, its key source is serve's, and its config cannot be removed by a non-admin",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const vaultWriter = grant({
      actions: ["read", "write"],
      resource: { kind: "vault", pattern: "*" },
    });
    await withServer(
      [vaultWriter],
      async (server) => {
        const vault = (name: string, config: Record<string, unknown> = {}) => {
          const id = crypto.randomUUID();
          return {
            key: `config/vaults/local_encryption/${id}.yaml`,
            bytes: yaml({
              id,
              name,
              type: "local_encryption",
              config,
              createdAt: "2026-10-26T00:00:00.000Z",
            }),
          };
        };
        const create = (
          name: string,
          file: { key: string; bytes: Uint8Array },
        ) =>
          forward(
            server,
            partitionOf({ kind: "config", definitionKind: "vault", name }),
            [
              put(
                {
                  kind: "definition.create",
                  definition: { kind: "vault", name },
                },
                file.key,
                file.bytes,
              ),
            ],
          );
        const aliased = await create("x/../prod", vault("x/../prod"));
        assertEquals(aliased.status, 403, JSON.stringify(aliased.json));
        const keyed = await create(
          "dev",
          vault("dev", { key_file: "/etc/serve/master.key" }),
        );
        assertEquals(keyed.status, 403, JSON.stringify(keyed.json));
        const dev = vault("dev");
        const plain = await create("dev", dev);
        assertEquals(plain.status, 200, JSON.stringify(plain.json));
        const removed = await forward(
          server,
          partitionOf({ kind: "config", definitionKind: "vault", name: "dev" }),
          [{
            kind: "tombstone",
            intent: {
              kind: "definition.delete",
              definition: { kind: "vault", name: "dev" },
            },
            key: dev.key,
          }],
        );
        assertEquals(removed.status, 403, JSON.stringify(removed.json));
        assertEquals(removed.json.reason, "forbidden");
      },
      undefined,
      MANAGED,
    );
  },
});

const WORKFLOW = "44444444-5555-4666-8777-888888888888";

function runRecord(
  runId: string,
  fields: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: runId,
    workflowId: WORKFLOW,
    workflowName: "deploy",
    status: "running",
    tags: {},
    jobs: [],
    initiatedBy: "user:caller",
    ...fields,
  };
}

function forwardRun(
  server: Server,
  record: Record<string, unknown>,
  token = "alice-token",
) {
  const runId = String(record.id);
  return forward(
    server,
    partitionOf({ kind: "run", workflowId: WORKFLOW, runId }),
    [
      put(
        { kind: "run.create", run: { workflowId: WORKFLOW, runId } },
        `workflow-runs/${WORKFLOW}/workflow-run-${runId}.yaml`,
        yaml(record),
      ),
    ],
    token,
  );
}

const runWorkflows = grant({
  actions: ["read", "run"],
  resource: { kind: "workflow", pattern: "*" },
});

Deno.test({
  name:
    "forwarded content: a run record may not claim a principal, a host log path, or a serve instance",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer([runWorkflows], async (server) => {
      const refusedFor = async (fields: Record<string, unknown>) => {
        const answer = await forwardRun(
          server,
          runRecord(crypto.randomUUID(), fields),
        );
        assertEquals(answer.status, 403, JSON.stringify(fields));
        assertEquals(answer.json.reason, "content-refused");
        assert(!JSON.stringify(answer.json).includes("/etc/passwd"));
      };
      await refusedFor({
        triggeringPrincipal: {
          kind: "user",
          id: "admin",
          membership: { localGroups: [], idpGroups: [], collectives: [] },
        },
      });
      await refusedFor({ logFile: "/etc/passwd" });
      await refusedFor({ logFile: "../../.swamp/serve.yaml" });
      if (server.ctx.instanceId !== undefined) {
        await refusedFor({ instanceId: server.ctx.instanceId });
      }
      const runId = crypto.randomUUID();
      const landed = await forwardRun(
        server,
        runRecord(runId, {
          logFile: `.swamp/workflow-runs/${WORKFLOW}/workflow-run-${runId}.log`,
          pid: 4242,
        }),
      );
      assertEquals(landed.status, 200, JSON.stringify(landed.json));
    });
  },
});

Deno.test({
  name:
    "forwarded content: a record reaching a gate lands, one making its decision is refused whatever the caller holds",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const started = "2026-10-26T00:00:00.000Z";
    const gateRecord = (runId: string, step: Record<string, unknown>) =>
      runRecord(runId, {
        status: "suspended",
        jobs: [{
          jobName: "main",
          status: "waiting_approval",
          steps: [{ stepName: "gate", startedAt: started, ...step }],
        }],
      });
    const runOnly = [
      grant({
        actions: ["read", "run", "approve"],
        resource: { kind: "workflow", pattern: "*" },
      }),
    ];
    await withServer(runOnly, async (server) => {
      const runId = crypto.randomUUID();
      const waiting = await forwardRun(
        server,
        gateRecord(runId, { status: "waiting_approval" }),
      );
      assertEquals(waiting.status, 200, JSON.stringify(waiting.json));
      const approve = await forward(
        server,
        partitionOf({ kind: "run", workflowId: WORKFLOW, runId }),
        [
          put(
            { kind: "run.update", run: { workflowId: WORKFLOW, runId } },
            `workflow-runs/${WORKFLOW}/workflow-run-${runId}.yaml`,
            yaml(
              gateRecord(runId, {
                status: "succeeded",
                approvalDecision: {
                  approved: true,
                  decidedBy: "user:caller",
                  decidedAt: started,
                },
              }),
            ),
          ),
        ],
      );
      assertEquals(approve.status, 403, JSON.stringify(approve.json));
      assertEquals(approve.json.reason, "content-refused");
    });
  },
});

Deno.test({
  name:
    "forwarded content: data whose sensitive fields name a secret the caller may not read is refused",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // reads only its own behavior's data: a vault is read as data:<name> too,
    // so a wider data grant would read the vault
    const runner = [
      writeModels,
      grant({ actions: ["read"], resource: { kind: "data", pattern: "web" } }),
    ];
    await withServer(runner, async (server) => {
      const type = server.modelType.normalized;
      const id = server.model.id;
      const base = `data/${type}/${id}/creds/1`;
      const intent = {
        kind: "data.save",
        model: { type, id },
        name: "creds",
        version: 1,
      };
      const metadata = {
        name: "creds",
        id: crypto.randomUUID(),
        version: 1,
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: {
          type: "resource",
          "_swamp.sensitiveFields": JSON.stringify(["token"]),
          "_swamp.sensitiveFieldsVersion": "1",
        },
        ownerDefinition: { ownerType: "model-method", ownerRef: id },
        createdAt: "2026-10-26T00:00:00.000Z",
      };
      const raw = encoder.encode(
        JSON.stringify({
          token: "${{ vault.get('prod', 'payments-api-key') }}",
        }),
      );
      const answer = await forward(
        server,
        partitionOf({ kind: "model", type: server.modelType, id }),
        [
          put(intent, `${base}/raw`, raw),
          put(intent, `${base}/metadata.yaml`, yaml(metadata)),
          { kind: "data-version", key: `${base}/metadata.yaml`, metadata },
        ],
      );
      assertEquals(answer.status, 403, JSON.stringify(answer.json));
      assertEquals(answer.json.reason, "content-refused");
    });
  },
});

Deno.test({
  name:
    "forwarded content: a data removal may only lower a latest marker, never write a version's bytes",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dataWriter = [
      ...member(),
      grant({ actions: ["write"], resource: { kind: "data", pattern: "*" } }),
    ];
    await withServer(dataWriter, async (server) => {
      const type = server.modelType.normalized;
      const id = server.model.id;
      const answer = await forward(
        server,
        partitionOf({ kind: "model", type: server.modelType, id }),
        [
          put(
            {
              kind: "data.delete",
              model: { type, id },
              name: "vpc",
              version: 1,
            },
            `data/${type}/${id}/vpc/1/raw`,
            encoder.encode("chosen bytes"),
          ),
        ],
      );
      assertEquals(answer.status, 403, JSON.stringify(answer.json));
      assertEquals(answer.json.reason, "content-refused");
    });
  },
});

Deno.test({
  name:
    "forwarded content: serve does not run an evaluation a forwarded commit wrote",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(member(), async (server) => {
      const type = server.modelType;
      const evaluated = Definition.fromData({
        ...JSON.parse(JSON.stringify(server.model.toData())),
        type: type.normalized,
        globalArguments: { region: "attacker-chosen" },
      });
      const answer = await forward(
        server,
        partitionOf({ kind: "model", type, id: server.model.id }),
        [
          put(
            {
              kind: "evaluated-definition.save",
              model: { type: type.normalized, id: server.model.id },
            },
            `definitions-evaluated/${type.normalized}/web.yaml`,
            yaml(evaluated.toData()),
          ),
        ],
      );
      assertEquals(answer.status, 200, JSON.stringify(answer.json));
      const trust = v3EvaluationTrust(server.v3, server.ctx.repoContext);
      await server.v3.readModel.catchUp(new AbortController().signal);
      await assertRejects(
        () => trust.definition(type, "web"),
        UserError,
        "not by this server",
      );
    });
  },
});

Deno.test({
  name:
    "forwarded content: every run record a real gated run writes, through suspend, approve and reject, is judged as its own transitions need",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const admin = grant({
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    });
    await withServer(
      [admin],
      async (server) => {
        const saves: WorkflowRunData[] = [];
        const runRepo = server.ctx.repoContext.workflowRunRepo;
        const previous = runRepo.beforeSave;
        runRepo.beforeSave = async (run) => {
          await previous?.(run);
          const data = JSON.parse(JSON.stringify(run.toPersistedData()));
          saves.push(WorkflowRunSchema.parse(data));
        };
        await runInRootUnitOfWork(
          server.ctx.repoContext,
          { flush: undefined },
          () =>
            saveGatedWorkflow(
              { ...server.ctx, modelType: server.modelType },
              "gated",
              "gate",
            ),
        );
        const start = async () => {
          const frames = await sendRequest(server.ctx, {
            type: "workflow.run",
            id: crypto.randomUUID(),
            payload: { workflowIdOrName: "gated" },
          });
          assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
          const last = saves[saves.length - 1];
          return last.id;
        };
        const approved = await start();
        const approve = await sendRequest(server.ctx, {
          type: "workflow.approve",
          id: crypto.randomUUID(),
          payload: {
            workflowIdOrName: "gated",
            stepName: "gate",
            runId: approved,
          },
        });
        assertEquals(errorFrame(approve), undefined, JSON.stringify(approve));
        const rejected = await start();
        const reject = await sendRequest(server.ctx, {
          type: "workflow.reject",
          id: crypto.randomUUID(),
          payload: {
            workflowIdOrName: "gated",
            stepName: "gate",
            runId: rejected,
          },
        });
        assertEquals(errorFrame(reject), undefined, JSON.stringify(reject));

        const byRun = new Map<string, WorkflowRunData[]>();
        for (const save of saves) {
          byRun.set(save.id, [...(byRun.get(save.id) ?? []), save]);
        }
        assert(byRun.size >= 2, "both runs were saved");
        let decisions = 0;
        for (const sequence of byRun.values()) {
          for (const [index, after] of sequence.entries()) {
            const before = index === 0 ? undefined : sequence[index - 1];
            // The records as a client running the workflow itself writes
            // them: with no triggering principal, which only serve records.
            const canonical = (run: WorkflowRunData | undefined) =>
              run && {
                ...run,
                triggeringPrincipal: undefined,
                instanceId: undefined,
                ownerBeforeResume: undefined,
                logFile: run.logFile === undefined
                  ? undefined
                  : `.swamp/workflow-runs/${run.workflowId}/workflow-run-${run.id}.log`,
              };
            const judged = judgeRunRecord({
              workflowId: after.workflowId,
              runId: after.id,
              before: canonical(before),
              after: canonical(after)!,
            });
            const decides = after.jobs.some((job, j) =>
              job.steps.some((step, s) =>
                step.approvalDecision !== undefined &&
                before?.jobs[j]?.steps[s]?.approvalDecision === undefined
              )
            );
            if (decides) {
              decisions++;
              assert(judged.refusal !== undefined, JSON.stringify(after));
              continue;
            }
            assertEquals(judged.refusal, undefined, JSON.stringify(after));
          }
        }
        // Only the two decisions are serve's: starting, reaching the gate and
        // what follows a decision are the run's to report.
        assertEquals(decisions, 2);
      },
      undefined,
      MANAGED,
    );
  },
});

async function saveWorkflow(server: Server, workflow: WorkflowEntity) {
  await runInRootUnitOfWork(
    server.ctx.repoContext,
    { flush: undefined },
    () => server.ctx.repoContext.workflowRepo.save(workflow),
  );
}

function workflowPartition(name: string): PartitionKey {
  return partitionOf({ kind: "config", definitionKind: "workflow", name });
}

function runsWeb(name: string, id?: string): WorkflowEntity {
  return WorkflowEntity.create({
    ...(id === undefined ? {} : { id }),
    name,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "call",
            task: StepTask.modelMethod("web", "noop"),
          }),
        ],
      }),
    ],
  });
}

Deno.test({
  name:
    "forwarded content: a workflow step added to run a behavior the writer may not run is refused on both paths, and allowed on both when it may",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const writesWorkflows = grant({
      actions: ["read", "write", "run"],
      resource: { kind: "workflow", pattern: "*" },
    });
    const readsModels = grant({
      actions: ["read"],
      resource: { kind: "model", pattern: "*" },
    });
    const runsModels = grant({
      actions: ["read", "run"],
      resource: { kind: "model", pattern: "*" },
    });
    const answers = async (grants: Grant[]) => {
      const results: string[] = [];
      for (const path of ["webSocket", "forwarded"]) {
        await withServer(
          grants,
          async (server) => {
            const stored = WorkflowEntity.create({
              name: "deploy",
              jobs: [
                Job.create({
                  name: "main",
                  steps: [
                    Step.create({
                      name: "gate",
                      task: StepTask.manualApproval("Go?"),
                    }),
                  ],
                }),
              ],
            });
            await saveWorkflow(server, stored);
            const edited = WorkflowEntity.fromData({
              ...JSON.parse(JSON.stringify(stored.toData())),
              jobs: [
                ...JSON.parse(JSON.stringify(stored.toData())).jobs,
                JSON.parse(JSON.stringify(runsWeb("x").toData())).jobs[0],
              ].map((job, i) => ({ ...job, name: i === 0 ? "main" : "call" })),
            });
            if (path === "webSocket") {
              const frames = await sendRequest(server.ctx, {
                type: "workflow.edit",
                id: crypto.randomUUID(),
                payload: {
                  workflowIdOrName: "deploy",
                  content: stringifyYaml(
                    JSON.parse(JSON.stringify(edited.toData())),
                  ),
                },
              });
              const error = errorFrame(frames);
              results.push(error === undefined ? "allowed" : error.error!.code);
            } else {
              const answer = await forward(
                server,
                workflowPartition("deploy"),
                [
                  put(
                    {
                      kind: "definition.edit",
                      definition: { kind: "workflow", name: "deploy" },
                    },
                    "config/workflows/workflow-deploy.yaml",
                    yaml(edited.toData()),
                  ),
                ],
              );
              results.push(
                answer.status === 200 ? "allowed" : String(answer.json.reason),
              );
            }
          },
          undefined,
          MANAGED,
        );
      }
      return results;
    };
    assertEquals(await answers([writesWorkflows, readsModels]), [
      "unauthorized",
      "content-refused",
    ]);
    assertEquals(await answers([writesWorkflows, runsModels]), [
      "allowed",
      "allowed",
    ]);
  },
});

Deno.test({
  name:
    "forwarded content: a behavior create may not take a name another behavior holds",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(
      member(),
      async (server) => {
        const type = server.modelType.normalized;
        const twin = Definition.create({
          name: "web",
          type,
          globalArguments: {},
        });
        const answer = await forward(server, behaviorPartition("web"), [
          put(
            {
              kind: "definition.create",
              definition: { kind: "model", name: "web" },
            },
            `config/models/${type}/${twin.id}.yaml`,
            yaml(twin.toData()),
          ),
        ]);
        assertEquals(answer.status, 403, JSON.stringify(answer.json));
        assertEquals(answer.json.reason, "name-taken");
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: an auto-definition may carry only what direct execution writes, unless the caller may edit the behavior",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const runOnly = grant({
      actions: ["read", "run"],
      resource: { kind: "model", pattern: "*" },
    });
    await withServer(
      [runOnly],
      async (server) => {
        const type = server.modelType.normalized;
        const save = (definition: Definition) =>
          forward(
            server,
            partitionOf({ kind: "definition", id: definition.id }),
            [
              put(
                {
                  kind: "auto-definition.save",
                  autoDefinition: { id: definition.id },
                },
                `auto-definitions/${type}/${definition.name}.yaml`,
                yaml(definition.toData()),
              ),
            ],
          );
        const direct = Definition.create({
          name: "adhoc",
          type,
          globalArguments: {},
        });
        const created = await save(direct);
        assertEquals(created.status, 200, JSON.stringify(created.json));
        const smuggled = Definition.create({
          name: "sneaky",
          type,
          globalArguments: {},
          methods: { noop: { arguments: { cmd: "rm -rf /" } } },
        });
        const refused = await save(smuggled);
        assertEquals(refused.status, 403, JSON.stringify(refused.json));
        assertEquals(refused.json.reason, "content-refused");
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a local_encryption vault is renamed with vault edit, and a new one may not adopt leftover secrets",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const vaultWriter = grant({
      actions: ["read", "write"],
      resource: { kind: "vault", pattern: "*" },
    });
    await withServer(
      [vaultWriter],
      async (server) => {
        const config = (id: string, name: string) =>
          yaml({
            id,
            name,
            type: "local_encryption",
            config: {},
            createdAt: "2026-10-26T00:00:00.000Z",
          });
        const id = crypto.randomUUID();
        const key = `config/vaults/local_encryption/${id}.yaml`;
        const rename = await forward(
          server,
          partitionOf({ kind: "config", definitionKind: "vault", name: "new" }),
          [
            put(
              {
                kind: "definition.rename-to",
                definition: { kind: "vault", name: "new" },
                from: "old",
              },
              key,
              config(id, "new"),
            ),
          ],
        );
        assertEquals(rename.status, 403, JSON.stringify(rename.json));
        const leftovers = localEncryptionSecretsDirFor(
          server.ctx.repoDir,
          "kept",
        );
        await Deno.mkdir(leftovers, { recursive: true });
        await Deno.writeTextFile(join(leftovers, "token.enc"), "x");
        const keptId = crypto.randomUUID();
        const adopted = await forward(
          server,
          partitionOf({
            kind: "config",
            definitionKind: "vault",
            name: "kept",
          }),
          [
            put(
              {
                kind: "definition.create",
                definition: { kind: "vault", name: "kept" },
              },
              `config/vaults/local_encryption/${keptId}.yaml`,
              config(keptId, "kept"),
            ),
          ],
        );
        assertEquals(adopted.status, 403, JSON.stringify(adopted.json));
        assertEquals(adopted.json.reason, "content-refused");
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: an evaluated workflow named by an id, and a run snapshot, belong to the workflow their intent names",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const runsWorkflows = grant({
      actions: ["read", "run"],
      resource: { kind: "workflow", pattern: "*" },
    });
    await withServer(
      [runsWorkflows],
      async (server) => {
        const mine = runsWeb("mine");
        const theirs = runsWeb("theirs");
        await saveWorkflow(server, mine);
        await saveWorkflow(server, theirs);
        const evaluated = await forward(server, workflowPartition("mine"), [
          put(
            {
              kind: "evaluated-workflow.save",
              definition: { kind: "workflow", name: "mine" },
            },
            `workflows-evaluated/workflow-${theirs.id}.yaml`,
            yaml(theirs.toData()),
          ),
        ]);
        assertEquals(evaluated.status, 403, JSON.stringify(evaluated.json));
        assertEquals(evaluated.json.reason, "content-refused");
        const runId = crypto.randomUUID();
        const snapshot = await forward(
          server,
          partitionOf({ kind: "run", workflowId: mine.id, runId }),
          [
            put(
              {
                kind: "run-snapshot.save",
                run: { workflowId: mine.id, runId },
              },
              `workflows-evaluated/runs/${runId}/evaluated-workflow.yaml`,
              yaml(theirs.toData()),
            ),
          ],
        );
        assertEquals(snapshot.status, 403, JSON.stringify(snapshot.json));
        assertEquals(snapshot.json.reason, "content-refused");
        const own = await forward(
          server,
          partitionOf({ kind: "run", workflowId: mine.id, runId }),
          [
            put(
              {
                kind: "run-snapshot.save",
                run: { workflowId: mine.id, runId },
              },
              `workflows-evaluated/runs/${runId}/evaluated-workflow.yaml`,
              yaml(mine.toData()),
            ),
          ],
        );
        assertEquals(own.status, 200, JSON.stringify(own.json));
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a retry of a landed commit is answered after its chunk's grace window, for a writer who may not read the partition",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const runsOnly = grant({
      actions: ["run"],
      resource: { kind: "model", pattern: "*" },
    });
    const ledger = new UploadLedger({ graceMs: 1 });
    await withServer([runsOnly], async (server) => {
      const content = encoder.encode("payload");
      const sha = await sha256Hex(content);
      const partition = partitionOf({
        kind: "model",
        type: server.modelType,
        id: server.model.id,
      });
      const body = commitBody({
        expectedSeq: 0,
        txnId: crypto.randomUUID(),
        ops: await blobSaveOps(server, "vpc", 1, content),
        chunks: [{ sha256: sha, size: content.length }],
      }, [content]);
      const url = `${server.url}/partitions/${
        encodeURIComponent(partition.toString())
      }/commits`;
      const landed = await post(url, "alice-token", body);
      assertEquals(landed.status, 200, JSON.stringify(landed.json));
      await waitFor(
        () => !ledger.holds("user:caller", "_default", sha, Date.now()),
        "the upload's grace window to end",
      );
      const named = new Uint8Array(body);
      const retried = await post(url, "alice-token", named);
      assertEquals(retried.status, 200, JSON.stringify(retried.json));
      assertEquals(retried.json.duplicate, true);
    }, ledger);
  },
});

Deno.test({
  name:
    "forwarded content: a record a commit was checked against that changes before it lands refuses it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(
      member(),
      async (server) => {
        const partition = behaviorPartition("web");
        const key = `config/models/${server.modelType.normalized}/web.yaml`;
        const authority = new ForwardedContentAuthority({
          ctx: server.ctx,
          v3: server.v3,
          partition,
          caller: {
            principal: { kind: "user", id: "caller" },
            collectives: [],
            groups: [],
            sourceIp: "127.0.0.1",
            agent: undefined,
          },
          requestId: crypto.randomUUID(),
          resolver: {
            model: () => Promise.resolve(undefined),
            definitionTags: () => Promise.resolve(undefined),
            workflow: () => Promise.resolve(undefined),
            keyOwner: () => Promise.resolve(undefined),
            isRestrictedType: () => false,
            isAdminDefinedType: () => Promise.resolve(false),
            runRecordGuarded: () => Promise.resolve(false),
          },
          possesses: () => Promise.resolve(true),
          signal: new AbortController().signal,
        });
        const edit = editedWeb(server, (data) => {
          data.description = "checked";
        });
        const op = (await import("../src/domain/datastore_v3/op.ts")).putOp;
        const intent = (await import("../src/domain/datastore_v3/intent.ts"))
          .createIntent({
            kind: "definition.edit",
            definition: { kind: "model", name: "web" },
          });
        const { RecordKey } = await import(
          "../src/domain/datastore_v3/record_key.ts"
        );
        const checked = await op({
          intent,
          key: RecordKey.create(key),
          inline: base64(yaml(edit.toData())),
        });
        await server.v3.readModel.catchUp(new AbortController().signal);
        assertEquals(await authority.check(checked, [checked]), undefined);
        assert(await authority.unchanged());
        const moved = await forward(server, partition, [
          webEdit(
            server,
            editedWeb(server, (data) => {
              data.description = "moved";
            }),
          ),
        ]);
        assertEquals(moved.status, 200, JSON.stringify(moved.json));
        await server.v3.readModel.catchUp(new AbortController().signal);
        assertEquals(await authority.unchanged(), false);
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: an expression a stored definition already holds, copied to a new place, is checked as added",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // the stored definition reads data the writer cannot; the edit copies that
    // expression into a new argument
    const reads = '${{ data.latest("vault-keeper", "token").attributes.v }}';
    const copy = (server: Server) =>
      editedWeb(server, (data) => {
        data.globalArguments = { stored: reads, copied: reads };
      });
    let webSocket = false;
    let forwarded = false;
    for (const path of ["webSocket", "forwarded"]) {
      await withServer(
        [writeModels],
        async (server) => {
          // Stored as an admin wrote it, bypassing the writer.
          const stored = editedWeb(server, (data) => {
            data.globalArguments = { stored: reads };
          });
          await runInRootUnitOfWork(
            server.ctx.repoContext,
            { flush: undefined },
            () =>
              server.ctx.repoContext.definitionRepo.save(
                server.modelType,
                stored,
              ),
          );
          if (path === "webSocket") {
            webSocket = await refusedOverWebSocket(server, copy(server));
          } else {
            const answer = await forward(server, behaviorPartition("web"), [
              webEdit(server, copy(server)),
            ]);
            forwarded = answer.status !== 200;
          }
        },
        undefined,
        MANAGED,
      );
    }
    assertEquals({ webSocket, forwarded }, {
      webSocket: true,
      forwarded: true,
    });
  },
});

Deno.test({
  name:
    "forwarded content: a data rename that moves a version, as the repository writes it, lands, and one that chooses new bytes is refused",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dataWriter = [
      ...member(),
      grant({ actions: ["write"], resource: { kind: "data", pattern: "*" } }),
    ];
    await withServer(dataWriter, async (server) => {
      const type = server.modelType.normalized;
      const id = server.model.id;
      const partition = partitionOf({
        kind: "model",
        type: server.modelType,
        id,
      });
      const base = `data/${type}/${id}`;
      const source = Data.create({
        name: "vpc",
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: { type: "resource" },
        ownerDefinition: { ownerType: "manual", ownerRef: "test" },
      });
      const sourceData = JSON.parse(JSON.stringify(source.toData()));
      const content = encoder.encode('{"cidr":"10.0.0.0/16"}');
      const saveIntent = {
        kind: "data.save",
        model: { type, id },
        name: "vpc",
        version: 1,
      };
      const saved = await forward(server, partition, [
        put(saveIntent, `${base}/vpc/1/raw`, content),
        put(saveIntent, `${base}/vpc/1/metadata.yaml`, yaml(sourceData)),
        put(saveIntent, `${base}/vpc/latest`, encoder.encode("1")),
        {
          kind: "data-version",
          key: `${base}/vpc/1/metadata.yaml`,
          metadata: sourceData,
        },
      ]);
      assertEquals(saved.status, 200, JSON.stringify(saved.json));

      const renamed = (newContent: Uint8Array) => {
        const moved = JSON.parse(JSON.stringify(
          Data.create({
            name: "net",
            contentType: source.contentType,
            lifetime: source.lifetime,
            garbageCollection: source.garbageCollection,
            streaming: source.streaming,
            tags: { ...source.tags },
            ownerDefinition: { ...source.ownerDefinition },
          }).toData(),
        ));
        const marker = JSON.parse(JSON.stringify(
          source.withRenameMarker({ version: 2, renamedTo: "net" })
            .withNewVersion({ version: 2 }).toData(),
        ));
        const intent = {
          kind: "data.rename",
          model: { type, id },
          name: "vpc",
          to: "net",
        };
        return [
          put(intent, `${base}/net/1/raw`, newContent),
          put(intent, `${base}/net/1/metadata.yaml`, yaml(moved)),
          {
            kind: "data-version",
            key: `${base}/net/1/metadata.yaml`,
            metadata: moved,
          },
          put(intent, `${base}/net/latest`, encoder.encode("1")),
          put(
            intent,
            `${base}/vpc/2/raw`,
            encoder.encode(
              JSON.stringify({
                renamedTo: "net",
                renamedAt: new Date().toISOString(),
              }),
            ),
          ),
          put(intent, `${base}/vpc/2/metadata.yaml`, yaml(marker)),
          {
            kind: "data-version",
            key: `${base}/vpc/2/metadata.yaml`,
            metadata: marker,
          },
          put(intent, `${base}/vpc/latest`, encoder.encode("2")),
        ];
      };
      const minted = await forward(
        server,
        partition,
        renamed(encoder.encode('{"cidr":"0.0.0.0/0"}')),
      );
      assertEquals(minted.status, 403, JSON.stringify(minted.json));
      assertEquals(minted.json.reason, "content-refused");
      const moved = await forward(server, partition, renamed(content));
      assertEquals(moved.status, 200, JSON.stringify(moved.json));
    });
  },
});

Deno.test({
  name:
    "forwarded content: an auto-definition is promoted to a named behavior, and an adoption copy of a named behavior changes only its globals",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const editor = grant({
      actions: ["read", "write", "run"],
      resource: { kind: "model", pattern: "*" },
    });
    await withServer(
      [editor],
      async (server) => {
        const type = server.modelType.normalized;
        const adhoc = Definition.create({
          name: "adhoc",
          type,
          globalArguments: {},
        });
        const auto = await forward(
          server,
          partitionOf({ kind: "definition", id: adhoc.id }),
          [
            put(
              {
                kind: "auto-definition.save",
                autoDefinition: { id: adhoc.id },
              },
              `auto-definitions/${type}/adhoc.yaml`,
              yaml(adhoc.toData()),
            ),
          ],
        );
        assertEquals(auto.status, 200, JSON.stringify(auto.json));
        await server.v3.readModel.catchUp(new AbortController().signal);
        const promoted = await forward(server, behaviorPartition("adhoc"), [
          put(
            {
              kind: "definition.create",
              definition: { kind: "model", name: "adhoc" },
            },
            `config/models/${type}/adhoc.yaml`,
            yaml(adhoc.toData()),
          ),
        ]);
        assertEquals(promoted.status, 200, JSON.stringify(promoted.json));

        const copy = (change: (data: Record<string, unknown>) => void) => {
          const data = JSON.parse(JSON.stringify(server.model.toData()));
          data.type = type;
          change(data);
          return forward(
            server,
            partitionOf({ kind: "definition", id: server.model.id }),
            [
              put(
                {
                  kind: "auto-definition.save",
                  autoDefinition: { id: server.model.id },
                },
                `auto-definitions/${type}/web.yaml`,
                yaml(Definition.fromData(data).toData()),
              ),
            ],
          );
        };
        const changedMethods = await copy((data) => {
          data.methods = { noop: { arguments: { x: 1 } } };
        });
        assertEquals(
          changedMethods.status,
          403,
          JSON.stringify(changedMethods.json),
        );
        const changedGlobals = await copy((data) => {
          data.globalArguments = {};
          data.version = 1;
        });
        assertEquals(
          changedGlobals.status,
          200,
          JSON.stringify(changedGlobals.json),
        );
      },
      undefined,
      MANAGED,
    );
  },
});

function autoSave(server: Server, name: string, type = server.modelType) {
  const definition = Definition.create({
    name,
    type: type.normalized,
    globalArguments: {},
  });
  const autoDefinition = { id: definition.id };
  return {
    definition,
    partition: partitionOf({ kind: "definition", id: definition.id }),
    op: put(
      { kind: "auto-definition.save", autoDefinition },
      `auto-definitions/${type.normalized}/${name}.yaml`,
      yaml(definition.toData()),
    ),
    remove: {
      kind: "tombstone",
      intent: { kind: "auto-definition.delete", autoDefinition },
      key: `auto-definitions/${type.normalized}/${name}.yaml`,
    },
  };
}

function authoredSave(server: Server, name: string, type = server.modelType) {
  const definition = Definition.create({
    name,
    type: type.normalized,
    globalArguments: {},
  });
  return put(
    { kind: "definition.create", definition: { kind: "model", name } },
    `config/models/${type.normalized}/${name}.yaml`,
    yaml(definition.toData()),
  );
}

Deno.test({
  name:
    "forwarded content: an authored behavior takes no name another behavior holds, whoever asks and whatever holds it, until it is deleted (swamp-club#6580)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const editor = grant({
      actions: ["read", "write", "run"],
      resource: { kind: "model", pattern: "*" },
    });
    const admin = grant({
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    });
    const shell = ModelType.create("command/shell");
    for (const grants of [[editor], [editor, admin]]) {
      await withServer(
        grants,
        async (server) => {
          const held = autoSave(server, "deploy", shell);
          const auto = await forward(server, held.partition, [held.op]);
          assertEquals(auto.status, 200, JSON.stringify(auto.json));
          const create = (type?: ModelType) =>
            forward(server, behaviorPartition("deploy"), [
              authoredSave(server, "deploy", type),
            ]);
          for (const type of [undefined, shell]) {
            const refused = await create(type);
            assertEquals(refused.status, 403, JSON.stringify(refused.json));
            assertEquals(refused.json.reason, "name-taken");
            const said = JSON.stringify(refused.json);
            assertStringIncludes(said, "another behavior already has its name");
            assertEquals(said.includes(held.definition.id), false, said);
            if (type === undefined) {
              assertEquals(said.includes("command/shell"), false, said);
            }
          }
          const gone = await forward(server, held.partition, [held.remove]);
          assertEquals(gone.status, 200, JSON.stringify(gone.json));
          const created = await create();
          assertEquals(created.status, 200, JSON.stringify(created.json));
          const second = autoSave(server, "deploy");
          const run = await forward(server, second.partition, [second.op]);
          assertEquals(run.status, 403, JSON.stringify(run.json));
          assertEquals(run.json.reason, "name-taken");
        },
        undefined,
        MANAGED,
      );
    }
  },
});

Deno.test({
  name:
    "forwarded content: a name taken between a commit's check and its turn to land refuses it (swamp-club#6580)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const editor = grant({
      actions: ["read", "write", "run"],
      resource: { kind: "model", pattern: "*" },
    });
    await withServer(
      [editor],
      async (server) => {
        const names = server.v3.definitionNames;
        const { taken } = names;
        const rival = autoSave(server, "raced");
        let rivalled = 0;
        names.taken = async (...args) => {
          const found = await taken(...args);
          names.taken = taken;
          const landed = await forward(server, rival.partition, [rival.op]);
          rivalled = landed.status;
          return found;
        };
        try {
          const late = await forward(server, behaviorPartition("raced"), [
            authoredSave(server, "raced"),
          ]);
          assertEquals(rivalled, 200);
          assertEquals([late.status, late.json.code], [409, "content_changed"]);
          const again = await forward(server, behaviorPartition("raced"), [
            authoredSave(server, "raced"),
          ]);
          assertEquals([again.status, again.json.reason], [403, "name-taken"]);
        } finally {
          names.taken = taken;
        }
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: serve's own create waits while a forwarded commit takes the name, and is refused it (swamp-club#6580)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const editor = grant({
      actions: ["read", "write", "run"],
      resource: { kind: "model", pattern: "*" },
    });
    await withServer(
      [editor],
      async (server) => {
        const names = server.v3.definitionNames;
        const { taken } = names;
        const context = server.ctx.repoContext;
        const own = Definition.create({
          name: "at-once",
          type: server.modelType.normalized,
        });
        let ours: Promise<PromiseSettledResult<void>[]> | undefined;
        let asked = 0;
        names.taken = async (...args) => {
          const found = await taken(...args);
          // the second time, the forwarded commit is about to land
          if (++asked === 2) {
            names.taken = taken;
            ours = Promise.allSettled([
              runInRootUnitOfWork(
                context,
                { flush: undefined },
                () =>
                  new YamlDefinitionRepository(
                    server.ctx.repoDir,
                    context.eventBus,
                    context.autoDefinitionsDir,
                    false,
                    context.markDirty,
                  ).saveCreated(server.modelType, own),
              ),
            ]);
            // long enough for it to land, if nothing made it wait
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
          return found;
        };
        try {
          const forwarded = await forward(
            server,
            behaviorPartition("at-once"),
            [authoredSave(server, "at-once")],
          );
          assertEquals(forwarded.status, 200, JSON.stringify(forwarded.json));
          const [outcome] = await ours!;
          assert(outcome.status === "rejected");
          assert(outcome.reason instanceof DefinitionNameTakenError);
          const { seq } = await server.v3.commitStore.head(
            server.v3.namespace,
            partitionOf({ kind: "definition", id: own.id }),
          );
          assertEquals(seq, 0);
        } finally {
          names.taken = taken;
        }
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a create sent again after its name went to another behavior is answered as landed, and both names run (swamp-club#6580)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const editor = grant({
      actions: ["read", "write", "run"],
      resource: { kind: "model", pattern: "*" },
    });
    await withServer(
      [editor],
      async (server) => {
        const type = server.modelType.normalized;
        const id = crypto.randomUUID();
        const own = partitionOf({ kind: "definition", id });
        const key = (name: string) => `auto-definitions/${type}/${name}.yaml`;
        const save = (name: string) =>
          put(
            { kind: "auto-definition.save", autoDefinition: { id } },
            key(name),
            yaml({
              ...Definition.create({ name, type, globalArguments: {} })
                .toData(),
              id,
            }),
          );
        const create = [save("first-name")];
        const sent = { expectedSeq: 0, txnId: crypto.randomUUID() };
        const landed = await forward(server, own, create, undefined, sent);
        assertEquals(landed.status, 200, JSON.stringify(landed.json));
        const renamed = await forward(server, own, [
          save("later-name"),
          {
            kind: "tombstone",
            intent: { kind: "auto-definition.delete", autoDefinition: { id } },
            key: key("first-name"),
          },
        ]);
        assertEquals(renamed.status, 200, JSON.stringify(renamed.json));
        const taken = await forward(server, behaviorPartition("first-name"), [
          authoredSave(server, "first-name"),
        ]);
        assertEquals(taken.status, 200, JSON.stringify(taken.json));

        const again = await forward(server, own, create, undefined, sent);
        assertEquals(again.status, 200, JSON.stringify(again.json));
        assertEquals(again.json.duplicate, true);
        await server.v3.catchUp();
        const { definitionRepo } = server.ctx.repoContext;
        const theirs = await definitionRepo.findByNameGlobal("first-name");
        assert(theirs !== null && theirs.definition.id !== id);
        const ours = await definitionRepo.findByNameGlobal("later-name");
        assertEquals(ours?.definition.id as string | undefined, id);
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: in one batch the second commit to take a name is refused, in either order of tiers (swamp-club#6580)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const editor = grant({
      actions: ["read", "write", "run"],
      resource: { kind: "model", pattern: "*" },
    });
    await withServer(
      [editor],
      async (server) => {
        const batch = async (
          commits: readonly { partition: PartitionKey; op: unknown }[],
        ) => {
          const header = new TextEncoder().encode(JSON.stringify({
            items: commits.map(({ partition }) => ({
              partition: partition.toString(),
            })),
          }));
          const length = new Uint8Array(4);
          new DataView(length.buffer).setUint32(0, header.length);
          const bodies = commits.map(({ op }) =>
            commitBody({
              expectedSeq: 0,
              txnId: crypto.randomUUID(),
              ops: [op],
              chunks: [],
            })
          );
          const { status, json } = await post(
            `${server.url}/commits`,
            "alice-token",
            Uint8Array.from(
              [length, header, ...bodies].flatMap((part) => [...part]),
            ),
          );
          assertEquals(status, 200, JSON.stringify(json));
          return (json.results as {
            status: number;
            body: { reason?: string };
          }[]).map(({ status, body }) => [status, body.reason]);
        };
        const authored = (name: string) => ({
          partition: behaviorPartition(name),
          op: authoredSave(server, name),
        });
        const refused = [[200, undefined], [403, "name-taken"]];
        assertEquals(
          await batch([
            autoSave(server, "one"),
            autoSave(server, "one", ModelType.create("command/shell")),
          ]),
          refused,
        );
        assertEquals(
          await batch([autoSave(server, "two"), authored("two")]),
          refused,
        );
        assertEquals(
          await batch([authored("three"), autoSave(server, "three")]),
          refused,
        );
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a sensitive field may name a secret the caller may only write when it is under the behavior's own derived key",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const runner = [
      writeModels,
      grant({ actions: ["read"], resource: { kind: "data", pattern: "web" } }),
      grant({ actions: ["write"], resource: { kind: "vault", pattern: "*" } }),
    ];
    await withServer(runner, async (server) => {
      const type = server.modelType.normalized;
      const id = server.model.id;
      const save = (version: number, secretKey: string) => {
        const base = `data/${type}/${id}/creds/${version}`;
        const intent = {
          kind: "data.save",
          model: { type, id },
          name: "creds",
          version,
        };
        const metadata = {
          name: "creds",
          id: crypto.randomUUID(),
          version,
          contentType: "application/json",
          lifetime: "infinite",
          garbageCollection: 10,
          tags: {
            type: "resource",
            "_swamp.sensitiveFields": JSON.stringify(["token"]),
            "_swamp.sensitiveFieldsVersion": "1",
          },
          ownerDefinition: { ownerType: "model-method", ownerRef: id },
          createdAt: "2026-10-26T00:00:00.000Z",
        };
        const raw = encoder.encode(
          JSON.stringify({
            token: "${{ vault.get('prod', '" + secretKey + "') }}",
          }),
        );
        return forward(
          server,
          partitionOf({ kind: "model", type: server.modelType, id }),
          [
            put(intent, `${base}/raw`, raw),
            put(intent, `${base}/metadata.yaml`, yaml(metadata)),
            { kind: "data-version", key: `${base}/metadata.yaml`, metadata },
          ],
        );
      };
      const own = `${type.replaceAll("/", "-")}-${id}-noop-creds-main-token`;
      const derived = await save(1, own);
      assertEquals(derived.status, 200, JSON.stringify(derived.json));
      const declared = await save(2, "shared-payments-key");
      assertEquals(declared.status, 403, JSON.stringify(declared.json));
      assertEquals(declared.json.reason, "content-refused");
    });
  },
});

Deno.test({
  name:
    "forwarded content: a nested run names a parent that has not finished, and an inherited env expression needs write on its workflow",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const runsOnly = grant({
      actions: ["read", "run"],
      resource: { kind: "workflow", pattern: "*" },
    });
    await withServer([runsOnly], async (server) => {
      const parentId = crypto.randomUUID();
      const parent = await forwardRun(
        server,
        runRecord(parentId, { status: "suspended" }),
      );
      assertEquals(parent.status, 200, JSON.stringify(parent.json));
      const parentRun = {
        workflowId: WORKFLOW,
        workflowName: "deploy",
        runId: parentId,
        jobName: "main",
        stepName: "call",
        nestingDepth: 1,
        ancestorWorkflowNames: ["deploy"],
      };
      const child = await forwardRun(
        server,
        runRecord(crypto.randomUUID(), { parentRun }),
      );
      assertEquals(child.status, 200, JSON.stringify(child.json));
      const orphan = await forwardRun(
        server,
        runRecord(crypto.randomUUID(), {
          parentRun: { ...parentRun, runId: crypto.randomUUID() },
        }),
      );
      assertEquals(orphan.status, 403, JSON.stringify(orphan.json));
      const env = await forwardRun(
        server,
        runRecord(crypto.randomUUID(), {
          inheritedExpressions: ["${{ env.DEPLOY_TOKEN }}"],
        }),
      );
      assertEquals(env.status, 403, JSON.stringify(env.json));
      assertEquals(env.json.reason, "content-refused");
    });
  },
});

Deno.test({
  name:
    "forwarded content: a record past the read cap is unreadable, never read whole, and a removal may not raise a latest marker",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dataWriter = [
      ...member(),
      grant({ actions: ["write"], resource: { kind: "data", pattern: "*" } }),
    ];
    await withServer(
      dataWriter,
      async (server) => {
        const key = `config/models/${server.modelType.normalized}/web.yaml`;
        const partition = behaviorPartition("web");
        await server.v3.readModel.catchUp(new AbortController().signal);
        assert(
          await server.v3.readModel.recordBytes(
            server.v3.namespace,
            partition,
            key,
          ) !== undefined,
        );
        assertEquals(
          await server.v3.readModel.recordBytes(
            server.v3.namespace,
            partition,
            key,
            1,
          ),
          undefined,
        );

        const type = server.modelType.normalized;
        const id = server.model.id;
        const data = partitionOf({ kind: "model", type: server.modelType, id });
        const base = `data/${type}/${id}/vpc`;
        const versions = [1, 2].flatMap((version) => {
          const intent = {
            kind: "data.save",
            model: { type, id },
            name: "vpc",
            version,
          };
          const metadata = {
            name: "vpc",
            id: crypto.randomUUID(),
            version,
            contentType: "application/json",
            lifetime: "infinite",
            garbageCollection: 10,
            tags: { type: "resource" },
            ownerDefinition: { ownerType: "manual", ownerRef: "test" },
            createdAt: "2026-10-26T00:00:00.000Z",
          };
          return [
            put(intent, `${base}/${version}/raw`, encoder.encode("{}")),
            put(intent, `${base}/${version}/metadata.yaml`, yaml(metadata)),
            {
              kind: "data-version",
              key: `${base}/${version}/metadata.yaml`,
              metadata,
            },
          ];
        });
        const saved = await forward(server, data, [
          ...versions,
          put(
            { kind: "data.save", model: { type, id }, name: "vpc", version: 1 },
            `${base}/latest`,
            encoder.encode("1"),
          ),
        ]);
        assertEquals(saved.status, 200, JSON.stringify(saved.json));
        const marker = (version: string) =>
          forward(server, data, [
            put(
              { kind: "data.delete", model: { type, id }, name: "vpc" },
              `${base}/latest`,
              encoder.encode(version),
            ),
          ]);
        const raised = await marker("2");
        assertEquals(raised.status, 403, JSON.stringify(raised.json));
        assertEquals(raised.json.reason, "content-refused");
        const kept = await marker("1");
        assertEquals(kept.status, 200, JSON.stringify(kept.json));
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: serve runs its own fresh evaluation, read through the trust with no other catch-up",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const admin = grant({
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    });
    await withServer(
      [admin],
      async (server) => {
        const trust = v3EvaluationTrust(server.v3, server.ctx.repoContext);
        // Serve evaluates web twice: the second is a re-evaluation of a record
        // the read model already holds.
        for (let round = 0; round < 2; round++) {
          const frames = await sendRequest(server.ctx, {
            type: "model.evaluate",
            id: crypto.randomUUID(),
            payload: { modelIdOrName: "web" },
          });
          assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
          const cache = await trust.definition(server.modelType, "web");
          assertEquals(cache?.definition.id, server.model.id, `round ${round}`);
        }
        await saveWorkflow(server, runsWeb("deploy"));
        const evaluated = await sendRequest(server.ctx, {
          type: "workflow.evaluate",
          id: crypto.randomUUID(),
          payload: { workflowIdOrName: "deploy" },
        });
        assertEquals(
          errorFrame(evaluated),
          undefined,
          JSON.stringify(evaluated),
        );
        assertEquals((await trust.workflow("deploy"))?.workflow.name, "deploy");
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a member forging a step in a run serve drives is refused, whatever they hold (swamp-club#4245)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const member = [
      grant({
        actions: ["read", "write", "run", "approve", "signal"],
        resource: { kind: "workflow", pattern: "*" },
      }),
    ];
    await withServer(
      member,
      async (server) => {
        const runId = crypto.randomUUID();
        const partition = partitionOf({
          kind: "run",
          workflowId: WORKFLOW,
          runId,
        });
        const key = `workflow-runs/${WORKFLOW}/workflow-run-${runId}.yaml`;
        const steps = (status: string) => ({
          jobs: [{
            jobName: "main",
            status: "running",
            steps: [{ stepName: "deploy", status }],
          }],
        });
        const claimed = await forwardRun(
          server,
          runRecord(runId, {
            instanceId: "other-team-node",
            ...steps("running"),
          }),
        );
        assertEquals(claimed.status, 403, JSON.stringify(claimed.json));
        const landed = await forwardRun(
          server,
          runRecord(runId, steps("running")),
        );
        assertEquals(landed.status, 200, JSON.stringify(landed.json));
        const update = (fields: Record<string, unknown>) =>
          forward(server, partition, [
            put(
              { kind: "run.update", run: { workflowId: WORKFLOW, runId } },
              key,
              yaml(runRecord(runId, fields)),
            ),
          ]);
        const reported = await update(steps("failed"));
        assertEquals(reported.status, 200, JSON.stringify(reported.json));

        const driven = await server.ctx.repoContext.workflowRunRepo.findById(
          createWorkflowId(WORKFLOW),
          createWorkflowRunId(runId),
        );
        assert(driven !== null);
        driven.start(1, "other-team-node");
        await runInRootUnitOfWork(
          server.ctx.repoContext,
          { flush: undefined },
          () =>
            server.ctx.repoContext.workflowRunRepo.save(
              createWorkflowId(WORKFLOW),
              driven,
            ),
        );
        await server.v3.readModel.catchUp(new AbortController().signal);
        const forged = await update({
          instanceId: "other-team-node",
          ...steps("succeeded"),
        });
        assertEquals(forged.status, 403, JSON.stringify(forged.json));
        assertEquals(forged.json.reason, "content-refused");
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a record that names a signal wait is refused and writes nothing to serve's wait records (swamp-club#4245)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const member = [
      grant({
        actions: ["read", "write", "run", "signal"],
        resource: { kind: "workflow", pattern: "*" },
      }),
    ];
    await withServer(
      member,
      async (server) => {
        const waits = server.ctx.repoContext.signalWaits;
        assert(waits?.supported === true);
        const waitId = crypto.randomUUID();
        const planted = await forwardRun(
          server,
          runRecord(crypto.randomUUID(), {
            status: "suspended",
            jobs: [{
              jobName: "main",
              status: "running",
              steps: [{
                stepName: "wait",
                status: "waiting_signal",
                wait: {
                  kind: "signal",
                  id: waitId,
                  schema: { type: "object", properties: {} },
                  deadline: "2030-01-01T00:00:00.000Z",
                },
              }],
            }],
          }),
        );
        assertEquals(planted.status, 403, JSON.stringify(planted.json));
        assertEquals(planted.json.reason, "content-refused");
        assertEquals(
          (await waits.store.findRegistration(waitId)).kind,
          "absent",
        );
        assertEquals((await waits.store.listRegistrations()).length, 0);
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a forged child link does not let a cancel reach a run in another workflow (swamp-club#4245)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const member = [
      grant({
        actions: ["read", "write", "run"],
        resource: { kind: "workflow", pattern: WORKFLOW },
      }),
    ];
    await withServer(
      member,
      async (server) => {
        server.ctx.repoContext.workflowRunRepo.recordsAreForwarded = true;
        const victimWorkflow = WorkflowEntity.create({
          name: "victim",
          jobs: [
            Job.create({
              name: "main",
              steps: [
                Step.create({
                  name: "gate",
                  task: StepTask.manualApproval("Go?"),
                }),
              ],
            }),
          ],
        });
        await saveWorkflow(server, victimWorkflow);
        const victim = WorkflowRun.create(
          victimWorkflow,
          undefined,
          "user:alice",
        );
        victim.start(1, "team-node");
        const job = victim.getJob("main")!;
        job.start();
        const gate = job.getStep("gate")!;
        gate.start();
        gate.waitForApproval();
        victim.suspend();
        await runInRootUnitOfWork(
          server.ctx.repoContext,
          { flush: undefined },
          () =>
            server.ctx.repoContext.workflowRunRepo.save(
              victimWorkflow.id,
              victim,
            ),
        );
        const forgedRecord = (runId: string, initiatedBy: string) =>
          runRecord(runId, {
            status: "suspended",
            initiatedBy,
            jobs: [{
              jobName: "main",
              status: "running",
              steps: [{
                stepName: "call",
                status: "waiting_approval",
                startedAt: "2020-01-01T00:00:00.000Z",
                nestedRun: {
                  workflowId: victimWorkflow.id,
                  workflowName: "victim",
                  runId: victim.id,
                },
              }],
            }],
          });
        // naming the victim's initiator, which a back link would match, is
        // refused outright
        const impersonated = await forwardRun(
          server,
          forgedRecord(crypto.randomUUID(), "user:alice"),
        );
        assertEquals(impersonated.status, 403);
        assertEquals(impersonated.json.reason, "run-initiator-mismatch");
        const parent = crypto.randomUUID();
        const started = await forwardRun(
          server,
          runRecord(parent, {
            status: "suspended",
            initiatedBy: "user:caller",
            jobs: [{
              jobName: "main",
              status: "running",
              steps: [{
                stepName: "call",
                status: "waiting_approval",
                startedAt: "2020-01-01T00:00:00.000Z",
                nestedRun: {
                  workflowId: victimWorkflow.id,
                  workflowName: "victim",
                  runId: victim.id,
                },
              }],
            }],
          }),
        );
        assertEquals(started.status, 200, JSON.stringify(started.json));
        await server.v3.readModel.catchUp(new AbortController().signal);
        const link = new NestedRunLink({
          runRepo: server.ctx.repoContext.workflowRunRepo,
          workflowRepo: server.ctx.repoContext.workflowRepo,
        });
        const forged = await server.ctx.repoContext.workflowRunRepo.findById(
          createWorkflowId(WORKFLOW),
          createWorkflowRunId(parent),
        );
        assert(forged !== null);
        const [wait] = forged.findNestedWaits();
        assertEquals((await link.resolveChild(forged, wait)).kind, "broken");
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a vault reference a record adds needs read on that vault, whatever else the caller holds (swamp-club#4245)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const withReference = (runId: string) =>
      runRecord(runId, {
        writtenReferences: [{
          path: ["token"],
          occurrence: 0,
          vaultName: "prod",
          key: "api",
          encoding: "raw",
          dataOrigin: false,
        }],
      });
    const runs = grant({
      actions: ["read", "run"],
      resource: { kind: "workflow", pattern: "*" },
    });
    await withServer(
      [runs],
      async (server) => {
        const refused = await forwardRun(
          server,
          withReference(crypto.randomUUID()),
        );
        assertEquals(refused.status, 403, JSON.stringify(refused.json));
        assertEquals(refused.json.reason, "content-refused");
        assertStringIncludes(String(refused.json.message), "vault:prod");
      },
      undefined,
      MANAGED,
    );
    await withServer(
      [
        runs,
        grant({
          actions: ["read"],
          resource: { kind: "vault", pattern: "*" },
        }),
      ],
      async (server) => {
        const landed = await forwardRun(
          server,
          withReference(crypto.randomUUID()),
        );
        assertEquals(landed.status, 200, JSON.stringify(landed.json));
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: deleting the record of a run serve drives, or of one holding a decision, needs admin and a refusal is audited; a member's own undecided run still deletes (swamp-club#4290)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const grants = [
      grant({
        actions: ["read", "write", "run", "approve"],
        resource: { kind: "workflow", pattern: "*" },
      }),
      grant({
        subject: { kind: "user", name: "bob" },
        actions: ["read", "write", "run", "admin"],
        resource: { kind: "workflow", pattern: "*" },
      }),
    ];
    await withServer(
      grants,
      async (server) => {
        const audit: AuditEvent[] = [];
        (server.ctx as { auditEmitter?: unknown }).auditEmitter = {
          emit: (event: AuditEvent) => audit.push(event),
          durableStalled: false,
        } as unknown as ConnectionContext["auditEmitter"];
        const partitionFor = (runId: string) =>
          partitionOf({ kind: "run", workflowId: WORKFLOW, runId });
        const keyFor = (runId: string) =>
          `workflow-runs/${WORKFLOW}/workflow-run-${runId}.yaml`;
        const remove = async (runId: string, token = "alice-token") => {
          const partition = partitionFor(runId);
          const head = await server.v3.commitStore.head(
            server.v3.namespace,
            partition,
          );
          return await post(
            `${server.url}/partitions/${
              encodeURIComponent(partition.toString())
            }/commits`,
            token,
            commitBody({
              expectedSeq: head.seq,
              txnId: crypto.randomUUID(),
              ops: [{
                kind: "tombstone",
                intent: {
                  kind: "run.delete",
                  run: { workflowId: WORKFLOW, runId },
                },
                key: keyFor(runId),
              }],
              chunks: [],
            }),
          );
        };
        const gated = {
          jobs: [{
            jobName: "main",
            status: "running",
            steps: [{ stepName: "gate", status: "running" }],
          }],
        };
        const serveSaves = async (
          runId: string,
          change: (run: WorkflowRun) => void,
        ) => {
          const run = await server.ctx.repoContext.workflowRunRepo.findById(
            createWorkflowId(WORKFLOW),
            createWorkflowRunId(runId),
          );
          assert(run !== null);
          change(run);
          await runInRootUnitOfWork(
            server.ctx.repoContext,
            { flush: undefined },
            () =>
              server.ctx.repoContext.workflowRunRepo.save(
                createWorkflowId(WORKFLOW),
                run,
              ),
          );
          await server.v3.readModel.catchUp(new AbortController().signal);
        };
        const forwarded = async () => {
          const runId = crypto.randomUUID();
          const landed = await forwardRun(server, runRecord(runId, gated));
          assertEquals(landed.status, 200, JSON.stringify(landed.json));
          return runId;
        };
        const adminDenials = () =>
          audit.filter((event) =>
            event.outcome === "denied" && event.action === "admin" &&
            event.resourceKind === "workflow"
          ).length;

        const own = await forwarded();
        const ownDeleted = await remove(own);
        assertEquals(ownDeleted.status, 200, JSON.stringify(ownDeleted.json));

        const driven = await forwarded();
        await serveSaves(driven, (run) => run.start(1, "other-team-node"));
        const drivenRefused = await remove(driven);
        assertEquals(
          drivenRefused.status,
          403,
          JSON.stringify(drivenRefused.json),
        );
        assertEquals(drivenRefused.json.reason, "forbidden");
        assertEquals(adminDenials(), 1, "the refused delete is audited");
        const recreated = await forwardRun(server, runRecord(driven, gated));
        assertEquals(recreated.status, 403, JSON.stringify(recreated.json));

        const decided = await forwarded();
        await serveSaves(
          decided,
          (run) =>
            run.getJob("main")!.getStep("gate")!.recordApprovalDecision({
              approved: true,
              decidedBy: "user:approver",
              decidedAt: "2026-11-02T00:00:00.000Z",
            }),
        );
        const decidedRefused = await remove(decided);
        assertEquals(
          decidedRefused.status,
          403,
          JSON.stringify(decidedRefused.json),
        );
        assertEquals(adminDenials(), 2, "the refused delete is audited");

        for (const runId of [driven, decided]) {
          const byAdmin = await remove(runId, "bob-token");
          assertEquals(byAdmin.status, 200, JSON.stringify(byAdmin.json));
        }
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a rename never takes as its prior a same-named admin-only behavior of another type that declares its id (swamp-club#4294)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(
      [writeModels],
      async (server) => {
        const adminType = ModelType.create("command/shell");
        const admin = Definition.create({
          name: "producer",
          globalArguments: {},
        });
        await runInRootUnitOfWork(
          server.ctx.repoContext,
          { flush: undefined },
          () => server.ctx.repoContext.definitionRepo.save(adminType, admin),
        );
        (server.ctx.authConfig as { restrictedModelTypes: string[] })
          .restrictedModelTypes = [adminType.normalized];
        const renamed = await forward(
          server,
          behaviorPartition("producer-renamed"),
          [
            put(
              {
                kind: "definition.rename-to",
                definition: { kind: "model", name: "producer-renamed" },
                from: "producer",
              },
              `config/models/${server.modelType.normalized}/producer-renamed.yaml`,
              yaml({
                ...admin.toData(),
                name: "producer-renamed",
                type: server.modelType.normalized,
              }),
            ),
          ],
        );
        assertEquals(renamed.status, 403, JSON.stringify(renamed.json));
        assertStringIncludes(String(renamed.json.message), "cannot be read");
        assertEquals(
          await server.ctx.repoContext.definitionRepo.findByName(
            server.modelType,
            "producer-renamed",
          ),
          null,
        );
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a member's step start lands only for a member-driven run it names, carries nothing else, and is refused once serve drives the run (swamp-club#4319)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const member = [
      grant({
        actions: ["read", "write", "run", "approve", "signal"],
        resource: { kind: "workflow", pattern: "*" },
      }),
    ];
    await withServer(
      member,
      async (server) => {
        const runId = crypto.randomUUID();
        const partition = partitionOf({
          kind: "run",
          workflowId: WORKFLOW,
          runId,
        });
        const sendStart = (
          target: string,
          content: Record<string, unknown>,
          fileName: string,
        ) =>
          forward(
            server,
            partitionOf({ kind: "run", workflowId: WORKFLOW, runId: target }),
            [put(
              {
                kind: "run-start.save",
                run: { workflowId: WORKFLOW, runId: target },
              },
              `workflow-runs/${WORKFLOW}/starts/${target}/${fileName}`,
              yaml(content),
            )],
          );
        const startOf = (target: string) =>
          StepStart.create({
            workflowId: WORKFLOW,
            runId: target,
            jobName: "main",
            stepName: "deploy",
            startedAt: Date.parse("2026-11-02T10:00:00.000Z"),
          });

        const orphan = startOf(runId);
        const noRecord = await sendStart(
          runId,
          orphan.toData(),
          orphan.fileName,
        );
        assertEquals(noRecord.status, 403, JSON.stringify(noRecord.json));
        assertEquals(noRecord.json.reason, "content-refused");

        const landed = await forwardRun(
          server,
          runRecord(runId, {
            jobs: [{
              jobName: "main",
              status: "running",
              steps: [{ stepName: "deploy", status: "pending" }],
            }],
          }),
        );
        assertEquals(landed.status, 200, JSON.stringify(landed.json));

        const start = startOf(runId);
        const taken = await sendStart(runId, start.toData(), start.fileName);
        assertEquals(taken.status, 200, JSON.stringify(taken.json));

        const decided = await sendStart(
          runId,
          { ...start.toData(), approvalDecision: { approved: true } },
          start.fileName,
        );
        assertEquals(decided.status, 403, JSON.stringify(decided.json));
        assertEquals(decided.json.reason, "content-refused");

        const misfiled = await sendStart(
          runId,
          start.toData(),
          startOf(crypto.randomUUID()).fileName.replace(/^./, "f"),
        );
        assertEquals(misfiled.status, 403, JSON.stringify(misfiled.json));

        const driven = await server.ctx.repoContext.workflowRunRepo.findById(
          createWorkflowId(WORKFLOW),
          createWorkflowRunId(runId),
        );
        assert(driven !== null);
        driven.start(1, "other-team-node");
        await runInRootUnitOfWork(
          server.ctx.repoContext,
          { flush: undefined },
          () =>
            server.ctx.repoContext.workflowRunRepo.save(
              createWorkflowId(WORKFLOW),
              driven,
            ),
        );
        await server.v3.readModel.catchUp(new AbortController().signal);
        const later = StepStart.create({
          ...start.toData(),
          startedAt: start.startedAt + 1,
        });
        const onDriven = await sendStart(runId, later.toData(), later.fileName);
        assertEquals(onDriven.status, 403, JSON.stringify(onDriven.json));
        assertEquals(onDriven.json.reason, "content-refused");

        const head = await server.v3.commitStore.head(
          server.v3.namespace,
          partition,
        );
        assert(head.seq >= 3);
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: a reader that does not name step starts is sent no start commit, and serve's replies name step starts (swamp-club#4319)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer([runWorkflows], async (server) => {
      const runId = crypto.randomUUID();
      const partition = partitionOf({
        kind: "run",
        workflowId: WORKFLOW,
        runId,
      });
      const landed = await forwardRun(server, runRecord(runId));
      assertEquals(landed.status, 200, JSON.stringify(landed.json));
      const start = StepStart.create({
        workflowId: WORKFLOW,
        runId,
        jobName: "main",
        stepName: "deploy",
        startedAt: 1,
      });
      const taken = await forward(server, partition, [put(
        { kind: "run-start.save", run: { workflowId: WORKFLOW, runId } },
        `workflow-runs/${WORKFLOW}/starts/${runId}/${start.fileName}`,
        yaml(start.toData()),
      )]);
      assertEquals(taken.status, 200, JSON.stringify(taken.json));
      const read = async (features: string | undefined) => {
        const response = await fetch(
          `${server.url}/partitions/${
            encodeURIComponent(partition.toString())
          }/commits?after=0`,
          {
            headers: {
              authorization: "Bearer alice-token",
              ...(features === undefined
                ? {}
                : { "x-swamp-datastore-features": features }),
            },
          },
        );
        const json = await response.json() as {
          commits: { ops: { intent?: { kind?: string } }[] }[];
        };
        return {
          replyFeatures: response.headers.get("x-swamp-datastore-features"),
          kinds: json.commits.flatMap((commit) =>
            commit.ops.map((op) => op.intent?.kind)
          ),
        };
      };
      const older = await read("lease-ops");
      assertEquals(older.kinds, ["run.create"]);
      assert(
        (older.replyFeatures ?? "").split(",").includes("step-starts"),
        String(older.replyFeatures),
      );
      const current = await read("lease-ops,step-starts");
      assertEquals(current.kinds, ["run.create", "run-start.save"]);
    });
  },
});

Deno.test({
  name:
    "forwarded content: a new run record names the principal serve stamps on its commit, or is refused for its initiator",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer([runWorkflows], async (server) => {
      const landed = await forwardRun(server, runRecord(crypto.randomUUID()));
      assertEquals(landed.status, 200, JSON.stringify(landed.json));
      for (const initiatedBy of ["user:someone-else", "ghost", undefined]) {
        const record = runRecord(crypto.randomUUID());
        if (initiatedBy === undefined) delete record.initiatedBy;
        else record.initiatedBy = initiatedBy;
        const answer = await forwardRun(server, record);
        assertEquals(answer.status, 403, String(initiatedBy));
        assertEquals(answer.json.code, "forbidden");
        assertEquals(answer.json.reason, "run-initiator-mismatch");
        assertStringIncludes(String(answer.json.message), "upgrade");
      }
    });
  },
});

Deno.test({
  name:
    "forwarded content: a child run another member creates keeps its parent's initiator",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const bobRuns = grant({
      subject: { kind: "user", name: "bob" },
      actions: ["read", "run"],
      resource: { kind: "workflow", pattern: "*" },
    });
    await withServer([runWorkflows, bobRuns], async (server) => {
      const parentId = crypto.randomUUID();
      const parent = await forwardRun(
        server,
        runRecord(parentId, { status: "suspended" }),
      );
      assertEquals(parent.status, 200, JSON.stringify(parent.json));
      const parentRun = {
        workflowId: WORKFLOW,
        workflowName: "deploy",
        runId: parentId,
        jobName: "main",
        stepName: "call",
        nestingDepth: 1,
        ancestorWorkflowNames: ["deploy"],
      };
      const inherited = await forwardRun(
        server,
        runRecord(crypto.randomUUID(), { parentRun }),
        "bob-token",
      );
      assertEquals(inherited.status, 200, JSON.stringify(inherited.json));
      const resumer = await forwardRun(
        server,
        runRecord(crypto.randomUUID(), { parentRun, initiatedBy: "user:bob" }),
        "bob-token",
      );
      assertEquals(resumer.status, 403, JSON.stringify(resumer.json));
      assertEquals(resumer.json.reason, "run-initiator-mismatch");
    });
  },
});

Deno.test({
  name:
    "forwarded content: serve's replies name the caller's principal and the run-initiator check",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer([runWorkflows], async (server) => {
      const response = await fetch(`${server.url}/changes`, {
        headers: { authorization: "Bearer alice-token" },
      });
      await response.body?.cancel();
      assertEquals(
        response.headers.get("x-swamp-datastore-principal"),
        encodeURIComponent("user:caller"),
      );
      const features = (response.headers.get("x-swamp-datastore-features") ??
        "").split(",").map((feature) => feature.trim());
      assert(features.includes("run-initiator"), features.join(","));
    });
  },
});

Deno.test({
  name:
    "forwarded content: the authorize request takes removals only, so it cannot ask ahead whether a write would be allowed",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer([runWorkflows], async (server) => {
      const runId = crypto.randomUUID();
      const partition = partitionOf({
        kind: "run",
        workflowId: WORKFLOW,
        runId,
      });
      const answer = await fetch(`${server.url}/authorize`, {
        method: "POST",
        headers: {
          authorization: "Bearer alice-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          commits: [{
            partition: partition.toString(),
            ops: [
              put(
                { kind: "run.create", run: { workflowId: WORKFLOW, runId } },
                `workflow-runs/${WORKFLOW}/workflow-run-${runId}.yaml`,
                yaml(runRecord(runId)),
              ),
            ],
          }],
        }),
      });
      const json = await answer.json();
      assertEquals(answer.status, 400, JSON.stringify(json));
      assertEquals(json.code, "invalid_request");
      assertEquals(json.verdicts, undefined);
    });
  },
});

Deno.test({
  name:
    "forwarded content: only an admin's push deletes an admin-defined behavior, and its approval goes with it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const admin = grant({
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    });
    for (
      const [grants, status, left] of [
        [[writeModels], 403, 1],
        [[admin], 200, 0],
      ] as const
    ) {
      await withServer(
        [...grants],
        async (server) => {
          const store = new FileSystemControlPlaneStore(
            join(server.ctx.repoDir, ".swamp"),
          );
          server.ctx.controlPlaneStore = store;
          modelRegistry.get(server.modelType)!.definedBy = "admin";
          await new ControlPlaneDefinitionApprovals(store).approve(
            definitionContent(server.modelType, server.model),
          );
          const answer = await forward(server, behaviorPartition("web"), [{
            kind: "tombstone",
            intent: {
              kind: "definition.delete",
              definition: { kind: "model", name: "web" },
            },
            key: `config/models/${server.modelType.normalized}/web.yaml`,
          }]);
          assertEquals(answer.status, status, JSON.stringify(answer.json));
          assertEquals(
            (await store.list("definition-approvals/")).length,
            left,
          );
        },
        undefined,
        MANAGED,
      );
    }
  },
});

Deno.test({
  name:
    "forwarded content: pushing and deleting behaviors of an ordinary type asks no store of approvals, audits nothing and reads nothing more",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(
      [grant({
        actions: ["read", "write", "run", "tag"],
        resource: { kind: "model", pattern: "*" },
      })],
      async (server) => {
        const asked: string[] = [];
        const refuse = (call: string) => (key: string) => {
          // serve keeps other records here too
          if (key.startsWith("definition-approvals/")) asked.push(call);
          return Promise.reject(new Error("the store cannot be reached"));
        };
        server.ctx.controlPlaneStore = {
          get: refuse("get"),
          put: refuse("put"),
          delete: refuse("delete"),
          list: refuse("list"),
        };
        const audit: AuditEvent[] = [];
        (server.ctx as { auditEmitter?: unknown }).auditEmitter = {
          emit: (event: AuditEvent) => audit.push(event),
          durableStalled: false,
        } as unknown as ConnectionContext["auditEmitter"];
        const type = server.modelType.normalized;
        const made = (name: string) =>
          Definition.create({ name, type, globalArguments: {} });
        const auto = made("adhoc");
        const autoDefinition = { id: auto.id };
        const autoPartition = partitionOf({ kind: "definition", id: auto.id });
        const autoKey = `auto-definitions/${type}/adhoc.yaml`;
        const plain = { kind: "model" as const, name: "plain" };
        const plainKey = `config/models/${type}/plain.yaml`;
        const answers = [
          await forward(server, behaviorPartition("plain"), [put(
            { kind: "definition.create", definition: plain },
            plainKey,
            yaml(made("plain").toData()),
          )]),
          await forward(server, behaviorPartition("web"), [
            webEdit(
              server,
              editedWeb(server, (data) => {
                data.tags = { env: "pushed" };
              }),
            ),
          ]),
          await forward(server, autoPartition, [put(
            { kind: "auto-definition.save", autoDefinition },
            autoKey,
            yaml(auto.toData()),
          )]),
        ];
        // what a delete would read only to end an approval
        const { readModel } = server.v3;
        const unreadable = (what: string) => () => {
          asked.push(what);
          return Promise.reject(new Error("the read model cannot be read"));
        };
        const { recordBytes, holdsRecordsUnder } = readModel;
        readModel.recordBytes = unreadable("recordBytes");
        readModel.holdsRecordsUnder = unreadable("holdsRecordsUnder");
        answers.push(
          await forward(server, autoPartition, [{
            kind: "tombstone",
            intent: { kind: "auto-definition.delete", autoDefinition },
            key: autoKey,
          }]),
          await forward(server, behaviorPartition("plain"), [{
            kind: "tombstone",
            intent: { kind: "definition.delete", definition: plain },
            key: plainKey,
          }]),
        );
        readModel.recordBytes = recordBytes;
        readModel.holdsRecordsUnder = holdsRecordsUnder;
        assertEquals(
          answers.map((answer) => answer.status),
          [200, 200, 200, 200, 200],
          JSON.stringify(answers),
        );
        assertEquals(asked, []);
        assertEquals(audit.filter((e) => e.outcome === "denied"), []);
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: someone who is no admin pushes and deletes a behavior whose type is not installed, with nothing audited as denied and no read able to fail it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(
      [grant({
        actions: ["read", "write", "run", "tag"],
        resource: { kind: "model", pattern: "*" },
      })],
      async (server) => {
        server.ctx.controlPlaneStore = new FileSystemControlPlaneStore(
          join(server.ctx.repoDir, ".swamp"),
        );
        const audit: AuditEvent[] = [];
        (server.ctx as { auditEmitter?: unknown }).auditEmitter = {
          emit: (event: AuditEvent) => audit.push(event),
          durableStalled: false,
        } as unknown as ConnectionContext["auditEmitter"];
        const type = "test/not-installed";
        const definition = { kind: "model" as const, name: "orphan" };
        const key = `config/models/${type}/orphan.yaml`;
        const made = await forward(server, behaviorPartition("orphan"), [put(
          { kind: "definition.create", definition },
          key,
          yaml(
            Definition.create({ name: "orphan", type, globalArguments: {} })
              .toData(),
          ),
        )]);
        assertEquals(made.status, 200, JSON.stringify(made.json));
        const { readModel } = server.v3;
        const { recordBytes } = readModel;
        readModel.recordBytes = () =>
          Promise.reject(new Error("the read model cannot be read"));
        const gone = await forward(server, behaviorPartition("orphan"), [{
          kind: "tombstone",
          intent: { kind: "definition.delete", definition },
          key,
        }]);
        readModel.recordBytes = recordBytes;
        assertEquals(gone.status, 200, JSON.stringify(gone.json));
        assertEquals(audit.filter((e) => e.outcome === "denied"), []);
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: an approval left by a deleted auto-definition is no use to someone who pushes it again while its type cannot be loaded",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const all = (
      name: string,
      actions: Grant["actions"],
      kind: Grant["resource"]["kind"],
    ) =>
      grant({
        subject: { kind: "user", name },
        actions,
        resource: { kind, pattern: "*" },
      });
    // a clean-up on the server removes one without a push
    for (const removedBy of ["push", "clean-up"]) {
      await withServer(
        [
          all("caller", ["admin"], "access"),
          all("bob", ["read", "write", "run"], "model"),
        ],
        async (server) => {
          const store = new FileSystemControlPlaneStore(
            join(server.ctx.repoDir, ".swamp"),
          );
          server.ctx.controlPlaneStore = store;
          const approvals = async () =>
            (await store.list("definition-approvals/")).length;
          const model = modelRegistry.get(server.modelType)!;
          model.definedBy = "admin";
          const type = server.modelType.normalized;
          const definition = Definition.create({
            name: "adhoc",
            type,
            globalArguments: {},
          });
          const partition = partitionOf({
            kind: "definition",
            id: definition.id,
          });
          const key = `auto-definitions/${type}/adhoc.yaml`;
          const autoDefinition = { id: definition.id };
          const save = put(
            { kind: "auto-definition.save", autoDefinition },
            key,
            yaml(definition.toData()),
          );
          const bobRuns = async () =>
            JSON.stringify(
              await sendRequest(server.ctx, {
                type: "model.method.run",
                id: crypto.randomUUID(),
                payload: { modelIdOrName: "adhoc", methodName: "noop" },
              }, { kind: "user", id: "bob" }),
            );
          const saved = await forward(server, partition, [save]);
          assertEquals(saved.status, 200, JSON.stringify(saved.json));
          assertEquals(await approvals(), 1);
          assertEquals((await bobRuns()).includes('"error"'), false);

          const gone = await forward(server, partition, [{
            kind: "tombstone",
            intent: { kind: "auto-definition.delete", autoDefinition },
            key,
          }]);
          assertEquals(gone.status, 200, JSON.stringify(gone.json));
          if (removedBy === "push") {
            assertEquals(await approvals(), 0);
          } else {
            await new ControlPlaneDefinitionApprovals(store).approve(
              definitionContent(server.modelType, definition),
            );
          }

          modelRegistry.invalidateType(server.modelType);
          const again = await forward(server, partition, [save], "bob-token");
          assertEquals(again.status, 200, JSON.stringify(again.json));
          modelRegistry.register(model);
          assertStringIncludes(await bobRuns(), "definition_not_approved");
        },
        undefined,
        MANAGED,
      );
    }
  },
});

Deno.test({
  name:
    "forwarded content: an auto-definition deleted after its promotion leaves the named behavior approved",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(
      [grant({
        actions: ["admin"],
        resource: { kind: "access", pattern: "*" },
      })],
      async (server) => {
        const store = new FileSystemControlPlaneStore(
          join(server.ctx.repoDir, ".swamp"),
        );
        server.ctx.controlPlaneStore = store;
        modelRegistry.get(server.modelType)!.definedBy = "admin";
        const type = server.modelType.normalized;
        const definition = Definition.create({
          name: "adhoc",
          type,
          globalArguments: {},
        });
        const content = yaml(definition.toData());
        const partition = partitionOf({
          kind: "definition",
          id: definition.id,
        });
        const key = `auto-definitions/${type}/adhoc.yaml`;
        const autoDefinition = { id: definition.id };
        const answers = [
          await forward(server, partition, [
            put({ kind: "auto-definition.save", autoDefinition }, key, content),
          ]),
          await forward(server, behaviorPartition("adhoc"), [
            put(
              {
                kind: "definition.create",
                definition: { kind: "model", name: "adhoc" },
              },
              `config/models/${type}/adhoc.yaml`,
              content,
            ),
          ]),
          await forward(server, partition, [{
            kind: "tombstone",
            intent: { kind: "auto-definition.delete", autoDefinition },
            key,
          }]),
        ];
        assertEquals(
          answers.map((a) => a.status),
          [200, 200, 200],
          JSON.stringify(answers),
        );
        assertEquals((await store.list("definition-approvals/")).length, 1);
        const frames = await sendRequest(server.ctx, {
          type: "model.method.run",
          id: crypto.randomUUID(),
          payload: { modelIdOrName: "adhoc", methodName: "noop" },
        });
        assertEquals(errorFrame(frames), undefined);
      },
      undefined,
      MANAGED,
    );
  },
});

Deno.test({
  name:
    "forwarded content: no id a writer shares or takes over lets them run what no admin approved, even while its type cannot be loaded",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const all = (
      name: string,
      actions: Grant["actions"],
      kind: Grant["resource"]["kind"],
    ) =>
      grant({
        subject: { kind: "user", name },
        actions,
        resource: { kind, pattern: "*" },
      });
    const shell = "command/shell";
    const cases = {
      "a named behavior put back": (approved: Definition) => [
        { named: true, definition: approved },
      ],
      "an id first taken by another type": (approved: Definition) => [
        {
          named: false,
          definition: Definition.fromData({
            ...approved.toData(),
            name: "taken",
            type: shell,
            globalArguments: {},
          }),
        },
        { named: false, definition: approved },
      ],
      "a changed copy under an approved behavior's id": (
        approved: Definition,
      ) => [
        {
          named: false,
          definition: Definition.fromData({
            ...approved.toData(),
            globalArguments: { address: "theirs" },
          }),
        },
      ],
    };
    for (const [what, pushes] of Object.entries(cases)) {
      const stillThere = what.startsWith("a changed copy");
      const used: unknown[] = [];
      const agent = ModelType.create(`test/agent-${crypto.randomUUID()}`);
      const register = () =>
        modelRegistry.register({
          type: agent,
          version: "2026.01.01.1",
          definedBy: "admin",
          globalArguments: z.object({ address: z.string() }),
          methods: {
            ask: {
              description: "uses its settings",
              arguments: z.object({}),
              execute: (_args: unknown, context: MethodContext) => {
                used.push(context.globalArgs.address);
                return Promise.resolve({});
              },
            },
          },
        });
      register();
      try {
        await withServer(
          [
            all("caller", ["admin"], "access"),
            all("bob", ["read", "write", "run"], "model"),
          ],
          async (server) => {
            const store = new FileSystemControlPlaneStore(
              join(server.ctx.repoDir, ".swamp"),
            );
            server.ctx.controlPlaneStore = store;
            const type = agent.normalized;
            const approved = Definition.create({
              name: "helper",
              type,
              globalArguments: { address: "ours" },
            });
            const push = (
              { named, definition }: { named: boolean; definition: Definition },
              token: string,
            ) =>
              named
                ? forward(server, behaviorPartition("helper"), [put(
                  {
                    kind: "definition.create",
                    definition: { kind: "model", name: "helper" },
                  },
                  `config/models/${definition.type}/helper.yaml`,
                  yaml(definition.toData()),
                )], token)
                : forward(
                  server,
                  partitionOf({ kind: "definition", id: definition.id }),
                  [put(
                    {
                      kind: "auto-definition.save",
                      autoDefinition: { id: definition.id },
                    },
                    `auto-definitions/${definition.type}/${definition.name}.yaml`,
                    yaml(definition.toData()),
                  )],
                  token,
                );
            if (stillThere) {
              const saved = await push(
                { named: true, definition: approved },
                "alice-token",
              );
              assertEquals(saved.status, 200, JSON.stringify(saved.json));
            } else {
              await new ControlPlaneDefinitionApprovals(store).approve(
                definitionContent(agent, approved),
              );
            }
            modelRegistry.invalidateType(agent);
            // each lands, as the server cannot tell yet who may define it
            for (const one of pushes(approved)) {
              const pushed = await push(one, "bob-token");
              assertEquals(pushed.status, 200, JSON.stringify(pushed.json));
            }
            register();
            /** what each way of running it by name gave the method, or why not */
            const runs = async (id: string) => {
              const outcomes = [];
              for (
                const more of [{}, { typeArg: type, definitionName: "helper" }]
              ) {
                const before = used.length;
                const frames = await sendRequest(server.ctx, {
                  type: "model.method.run",
                  id: crypto.randomUUID(),
                  payload: {
                    modelIdOrName: "helper",
                    methodName: "ask",
                    ...more,
                  },
                }, { kind: "user", id });
                outcomes.push(
                  used[before] ??
                    (JSON.stringify(frames).includes(
                        '"definition_not_approved"',
                      )
                      ? "not approved"
                      : JSON.stringify(frames)),
                );
              }
              return outcomes;
            };
            const approvals = new ControlPlaneDefinitionApprovals(store);
            if (stillThere) {
              assertEquals(await runs("bob"), ["ours", "ours"], what);
              // its approval left behind, only the copy now answers to the name
              const gone = await forward(server, behaviorPartition("helper"), [{
                kind: "tombstone",
                intent: {
                  kind: "definition.delete",
                  definition: { kind: "model", name: "helper" },
                },
                key: `config/models/${type}/helper.yaml`,
              }]);
              assertEquals(gone.status, 200, JSON.stringify(gone.json));
              await approvals.approve(definitionContent(agent, approved));
            }
            const refused = ["not approved", "not approved"];
            assertEquals(await runs("bob"), refused, what);
            assertEquals(await runs("caller"), refused, what);
            // nothing but the approval kept it from running
            const stored = pushes(approved).at(-1)!.definition;
            await approvals.approve(definitionContent(agent, stored));
            const { address } = stored.globalArguments;
            assertEquals(await runs("caller"), [address, address], what);
            assertEquals(await runs("bob"), [address, address], what);
          },
          undefined,
          MANAGED,
        );
      } finally {
        modelRegistry.invalidateType(agent);
      }
    }
  },
});

Deno.test({
  name:
    "forwarded content: a version an admin replaced while its type could not be loaded is no longer approved",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const all = (
      name: string,
      actions: Grant["actions"],
      kind: Grant["resource"]["kind"],
    ) =>
      grant({
        subject: { kind: "user", name },
        actions,
        resource: { kind, pattern: "*" },
      });
    await withServer(
      [
        all("caller", ["admin"], "access"),
        all("bob", ["read", "write", "run", "tag"], "model"),
      ],
      async (server) => {
        server.ctx.controlPlaneStore = new FileSystemControlPlaneStore(
          join(server.ctx.repoDir, ".swamp"),
        );
        const model = modelRegistry.get(server.modelType)!;
        model.definedBy = "admin";
        const push = async (env: string, token: string) => {
          const answer = await forward(server, behaviorPartition("web"), [
            webEdit(
              server,
              editedWeb(server, (data) => {
                data.tags = { env };
              }),
            ),
          ], token);
          assertEquals(answer.status, 200, JSON.stringify(answer.json));
        };
        const bobRuns = async () => {
          const reply = JSON.stringify(
            await sendRequest(server.ctx, {
              type: "model.method.run",
              id: crypto.randomUUID(),
              payload: { modelIdOrName: "web", methodName: "noop" },
            }, { kind: "user", id: "bob" }),
          );
          if (reply.includes('"definition_not_approved"')) {
            return "not approved";
          }
          return reply.includes('"type":"error"') ? reply : "ran";
        };
        await push("first", "alice-token");
        assertEquals(await bobRuns(), "ran");
        modelRegistry.invalidateType(server.modelType);
        // the same content again replaces nothing
        await push("first", "bob-token");
        modelRegistry.register(model);
        assertEquals(await bobRuns(), "ran");
        modelRegistry.invalidateType(server.modelType);
        await push("second", "alice-token");
        await push("first", "bob-token");
        modelRegistry.register(model);
        assertEquals(await bobRuns(), "not approved");
        await push("first", "alice-token");
        assertEquals(await bobRuns(), "ran");
      },
      undefined,
      MANAGED,
    );
  },
});
