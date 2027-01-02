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

import type { ServerRequest } from "../protocol.ts";
import type { ServerRequestType } from "../request_dispatch.ts";
import type { KeptEnd } from "./reply_limit.ts";

type PayloadOf<T extends ServerRequestType> =
  Extract<ServerRequest, { type: T }> extends { payload?: infer P }
    ? NonNullable<P>
    : Record<never, never>;

type FieldOf<T extends ServerRequestType> = Extract<
  keyof PayloadOf<T>,
  string
>;

export interface ExposedRequest<Field extends string = string> {
  readonly access: "read";
  readonly tool: string;
  readonly description: string;
  readonly args?: { readonly [F in Field]?: string };
  /** arguments the request leaves optional that an agent must give */
  readonly required?: readonly Field[];
  readonly leaveOut?: readonly Field[];
  readonly fixed?: { readonly [F in Field]?: unknown };
  readonly defaults?: { readonly [F in Field]?: unknown };
  /** reply fields that cost tokens and answer nothing; `*` is every list entry */
  readonly dropFromReply?: readonly string[];
  readonly maxReplyBytes?: number;
  readonly keep?: KeptEnd;
}

export interface WithheldRequest {
  readonly access: "withheld";
  readonly reason: string;
}

type RequestCatalog = {
  readonly [T in ServerRequestType]:
    | ExposedRequest<FieldOf<T>>
    | WithheldRequest;
};

const withheld = (reason: string): WithheldRequest => ({
  access: "withheld",
  reason,
});

const WRITES = withheld("it changes something, and an agent only reads");
const RUNS_CODE = withheld("it can run or save something while evaluating");
const SECRETS = withheld("vaults and credentials are never an agent's to see");
const PEOPLE = withheld("it shows other people's rights, sessions or actions");
const OPERATIONS = withheld(
  "it is for operating the server, not for questions about the repo",
);
const FILES = withheld("it reads files, which no grant on data covers");
const STREAMS = withheld("it streams, so it has no one answer");
const ANSWERED_ELSEWHERE = withheld("another tool answers the same question");
const NOT_OFFERED = withheld("no question an agent answers needs it yet");

const BEHAVIOR = "The behavior's name or id.";
const BEHAVIOR_TYPE =
  "The behavior's type, when behaviors of several types share the name.";
const WORKFLOW = "The workflow's name or id.";
const WORKFLOW_NAME = "The workflow's name.";
const RUN = "The run's full id.";
const SINCE =
  "At or after this time: ISO 8601, or how long ago, such as 1h or 7d.";
const UNTIL = "Before this time, written as since is.";
const LIMIT = "At most this many results.";
const OFFSET = "Skip this many results, to page.";
const TAIL = "How many of the last lines to read.";

const DEFAULT_RESULTS = 25;
const DEFAULT_TAIL = 100;
const LOG_REPLY_BYTES = 16 * 1024;

/**
 * decides which requests an agent is offered; its ceiling and its caller's
 * grants decide what each call may read
 */
