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

import { z } from "zod";
import type {
  AccessGrantListResponse,
  AccessGroupListIdpResponse,
  AccessGroupListResponse,
  AuditAlertsResponse,
  AuditQueryResponse,
  RunDoctorResponse,
  RunHistoryResponse,
  WorkerVerifyData,
  WorkspaceSignInResponse,
} from "./protocol.ts";
import type {
  DataListData,
  WorkflowDataListData,
} from "../libswamp/data/list.ts";
import type { DatastoreStatusData } from "../libswamp/datastores/status.ts";
import type { DatastoreSetupData } from "../libswamp/datastores/setup.ts";
import type { DoctorDatastoresData } from "../libswamp/datastores/doctor_datastores.ts";
import type { DoctorExtensionsReport } from "../libswamp/extensions/doctor.ts";
import type { ExtensionListData } from "../libswamp/extensions/list.ts";
import type { ExtensionUpdateResult } from "../domain/extensions/extension_update_service.ts";
import type { AuditTimelineData } from "../libswamp/audit/timeline.ts";
import type { WorkflowRunView } from "../libswamp/workflows/workflow_run_view.ts";
import type { WorkflowRunSearchData } from "../libswamp/workflows/run_search.ts";
import type { WorkflowHistorySearchData } from "../libswamp/workflows/history_search.ts";
import type {
  ModelValidateAllData,
  ModelValidateData,
} from "../libswamp/models/validate.ts";
import type { ModelOutputSearchData } from "../libswamp/models/output_search.ts";
import type { WorkerListData } from "../libswamp/worker/list.ts";
import type { SummariseData } from "../libswamp/summary/summarise.ts";
import type { JoinTokenView } from "../domain/serve/join_token.ts";
import type { ServeMemberRecord } from "../domain/serve/serve_member.ts";
import type { WorkflowScheduleListEntry } from "./protocol.ts";

import type {
  AccessCanIResponse,
  AccessCheckResponse,
  AccessReloadResponse,
  AuditReportResponse,
  AuditRotateKeyResponse,
  AuditVerifyResponse,
} from "./protocol.ts";
import type { AccessDecision } from "../domain/access/access_decision_service.ts";
import type { DelegationListData } from "../libswamp/access/delegation_list.ts";
import type { DelegationEndData } from "../libswamp/access/delegation_end.ts";
import type { IntegrationListData } from "../libswamp/access/integration_list.ts";
import type { ServerTokenCreateData } from "../libswamp/access/token_create.ts";
import type { ServerTokenListData } from "../libswamp/access/token_list.ts";
import type { ServerTokenRevealData } from "../libswamp/access/token_reveal.ts";
import type { ServerTokenRevokeData } from "../libswamp/access/token_revoke.ts";
import type { ServerTokenRotateData } from "../libswamp/access/token_rotate.ts";
import type {
  AppApproveData,
  AppListData,
  AppRevokeData,
} from "../libswamp/apps/apps.ts";
import type {
  PrunableWorker,
  WorkerPruneResult,
} from "../libswamp/worker/prune.ts";
import type { WorkerQueueListData } from "../libswamp/worker/queue_list.ts";
import type { WorkerTokenListData } from "../libswamp/worker/list.ts";
import type { WorkerTokenCreateData } from "../libswamp/worker/token_create.ts";
import type { WorkerTokenRevealData } from "../libswamp/worker/token_reveal.ts";
import type { WorkerTokenRevokeData } from "../libswamp/worker/token_revoke.ts";
import type { WorkerTokenRotateData } from "../libswamp/worker/token_rotate.ts";

import type { DataDeleteData } from "../libswamp/data/delete.ts";
import type { DataRenameData } from "../libswamp/data/rename.ts";
import type { DataGcData } from "../libswamp/data/gc.ts";
import type { DataPruneData } from "../libswamp/data/prune.ts";
import type { DataSearchData } from "../libswamp/data/search.ts";
import type { DataVersionsData } from "../libswamp/data/versions.ts";
import type { DataGetData } from "../libswamp/data/get.ts";
import type { DataQueryData } from "../libswamp/data/query.ts";
import type { ModelOutputDataData } from "../libswamp/models/output_data.ts";
import type { DatastoreClaimData } from "../libswamp/datastores/claim.ts";
import type { DatastoreReleaseData } from "../libswamp/datastores/release.ts";
import type { DatastoreHistoryCompactData } from "../libswamp/datastores/compact_history.ts";
import {
  DATASTORE_LOG_MAX_LIMIT,
  type DatastoreLogData,
} from "../libswamp/datastores/log.ts";
import { COMMIT_LOG_ENTRY_KEY_LIMIT } from "../domain/datastore_v3/commit_log_entry.ts";
import type { NamespaceListData } from "../libswamp/datastores/namespace_list.ts";

import type {
  ExtensionChangeServeReload,
  FederationLinkGetResponse,
  FederationMemberGetResponse,
  FederationMemberResponse,
  FederationShareGetResponse,
  FederationShareListResponse,
  FederationTokenCreateResponse,
  FederationTokenRevokeResponse,
  HostedWorkspaceSummaryData,
  ServeReloadResponse,
  WorkspaceChangeResponse,
  WorkspaceCreateResponse,
  WorkspaceGetResponse,
  WorkspaceListResponse,
} from "./protocol.ts";
import type { DoctorSecretsData } from "../libswamp/models/doctor_secrets.ts";
import type { DoctorVaultsData } from "../libswamp/models/doctor_vaults.ts";
import type { DoctorWorkflowsReport } from "../libswamp/workflows/doctor.ts";
import type { ExtensionInfoData } from "../libswamp/extensions/info.ts";
import type { ExtensionInstallData } from "../libswamp/extensions/install.ts";
import type { PullResult } from "../libswamp/extensions/pull.ts";
import type { ExtensionRmData } from "../libswamp/extensions/rm.ts";
import type { ExtensionSearchData } from "../libswamp/extensions/search.ts";
import type { RunGcData } from "../libswamp/data/run_gc.ts";
import type { ExtensionUpdateStatus } from "../domain/extensions/extension_update_service.ts";

import type { ModelCreateData } from "../libswamp/models/create.ts";
import type { ModelDeleteData } from "../libswamp/models/delete.ts";
import type { ModelLifecycleSetData } from "../libswamp/models/lifecycle_set.ts";
import type { ModelLifecycleHistoryData } from "../libswamp/models/lifecycle_history.ts";
import type { ModelEditData } from "../libswamp/models/edit.ts";
import type {
  ModelEvaluateAllData,
  ModelEvaluateItemData,
} from "../libswamp/models/evaluate.ts";
import type { ModelGetData } from "../libswamp/models/get.ts";
import type { ModelMethodDescribeData } from "../libswamp/models/method_describe.ts";
import type { ModelOutputGetData } from "../libswamp/models/output_get.ts";
import type { MethodHistoryLogsCompletedData } from "../libswamp/models/method_history_logs.ts";
import type { ModelOutputLogsData } from "../libswamp/models/output_logs.ts";
import type { ModelSearchData } from "../libswamp/models/search.ts";
import type {
  ReportDefinitionDetail,
  StoredReportDetail,
  StoredReportSummary,
} from "../libswamp/reports/report_views.ts";
import type { ReportTypeSearchData } from "../libswamp/reports/type_search.ts";
import type { TypeDescribeData } from "../libswamp/types/describe.ts";
import type { TypeSearchData } from "../libswamp/types/search.ts";

import type { VaultAnnotateData } from "../libswamp/vaults/annotate.ts";
import type { VaultAuditTrailData } from "../libswamp/vaults/audit_trail.ts";
import type { VaultCreateData } from "../libswamp/vaults/create.ts";
import type { VaultDeleteData } from "../libswamp/vaults/delete.ts";
import type { VaultDescribeData } from "../libswamp/vaults/describe.ts";
import type { VaultEditData } from "../libswamp/vaults/edit.ts";
import type { VaultGetData } from "../libswamp/vaults/get.ts";
import type { VaultInspectData } from "../libswamp/vaults/inspect.ts";
import type { VaultListKeysData } from "../libswamp/vaults/list_keys.ts";
import type { VaultMigrateData } from "../libswamp/vaults/migrate.ts";
import type { VaultPutData } from "../libswamp/vaults/put.ts";
import type { VaultReadSecretData } from "../libswamp/vaults/read_secret.ts";
import type { VaultSearchData } from "../libswamp/vaults/search.ts";
import type { VaultTypeSearchData } from "../libswamp/vaults/type_search.ts";

import type {
  WorkflowSchedulePauseResponse,
  WorkflowScheduleResumeResponse,
  WorkflowSignalResponse,
  WorkflowTriggerGetResponse,
  WorkflowTriggerRemoveResponse,
  WorkflowTriggerSetResponse,
} from "./protocol.ts";
import type { WorkflowApprovalsData } from "../libswamp/workflows/approvals.ts";
import type { WorkflowApproveData } from "../libswamp/workflows/approve.ts";
import type { WorkflowRecoverData } from "../libswamp/workflows/recover.ts";
import type { WorkflowRejectData } from "../libswamp/workflows/reject.ts";
import type { WorkflowCreateData } from "../libswamp/workflows/create.ts";
import type { WorkflowDeleteData } from "../libswamp/workflows/delete.ts";
import type { WorkflowEditData } from "../libswamp/workflows/edit.ts";
import type {
  WorkflowEvaluateAllData,
  WorkflowEvaluateItemData,
} from "../libswamp/workflows/evaluate.ts";
import type { WorkflowGetData } from "../libswamp/workflows/get.ts";
import type { WorkflowHistoryLogsCompletedData } from "../libswamp/workflows/history_logs.ts";
import type { WorkflowSchemaData } from "../libswamp/workflows/schema.ts";
import type { WorkflowSearchData } from "../libswamp/workflows/search.ts";
import type {
  WorkflowValidateAllData,
  WorkflowValidateData,
} from "../libswamp/workflows/validate.ts";
import type { WorkflowWaitsData } from "../libswamp/workflows/waits.ts";

type Mutable<T> = T extends readonly (infer U)[] ? Mutable<U>[]
  : T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> }
  : T;

// a field is required only when a command or renderer reads it, so an older serve passes
/** fails to compile when the schema's input type does not take a T */
function accepting<T>() {
  return <S extends z.ZodType>(
    schema: S & ([Mutable<T>] extends [z.input<S>] ? unknown : never),
  ): S => schema;
}

