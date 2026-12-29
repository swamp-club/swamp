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

import { celString } from "../../domain/data/data_query_command.ts";
import { quoteShellWord } from "../../domain/shell_word.ts";
import { type SwampError, validationFailed } from "../errors.ts";
import {
  parseRequestedType,
  type RecordedDataOwner,
} from "./recorded_owner.ts";

export interface RunSelectorInput {
  runId?: string;
  workflowName?: string;
  modelIdOrName?: string;
  modelType?: string;
  /** set when `modelIdOrName` is an id the caller already resolved */
  byId?: boolean;
  /** absent with `byId` when no behavior was found, so the name is as given */
  expectedName?: string;
  recordedOwner?: RecordedDataOwner;
  dataName?: string;
  includeContent?: boolean;
}

/** an empty run id reads as absent, as it does on a read by workflow */
export function refuseRunOfBehavior(
  input: RunSelectorInput,
): SwampError | undefined {
  const { runId, workflowName, modelIdOrName } = input;
  if (!runId || workflowName || !modelIdOrName) return undefined;
  const requested = parseRequestedType(input.modelType);
  if (!requested.ok) return requested.error;
  const predicate = [
    `workflowRunId == ${celString(runId)}`,
    ...ownerClauses(input, modelIdOrName, requested.modelType?.normalized),
    ...(input.dataName ? [`name == ${celString(input.dataName)}`] : []),
    "version >= 0",
  ].join(" && ");
  const select = input.dataName && input.includeContent
    ? " --select content"
    : "";
  // the advice comes first: serve cuts a long error short
  return validationFailed(
    "A run id picks one of a workflow's runs, not a behavior's. Name the " +
      "workflow with --workflow instead of the behavior, or read what the " +
      `run wrote with: swamp data query ${quoteShellWord(predicate)}${select}`,
  );
}

function ownerClauses(
  input: RunSelectorInput,
  modelIdOrName: string,
  modelType?: string,
): string[] {
  const owner = input.recordedOwner;
  if (owner) return ownerById(owner.modelId, owner.modelType);
  if (input.byId && input.expectedName !== undefined) {
    return ownerById(modelIdOrName, modelType);
  }
  // model() refuses a name several types share, which is why a type was given
  return modelType === undefined ? [`model(${celString(modelIdOrName)})`] : [
    `modelType == ${celString(modelType)}`,
    `modelName == ${celString(modelIdOrName)}`,
  ];
}

function ownerById(modelId: string, modelType?: string): string[] {
  return [
    ...(modelType === undefined
      ? []
      : [`modelType == ${celString(modelType)}`]),
    `modelId == ${celString(modelId)}`,
  ];
}