export const REQUEST_CATALOG: RequestCatalog = {
  "data.query": {
    access: "read",
    tool: "data_query",
    description:
      "Filter data with a CEL predicate over each item's name, modelName, modelType, specName, dataType, tags, attributes, content, createdAt, version, workflowName and workflowRunId. The best tool for finding data by its values. Only the latest versions, unless the predicate names version or isLatest. Use select to return just the fields you need, or content for data that isn't JSON.",
    args: {
      predicate:
        'A CEL expression each item must satisfy, such as modelName == "deploy" && attributes.status == "failed".',
      select:
        'A CEL expression returned for each match instead of the whole item, such as attributes.status or {"name": name, "status": attributes.status}.',
      sort: "Sort by createdAt, size or tags.<key>. Needed to use cursor.",
      cursor: "nextCursor from the previous page of the same sorted query.",
      limit: LIMIT,
    },
    defaults: { limit: DEFAULT_RESULTS },
    dropFromReply: [
      "data.predicate",
      // repeats attributes; select returns it for data that has none
      "data.results.*.content",
      ...[
        "id",
        "path",
        "namespace",
        "modelId",
        "isLatest",
        "lifetime",
        "garbageCollection",
        "ownerRef",
        "ownerType",
        "streaming",
        "lifecycle",
        "contentType",
        "size",
      ].map((field) => `data.results.*.${field}`),
    ],
  },
  "data.search": {
    access: "read",
    tool: "data_search",
    description:
      "Find data items by text and filters: metadata only, with no content. Use data_query to filter by an item's values.",
    args: {
      query: "Text to match in names, types and owners.",
      type: "Only data of this type, such as resource, log or file.",
      model: "Only data this behavior wrote, by name or id.",
      workflow: "Only data written by runs of this workflow.",
      run: "Only data written by this run, by id.",
      since: SINCE,
      tags: "Only data carrying all of these tags.",
      limit: LIMIT,
    },
    leaveOut: [
      "contentType",
      "output",
      "streaming",
      "lifetime",
      "lifecycle",
      "ownerType",
    ],
    defaults: { limit: DEFAULT_RESULTS },
  },
  "data.get": {
    access: "read",
    tool: "data_get",
    description:
      "Read one data item with its content, by the behavior or the workflow that wrote it.",
    args: {
      dataName: "The data item's name.",
      modelIdOrName: `${BEHAVIOR} Give this or workflowName.`,
      modelType: BEHAVIOR_TYPE,
      workflowName: "The workflow whose run wrote it.",
      runId:
        "With workflowName, the workflow run that wrote it; the latest if left out. Refused with modelIdOrName: behavior_run_data reads what one behavior run wrote.",
      version: "The version to read. The latest if left out.",
    },
    leaveOut: ["includeContent"],
    fixed: { includeContent: true },
    dropFromReply: [
      "data.contentPath",
      "data.warnings",
      "data.checksum",
      "data.ownerDefinition",
      "data.replacementQuery",
      "data.latestRunQuery",
    ],
  },
  "data.list": {
    access: "read",
    tool: "data_list",
    description:
      "List the data a behavior or a workflow's run holds, grouped by type.",
    args: {
      modelIdOrName: `${BEHAVIOR} Give this or workflowName.`,
      modelType: BEHAVIOR_TYPE,
      workflowName: WORKFLOW_NAME,
      runId:
        "With workflowName, one of its runs; the latest if left out. Refused with modelIdOrName.",
      typeFilter: "Only data of this type, such as resource or log.",
    },
  },
  "data.versions": {
    access: "read",
    tool: "data_versions",
    description:
      "List one data item's versions and when each was written. Read one with data_get to see what changed.",
    args: {
      modelIdOrName: BEHAVIOR,
      modelType: BEHAVIOR_TYPE,
      dataName: "The data item's name.",
    },
  },
  "model.search": {
    access: "read",
    tool: "behavior_search",
    description:
      "Find behaviors by name, type, description or tag. A behavior is a configured thing in this repo that has methods and data.",
    args: {
      query: "Words to match. Leave it out to list every behavior.",
      state: "Only behaviors in one of these lifecycle states.",
      includeAuto:
        "Also search behaviors created by running a type; a search by state always does.",
    },
    // adopt runs the type's own code
    leaveOut: ["adopt", "includeInternal"],
  },
  "model.get": {
    access: "read",
    tool: "behavior_get",
    description:
      "Describe one behavior: its type, arguments, methods with their inputs, and lifecycle state.",
    args: { modelIdOrName: BEHAVIOR },
    leaveOut: ["withDefinition", "withLifecycleGraph"],
    dropFromReply: [
      "data.methods.*.arguments.$schema",
      "data.methods.*.kindSource",
    ],
  },
  "model.method.describe": {
    access: "read",
    tool: "behavior_method_describe",
    description: "Describe one method of a behavior: what it does and takes.",
    args: { modelIdOrName: BEHAVIOR, methodName: "The method's name." },
  },
  "model.lifecycle.history": {
    access: "read",
    tool: "behavior_lifecycle_history",
    description:
      "The lifecycle states a behavior has been in, newest first, and what moved it.",
    args: {
      modelIdOrName: BEHAVIOR,
      limit: LIMIT,
      before: "Only entries before this version, to page.",
    },
    defaults: { limit: DEFAULT_RESULTS },
  },
  "model.type.search": {
    access: "read",
    tool: "behavior_type_search",
    description: "List the behavior types this server knows, by name.",
    // serve answers every type whatever the query
    leaveOut: ["query"],
  },
  "model.type.describe": {
    access: "read",
    tool: "behavior_type_describe",
    description:
      "Describe a behavior type: its arguments, methods and the data it writes.",
    args: { typeArg: "The type, such as @acme/service." },
  },
  "execution.search": {
    access: "read",
    tool: "run_search",
    description:
      "Find workflow runs, and runs of behaviors started on their own, newest first. The best tool for what ran or failed across the repo. It leaves out behavior runs made by a workflow's step or by another behavior's method, such as an agent's: use behavior_run_search for when a behavior last ran. If the reply has behaviorRuns, some behavior runs are missing from it: ask again.",
    args: {
      kinds: 'Only "workflow" or only "behavior" runs. Both if left out.',
      query: "Text to match in the workflow's or behavior's name.",
      since: SINCE,
      until: UNTIL,
      statuses: "Only runs with one of these statuses, such as failed.",
      workflows: "Only runs of these workflows, by exact name.",
      triggerSources: "Only workflow runs started this way, such as schedule.",
      limit: "At most this many results, up to 100.",
      offset: OFFSET,
    },
    leaveOut: ["timeline"],
    defaults: { limit: DEFAULT_RESULTS },
  },
  "model.output.search": {
    access: "read",
    tool: "behavior_run_search",
    description:
      "Find finished runs of behaviors' methods, newest first, whatever started them: on their own, by a workflow's step or by another behavior's method (triggeredBy says which). The best tool for when a behavior last ran.",
    args: {
      model: "Only runs of this behavior, by name or id.",
      since: SINCE,
      until: UNTIL,
      limit: LIMIT,
    },
    // serve answers every run whatever the query
    leaveOut: ["query"],
    defaults: { limit: DEFAULT_RESULTS },
  },
  "model.output.get": {
    access: "read",
    tool: "behavior_run_get",
    description:
      "One behavior run: its method, status, error and the data it wrote. Use it to find out why a run failed.",
    args: {
      outputIdOrModelName:
        "The run's id, or a behavior's name for its latest run.",
    },
    dropFromReply: ["data.error.stack", "data.logFile"],
  },
  "model.output.data": {
    access: "read",
    tool: "behavior_run_data",
    description: "Read data one behavior run wrote.",
    args: {
      outputIdArg: RUN,
      name: "The data item's name, when the run wrote several.",
      field: "Only this field of it.",
      version: "The version to read.",
    },
  },
  "model.method.history.logs": {
    access: "read",
    tool: "behavior_run_logs",
    description: "The last lines a finished behavior run printed.",
    args: {
      outputIdOrModelName:
        "The run's id, or a behavior's name for its latest run.",
      tail: TAIL,
    },
    defaults: { tail: DEFAULT_TAIL },
    maxReplyBytes: LOG_REPLY_BYTES,
    keep: "end",
  },
  "workflow.search": {
    access: "read",
    tool: "workflow_search",
    description:
      "Find workflows by name, description or tag. A workflow is a graph of steps that run behaviors' methods.",
    args: {
      query:
        "Words that must all match. Filters: tag:key=value, and uses:x for workflows that call the behavior, type or workflow x. Leave it out to list every workflow.",
      hasGuidance: "Only workflows with guidance on when to use them.",
      limit: LIMIT,
      offset: OFFSET,
    },
    defaults: { limit: DEFAULT_RESULTS },
  },
  "workflow.get": {
    access: "read",
    tool: "workflow_get",
    description:
      "Describe one workflow: its inputs, jobs, steps, triggers and guidance.",
    args: { workflowIdOrName: WORKFLOW },
    leaveOut: ["withDefinition", "withRunRetention"],
    dropFromReply: ["data.path"],
  },
  "workflow.run.search": {
    access: "read",
    tool: "workflow_run_search",
    description:
      "Find workflow runs by their inputs, tags or trigger, newest first. run_search also lists runs of behaviors started on their own.",
    args: {
      query: "Text to match.",
      since: SINCE,
      until: UNTIL,
      statuses: "Only runs with one of these statuses, such as failed.",
      workflows: "Only runs of these workflows, by exact name.",
      triggerSources: "Only runs started this way, such as schedule.",
      tags: "Only runs carrying all of these tags.",
      inputs: "Only runs given these inputs.",
      limit: LIMIT,
      offset: OFFSET,
    },
    leaveOut: ["status", "workflow", "triggerSource"],
    defaults: { limit: DEFAULT_RESULTS },
  },
  "workflow.history.get": {
    access: "read",
    tool: "workflow_run_get",
    description:
      "One workflow run: its status, jobs, steps and each step's error. Use it to find out why a run failed.",
    args: {
      workflowIdOrName:
        "The run's id, or a workflow's name for its latest run.",
    },
    leaveOut: ["allAttributes", "exactRun"],
    dropFromReply: ["data.path"],
  },
  "workflow.history.logs": {
    access: "read",
    tool: "workflow_run_logs",
    description: "The last lines of a workflow run's log.",
    args: {
      runIdOrWorkflow: "The run's id, or a workflow's name for its latest run.",
      tail: TAIL,
    },
    defaults: { tail: DEFAULT_TAIL },
    maxReplyBytes: LOG_REPLY_BYTES,
    keep: "end",
  },
  "workflow.approvals": {
    access: "read",
    tool: "workflow_approval_list",
    description: "The approval gates that runs are waiting at now.",
  },
  "workflow.waits": {
    access: "read",
    tool: "workflow_wait_list",
    description: "The signals that runs are waiting for now.",
    args: {
      includeSignalled: "Also list waits already answered.",
      includePending: "Also list signals held for a run's next wait.",
    },
  },
  "report.search": {
    access: "read",
    tool: "report_search",
    description: "Find reports that behaviors and workflows have produced.",
    args: {
      query: "Text to match.",
      model: "Only this behavior's reports.",
      workflow: "Only this workflow's reports.",
      labels: "Only reports with these labels.",
    },
    leaveOut: ["scope", "type"],
  },
  "report.get": {
    access: "read",
    tool: "report_get",
    description: "Read one report.",
    args: {
      reportName: "The report's name, from report_search.",
      model: "The behavior it is about.",
      workflow: "The workflow it is about.",
      version: "The version to read. The latest if left out.",
      variant: "The variant, when the report has several.",
    },
  },
  "report.type.search": {
    access: "read",
    tool: "report_type_search",
    description: "List the kinds of report this server can produce.",
    // serve answers every kind whatever the query
    leaveOut: ["query"],
  },
  "report.describe": {
    access: "read",
    tool: "report_type_describe",
    description: "Describe one kind of report: what it covers and its scope.",
    args: { reportName: "The report type's name." },
  },
  "access.can-i": {
    access: "read",
    tool: "access_can_i",
    description:
      "Whether the person asking may do one thing (callerMay), and whether you may do it for them (agentMay): yes, no, or depends when only the request itself can settle it. It covers no one else.",
    args: {
      action: "read, write, run, approve, signal, tag or admin.",
      resource:
        "What it is done to, as kind:name, such as workflow:deploy or data:*.",
      method: "With a behavior, the method to run.",
    },
    required: ["action", "resource"],
  },

  "workflow.run": WRITES,
  "workflow.approve": WRITES,
  "workflow.reject": WRITES,
  "workflow.signal": WRITES,
  "workflow.resume": WRITES,
  "workflow.recover": WRITES,
  "workflow.cancel": WRITES,
  "workflow.create": WRITES,
  "workflow.create_from_draft": WRITES,
  "workflow.delete": WRITES,
  "workflow.edit": WRITES,
  "workflow.trigger.set": WRITES,
  "workflow.trigger.remove": WRITES,
  "workflow.schedule.pause": WRITES,
  "workflow.schedule.resume": WRITES,
  "model.method.run": WRITES,
  "model.create": WRITES,
  "model.delete": WRITES,
  "model.edit": WRITES,
  "model.lifecycle.set": WRITES,
  "data.delete": WRITES,
  "data.rename": WRITES,
  "data.gc": WRITES,
  "data.prune": WRITES,
  "run.gc": WRITES,
  "run.doctor": WRITES,
  "extension.install": WRITES,
  "extension.pull": WRITES,
  "extension.rm": WRITES,
  "extension.update": WRITES,
  cancel: WRITES,

  "model.evaluate": RUNS_CODE,
  "workflow.evaluate": RUNS_CODE,
  "model.validate": RUNS_CODE,
  "workflow.validate": RUNS_CODE,

  "vault.get": SECRETS,
  "vault.put": SECRETS,
  "vault.create": SECRETS,
  "vault.edit": SECRETS,
  "vault.delete": SECRETS,
  "vault.describe": SECRETS,
  "vault.inspect": SECRETS,
  "vault.list-keys": SECRETS,
  "vault.search": SECRETS,
  "vault.annotate": SECRETS,
  "vault.audit-trail": SECRETS,
  "vault.read-secret": SECRETS,
  "vault.type.search": SECRETS,
  "vault.migrate": SECRETS,
  "access.token.list": SECRETS,
  "access.token.mint": SECRETS,
  "access.token.reveal": SECRETS,
  "access.token.revoke": SECRETS,
  "access.token.rotate": SECRETS,
  "worker.token.create": SECRETS,
  "worker.token.list": SECRETS,
  "worker.token.reveal": SECRETS,
  "worker.token.revoke": SECRETS,
  "worker.token.rotate": SECRETS,
  "federation.token.create": SECRETS,
  "federation.token.list": SECRETS,
  "federation.token.revoke": SECRETS,
  "workspace.sign-in": SECRETS,

  "access.grant.list": PEOPLE,
  "access.group.list": PEOPLE,
  "access.group.list-idp": PEOPLE,
  "access.check": PEOPLE,
  "access.integration.list": PEOPLE,
  "access.delegation.list": PEOPLE,
  "access.delegation.end": PEOPLE,
  "audit.timeline": PEOPLE,
  "audit.query": PEOPLE,
  "audit.verify": PEOPLE,
  "audit.export": PEOPLE,
  "audit.alerts": PEOPLE,
  "audit.report": PEOPLE,
  "audit.rotate-key": PEOPLE,
  "audit.subscribe": PEOPLE,
  "audit.unsubscribe": PEOPLE,

  "file.read": FILES,
  "file.list": FILES,

  "commits.subscribe": STREAMS,
  "commits.head": STREAMS,
  "data.subscribe": STREAMS,
  "run.attach": STREAMS,

  "workflow.schema": withheld(
    "it answers with the whole workflow file format, too long for a reply; workflow_get gives one workflow's inputs",
  ),

  "model.output.logs": ANSWERED_ELSEWHERE,
  "model.method.history.get": ANSWERED_ELSEWHERE,
  "model.method.history.search": ANSWERED_ELSEWHERE,
  "workflow.history.search": ANSWERED_ELSEWHERE,

  "model.usage.summary": NOT_OFFERED,
  "workflow.run.summary": NOT_OFFERED,
  "workflow.schedule.list": NOT_OFFERED,
  "workflow.trigger.get": NOT_OFFERED,
  summarise: NOT_OFFERED,
  "extension.list": NOT_OFFERED,
  "extension.search": NOT_OFFERED,
  "extension.info": NOT_OFFERED,
  "extension.outdated": NOT_OFFERED,

  "server.version": OPERATIONS,
  "connection.ping": withheld(
    "it only shows a client that its own connection is alive",
  ),
  "serve.config": OPERATIONS,
  "serve.reload": OPERATIONS,
  "access.reload": OPERATIONS,
  "run.history": OPERATIONS,
  "cluster.instances": OPERATIONS,
  "host.get": OPERATIONS,
  "worker.list": OPERATIONS,
  "worker.queue.list": OPERATIONS,
  "worker.lease.list": OPERATIONS,
  "worker.verify": OPERATIONS,
  "worker.prune": OPERATIONS,
  "workspace.create": OPERATIONS,
  "workspace.list": OPERATIONS,
  "workspace.get": OPERATIONS,
  "workspace.suspend": OPERATIONS,
  "workspace.resume": OPERATIONS,
  "workspace.delete": OPERATIONS,
  "workspace.log": OPERATIONS,
  "datastore.status": OPERATIONS,
  "datastore.setup.extension": OPERATIONS,
  "datastore.claim": OPERATIONS,
  "datastore.release": OPERATIONS,
  "datastore.history.compact": OPERATIONS,
  "datastore.log": OPERATIONS,
  "datastore.namespace.list": OPERATIONS,
  "app.list": OPERATIONS,
  "app.launch": OPERATIONS,
  "app.approve": OPERATIONS,
  "app.revoke": OPERATIONS,
  "doctor.vaults": OPERATIONS,
  "doctor.datastores": OPERATIONS,
  "doctor.secrets": OPERATIONS,
  "doctor.workflows": OPERATIONS,
  "doctor.extensions": OPERATIONS,
  "federation.member.list": OPERATIONS,
  "federation.member.get": OPERATIONS,
  "federation.member.remove": OPERATIONS,
  "federation.share.list": OPERATIONS,
  "federation.share.get": OPERATIONS,
  "federation.link.get": OPERATIONS,
};

export interface CatalogTool extends ExposedRequest {
  readonly request: ServerRequestType;
}

export const CATALOG_TOOLS: readonly CatalogTool[] = Object.entries(
  REQUEST_CATALOG as Readonly<
    Record<string, ExposedRequest | WithheldRequest>
  >,
).flatMap(([request, entry]) =>
  entry.access === "withheld"
    ? []
    : [{ ...entry, request: request as ServerRequestType }]
);