const dataOf = <S extends z.ZodType>(data: S) => z.object({ data });

const text = z.string();
const optText = z.string().nullish();
const num = z.number();
const optNum = z.number().nullish();
const flag = z.boolean().nullish();
const texts = z.array(z.string());
const textMap = z.record(z.string(), z.string());
const anyRecord = z.record(z.string(), z.unknown());

// formatted with toISOString, which throws on a date that does not parse
const date = z.string().refine((value) => !Number.isNaN(Date.parse(value)), {
  error: "expected a date",
});
const optDate = date.nullish();

const dataItem = z.object({
  name: text,
  version: num,
  contentType: text,
  createdAt: text,
  size: num.optional(),
});

export const DataListReplySchema = dataOf(
  accepting<DataListData | WorkflowDataListData>()(z.union([
    z.object({
      workflowId: text,
      workflowName: text,
      runId: text,
      groups: z.array(z.object({
        type: text,
        items: z.array(dataItem.extend({
          contentType: optText,
          createdAt: optText,
          modelName: text,
          jobName: text.optional(),
          stepName: text.optional(),
        })),
      })),
    }),
    z.object({
      modelName: text,
      modelType: text,
      namespace: optText,
      groups: z.array(z.object({ type: text, items: z.array(dataItem) })),
    }),
  ])),
);

// the runs of run history and run doctor become ActiveRuns
const run = z.object({
  id: text,
  runKind: text,
  modelType: optText,
  methodName: optText,
  workflowName: optText,
  pid: optNum,
  hostname: optText,
  status: text,
  startedAt: date,
  heartbeatAt: date,
  initiatedBy: optText,
  interruptReason: optText,
  autoContinuedFrom: optText,
});

const progress = z.object({
  runId: text,
  phaseElapsedMs: num,
  lastProgressAt: text,
  worker: optText,
  traceId: optText,
  resource: optText,
  holderRunId: optText,
});

const doctorRun = run.extend({
  progress: z.array(progress).optional(),
  progressScope: optText,
});

export const RunHistoryReplySchema = accepting<RunHistoryResponse>()(
  z.object({ runs: z.array(run) }),
);

export const RunDoctorReplySchema = accepting<RunDoctorResponse>()(z.object({
  totalTracked: optNum,
  reaped: num,
  orphanedWorkflowRuns: optNum,
  orphanedReaped: optNum,
  unreadableReaped: optNum,
  activeRuns: z.array(doctorRun).nullish(),
  staleRuns: z.array(doctorRun).nullish(),
  liveProgress: z.array(progress).nullish(),
  webhookAdmissions: z.array(z.object({
    receiptId: text,
    workflow: text,
    phase: text,
    phaseElapsedMs: num,
    lastProgressAt: text,
    traceId: optText,
    runId: optText,
    blockingRunIds: texts,
    unknownBlockers: optNum,
  })).nullish(),
  unreadableRuns: z.array(
    z.object({ runId: text, path: text, reason: text }),
  ).nullish(),
}));

const explicitLeases = z.array(
  z.object({ lockKey: text, holder: text, expiresAt: text }),
).optional();

const quarantine = z.array(z.object({
  txnId: text,
  partition: text,
  author: text,
  reason: text,
  state: text,
  acceptedBy: optText,
  acceptedAt: optText,
  discardedBy: optText,
  discardedAt: optText,
})).optional();

/** a checkout's own status reads only serve's leases and quarantine */
export const DatastoreServeSectionReplySchema = dataOf(
  accepting<DatastoreStatusData>()(z.object({ explicitLeases, quarantine })),
);

export const DatastoreStatusReplySchema = dataOf(
  accepting<DatastoreStatusData>()(z.object({
    type: text,
    path: optText,
    healthy: z.boolean(),
    message: text,
    latencyMs: num,
    directories: texts,
    exclude: texts.nullish(),
    format: num.optional(),
    commitLog: anyRecord.optional(),
    explicitLeases,
    quarantine,
    heldLeases: z.array(
      z.object({ lockKey: text, fence: num, expiresAt: text }),
    ).optional(),
    outbox: z.array(z.object({
      state: text,
      partition: text,
      txnId: text,
      savedAt: text,
      reason: text.optional(),
      next: text.optional(),
      writes: z.array(z.object({
        behavior: text,
        name: text.optional(),
        version: num,
      })).nullish(),
    })).optional(),
    serveSectionAbsent: text.optional(),
  })),
);

export const DatastoreSetupReplySchema = dataOf(
  accepting<DatastoreSetupData>()(z.object({
    type: text,
    path: optText,
    namespace: optText,
    filesCopied: num,
    bytesCopied: num,
    filesPulled: optNum,
    directoriesMigrated: texts,
    errors: texts,
    retryHint: optText,
    sourcePath: optText,
    destinationPath: optText,
    format: num.optional(),
  })),
);

const registry = z.object({ registry: text, status: z.enum(["pass", "fail"]) });

// memberCollisions and missingExtensions are absent from an older serve
export const DoctorExtensionsReplySchema = dataOf(
  accepting<DoctorExtensionsReport>()(z.object({
    overallStatus: z.enum(["pass", "fail"]),
    registries: z.object({
      model: registry,
      vault: registry,
      datastore: registry,
      report: registry,
      // absent from an older serve
      webhook: registry.optional(),
    }),
    loaderErrors: textMap.nullish(),
    orphanFiles: z.array(z.object({ extensionName: text, path: text })),
    missingExtensions: z.array(z.object({
      name: text,
      state: text,
      expectedPath: text,
      missingFiles: texts,
      missingFileCount: optNum,
      removeToReinstall: texts.optional(),
    })).nullish(),
    warnings: z.array(
      z.object({ sourcePath: text, category: text, message: text }),
    ),
    memberCollisions: z.array(z.object({
      type: text,
      name: text,
      winner: text.nullable(),
      losers: texts,
    })).nullish(),
    // absent from an older serve
    lifecycleRefusals: z.array(z.object({
      type: text,
      reason: text,
      attachers: texts,
    })).nullish(),
    // absent from an older serve
    keptBundles: z.array(z.object({
      sourcePath: text,
      registry: text,
      error: text,
    })).nullish(),
    rescanSkipped: z.object({ reason: text }).nullish(),
    recentTransitions: z.array(z.object({
      source: z.object({ canonicalPath: text }),
      fromState: optText,
      toState: text,
      reason: text,
      previousError: optText,
    })),
    aggregateState: z.object({
      aggregates: z.array(z.object({
        name: text,
        version: text,
        origin: text,
        stateDistribution: z.record(z.string(), z.number()),
      })),
      sourceDetails: z.array(z.object({
        kind: text,
        sourcePath: text,
        stateTag: text,
        fingerprint: optText,
        bundlePath: optText,
        lastError: optText,
      })),
      catalogOrphans: z.array(
        z.object({ sourcePath: text, extensionName: text, stateTag: text }),
      ),
      bundleOrphans: z.array(
        z.object({ repoRelativePath: text, bundleDir: text }),
      ),
    }).nullish(),
    repairReport: z.object({
      operations: z.array(z.object({ path: text, reason: text })),
    }).nullish(),
  })),
);

export const AuditTimelineReplySchema = dataOf(
  accepting<AuditTimelineData>()(z.discriminatedUnion("status", [
    z.object({
      status: z.literal("timeline"),
      timeline: z.object({
        entries: z.array(z.object({
          timestamp: text,
          summary: text,
          error: optText,
        })),
      }),
    }),
    z.object({ status: z.literal("no_data") }),
    z.object({ status: z.literal("tool_not_supported"), tool: text }),
  ])),
);

export const AuditQueryReplySchema = accepting<AuditQueryResponse>()(
  z.object({ events: z.array(anyRecord), cursor: optText, truncated: flag }),
);

export const AuditAlertsReplySchema = accepting<AuditAlertsResponse>()(
  z.object({
    rules: z.array(z.object({
      name: text,
      description: optText,
      state: text,
      lastFiredAt: optText,
    })),
  }),
);

// a serve from before the live view answers without live and now
export const MemberListReplySchema = z.object({
  members: z.array(
    accepting<ServeMemberRecord>()(z.object({
      name: text,
      role: text,
      status: text,
      joinedAt: text,
      fingerprint: z.object({ swampVersion: text }),
      live: z.object({
        lastSeenAt: optText,
        instances: z.array(z.object({ lastSeenAt: text })),
      }).optional(),
    })),
  ),
  now: text.optional(),
});

export const MemberTokenListReplySchema = z.object({
  tokens: z.array(
    accepting<JoinTokenView>()(z.object({
      memberName: text,
      state: text,
      expiresAt: text,
      usedAt: optText,
    })),
  ),
});

export const WorkflowScheduleListReplySchema = dataOf(z.object({
  schedules: z.array(
    accepting<WorkflowScheduleListEntry>()(z.object({
      workflowName: text,
      schedule: text.nullable(),
      timezone: optText,
      nextRun: text.nullable(),
      reason: text.optional(),
      pausedBy: text.optional(),
      pausedAt: text.optional(),
      until: text.optional(),
      lastMissed: z.object({ reason: text, fireTime: text }).nullish(),
    })),
  ),
}));

const runSearchItem = z.object({
  runId: text,
  workflowName: text,
  status: text,
  startedAt: optText,
  completedAt: optText,
  duration: num.optional(),
  tags: textMap.nullish(),
  inputs: anyRecord.nullish(),
  inputsOmitted: texts.nullish(),
});

const reapedBefore = z.object({ cutoff: text }).nullish();

export const WorkflowRunSearchReplySchema = z.object({
  data: accepting<WorkflowRunSearchData>()(
    z.object({ results: z.array(runSearchItem), reapedBefore }),
  ),
  total: optNum,
});

export const WorkflowHistorySearchReplySchema = dataOf(
  accepting<WorkflowHistorySearchData>()(z.object({
    results: z.array(runSearchItem),
    reapedBefore,
    skippedWorkflows: z.array(
      z.object({ workflowName: text, runId: text, reason: text }),
    ).nullish(),
  })),
);

const approval = z.object({
  status: text,
  approvedBy: text.optional(),
  approvedByUsername: text.optional(),
  approvedAt: optDate,
  rejectedBy: text.optional(),
  rejectedByUsername: text.optional(),
  rejectedAt: optDate,
  timeoutAt: optDate,
  reason: optText,
  client: text.optional(),
}).nullish();

