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

import { z } from "zod";
import { DispatchParamsSchema } from "../domain/remote/protocol.ts";

/**
 * each runner gets a per-dispatch credential independent of the control
 * channel's, so session refreshes do not invalidate it
 */
export const RunnerBootstrapParamsSchema = z.object({
  sessionCredential: z.string().min(1),
  dataPlaneUrl: z.string().min(1),
  dataPlaneCapabilities: z.array(z.string().min(1).max(64)).max(32).optional(),
  cacheDirPath: z.string().min(1),
  /**
   * made by the supervisor and removed once the runner exits, so a killed
   * runner leaves none behind; absent, the runner makes its own
   */
  scratchDirPath: z.string().min(1).optional(),
  dispatch: DispatchParamsSchema,
  caCerts: z.array(z.string().min(1)).optional(),
});

export type RunnerBootstrapParams = z.infer<
  typeof RunnerBootstrapParamsSchema
>;

export const RUNNER_CANCEL_GRACE_MS = 10_000;

export const RUNNER_ARGUMENTS_VALIDATED = "runner.argumentsValidated";

/** the worker is back on a new connection, so older ones may be dead */
export const RUNNER_RECONNECTED = "runner.reconnected";

/** the first frame an event source's process reads; it carries no config */
export const SourceBootstrapParamsSchema = z.object({
  source: z.string().min(1),
  type: z.string().min(1),
  bundleFingerprint: z.string().min(1),
  credential: z.string().min(1),
  dataPlaneUrl: z.string().min(1),
  cacheDirPath: z.string().min(1),
  caCerts: z.array(z.string().min(1)).optional(),
  // not in its environment, since a proxy's headers may be credentials
  extraHeaders: z.record(z.string(), z.string()).optional(),
});

export type SourceBootstrapParams = z.infer<typeof SourceBootstrapParamsSchema>;

/** worker to process: abort the source's signal */
export const SOURCE_STOP = "source.stop";

/** process to worker: EmitEventParams' emitted, answered once serve holds it */
export const SOURCE_EMIT = "source.emit";

/** the type of the frame a source's process ends with */
export const SOURCE_ENDED = "source.ended";

/** the argument that makes the runner command run a source, not a dispatch */
export const EVENT_SOURCE_FLAG = "--event-source";

export const EVENT_TOO_LARGE_PROBLEM =
  "the event is larger than 64 MiB, the most a worker can send";
