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
import { serveSectionOf } from "../src/cli/commands/datastore_status.ts";
import { MalformedServerReplyError } from "../src/cli/remote_run.ts";

import { createAccessCanIRenderer } from "../src/presentation/renderers/access_can_i.ts";
import { createAccessCheckRenderer } from "../src/presentation/renderers/access_check.ts";
import { createAccessReloadRenderer } from "../src/presentation/renderers/access_reload.ts";
import {
  appApprovePrompt,
  renderAppApprove,
  renderAppList,
  renderAppRevoke,
} from "../src/presentation/renderers/app.ts";
import {
  renderDelegation,
  renderDelegationEnded,
  renderDelegationList,
} from "../src/presentation/output/access_delegation_output.ts";
import {
  renderIntegration,
  renderIntegrationList,
} from "../src/presentation/output/access_integration_output.ts";
import {
  renderServerTokenCreate,
  renderServerTokenList,
  renderServerTokenReveal,
  renderServerTokenRevoke,
  renderServerTokenRotate,
} from "../src/presentation/output/access_token_output.ts";
import { renderAuditReport } from "../src/presentation/output/audit_report_output.ts";
import { renderAuditRotateKey } from "../src/presentation/output/audit_rotate_key_output.ts";
import { renderAuditVerify } from "../src/presentation/output/audit_verify_output.ts";
import {
  renderWorkerPrunePreview,
  renderWorkerPruneResult,
  renderWorkerQueue,
  renderWorkerTokenCreate,
  renderWorkerTokenList,
  renderWorkerTokenReveal,
  renderWorkerTokenRevoke,
  renderWorkerTokenRotate,
} from "../src/presentation/output/worker_output.ts";
import { assertServeBoundLabels } from "../src/cli/commands/worker_token_create.ts";

import { createDataDeleteRenderer } from "../src/presentation/renderers/data_delete.ts";
import { createDataRenameRenderer } from "../src/presentation/renderers/data_rename.ts";
import { createDataGcRenderer } from "../src/presentation/renderers/data_gc.ts";
import { createDataPruneRenderer } from "../src/presentation/renderers/data_prune.ts";
import { createDataSearchRenderer } from "../src/presentation/renderers/data_search.tsx";
import { createDataVersionsRenderer } from "../src/presentation/renderers/data_versions.ts";
import { renderDataGet } from "../src/presentation/renderers/data_get.ts";
import { createDataQueryRenderer } from "../src/presentation/renderers/data_query.ts";
import { createModelOutputDataRenderer } from "../src/presentation/renderers/model_output_data.ts";
import { createDatastoreClaimRenderer } from "../src/presentation/renderers/datastore_claim.ts";
import { createDatastoreReleaseRenderer } from "../src/presentation/renderers/datastore_release.ts";
import { createDatastoreHistoryCompactRenderer } from "../src/presentation/renderers/datastore_compact_history.ts";
import { createDatastoreLogRenderer } from "../src/presentation/renderers/datastore_log.ts";
import { createNamespaceListRenderer } from "../src/presentation/renderers/datastore_namespace_list.ts";

import { createDoctorSecretsRenderer } from "../src/presentation/renderers/doctor_secrets.ts";
import { createDoctorVaultsRenderer } from "../src/presentation/renderers/doctor_vaults.ts";
import { createWorkflowDoctorRenderer } from "../src/presentation/renderers/workflow_doctor.ts";
import { createExtensionInfoRenderer } from "../src/presentation/renderers/extension_info.ts";
import { createExtensionInstallRenderer } from "../src/presentation/renderers/extension_install.ts";
import { createExtensionOutdatedRenderer } from "../src/presentation/renderers/extension_outdated.ts";
import { createExtensionPullRenderer } from "../src/presentation/renderers/extension_pull.ts";
import { createExtensionRmRenderer } from "../src/presentation/renderers/extension_rm.ts";
import { createExtensionSearchRenderer } from "../src/presentation/renderers/extension_search.tsx";
import { createRunGcRenderer } from "../src/presentation/renderers/run_gc.ts";
import { createServeReloadRenderer } from "../src/presentation/renderers/serve_reload.ts";
import { renderServerExtensionChange } from "../src/presentation/output/server_extension_change_output.ts";
import { renderHubLink } from "../src/presentation/output/serve_hub_output.ts";
import {
  renderMemberGet,
  renderMemberRemove,
  renderMemberTokenCreate,
  renderMemberTokenRevoke,
  renderShareGet,
  renderShareList,
} from "../src/presentation/output/serve_member_output.ts";
import {
  renderWorkspaceChange,
  renderWorkspaceCreate,
  renderWorkspaceGet,
  renderWorkspaceList,
} from "../src/presentation/output/serve_workspace_output.ts";
import { runGcDataFromServer } from "../src/cli/commands/run_gc.ts";

import { createModelCreateRenderer } from "../src/presentation/renderers/model_create.ts";
import { createModelDeleteRenderer } from "../src/presentation/renderers/model_delete.ts";
import { createModelEditRenderer } from "../src/presentation/renderers/model_edit.ts";
import { createModelEvaluateRenderer } from "../src/presentation/renderers/model_evaluate.ts";
import { renderModelGet } from "../src/presentation/renderers/model_get.ts";
import { createModelMethodDescribeRenderer } from "../src/presentation/renderers/model_method_describe.ts";
import { renderModelOutputGet } from "../src/presentation/renderers/model_output_get.ts";
import { createModelMethodHistoryLogsRenderer } from "../src/presentation/renderers/model_method_history_logs.ts";
import { createModelOutputLogsRenderer } from "../src/presentation/renderers/model_output_logs.ts";
import { createModelSearchRenderer } from "../src/presentation/renderers/model_search.tsx";
import { createReportDescribeRenderer } from "../src/presentation/renderers/report_describe.ts";
import { createReportGetRenderer } from "../src/presentation/renderers/report_get.ts";
import { createReportSearchRenderer } from "../src/presentation/renderers/report_search.tsx";
import { createReportTypeSearchRenderer } from "../src/presentation/renderers/report_type_search.tsx";
import { createTypeDescribeRenderer } from "../src/presentation/renderers/type_describe.ts";
import { createTypeSearchRenderer } from "../src/presentation/renderers/type_search.tsx";

import { createVaultAnnotateRenderer } from "../src/presentation/renderers/vault_annotate.ts";
import { createVaultAuditTrailRenderer } from "../src/presentation/renderers/vault_audit_trail.ts";
import { createVaultCreateRenderer } from "../src/presentation/renderers/vault_create.ts";
import { createVaultDeleteRenderer } from "../src/presentation/renderers/vault_delete.ts";
import { createVaultDescribeRenderer } from "../src/presentation/renderers/vault_describe.ts";
import { createVaultEditRenderer } from "../src/presentation/renderers/vault_edit.ts";
import { createVaultGetRenderer } from "../src/presentation/renderers/vault_get.ts";
import { createVaultInspectRenderer } from "../src/presentation/renderers/vault_inspect.ts";
import { createVaultListKeysRenderer } from "../src/presentation/renderers/vault_list_keys.ts";
import { createVaultMigrateRenderer } from "../src/presentation/renderers/vault_migrate.ts";
import { createVaultPutRenderer } from "../src/presentation/renderers/vault_put.ts";
import { createVaultReadSecretRenderer } from "../src/presentation/renderers/vault_read_secret.ts";
import { createVaultSearchRenderer } from "../src/presentation/renderers/vault_search.tsx";
import { createVaultTypeSearchRenderer } from "../src/presentation/renderers/vault_type_search.tsx";

