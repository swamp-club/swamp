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
} from "./protocol.ts";
import type {
  DataListData,
  WorkflowDataListData,
} from "../libswamp/data/list.ts";
import type { DatastoreStatusData } from "../libswamp/datastores/status.ts";
import type { DatastoreSetupData } from "../libswamp/datastores/setup.ts";
import type { DoctorDatastoresData } from "../libswamp/datastores/doctor_datastores.ts";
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

// Only what a command or renderer dereferences is required, so a reply an older
// serve sends still passes; the reply itself is used, never zod's copy.

type Mutable<T> = T extends readonly (infer U)[] ? Mutable<U>[]
  : T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> }
  : T;

/** fails to compile when the schema would refuse a value of T */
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
  progress: z.array(progress).nullish(),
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
export const DoctorExtensionsReplySchema = dataOf(z.object({
  overallStatus: z.enum(["pass", "fail"]),
  registries: z.object({
    model: registry,
    vault: registry,
    datastore: registry,
    report: registry,
    webhook: registry,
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
  rescanSkipped: z.object({ reason: text }).nullish(),
  recentTransitions: z.array(z.object({
    source: z.object({ canonicalPath: text }),
    fromState: optText,
    toState: text,
    reason: text,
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
}));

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
  z.object({ events: z.array(anyRecord), cursor: optText }),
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

export const ExtensionUpdateReplySchema = z.object({
  data: accepting<ExtensionUpdateResult>()(z.object({
    extensions: z.array(z.object({ name: text, status: text })),
    summary: z.object({ keptWithCollision: optNum }),
  })),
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