const step = z.object({
  name: text,
  status: text,
  duration: num.optional(),
  error: optText,
  outputs: anyRecord.nullish(),
  approval,
  skipReason: z.object({ kind: text, expression: optText }).nullish(),
  nestedRun: z.object({ runId: text, workflowName: text }).nullish(),
  wait: z.object({
    id: text,
    deadline: text,
    key: text.optional(),
    scope: text.optional(),
    receipt: z.object({ id: text, submittedBy: text, receivedAt: text })
      .nullish(),
  }).nullish(),
});

const fanOut = z.object({
  batches: z.array(texts),
  members: z.array(z.object({ worker: text, disposition: text })),
  halts: z.array(z.object({ reason: text })),
  gates: z.array(z.object({ kind: text, step: text, status: text })),
}).nullish();

export const WorkflowHistoryGetReplySchema = dataOf(
  accepting<WorkflowRunView>()(z.object({
    id: text,
    workflowName: text,
    status: text,
    startedAt: optDate,
    completedAt: optDate,
    duration: num.optional(),
    path: optText,
    interruptReason: text.optional(),
    jobs: z.array(z.object({
      name: text,
      status: text,
      duration: num.optional(),
      steps: z.array(step),
      fanOut,
    })),
  })),
);

const modelValidate = z.object({
  modelName: text,
  type: text,
  passed: z.boolean(),
  validations: z.array(z.object({
    name: text,
    passed: z.boolean(),
    error: optText,
    expressionErrors: z.array(z.object({
      expression: text,
      error: text,
      suggestion: optText,
      availableKeys: texts.nullish(),
    })).nullish(),
  })),
  // read in log mode with a default, and left out of json output when absent
  warnings: z.array(z.object({
    name: text,
    message: text,
    envVars: z.array(z.object({ path: text, envVar: text })).nullish(),
    templates: z.array(z.object({ path: text, text })).nullish(),
    secretReferences: z.array(z.object({
      location: text,
      vaultName: text,
      key: text,
      reason: text,
    })).nullish(),
  })).optional(),
});

export const ModelValidateReplySchema = dataOf(
  accepting<ModelValidateData | ModelValidateAllData>()(
    z.union([
      z.object({ models: z.array(modelValidate), passed: z.boolean() }),
      modelValidate,
    ]),
  ),
);

export const ModelOutputSearchReplySchema = dataOf(
  accepting<ModelOutputSearchData>()(z.object({
    results: z.array(z.object({
      definitionId: text,
      modelName: text.optional(),
      type: text,
      methodName: text,
      status: text,
      startedAt: text,
      durationMs: num.optional(),
    })),
  })),
);

export const ExtensionListReplySchema = dataOf(
  accepting<ExtensionListData>()(z.object({
    extensions: z.array(z.object({
      name: text,
      version: text,
      pulledAt: optText,
      files: texts,
      channel: optText,
      publishedChannel: optText,
      removeToReinstall: texts.nullish(),
      missingFiles: texts.nullish(),
    })),
  })),
);

// absent when serve runs without --hot-reload
const serveExtensionReload = accepting<ExtensionChangeServeReload>()(
  z.object({ status: text, reloadedCount: num, errors: texts }),
).nullish();

export const ExtensionUpdateReplySchema = z.object({
  data: accepting<ExtensionUpdateResult>()(z.object({
    extensions: z.array(z.object({ name: text, status: text })),
    summary: z.object({ keptWithCollision: optNum, held: optNum }),
  })),
  serveReload: serveExtensionReload,
});

export const WorkerListReplySchema = dataOf(
  accepting<WorkerListData>()(z.object({
    workers: z.array(z.object({
      name: text,
      status: text,
      labels: textMap,
      platform: text,
      arch: text,
      lastSeenAt: text,
      capacity: num,
      activeDispatchIds: texts,
      eventSources: texts.optional(),
    })),
    filteredDisconnectedCount: optNum,
  })),
);

export const WorkerVerifyReplySchema = dataOf(
  accepting<WorkerVerifyData>()(z.object({
    workers: z.array(z.object({
      name: text,
      status: text,
      platform: optText,
      arch: optText,
      error: optText,
      failures: texts.nullish(),
    })),
    total: num,
    passed: num,
    failed: num,
  })),
);

export const DoctorDatastoresReplySchema = dataOf(
  accepting<DoctorDatastoresData>()(z.object({
    datastoreType: text,
    healthFindings: z.array(z.object({ passed: z.boolean(), message: text })),
    checksNotRun: texts.optional(),
    vaultMismatchFindings: z.array(
      z.object({ vaultName: text, vaultType: text }),
    ),
    contaminationFinding: z.object({
      foreignNamespaces: z.array(
        z.object({ namespace: text, objectCount: num }),
      ),
      totalForeignObjects: num,
    }).nullish(),
    unpushedFilesFinding: z.object({
      unpushed: num,
      samplePaths: texts,
      error: text.optional(),
    }).nullish(),
    catalogCompletenessFinding: z.object({
      shortfalls: z.array(z.object({
        typeNormalized: text,
        catalogRecords: num,
        diskRecords: num,
      })),
      surplus: z.array(z.object({
        typeNormalized: text,
        dataNames: num,
        catalogRecords: num,
      })),
      repairAdvice: text.optional(),
    }).nullish(),
    unreadableVersionsFinding: z.object({
      unreadableVersions: num,
      findings: z.array(z.object({
        modelName: optText,
        modelId: optText,
        dataName: text,
        version: num.nullable(),
        latest: flag,
      })),
    }).nullish(),
    mixedKindNamesFinding: z.object({
      mixedNames: num,
      names: z.array(z.object({
        dataName: text,
        versions: z.array(z.object({ specName: text })),
      })),
    }).nullish(),
    renameDamageFinding: z.object({
      damaged: num,
      findings: z.array(z.object({
        modelName: text,
        modelId: text,
        oldName: text.optional(),
        currentName: text,
        copyName: text,
        hidden: z.boolean(),
        commands: texts,
      })),
    }).nullish(),
    retentionFinding: z.object({
      kinds: z.array(z.object({
        overdue: num,
        kept: num,
        items: z.array(z.object({ id: text, at: text })),
        watermark: z.object({ lastPassAt: text, cutoff: text }).nullish(),
      })),
    }).nullish(),
    v3ContentFinding: z.object({
      unreadableRecords: num,
      unreadable: z.array(z.object({
        namespace: text,
        recordKey: text,
        reason: text,
        chunk: text.optional(),
        advice: text,
      })),
      atRiskCopies: num,
      atRisk: z.array(z.object({
        namespace: text,
        sha256: text,
        recordKey: text,
        size: num,
      })),
      tornChunks: num,
      torn: z.array(z.object({
        namespace: text,
        sha256: text,
        recordKey: text,
        expectedSize: num,
        size: num,
        advice: text,
      })),
    }).nullish(),
  })),
);

export const SummariseReplySchema = dataOf(
  accepting<SummariseData>()(z.discriminatedUnion("status", [
    z.object({ status: z.literal("no_activity"), sinceLabel: text }),
    z.object({
      status: z.literal("summary"),
      sinceLabel: text,
      summary: z.object({
        methodExecutions: z.array(z.object({
          modelName: text,
          type: text,
          methods: z.array(z.object({
            method: text,
            runs: z.array(z.object({
              startedAt: text,
              status: text,
              triggeredBy: text,
              durationMs: num.optional(),
              error: optText,
            })),
          })),
        })),
        workflows: z.array(z.object({
          workflowName: text,
          runs: z.array(z.object({
            startedAt: optText,
            status: text,
            firstFailedStep: optText,
            steps: z.array(z.object({
              jobName: text,
              stepName: text,
              modelName: optText,
              status: text,
              durationMs: num.optional(),
              error: optText,
            })),
          })),
        })),
        data: z.object({
          byModelType: z.array(z.object({ modelType: text })),
        }),
      }),
    }),
  ])),
);

// each item is checked against GrantSchema or GroupSchema where it is read
export const AccessGrantListReplySchema = accepting<AccessGrantListResponse>()(
  z.object({
    grants: z.array(anyRecord),
    subjectDisplayNames: textMap.nullish(),
  }),
);

export const AccessGroupListReplySchema = accepting<AccessGroupListResponse>()(
  z.object({ groups: z.array(anyRecord) }),
);

export const AccessGroupListIdpReplySchema = accepting<
  AccessGroupListIdpResponse
>()(
  z.object({ groups: z.array(z.object({ name: text, lastSeenAt: text })) }),
);

// the capability probes call includes, which on a string would match a substring
export const ServerVersionReplySchema = z.object({
  version: text,
  gitSha: optText,
  workspaceName: optText,
  namespace: optText,
  capabilities: texts.optional(),
});

export const WorkspaceSignInReplySchema = accepting<WorkspaceSignInResponse>()(
  dataOf(z.object({ code: text })),
);

// json output keeps any policy value that is not undefined, so null is refused
const accessPolicy = {
  approveRequiresExplicitGrant: z.boolean().optional(),
  signalRequiresExplicitGrant: z.boolean().optional(),
  tagRequiresExplicitGrant: z.boolean().optional(),
};

const runVaultAccess = z.object({
  vault: text,
  action: text,
  allowed: z.boolean(),
  restricted: z.boolean(),
  rule: text,
  triggerScope: optText,
}).nullish();

const accessDecision = {
  effect: text,
  grantId: text,
  condition: optText,
  impliedBy: optText,
  dependsOn: texts.nullish(),
  adminFallback: z.literal(true).optional(),
};

export const AccessCanIReplySchema = accepting<AccessCanIResponse>()(
  z.object({
    principal: text,
    decisions: z.array(
      z.object({ action: text, resource: text, via: text, ...accessDecision }),
    ),
    ...accessPolicy,
    runVaultAccess,
    adminFallback: z.literal(true).optional(),
  }),
);

// the command tests method for undefined to warn of a serve that predates it
export const AccessCheckReplySchema = accepting<
  Omit<AccessCheckResponse, "decisions"> & { decisions: AccessDecision[] }
