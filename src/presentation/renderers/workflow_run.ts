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

import {
  isShellExecute,
  methodOutputLine,
} from "../output/method_output_line.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import { VAULT_VALUE_STORED_WARNING } from "../../libswamp/models/model_method_run_view.ts";
import {
  extractFirstStepError,
  type WorkflowRunView,
} from "../../libswamp/workflows/workflow_run_view.ts";
import type {
  NestedSignalWaitData,
  WaitKeyHolder,
  WorkflowRunEvent,
} from "../../libswamp/workflows/run.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import {
  endSystemPipeOutput,
  setSystemPipeWidth,
  writeOutput,
} from "../../infrastructure/logging/logger.ts";
import { containsExpression } from "../../domain/expressions/expression_parser.ts";
import {
  escapeControlCharacters,
  escapeControlCharactersInMessage,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";
import { quoteShellWord } from "../../domain/shell_word.ts";
import { signalByKeyCommand } from "../../domain/workflows/signal_wait.ts";
import {
  type FanOutGatePrompt,
  fanOutGatePromptText,
} from "../../domain/workflows/fan_out_gates.ts";
import { unguardedConsole } from "../../domain/models/console_guard.ts";
import { UserError } from "../../domain/errors.ts";
import { prettyJson } from "../output/json_stream.ts";
import { formatReportFrame } from "../output/report_frame.ts";
import { getTerminalColumns } from "../output/terminal_size.ts";
import { dim, green, red, yellow } from "@std/fmt/colors";
import type { AssertSeverity } from "../../domain/workflows/step_task.ts";
import { severityAtOrAbove } from "../../domain/workflows/assert_severity.ts";
import { userErrorFromSwampError } from "../../libswamp/errors.ts";
import {
  type DataArtifact,
  type DataBoxOptions,
  formatDuration,
  formatTimestamp,
  isUserFacingArtifact,
  PipeWriter,
  renderDataBox,
  STATUS_COLORS,
  writeBlankLine,
} from "../output/console_writer.ts";
import { platformCertStoreHint } from "../output/error_output.ts";

export interface WorkflowRunRenderOpts {
  workflowName: string;
  quiet?: boolean;
  verbose?: boolean;
  failOnSeverity?: AssertSeverity;
  commandTarget?: string;
  /** the run is driven by serve, which may resume it once a gate is decided */
  overServer?: boolean;
  /** with --last-evaluated: whether the stored evaluation's inputs were used */
  inputsReplayed?: boolean;
  /** the run is in this process, so a shell step's output may keep its colour */
  localOutput?: boolean;
  clock?: RenderClock;
}

export interface RenderClock {
  now(): number;
  /** calls tick every ms until the returned function is called */
  every(ms: number, tick: () => void): () => void;
}

const SYSTEM_CLOCK: RenderClock = {
  now: () => Date.now(),
  every: (ms, tick) => {
    const timer = setInterval(tick, ms);
    return () => clearInterval(timer);
  },
};

export function parseEventTime(value: unknown): number | undefined {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

export interface WorkflowRunRenderer extends Renderer<WorkflowRunEvent> {
  workflowFailed(): boolean;
}

const QUIET_BUFFER_LIMIT = 500;
const HEARTBEAT_INTERVAL_MS = 10_000;

class ConsoleWorkflowRunRenderer implements WorkflowRunRenderer {
  private readonly localOutput: boolean;
  private readonly shellSteps = new Set<string>();
  private workflowName: string;
  private quiet: boolean;
  private verbose: boolean;
  private failOnSeverity: AssertSeverity;
  private commandTarget: string;
  private overServer: boolean;
  // Every gate requested in this stream, shown together once the run suspends:
  // the suspended event names only one of them.
  private readonly requestedGates: GateToDecide[] = [];
  private readonly jobStepCounts = new Map<string, number>();
  private readonly doneLinesUnderJob = new Map<string, number>();
  private readonly runsWaitingForSignal = new Set<string>();
  private readonly waitsShown = new Set<string>();
  // Whether any gate was shown in this stream. A remote stream carries
  // gates, and a nested run's signal wait only in the suspended event.
  private gateShown = false;
  private _failed = false;
  private pipe: PipeWriter | null = null;
  private outputBuffers = new Map<string, string[]>();
  private heartbeatTimers = new Map<string, () => void>();
  private heartbeatCounters = new Map<string, number>();
  private forEachDisplayNames = new Map<string, string>();
  private stepStartTimes = new Map<string, number>();
  private jobStartTimes = new Map<string, number>();
  private readonly runsStarted = new Set<string>();
  private readonly recordedStarts = new Map<string, number>();
  private readonly clock: RenderClock;
  // arrival minus serve's emit stamp, smallest seen: skew plus the least latency
  private clockOffsetMs: number | undefined;
  private pendingJobStarts = new Map<string, string>();
  private pendingStartLine: (() => void) | null = null;
  private pendingSupersededRuns: (() => void) | null = null;
  private assertResults: Array<{
    stepId: string;
    passed: boolean;
    message: string;
    severity: AssertSeverity;
    error?: string;
  }> = [];
  private assertStepIds = new Set<string>();

  constructor(opts: WorkflowRunRenderOpts) {
    this.localOutput = opts.localOutput ?? false;
    this.workflowName = opts.workflowName;
    this.quiet = opts.quiet ?? false;
    this.verbose = opts.verbose ?? false;
    this.failOnSeverity = opts.failOnSeverity ?? "low";
    this.commandTarget = opts.commandTarget ?? "";
    this.overServer = opts.overServer ?? false;
    this.clock = opts.clock ?? SYSTEM_CLOCK;
  }

  /** serve's emit stamp on a remote event; each one refines clockOffsetMs */
  private stampOf(event: object): number | undefined {
    const ms = parseEventTime((event as { at?: unknown }).at);
    if (ms === undefined) return undefined;
    const seen = this.clock.now() - ms;
    if (this.clockOffsetMs === undefined || seen < this.clockOffsetMs) {
      this.clockOffsetMs = seen;
    }
    return ms;
  }

  /** when the event happened: serve's stamp, else now on a local run */
  private eventTime(event: object): number {
    return this.stampOf(event) ?? this.clock.now();
  }

  /** a continued run sends a start again with the record's unchanged start */
  private seenStart(key: string, event: { startedAt?: string }): boolean {
    const recorded = parseEventTime(event.startedAt);
    if (recorded === undefined) return false;
    if (this.recordedStarts.get(key) === recorded) return true;
    this.recordedStarts.set(key, recorded);
    return false;
  }

  /** time since a serve-clock instant; 0 until a serve stamp has been seen */
  private serveElapsedMs(since: number): number {
    if (this.clockOffsetMs === undefined) return 0;
    return Math.max(0, this.clock.now() - this.clockOffsetMs - since);
  }

  private getDisplayName(jobId: string, stepId: string, event?: {
    forEachTemplate?: string;
    forEachIndex?: number;
  }): string {
    if (
      event?.forEachTemplate !== undefined && event?.forEachIndex !== undefined
    ) {
      // A templated name (`deploy-${{ self.env }}`) reads as the raw
      // expression; its expanded step name is the label a reader can match.
      const display = containsExpression(event.forEachTemplate)
        ? stepId
        : `${event.forEachTemplate}[${event.forEachIndex}]`;
      this.forEachDisplayNames.set(`${jobId}:${stepId}`, display);
      return display;
    }
    return this.forEachDisplayNames.get(`${jobId}:${stepId}`) ?? jobId;
  }

  private getJobDisplayName(jobId: string): string {
    return jobId;
  }

  private stepKey(jobId: string, stepId: string): string {
    return `${jobId}:${stepId}`;
  }

  private startHeartbeat(jobId: string, stepId: string, since: number): void {
    const key = this.stepKey(jobId, stepId);
    this.heartbeatTimers.get(key)?.();
    this.heartbeatCounters.set(key, this.heartbeatSeed(since));
    this.heartbeatTimers.set(
      key,
      this.clock.every(HEARTBEAT_INTERVAL_MS, () => {
        const count = (this.heartbeatCounters.get(key) ?? 0) + 1;
        this.heartbeatCounters.set(key, count);
        const elapsed = count * (HEARTBEAT_INTERVAL_MS / 1000);
        const displayName = this.forEachDisplayNames.get(key) ?? jobId;
        if (this.pipe) {
          writeOutput(
            this.pipe.line(
              displayName,
              dim(`Still running... [${elapsed}s elapsed]`),
            ),
          );
        }
      }),
    );
  }

  /** whole intervals already silent, so a reattach keeps counting */
  private heartbeatSeed(since: number): number {
    return Math.floor(this.serveElapsedMs(since) / HEARTBEAT_INTERVAL_MS);
  }

  private resetHeartbeat(jobId: string, stepId: string, since: number): void {
    const key = this.stepKey(jobId, stepId);
    this.heartbeatCounters.set(key, this.heartbeatSeed(since));
  }

  private clearHeartbeat(jobId: string, stepId: string): void {
    const key = this.stepKey(jobId, stepId);
    const stop = this.heartbeatTimers.get(key);
    if (stop) {
      stop();
      this.heartbeatTimers.delete(key);
    }
    this.heartbeatCounters.delete(key);
  }

  private clearAllHeartbeats(): void {
    for (const stop of this.heartbeatTimers.values()) {
      stop();
    }
    this.heartbeatTimers.clear();
    this.heartbeatCounters.clear();
  }

  private flushPendingStartLine(): void {
    if (this.pendingStartLine) {
      this.pendingStartLine();
      this.pendingStartLine = null;
    }
  }

  private flushPendingJobStart(jobId: string): void {
    this.flushPendingStartLine();
    const ts = this.pendingJobStarts.get(jobId);
    if (ts && this.pipe) {
      writeOutput(this.pipe.startLine(this.getJobDisplayName(jobId), ts));
      this.pendingJobStarts.delete(jobId);
    }
  }

  private bufferOutput(jobId: string, stepId: string, line: string): void {
    const key = this.stepKey(jobId, stepId);
    let buffer = this.outputBuffers.get(key);
    if (!buffer) {
      buffer = [];
      this.outputBuffers.set(key, buffer);
    }
    buffer.push(line);
    if (buffer.length > QUIET_BUFFER_LIMIT) {
      buffer.shift();
    }
  }

  private replayBuffer(jobId: string, stepId: string): void {
    const key = this.stepKey(jobId, stepId);
    const buffer = this.outputBuffers.get(key);
    if (!buffer || buffer.length === 0) return;
    const displayName = this.forEachDisplayNames.get(key) ?? jobId;
    if (this.pipe) {
      writeOutput(this.pipe.line(displayName, ""));
      writeOutput(
        this.pipe.line(
          displayName,
          dim(`─── output from ${escapeControlCharacters(stepId)} ───`),
        ),
      );
      for (const line of buffer) {
        writeOutput(this.pipe.line(displayName, line));
      }
      writeOutput(
        this.pipe.line(displayName, dim("─────────────────────────────────")),
      );
      writeOutput(this.pipe.line(displayName, ""));
    }
    this.outputBuffers.delete(key);
  }

  private discardBuffer(jobId: string, stepId: string): void {
    this.outputBuffers.delete(this.stepKey(jobId, stepId));
  }

  handlers(): EventHandlers<WorkflowRunEvent> {
    return {
      validating_inputs: () => {},
      superseded_runs: (e) => {
        const eventTs = formatTimestamp(new Date(this.eventTime(e)));
        const emitSuperseded = () => {
          if (!this.pipe) return;
          for (const runId of e.cancelledRunIds) {
            writeOutput(
              this.pipe.statusLine(
                "system",
                "Superseded",
                STATUS_COLORS.warn,
                `cancelled suspended run ${
                  escapeControlCharacters(runId)
                } (matching inputs)`,
                eventTs,
              ),
            );
          }
          for (const skipped of e.skippedRuns ?? []) {
            writeOutput(
              this.pipe.statusLine(
                "system",
                "Kept",
                STATUS_COLORS.warn,
                `suspended run ${
                  escapeControlCharacters(skipped.runId)
                } (matching inputs) still waits for a signal${
                  skipped.waitIds.length > 0
                    ? `: ${
                      skipped.waitIds.map(escapeControlCharacters).join(", ")
                    }`
                    : ""
                }`,
                eventTs,
              ),
            );
          }
          for (const cancelled of e.cancelledNestedRuns ?? []) {
            writeOutput(
              this.pipe.statusLine(
                "system",
                "Superseded",
                STATUS_COLORS.warn,
                `cancelled nested run ${
                  escapeControlCharacters(cancelled.runId)
                } of workflow ${
                  escapeControlCharacters(cancelled.workflowName)
                } with its parent`,
                eventTs,
              ),
            );
          }
          for (const stopping of e.stopRequestedNestedRuns ?? []) {
            writeOutput(
              this.pipe.statusLine(
                "system",
                "Stopping",
                STATUS_COLORS.warn,
                `nested run ${
                  escapeControlCharacters(stopping.runId)
                } of workflow ${
                  escapeControlCharacters(stopping.workflowName)
                } is running and was asked to stop`,
                eventTs,
              ),
            );
          }
          for (const detached of e.detachedNestedRuns ?? []) {
            writeOutput(
              this.pipe.statusLine(
                "system",
                "Detached",
                STATUS_COLORS.warn,
                `nested run ${
                  escapeControlCharacters(detached.runId)
                } of workflow ${
                  escapeControlCharacters(detached.workflowName)
                } left unfinished — cancel it with ${
                  escapeControlCharacters(detached.cancelCommand)
                }`,
                eventTs,
              ),
            );
          }
        };
        if (this.pipe) {
          emitSuperseded();
        } else {
          this.pendingSupersededRuns = emitSuperseded;
        }
      },
      evaluating_workflow: () => {},
      started: (e) => {
        if (!this.pipe) {
          this.workflowName = e.workflowName;
        }
        const jobNames = [...e.jobs.map((j) => j.id), "system"];
        // the first run's count wins: a nested run may reuse a job name
        for (const job of e.jobs) {
          if (!this.jobStepCounts.has(job.id)) {
            this.jobStepCounts.set(job.id, job.stepCount);
          }
        }
        this.pipe = new PipeWriter(jobNames);
        setSystemPipeWidth(this.pipe.maxWidth);
        if (this.pendingSupersededRuns) {
          this.pendingSupersededRuns();
          this.pendingSupersededRuns = null;
        }
        // a run continued after a serve restart sends started again
        if (this.runsStarted.has(e.runId)) return;
        this.runsStarted.add(e.runId);
        // when this stream began the run; a resumed run's record start is older
        const ts = formatTimestamp(new Date(this.eventTime(e)));
        const wfName = e.workflowName;
        this.pendingStartLine = () => {
          if (!this.pipe) return;
          writeOutput(
            this.pipe.statusLine(
              "system",
              "Starting",
              STATUS_COLORS.info,
              `workflow ${escapeControlCharacters(wfName)}`,
              ts,
            ),
          );
          writeBlankLine();
        };
      },
      job_started: (e) => {
        if (!this.pipe) return;
        if (this.seenStart(`job:${e.jobId}`, e)) return;
        // timed from when this stream saw it start: a resume counts from the resume
        const start = this.eventTime(e);
        this.jobStartTimes.set(e.jobId, start);
        this.pendingJobStarts.set(e.jobId, formatTimestamp(new Date(start)));
      },
      job_completed: (e) => {
        if (!this.pipe) return;
        this.flushPendingJobStart(e.jobId);
        const end = this.eventTime(e);
        const ts = formatTimestamp(new Date(end));
        const name = this.getJobDisplayName(e.jobId);
        const startTime = this.jobStartTimes.get(e.jobId);
        const duration = startTime ? formatDuration(end - startTime) : "";
        if (e.status === "failed") {
          writeOutput(this.pipe.failedJobLine(name, ts));
        } else if (
          // the only step's done line already said it, with its duration
          this.jobStepCounts.get(e.jobId) !== 1 ||
          this.doneLinesUnderJob.get(e.jobId) !== 1
        ) {
          writeOutput(this.pipe.completedLine(name, duration, ts));
        }
      },
      job_skipped: (e) => {
        if (!this.pipe) return;
        writeOutput(
          this.pipe.skippedLine(this.getJobDisplayName(e.jobId)),
        );
      },
      job_fanout_planned: (e) => {
        if (!this.pipe) return;
        this.flushPendingJobStart(e.jobId);
        const name = this.getJobDisplayName(e.jobId);
        for (const text of fanOutPlanLines(e)) {
          writeOutput(this.pipe.line(name, text));
        }
      },
      job_fanout_waiting: (e) => {
        if (!this.pipe) return;
        this.flushPendingJobStart(e.jobId);
        writeOutput(
          this.pipe.line(
            this.getJobDisplayName(e.jobId),
            dim(
              `${escapeControlCharacters(e.worker)} waiting for its worker to ${
                e.reason === "unverified" ? "pass verification" : "connect"
              } (${queueTimeoutText(e.queueTimeoutSeconds)})`,
            ),
          ),
        );
      },
      job_fanout_summary: (e) => {
        if (!this.pipe) return;
        this.flushPendingJobStart(e.jobId);
        writeOutput(
          this.pipe.line(this.getJobDisplayName(e.jobId), fanOutSummaryText(e)),
        );
      },
      job_fanout_batch_started: (e) => {
        if (!this.pipe) return;
        this.flushPendingJobStart(e.jobId);
        writeOutput(
          this.pipe.line(
            this.getJobDisplayName(e.jobId),
            `batch ${e.batch + 1}/${e.batches} ${dim("-")} ${
              e.lanes.map(escapeControlCharacters).join(", ")
            }`,
          ),
        );
      },
      job_fanout_lane_delayed: (e) => {
        if (!this.pipe) return;
        this.flushPendingJobStart(e.jobId);
        writeOutput(
          this.pipe.line(
            this.getJobDisplayName(e.jobId),
            `${escapeControlCharacters(e.worker)} ${dim("-")} starts in ${
              formatJitterDelay(e.delayMs)
            } ${dim("(jitter)")}`,
          ),
        );
      },
      job_fanout_halted: (e) => {
        if (!this.pipe) return;
        this.flushPendingJobStart(e.jobId);
        writeOutput(
          this.pipe.line(this.getJobDisplayName(e.jobId), fanOutHaltText(e)),
        );
      },
      step_started: (e) => {
        if (!this.pipe) return;
        const key = this.stepKey(e.jobId, e.stepId);
        if (!this.seenStart(`step:${key}`, e)) {
          this.stepStartTimes.set(key, this.eventTime(e));
        }
        const start = this.stepStartTimes.get(key) ?? this.eventTime(e);
        const displayName = this.getDisplayName(e.jobId, e.stepId, e);
        if (displayName !== e.jobId) {
          this.pipe.updateWidth([displayName]);
          setSystemPipeWidth(this.pipe.maxWidth);
        }
        this.flushPendingJobStart(e.jobId);
        this.startHeartbeat(e.jobId, e.stepId, start);
      },
      step_completed: (e) => {
        if (!this.pipe) return;
        const key = this.stepKey(e.jobId, e.stepId);
        if (this.assertStepIds.has(key)) return;
        this.clearHeartbeat(e.jobId, e.stepId);
        if (this.quiet) {
          this.discardBuffer(e.jobId, e.stepId);
        }
        const displayName = this.getDisplayName(e.jobId, e.stepId, e);
        const end = this.eventTime(e);
        const ts = formatTimestamp(new Date(end));
        const startTime = this.stepStartTimes.get(key);
        const duration = startTime ? formatDuration(end - startTime) : "";
        if (displayName === this.getJobDisplayName(e.jobId)) {
          this.doneLinesUnderJob.set(
            e.jobId,
            (this.doneLinesUnderJob.get(e.jobId) ?? 0) + 1,
          );
        }
        writeOutput(this.pipe.doneLine(
          displayName,
          escapeControlCharacters(e.stepId),
          duration,
          ts,
        ));
      },
      step_skipped: (e) => {
        if (!this.pipe) return;
        this.clearHeartbeat(e.jobId, e.stepId);
        const displayName = this.getDisplayName(e.jobId, e.stepId, e);
        writeOutput(
          this.pipe.skippedStepLine(
            displayName,
            e.stepId,
            e.reason === "empty_collection" ? "empty forEach" : e.reason,
            e.guardExpression,
            e.collectionExpression,
            e.guardResult,
          ),
        );
      },
      step_queued: (e) => {
        if (!this.pipe) return;
        const displayName = this.forEachDisplayNames.get(
          this.stepKey(e.jobId, e.stepId),
        ) ?? e.jobId;
        writeOutput(
          this.pipe.line(
            displayName,
            dim(
              `queued, waiting for worker matching ${
                escapeControlCharacters(e.requirement)
              }`,
            ),
          ),
        );
      },
      step_target_disconnected: (e) => {
        if (!this.pipe) return;
        const displayName = this.forEachDisplayNames.get(
          this.stepKey(e.jobId, e.stepId),
        ) ?? e.jobId;
        writeOutput(
          this.pipe.line(
            displayName,
            yellow(`warning`) +
              dim(
                `: target worker '${
                  escapeControlCharacters(e.target)
                }' is disconnected; ` +
                  `use workers.connected() to filter dispatchable workers`,
              ),
          ),
        );
      },
      step_failed: (e) => {
        if (!this.pipe) return;
        const key = this.stepKey(e.jobId, e.stepId);
        if (this.assertStepIds.has(key)) return;
        this.clearHeartbeat(e.jobId, e.stepId);
        if (this.quiet) {
          this.replayBuffer(e.jobId, e.stepId);
        }
        const displayName = this.getDisplayName(e.jobId, e.stepId, e);
        const end = this.eventTime(e);
        const ts = formatTimestamp(new Date(end));
        const startTime = this.stepStartTimes.get(key);
        const duration = startTime ? formatDuration(end - startTime) : "";
        writeOutput(
          this.pipe.failedStepLine(
            displayName,
            escapeControlCharacters(e.stepId),
            duration,
            ts,
          ),
        );
        // A server builds the holder, but a remote client checks its shape
        // before printing it.
        if (isWaitKeyHolder(e.waitKeyHolder)) {
          writeOutput(
            this.pipe.line(displayName, describeWaitKeyHolder(e.waitKeyHolder)),
          );
        }
      },
      approval_requested: (e) => {
        this.gateShown = true;
        // a nested workflow's gate is decided on the nested run, under its own
        // workflow
        const gateWorkflow = e.workflowName ?? this.workflowName;
        if (
          !this.requestedGates.some((g) =>
            g.runId === e.runId && g.stepId === e.stepId &&
            g.workflowName === gateWorkflow
          )
        ) {
          this.requestedGates.push({
            runId: e.runId,
            workflowName: gateWorkflow,
            stepId: e.stepId,
          });
        }
        if (!this.pipe) return;
        const name = this.getJobDisplayName(e.jobId);
        writeOutput(
          this.pipe.waitingLine(
            name,
            gateWorkflow === this.workflowName
              ? `approval required: "${e.prompt}"`
              : `approval required in nested workflow ${
                escapeControlCharacters(gateWorkflow)
              }: "${e.prompt}"`,
          ),
        );
        // the first line repeats the prompt above
        for (
          const line of e.fanOutGate !== undefined
            ? fanOutGatePromptText(e.fanOutGate).split("\n").slice(1)
            : []
        ) {
          writeOutput(this.pipe.line(name, escapeControlCharacters(line)));
        }
      },
      // only a serve-driven run parks, and serve never sends it
      parked: () => {},
      signal_wait_requested: (e) => {
        this.runsWaitingForSignal.add(e.runId);
        this.waitsShown.add(e.waitId);
        if (!this.pipe) return;
        const name = this.getJobDisplayName(e.jobId);
        const waitWorkflow = e.workflowName ?? this.workflowName;
        writeOutput(
          this.pipe.waitingLine(
            name,
            waitWorkflow === this.workflowName
              ? `signal required on step ${
                escapeControlCharacters(e.stepId)
              } until ${escapeControlCharacters(e.deadline)}`
              : `signal required on step ${
                escapeControlCharacters(e.stepId)
              } in nested workflow ${
                escapeControlCharacters(waitWorkflow)
              } until ${escapeControlCharacters(e.deadline)}`,
          ),
        );
        writeBlankLine();
        writeOutput(
          this.pipe.line(
            name,
            `${yellow("To signal:")}  swamp workflow signal ${
              quoteShellWord(e.waitId)
            } --payload '<json>'${this.commandTarget}`,
          ),
        );
        this.writeSignalByKey(name, waitWorkflow, e.key, e.scope);
      },
      model_resolved: (e) => {
        const key = this.stepKey(e.jobId, e.stepId);
        if (this.localOutput && isShellExecute(e)) {
          this.shellSteps.add(key);
        } else {
          this.shellSteps.delete(key);
        }
        if (!this.pipe) return;
        const displayName = this.forEachDisplayNames.get(
          this.stepKey(e.jobId, e.stepId),
        ) ?? e.jobId;
        writeOutput(
          this.pipe.stepLine(
            displayName,
            e.stepId,
            e.modelName,
            e.methodName,
            formatTimestamp(new Date(this.eventTime(e))),
          ),
        );
      },
      env_var_warning: (e) => {
        if (!this.pipe) return;
        const displayName = this.forEachDisplayNames.get(
          this.stepKey(e.jobId, e.stepId),
        ) ?? e.jobId;
        writeOutput(
          this.pipe.statusLine(
            displayName,
            "warning",
            STATUS_COLORS.warn,
            "Environment variables detected in behavior definition",
          ),
        );
        for (const detail of e.envVars) {
          writeOutput(
            this.pipe.line(
              displayName,
              `  ${escapeControlCharacters(detail.path)} uses ${
                escapeControlCharacters(detail.envVar)
              }`,
            ),
          );
        }
        writeOutput(
          this.pipe.line(displayName, escapeControlCharactersInText(e.message)),
        );
      },
      definition_tags_not_applied: (e) => {
        if (!this.pipe) return;
        const displayName = this.forEachDisplayNames.get(
          this.stepKey(e.jobId, e.stepId),
        ) ?? e.jobId;
        writeOutput(
          this.pipe.statusLine(
            displayName,
            "warning",
            STATUS_COLORS.warn,
            escapeControlCharacters(e.message),
          ),
        );
      },
      method_executing: () => {},
      method_output: (e) => {
        if (!this.pipe) return;
        const displayName = this.forEachDisplayNames.get(
          this.stepKey(e.jobId, e.stepId),
        ) ?? e.jobId;
        this.resetHeartbeat(e.jobId, e.stepId, this.eventTime(e));
        const line = methodOutputLine(
          e.line,
          this.shellSteps.has(this.stepKey(e.jobId, e.stepId)),
        );
        if (this.quiet) {
          this.bufferOutput(e.jobId, e.stepId, line);
        } else {
          writeOutput(this.pipe.line(displayName, line));
        }
      },
      method_event: (e) => {
        if (!this.pipe) return;
        const displayName = this.forEachDisplayNames.get(
          this.stepKey(e.jobId, e.stepId),
        ) ?? e.jobId;
        switch (e.event.type) {
          case "vault_secret_stored":
            writeOutput(
              this.pipe.line(
                displayName,
                dim(
                  `stored '${
                    escapeControlCharacters(e.event.fieldPath)
                  }' in vault '${escapeControlCharacters(e.event.vaultName)}'`,
                ),
              ),
            );
            break;
          case "schema_validation_warning":
            writeOutput(
              this.pipe.statusLine(
                displayName,
                "warning",
                STATUS_COLORS.warn,
                `Resource '${
                  escapeControlCharacters(e.event.specName)
                }' data does not match schema: ${
                  escapeControlCharactersInText(e.event.error)
                }`,
              ),
            );
            break;
          case "vault_single_quote_warning":
          case "sensitive_value_in_command_line":
          case "data_name_portability_warning":
          case "data_spec_change_warning":
          case "vault_value_stored_warning":
          case "stamped_tag_ignored":
            writeOutput(
              this.pipe.statusLine(
                displayName,
                "warning",
                STATUS_COLORS.warn,
                escapeControlCharactersInText(e.event.message),
              ),
            );
            break;
        }
      },
      assert_result: (e) => {
        if (!this.pipe) return;
        const key = this.stepKey(e.jobId, e.stepId);
        this.assertStepIds.add(key);
        this.clearHeartbeat(e.jobId, e.stepId);
        this.assertResults.push({
          stepId: e.stepId,
          passed: e.passed,
          message: e.message,
          severity: e.severity,
          error: e.error,
        });
        const displayName = this.forEachDisplayNames.get(key) ?? e.jobId;
        const end = this.eventTime(e);
        const startTime = this.stepStartTimes.get(key);
        const duration = startTime ? formatDuration(end - startTime) : "";
        const ts = formatTimestamp(new Date(end));
        if (e.passed) {
          writeOutput(
            this.pipe.doneLine(
              displayName,
              `${green("✓")} ${escapeControlCharacters(e.stepId)}`,
              duration,
              ts,
            ),
          );
        } else {
          writeOutput(
            this.pipe.failedStepLine(
              displayName,
              `${red("✗")} ${escapeControlCharacters(e.stepId)}`,
              duration,
              ts,
            ),
          );
          writeOutput(
            this.pipe.line(
              displayName,
              `  ${escapeControlCharactersInText(e.message)}`,
            ),
          );
        }
      },
      report_started: () => {},
      report_completed: (e) => {
        if (!this.pipe) return;
        if (e.reportName === "@swamp/method-summary") return;
        if (e.reportName === "@swamp/workflow-summary") return;
        const frame = formatReportFrame(
          e.reportName,
          e.markdown,
          getTerminalColumns(),
          { showEmpty: this.verbose },
        );
        if (frame === undefined) return;
        writeBlankLine();
        writeOutput(
          this.pipe.statusLine(
            "system",
            "Report",
            STATUS_COLORS.info,
            escapeControlCharacters(e.reportName),
          ),
        );
        writeOutput(frame);
      },
      report_failed: (e) => {
        if (!this.pipe) return;
        writeOutput(
          this.pipe.statusLine(
            "system",
            "Warning",
            STATUS_COLORS.warn,
            `Report ${escapeControlCharacters(e.reportName)} failed: ${
              escapeControlCharactersInText(e.error)
            }`,
          ),
        );
      },
      completed: (e) => {
        const eventTs = formatTimestamp(new Date(this.eventTime(e)));
        this.clearAllHeartbeats();
        endSystemPipeOutput();
        if (!this.pipe) return;

        if (this.assertResults.length > 0) {
          const passed = this.assertResults.filter((r) => r.passed).length;
          const failed = this.assertResults.filter((r) => !r.passed && !r.error)
            .length;
          const errors = this.assertResults.filter((r) => !!r.error).length;
          const failedAboveThreshold = this.assertResults.filter(
            (r) =>
              !r.passed &&
              severityAtOrAbove(r.severity, this.failOnSeverity),
          ).length;

          writeBlankLine();
          const parts = [`${passed} passed`];
          if (failed > 0) parts.push(`${failed} failed`);
          if (errors > 0) parts.push(`${errors} errored`);
          writeOutput(
            this.pipe.line(
              "system",
              dim(`Assertions: ${parts.join(", ")}`),
            ),
          );

          if (failedAboveThreshold > 0) {
            this._failed = true;
          }
        }

        if (e.run.status === "cancelled") {
          this._failed = true;
          writeBlankLine();
          writeOutput(
            this.pipe.statusLine(
              "system",
              "Cancelled",
              STATUS_COLORS.warn,
              `workflow ${escapeControlCharacters(this.workflowName)}`,
              eventTs,
            ),
          );
        } else if (e.run.status === "failed") {
          this._failed = true;
          const stepError = extractFirstStepError(e.run);
          const duration = e.run.duration
            ? ` ${dim(`in ${formatDuration(e.run.duration)}`)}`
            : "";
          writeBlankLine();
          writeOutput(
            this.pipe.statusLine(
              "system",
              "Failed",
              STATUS_COLORS.error,
              `workflow ${
                escapeControlCharacters(this.workflowName)
              }${duration}`,
              eventTs,
            ),
          );
          writeBlankLine();
          writeOutput(
            this.pipe.line(
              "system",
              STATUS_COLORS.error(escapeControlCharactersInMessage(stepError)),
            ),
          );
          // This renderer prints the run's error itself instead of throwing
          // it to renderError, so it carries the cert-store hint too.
          const certStoreHint = platformCertStoreHint(stepError);
          if (certStoreHint) {
            writeBlankLine();
            writeOutput(this.pipe.line("system", yellow("Hint:")));
            for (const line of certStoreHint.split("\n")) {
              writeOutput(this.pipe.line("system", dim(line)));
            }
          }
          writeBlankLine();
          for (const line of this.nextActionForFailedRun(e.run)) {
            writeOutput(this.pipe.line("system", line));
          }
        } else if (this._failed) {
          const duration = e.run.duration
            ? ` ${dim(`in ${formatDuration(e.run.duration)}`)}`
            : "";
          writeBlankLine();
          writeOutput(
            this.pipe.statusLine(
              "system",
              "Failed",
              STATUS_COLORS.error,
              `workflow ${
                escapeControlCharacters(this.workflowName)
              } — assertion failures at severity ≥ ${this.failOnSeverity}${duration}`,
              eventTs,
            ),
          );
        } else {
          const duration = e.run.duration
            ? ` ${dim(`in ${formatDuration(e.run.duration)}`)}`
            : "";
          writeBlankLine();
          writeOutput(
            this.pipe.statusLine(
              "system",
              "Completed",
              STATUS_COLORS.success,
              `workflow ${
                escapeControlCharacters(this.workflowName)
              } succeeded${duration}`,
              eventTs,
            ),
          );
          this.renderDataArtifacts(e.run);
        }
      },
      cancelled: (e) => {
        const eventTs = formatTimestamp(new Date(this.eventTime(e)));
        this._failed = true;
        this.clearAllHeartbeats();
        endSystemPipeOutput();
        if (!this.pipe) return;
        const reason = e.reason ? `: ${escapeControlCharacters(e.reason)}` : "";
        writeBlankLine();
        writeOutput(
          this.pipe.statusLine(
            "system",
            "Cancelled",
            STATUS_COLORS.warn,
            `workflow ${escapeControlCharacters(this.workflowName)}${reason}`,
            eventTs,
          ),
        );
      },
      suspended: (e) => {
        const eventTs = formatTimestamp(new Date(this.eventTime(e)));
        this.clearAllHeartbeats();
        endSystemPipeOutput();
        if (!this.pipe) return;
        writeBlankLine();
        if (e.nested) {
          // waiting on a nested run: its gate was shown when requested, under
          // the nested workflow
          writeOutput(
            this.pipe.statusLine(
              "system",
              "Suspended",
              STATUS_COLORS.warn,
              `workflow ${escapeControlCharacters(this.workflowName)} — step ${
                escapeControlCharacters(e.stepId)
              } waits on nested workflow ${
                escapeControlCharacters(e.nested.workflowName)
              } run ${escapeControlCharacters(e.nested.runId)}`,
              eventTs,
            ),
          );
          writeBlankLine();
          if (this.requestedGates.length > 0) {
            this.writeGateCommands(this.requestedGates);
            writeBlankLine();
          }
          const deeperWait = this.writeNestedSignalWaits(
            e.nestedSignalWaits,
            e.nested.runId,
          );
          const nestedRunId = e.nested.runId;
          // approve --resume resumes the run holding the gate; a gate deeper
          // down leaves the direct nested run to resume
          const gateResumesNested =
            !this.runsWaitingForSignal.has(nestedRunId) &&
            this.requestedGates.some((g) => g.runId === nestedRunId);
          if (!gateResumesNested) {
            writeOutput(
              this.pipe.line(
                "system",
                `${yellow("Nested run:")}  ${
                  this.runsWaitingForSignal.has(nestedRunId)
                    ? "signal its wait as shown above, then"
                    : deeperWait && !this.gateShown
                    ? "once the run it waits on finishes,"
                    : this.gateShown
                    ? "approve its gate as shown above, then"
                    // Nothing was shown: a server that predates
                    // nestedSignalWaits, or a nested run that neither waits
                    // for a signal nor has a gate requested in this stream.
                    : "approve its gate or signal its wait, then"
                }  swamp workflow resume ${
                  quoteShellWord(e.nested.workflowName)
                } --run ${quoteShellWord(nestedRunId)}${this.commandTarget}`,
              ),
            );
          }
          writeOutput(
            this.pipe.line(
              "system",
              `${
                dim(
                  this.overServer
                    ? "Once it finishes, unless serve resumes it automatically:"
                    : "Once it finishes:",
                )
              }  swamp workflow resume ${
                quoteShellWord(this.workflowName)
              } --run ${quoteShellWord(e.run.id)}${this.commandTarget}`,
            ),
          );
          return;
        }
        if (waitsOnNestedRun(e)) {
          // the step waits on a nested run this caller is not shown, so there
          // is no gate of this run to approve; a deeper wait the caller may
          // read is still named
          writeOutput(
            this.pipe.statusLine(
              "system",
              "Suspended",
              STATUS_COLORS.warn,
              `workflow ${escapeControlCharacters(this.workflowName)} — step ${
                escapeControlCharacters(e.stepId)
              } waits on a nested run`,
              eventTs,
            ),
          );
          writeBlankLine();
          this.writeNestedSignalWaits(e.nestedSignalWaits, undefined);
          writeOutput(
            this.pipe.line(
              "system",
              `${dim("Once it finishes:")}  swamp workflow resume ${
                quoteShellWord(this.workflowName)
              } --run ${quoteShellWord(e.run.id)}${this.commandTarget}`,
            ),
          );
          return;
        }
        if (e.wait) {
          writeOutput(
            this.pipe.statusLine(
              "system",
              "Suspended",
              STATUS_COLORS.warn,
              `workflow ${escapeControlCharacters(this.workflowName)} — step ${
                escapeControlCharacters(e.stepId)
              } waits for signal ${escapeControlCharacters(e.wait.id)}`,
              eventTs,
            ),
          );
          writeBlankLine();
          writeOutput(
            this.pipe.line(
              "system",
              `${yellow("To signal:")}  swamp workflow signal ${
                quoteShellWord(e.wait.id)
              } --payload '<json>'${this.commandTarget}`,
            ),
          );
          this.writeSignalByKey(
            "system",
            e.run.workflowName,
            e.wait.key,
            e.wait.scope,
          );
          writeOutput(
            this.pipe.line(
              "system",
              `${dim("After the signal:")}  swamp workflow resume ${
                quoteShellWord(this.workflowName)
              } --run ${quoteShellWord(e.run.id)}${this.commandTarget}`,
            ),
          );
          this.writeNestedSignalWaits(e.nestedSignalWaits);
          return;
        }
        // a stream that carried no request for the gate still shows the one
        // the suspension names
        const gates = this.requestedGates.length > 0 ? this.requestedGates : [{
          runId: e.run.id,
          workflowName: this.workflowName,
          stepId: e.stepId,
        }];
        const ownGates = gates.filter((g) => g.runId === e.run.id);
        writeOutput(
          this.pipe.statusLine(
            "system",
            "Suspended",
            STATUS_COLORS.warn,
            `workflow ${escapeControlCharacters(this.workflowName)} — ${
              ownGates.length > 1
                ? `awaiting approval on steps ${
                  ownGates.map((g) => escapeControlCharacters(g.stepId)).join(
                    ", ",
                  )
                }`
                : `awaiting approval on step ${
                  escapeControlCharacters(e.stepId)
                }`
            }`,
            eventTs,
          ),
        );
        writeBlankLine();
        this.writeGateCommands(gates);
        this.writeNestedSignalWaits(e.nestedSignalWaits);
      },
      error: (e) => {
        this.clearAllHeartbeats();
        endSystemPipeOutput();
        throw userErrorFromSwampError(e.error);
      },
    };
  }

  workflowFailed(): boolean {
    return this._failed;
  }

  /**
   * approve takes --resume: it resumes the run once no gate is left, and under
   * serve never after serve resumed it, so no separate resume line is needed
   */
  private writeGateCommands(gates: readonly GateToDecide[]): void {
    if (!this.pipe) return;
    gates.forEach((gate, i) => {
      if (!this.pipe) return;
      if (i > 0) writeBlankLine();
      const workflow = quoteShellWord(gate.workflowName);
      const step = quoteShellWord(gate.stepId);
      writeOutput(
        this.pipe.line(
          "system",
          `${
            yellow("To approve:")
          }  swamp workflow approve ${workflow} ${step} --run ${
            quoteShellWord(gate.runId)
          } --resume${this.commandTarget}`,
        ),
      );
      writeOutput(
        this.pipe.line(
          "system",
          `${
            yellow("To reject:")
          }   swamp workflow reject ${workflow} ${step} --run ${
            quoteShellWord(gate.runId)
          }${this.commandTarget}`,
        ),
      );
    });
  }

  private writeSignalByKey(
    name: string,
    workflowName: string,
    key: string | undefined,
    scope: string | undefined,
  ): void {
    // The key, the scope and the name can come from a server: anything but a string
    // prints no by-key line rather than failing the stream's rendering.
    if (
      !this.pipe || typeof key !== "string" ||
      typeof workflowName !== "string" ||
      (scope !== undefined && typeof scope !== "string")
    ) return;
    writeOutput(
      this.pipe.line(
        name,
        `${yellow("Or by key:")}  ${
          escapeControlCharacters(
            signalByKeyCommand(workflowName, key, scope),
          )
        }${this.commandTarget}`,
      ),
    );
  }

  /**
   * shows open nested waits a suspension names that this stream has not shown;
   * a wait deeper than `directRunId` also gets the resume of the run holding
   * it, which must come before any run above it
   */
  private writeNestedSignalWaits(
    waits: readonly NestedSignalWaitData[] | undefined,
    directRunId?: string,
  ): boolean {
    if (!this.pipe) return false;
    let deeper = false;
    for (const wait of waits ?? []) {
      this.runsWaitingForSignal.add(wait.runId);
      const further = wait.runId !== directRunId;
      deeper ||= further;
      const shown = this.waitsShown.has(wait.waitId);
      if (shown && !further) continue;
      if (!shown) {
        this.waitsShown.add(wait.waitId);
        writeOutput(
          this.pipe.waitingLine(
            "system",
            `signal required on step ${
              escapeControlCharacters(wait.stepId)
            } in nested workflow ${
              escapeControlCharacters(wait.workflowName)
            } until ${escapeControlCharacters(wait.deadline)}`,
          ),
        );
        writeOutput(
          this.pipe.line(
            "system",
            `${yellow("To signal:")}  swamp workflow signal ${
              quoteShellWord(wait.waitId)
            } --payload '<json>'${this.commandTarget}`,
          ),
        );
        this.writeSignalByKey(
          "system",
          wait.workflowName,
          wait.key,
          wait.scope,
        );
      }
      if (further) {
        writeOutput(
          this.pipe.line(
            "system",
            `${dim("After the signal:")}  swamp workflow resume ${
              quoteShellWord(wait.workflowName)
            } --run ${quoteShellWord(wait.runId)}${this.commandTarget}`,
          ),
        );
      }
      writeBlankLine();
    }
    return deeper;
  }

  /**
   * a step stranded by a workflow change would fail a retry again, so that run
   * points to a new run
   */
  private nextActionForFailedRun(run: WorkflowRunView): string[] {
    const failedSteps = run.jobs.flatMap((job) =>
      job.steps.filter((step) =>
        step.status === "failed" && !step.allowedFailure
      )
    );
    if (failedSteps.some((step) => step.failureKind === "workflow_changed")) {
      const lines: string[] = [];
      // The error printed above is the first failed step's; say why a new
      // run is needed when that was a real failure.
      const first = failedSteps.find((step) => step.error);
      if (first?.failureKind !== "workflow_changed") {
        lines.push(
          dim(
            "A step did not run because the workflow or a forEach collection changed since the run.",
          ),
        );
      }
      lines.push(
        `${yellow("To start a new run:")}  swamp workflow run ${
          quoteShellWord(this.workflowName)
        }${this.commandTarget}`,
      );
      // A new run does not reuse the stored inputs the way a retry does, and
      // only the JSON history shows them.
      if (run.inputs && Object.keys(run.inputs).length > 0) {
        lines.push(
          `${dim("Run inputs:")}          swamp workflow history get ${
            quoteShellWord(run.id)
          } --json${this.commandTarget}`,
        );
      }
      return lines;
    }
    return [
      failedSteps.length > 0
        ? `${yellow("To retry failed steps:")}  swamp workflow resume ${
          quoteShellWord(this.workflowName)
        } --run ${quoteShellWord(run.id)}${this.commandTarget}`
        : `${yellow("To inspect the run:")}  swamp workflow history logs ${
          quoteShellWord(run.id)
        }${this.commandTarget}`,
    ];
  }

  private renderDataArtifacts(run: WorkflowRunView): void {
    const withAttributes = showsDataAttributes("log", this.quiet);
    const artifacts: DataArtifact[] = [];
    for (const job of run.jobs) {
      for (const step of job.steps) {
        if (step.dataArtifacts) {
          for (const artifact of step.dataArtifacts) {
            if (!isUserFacingArtifact(artifact)) continue;
            artifacts.push({
              name: artifact.name,
              attributes: withAttributes ? artifact.attributes : undefined,
              ...(withAttributes && artifact.attributesOmitted
                ? { attributesOmitted: true as const }
                : {}),
              source: job.name,
            });
          }
        }
      }
    }
    if (run.workflowDataArtifacts) {
      for (const artifact of run.workflowDataArtifacts) {
        if (!isUserFacingArtifact(artifact)) continue;
        artifacts.push({
          name: artifact.name,
          attributes: withAttributes ? artifact.attributes : undefined,
        });
      }
    }
    const opts: DataBoxOptions = {};
    if (run.inputs && Object.keys(run.inputs).length > 0) {
      opts.globalArguments = run.inputs as Record<string, unknown>;
    }
    if (artifacts.length === 0 && !opts.globalArguments) return;
    const lines = renderDataBox(artifacts, opts);
    for (const line of lines) {
      writeOutput(`  ${line}`);
    }
  }
}

/**
 * a suspension with no `nested`, `wait` or prompt, whose step is not `waiting`,
 * waits on a nested run the caller is not shown or whose link could not be read
 */
function waitsOnNestedRun(
  e: Extract<WorkflowRunEvent, { kind: "suspended" }>,
): boolean {
  if (e.nested !== undefined || e.wait !== undefined || e.prompt !== "") {
    return false;
  }
  const step = e.run.jobs.find((job) => job.name === e.jobId)?.steps
    .find((s) => s.name === e.stepId);
  // without the step in the view there is nothing to go on, so it is reported
  // as a gate
  return step !== undefined && step.status !== "waiting";
}

interface GateToDecide {
  runId: string;
  workflowName: string;
  stepId: string;
}

interface RequestedWait {
  runId: string;
  workflowName?: string;
  jobId: string;
  stepId: string;
  waitId: string;
  deadline: string;
  key?: string;
  scope?: string;
}

function isWaitKeyHolder(value: unknown): value is WaitKeyHolder {
  if (typeof value !== "object" || value === null) return false;
  const holder = value as Record<string, unknown>;
  if (holder.scope !== undefined && typeof holder.scope !== "string") {
    return false;
  }
  return [
    "workflowId",
    "workflowName",
    "key",
    "runId",
    "stepName",
    "waitId",
  ].every((field) => typeof holder[field] === "string");
}

/** every part can come from a server, so each is escaped */
function describeWaitKeyHolder(holder: WaitKeyHolder): string {
  return dim(
    `key ${escapeControlCharacters(holder.key)}${
      holder.scope !== undefined
        ? ` for scope ${escapeControlCharacters(holder.scope)}`
        : ""
    } is held by step ${escapeControlCharacters(holder.stepName)} of workflow ${
      escapeControlCharacters(holder.workflowName)
    } run ${escapeControlCharacters(holder.runId)} (wait ${
      escapeControlCharacters(holder.waitId)
    })`,
  );
}

interface RequestedGate {
  runId: string;
  workflowName?: string;
  jobId: string;
  stepId: string;
  prompt: string;
  timeout?: number;
  fanOutGate?: FanOutGatePrompt;
}

class JsonWorkflowRunRenderer implements WorkflowRunRenderer {
  private _failed = false;
  // gates requested in this stream, nested runs' included, so a run suspended
  // on a nested run can name the gate to decide
  private readonly _gates: RequestedGate[] = [];
  private readonly _waits: RequestedWait[] = [];
  private readonly _waitKeyHolders: WaitKeyHolder[] = [];

  constructor(private readonly inputsReplayed?: boolean) {}

  // the run is saved before its outcome prints, so a print failure must not
  // read as a run failure; prettyJson has no depth limit, only a size one
  private writeRun(run: WorkflowRunView, value: unknown): void {
    try {
      unguardedConsole.log(prettyJson(value));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new UserError(
        `Workflow run ${run.id} was saved with status ${run.status}, but its JSON output could not be written: ${message}`,
      );
    }
  }

  private resultFields(): {
    waitKeyHolders?: WaitKeyHolder[];
    inputsReplayed?: boolean;
  } {
    return {
      ...(this._waitKeyHolders.length > 0
        ? { waitKeyHolders: this._waitKeyHolders }
        : {}),
      ...(this.inputsReplayed !== undefined
        ? { inputsReplayed: this.inputsReplayed }
        : {}),
    };
  }

  handlers(): EventHandlers<WorkflowRunEvent> {
    return {
      validating_inputs: () => {},
      superseded_runs: (e) => {
        unguardedConsole.error(JSON.stringify({
          event: "superseded_runs",
          cancelledRunIds: e.cancelledRunIds,
          ...(e.cancelledNestedRuns
            ? { cancelledNestedRuns: e.cancelledNestedRuns }
            : {}),
          ...(e.stopRequestedNestedRuns
            ? { stopRequestedNestedRuns: e.stopRequestedNestedRuns }
            : {}),
          ...(e.detachedNestedRuns
            ? { detachedNestedRuns: e.detachedNestedRuns }
            : {}),
          ...(e.skippedRuns ? { skippedRuns: e.skippedRuns } : {}),
        }));
      },
      evaluating_workflow: () => {},
      started: () => {},
      job_started: () => {},
      job_completed: () => {},
      job_skipped: () => {},
      job_fanout_planned: (e) => {
        unguardedConsole.error(fanOutRecord(e));
      },
      job_fanout_waiting: (e) => {
        unguardedConsole.error(fanOutRecord(e));
      },
      job_fanout_summary: (e) => {
        unguardedConsole.error(fanOutRecord(e));
      },
      job_fanout_batch_started: (e) => {
        unguardedConsole.error(fanOutRecord(e));
      },
      job_fanout_lane_delayed: (e) => {
        unguardedConsole.error(fanOutRecord(e));
      },
      job_fanout_halted: (e) => {
        unguardedConsole.error(fanOutRecord(e));
      },
      step_started: () => {},
      step_completed: () => {},
      step_skipped: (e) => {
        if (e.reason === "empty_collection") {
          unguardedConsole.error(JSON.stringify({
            step: e.stepId,
            job: e.jobId,
            status: "skipped",
            reason: "empty_collection",
            ...(e.collectionExpression !== undefined && {
              collectionExpression: e.collectionExpression,
            }),
          }));
        }
        if (e.reason === "guarded") {
          unguardedConsole.error(JSON.stringify({
            step: e.stepId,
            job: e.jobId,
            status: "skipped",
            reason: "guarded",
            ...(e.guardExpression !== undefined && {
              guardExpression: e.guardExpression,
            }),
            ...(e.guardResult !== undefined && {
              guardResult: e.guardResult,
            }),
          }));
        }
      },
      step_queued: () => {},
      step_target_disconnected: () => {},
      step_failed: (e) => {
        if (isWaitKeyHolder(e.waitKeyHolder)) {
          this._waitKeyHolders.push(e.waitKeyHolder);
        }
      },
      approval_requested: (e) => {
        this._gates.push({
          runId: e.runId,
          workflowName: e.workflowName,
          jobId: e.jobId,
          stepId: e.stepId,
          prompt: e.prompt,
          timeout: e.timeout,
          ...(e.fanOutGate !== undefined ? { fanOutGate: e.fanOutGate } : {}),
        });
      },
      parked: () => {},
      signal_wait_requested: (e) => {
        this._waits.push({
          runId: e.runId,
          workflowName: e.workflowName,
          jobId: e.jobId,
          stepId: e.stepId,
          waitId: e.waitId,
          deadline: e.deadline,
          ...(e.key !== undefined ? { key: e.key } : {}),
          ...(e.scope !== undefined ? { scope: e.scope } : {}),
        });
      },
      model_resolved: () => {},
      env_var_warning: () => {},
      definition_tags_not_applied: (e) => {
        unguardedConsole.error(JSON.stringify({
          warning: "definition_tags_not_applied",
          jobId: e.jobId,
          stepId: e.stepId,
          definitionName: e.definitionName,
          tagKeys: e.tagKeys,
          message: e.message,
        }));
      },
      method_executing: () => {},
      method_output: () => {},
      method_event: (e) => {
        if (e.event.type === "vault_single_quote_warning") {
          unguardedConsole.error(JSON.stringify({
            warning: "vault_single_quote",
            modelName: e.modelName,
            message: e.event.message,
          }));
        } else if (e.event.type === "sensitive_value_in_command_line") {
          unguardedConsole.error(JSON.stringify({
            warning: "sensitive_value_in_command_line",
            modelName: e.modelName,
            message: e.event.message,
          }));
        } else if (e.event.type === "data_name_portability_warning") {
          unguardedConsole.error(JSON.stringify({
            warning: "data_name_portability",
            modelName: e.modelName,
            message: e.event.message,
          }));
        } else if (e.event.type === "data_spec_change_warning") {
          unguardedConsole.error(JSON.stringify({
            warning: "data_spec_change",
            modelName: e.modelName,
            message: e.event.message,
          }));
        } else if (e.event.type === "vault_value_stored_warning") {
          unguardedConsole.error(JSON.stringify({
            warning: VAULT_VALUE_STORED_WARNING,
            modelName: e.event.modelName ?? e.modelName,
            message: e.event.message,
          }));
        } else if (e.event.type === "stamped_tag_ignored") {
          unguardedConsole.error(JSON.stringify({
            warning: "stamped_tag_ignored",
            modelName: e.modelName,
            message: e.event.message,
          }));
        }
      },
      assert_result: () => {},
      report_started: () => {},
      report_completed: () => {},
      report_failed: () => {},
      completed: (e) => {
        if (e.run.status === "failed" || e.run.status === "cancelled") {
          this._failed = true;
        }
        this.writeRun(e.run, { ...e.run, ...this.resultFields() });
      },
      cancelled: (e) => {
        this._failed = true;
        this.writeRun(e.run, { ...e.run, ...this.resultFields() });
      },
      suspended: (e) => {
        // on a nested wait the gate to decide is the nested run's own, else the
        // latest requested deeper down; with none in this stream, the waiting
        // step is named
        const nested = e.nested;
        // What the nested run itself requested comes first, gate or wait,
        // so a sibling run's earlier gate is never named in its place.
        const ownGate = nested
          ? this._gates.findLast((g) => g.runId === nested.runId)
          : undefined;
        // a run on a server is not sent a nested wait as it is requested, so
        // the suspension names it; a named wait is used only when the nested
        // run has no gate to decide first
        const namedWaits = e.nestedSignalWaits ?? [];
        // A step can wait on a nested run this caller is not shown, which
        // leaves no `nested`: a wait further down is then all there is.
        const hiddenNested = waitsOnNestedRun(e);
        // A wait named for another run is the answer only when no gate of
        // another run is known: with two nested steps it can be a sibling's.
        const otherGate = this._gates.findLast((g) => g.runId !== e.run.id);
        const ownWait = nested && !ownGate
          ? this._waits.findLast((w) => w.runId === nested.runId) ??
            namedWaits.find((w) => w.runId === nested.runId) ??
            (otherGate ? undefined : namedWaits[0])
          : hiddenNested
          ? namedWaits[0]
          : undefined;
        const gate = nested && !ownWait
          ? ownGate ?? this._gates.findLast((g) => g.runId !== e.run.id)
          : undefined;
        const requestedWait = (nested || hiddenNested) && !gate
          ? ownWait ?? this._waits.findLast((w) => w.runId !== e.run.id)
          : undefined;
        const signalRequired = e.wait
          ? {
            workflowName: e.run.workflowName,
            runId: e.run.id,
            stepId: e.stepId,
            jobId: e.jobId,
            waitId: e.wait.id,
            deadline: e.wait.deadline,
            ...(e.wait.key !== undefined ? { key: e.wait.key } : {}),
            ...(e.wait.scope !== undefined ? { scope: e.wait.scope } : {}),
          }
          : requestedWait
          ? {
            workflowName: requestedWait.workflowName ?? nested?.workflowName,
            runId: requestedWait.runId,
            stepId: requestedWait.stepId,
            jobId: requestedWait.jobId,
            waitId: requestedWait.waitId,
            deadline: requestedWait.deadline,
            ...(requestedWait.key !== undefined
              ? { key: requestedWait.key }
              : {}),
            ...(requestedWait.scope !== undefined
              ? { scope: requestedWait.scope }
              : {}),
          }
          : undefined;
        const signalWaits = e.run.jobs.flatMap((job) =>
          job.steps.flatMap((step) =>
            step.status === "waiting" && step.wait
              ? [{
                stepId: step.name,
                jobId: job.name,
                waitId: step.wait.id,
                deadline: step.wait.deadline,
                ...(step.wait.key !== undefined ? { key: step.wait.key } : {}),
                ...(step.wait.scope !== undefined
                  ? { scope: step.wait.scope }
                  : {}),
              }]
              : []
          )
        );
        const waitsField = {
          ...(signalWaits.length > 0 ? { signalWaits } : {}),
          ...(namedWaits.length > 0 ? { nestedSignalWaits: namedWaits } : {}),
        };
        if (signalRequired) {
          this.writeRun(e.run, {
            ...e.run,
            signalRequired,
            ...waitsField,
            ...(e.nested ? { waitingOnNestedRun: e.nested } : {}),
            ...this.resultFields(),
          });
          return;
        }
        this.writeRun(e.run, {
          ...e.run,
          approvalRequired: gate
            ? {
              workflowName: gate.workflowName ?? nested?.workflowName,
              runId: gate.runId,
              stepId: gate.stepId,
              jobId: gate.jobId,
              prompt: gate.prompt,
              timeout: gate.timeout,
              ...(gate.fanOutGate !== undefined
                ? { fanOutGate: gate.fanOutGate }
                : {}),
            }
            : {
              workflowName: e.run.workflowName,
              runId: e.run.id,
              stepId: e.stepId,
              jobId: e.jobId,
              prompt: e.prompt,
              timeout: e.timeout,
              ...(e.fanOutGate !== undefined
                ? { fanOutGate: e.fanOutGate }
                : {}),
            },
          ...waitsField,
          ...(e.nested ? { waitingOnNestedRun: e.nested } : {}),
          ...this.resultFields(),
        });
      },
      error: (e) => {
        throw userErrorFromSwampError(e.error);
      },
    };
  }

  workflowFailed(): boolean {
    return this._failed;
  }
}

/**
 * a step's stdout is one of its attributes and -q hides step output; callers
 * skip reading what is not shown
 */
export function showsDataAttributes(mode: OutputMode, quiet: boolean): boolean {
  return mode === "json" || !quiet;
}

export function createWorkflowRunRenderer(
  mode: OutputMode,
  opts: WorkflowRunRenderOpts,
): WorkflowRunRenderer {
  switch (mode) {
    case "json":
      return new JsonWorkflowRunRenderer(opts.inputsReplayed);
    case "log":
      return new ConsoleWorkflowRunRenderer(opts);
  }
}

export interface WorkflowRunAcceptedData {
  runId: string;
  workflowName: string;
  status: "running";
  detached: true;
}

export function renderWorkflowRunAccepted(
  run: { runId: string; workflowName: string },
  mode: OutputMode,
  commandTarget = "",
): void {
  const data: WorkflowRunAcceptedData = {
    runId: run.runId,
    workflowName: run.workflowName,
    status: "running",
    detached: true,
  };
  if (mode === "json") {
    unguardedConsole.log(JSON.stringify(data, null, 2));
    return;
  }
  // Both come from the server; neither reaches the terminal unescaped.
  const workflowName = escapeControlCharacters(data.workflowName);
  const runId = escapeControlCharacters(data.runId);
  writeOutput([
    `${green("Accepted")} workflow ${workflowName} (run: ${runId})`,
    dim("  The run continues on the server."),
    dim(`  Status: swamp workflow history get ${runId}${commandTarget}`),
    dim(`  Logs:   swamp workflow history logs ${runId}${commandTarget}`),
    dim(`  Cancel: swamp workflow cancel --run ${runId}${commandTarget}`),
  ].join("\n"));
}

type FanOutPlanned = Extract<WorkflowRunEvent, { kind: "job_fanout_planned" }>;
type FanOutMemberView = FanOutPlanned["members"][number];

function memberText(member: FanOutMemberView): string {
  return member.reason !== undefined
    ? `${escapeControlCharacters(member.worker)}: ${
      escapeControlCharacters(member.reason)
    }`
    : escapeControlCharacters(member.worker);
}

function fanOutPlanLines(e: FanOutPlanned): string[] {
  const selector = [
    ...Object.entries(e.selector.labels ?? {}).map(([k, v]) =>
      `${escapeControlCharacters(k)}=${escapeControlCharacters(String(v))}`
    ),
    ...(e.selector.platform !== undefined
      ? [`platform=${escapeControlCharacters(e.selector.platform)}`]
      : []),
  ].join(", ");
  const lines = [
    `fan-out ${dim("-")} ${selector} ${dim("-")} offline ${dim(e.offline)} ${
      dim("-")
    } ${e.plannedLanes} lane${e.plannedLanes === 1 ? "" : "s"}`,
    ...e.members.map((member) =>
      `  ${escapeControlCharacters(member.worker)} ${
        dim(escapeControlCharacters(member.disposition))
      }${
        member.reason !== undefined
          ? dim(` (${escapeControlCharacters(member.reason)})`)
          : ""
      }`
    ),
  ];
  if (e.batches !== undefined) {
    lines.push(
      `rollout ${dim("-")} batches: ${
        e.batches.map((batch) =>
          `[${batch.map(escapeControlCharacters).join(", ")}]`
        ).join(" ")
      } ${dim("-")} ${
        e.maxFailures === null || e.maxFailures === undefined
          ? "no failure budget"
          : e.maxFailures === 0
          ? "halts on the first failed lane"
          : `tolerates ${e.maxFailures} failed lane${
            e.maxFailures === 1 ? "" : "s"
          }`
      }`,
    );
  }
  if (e.approve !== undefined) {
    lines.push(
      `approval gates ${dim("-")} ${
        e.approve.map(escapeControlCharacters).join(", ")
      }`,
    );
  }
  if (e.resumed !== undefined) {
    lines.push(
      `resume ${dim("-")} re-run: ${
        e.resumed.rerun.map(escapeControlCharacters).join(", ") || dim("none")
      } ${dim("-")} kept: ${
        e.resumed.kept.map(escapeControlCharacters).join(", ") || dim("none")
      }${
        e.resumed.held !== undefined && e.resumed.held.length > 0
          ? ` ${dim("-")} held before: ${
            e.resumed.held.map(escapeControlCharacters).join(", ")
          }`
          : ""
      }`,
    );
  }
  return lines;
}

// one single-line record on stderr, as superseded_runs; stdout keeps one document
function fanOutRecord(
  e: Extract<
    WorkflowRunEvent,
    {
      kind:
        | "job_fanout_planned"
        | "job_fanout_waiting"
        | "job_fanout_summary"
        | "job_fanout_batch_started"
        | "job_fanout_lane_delayed"
        | "job_fanout_halted";
    }
  >,
): string {
  const { kind, ...fields } = e;
  return JSON.stringify({ event: kind, ...fields });
}

function formatJitterDelay(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function queueTimeoutText(seconds: number | null): string {
  if (seconds === null) return "serve's queue timeout";
  if (seconds === 0) return "no queue timeout";
  return `queue timeout ${seconds}s`;
}

function fanOutSummaryText(
  e: Extract<WorkflowRunEvent, { kind: "job_fanout_summary" }>,
): string {
  const listed = (label: string, members: FanOutMemberView[]) =>
    members.length === 0
      ? `0 ${label}`
      : `${members.length} ${label} (${members.map(memberText).join(", ")})`;
  return `fan-out ${dim("-")} ` + [
    `${e.matching} matching`,
    e.lanesFailed > 0
      ? `${green(String(e.lanesSucceeded))} succeeded, ${
        red(String(e.lanesFailed))
      } failed`
      : `${green(String(e.lanesSucceeded))} succeeded`,
    listed("excluded", e.excluded),
    listed("skipped", e.skipped),
    ...(e.failedAtPlan.length > 0
      ? [red(listed("failed at plan", e.failedAtPlan))]
      : []),
    ...(e.held !== undefined && e.held.length > 0
      ? [
        yellow(
          `${e.held.length} held (${
            e.held.map(escapeControlCharacters).join(", ")
          })`,
        ),
      ]
      : []),
    ...(e.budget !== undefined
      ? [`budget: ${e.budget.used} failed, ${e.budget.allowed} allowed`]
      : []),
  ].join(dim(" - "));
}

function fanOutHaltText(
  e: Extract<WorkflowRunEvent, { kind: "job_fanout_halted" }>,
): string {
  return red(
    `rollout halted ${dim("-")} ${e.failed.length} failed (${
      e.failed.map(escapeControlCharacters).join(", ")
    }), past a budget of ${e.maxFailures}`,
  ) + ` ${dim("-")} held: ${e.held.map(escapeControlCharacters).join(", ")}`;
}
