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

import { Data } from "./data.ts";
import type { GarbageCollectionPolicy } from "./data_metadata.ts";
import type { UnifiedDataRepository } from "./repositories.ts";
import { ModelType } from "../models/model_type.ts";
import { outputLogStream } from "../models/command/shell/shell_model.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  type ContentRef,
  contentRefTags,
  digestStream,
  formatStoredLog,
} from "./log_content_ref.ts";

export const SHELL = ModelType.create("command/shell");
export const BEHAVIOR_NAME = "my-shell";
const encoder = new TextEncoder();

export interface ShellNames {
  readonly result: Data;
  readonly logId: string;
  readonly logLimit: GarbageCollectionPolicy;
}

/** a shell behavior's result and log specs, one data id each across versions */
export function shellNames(
  limits: { result?: GarbageCollectionPolicy; log?: GarbageCollectionPolicy } =
    {},
): ShellNames {
  return {
    result: Data.create({
      name: "result",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: limits.result ?? 10,
      tags: { type: "resource", specName: "result", modelName: BEHAVIOR_NAME },
      ownerDefinition: { ownerType: "model-method", ownerRef: "run" },
    }),
    logId: crypto.randomUUID(),
    logLimit: limits.log ?? 10,
  };
}

/** the result bytes; JSON whose stdout attribute the reference reads */
export function resultJson(stdout: string): Uint8Array {
  return encoder.encode(JSON.stringify({
    exitCode: 0,
    executedAt: "2026-11-29T00:00:00.000Z",
    command: "echo",
    durationMs: 1,
    stdout,
    stderr: "",
  }));
}

/** the reference a log stamps for one stored result version */
export async function refTo(
  repo: Pick<UnifiedDataRepository, "findByName">,
  modelId: string,
  version: number,
  stdout: string,
  owner: { type?: ModelType; modelId?: string } = {},
): Promise<ContentRef> {
  const result = (await repo.findByName(SHELL, modelId, "result", version))!;
  const logical = await digestStream(outputLogStream(stdout, ""));
  return {
    kind: CONTENT_REF_KIND_SHELL_STDOUT,
    modelType: (owner.type ?? SHELL).normalized,
    modelId: owner.modelId ?? modelId,
    dataId: result.id,
    name: "result",
    version,
    sha256: result.checksum!,
    logicalSize: logical.size,
    logicalSha256: logical.sha256,
  };
}

export async function saveLog(
  repo: Pick<UnifiedDataRepository, "save">,
  names: ShellNames,
  modelId: string,
  ref: ContentRef,
): Promise<number> {
  const log = Data.create({
    id: names.logId,
    name: "log",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: names.logLimit,
    tags: {
      type: "file",
      specName: "log",
      modelName: BEHAVIOR_NAME,
      ...contentRefTags(ref),
    },
    ownerDefinition: { ownerType: "model-method", ownerRef: "run" },
  });
  const { version } = await repo.save(
    SHELL,
    modelId,
    log,
    formatStoredLog(ref, "", BEHAVIOR_NAME),
  );
  return version;
}

/** one shell run as the writer stores it: the result, then a log referencing it */
export async function writeRun(
  repo: Pick<UnifiedDataRepository, "save" | "findByName">,
  names: ShellNames,
  modelId: string,
  stdout: string,
): Promise<{ result: number; log: number; ref: ContentRef }> {
  const { version } = await repo.save(
    SHELL,
    modelId,
    names.result,
    resultJson(stdout),
  );
  const ref = await refTo(repo, modelId, version, stdout);
  return {
    result: version,
    log: await saveLog(repo, names, modelId, ref),
    ref,
  };
}
