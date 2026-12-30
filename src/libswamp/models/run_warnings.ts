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

import type { MethodExecutionEvent } from "../../domain/models/method_events.ts";
import {
  type RunWarningView,
  VAULT_VALUE_STORED_WARNING,
} from "./model_method_run_view.ts";

interface RaisedEvent {
  readonly kind: string;
  readonly modelName?: string;
  readonly jobId?: string;
  readonly stepId?: string;
  readonly event?: MethodExecutionEvent;
}

/** collects the warnings of one run's events for the result it ends with */
export class RunWarnings {
  readonly #raised = new Map<string, RunWarningView>();

  note(raised: RaisedEvent): void {
    const { event, jobId, stepId } = raised;
    if (
      raised.kind !== "method_event" ||
      event?.type !== "vault_value_stored_warning"
    ) return;
    const warning: RunWarningView = {
      warning: VAULT_VALUE_STORED_WARNING,
      modelName: event.modelName ?? raised.modelName ?? "",
      message: event.message,
      ...(jobId !== undefined ? { job: jobId } : {}),
      ...(stepId !== undefined ? { step: stepId } : {}),
    };
    this.#raised.set(JSON.stringify(warning), warning);
  }

  on<R extends object>(run: R): R & { runWarnings?: RunWarningView[] } {
    return this.#raised.size === 0
      ? run
      : { ...run, runWarnings: [...this.#raised.values()] };
  }
}