>()(z.object({
  subject: text,
  action: text,
  resource: text,
  method: text.optional(),
  client: text.optional(),
  decisions: z.array(z.object({
    subject: z.object({ kind: text, name: text }),
    ...accessDecision,
  })),
  ...accessPolicy,
  runVaultAccess,
}));

const delegationView = z.object({
  id: text,
  integrationId: text,
  state: text,
  person: z.object({ username: optText, email: text }).nullish(),
  external: z.union([
    z.object({
      userId: text.min(1),
      display: text,
      platform: text,
      teamId: text,
      workspace: text,
    }),
    // with no user id nothing else of the external user is shown
    z.object({ userId: z.literal("").nullish() }),
  ]),
  createdAt: optText,
  consentedAt: optText,
  expiresAt: optText,
  endedAt: optText,
  endCause: optText,
  refusalReason: optText,
  tokenGeneration: num.optional(),
  accessTokenExpiresAt: optText,
  ceilingDigest: optText,
  club: z.object({
    linkId: optText,
    endState: optText,
    endAttempts: optNum,
    lastEndError: optText,
    nextEndAttemptAt: optText,
  }),
  hold: z.object({ causes: texts, since: text }).nullish(),
  relinkPending: flag,
  mergedInto: optText,
  retiredLinks: z.array(z.object({
    linkId: text,
    endState: optText,
    endAttempts: optNum,
    lastEndError: optText,
  })).nullish(),
});

export const DelegationListReplySchema = dataOf(
  accepting<DelegationListData>()(
    z.object({ delegations: z.array(delegationView) }),
  ),
);

export const DelegationEndReplySchema = dataOf(
  accepting<DelegationEndData>()(
    z.object({ delegation: delegationView, alreadyEnded: flag }),
  ),
);

export const IntegrationListReplySchema = dataOf(
  accepting<IntegrationListData>()(z.object({
    integrations: z.array(z.object({
      id: text,
      name: text,
      state: text,
      createdAt: text,
      ceilingDigest: text,
      ceilingChangedAt: optText,
      revokedAt: optText,
      requireEmailMatch: flag,
    })),
  })),
);

export const AccessReloadReplySchema = accepting<AccessReloadResponse>()(
  z.object({
    success: z.boolean(),
    grantCount: num,
    groupCount: num,
    filesProcessed: num.optional(),
    fileResults: z.array(z.object({
      filename: text,
      entryCount: num,
      created: num,
      revoked: num,
      reactivated: num,
      unchanged: num,
    })).nullish(),
    errors: texts.nullish(),
  }),
);

const tokenVaultRef = z.object({ vaultName: text, secretKey: text });

const serverTokenIssued = z.object({
  name: text,
  principalId: text,
  expiresAt: text,
  vaultRef: tokenVaultRef,
});

export const AccessTokenMintReplySchema = dataOf(
  accepting<ServerTokenCreateData>()(serverTokenIssued),
);

export const AccessTokenRotateReplySchema = dataOf(
  accepting<ServerTokenRotateData>()(serverTokenIssued),
);

export const AccessTokenListReplySchema = dataOf(
  accepting<ServerTokenListData>()(z.object({
    tokens: z.array(z.object({
      name: text,
      effectiveState: text,
      principalId: text,
      expiresAt: text,
      lastUsedAt: optText,
      definitionId: optText,
      resolution: optText,
    })),
  })),
);

export const AccessTokenRevealReplySchema = dataOf(
  accepting<ServerTokenRevealData>()(
    z.object({ name: text, token: text, expired: flag }),
  ),
);

export const AccessTokenRevokeReplySchema = dataOf(
  accepting<ServerTokenRevokeData>()(
    z.object({
      name: text,
      alreadyRevoked: flag,
      revokedAt: optText,
      definitionId: optText,
      resolution: optText,
    }),
  ),
);

const appGrants = {
  capabilities: texts,
  run: texts,
  methods: z.array(
    z.object({ behavior: text.optional(), type: text, methods: texts }),
  ),
  // an older serve sends no files
  files: texts.default([]),
};

export const AppListReplySchema = dataOf(
  accepting<AppListData>()(z.object({
    apps: z.array(z.object({
      name: text,
      title: text,
      state: text,
      origin: text,
      built: flag,
      dev: flag,
      version: optText,
      ...appGrants,
      // approve forwards a capabilityKey that is not undefined, so null is refused
      capabilityKey: text.optional(),
      approvedBy: optText,
      platformProblem: text.optional(),
      declaredPlatformProblem: text.optional(),
    })),
    problems: z.array(z.object({ message: text })),
  })),
);

export const AppApproveReplySchema = dataOf(
  accepting<AppApproveData>()(z.object({ name: text, ...appGrants })),
);

export const AppRevokeReplySchema = dataOf(
  accepting<AppRevokeData>()(z.object({ name: text, revoked: flag })),
);

export const AuditReportReplySchema = accepting<AuditReportResponse>()(
  z.object({
    name: text,
    description: text,
    from: text,
    to: text,
    generatedAt: text,
    markdown: text,
  }),
);

export const AuditRotateKeyReplySchema = accepting<AuditRotateKeyResponse>()(
  z.object({ previousVersion: num, newVersion: num, message: optText }),
);

export const AuditVerifyReplySchema = accepting<AuditVerifyResponse>()(
  z.object({
    valid: z.boolean(),
    eventsChecked: num,
    brokenAt: optNum,
    hmacValid: flag,
    hmacChecked: num.optional(),
    hmacFailed: optNum,
    message: optText,
  }),
);

export const WorkerPrunePreviewReplySchema = dataOf(z.object({
  prunable: z.array(
    accepting<PrunableWorker>()(
      z.object({ name: text, tokenName: text, disconnectedAt: optText }),
    ),
  ),
}));

export const WorkerPruneReplySchema = dataOf(
  accepting<WorkerPruneResult>()(z.object({
    workersDeleted: num,
    workersFailed: num,
    bindingsPruned: num,
    tokensCleaned: num,
  })),
);

export const WorkerQueueListReplySchema = dataOf(
  accepting<WorkerQueueListData>()(z.object({
    items: z.array(z.object({
      requirement: text,
      stepName: optText,
      modelType: text,
      methodName: text,
      queuedAt: text,
      ageMs: num,
    })),
  })),
);

const maxEnrollments = z.union([num, text]);

export const WorkerTokenCreateReplySchema = dataOf(
  accepting<WorkerTokenCreateData>()(z.object({
    name: text,
    token: text,
    expiresAt: text,
    // only printed, and refusing the reply would hide a token shown once
    maxEnrollments: maxEnrollments.nullish(),
    labels: textMap.nullish(),
    vaultRef: tokenVaultRef,
  })),
);

export const WorkerTokenListReplySchema = dataOf(
  accepting<WorkerTokenListData>()(z.object({
    tokens: z.array(z.object({
      name: text,
      effectiveState: text,
      expiresAt: text,
      maxEnrollments,
      bindingCount: num,
      bindings: z.array(z.object({ machineId: optText })),
      labels: textMap.nullish(),
    })),
  })),
);

export const WorkerTokenRevealReplySchema = dataOf(
  accepting<WorkerTokenRevealData>()(
    z.object({ name: text, token: text, expiresAt: text, expired: flag }),
  ),
);

// the renderer tests disconnectedWorkers for undefined and reads length otherwise
export const WorkerTokenRevokeReplySchema = dataOf(
  accepting<WorkerTokenRevokeData>()(z.object({
    name: text,
    alreadyRevoked: flag,
    revokedAt: optText,
    disconnectedWorkers: texts.optional(),
  })),
);

// the renderer tests predecessorExpiresAt for null and prints it otherwise
export const WorkerTokenRotateReplySchema = dataOf(
  accepting<WorkerTokenRotateData>()(z.object({
    name: text,
    token: text,
    expiresAt: text,
    predecessorExpiresAt: text.nullable(),
    delivered: flag,
    rotated: z.array(z.object({ worker: text, persisted: flag })),
    notRotated: z.array(z.object({ worker: text, reason: text })),
    unconnectedBindings: optNum,
    retiredBindings: optNum,
  })),
);

export const DataDeleteReplySchema = dataOf(
  accepting<DataDeleteData>()(z.object({
    modelName: text,
    modelType: text,
    dataName: text,
    version: num.optional(),
    versionsDeleted: num,
  })),
);

export const DataRenameReplySchema = dataOf(
  accepting<DataRenameData>()(z.object({
    oldName: text,
    newName: text,
    modelName: text,
    modelType: text,
    copiedVersion: num,
    newVersion: num,
    warning: text,
  })),
);

const walPages = { walPagesTotal: num, walPagesCheckpointed: num };

export const DataGcReplySchema = dataOf(
  accepting<DataGcData>()(z.object({
    dataEntriesExpired: num,
    versionsDeleted: num,
    bytesReclaimed: num,
    agedOutEntries: optNum,
    agedOutVersions: optNum,
    agedOutBytes: optNum,
    versionsPinned: optNum,
    dryRun: flag,
    ...walPages,
  })),
);

export const DataPruneReplySchema = dataOf(
  accepting<DataPruneData>()(
    z.object({
      modelsReclaimed: num,
      dataEntriesReclaimed: num,
      versionsDeleted: num,
      bytesReclaimed: num,
      dryRun: flag,
      leftOut: z.array(
        z.object({
          type: text,
          modelId: text,
          modelName: optText,
          versionCount: num,
          reason: text,
          recordedBy: texts,
        }),
      ).nullish(),
      ...walPages,
    }),
  ),
);

export const DataSearchReplySchema = dataOf(
  accepting<DataSearchData>()(z.object({
    results: z.array(z.object({
      name: text,
      version: num,
      modelName: text,
      modelType: text,
      contentType: text,
      size: num,
      lifetime: text,
      type: text,
      ownerType: text,
      ownerRef: text,
      lifecycle: optText,
      workflowTag: optText,
      jobTag: optText,
      stepTag: optText,
      tags: textMap,
      createdAt: date,
    })),
  })),
);

export const DataVersionsReplySchema = dataOf(
  accepting<DataVersionsData>()(z.object({
    dataName: text,
    modelName: text,
    modelType: text,
    versions: z.array(z.object({
      version: num,
      createdAt: text,
      size: num.optional(),
      checksum: text.optional(),
      isLatest: z.boolean(),
    })),
    total: num,
  })),
);

