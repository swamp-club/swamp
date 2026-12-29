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

import type { CommandInvocationData } from "../domain/telemetry/mod.ts";
import type { TelemetryService } from "../domain/telemetry/telemetry_service.ts";
import { UserError } from "../domain/errors.ts";
import { invocationModelType } from "./telemetry_integration.ts";
import { methodRunTelemetry } from "./telemetry_invocation.ts";

export async function recordCommandSuccess(
  service: TelemetryService,
  invocation: CommandInvocationData,
  startedAt: Date,
): Promise<void> {
  const methodRun = methodRunTelemetry(invocation, invocationModelType());
  await service.recordSuccess(
    methodRun.invocation,
    startedAt,
    methodRun.modelType,
  );
}

export async function recordCommandFailure(
  service: TelemetryService,
  invocation: CommandInvocationData,
  startedAt: Date,
  error: Error,
  sensitiveValues: readonly string[],
): Promise<void> {
  const methodRun = methodRunTelemetry(invocation, invocationModelType());
  if (methodRun.concealed) {
    // these methods name the integration or group in their messages
    await service.recordOutcome(
      methodRun.invocation,
      startedAt,
      {
        status: error instanceof UserError ? "user_error" : "error",
        errorType: error.constructor.name,
      },
      methodRun.modelType,
    );
    return;
  }
  await service.recordError(
    methodRun.invocation,
    startedAt,
    error,
    sensitiveValues,
    methodRun.modelType,
  );
}
