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

import type { SecretRedactor } from "../secrets/mod.ts";
import type { Logger } from "@logtape/logtape";
import type { DataHandle } from "../models/model.ts";
import type { DataArtifactRef } from "../models/model_output.ts";
import type { DefinitionRepository } from "../definitions/repositories.ts";
import type { UnifiedDataRepository } from "../data/repositories.ts";
import {
  executeReports,
  type ReportEventCallback,
  type ReportFilterOptions,
  selectedReportNames,
} from "../reports/report_execution_service.ts";
import { reportRegistry } from "../reports/report_registry.ts";
import type { WorkflowReportContext } from "../reports/report_context.ts";
import { BUILTIN_WORKFLOW_REPORTS } from "../reports/builtin/mod.ts";
import { ModelType } from "../models/model_type.ts";
import type { Workflow } from "./workflow.ts";
import type { WorkflowExecutionEvent } from "./execution_events.ts";
import type { StepSkipReasonData } from "./workflow_run.ts";

export interface WorkflowStepExecutionDetail {
  jobName: string;
  stepName: string;
  taskType: string;
  modelName: string;
  modelType: string;
  methodName: string;
  status: "succeeded" | "failed" | "skipped";
  dataHandles: DataHandle[];
  methodArgs: Record<string, unknown>;
  modelId: string;
  globalArgs: Record<string, unknown>;
  errorMessage?: string;
  skipReason?: StepSkipReasonData;
}

export interface WorkflowReportArgs {
  workflow: Workflow;
  workflowRunId: string;
  workflowStatus: "succeeded" | "failed";
  inputs?: Record<string, unknown>;
  stepExecutions: WorkflowStepExecutionDetail[];
  reportFilterOptions: ReportFilterOptions;
  repoDir: string;
  runLogger: Logger;
  unifiedDataRepo: UnifiedDataRepository;
  definitionRepository: DefinitionRepository;
  emitEvent?: (event: WorkflowExecutionEvent) => void;
  /** masks what the events show; the stored report keeps its content */
  redactor: SecretRedactor | undefined;
}

/**
 * errors in report execution are swallowed and logged so a broken report cannot
 * mask the workflow result
 */
export class WorkflowReportRunner {
  /** the workflow-scope reports runFor would run or fail for these options */
  async selectedReports(
    workflow: Workflow,
    reportFilterOptions: ReportFilterOptions,
  ): Promise<string[]> {
    if (reportRegistry.getAll().length === 0) return [];
    return await selectedReportNames(
      reportRegistry,
      "workflow",
      workflow.reportSelection,
      reportFilterOptions,
      undefined,
      BUILTIN_WORKFLOW_REPORTS,
    );
  }

  /**
   * a built-in workflow report only counts a step's handles; a built-in that
   * reads their attributes must not be registered with registerBuiltIn
   */
  async readsHandleAttributes(
    workflow: Workflow,
    reportFilterOptions: ReportFilterOptions,
  ): Promise<boolean> {
    const selected = await this.selectedReports(workflow, reportFilterOptions);
    return selected.some((name) => !reportRegistry.isBuiltIn(name));
  }

  async runFor(args: WorkflowReportArgs): Promise<DataArtifactRef[]> {
    if (reportRegistry.getAll().length === 0) {
      return [];
    }

    const collected: DataArtifactRef[] = [];

    const callbacks: ReportEventCallback = {
      onReportStarted: (name, scope) => {
        args.emitEvent?.({
          kind: "report_started",
          reportName: name,
          scope,
        });
      },
      onReportCompleted: (name, scope, markdown, json, reportDataHandles) => {
        args.emitEvent?.({
          kind: "report_completed",
          reportName: name,
          scope,
          markdown: args.redactor?.redact(markdown) ?? markdown,
          json: args.redactor?.maskShown(json) ?? json,
        });
        for (const handle of reportDataHandles) {
          collected.push({
            dataId: handle.dataId,
            name: handle.name,
            version: handle.version,
            tags: handle.tags,
            ...(handle.sha256 !== undefined ? { sha256: handle.sha256 } : {}),
          });
        }
      },
      onReportFailed: (name, scope, error, dataHandles) => {
        args.emitEvent?.({
          kind: "report_failed",
          reportName: name,
          scope,
          error: args.redactor?.redact(error) ?? error,
        });
        if (dataHandles) {
          for (const handle of dataHandles) {
            collected.push({
              dataId: handle.dataId,
              name: handle.name,
              version: handle.version,
              tags: handle.tags,
              ...(handle.sha256 !== undefined ? { sha256: handle.sha256 } : {}),
            });
          }
        }
      },
    };

    const context: WorkflowReportContext = {
      scope: "workflow",
      repoDir: args.repoDir,
      logger: args.runLogger,
      dataRepository: args.unifiedDataRepo,
      definitionRepository: args.definitionRepository,
      workflowId: args.workflow.id,
      workflowRunId: args.workflowRunId,
      workflowName: args.workflow.name,
      workflowStatus: args.workflowStatus,
      inputs: args.inputs,
      stepExecutions: args.stepExecutions,
    };

    try {
      await executeReports(
        reportRegistry,
        context,
        ModelType.create("workflow"),
        args.workflow.id,
        args.workflow.reportSelection,
        args.reportFilterOptions,
        callbacks,
        undefined,
        BUILTIN_WORKFLOW_REPORTS,
      );
    } catch (reportError) {
      // Swallowed so a broken report cannot mask the workflow result, but
      // logged at warn so the failure is visible at default log level.
      args.runLogger.warn(
        "Failed to run workflow-scope reports: {error}",
        {
          error: reportError instanceof Error
            ? reportError.message
            : String(reportError),
        },
      );
    }

    return collected;
  }
}
