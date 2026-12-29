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

import { WorkerVerifyReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { createContext, type GlobalOptions } from "../context.ts";
import { UserError } from "../../domain/errors.ts";
import { parseLabels } from "./worker_shared.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type {
  WorkerVerifyData,
  WorkerVerifyResponse,
} from "../../serve/protocol.ts";
import { renderWorkerVerify } from "../../presentation/output/worker_output.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const workerVerifyCommand = withRemoteOptions(
  new Command()
    .name("verify")
    .description(
      "Run a fleet probe on connected workers to verify enrollment, scheduling, capability RPC, and data plane connectivity",
    )
    .example("Verify all workers", "swamp worker verify")
    .example("Verify one worker by name", "swamp worker verify my-worker")
    .example(
      "Verify workers with a label selector",
      "swamp worker verify --label gpu=true",
    )
    .arguments("[name:string]")
    .option(
      "--label <label:string>",
      "Filter workers by label key=value (repeatable)",
      { collect: true },
    ),
).action(async function (options: AnyOptions, name?: string) {
  const cliCtx = createContext(options as GlobalOptions, [
    "worker",
    "verify",
  ]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (!server) {
    throw new UserError(
      "Worker verify requires a running orchestrator — pass --server or set SWAMP_SERVE_URL",
    );
  }

  const token = await resolveServerTokenFromOptions(
    server,
    options,
  );
  const labels = parseLabels(options.label);
  const response = await requestServerResponse<WorkerVerifyResponse>(
    { server, token, timeoutMs: 120_000 },
    {
      type: "worker.verify",
      payload: {
        workerName: name,
        labels: Object.keys(labels).length > 0 ? labels : undefined,
      },
    },
    WorkerVerifyReplySchema,
  );
  const data = response.data as unknown as WorkerVerifyData;
  renderWorkerVerify(data, cliCtx.outputMode);
  if (data.failed > 0) {
    Deno.exitCode = 1;
  }
});

export type {
  WorkerProbeResult,
  WorkerVerifyData,
} from "../../serve/protocol.ts";
