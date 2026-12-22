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

import { isExperimentalFlowEnabled } from "../../domain/start/experimental_flow_gate.ts";
import { bold, dim, green, red } from "@std/fmt/colors";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { SummariseEvent } from "../../libswamp/summary/summarise.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import type { Verbosity } from "../../cli/context.ts";
import {
  getSwampLogger,
  writeOutput,
} from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { getTerminalColumns } from "../output/terminal_size.ts";
import type { ActivitySummary } from "../../domain/summary/summary_types.ts";
import {
  escapeControlCharacters,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";

function formatDateTime(iso?: string): string {
  if (!iso) return "unknown";
  try {
    const d = new Date(iso);
    return d.toISOString().replace("T", " ").substring(0, 16);
  } catch {
    return escapeControlCharacters(iso);
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function renderMethodExecutions(
  summary: ActivitySummary,
  verbose: boolean,
): void {
  const models = summary.methodExecutions;
  if (models.length === 0) {
    writeOutput(dim("Direct Method Executions: none"));
    writeOutput("");
    return;
  }

  const totalAll = models.reduce((s, m) => s + m.total, 0);
  const succeededAll = models.reduce((s, m) => s + m.succeeded, 0);
  const failedAll = models.reduce((s, m) => s + m.failed, 0);

  let header =
    `Direct Method Executions (${totalAll} total: ${succeededAll} succeeded`;
  if (failedAll > 0) {
    header += `, ${failedAll} failed`;
  }
  header += ")";
  writeOutput(bold(header));

  const cols = getTerminalColumns();

  for (const raw of models) {
    // escaped before measuring, so padding counts the characters printed
    const model = {
      ...raw,
      methods: raw.methods.map((m) => ({
        ...m,
        method: escapeControlCharacters(m.method),
      })),
    };
    writeOutput(
      `  Behavior: ${bold(escapeControlCharacters(model.modelName))} ${
        dim(`(${escapeControlCharacters(model.type)})`)
      }`,
    );

    const maxMethod = Math.min(
      Math.max(...model.methods.map((m) => m.method.length)),
      Math.floor(cols * 0.4),
    );

    for (const method of model.methods) {
      const label = method.method.padEnd(maxMethod + 3);
      const parts: string[] = [];
      if (method.succeeded > 0) parts.push(green(`\u2713 ${method.succeeded}`));
      if (method.failed > 0) parts.push(red(`\u2717 ${method.failed}`));
      if (method.truncated) {
        parts.push(dim(`(showing ${method.runs.length} of ${method.total})`));
      }
      writeOutput(`    ${label}${parts.join("  ")}`);

      if (verbose) {
        for (const run of method.runs) {
          const time = formatDateTime(run.startedAt);
          const dur = run.durationMs !== undefined
            ? formatDuration(run.durationMs)
            : "";
          const trigger = dim(escapeControlCharacters(run.triggeredBy));
          const statusStr = run.status === "failed"
            ? red(escapeControlCharacters(run.status))
            : dim(escapeControlCharacters(run.status));
          const errStr = run.error
            ? `  ${red(escapeControlCharactersInText(run.error))}`
            : "";
          writeOutput(
            `      ${dim(time)}  ${statusStr}  ${dur}  ${trigger}${errStr}`,
          );
        }
      } else if (method.failed > 0) {
        const lastFailed = [...method.runs]
          .reverse()
          .find((r) => r.status === "failed" && r.error);
        if (lastFailed?.error) {
          writeOutput(
            `    ${"".padEnd(maxMethod + 3)}${
              red(`last error: "${escapeControlCharacters(lastFailed.error)}"`)
            }`,
          );
        }
      }
    }
  }
  writeOutput("");
}

function renderWorkflowRuns(
  summary: ActivitySummary,
  verbose: boolean,
): void {
  const groups = summary.workflows.map((g) => ({
    ...g,
    workflowName: escapeControlCharacters(g.workflowName),
  }));
  if (groups.length === 0) {
    writeOutput(dim("Workflow Runs: none"));
    writeOutput("");
    return;
  }

  const cols = getTerminalColumns();
  const totalAll = groups.reduce((s, g) => s + g.total, 0);
  const succeededAll = groups.reduce((s, g) => s + g.succeeded, 0);
  const failedAll = groups.reduce((s, g) => s + g.failed, 0);

  let header = `Workflow Runs (${totalAll} total: ${succeededAll} succeeded`;
  if (failedAll > 0) {
    header += `, ${failedAll} failed`;
  }
  header += ")";
  writeOutput(bold(header));

  const maxLabel = Math.min(
    Math.max(...groups.map((g) => g.workflowName.length)),
    Math.floor(cols * 0.4),
  );

  for (const group of groups) {
    const label = group.workflowName.padEnd(maxLabel + 2);
    const parts: string[] = [];
    if (group.succeeded > 0) parts.push(green(`\u2713 ${group.succeeded}`));
    if (group.failed > 0) parts.push(red(`\u2717 ${group.failed}`));
    if (group.truncated) {
      parts.push(dim(`(showing ${group.runs.length} of ${group.total})`));
    }
    writeOutput(`  ${label} ${parts.join("  ")}`);

    if (verbose) {
      for (const run of group.runs) {
        const time = formatDateTime(run.startedAt);
        const statusStr = run.status === "failed"
          ? red(escapeControlCharacters(run.status))
          : dim(escapeControlCharacters(run.status));
        const failedAt = run.firstFailedStep
          ? `  ${red(`at ${escapeControlCharacters(run.firstFailedStep)}`)}`
          : "";
        writeOutput(`    ${dim(time)}  ${statusStr}${failedAt}`);

        for (const step of run.steps) {
          const model = step.modelName
            ? ` (${escapeControlCharacters(step.modelName)})`
            : "";
          const dur = step.durationMs !== undefined
            ? `  ${formatDuration(step.durationMs)}`
            : "";
          const stepStatus = step.status === "failed"
            ? red(escapeControlCharacters(step.status))
            : dim(escapeControlCharacters(step.status));
          const errStr = step.error
            ? `  ${red(escapeControlCharactersInText(step.error))}`
            : "";
          writeOutput(
            `      ${escapeControlCharacters(step.jobName)} > ${
              escapeControlCharacters(step.stepName)
            }${model}  ${stepStatus}${dur}${errStr}`,
          );
        }
      }
    } else if (group.failed > 0) {
      const lastFailedRun = [...group.runs]
        .reverse()
        .find((r) => r.status === "failed");
      if (lastFailedRun) {
        const failed = lastFailedRun.steps.filter(
          (s) => s.status === "failed" && s.error,
        );
        const failedStep = failed.find(
          (s) => s.stepName === lastFailedRun.firstFailedStep,
        ) ?? failed[0];
        if (failedStep?.error) {
          writeOutput(
            `  ${"".padEnd(maxLabel + 2)} ${
              red(`last error: "${escapeControlCharacters(failedStep.error)}"`)
            }`,
          );
        }
      }
    }
  }
  writeOutput("");
}

function renderDataSummary(
  summary: ActivitySummary,
  verbose: boolean,
): void {
  const { totalItems, totalVersions, uniqueModels, byModelType } = summary.data;
  if (totalItems === 0) {
    writeOutput(dim("Data: none"));
    return;
  }

  writeOutput(
    bold("Data") +
      ` (${totalItems} items, ${totalVersions} versions, ${uniqueModels} behaviors)`,
  );

  if (verbose && byModelType.length > 0) {
    for (const group of byModelType) {
      writeOutput(
        `  ${
          escapeControlCharacters(group.modelType).padEnd(30)
        } ${group.items} items, ${group.versions} versions`,
      );
    }
  }
}

function renderLogSummary(
  summary: ActivitySummary,
  sinceLabel: string,
  verbosity: Verbosity,
): void {
  const verbose = verbosity === "verbose";

  writeOutput(bold(`Activity summary (last ${sinceLabel})`));
  writeOutput("");

  renderMethodExecutions(summary, verbose);
  renderWorkflowRuns(summary, verbose);
  renderDataSummary(summary, verbose);
}

class LogSummariseRenderer implements Renderer<SummariseEvent> {
  readonly #verbosity: Verbosity;

  constructor(verbosity: Verbosity) {
    this.#verbosity = verbosity;
  }

  handlers(): EventHandlers<SummariseEvent> {
    const logger = getSwampLogger(["summarise"]);
    return {
      completed: (e) => {
        const data = e.data;
        if (data.status === "no_activity") {
          logger.info(`No activity found in the last ${data.sinceLabel}.`);
          if (isExperimentalFlowEnabled((name) => Deno.env.get(name))) {
            logger.info(
              "Run `swamp start` and tell your agent what to automate, or widen the window with --since.",
            );
          }
        } else {
          renderLogSummary(data.summary, data.sinceLabel, this.#verbosity);
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class JsonSummariseRenderer implements Renderer<SummariseEvent> {
  handlers(): EventHandlers<SummariseEvent> {
    return {
      completed: (e) => {
        const data = e.data;
        if (data.status === "no_activity") {
          console.log(
            JSON.stringify({ message: "No activity found." }, null, 2),
          );
        } else {
          console.log(JSON.stringify(data.summary, null, 2));
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

export function createSummariseRenderer(
  mode: OutputMode,
  verbosity: Verbosity,
): Renderer<SummariseEvent> {
  switch (mode) {
    case "json":
      return new JsonSummariseRenderer();
    case "log":
      return new LogSummariseRenderer(verbosity);
  }
}