export const DatastoreClaimReplySchema = dataOf(
  accepting<DatastoreClaimData>()(z.object({
    address: text,
    claimedAt: text,
    claimedAtCursor: num,
    alreadyClaimed: flag,
  })),
);

export const DatastoreReleaseReplySchema = dataOf(
  accepting<DatastoreReleaseData>()(z.object({
    released: flag,
    address: text.optional(),
    claimedAt: optText,
  })),
);

const historyCompactTotals = {
  compacted: num,
  batches: num,
  released: num,
  partitions: num,
  compactedThrough: num,
};

export const DatastoreHistoryCompactReplySchema = dataOf(
  accepting<DatastoreHistoryCompactData>()(z.union([
    z.object({ applies: z.literal(false) }),
    z.object({
      applies: z.literal(true),
      outcome: z.literal("compacted"),
      ...historyCompactTotals,
    }),
    z.object({
      applies: z.literal(true),
      outcome: z.literal("timed_out"),
      budgetMs: optNum,
      ...historyCompactTotals,
    }),
    z.object({
      applies: z.literal(true),
      outcome: z.literal("not_due"),
      eligibleCommits: num,
      minCommits: num,
      retainCommits: num,
    }),
  ])),
);

const cursor = z.number().int().min(0);

export const DatastoreLogReplySchema = dataOf(
  accepting<DatastoreLogData>()(z.object({
    source: z.string().max(4096),
    since: cursor.optional(),
    headCursor: cursor,
    compactedThrough: cursor,
    entries: z.array(z.object({
      cursor,
      at: z.string().max(64),
      principal: z.string().max(1024).optional(),
      host: z.string().max(1024),
      namespace: z.string().max(1024),
      kind: z.enum(["model", "run", "config", "lockfile", "definition"]),
      effect: z.enum([
        "config",
        "lockfile",
        "access",
        "integrations",
        "delegations",
        "policyRelease",
        "runtime",
      ]),
      subject: z.string().max(4096),
      ops: z.number().int().min(0),
      keys: z.array(z.string().max(4096)).max(COMMIT_LOG_ENTRY_KEY_LIMIT),
      keysTruncated: z.literal(true).optional(),
    })).max(DATASTORE_LOG_MAX_LIMIT),
    nextCursor: cursor.optional(),
    olderCursor: cursor.optional(),
  })),
);

export const DatastoreNamespaceListReplySchema = dataOf(
  accepting<NamespaceListData>()(z.object({
    namespaces: z.array(z.object({
      namespace: text,
      repoId: optText,
      registeredAt: optText,
      isCurrent: flag,
    })),
  })),
);

// a whole reply carries neither count; a summary of parts carries both
const noParts = z.never().optional();

const dataGetData = accepting<DataGetData>()(z.object({
  name: text,
  version: num,
  modelName: text,
  modelType: text,
  contentType: text,
  lifetime: text,
  garbageCollection: z.union([text, num]),
  tags: textMap,
  ownerDefinition: z.object({ ownerType: text, ownerRef: text }),
  createdAt: text,
  contentPath: text,
  size: num.optional(),
  logicalSize: num.optional(),
  content: text.optional(),
  contentEncoding: optText,
  replacementQuery: text.optional(),
  latestRunQuery: text.optional(),
  warnings: texts.nullish(),
  alternatives: z.array(z.object({ replacementQuery: text.optional() }))
    .nullish(),
}));

export const DataGetReplySchema = z.union([
  z.object({
    data: dataGetData,
    contentParts: noParts,
    contentLength: noParts,
  }),
  z.object({ data: dataGetData, contentParts: num, contentLength: num }),
]);

const contentPart = z.object({ content: text });

export const DataGetPartReplySchema = contentPart;

// a summary of parts carries no matches; requestRemoteQuery checks them once placed
export const DataQueryReplySchema = z.object({
  data: accepting<DataQueryData>()(z.object({
    results: z.array(z.object({
      name: text,
      modelName: text,
      specName: text,
      dataType: text,
      version: num,
      size: num,
      contentType: optText,
    })),
    // assembling parts tests projected for undefined alone, so a null is refused
    projected: z.discriminatedUnion("shape", [
      z.object({ shape: z.literal("scalar"), values: z.array(z.unknown()) }),
      z.object({
        shape: z.literal("map"),
        columns: texts,
        // a null row is the one a map table cannot index
        rows: z.array(
          z.unknown().refine((row) => row !== null, {
            error: "expected a row",
          }),
        ),
      }),
      z.object({ shape: z.literal("list"), rows: z.array(z.unknown()) }),
    ]).optional(),
    total: num,
    limited: flag,
    specNameHint: z.object({
      suggestedPredicate: text,
      otherFiltersDropped: flag,
    }).nullish(),
    warnings: texts.optional(),
    nextCursor: optText,
  })),
  partItems: num.optional(),
});

// a match is a record or any JSON a --select made, and the part does not say which
export const DataQueryPartReplySchema = z.object({
  items: z.array(z.unknown()),
});

const modelOutputData = accepting<ModelOutputDataData>()(z.object({
  contentEncoding: optText,
  // JSON drops an undefined value, which the renderer prints as nothing
  data: z.unknown().optional(),
}));

export const ModelOutputDataReplySchema = z.union([
  z.object({ data: modelOutputData, dataParts: noParts, dataLength: noParts }),
  z.object({ data: modelOutputData, dataParts: num, dataLength: num }),
]);

export const ModelOutputDataPartReplySchema = contentPart;

const serveDefinitionRef = z.object({ definitionName: text, type: text });

export const DoctorSecretsReplySchema = dataOf(
  accepting<DoctorSecretsData>()(z.object({
    scanned: num,
    findings: z.array(serveDefinitionRef.extend({
      remediations: z.array(z.object({
        path: text,
        vaultName: text,
        vaultKey: text,
        expression: text,
      })),
    })),
    unresolved: z.array(serveDefinitionRef),
  })),
);

export const DoctorVaultsReplySchema = dataOf(
  accepting<DoctorVaultsData>()(z.object({
    scanned: num,
    findings: z.array(serveDefinitionRef),
    unresolved: z.array(serveDefinitionRef),
    fallbackWarning: z.object({
      fallbackVault: text,
      userVaults: texts,
      // tested against undefined alone, so a null would print as a vault name
      unregisteredDefaultVault: text.optional(),
      definitions: z.array(serveDefinitionRef),
    }).nullish(),
  })),
);

// a server reply's workflows are only counted, never printed
export const DoctorWorkflowsReplySchema = dataOf(
  accepting<DoctorWorkflowsReport>()(z.object({
    overallStatus: z.enum(["pass", "warn", "fail"]),
    workflows: z.array(z.unknown()),
    totalPassed: num,
    totalWarnings: optNum,
    totalFailed: num,
  })),
);

// in an `a || b` the fallback is read when the first is empty, so only the first is optional
const serveExtensionMethods = z.array(z.object({
  name: text,
  description: optText,
  arguments: z.array(z.object({ name: text, type: text, required: flag })),
}));

const serveExtensionContent = z.object({
  type: text,
  name: text,
  description: optText,
});

export const ExtensionInfoReplySchema = dataOf(
  accepting<ExtensionInfoData>()(z.object({
    name: text,
    description: text,
    namespace: optText,
    repository: optText,
    repositoryVerified: flag,
    homepageUrl: optText,
    license: optText,
    platforms: texts,
    labels: texts,
    contentTypes: texts,
    contentNames: texts,
    latestVersion: optText,
    latestRc: optText,
    latestBeta: optText,
    author: z.object({ username: text, displayName: text }).nullish(),
    createdAt: text,
    updatedAt: text,
    yankedAt: optText,
    yankReason: optText,
    deprecatedAt: optText,
    deprecationReason: optText,
    supersededBy: optText,
    pullCount: num,
    score: z.object({ grade: text, percentage: num }).nullish(),
    contentMetadata: z.object({
      models: z.array(z.object({
        type: optText,
        fileName: text,
        methods: serveExtensionMethods,
      })),
      extensions: z.array(
        z.object({ extendsType: text, methods: serveExtensionMethods }),
      ).nullish(),
      workflows: z.array(
        z.object({ id: text, name: text, description: optText }),
      ),
      vaults: z.array(serveExtensionContent),
      datastores: z.array(serveExtensionContent),
      reports: z.array(
        z.object({ name: text, description: text, scope: text }),
      ),
      webhooks: z.array(serveExtensionContent).nullish(),
      skills: z.array(z.object({ name: text, description: text })),
    }).nullish(),
    dependencies: texts,
  })),
);

export const ExtensionInstallReplySchema = z.object({
  data: accepting<ExtensionInstallData>()(z.object({
    entries: z.array(z.object({ name: text, status: text, error: optText })),
    installed: num,
    migrated: num,
    upToDate: num,
    failed: num,
  })),
  serveReload: serveExtensionReload,
});

// a server lists only these statuses, each of which carries its installed version
type ServeOutdatedStatus = Extract<
  ExtensionUpdateStatus,
  { installedVersion: string }
>;

export const ExtensionOutdatedReplySchema = dataOf(
  accepting<
    { extensions: ServeOutdatedStatus[]; hasUpdateAvailable: boolean }
  >()(
    z.object({
      extensions: z.array(z.object({
        name: text,
        status: text,
        installedVersion: text,
        latestVersion: optText,
        error: optText,
        supersededBy: optText,
      })),
      hasUpdateAvailable: flag,
    }),
  ),
);

const servePulledExtension = z.object({
  name: text,
  version: text,
  description: optText,
  integrityStatus: text,
  repository: optText,
  platforms: texts,
  binaries: texts,
  safetyWarnings: z.array(z.object({ file: text, message: text })),
  missingSourceFiles: texts,
  dependencies: texts,
  extendsTypes: z.array(z.object({ type: text, methods: texts })).nullish(),
  extractedFiles: texts,
  hasSkills: flag,
  skillFiles: texts,
  hasSkillScripts: flag,
  get dependencyResults() {
    return z.array(servePulledExtension);
  },
});

export const ExtensionPullReplySchema = z.object({
  // an older serve upgrades no dependencies and sends none of these
  data: accepting<PullResult>()(servePulledExtension.extend({
    dependencyUpdates: z.array(z.object({
      status: text,
      name: text,
      installedVersion: optText,
      latestVersion: optText,
      previousVersion: optText,
      newVersion: optText,
      error: optText,
      reason: optText,
    })).nullish(),
    dependencyUpgrades: z.array(servePulledExtension).nullish(),
    pinOverrides: z.array(z.object({ by: text, version: text })).nullish(),
    pinsUnknown: texts.nullish(),
  })),
  serveReload: serveExtensionReload,
});

