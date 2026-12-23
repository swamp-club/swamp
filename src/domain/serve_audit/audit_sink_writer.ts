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

import type { AuditEvent } from "./audit_event.ts";

export interface AuditSinkContext {
  /** aborted once serve is done with the sink, whether or not it closed cleanly */
  readonly signal: AbortSignal;
}

/**
 * what an extension's createSink returns; serve filters events before write,
 * retries a batch whose write rejects, and bounds every call
 */
export interface AuditSinkWriter {
  write(events: readonly AuditEvent[]): Promise<void> | void;
  flush?(): Promise<void> | void;
  close?(): Promise<void> | void;
}