import { createContext } from "../src/cli/context.ts";
import { renderApprovals } from "../src/cli/commands/workflow_approvals.ts";
import { renderApproveResult } from "../src/cli/commands/workflow_approve.ts";
import { renderRejectResult } from "../src/cli/commands/workflow_reject.ts";
import {
  renderAcceptedSignalResult,
  renderPendingSignalResult,
  renderRemoteSignalResult,
} from "../src/cli/commands/workflow_signal.ts";
import {
  listServerWaits,
  renderWaits,
} from "../src/cli/commands/workflow_waits.ts";
import { createWorkflowCreateRenderer } from "../src/presentation/renderers/workflow_create.ts";
import { createWorkflowDeleteRenderer } from "../src/presentation/renderers/workflow_delete.ts";
import { createWorkflowEditRenderer } from "../src/presentation/renderers/workflow_edit.ts";
import { createWorkflowEvaluateRenderer } from "../src/presentation/renderers/workflow_evaluate.ts";
import { createWorkflowGetRenderer } from "../src/presentation/renderers/workflow_get.ts";
import { createWorkflowHistoryLogsRenderer } from "../src/presentation/renderers/workflow_history_logs.ts";
import { createWorkflowSchemaRenderer } from "../src/presentation/renderers/workflow_schema.ts";
import { createWorkflowSearchRenderer } from "../src/presentation/renderers/workflow_search.tsx";
import { createWorkflowValidateRenderer } from "../src/presentation/renderers/workflow_validate.ts";
import { renderWorkflowTriggerGet } from "../src/presentation/renderers/workflow_trigger_get.ts";
import { renderWorkflowTriggerSet } from "../src/presentation/renderers/workflow_trigger_set.ts";
import {
  renderWorkflowSchedulePause,
  renderWorkflowScheduleResume,
} from "../src/presentation/renderers/workflow_schedule.ts";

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
  // read inline by version and the capability probes, which cannot be handed a reply
  "server version": {
    schema: schemas.ServerVersionReplySchema,
    minimal: { version: "1" },
    render: () => {},
  },
  "workspace sign-in": {
    schema: schemas.WorkspaceSignInReplySchema,
    minimal: { data: { code: "c" } },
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
  "access can-i": {
    schema: schemas.AccessCanIReplySchema,
    minimal: {
      principal: "p",
      decisions: [{
        action: "approve",
        resource: "workflow:w",
        effect: "allow",
        grantId: "g",
        via: "v",
      }],
    },
    render: (r: never) => {
      const renderer = createAccessCanIRenderer("log");
      renderer.render(r);
      renderer.render({
        ...(r as object),
        query: { action: "approve", resource: "workflow:w" },
      } as never);
    },
  },
  "access check": {
    schema: schemas.AccessCheckReplySchema,
    minimal: {
      subject: "s",
      action: "approve",
      resource: "workflow:w",
      decisions: [{
        subject: { kind: "user", name: "n" },
        effect: "allow",
        grantId: "g",
      }],
    },
    render: (r: never) => createAccessCheckRenderer("log").render(r),
  },
  "access delegation list": {
    schema: schemas.DelegationListReplySchema,
    minimal: {
      data: {
        delegations: [{
          id: "i",
          integrationId: "n",
          state: "issued",
          external: {},
          club: {},
        }],
      },
    },
    render: (r: { data: { delegations: never[] } }) => {
      renderDelegationList(r.data as never, "log");
      renderDelegation(r.data.delegations[0], "log");
    },
  },
  "access delegation end": {
    schema: schemas.DelegationEndReplySchema,
    minimal: {
      data: {
        delegation: {
          id: "i",
          integrationId: "n",
          state: "ended",
          external: {},
          club: {},
        },
      },
    },
    render: (r: { data: never }) => renderDelegationEnded(r.data, "log"),
  },
  "access integration list": {
    schema: schemas.IntegrationListReplySchema,
    minimal: {
      data: {
        integrations: [{
          id: "i",
          name: "n",
          state: "active",
          createdAt: "c",
          ceilingDigest: "d",
        }],
      },
    },
    render: (r: { data: { integrations: never[] } }) => {
      renderIntegrationList(r.data as never, "log");
      renderIntegration(r.data.integrations[0], "log");
    },
  },
  "access reload": {
    schema: schemas.AccessReloadReplySchema,
    minimal: { success: true, grantCount: 1, groupCount: 1 },
    render: (r: never) => createAccessReloadRenderer("log").render(r),
  },
  "access token mint": {
    schema: schemas.AccessTokenMintReplySchema,
    minimal: {
      data: {
        name: "n",
        principalId: "p",
        expiresAt: "e",
        vaultRef: { vaultName: "v", secretKey: "k" },
      },
    },
    render: (r: { data: never }) => renderServerTokenCreate(r.data, "log"),
  },
  "access token rotate": {
    schema: schemas.AccessTokenRotateReplySchema,
    minimal: {
      data: {
        name: "n",
        principalId: "p",
        expiresAt: "e",
        vaultRef: { vaultName: "v", secretKey: "k" },
      },
    },
    render: (r: { data: never }) => renderServerTokenRotate(r.data, "log"),
  },
  "access token list": {
    schema: schemas.AccessTokenListReplySchema,
    minimal: {
      data: {
        tokens: [{
          name: "n",
          effectiveState: "active",
          principalId: "p",
          expiresAt: "e",
        }],
      },
    },
    render: (r: { data: never }) => renderServerTokenList(r.data, "log"),
  },
  "access token reveal": {
    schema: schemas.AccessTokenRevealReplySchema,
    minimal: { data: { name: "n", token: "t" } },
    render: (r: { data: never }) => renderServerTokenReveal(r.data, "log"),
  },
  "access token revoke": {
    schema: schemas.AccessTokenRevokeReplySchema,
    minimal: { data: { name: "n" } },
    render: (r: { data: never }) => renderServerTokenRevoke(r.data, "log"),
  },
  "app list": {
    schema: schemas.AppListReplySchema,
    minimal: {
      data: {
        apps: [{
          name: "n",
          title: "t",
          state: "pending",
          origin: "local",
          capabilities: ["c"],
          run: ["r"],
          methods: [{ type: "t", methods: ["m"] }],
        }],
        problems: [{ message: "m" }],
      },
    },
    render: (r: { data: { apps: never[] } }) => {
      renderAppList("log", r.data as never);
      appApprovePrompt(r.data.apps[0]);
    },
  },
  "app approve": {
    schema: schemas.AppApproveReplySchema,
    minimal: {
      data: {
        name: "n",
        capabilities: ["c"],
        run: ["r"],
        methods: [{ type: "t", methods: ["m"] }],
      },
    },
    render: (r: { data: never }) => renderAppApprove("log", r.data),
  },
  "app revoke": {
    schema: schemas.AppRevokeReplySchema,
    minimal: { data: { name: "n" } },
    render: (r: { data: never }) => renderAppRevoke("log", r.data),
  },
  "audit report": {
    schema: schemas.AuditReportReplySchema,
    minimal: {
      name: "n",
      description: "d",
      from: "f",
      to: "t",
      generatedAt: "g",
      markdown: "m",
    },
    render: (r: never) => renderAuditReport(r, "log"),
  },
  "audit rotate-key": {
    schema: schemas.AuditRotateKeyReplySchema,
    minimal: { previousVersion: 1, newVersion: 2 },
    render: (r: never) => renderAuditRotateKey(r, "log"),
  },
  "audit verify": {
    schema: schemas.AuditVerifyReplySchema,
    minimal: { valid: false, eventsChecked: 1 },
    render: (r: never) => renderAuditVerify(r, "log"),
  },
  "worker prune --dry-run": {
    schema: schemas.WorkerPrunePreviewReplySchema,
    minimal: { data: { prunable: [{ name: "n", tokenName: "t" }] } },
    render: (r: { data: { prunable: never } }) =>
      renderWorkerPrunePreview(r.data.prunable, true, "log"),
  },
  "worker prune": {
    schema: schemas.WorkerPruneReplySchema,
    minimal: {
      data: {
        workersDeleted: 1,
        workersFailed: 1,
        bindingsPruned: 1,
        tokensCleaned: 1,
      },
    },
    render: (r: { data: never }) => renderWorkerPruneResult(r.data, "log"),
  },
  "worker queue": {
    schema: schemas.WorkerQueueListReplySchema,
    minimal: {
      data: {
        items: [{
          requirement: "r",
          modelType: "t",
          methodName: "m",
          queuedAt: "q",
          ageMs: 1,
        }],
      },
    },
    render: (r: { data: never }) => renderWorkerQueue(r.data, "log"),
  },
  "worker token create": {
    schema: schemas.WorkerTokenCreateReplySchema,
    minimal: {
      data: {
        name: "n",
        token: "t",
        expiresAt: "e",
        vaultRef: { vaultName: "v", secretKey: "k" },
      },
    },
    render: (r: { data: { labels: never } }) => {
      renderWorkerTokenCreate(r.data as never, "log");
      assertServeBoundLabels("n", "ws://s", {}, r.data.labels);
    },
  },
  "worker token list": {
    schema: schemas.WorkerTokenListReplySchema,
    minimal: {
      data: {
        tokens: [{
          name: "n",
          effectiveState: "unused",
          expiresAt: "e",
          maxEnrollments: 1,
          bindingCount: 1,
          bindings: [{}],
        }],
      },
    },
    render: (r: { data: never }) => renderWorkerTokenList(r.data, "log"),
  },
  "worker token reveal": {
    schema: schemas.WorkerTokenRevealReplySchema,
    minimal: { data: { name: "n", token: "t", expiresAt: "e" } },
    render: (r: { data: never }) => renderWorkerTokenReveal(r.data, "log"),
  },
  "worker token revoke": {
    schema: schemas.WorkerTokenRevokeReplySchema,
    minimal: { data: { name: "n" } },
    render: (r: { data: never }) => renderWorkerTokenRevoke(r.data, "log"),
  },
  "worker token rotate": {
    schema: schemas.WorkerTokenRotateReplySchema,
    minimal: {
      data: {
        name: "n",
        token: "t",
        expiresAt: "2026-01-01T00:00:00Z",
        predecessorExpiresAt: "2026-01-01T00:00:00Z",
        rotated: [{ worker: "w" }],
        notRotated: [{ worker: "w", reason: "r" }],
      },
    },
    render: (r: { data: never }) => renderWorkerTokenRotate(r.data, "log"),
  },

  "data delete": {
    schema: schemas.DataDeleteReplySchema,
    minimal: {
      data: {
        modelName: "m",
        modelType: "t",
        dataName: "d",
        versionsDeleted: 1,
      },
    },
    render: (r: { data: never }) =>
      done(createDataDeleteRenderer("log"), r.data),
  },
  "data rename": {
    schema: schemas.DataRenameReplySchema,
    minimal: {
      data: {
        oldName: "o",
        newName: "n",
        modelName: "m",
        modelType: "t",
        copiedVersion: 1,
        newVersion: 1,
        warning: "w",
      },
    },
    render: (r: { data: never }) =>
      done(createDataRenameRenderer("log"), r.data),
  },
  "data gc": {
    schema: schemas.DataGcReplySchema,
    minimal: {
      data: {
        dataEntriesExpired: 1,
        versionsDeleted: 1,
        bytesReclaimed: 1,
        walPagesTotal: 2,
        walPagesCheckpointed: 1,
      },
    },
    render: (r: { data: never }) => done(createDataGcRenderer("log"), r.data),
  },
  "data prune": {
    schema: schemas.DataPruneReplySchema,
    minimal: {
      data: {
        modelsReclaimed: 1,
        dataEntriesReclaimed: 1,
        versionsDeleted: 1,
        bytesReclaimed: 1,
        walPagesTotal: 2,
        walPagesCheckpointed: 1,
      },
    },
    render: (r: { data: never }) =>
      done(createDataPruneRenderer("log"), r.data),
  },
  "data search": {
    schema: schemas.DataSearchReplySchema,
    minimal: {
      data: {
        results: [{
          name: "n",
          version: 1,
          modelName: "m",
          modelType: "t",
          contentType: "c",
          size: 1,
          lifetime: "l",
          type: "t",
          ownerType: "o",
          ownerRef: "r",
          tags: {},
          createdAt: "2026-01-01T00:00:00Z",
        }],
      },
    },
    render: (r: { data: never }) =>
      done(createDataSearchRenderer("log", undefined, list), r.data),
  },
  "data versions": {
    schema: schemas.DataVersionsReplySchema,
    minimal: {
      data: {
        dataName: "d",
        modelName: "m",
        modelType: "t",
        versions: [{ version: 1, createdAt: "c", isLatest: true }],
        total: 1,
      },
    },
    render: (r: { data: never }) =>
      done(createDataVersionsRenderer("log"), r.data),
  },
  "data get": {
    schema: schemas.DataGetReplySchema,
    minimal: {
      data: {
        name: "n",
        version: 1,
        modelName: "m",
        modelType: "t",
        contentType: "c",
        lifetime: "l",
        garbageCollection: 1,
        tags: {},
        ownerDefinition: { ownerType: "o", ownerRef: "r" },
        createdAt: "c",
        contentPath: "p",
      },
    },
    render: (r: { data: never }) =>
      renderDataGet(r.data, "log", { commandTarget: " --server s" }),
  },
  "data get in parts": {
    schema: schemas.DataGetReplySchema,
    minimal: {
      data: {
        name: "n",
        version: 1,
        modelName: "m",
        modelType: "t",
        contentType: "c",
        lifetime: "l",
        garbageCollection: "g",
        tags: {},
        ownerDefinition: { ownerType: "o", ownerRef: "r" },
        createdAt: "c",
        contentPath: "p",
      },
      contentParts: 1,
      contentLength: 1,
    },
    render: (r: { data: never }) =>
      renderDataGet(r.data, "log", { commandTarget: " --server s" }),
  },
  // a summary of parts without partItems is a whole reply, so only the whole form is a case
  "data query": {
    schema: schemas.DataQueryReplySchema,
    minimal: {
      data: {
        results: [{
          name: "n",
          modelName: "m",
          specName: "s",
          dataType: "d",
          version: 1,
          size: 1,
        }],
        total: 1,
      },
    },
    render: (r: { data: never }) =>
      createDataQueryRenderer("log", false, {
        sink: (bytes) => Promise.resolve(bytes.length),
      }).handlers().completed({ kind: "completed", data: r.data }),
  },
  "model output data": {
    schema: schemas.ModelOutputDataReplySchema,
    minimal: { data: {} },
    render: (r: { data: never }) =>
      done(
        createModelOutputDataRenderer("log", {
          sink: (bytes) => Promise.resolve(bytes.length),
          isTerminal: () => true,
        }),
        r.data,
      ),
  },
  "model output data in parts": {
    schema: schemas.ModelOutputDataReplySchema,
    minimal: { data: {}, dataParts: 1, dataLength: 1 },
    render: (r: { data: never }) =>
      done(
        createModelOutputDataRenderer("log", {
          sink: (bytes) => Promise.resolve(bytes.length),
          isTerminal: () => true,
        }),
        r.data,
      ),
  },
  "datastore claim": {
    schema: schemas.DatastoreClaimReplySchema,
    minimal: { data: { address: "a", claimedAt: "c", claimedAtCursor: 1 } },
    render: (r: { data: never }) =>
      done(createDatastoreClaimRenderer("log"), r.data),
  },
  "datastore release": {
    schema: schemas.DatastoreReleaseReplySchema,
    minimal: { data: {} },
    render: (r: { data: never }) =>
      done(createDatastoreReleaseRenderer("log"), r.data),
  },
  "datastore log": {
    schema: schemas.DatastoreLogReplySchema,
    minimal: {
      data: {
        source: "/srv/repo/.swamp",
        headCursor: 0,
        compactedThrough: 0,
        entries: [],
      },
    },
    render: (r: { data: never }) =>
      done(createDatastoreLogRenderer("log"), r.data),
  },
  "datastore history compact on v2": {
    schema: schemas.DatastoreHistoryCompactReplySchema,
    minimal: { data: { applies: false } },
    render: (r: { data: never }) =>
      done(createDatastoreHistoryCompactRenderer("log"), r.data),
  },
  "datastore history compact": {
    schema: schemas.DatastoreHistoryCompactReplySchema,
    minimal: {
      data: {
        applies: true,
        outcome: "timed_out",
        compacted: 1,
        batches: 1,
        released: 1,
        partitions: 1,
        compactedThrough: 1,
      },
    },
    render: (r: { data: never }) =>
      done(createDatastoreHistoryCompactRenderer("log"), r.data),
  },
  "datastore history compact not due": {
    schema: schemas.DatastoreHistoryCompactReplySchema,
    minimal: {
      data: {
        applies: true,
        outcome: "not_due",
        eligibleCommits: 1,
        minCommits: 2,
        retainCommits: 1,
      },
    },
    render: (r: { data: never }) =>
      done(createDatastoreHistoryCompactRenderer("log"), r.data),
  },
  "datastore namespaces": {
    schema: schemas.DatastoreNamespaceListReplySchema,
    minimal: { data: { namespaces: [{ namespace: "n" }] } },
    render: (r: { data: never }) =>
      done(createNamespaceListRenderer("log"), r.data),
  },

  "doctor secrets": {
    schema: schemas.DoctorSecretsReplySchema,
    minimal: {
      data: {
        scanned: 1,
        findings: [{
          definitionName: "d",
          type: "t",
          remediations: [{
            path: "p",
            vaultName: "v",
            vaultKey: "k",
            expression: "e",
          }],
        }],
        unresolved: [{ definitionName: "d", type: "t" }],
      },
    },
    render: (r: { data: never }) =>
      done(createDoctorSecretsRenderer("log"), r.data),
  },
  "doctor vaults": {
    schema: schemas.DoctorVaultsReplySchema,
    minimal: {
      data: {
        scanned: 1,
        findings: [{ definitionName: "d", type: "t" }],
        unresolved: [{ definitionName: "d", type: "t" }],
      },
    },
    render: (r: { data: never }) =>
      done(createDoctorVaultsRenderer("log"), r.data),
  },
  "doctor workflows": {
    schema: schemas.DoctorWorkflowsReplySchema,
    minimal: {
      data: {
        overallStatus: "fail",
        workflows: [{}],
        totalPassed: 0,
        totalFailed: 1,
      },
    },
    render: (r: { data: never }) =>
      createWorkflowDoctorRenderer("log").handlers().completed({
        kind: "completed",
        report: r.data,
      }),
  },
  "extension info": {
    schema: schemas.ExtensionInfoReplySchema,
    minimal: {
      data: {
        name: "n",
        description: "d",
        platforms: ["p"],
        labels: ["l"],
        contentTypes: ["c"],
        contentNames: ["c"],
        dependencies: ["d"],
        pullCount: 1,
        createdAt: "c",
        updatedAt: "u",
      },
    },
    render: (r: { data: never }) =>
      done(createExtensionInfoRenderer("log", true), r.data),
  },
  "extension install": {
    schema: schemas.ExtensionInstallReplySchema,
    minimal: {
      data: {
        entries: [{ name: "n", status: "failed" }],
        installed: 0,
        migrated: 0,
        upToDate: 0,
        failed: 1,
      },
    },
    render: (r: { data: never; serveReload: never }) => {
      done(createExtensionInstallRenderer("log"), r.data);
      renderServerExtensionChange(
        { serveReload: r.serveReload, reloadCommand: "c" },
        "log",
      );
    },
  },
  "extension outdated": {
    schema: schemas.ExtensionOutdatedReplySchema,
    minimal: {
      data: {
        extensions: [{
          name: "n",
          status: "update_available",
          installedVersion: "1",
        }],
      },
    },
    render: (r: { data: never }) =>
      done(createExtensionOutdatedRenderer("log"), r.data),
  },
  "extension pull": {
    schema: schemas.ExtensionPullReplySchema,
    minimal: {
      data: {
        name: "n",
        version: "v",
        integrityStatus: "verified",
        platforms: ["p"],
        binaries: ["b"],
        safetyWarnings: [{ file: "f", message: "m" }],
        missingSourceFiles: ["f"],
        dependencies: ["d"],
        extractedFiles: ["f"],
        skillFiles: ["s"],
        // a dependency's own list is left empty, or the reply never ends
        dependencyResults: [{
          name: "d",
          version: "v",
          integrityStatus: "unverified",
          platforms: ["p"],
          binaries: ["b"],
          safetyWarnings: [{ file: "f", message: "m" }],
          missingSourceFiles: ["f"],
          dependencies: ["d"],
          extractedFiles: ["f"],
          skillFiles: ["s"],
          dependencyResults: [],
        }],
      },
    },
    render: (r: { data: never; serveReload: never }) => {
      done(createExtensionPullRenderer("log"), r.data);
      renderServerExtensionChange(
        { serveReload: r.serveReload, reloadCommand: "c" },
        "log",
      );
    },
  },
  "extension rm": {
    schema: schemas.ExtensionRmReplySchema,
    minimal: {
      data: {
        name: "n",
        version: "v",
        filesDeleted: 1,
        filesSkipped: 1,
        dirsRemoved: 1,
      },
    },
    render: (r: { data: never; serveReload: never }) => {
      done(createExtensionRmRenderer("log"), r.data);
      renderServerExtensionChange(
        { serveReload: r.serveReload, reloadCommand: "c" },
        "log",
      );
    },
  },
  "extension search": {
    schema: schemas.ExtensionSearchReplySchema,
    minimal: {
      data: {
        results: [{
          name: "n",
          description: "d",
          platforms: ["p"],
          labels: ["l"],
          contentTypes: ["c"],
          createdAt: "c",
          updatedAt: "u",
        }],
      },
    },
    render: (r: { data: never }) =>
      done(createExtensionSearchRenderer("log", list), r.data),
  },
  "run gc": {
    schema: schemas.RunGcReplySchema,
    minimal: {
      data: {
        workflowRunsDeleted: 1,
        workflowRunBytesReclaimed: 1,
        outputsDeleted: 1,
        outputBytesReclaimed: 1,
        totalBytesReclaimed: 1,
      },
    },
    render: (r: { data: never }) =>
      done(createRunGcRenderer("log"), runGcDataFromServer(r.data)),
  },
  "serve hub": {
    schema: schemas.HubLinkReplySchema,
    minimal: {
      link: {
        state: "joined",
        hubUrl: null,
        configuredHubUrl: "c",
        hubName: null,
        memberName: null,
        joinedAt: null,
        instances: [{
          instanceId: "i",
          result: null,
          lastAttemptAt: null,
          consecutiveFailures: 0,
          nextAttemptAt: null,
          stoppedAt: null,
        }],
      },
    },
    render: (r: never) => renderHubLink(r, "log"),
  },
  "member get": {
    schema: schemas.MemberGetReplySchema,
    minimal: {
      member: {
        name: "n",
        role: "member",
        status: "online",
        memberId: "m",
        joinedAt: "j",
        fingerprint: {
          swampVersion: "s",
          platform: "p",
          arch: "a",
          deploymentMode: "d",
          datastoreKind: "k",
          datastoreFormat: "f",
          authMode: "a",
        },
        instances: [{ instanceId: "i", swampVersion: "s", firstSeen: "f" }],
      },
    },
    render: (r: never) => renderMemberGet(r, "log"),
  },
  "member share list": {
    schema: schemas.ShareListReplySchema,
    minimal: {
      shares: [{
        member: "m",
        instanceId: "i",
        share: "s",
        digest: "d",
        updatedAt: "r",
        withdrawn: false,
      }],
    },
    render: (r: never) => renderShareList(r, "log"),
  },
  "member share get": {
    schema: schemas.ShareGetReplySchema,
    minimal: {
      record: {
        memberName: "m",
        instanceId: "i",
        share: "s",
        digest: "d",
        receivedAt: "r",
        withdrawn: true,
      },
      version: 1,
      versions: [1],
    },
    render: (r: never) => renderShareGet(r, "log"),
  },
  "member remove": {
    schema: schemas.MemberRemoveReplySchema,
    minimal: { member: { name: "n" } },
    render: (r: never) => renderMemberRemove(r, "log"),
  },
  "member token create": {
    schema: schemas.MemberTokenCreateReplySchema,
    minimal: {
      token: { memberName: "n", expiresAt: "e" },
      joinToken: "n.secret",
    },
    render: (r: never) => renderMemberTokenCreate(r, "log"),
  },
  "member token revoke": {
    schema: schemas.MemberTokenRevokeReplySchema,
    minimal: { token: { memberName: "n" } },
    render: (r: never) => renderMemberTokenRevoke(r, "log"),
  },
  "serve reload": {
    schema: schemas.ServeReloadReplySchema,
    minimal: { reloadedCount: 1, errors: ["e"] },
    render: (r: object) => {
      const renderer = createServeReloadRenderer("log");
      renderer.render(r as never);
      renderer.render({ ...r, success: true } as never);
    },
  },
  "workspace create": {
    schema: schemas.WorkspaceCreateReplySchema,
    minimal: { data: { name: "n", address: "a" } },
    render: (r: { data: never }) => renderWorkspaceCreate(r.data, "log", ""),
  },
  "workspace list": {
    schema: schemas.WorkspaceListReplySchema,
    minimal: {
      data: {
        workspaces: [{
          name: "n",
          address: "a",
          wanted: null,
          state: null,
          restarts: null,
        }],
      },
    },
    render: (r: { data: { workspaces: never } }) =>
      renderWorkspaceList(r.data.workspaces, "log", ""),
  },
  "workspace get": {
    schema: schemas.WorkspaceGetReplySchema,
    minimal: {
      data: {
        name: "n",
        address: "a",
        wanted: null,
        state: null,
        restarts: null,
        reason: "r",
      },
    },
    render: (r: { data: never }) => renderWorkspaceGet(r.data, "log"),
  },
  "workspace suspend, resume and rm": {
    schema: schemas.WorkspaceChangeReplySchema,
    minimal: { data: { name: "n" } },
    render: (r: { data: never }) => {
      for (const verb of ["suspend", "resume", "rm"] as const) {
        renderWorkspaceChange(verb, r.data, "log", "");
      }
    },
  },

  "model create": {
    schema: schemas.ModelCreateReplySchema,
    minimal: { data: { name: "n", type: "t", path: "p" } },
    render: (r: { data: never }) =>
      done(createModelCreateRenderer("log"), r.data),
  },
  "model delete": {
    schema: schemas.ModelDeleteReplySchema,
    minimal: { data: { name: "n", type: "t" } },
    render: (r: { data: never }) =>
      done(createModelDeleteRenderer("log"), r.data),
  },
  "model edit": {
    schema: schemas.ModelEditReplySchema,
    minimal: {
      data: {
        path: "p",
        name: "n",
        type: "t",
        editType: "definition",
        status: "updated",
      },
    },
    render: (r: { data: never }) =>
      done(createModelEditRenderer("log"), r.data),
  },
  "model evaluate": {
    schema: schemas.ModelEvaluateReplySchema,
    minimal: { data: { name: "n", type: "t" } },
    render: (r: { data: never }) =>
      done(createModelEvaluateRenderer("log"), r.data),
  },
  "model evaluate of all": {
    schema: schemas.ModelEvaluateReplySchema,
    minimal: {
      data: { items: [{ name: "n", type: "t" }], total: 1, evaluated: 1 },
    },
    render: (r: { data: never }) =>
      done(createModelEvaluateRenderer("log"), r.data),
  },
  "model get": {
    schema: schemas.ModelGetReplySchema,
    minimal: {
      data: {
        id: "i",
        name: "n",
        type: "t",
        version: 1,
        tags: {},
        globalArguments: {},
      },
    },
    render: (r: { data: never }) => renderModelGet(r.data, "log"),
  },
  // read inline by datastore lock release, which cannot be handed a reply
  "model get for a lease release": {
    schema: schemas.ModelIdentityReplySchema,
    minimal: { data: { type: "t", id: "i" } },
    render: () => {},
  },
  "model method describe": {
    schema: schemas.ModelMethodDescribeReplySchema,
    minimal: {
      data: {
        modelName: "m",
        modelType: "t",
        version: "v",
        method: { name: "n", description: "d", arguments: {} },
      },
    },
    render: (r: { data: never }) =>
      done(createModelMethodDescribeRenderer("log"), r.data),
  },
  "model output get": {
    schema: schemas.ModelOutputGetReplySchema,
    minimal: { data: {} },
    render: (r: { data: never }) => renderModelOutputGet(r.data, "log"),
  },
  "model method history logs": {
    schema: schemas.ModelMethodHistoryLogsReplySchema,
    minimal: { data: { type: "log", log: { lines: ["l"] } } },
    render: (r: { data: never }) =>
      done(createModelMethodHistoryLogsRenderer("log"), r.data),
  },
  "model method history logs of a run without a log file": {
    schema: schemas.ModelMethodHistoryLogsReplySchema,
    minimal: { data: { type: "no_log_file", info: { outputId: "o" } } },
    render: (r: { data: never }) =>
      done(createModelMethodHistoryLogsRenderer("log"), r.data),
  },
  "model method history logs of an empty log": {
    schema: schemas.ModelMethodHistoryLogsReplySchema,
    minimal: { data: { type: "empty_log", info: { path: "p" } } },
    render: (r: { data: never }) =>
      done(createModelMethodHistoryLogsRenderer("log"), r.data),
  },
  "model output logs": {
    schema: schemas.ModelOutputLogsReplySchema,
    minimal: { data: { lines: ["l"] } },
    render: (r: { data: never }) =>
      done(createModelOutputLogsRenderer("log"), r.data),
  },
  "model search": {
    schema: schemas.ModelSearchReplySchema,
    minimal: { data: { results: [{ id: "i", name: "n", type: "t" }] } },
    render: (r: { data: never }) =>
      done(createModelSearchRenderer("log", {}, undefined, list), r.data),
  },
  "report describe": {
    schema: schemas.ReportDescribeReplySchema,
    minimal: {
      data: { name: "n", description: "d", scope: "s", labels: ["l"] },
    },
    render: (r: { data: never }) =>
      done(createReportDescribeRenderer("log"), r.data),
  },
  "report get": {
    schema: schemas.ReportGetReplySchema,
    minimal: {
      data: {
        reportName: "r",
        reportScope: "s",
        modelName: "m",
        modelType: "t",
        version: 1,
        createdAt: "c",
        markdown: "m",
      },
    },
    render: (r: { data: never }) =>
      done(createReportGetRenderer("log"), r.data),
  },
  "report search": {
    schema: schemas.ReportSearchReplySchema,
    minimal: {
      data: {
        reports: [{
          reportName: "r",
          reportScope: "s",
          modelName: "m",
          modelType: "t",
          version: 1,
          createdAt: "c",
        }],
      },
    },
    render: (r: { data: never }) =>
      done(createReportSearchRenderer("log", "", undefined, list), r.data),
  },
  "report type search": {
    schema: schemas.ReportTypeSearchReplySchema,
    minimal: {
      data: {
        results: [{ type: "t", name: "n", description: "d", scope: "s" }],
      },
    },
    render: (r: { data: never }) =>
      done(createReportTypeSearchRenderer("log", list), r.data),
  },
  "type describe": {
    schema: schemas.TypeDescribeReplySchema,
    minimal: {
      data: {
        type: { raw: "r", normalized: "n" },
        version: "v",
        methods: [{ name: "n", description: "d", arguments: {} }],
      },
    },
    render: (r: { data: never }) =>
      done(createTypeDescribeRenderer("log"), r.data),
  },
  "type describe in compact json": {
    schema: schemas.TypeDescribeReplySchema,
    minimal: {
      data: {
        type: { raw: "r", normalized: "n" },
        version: "v",
        methods: [{ name: "n", description: "d", arguments: {} }],
      },
    },
    render: (r: { data: never }) =>
      done(createTypeDescribeRenderer("json", true), r.data),
  },
  "type search": {
    schema: schemas.TypeSearchReplySchema,
    minimal: { data: { results: [{ raw: "r", normalized: "n" }] } },
    render: (r: { data: never }) =>
      done(createTypeSearchRenderer("log", undefined, list), r.data),
  },

  "vault annotate": {
    schema: schemas.VaultAnnotateReplySchema,
    minimal: {
      data: { vaultName: "v", secretKey: "k", fieldsUpdated: ["url"] },
    },
    render: (r: { data: never }) =>
      done(createVaultAnnotateRenderer("log"), r.data),
  },
  "vault audit-trail": {
    schema: schemas.VaultAuditTrailReplySchema,
    minimal: {
      data: {
        entries: [{
          timestamp: "t",
          vaultName: "v",
          vaultType: "t",
          secretKey: "k",
          callerContext: "c",
        }],
        returnedCount: 1,
      },
    },
    render: (r: { data: never }) =>
      done(createVaultAuditTrailRenderer("log"), r.data),
  },
  "vault create": {
    schema: schemas.VaultCreateReplySchema,
    minimal: { data: { name: "n", typeName: "t" } },
    render: (r: { data: never }) =>
      done(createVaultCreateRenderer("log"), r.data),
  },
  "vault delete": {
    schema: schemas.VaultDeleteReplySchema,
    minimal: { data: { vaultName: "v", secretKey: "k" } },
    render: (r: { data: never }) =>
      done(createVaultDeleteRenderer("log"), r.data),
  },
  "vault describe": {
    schema: schemas.VaultDescribeReplySchema,
    minimal: { data: {} },
    render: (r: { data: never }) =>
      done(createVaultDescribeRenderer("log"), r.data),
  },
  "vault get": {
    schema: schemas.VaultGetReplySchema,
    minimal: { data: {} },
    render: (r: { data: never }) => done(createVaultGetRenderer("log"), r.data),
  },
  "vault edit": {
    schema: schemas.VaultEditReplySchema,
    minimal: { data: { status: "updated", name: "n", type: "t", path: "p" } },
    render: (r: { data: never }) =>
      done(createVaultEditRenderer("log"), r.data),
  },
  // a local edit's save to serve renders nothing from the reply
  "vault edit save": {
    schema: schemas.VaultEditSaveReplySchema,
    minimal: { data: {} },
    render: () => {},
  },
  "vault inspect": {
    schema: schemas.VaultInspectReplySchema,
    minimal: {
      data: { vaultName: "v", secretKey: "k", sizeBytes: 1, sizeChars: 1 },
    },
    render: (r: { data: never }) =>
      done(createVaultInspectRenderer("log"), r.data),
  },
  "vault list-keys": {
    schema: schemas.VaultListKeysReplySchema,
    minimal: {
      data: { vaultName: "v", vaultType: "t", count: 1, secretKeys: ["k"] },
    },
    render: (r: { data: never }) =>
      done(createVaultListKeysRenderer("log"), r.data),
  },
  "vault migrate": {
    schema: schemas.VaultMigrateReplySchema,
    minimal: {
      data: {
        vaultName: "v",
        previousType: "p",
        newType: "n",
        secretsMigrated: 1,
      },
    },
    render: (r: { data: never }) =>
      done(createVaultMigrateRenderer("log"), r.data),
  },
  "vault put": {
    schema: schemas.VaultPutReplySchema,
    minimal: { data: { vaultName: "v", secretKey: "k" } },
    render: (r: { data: never }) => done(createVaultPutRenderer("log"), r.data),
  },
  "vault read-secret": {
    schema: schemas.VaultReadSecretReplySchema,
    minimal: { data: { value: "s" } },
    render: (r: { data: never }) =>
      done(createVaultReadSecretRenderer("log", () => true), r.data),
  },
  "vault search": {
    schema: schemas.VaultSearchReplySchema,
    minimal: { data: { results: [{ id: "i", name: "n", type: "t" }] } },
    render: (r: { data: never }) =>
      done(createVaultSearchRenderer("log", undefined, list), r.data),
  },
  "vault type search": {
    schema: schemas.VaultTypeSearchReplySchema,
    minimal: {
      data: { results: [{ type: "t", name: "n", description: "d" }] },
    },
    render: (r: { data: never }) =>
      done(createVaultTypeSearchRenderer("log", list), r.data),
  },

  // the lists are optional, so this case requires them to probe their items
  "workflow approvals": {
    schema: schemas.WorkflowApprovalsReplySchema.refine((r) =>
      r.data.approvals != null && r.data.expired != null
    ),
    minimal: {
      data: {
        approvals: [{
          workflowName: "w",
          runId: "r",
          stepName: "s",
          inputs: {},
        }],
        expired: [{
          workflowName: "w",
          runId: "r",
          stepName: "s",
          suspendedAt: "t",
          timeoutSeconds: 1,
          expiredAt: "t",
        }],
      },
    },
    render: (r: { data: { approvals: never; expired: never } }) =>
      renderApprovals(
        createContext({}, ["workflow"], () => undefined),
        r.data.approvals,
        r.data.expired,
      ),
  },
  "workflow approve": {
    schema: schemas.WorkflowApproveReplySchema,
    minimal: { data: { runId: "r", workflowName: "w", stepName: "s" } },
    render: (r: { data: never }) =>
      renderApproveResult(
        createContext({}, ["workflow"], () => undefined),
        r.data,
        { serveResuming: false },
        { resuming: false },
      ),
  },
  // the lists are optional, so this case requires them to probe their items
  "workflow reject": {
    schema: schemas.WorkflowRejectReplySchema.refine((r) =>
      r.data.detachedNestedRuns != null &&
      r.data.cancelledNestedRuns != null &&
      r.data.stopRequestedNestedRuns != null
    ),
    minimal: {
      data: {
        workflowName: "w",
        stepName: "s",
        detachedNestedRuns: [{ runId: "r", workflowName: "w" }],
        cancelledNestedRuns: [{ runId: "r", workflowName: "w" }],
        stopRequestedNestedRuns: [{ runId: "r", workflowName: "w" }],
      },
    },
    render: (r: { data: never }) =>
      renderRejectResult(
        createContext({}, ["workflow"], () => undefined),
        r.data,
        {},
      ),
  },
  // jobs and their steps are optional, so this case requires them to probe them
  "workflow create": {
    schema: schemas.WorkflowCreateReplySchema.refine((r) =>
      r.data.jobs?.[0]?.steps != null
    ),
    minimal: {
      data: {
        name: "n",
        path: "p",
        jobs: [{
          name: "j",
          description: "d",
          steps: [{ name: "s", taskType: "t", description: "d" }],
        }],
      },
    },
    render: (r: { data: never }) =>
      done(createWorkflowCreateRenderer("log"), r.data),
  },
  "workflow delete": {
    schema: schemas.WorkflowDeleteReplySchema,
    minimal: { data: { name: "n" } },
    render: (r: { data: never }) =>
      done(createWorkflowDeleteRenderer("log"), r.data),
  },
  "workflow edit": {
    schema: schemas.WorkflowEditReplySchema,
    minimal: { data: { name: "n", path: "p" } },
    render: (r: { data: never }) =>
      done(createWorkflowEditRenderer("log"), r.data),
  },
  "workflow evaluate": {
    schema: schemas.WorkflowEvaluateReplySchema,
    minimal: { data: { name: "n" } },
    render: (r: { data: never }) =>
      done(createWorkflowEvaluateRenderer("log"), r.data),
  },
  "workflow evaluate of every workflow": {
    schema: schemas.WorkflowEvaluateReplySchema,
    minimal: { data: { items: [{ name: "n" }], total: 1, evaluated: 1 } },
    render: (r: { data: never }) =>
      done(createWorkflowEvaluateRenderer("log"), r.data),
  },
  "workflow get": {
    schema: schemas.WorkflowGetReplySchema,
    minimal: {
      data: {
        name: "n",
        jobs: [{
          name: "j",
          dependsOn: [{ job: "d" }],
          steps: [{
            name: "s",
            dependsOn: [{ step: "t" }],
            task: { type: "model_method" },
          }],
        }],
      },
    },
    render: (r: { data: never }) =>
      done(createWorkflowGetRenderer("log", { graph: true }), r.data),
  },
  "workflow history logs": {
    schema: schemas.WorkflowHistoryLogsReplySchema,
    minimal: { data: { type: "log", log: { lines: ["l"] } } },
    render: (r: { data: never }) =>
      done(createWorkflowHistoryLogsRenderer("log"), r.data),
  },
  "workflow history logs of a run without a log": {
    schema: schemas.WorkflowHistoryLogsReplySchema,
    minimal: { data: { type: "no_log_file", info: { runId: "r" } } },
    render: (r: { data: never }) =>
      done(createWorkflowHistoryLogsRenderer("log"), r.data),
  },
  "workflow history logs of an empty log": {
    schema: schemas.WorkflowHistoryLogsReplySchema,
    minimal: { data: { type: "empty_log", info: { path: "p" } } },
    render: (r: { data: never }) =>
      done(createWorkflowHistoryLogsRenderer("log"), r.data),
  },
  "workflow schedule pause": {
    schema: schemas.WorkflowSchedulePauseReplySchema,
    minimal: {
      data: { workflowName: "w", schedule: "* * * * *", pausedBy: "p" },
    },
    render: (r: { data: never }) => renderWorkflowSchedulePause("log", r.data),
  },
  "workflow schedule resume": {
    schema: schemas.WorkflowScheduleResumeReplySchema,
    minimal: { data: { workflowName: "w" } },
    render: (r: { data: never }) => renderWorkflowScheduleResume("log", r.data),
  },
  "workflow schema": {
    schema: schemas.WorkflowSchemaReplySchema,
    minimal: { data: {} },
    render: (r: { data: never }) =>
      done(createWorkflowSchemaRenderer("log"), r.data),
  },
  "workflow search": {
    schema: schemas.WorkflowSearchReplySchema,
    minimal: { data: { results: [{ id: "i", name: "n", jobCount: 1 }] } },
    render: (r: { data: never }) =>
      done(createWorkflowSearchRenderer("log", undefined, list), r.data),
  },
  // each kind of signal reply is optional, so each case requires its own
  "workflow signal delivered": {
    schema: schemas.WorkflowSignalReplySchema.refine((r) =>
      r.data !== undefined
    ),
    minimal: {
      data: { waitId: "w", signal: { id: "i", receivedAt: "t" } },
    },
    render: (r: { data: never }) =>
      renderRemoteSignalResult(
        createContext({}, ["workflow"], () => undefined),
        r.data,
        "",
      ),
  },
  "workflow signal held": {
    schema: schemas.WorkflowSignalReplySchema.refine((r) =>
      r.pending !== undefined
    ),
    minimal: {
      pending: { signal: { id: "i", receivedAt: "t" }, heldUntil: "h" },
    },
    render: (r: { pending: never }) =>
      renderPendingSignalResult(
        createContext({}, ["workflow"], () => undefined),
        r.pending,
      ),
  },
  "workflow signal accepted": {
    schema: schemas.WorkflowSignalReplySchema.refine((r) =>
      r.accepted !== undefined
    ),
    minimal: { accepted: { signal: { id: "i", receivedAt: "t" } } },
    render: (r: { accepted: never }) =>
      renderAcceptedSignalResult(
        createContext({}, ["workflow"], () => undefined),
        r.accepted,
      ),
  },
  "workflow trigger get": {
    schema: schemas.WorkflowTriggerGetReplySchema,
    minimal: { data: { workflowName: "w", effective: { inputs: {} } } },
    render: (r: { data: never }) => renderWorkflowTriggerGet("log", r.data),
  },
  // builtIn is optional, so this case requires it to probe its fields
  "workflow trigger get with a built-in trigger": {
    schema: schemas.WorkflowTriggerGetReplySchema.refine((r) =>
      r.data.builtIn != null
    ),
    minimal: {
      data: {
        workflowName: "w",
        builtIn: { inputs: {} },
        effective: { inputs: {} },
      },
    },
    render: (r: { data: never }) => renderWorkflowTriggerGet("log", r.data),
  },
  "workflow trigger set": {
    schema: schemas.WorkflowTriggerSetReplySchema,
    minimal: { data: { workflowName: "w", entry: {} } },
    render: (r: { data: never }) => renderWorkflowTriggerSet("log", r.data),
  },
  // the command prints the workflow name it was given, never the reply
  "workflow trigger remove": {
    schema: schemas.WorkflowTriggerRemoveReplySchema,
    minimal: { data: {} },
    render: () => {},
  },
  "workflow validate": {
    schema: schemas.WorkflowValidateReplySchema,
    minimal: {
      data: {
        workflowName: "w",
        validations: [{ name: "v", passed: false }],
        passed: false,
      },
    },
    render: (r: { data: never }) =>
      done(createWorkflowValidateRenderer("log"), r.data),
  },
  "workflow validate of every workflow": {
    schema: schemas.WorkflowValidateReplySchema,
    minimal: {
      data: {
        workflows: [{
          workflowName: "w",
          validations: [{ name: "v", passed: false }],
          passed: false,
        }],
        totalPassed: 0,
        passed: false,
      },
    },
    render: (r: { data: never }) =>
      done(createWorkflowValidateRenderer("log"), r.data),
  },
  // the lists are optional, so this case requires them to probe their items
  "workflow waits": {
    schema: schemas.WorkflowWaitsReplySchema.refine((r) =>
      r.data.waits != null && r.data.unreadableWaits != null &&
      r.data.pending !== undefined
    ),
    minimal: {
      data: {
        waits: [{
          waitId: "w",
          workflowName: "w",
          runId: "r",
          stepName: "s",
          deadline: "d",
          nextCommand: "c",
        }],
        unreadableWaits: [{
          workflowName: "w",
          runId: "r",
          stepName: "s",
          nextCommand: "c",
        }],
        pending: [{
          workflowName: "w",
          key: "k",
          receiptId: "r",
          receivedAt: "t",
          heldUntil: "h",
          submittedBy: "s",
        }],
      },
    },
    render: async (r: never) =>
      renderWaits(
        createContext({}, ["workflow"], () => undefined),
        await listServerWaits(() => Promise.resolve(r), {
          includePending: true,
        }),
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

Deno.test("reply schemas: audit log reads truncated when it is a flag, and a reply without it from an older serve", () => {
  const schema = schemas.AuditQueryReplySchema;
  assert(schema.safeParse({ events: [] }).success);
  assert(schema.safeParse({ events: [], truncated: true }).success);
  assert(!schema.safeParse({ events: [], truncated: "yes" }).success);
});

Deno.test("reply schemas: capabilities sent as a string are refused, so includes cannot match a substring", () => {
  const schema = schemas.ServerVersionReplySchema;
  assert(
    schema.safeParse({ version: "1", capabilities: ["literal-inputs"] })
      .success,
  );
  assert(
    !schema.safeParse({ version: "1", capabilities: "literal-inputs" }).success,
  );
});

Deno.test("reply schemas: an app list keeps both platform notes, which the schema would otherwise strip", () => {
  const parsed = schemas.AppListReplySchema.parse({
    data: {
      apps: [{
        name: "n",
        title: "t",
        state: "enabled",
        origin: "local",
        capabilities: ["federation:read"],
        run: [],
        methods: [],
        platformProblem: "p",
        declaredPlatformProblem: "d",
      }],
      problems: [],
    },
  });
  assertEquals(parsed.data.apps[0].platformProblem, "p");
  assertEquals(parsed.data.apps[0].declaredPlatformProblem, "d");
});

Deno.test("reply schemas: a share get keeps its data name and update time, and parses an older serve's reply without them", () => {
  const record = {
    memberName: "m",
    instanceId: "i",
    share: "s",
    digest: "d",
    receivedAt: "r",
    withdrawn: true,
  };
  const parsed = schemas.ShareGetReplySchema.parse({
    record,
    version: 1,
    versions: [1],
    dataName: "share-x",
    updatedAt: "2026-12-18T13:00:00.000Z",
  });
  assertEquals(parsed.dataName, "share-x");
  assertEquals(parsed.updatedAt, "2026-12-18T13:00:00.000Z");
  const older = schemas.ShareGetReplySchema.parse({
    record,
    version: 1,
    versions: [1],
  });
  assertEquals("updatedAt" in older, false);
});

Deno.test("serveSectionOf: a reply that cannot be read leaves the serve section out, not reported as an unreachable serve", async () => {
  const error = new MalformedServerReplyError(
    "http://localhost:1",
    "datastore.status",
    {
      code: "custom",
      message: "expected array",
      path: ["data", "explicitLeases"],
      input: 1,
    },
  );
  assertEquals(await serveSectionOf(() => Promise.reject(error)), {
    kind: "absent",
    reason: "serve sent a reply this client cannot read",
  });
});

Deno.test("reply schema of datastore log: a full page parses, and a page past the limit or keys past the cap are refused", () => {
  const entry = (cursor: number, keys: number) => ({
    cursor,
    at: "2026-12-18T00:00:00.000Z",
    principal: "user:alice",
    host: "serve-1",
    namespace: "",
    kind: "model",
    effect: "runtime",
    subject: "aws/ec2 0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a01",
    ops: 40,
    keys: Array.from({ length: keys }, (_, k) => `data/aws/ec2/x/${k}/raw`),
    keysTruncated: true,
  });
  const page = (entries: number, keys = 20) => ({
    data: {
      source: "/srv/repo/.swamp",
      since: 0,
      headCursor: 2000,
      compactedThrough: 0,
      entries: Array.from({ length: entries }, (_, i) => entry(i + 1, keys)),
      nextCursor: entries,
    },
  });
  assert(schemas.DatastoreLogReplySchema.safeParse(page(1000)).success);
  assert(!schemas.DatastoreLogReplySchema.safeParse(page(1001)).success);
  assert(!schemas.DatastoreLogReplySchema.safeParse(page(1, 21)).success);
});

Deno.test("reply schema of workflow waits: a scope is text wherever it is listed", () => {
  const reply = (scope: unknown) => ({
    data: {
      waits: [{
        waitId: "w",
        workflowName: "w",
        runId: "r",
        stepName: "s",
        deadline: "d",
        nextCommand: "c",
        key: "k",
        scope,
      }],
      unreadableWaits: [],
      pending: [{
        workflowName: "w",
        key: "k",
        scope,
        receiptId: "r",
        receivedAt: "t",
        heldUntil: "h",
        submittedBy: "s",
      }],
    },
  });
  const schema = schemas.WorkflowWaitsReplySchema;
  const parsed = schema.parse(reply("CHG-1"));
  assertEquals(parsed.data.waits?.[0].scope, "CHG-1");
  assertEquals(parsed.data.pending?.[0].scope, "CHG-1");
  assertEquals(schema.safeParse(reply({ a: 1 })).success, false);
});

Deno.test("reply schema of worker list: takes a serve that sends no event sources, and refuses any that are not names", () => {
  const reply = (extra: Record<string, unknown>) => ({
    data: {
      workers: [{
        name: "n",
        status: "s",
        labels: {},
        platform: "p",
        arch: "a",
        lastSeenAt: "l",
        capacity: 1,
        activeDispatchIds: [],
        ...extra,
      }],
    },
  });
  const accepts = (extra: Record<string, unknown>) =>
    schemas.WorkerListReplySchema.safeParse(reply(extra)).success;
  assertEquals(accepts({}), true);
  assertEquals(accepts({ eventSources: ["orders"] }), true);
  assertEquals(accepts({ eventSources: "orders" }), false);
  assertEquals(accepts({ eventSources: [1] }), false);
});