export const ExtensionRmReplySchema = z.object({
  data: accepting<ExtensionRmData>()(z.object({
    name: text,
    version: text,
    filesDeleted: num,
    filesSkipped: num,
    dirsRemoved: num,
    failedFiles: z.array(z.object({ path: text, reason: text })).nullish(),
    retainedFiles: z.array(z.object({ path: text, claimedBy: texts }))
      .nullish(),
  })),
  serveReload: serveExtensionReload,
});

export const ExtensionSearchReplySchema = dataOf(
  accepting<ExtensionSearchData>()(z.object({
    results: z.array(z.object({
      name: text,
      description: text,
      repository: optText,
      repositoryVerified: flag,
      latestVersion: optText,
      latestRc: optText,
      latestBeta: optText,
      platforms: texts,
      labels: texts,
      contentTypes: texts,
      createdAt: text,
      updatedAt: text,
      deprecatedAt: optText,
      deprecationReason: optText,
      supersededBy: optText,
    })),
  })),
);

// an older serve omits the snapshot and auto-definition counts, which runGcDataFromServer defaults
export const RunGcReplySchema = dataOf(
  accepting<RunGcData>()(z.object({
    workflowRunsDeleted: num,
    workflowRunBytesReclaimed: num,
    outputsDeleted: num,
    outputBytesReclaimed: num,
    evaluatedSnapshotsDeleted: optNum,
    evaluatedSnapshotBytesReclaimed: optNum,
    totalBytesReclaimed: num,
    autoDefinitionsDeleted: optNum,
    autoDefinitions: z.array(z.object({ name: text, type: text })).nullish(),
    dryRun: flag,
    workflow: text.nullish(),
  })),
);

// a field tested strictly against null is nullable, so an absent one is refused
export const HubLinkReplySchema = accepting<FederationLinkGetResponse>()(
  z.object({
    link: z.object({
      state: text,
      hubUrl: text.nullable(),
      configuredHubUrl: text,
      hubName: text.nullable(),
      memberName: text.nullable(),
      memberId: optText,
      joinedAt: text.nullable(),
      // the unjoined hint tests it for false and undefined alone, so null is refused
      joinTokenFileSet: z.boolean().optional(),
      instances: z.array(z.object({
        instanceId: text,
        startedAt: optText,
        result: text.nullable(),
        lastAttemptAt: text.nullable(),
        lastSuccessAt: optText,
        consecutiveFailures: num,
        nextAttemptAt: text.nullable(),
        stoppedAt: text.nullable(),
      })),
    }),
  }),
);

// a serve from before the live view answers without live, and live.runtime came with it
export const MemberGetReplySchema = accepting<FederationMemberGetResponse>()(
  z.object({
    member: z.object({
      name: text,
      role: text,
      status: text,
      memberId: text,
      joinedAt: text,
      removedAt: text.optional(),
      fingerprint: z.object({
        swampVersion: text,
        platform: text,
        arch: text,
        deploymentMode: text,
        datastoreKind: text,
        datastoreFormat: text,
        authMode: text,
      }),
      instances: z.array(z.object({
        instanceId: text,
        swampVersion: text,
        firstSeen: text,
      })),
      live: z.object({
        lastSeenAt: text.nullable(),
        instances: z.array(z.object({
          instanceId: text,
          lastSeenAt: text,
          runtime: z.object({
            team: z.object({ role: text, nodes: num }).nullable(),
            startedAt: text.nullable(),
            ready: z.boolean().nullable(),
          }).nullable(),
        })),
      }).optional(),
    }),
    now: text.optional(),
  }),
);

export const MemberRemoveReplySchema = accepting<FederationMemberResponse>()(
  z.object({ member: z.object({ name: text }) }),
);

// the table marks a withdrawn share, so a missing flag is refused rather than shown as current
export const ShareListReplySchema = accepting<FederationShareListResponse>()(
  z.object({
    shares: z.array(z.object({
      member: text,
      instanceId: text,
      share: text,
      digest: text,
      updatedAt: text,
      withdrawn: z.boolean(),
    })),
  }),
);

const shareGetRecord = accepting<FederationShareGetResponse["record"]>()(
  z.object({
    memberName: text,
    instanceId: text,
    share: text,
    digest: text,
    receivedAt: text,
    withdrawn: z.boolean(),
    document: z.unknown().optional(),
  }),
);

const shareGetReply = {
  record: shareGetRecord,
  version: num,
  versions: z.array(num),
  dataName: text.optional(),
  updatedAt: text.optional(),
};

export const ShareGetReplySchema = z.union([
  z.object({
    ...shareGetReply,
    documentParts: noParts,
    documentLength: noParts,
  }),
  z.object({ ...shareGetReply, documentParts: num, documentLength: num }),
]);

export const ShareGetPartReplySchema = contentPart;

export const MemberTokenCreateReplySchema = accepting<
  FederationTokenCreateResponse
>()(
  z.object({
    token: z.object({ memberName: text, expiresAt: text }),
    joinToken: text,
  }),
);

export const MemberTokenRevokeReplySchema = accepting<
  FederationTokenRevokeResponse
>()(z.object({ token: z.object({ memberName: text }) }));

export const ServeReloadReplySchema = accepting<ServeReloadResponse>()(
  z.object({
    success: flag,
    reloadedCount: num,
    triggerOverridesChanged: optNum,
    webhooksReloaded: optNum,
    // tested against undefined alone, so a null would print as a count
    auditSinks: num.optional(),
    settings: z.object({
      applied: texts,
      needsRestart: z.array(z.object({ setting: text, reason: text })),
      overridden: z.array(z.object({ setting: text, by: text })),
    }).nullish(),
    configRejected: flag,
    warnings: texts.nullish(),
    errors: texts,
  }),
);

export const WorkspaceCreateReplySchema = accepting<WorkspaceCreateResponse>()(
  dataOf(z.object({ name: text, address: text })),
);

// tested strictly against null and undefined, so each accepts only the absence the code reads
const serveHostedWorkspace = accepting<
  Omit<HostedWorkspaceSummaryData, "reason">
>()(z.object({
  name: text,
  address: text,
  wanted: text.nullable(),
  state: text.nullable(),
  restarts: num.nullable(),
  owner: text.optional(),
}));

export const WorkspaceListReplySchema = accepting<WorkspaceListResponse>()(
  dataOf(z.object({ workspaces: z.array(serveHostedWorkspace) })),
);

export const WorkspaceGetReplySchema = accepting<WorkspaceGetResponse>()(
  dataOf(serveHostedWorkspace.extend({ reason: text.nullable() })),
);

// suspend, resume and rm read only the name
export const WorkspaceChangeReplySchema = accepting<WorkspaceChangeResponse>()(
  dataOf(z.object({ name: text })),
);

const modelJsonSchema = z.object({
  message: optText,
  properties: z.record(
    z.string(),
    z.object({
      // formatSchemaType tests only for undefined
      type: z.union([text, texts]).optional(),
      enum: z.array(z.unknown()).nullish(),
    }),
  ).nullish(),
  required: z.array(z.unknown()).nullish(),
});

const modelMethod = z.object({
  name: text,
  description: text,
  arguments: modelJsonSchema,
  kind: optText,
  kindSource: optText,
});

const modelDataOutputSpec = z.object({
  specName: text,
  kind: text,
  description: optText,
  contentType: optText,
  lifetime: optText,
});

export const ModelCreateReplySchema = dataOf(
  accepting<ModelCreateData>()(z.object({
    name: text,
    type: text,
    path: text,
    version: optText,
    globalArguments: modelJsonSchema.nullish(),
    methods: z.array(modelMethod).nullish(),
    missingGlobalArguments: texts.nullish(),
    tags: textMap.nullish(),
  })),
);

export const ModelDeleteReplySchema = dataOf(
  accepting<ModelDeleteData>()(z.object({
    name: text,
    type: text,
    expiredDataAutoCollected: optNum,
  })),
);

export const ModelLifecycleSetReplySchema = dataOf(
  accepting<ModelLifecycleSetData>()(z.object({
    modelId: text,
    modelName: text,
    modelType: text,
    state: text,
    previousState: z.string().nullable(),
    settledRunId: optText,
    clearedUnreadableIntent: flag,
  })),
);

export const ModelLifecycleHistoryReplySchema = dataOf(
  accepting<ModelLifecycleHistoryData>()(z.object({
    modelId: text,
    modelName: text,
    modelType: text,
    records: z.array(z.union([
      z.object({ version: num, unreadable: z.literal(true) }),
      z.object({
        version: num,
        state: text,
        previousState: z.string().nullable(),
        method: z.string().nullable(),
        setByHand: z.boolean(),
        transitionedAt: text,
        runId: optText,
        counts: z.record(z.string(), z.number()).nullish(),
        limited: z.literal(true).nullish(),
        chain: z.object({ id: text, depth: num }).nullish(),
      }),
    ])),
    nextBefore: optNum,
  })),
);

export const ModelEditReplySchema = dataOf(
  accepting<ModelEditData>()(z.object({
    path: text,
    name: text,
    type: text,
    editType: text,
    status: text,
    editor: optText,
    warnings: texts.nullish(),
  })),
);

const modelEvaluateItem = z.object({
  name: text,
  type: text,
  hadExpressions: flag,
  outputPath: optText,
  saved: flag,
});

export const ModelEvaluateReplySchema = dataOf(
  accepting<ModelEvaluateItemData | ModelEvaluateAllData>()(z.union([
    z.object({
      items: z.array(modelEvaluateItem),
      total: num,
      evaluated: num,
    }),
    // the renderer takes any reply with an items key for the list
    modelEvaluateItem.extend({ items: z.never().optional() }),
  ])),
);

export const ModelGetReplySchema = dataOf(
  accepting<ModelGetData>()(z.object({
    id: text,
    name: text,
    type: text,
    version: num,
    description: optText,
    tags: anyRecord,
    globalArguments: anyRecord,
    autoCreated: flag,
    typeVersion: optText,
    currentTypeVersion: optText,
    staleness: optText,
    globalArgumentsSchema: modelJsonSchema.nullish(),
    methods: z.array(modelMethod).nullish(),
    configuredMethods: z.record(z.string(), z.object({ arguments: anyRecord }))
      .nullish(),
    definition: anyRecord.nullish(),
  })),
);

