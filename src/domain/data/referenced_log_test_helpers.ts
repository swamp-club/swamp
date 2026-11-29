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
import type { UnifiedDataRepository } from "./repositories.ts";
import type { ModelType } from "../models/model_type.ts";
import { outputLogStream } from "../models/command/shell/shell_model.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  type ContentRef,
  contentRefTags,
  digestStream,
  formatStoredLog,
} from "./log_content_ref.ts";

export interface ReferencedRun {
  readonly ref: ContentRef;
  /** the log's bytes as stored: the reference line and stderr */
  readonly stored: Uint8Array;
  /** what the log held before references, which every reader must return */
  readonly expected: Uint8Array;
  readonly logVersion: number;
  readonly resultVersion: number;
}

export interface ReferencedRunOptions {
  readonly behaviorName?: string;
  readonly resultName?: string;
  readonly logName?: string;
  readonly resultTags?: Record<string, string>;
  /** the reference as written, before it is stamped and stored */
  readonly editRef?: (ref: ContentRef) => ContentRef;
}

/** a shell result and a log referencing its stdout, saved as a writer would */
export async function writeReferencedRun(
  repo: Pick<UnifiedDataRepository, "save" | "findByName">,
  type: ModelType,
  modelId: string,
  stdout: string,
  stderr: string,
  options: ReferencedRunOptions = {},
): Promise<ReferencedRun> {
  const behaviorName = options.behaviorName ?? "my-shell";
  const resultName = options.resultName ?? "result";
  const logName = options.logName ?? "log";
  const json = JSON.stringify({
    exitCode: 0,
    executedAt: "2026-11-29T00:00:00.000Z",
    command: `printf '"stdout": "decoy"'`,
    durationMs: 3,
    stdout,
    stderr,
  });
  const prior = await repo.findByName(type, modelId, resultName);
  const { version: resultVersion } = await repo.save(
    type,
    modelId,
    prior ?? Data.create({
      name: resultName,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      tags: {
        type: "resource",
        specName: "result",
        modelName: behaviorName,
        ...options.resultTags,
      },
      ownerDefinition: { ownerType: "model-method", ownerRef: "run" },
    }),
    new TextEncoder().encode(json),
  );
  const result = await repo.findByName(
    type,
    modelId,
    resultName,
    resultVersion,
  );
  const logical = await digestStream(outputLogStream(stdout, stderr));
  const written: ContentRef = {
    kind: CONTENT_REF_KIND_SHELL_STDOUT,
    modelType: type.normalized,
    modelId,
    dataId: result!.id,
    name: resultName,
    version: resultVersion,
    sha256: result!.checksum!,
    logicalSize: logical.size,
    logicalSha256: logical.sha256,
  };
  const ref = options.editRef?.(written) ?? written;
  const stored = formatStoredLog(ref, stderr, behaviorName);
  const priorLog = await repo.findByName(type, modelId, logName);
  const logData = Data.create({
    ...(priorLog ? { id: priorLog.id } : {}),
    name: logName,
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 10,
    tags: {
      type: "file",
      specName: "log",
      modelName: behaviorName,
      ...contentRefTags(ref),
    },
    ownerDefinition: { ownerType: "model-method", ownerRef: "run" },
  });
  const { version: logVersion } = await repo.save(
    type,
    modelId,
    logData,
    stored,
  );
  return {
    ref,
    stored,
    expected: await new Response(outputLogStream(stdout, stderr)).bytes(),
    logVersion,
    resultVersion,
  };
}

/** a plain log, written as before references */
export async function writePlainLog(
  repo: Pick<UnifiedDataRepository, "save">,
  type: ModelType,
  modelId: string,
  content: Uint8Array,
  logName = "log",
): Promise<number> {
  const { version } = await repo.save(
    type,
    modelId,
    Data.create({
      name: logName,
      contentType: "text/plain",
      lifetime: "infinite",
      garbageCollection: 10,
      tags: { type: "file", specName: "log", modelName: "my-shell" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "run" },
    }),
    content,
  );
  return version;
}
