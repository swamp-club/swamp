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

import { bold, cyan, dim, green, red, yellow } from "@std/fmt/colors";
import type { EventHandlers } from "../../libswamp/stream.ts";
import {
  isModelValidateAllData,
  type ModelValidateAllData,
  type ModelValidateData,
  type ModelValidateEvent,
  type ValidationItemData as ModelValidationItemData,
  type ValidationWarningData as ModelValidationWarningData,
} from "../../libswamp/models/validate.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import {
  carryModelWording,
  messageFor,
  modelWording,
} from "../../domain/behavior_wording.ts";
import {
  distinctRemedies,
  type ExpressionPathError,
  expressionPathErrorInModelWords,
} from "../../domain/models/validation_service.ts";
import { formatAvailableKeys } from "../../domain/expressions/schema_path_validator.ts";
import {
  type CommandSurface,
  DEFAULT_COMMAND_SURFACE,
  surfaceNounPlural,
} from "../command_surface.ts";
import {
  escapeControlCharacters,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";

const checkmark = "\u2713";
const cross = "\u2717";
const arrow = "\u2192";
const warning = "\u26A0";

function formatValidationLines(
  validations: ModelValidationItemData[],
): string[] {
  const lines: string[] = [];
  for (const v of validations) {
    if (v.passed) {
      lines.push(`  ${green(checkmark)} ${escapeControlCharacters(v.name)}`);
    } else {
      lines.push(`  ${red(cross)} ${escapeControlCharacters(v.name)}`);
      if (v.expressionErrors?.length) {
        for (const line of formatExpressionErrorLines(v.expressionErrors)) {
          lines.push(line);
        }
      } else if (v.error) {
        lines.push(
          `    ${red(arrow)} ${escapeControlCharactersInText(v.error)}`,
        );
      }
    }
  }
  return lines;
}

// The same layout as formatExpressionPathErrors in the domain, with the
// renderer's indent and fail arrows. Keep the two in step.
function formatExpressionErrorLines(
  errors: readonly ExpressionPathError[],
): string[] {
  const lines: string[] = [];
  for (const err of errors) {
    lines.push(`    ${red(arrow)} ${escapeControlCharacters(err.expression)}`);
    lines.push(`      ${escapeControlCharactersInText(err.error)}`);
    if (err.suggestion) {
      lines.push(`      ${escapeControlCharactersInText(err.suggestion)}`);
    }
    if (err.availableKeys?.length) {
      lines.push(
        `      Available: ${
          escapeControlCharacters(formatAvailableKeys(err.availableKeys))
        }`,
      );
    }
  }
  for (const remedy of distinctRemedies(errors)) {
    lines.push(`    ${escapeControlCharactersInText(remedy)}`);
  }
  return lines;
}

function formatWarningLines(
  warnings: ModelValidationWarningData[],
  surface: CommandSurface,
): string[] {
  const lines: string[] = [];
  for (const w of warnings) {
    lines.push(
      `  ${yellow(warning)} ${yellow(escapeControlCharacters(w.name))}`,
    );
    if (w.envVars) {
      for (const detail of w.envVars) {
        lines.push(
          `    ${escapeControlCharacters(detail.path)} uses ${
            bold(escapeControlCharacters(detail.envVar))
          }`,
        );
      }
    }
    if (w.templates) {
      for (const detail of w.templates) {
        lines.push(
          `    ${escapeControlCharacters(detail.path)} passes ${
            bold(escapeControlCharacters(detail.text))
          }`,
        );
      }
    }
    if (w.secretReferences) {
      for (const detail of w.secretReferences) {
        lines.push(
          `    ${escapeControlCharacters(detail.location)} reads ${
            bold(
              `${escapeControlCharacters(detail.vaultName)}/${
                escapeControlCharacters(detail.key)
              }`,
            )
          }: ${escapeControlCharacters(detail.reason)}`,
        );
      }
    }
    lines.push(
      `    ${yellow(arrow)} ${
        escapeControlCharactersInText(messageFor(w, surface))
      }`,
    );
  }
  return lines;
}

function formatResult(passed: boolean, label: string): string {
  return passed
    ? `${bold(cyan(`${label}:`))} ${green("PASSED")}`
    : `${bold(cyan(`${label}:`))} ${red("FAILED")}`;
}

export interface ModelValidateRenderer extends Renderer<ModelValidateEvent> {
  passed(): boolean;
}

class LogModelValidateRenderer implements ModelValidateRenderer {
  private _passed = true;

  constructor(private readonly surface: CommandSurface) {}

  passed(): boolean {
    return this._passed;
  }

  handlers(): EventHandlers<ModelValidateEvent> {
    return {
      resolving: () => {},
      completed: (e) => {
        const data = validateDataInSurfaceWords(e.data, this.surface);
        if (isModelValidateAllData(data)) {
          this.renderAll(data);
        } else {
          this.renderSingle(data);
        }
      },
      error: (e) => {
        throw carryModelWording(e.error, new UserError(e.error.message));
      },
    };
  }

  private renderSingle(data: ModelValidateData): void {
    this._passed = data.passed;
    const lines: string[] = [];
    lines.push(
      `${bold(cyan("Validating:"))} ${
        bold(escapeControlCharacters(data.modelName))
      } ${dim(`(${escapeControlCharacters(data.type)})`)}`,
    );
    lines.push(...formatValidationLines(data.validations));
    const warnings = data.warnings ?? [];
    for (const line of formatWarningLines(warnings, this.surface)) {
      lines.push(line);
    }

    const passedCount = data.validations.filter((v) => v.passed).length;
    const totalCount = data.validations.length;
    const warningCount = warnings.length;
    const summaryParts = [`${passedCount}/${totalCount} validations passed`];
    if (warningCount > 0) {
      summaryParts.push(
        `${yellow(`${warningCount} warning${warningCount > 1 ? "s" : ""}`)}`,
      );
    }
    lines.push(`${bold(cyan("Summary:"))} ${summaryParts.join(", ")}`);
    lines.push(formatResult(data.passed, "Result"));
    writeOutput(lines.join("\n"));
  }

  private renderAll(data: ModelValidateAllData): void {
    this._passed = data.passed;
    const lines: string[] = [];
    const plural = surfaceNounPlural(this.surface);
    lines.push(bold(cyan(`Validating all ${plural}...`)));

    for (const model of data.models) {
      lines.push("");
      lines.push(
        `${bold(cyan(escapeControlCharacters(model.modelName)))} ${
          dim(`(${escapeControlCharacters(model.type)})`)
        }`,
      );
      lines.push(...formatValidationLines(model.validations));
      const warnings = model.warnings ?? [];
      for (const line of formatWarningLines(warnings, this.surface)) {
        lines.push(line);
      }
      lines.push(formatResult(model.passed, "Result"));
    }

    lines.push("");
    const summaryParts = [
      `${data.totalPassed}/${data.models.length} ${plural} passed`,
    ];
    if (data.totalWarnings > 0) {
      summaryParts.push(
        `${
          yellow(
            `${data.totalWarnings} warning${data.totalWarnings > 1 ? "s" : ""}`,
          )
        }`,
      );
    }
    lines.push(`${bold(cyan("Summary:"))} ${summaryParts.join(", ")}`);
    lines.push(formatResult(data.passed, "Overall"));
    writeOutput(lines.join("\n"));
  }
}

/**
 * errors and warning messages in the spelling of surface; the shape is
 * unchanged. A --server reply has no markers, so it reads as the server wrote
 * it.
 */
function inSurfaceWords<
  T extends {
    validations: ModelValidationItemData[];
    warnings?: ModelValidationWarningData[];
  },
>(data: T, surface: CommandSurface): T {
  if (surface !== "model") return data;
  return {
    ...data,
    validations: data.validations.map((v) => ({
      ...v,
      ...(v.error === undefined ? {} : { error: modelWording(v) ?? v.error }),
      ...(v.expressionErrors === undefined ? {} : {
        expressionErrors: v.expressionErrors.map(
          expressionPathErrorInModelWords,
        ),
      }),
    })),
    ...(data.warnings === undefined ? {} : {
      warnings: data.warnings.map((w) => ({
        ...w,
        message: messageFor(w, surface),
      })),
    }),
  };
}

function validateDataInSurfaceWords(
  data: ModelValidateData | ModelValidateAllData,
  surface: CommandSurface,
): ModelValidateData | ModelValidateAllData {
  if (!isModelValidateAllData(data)) return inSurfaceWords(data, surface);
  return {
    ...data,
    models: data.models.map((m) => inSurfaceWords(m, surface)),
  };
}

class JsonModelValidateRenderer implements ModelValidateRenderer {
  private _passed = true;

  constructor(private readonly surface: CommandSurface) {}

  passed(): boolean {
    return this._passed;
  }

  handlers(): EventHandlers<ModelValidateEvent> {
    return {
      resolving: () => {},
      completed: (e) => {
        const data = validateDataInSurfaceWords(e.data, this.surface);
        this._passed = e.data.passed;
        console.log(JSON.stringify(data, null, 2));
      },
      error: (e) => {
        throw carryModelWording(e.error, new UserError(e.error.message));
      },
    };
  }
}

export function createModelValidateRenderer(
  mode: OutputMode,
  surface: CommandSurface = DEFAULT_COMMAND_SURFACE,
): ModelValidateRenderer {
  switch (mode) {
    case "json":
      return new JsonModelValidateRenderer(surface);
    case "log":
      return new LogModelValidateRenderer(surface);
  }
}