/** a lease release reads only the behavior's type and id from model.get */
export const ModelIdentityReplySchema = dataOf(
  accepting<ModelGetData>()(z.object({ type: text, id: text })),
);

/** a promotion reads the server's item by id and checks which item answered */
export const PromotionModelGetReplySchema = dataOf(
  accepting<ModelGetData>()(z.object({
    id: text,
    name: text,
    type: text,
    definition: anyRecord.nullish(),
  })),
);

export const ModelMethodDescribeReplySchema = dataOf(
  accepting<ModelMethodDescribeData>()(z.object({
    modelName: text,
    modelType: text,
    version: text,
    method: modelMethod,
    dataOutputSpecs: z.array(modelDataOutputSpec).nullish(),
  })),
);

// printed whole as JSON in both output modes
export const ModelOutputGetReplySchema = dataOf(
  accepting<ModelOutputGetData>()(anyRecord),
);

export const ModelMethodHistoryLogsReplySchema = dataOf(
  accepting<MethodHistoryLogsCompletedData>()(
    z.discriminatedUnion("type", [
      z.object({ type: z.literal("log"), log: z.object({ lines: texts }) }),
      z.object({
        type: z.literal("no_log_file"),
        info: z.object({ outputId: text }),
      }),
      z.object({
        type: z.literal("empty_log"),
        info: z.object({ path: text }),
      }),
    ]),
  ),
);

export const ModelOutputLogsReplySchema = dataOf(
  accepting<ModelOutputLogsData>()(z.object({ lines: texts })),
);

export const ModelSearchReplySchema = dataOf(
  accepting<ModelSearchData>()(z.object({
    query: optText,
    results: z.array(z.object({
      id: text,
      name: text,
      type: text,
      description: z.string().optional(),
      tags: textMap.optional(),
      workspace: z.string().optional(),
      lifecycle: z.object({
        state: z.string().nullable(),
        noRecord: z.literal(true).optional(),
        reason: z.enum([
          "lifecycle_changed",
          "lifecycle_invalid",
          "lifecycle_transition_lost",
          "lifecycle_not_selected",
          "lifecycle_type_unloaded",
          "adopt_not_permitted",
        ]).optional(),
        pending: z.object({
          method: text,
          from: text,
          to: text,
          startedAt: text,
        }).optional(),
      }).optional(),
      autoCreated: z.literal(true).optional(),
    })),
    // each entry is read on its own, so a newer serve's code never fails the reply
    warnings: z.array(z.unknown()).optional(),
    state: z.array(z.string()).optional(),
    includesAuto: z.literal(true).optional(),
  })),
);

export const ReportDescribeReplySchema = dataOf(
  accepting<ReportDefinitionDetail>()(z.object({
    name: text,
    description: text,
    scope: text,
    labels: texts,
  })),
);

const storedReport = z.object({
  reportName: text,
  reportScope: text,
  modelName: text,
  modelType: text,
  version: num,
  createdAt: text,
  workflowName: optText,
  varySuffix: optText,
});

export const ReportGetReplySchema = dataOf(
  accepting<StoredReportDetail>()(storedReport.extend({ markdown: text })),
);

export const ReportSearchReplySchema = dataOf(
  accepting<{ reports: StoredReportSummary[] }>()(
    z.object({ reports: z.array(storedReport) }),
  ),
);

export const ReportTypeSearchReplySchema = dataOf(
  accepting<ReportTypeSearchData>()(z.object({
    query: optText,
    results: z.array(z.object({
      type: text,
      name: text,
      description: text,
      scope: text,
    })),
  })),
);

export const TypeDescribeReplySchema = dataOf(
  accepting<TypeDescribeData>()(z.object({
    type: z.object({ raw: text, normalized: text }),
    version: text,
    globalArguments: modelJsonSchema.nullish(),
    dataOutputSpecs: z.array(modelDataOutputSpec).nullish(),
    methods: z.array(modelMethod),
  })),
);

export const TypeSearchReplySchema = dataOf(
  accepting<TypeSearchData>()(z.object({
    query: optText,
    results: z.array(z.object({ raw: text, normalized: text })),
  })),
);

export const VaultAnnotateReplySchema = dataOf(
  accepting<VaultAnnotateData>()(z.object({
    vaultName: text,
    secretKey: text,
    cleared: flag,
    fieldsUpdated: texts,
  })),
);

export const VaultAuditTrailReplySchema = dataOf(
  accepting<VaultAuditTrailData>()(z.object({
    entries: z.array(z.object({
      action: optText,
      timestamp: text,
      vaultName: text,
      vaultType: text,
      secretKey: text,
      callerContext: text,
    })),
    returnedCount: num,
    truncated: flag,
  })),
);

export const VaultCreateReplySchema = dataOf(
  accepting<VaultCreateData>()(z.object({ name: text, typeName: text })),
);

export const VaultDeleteReplySchema = dataOf(
  accepting<VaultDeleteData>()(z.object({
    vaultName: text,
    secretKey: text,
    noOp: flag,
  })),
);

// vault get and describe print the reply whole as JSON, reading no field
export const VaultDescribeReplySchema = dataOf(
  accepting<VaultDescribeData>()(anyRecord),
);

export const VaultGetReplySchema = dataOf(
  accepting<VaultGetData>()(anyRecord),
);

// renamedFrom is tested against undefined only, so a null is refused
export const VaultEditReplySchema = dataOf(
  accepting<VaultEditData>()(z.object({
    status: text,
    name: text,
    type: text,
    path: text,
    editor: optText,
    repaired: flag,
    renamedFrom: text.optional(),
    secretsMoved: flag,
  })),
);

// a local edit's save to serve reads nothing from the reply
export const VaultEditSaveReplySchema = dataOf(
  accepting<VaultEditData>()(anyRecord),
);

export const VaultInspectReplySchema = dataOf(
  accepting<VaultInspectData>()(z.object({
    vaultName: text,
    secretKey: text,
    sizeBytes: num,
    sizeChars: num,
    supportsAnnotations: flag,
    hasAnnotation: flag,
    annotation: z.object({
      url: optText,
      notes: optText,
      labels: textMap.nullish(),
      updatedAt: text,
    }).nullish(),
    supportsRefreshHooks: flag,
    hasRefreshHook: flag,
    refreshHook: z.object({
      command: text,
      ttl: text,
      lastRefreshedAt: optText,
    }).nullish(),
  })),
);

export const VaultListKeysReplySchema = dataOf(
  accepting<VaultListKeysData>()(z.object({
    vaultName: text,
    vaultType: text,
    count: num,
    secretKeys: texts,
  })),
);

export const VaultMigrateReplySchema = dataOf(
  accepting<VaultMigrateData>()(z.object({
    vaultName: text,
    previousType: text,
    newType: text,
    secretsMigrated: num,
  })),
);

export const VaultPutReplySchema = z.object({
  data: accepting<VaultPutData>()(z.object({
    vaultName: text,
    secretKey: text,
    labels: textMap.nullish(),
  })),
  warnings: texts.nullish(),
});

// only that the value is a string is checked: a refusal names its path, never its value
export const VaultReadSecretReplySchema = dataOf(
  accepting<VaultReadSecretData>()(z.object({ value: text })),
);

export const VaultSearchReplySchema = dataOf(
  accepting<VaultSearchData>()(z.object({
    query: optText,
    results: z.array(z.object({ id: text, name: text, type: text })),
  })),
);

export const VaultTypeSearchReplySchema = dataOf(
  accepting<VaultTypeSearchData>()(z.object({
    query: optText,
    results: z.array(z.object({ type: text, name: text, description: text })),
  })),
);

const workflowFanOutGate = z.object({
  gate: text,
  job: text,
  selector: z.object({
    labels: textMap.nullish(),
    platform: text.optional(),
  }),
  members: z.array(z.object({
    worker: text,
    disposition: text,
    reason: text.optional(),
    batch: num.optional(),
  })),
  batches: z.array(texts),
  budget: z.object({ allowed: num.nullable(), used: num.optional() }),
  canary: z.object({
    lanes: z.array(z.object({
      worker: text,
      status: text,
      failedSteps: z.array(z.object({ step: text, error: text.optional() })),
      assertions: z.array(
        z.object({ step: text, severity: text, message: text }),
      ),
    })),
  }).nullish(),
  next: texts.optional(),
});

// canDecide and canCancel are told apart from absent, which an older serve sends
export const WorkflowApprovalsReplySchema = dataOf(
  accepting<WorkflowApprovalsData>()(z.object({
    approvals: z.array(z.object({
      workflowName: text,
      runId: text,
      stepName: text,
      suspendedAt: optText,
      prompt: optText,
      inputs: anyRecord,
      canDecide: z.boolean().optional(),
      canDecideReason: optText,
      canCancel: z.boolean().optional(),
      canResume: flag,
      parentRun: z.object({
        workflowName: text,
        runId: text,
        canResume: flag,
      }).nullish(),
      parentWaiting: flag,
      parentEnded: flag,
      parentMissing: flag,
      serveStarted: flag,
      fanOutGate: workflowFanOutGate.optional(),
    })).nullish(),
    expired: z.array(z.object({
      workflowName: text,
      runId: text,
      stepName: text,
      suspendedAt: text,
      timeoutSeconds: num,
      expiredAt: text,
      serveStarted: flag,
      canCancel: flag,
      parentRun: z.object({
        workflowName: text,
        runId: text,
        serveStarted: flag,
        canCancel: flag,
      }).nullish(),
      parentWaiting: flag,
    })).nullish(),
  })),
);

const workflowGateRefs = z.array(z.object({ jobName: text, stepName: text }));

export const WorkflowApproveReplySchema = dataOf(
  accepting<WorkflowApproveData>()(z.object({
    runId: text,
    workflowName: text,
    stepName: text,
    replayed: flag,
    decidedAt: optText,
    allGatesDecided: flag,
    ownerResumes: flag,
    autoResumed: flag,
    awaitingParent: z.object({
      workflowName: text,
      runId: text,
      // printed when the run's owner resumes it, not this client
      resumeCommand: text,
    }).nullish(),
    pendingGates: z.object({
      approvals: workflowGateRefs,
      signalWaits: workflowGateRefs,
      nestedRuns: workflowGateRefs,
    }).nullish(),
  })),
);

