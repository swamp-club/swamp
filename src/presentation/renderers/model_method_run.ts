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
import type { ModelMethodRunEvent } from "../../libswamp/models/run.ts";
import { userErrorFromSwampError } from "../../libswamp/errors.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { unguardedConsole } from "../../domain/models/console_guard.ts";
import { messageFor } from "../../domain/behavior_wording.ts";
import { formatReportFrame } from "../output/report_frame.ts";
import { getTerminalColumns } from "../output/terminal_size.ts";
import { dim } from "@std/fmt/colors";
import {
  type DataArtifact,
  type DataBoxOptions,
  formatDuration,
  formatTimestamp,
  isUserFacingArtifact,
  renderDataBox,
  STATUS_COLORS,
  writeBlankLine,
  writeContentLine,
  writeGutterLine,
} from "../output/console_writer.ts";
import {
  type CommandSurface,
  DEFAULT_COMMAND_SURFACE,
  surfaceNoun,
} from "../command_surface.ts";
import {
  escapeControlCharacters,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";

export interface ModelMethodRunRenderOpts {
  modelName: string;
  methodName: string;
  quiet?: boolean;
  verbose?: boolean;
  surface?: CommandSurface;
  /** with --last-evaluated: whether the stored evaluation's inputs were used */
  inputsReplayed?: boolean;
  /** the method runs in this process, so a shell's output may keep its colour */
  localOutput?: boolean;
}

export interface ModelMethodRunRenderer extends Renderer<ModelMethodRunEvent> {
  runFailed(): boolean;
}

const QUIET_BUFFER_LIMIT = 500;

class ConsoleModelMethodRunRenderer implements ModelMethodRunRenderer {
  private modelName: string;
  private methodName: string;
  private quiet: boolean;
  private verbose: boolean;
  private readonly surface: CommandSurface;
  private _failed = false;
  private outputBuffer: string[] = [];
  private readonly localOutput: boolean;
  private keepColor = false;

  constructor(opts: ModelMethodRunRenderOpts) {
    this.localOutput = opts.localOutput ?? false;
    this.modelName = opts.modelName;
    this.methodName = opts.methodName;
    this.quiet = opts.quiet ?? false;
    this.verbose = opts.verbose ?? false;
    this.surface = opts.surface ?? DEFAULT_COMMAND_SURFACE;
  }

  handlers(): EventHandlers<ModelMethodRunEvent> {
    return {
      validating_inputs: () => {},
      resolving_model: () => {},
      auto_created: (e) => {
        writeGutterLine(
          "Created",
          STATUS_COLORS.info,
          `${escapeControlCharacters(e.definitionName)} ${
            dim(`(${escapeControlCharacters(e.modelType)})`)
          }`,
        );
        writeContentLine(
          dim(`at ${escapeControlCharacters(e.definitionPath)}`),
        );
      },
      definition_brought_back: (e) => {
        writeGutterLine(
          "Restored",
          STATUS_COLORS.info,
          escapeControlCharacters(e.message),
        );
      },
      definition_refused_before: (e) => {
        writeGutterLine(
          "Warning",
          STATUS_COLORS.warn,
          escapeControlCharacters(e.message),
        );
      },
      global_args_updated: (e) => {
        writeGutterLine(
          "Updated",
          STATUS_COLORS.info,
          `global arguments on ${escapeControlCharacters(e.definitionName)}`,
        );
      },
      global_args_run_only: (e) => {
        writeGutterLine(
          "This run",
          STATUS_COLORS.info,
          escapeControlCharacters(e.message),
        );
      },
      definition_tags_not_applied: (e) => {
        writeGutterLine(
          "Warning",
          STATUS_COLORS.warn,
          escapeControlCharacters(messageFor(e, this.surface)),
        );
      },
      model_resolved: (e) => {
        this.modelName = e.modelName;
        this.methodName = e.methodName;
        this.keepColor = this.localOutput && isShellExecute(e);
        writeGutterLine(
          "Resolved",
          STATUS_COLORS.info,
          `${escapeControlCharacters(e.modelName)} ${
            dim(`(${escapeControlCharacters(e.modelType)})`)
          }`,
        );
      },
      env_var_warning: (e) => {
        writeGutterLine(
          "Warning",
          STATUS_COLORS.warn,
          `Environment variables detected in ${
            surfaceNoun(this.surface)
          } definition`,
        );
        for (const detail of e.envVars) {
          writeContentLine(
            `${escapeControlCharacters(detail.path)} uses ${
              escapeControlCharacters(detail.envVar)
            }`,
          );
        }
        writeContentLine(
          escapeControlCharactersInText(messageFor(e, this.surface)),
        );
      },
      evaluating_expressions: () => {},
      executing: (e) => {
        writeGutterLine(
          "Executing",
          STATUS_COLORS.info,
          escapeControlCharacters(e.methodName),
          formatTimestamp(),
        );
      },
      method_output: (e) => {
        const line = methodOutputLine(e.line, this.keepColor);
        if (this.quiet) {
          this.outputBuffer.push(line);
          if (this.outputBuffer.length > QUIET_BUFFER_LIMIT) {
            this.outputBuffer.shift();
          }
        } else {
          writeContentLine(line);
        }
      },
      method_event: (e) => {
        switch (e.event.type) {
          case "vault_secret_stored":
            writeGutterLine(
              "Stored",
              STATUS_COLORS.dim,
              `'${escapeControlCharacters(e.event.fieldPath)}' in vault '${
                escapeControlCharacters(e.event.vaultName)
              }'`,
            );
            break;
          case "schema_validation_warning":
            writeGutterLine(
              "Warning",
              STATUS_COLORS.warn,
              `Resource '${
                escapeControlCharacters(e.event.specName)
              }' (instance '${
                escapeControlCharacters(e.event.instanceName)
              }') data does not match schema: ${
                escapeControlCharactersInText(e.event.error)
              }`,
            );
            break;
          case "vault_single_quote_warning":
          case "sensitive_value_in_command_line":
          case "data_name_portability_warning":
          case "data_spec_change_warning":
          case "vault_value_stored_warning":
          case "stamped_tag_ignored":
            writeGutterLine(
              "Warning",
              STATUS_COLORS.warn,
              escapeControlCharactersInText(e.event.message),
            );
            break;
        }
      },
      data_artifact_saved: () => {},
      report_started: () => {},
      report_completed: (e) => {
        if (e.reportName === "@swamp/method-summary") return;
        const frame = formatReportFrame(
          e.reportName,
          e.markdown,
          getTerminalColumns(),
          { showEmpty: this.verbose },
        );
        if (frame === undefined) return;
        writeBlankLine();
        writeGutterLine(
          "Report",
          STATUS_COLORS.info,
          escapeControlCharacters(e.reportName),
        );
        writeOutput(frame);
      },
      report_failed: (e) => {
        writeGutterLine(
          "Warning",
          STATUS_COLORS.warn,
          `Report ${escapeControlCharacters(e.reportName)} failed: ${
            escapeControlCharactersInText(e.error)
          }`,
        );
      },
      completed: (e) => {
        if (e.run.status === "failed") {
          this._failed = true;
          this.replayBufferOnFailure();
          writeBlankLine();
          const duration = e.run.duration
            ? ` ${dim(`in ${formatDuration(e.run.duration)}`)}`
            : "";
          writeGutterLine(
            "Failed",
            STATUS_COLORS.error,
            `${escapeControlCharacters(e.run.methodName)} on ${
              escapeControlCharacters(e.run.modelName)
            }${duration}`,
            formatTimestamp(),
          );
          if (e.run.logFile) {
            writeBlankLine();
            writeContentLine(
              dim(`Full output: ${escapeControlCharacters(e.run.logFile)}`),
            );
          }
        } else {
          writeBlankLine();
          const duration = e.run.duration
            ? ` ${dim(`in ${formatDuration(e.run.duration)}`)}`
            : "";
          writeGutterLine(
            "Completed",
            STATUS_COLORS.success,
            `${escapeControlCharacters(e.run.methodName)} on ${
              escapeControlCharacters(e.run.modelName)
            } succeeded${duration}`,
            formatTimestamp(),
          );
          this.renderDataArtifacts(e.run.dataArtifacts, {
            globalArguments: e.run.globalArguments,
            methodArguments: e.run.methodArguments,
            modelName: e.run.modelName,
          });
        }
      },
      cancelled: (e) => {
        this._failed = true;
        const reason = e.reason
          ? `: ${escapeControlCharactersInText(e.reason)}`
          : "";
        writeBlankLine();
        writeGutterLine(
          "Cancelled",
          STATUS_COLORS.warn,
          `${escapeControlCharacters(e.run.methodName)} on ${
            escapeControlCharacters(e.run.modelName)
          }${reason}`,
          formatTimestamp(),
        );
      },
      auto_gc_started: () => {},
      auto_gc_completed: (e) => {
        if (e.versionsDeleted > 0 || e.dataEntriesExpired > 0) {
          const parts: string[] = [];
          if (e.dataEntriesExpired > 0) {
            parts.push(`${e.dataEntriesExpired} expired`);
          }
          parts.push(`${e.versionsDeleted} version(s) removed`);
          parts.push(`${e.bytesReclaimed} bytes reclaimed`);
          writeGutterLine("Cleanup", STATUS_COLORS.dim, parts.join(", "));
        }
      },
      error: (e) => {
        throw userErrorFromSwampError(e.error);
      },
    };
  }

  runFailed(): boolean {
    return this._failed;
  }

  private replayBufferOnFailure(): void {
    if (!this.quiet || this.outputBuffer.length === 0) return;
    writeBlankLine();
    writeContentLine(dim(`─── output ───`));
    for (const line of this.outputBuffer) {
      writeContentLine(line);
    }
    writeContentLine(dim(`───────────────`));
    this.outputBuffer = [];
  }

  private renderDataArtifacts(
    artifacts: Array<{
      name: string;
      attributes?: Record<string, unknown>;
      attributesOmitted?: true;
      tags?: Record<string, string>;
    }>,
    options?: DataBoxOptions,
  ): void {
    const dataArtifacts: DataArtifact[] = artifacts
      .filter(isUserFacingArtifact)
      .map((a) => ({
        name: a.name,
        attributes: a.attributes,
        ...(a.attributesOmitted ? { attributesOmitted: true as const } : {}),
      }));
    const lines = renderDataBox(dataArtifacts, options);
    for (const line of lines) {
      writeOutput(`  ${line}`);
    }
  }
}

class JsonModelMethodRunRenderer implements ModelMethodRunRenderer {
  private _failed = false;

  constructor(
    private readonly surface: CommandSurface,
    private readonly inputsReplayed?: boolean,
  ) {}

  private result(run: object): object {
    return this.inputsReplayed === undefined
      ? run
      : { ...run, inputsReplayed: this.inputsReplayed };
  }

  handlers(): EventHandlers<ModelMethodRunEvent> {
    return {
      validating_inputs: () => {},
      resolving_model: () => {},
      auto_created: (e) => {
        console.log(JSON.stringify({
          event: "definition_auto_created",
          modelType: e.modelType,
          definitionName: e.definitionName,
          definitionPath: e.definitionPath,
        }));
      },
      definition_brought_back: (e) => {
        console.log(JSON.stringify({
          event: "definition_brought_back",
          definitionName: e.definitionName,
          modelId: e.modelId,
          ...(e.recordedAt === undefined ? {} : { recordedAt: e.recordedAt }),
          message: e.message,
        }));
      },
      definition_refused_before: (e) => {
        console.log(JSON.stringify({
          event: "definition_refused_before",
          definitionName: e.definitionName,
          modelId: e.modelId,
          message: e.message,
        }));
      },
      global_args_updated: (e) => {
        console.log(JSON.stringify({
          event: "global_args_updated",
          definitionName: e.definitionName,
        }));
      },
      global_args_run_only: (e) => {
        console.log(JSON.stringify({
          event: "global_args_run_only",
          definitionName: e.definitionName,
          definitionPath: e.definitionPath,
          argumentNames: e.argumentNames,
          message: e.message,
        }));
      },
      definition_tags_not_applied: (e) => {
        unguardedConsole.error(JSON.stringify({
          warning: "definition_tags_not_applied",
          definitionName: e.definitionName,
          tagKeys: e.tagKeys,
          message: messageFor(e, this.surface),
        }));
      },
      model_resolved: () => {},
      env_var_warning: (e) => {
        console.log(JSON.stringify(
          {
            warning: "env_var_usage",
            modelName: e.modelName,
            envVars: e.envVars,
            message: messageFor(e, this.surface),
          },
          null,
          2,
        ));
      },
      evaluating_expressions: () => {},
      executing: () => {},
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
      data_artifact_saved: () => {},
      report_started: () => {},
      report_completed: () => {},
      report_failed: () => {},
      completed: (e) => {
        if (e.run.status === "failed") this._failed = true;
        console.log(JSON.stringify(this.result(e.run), null, 2));
      },
      cancelled: (e) => {
        this._failed = true;
        console.log(JSON.stringify(this.result(e.run), null, 2));
      },
      auto_gc_started: () => {},
      auto_gc_completed: () => {},
      error: (e) => {
        throw userErrorFromSwampError(e.error);
      },
    };
  }

  runFailed(): boolean {
    return this._failed;
  }
}

export function createModelMethodRunRenderer(
  mode: OutputMode,
  opts: ModelMethodRunRenderOpts,
): ModelMethodRunRenderer {
  switch (mode) {
    case "json":
      return new JsonModelMethodRunRenderer(
        opts.surface ?? DEFAULT_COMMAND_SURFACE,
        opts.inputsReplayed,
      );
    case "log":
      return new ConsoleModelMethodRunRenderer(opts);
  }
}
