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

/** how long an extension's create may take, in serve and on a worker */
export const EVENT_SOURCE_CREATE_TIMEOUT_MS = 5_000;

/** one occurrence in an external system, as an event source reports it */
export interface SourceEvent {
  /**
   * opaque and never empty; the same event has the same id every time it is
   * delivered, since a repeat is recognised by it alone
   */
  readonly id: string;
  /** plain JSON */
  readonly body: unknown;
  readonly attributes?: Readonly<Record<string, string>>;
}

export interface EventSourceRunContext {
  /**
   * resolves once swamp is responsible for the event, and only then may the
   * source acknowledge it upstream; rejects when signal is aborted first, or
   * when an earlier emit is still pending
   */
  emit(event: SourceEvent): Promise<void>;
  /** aborted when the host is done with the source; run returns soon after */
  readonly signal: AbortSignal;
}

/**
 * what an extension's create returns; a run that ends early is started again,
 * unless it threw an error marked stopSource
 */
export interface EventSource {
  run(context: EventSourceRunContext): Promise<void>;
}

/** thrown by a source that starting again cannot help, only a change by someone */
export interface StopSourceError extends Error {
  readonly stopSource: true;
}

/** a property, not a class: an extension is bundled and shares none with swamp */
export function isStopSourceError(error: unknown): boolean {
  return (error as Partial<StopSourceError> | null | undefined)?.stopSource ===
    true;
}