const workflowNestedRuns = z.array(
  z.object({ runId: text, workflowName: text }),
)
  .nullish();

export const WorkflowRecoverReplySchema = dataOf(
  accepting<WorkflowRecoverData>()(z.discriminatedUnion("outcome", [
    z.object({
      outcome: z.literal("assessed"),
      workflowName: text,
      assessment: z.object({
        canAutoRecover: z.boolean(),
        reason: optText,
        guardedSteps: texts,
        unguardedSteps: texts,
        runId: optText,
        workflowId: optText,
        fingerprintMismatch: flag,
      }),
    }),
    z.object({
      outcome: z.literal("recovered"),
      workflowName: text,
      runId: text,
      resumesOnServe: flag,
      waits: flag,
      tookOverFrom: optText,
    }),
  ])),
);

export const WorkflowRejectReplySchema = dataOf(
  accepting<WorkflowRejectData>()(z.object({
    workflowName: text,
    stepName: text,
    replayed: flag,
    decidedAt: optText,
    detachedNestedRuns: workflowNestedRuns,
    cancelledNestedRuns: workflowNestedRuns,
    stopRequestedNestedRuns: workflowNestedRuns,
    awaitingParent: z.object({ workflowName: text, runId: text }).nullish(),
    fanOutHeld: z.object({ jobName: text, held: texts, reason: text })
      .optional(),
  })),
);

export const WorkflowCreateReplySchema = dataOf(
  accepting<WorkflowCreateData>()(z.object({
    name: text,
    path: text,
    jobs: z.array(z.object({
      name: text,
      description: text,
      steps: z.array(
        z.object({ name: text, taskType: text, description: text }),
      ).nullish(),
    })).nullish(),
  })),
);

export const WorkflowDeleteReplySchema = dataOf(
  accepting<WorkflowDeleteData>()(
    z.object({ name: text, runsDeleted: optNum }),
  ),
);

export const WorkflowDeletePartSchema = z.object({
  deleted: num,
  total: num,
});

export const WorkflowEditReplySchema = dataOf(
  accepting<WorkflowEditData>()(z.object({
    name: text,
    path: text,
    status: optText,
    editor: optText,
    repaired: flag,
  })),
);

const workflowEvaluated = z.object({
  name: text,
  hadExpressions: flag,
  forEachExpanded: flag,
  outputPath: optText,
  saved: flag,
  jobs: z.array(z.object({ steps: z.array(z.object({ name: text })) }))
    .nullish(),
});

// the renderer takes a reply with items for a listing of every workflow
export const WorkflowEvaluateReplySchema = dataOf(
  accepting<WorkflowEvaluateItemData | WorkflowEvaluateAllData>()(z.union([
    z.object({ items: z.array(workflowEvaluated), total: num, evaluated: num }),
    workflowEvaluated,
  ])),
);

// only the graph view reads the jobs; the default view prints the reply as sent
export const WorkflowGetReplySchema = dataOf(
  accepting<WorkflowGetData>()(z.object({
    name: text,
    jobs: z.array(z.object({
      name: text,
      dependsOn: z.array(z.object({ job: text })),
      steps: z.array(z.object({
        name: text,
        dependsOn: z.array(z.object({ step: text })),
        task: z.object({ type: text }),
      })),
    })),
    definition: anyRecord.nullish(),
  })),
);

export const PromotionWorkflowGetReplySchema = dataOf(
  accepting<WorkflowGetData>()(z.object({
    id: text,
    name: text,
    definition: anyRecord.nullish(),
  })),
);

/** the serve looks a name up before an id, so a pause says which workflow it paused */
export const PromotionSchedulePauseReplySchema = accepting<
  WorkflowSchedulePauseResponse
>()(dataOf(z.object({ workflowId: text, workflowName: text })));

/** settling a pause matches on the id and needs to know whether one holds */
export const PromotionScheduleListReplySchema = dataOf(z.object({
  schedules: z.array(
    accepting<WorkflowScheduleListEntry>()(z.object({
      workflowId: text,
      workflowName: text,
      schedule: text.nullable(),
      paused: z.boolean(),
    })),
  ),
}));

export const WorkflowHistoryLogsReplySchema = dataOf(
  accepting<WorkflowHistoryLogsCompletedData>()(
    z.discriminatedUnion("type", [
      z.object({
        type: z.literal("log"),
        log: z.object({ lines: texts, path: optText }),
      }),
      z.object({
        type: z.literal("no_log_file"),
        info: z.object({ runId: text, workflowName: optText }),
      }),
      z.object({
        type: z.literal("empty_log"),
        info: z.object({ path: text, runId: optText, workflowName: optText }),
      }),
    ]),
  ),
);

export const WorkflowSchedulePauseReplySchema = accepting<
  WorkflowSchedulePauseResponse
>()(dataOf(z.object({
  workflowName: text,
  schedule: text,
  reason: text.optional(),
  pausedBy: text,
  until: text.optional(),
  replaced: flag,
})));

export const WorkflowScheduleResumeReplySchema = accepting<
  WorkflowScheduleResumeResponse
>()(dataOf(z.object({ workflowName: text, wasPaused: flag })));

export const WorkflowSchemaReplySchema = dataOf(
  accepting<WorkflowSchemaData>()(anyRecord),
);

export const WorkflowSearchReplySchema = dataOf(
  accepting<WorkflowSearchData>()(z.object({
    query: optText,
    results: z.array(z.object({
      id: text,
      name: text,
      description: optText,
      jobCount: num,
      tags: textMap.optional(),
      references: z.object({
        definitions: z.array(text),
        types: z.array(text),
        workflows: z.array(text),
      }).optional(),
      typesFromDefinitions: z.array(text).optional(),
      dynamicReferences: z.boolean().optional(),
      workspace: z.string().optional(),
    })),
    warnings: z.array(z.unknown()).optional(),
  })),
);

const workflowSignalReceipt = z.object({ id: text, receivedAt: text });

// a reply of none of the three kinds is newer than this build, which the command reports
export const WorkflowSignalReplySchema = accepting<WorkflowSignalResponse>()(
  z.object({
    data: z.object({
      waitId: text,
      signal: workflowSignalReceipt,
      duplicate: flag,
      key: text.optional(),
      scope: text.optional(),
      workflowId: text.optional(),
      workflowName: text.optional(),
      runId: text.optional(),
      jobName: text.optional(),
      stepName: text.optional(),
      awaitingResume: flag,
      runRecordAvailable: flag,
      nestedRuns: z.enum(["finished", "unread"]).optional(),
      resumeCommand: text.optional(),
      taken: flag,
    }).optional(),
    pending: z.object({
      signal: workflowSignalReceipt,
      heldUntil: text,
      heldForRun: flag,
      duplicate: flag,
      key: text.optional(),
      scope: text.optional(),
      workflowName: text.optional(),
      lastWait: z.object({
        settledAs: text,
        settledAt: text,
        receipt: z.object({ id: text }).nullish(),
      }).nullish(),
    }).optional(),
    accepted: z.object({ signal: workflowSignalReceipt, duplicate: flag })
      .optional(),
    started: z.object({
      signal: workflowSignalReceipt,
      duplicate: flag,
      key: text,
      scope: text.optional(),
      workflowId: text,
      workflowName: text,
      runId: text,
    }).optional(),
  }),
);

const workflowCatchUp = z.object({ policy: text, maxDelay: text.optional() })
  .nullish();

export const WorkflowTriggerGetReplySchema = accepting<
  WorkflowTriggerGetResponse
>()(dataOf(z.object({
  workflowName: text,
  builtIn: z.object({
    schedule: optText,
    timezone: optText,
    inputs: anyRecord,
    catchUp: workflowCatchUp,
  })
    .nullish(),
  override: z.object({
    schedule: optText,
    timezone: optText,
    inputs: anyRecord.nullish(),
    catchUp: workflowCatchUp,
  }).nullish(),
  effective: z.object({
    schedule: optText,
    timezone: optText,
    inputs: anyRecord,
    catchUp: workflowCatchUp,
  }),
  signal: z.object({ key: text, scope: text.optional(), inputs: anyRecord })
    .optional(),
})));

export const WorkflowTriggerSetReplySchema = accepting<
  WorkflowTriggerSetResponse
>()(dataOf(z.object({
  workflowName: text,
  entry: z.object({
    schedule: optText,
    timezone: optText,
    inputs: anyRecord.nullish(),
    catchUp: workflowCatchUp,
  }),
})));

// the command prints the workflow name it was given, not the reply's
export const WorkflowTriggerRemoveReplySchema = accepting<
  WorkflowTriggerRemoveResponse
>()(dataOf(anyRecord));

const workflowValidated = z.object({
  workflowName: text,
  validations: z.array(z.object({
    name: text,
    passed: z.boolean(),
    warning: flag,
    error: optText,
  })),
  totalWarnings: optNum,
  passed: z.boolean(),
});

// the renderer takes a reply with workflows for a validation of every workflow
export const WorkflowValidateReplySchema = dataOf(
  accepting<WorkflowValidateData | WorkflowValidateAllData>()(z.union([
    z.object({
      workflows: z.array(workflowValidated),
      totalPassed: num,
      totalWarnings: optNum,
      pulledWorkflowsSkipped: optNum,
      passed: z.boolean(),
    }),
    workflowValidated,
  ])),
);

// pending is told apart from absent, which a serve from before --pending sends
export const WorkflowWaitsReplySchema = dataOf(
  accepting<WorkflowWaitsData>()(z.object({
    waits: z.array(z.object({
      waitId: text,
      workflowName: text,
      runId: text,
      stepName: text,
      key: text.optional(),
      scope: text.optional(),
      deadline: text,
      expired: flag,
      nextCommand: text,
      signalByKeyCommand: text.optional(),
    })).nullish(),
    unreadableWaits: z.array(z.object({
      workflowName: text,
      runId: text,
      stepName: text,
      nextCommand: text,
    })).nullish(),
    pending: z.array(z.object({
      workflowName: text,
      key: text,
      scope: text.optional(),
      receiptId: text,
      receivedAt: text,
      heldUntil: text,
      submittedBy: text,
    })).optional(),
  })),
);
