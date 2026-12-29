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

import type { AssertSeverity } from "../../domain/workflows/step_task.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import { severityAtOrAbove } from "../../domain/workflows/assert_severity.ts";
import type { WorkflowRunEvent } from "../../libswamp/workflows/run.ts";
import { parseEventTime, type WorkflowRunRenderer } from "./workflow_run.ts";
import { UserError } from "../../domain/errors.ts";

interface AssertRecord {
  jobId: string;
  stepId: string;
  passed: boolean;
  message: string;
  severity: AssertSeverity;
  expr: string;
  error?: string;
  duration?: number;
}

const XML_ILLEGAL_CHARS = new RegExp(
  "[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]",
  "g",
);

export function escapeXml(str: string): string {
  return str
    .replace(/\r\n?/g, "\n")
    .replace(XML_ILLEGAL_CHARS, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export class JUnitWorkflowRunRenderer implements WorkflowRunRenderer {
  private workflowName = "";
  private failOnSeverity: AssertSeverity;
  private outFile: string | undefined;
  private asserts: AssertRecord[] = [];
  private stepStartTimes = new Map<string, number>();
  private recordedStarts = new Map<string, number>();
  private _failed = false;
  private totalDuration = 0;
  private quiet: boolean;
  private writeStderr: (line: string) => void;

  constructor(opts: {
    failOnSeverity?: AssertSeverity;
    outFile?: string;
    quiet?: boolean;
    writeStderr?: (line: string) => void;
  }) {
    this.failOnSeverity = opts.failOnSeverity ?? "low";
    this.outFile = opts.outFile;
    this.quiet = opts.quiet ?? false;
    this.writeStderr = opts.writeStderr ?? ((line) => console.error(line));
  }

  handlers(): EventHandlers<WorkflowRunEvent> {
    return {
      validating_inputs: () => {},
      superseded_runs: () => {},
      evaluating_workflow: () => {},
      started: (e) => {
        this.workflowName = e.workflowName;
        // commentary, so `-q` silences it
        if (!this.outFile && !this.quiet) {
          this.writeStderr(
            `JUnit XML will be written to stdout on completion.`,
          );
        }
      },
      job_started: () => {},
      job_completed: () => {},
      job_skipped: () => {},
      job_fanout_planned: () => {},
      job_fanout_waiting: () => {},
      job_fanout_summary: () => {},
      job_fanout_batch_started: () => {},
      job_fanout_lane_delayed: () => {},
      job_fanout_halted: () => {},
      step_started: (e) => {
        const key = `${e.jobId}:${e.stepId}`;
        const recorded = parseEventTime(e.startedAt);
        // a continued run sends the start again; keep the one first seen
        if (
          recorded !== undefined && this.recordedStarts.get(key) === recorded
        ) {
          return;
        }
        if (recorded !== undefined) this.recordedStarts.set(key, recorded);
        this.stepStartTimes.set(
          key,
          parseEventTime((e as { at?: unknown }).at) ?? Date.now(),
        );
      },
      step_completed: () => {},
      step_skipped: () => {},
      step_queued: () => {},
      step_target_disconnected: () => {},
      step_failed: () => {},
      approval_requested: () => {},
      signal_wait_requested: () => {},
      parked: () => {},
      model_resolved: () => {},
      env_var_warning: () => {},
      definition_tags_not_applied: () => {},
      method_executing: () => {},
      method_output: () => {},
      method_event: () => {},
      assert_result: (e) => {
        const key = `${e.jobId}:${e.stepId}`;
        const startTime = this.stepStartTimes.get(key);
        const end = parseEventTime((e as { at?: unknown }).at) ?? Date.now();
        const duration = startTime ? (end - startTime) / 1000 : 0;
        this.asserts.push({
          jobId: e.jobId,
          stepId: e.stepId,
          passed: e.passed,
          message: e.message,
          severity: e.severity,
          expr: e.expr,
          error: e.error,
          duration,
        });
      },
      report_started: () => {},
      report_completed: () => {},
      report_failed: () => {},
      completed: async (e) => {
        this.totalDuration = (e.run.duration ?? 0) / 1000;
        if (this.asserts.length === 0) {
          console.error(
            "Warning: --junit produced 0 testcases. The workflow has no assert steps.",
          );
        }
        const failedAboveThreshold = this.asserts.filter(
          (a) =>
            !a.passed && severityAtOrAbove(a.severity, this.failOnSeverity),
        ).length;
        if (failedAboveThreshold > 0 || e.run.status === "failed") {
          this._failed = true;
        }
        await this.writeJUnit();
      },
      cancelled: async () => {
        this._failed = true;
        await this.writeJUnit();
      },
      suspended: async () => {
        await this.writeJUnit();
      },
      error: (e) => {
        throw new UserError(e.error.message, e.error.code);
      },
    };
  }

  workflowFailed(): boolean {
    return this._failed;
  }

  private async writeJUnit(): Promise<void> {
    const xml = this.buildXml();
    if (this.outFile) {
      await Deno.writeTextFile(this.outFile, xml);
    } else {
      console.log(xml);
    }
  }

  private buildXml(): string {
    const totalTests = this.asserts.length;
    const totalFailures = this.asserts.filter((a) => !a.passed && !a.error)
      .length;
    const totalErrors = this.asserts.filter((a) => !!a.error).length;

    const byJob = new Map<string, AssertRecord[]>();
    for (const a of this.asserts) {
      let group = byJob.get(a.jobId);
      if (!group) {
        group = [];
        byJob.set(a.jobId, group);
      }
      group.push(a);
    }

    const lines: string[] = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<testsuites name="${
        escapeXml(this.workflowName)
      }" tests="${totalTests}" failures="${totalFailures}" errors="${totalErrors}" time="${
        this.totalDuration.toFixed(1)
      }">`,
    ];

    for (const [jobId, records] of byJob) {
      const suiteFailures = records.filter((r) => !r.passed && !r.error)
        .length;
      const suiteErrors = records.filter((r) => !!r.error).length;
      const suiteTime = records.reduce((s, r) => s + (r.duration ?? 0), 0);
      lines.push(
        `  <testsuite name="${
          escapeXml(jobId)
        }" tests="${records.length}" failures="${suiteFailures}" errors="${suiteErrors}" time="${
          suiteTime.toFixed(1)
        }">`,
      );

      for (const r of records) {
        const classname = `${escapeXml(this.workflowName)}.${escapeXml(jobId)}`;
        if (r.passed) {
          lines.push(
            `    <testcase name="${
              escapeXml(r.stepId)
            }" classname="${classname}" time="${
              (r.duration ?? 0).toFixed(1)
            }"/>`,
          );
        } else if (r.error) {
          lines.push(
            `    <testcase name="${
              escapeXml(r.stepId)
            }" classname="${classname}" time="${
              (r.duration ?? 0).toFixed(1)
            }">`,
          );
          lines.push(
            `      <error message="${
              escapeXml(r.error)
            }" type="ExpressionEvaluationError">`,
          );
          lines.push(
            `severity: ${escapeXml(r.severity)}\nexpr: ${escapeXml(r.expr)}`,
          );
          lines.push(`      </error>`);
          lines.push(`    </testcase>`);
        } else {
          lines.push(
            `    <testcase name="${
              escapeXml(r.stepId)
            }" classname="${classname}" time="${
              (r.duration ?? 0).toFixed(1)
            }">`,
          );
          lines.push(
            `      <failure message="${
              escapeXml(r.message)
            }" type="AssertionFailure">`,
          );
          lines.push(
            `severity: ${escapeXml(r.severity)}\nexpr: ${escapeXml(r.expr)}`,
          );
          lines.push(`      </failure>`);
          lines.push(`    </testcase>`);
        }
      }

      lines.push(`  </testsuite>`);
    }

    lines.push(`</testsuites>`);
    return lines.join("\n");
  }
}
