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

/**
 * Extension-author-facing subset of swamp's event source types.
 *
 * These types mirror the event source contract. A CI test in the main swamp
 * repo verifies structural compatibility with the canonical types.
 */

/** One occurrence in the external system the source watches. */
export interface SourceEvent {
  /**
   * Never empty, and the same every time the same event is delivered: a repeat
   * is recognised by its `id` alone.
   */
  readonly id: string;
  /** Plain JSON. */
  readonly body: unknown;
  readonly attributes?: Readonly<Record<string, string>>;
}

/** Passed to `run`. */
export interface EventSourceRunContext {
  /**
   * Resolves once swamp is responsible for the event. Only then acknowledge it
   * upstream; if it rejects, never acknowledge it. It rejects when `signal` is
   * aborted first, or when an earlier `emit` is still pending.
   */
  emit(event: SourceEvent): Promise<void>;
  /** Aborted when the host is done with the source. Return soon after. */
  readonly signal: AbortSignal;
}

/**
 * What `create` returns. A run that ends before `signal` aborts is restarted,
 * unless it threw a `StopSourceError`.
 */
export interface EventSource {
  run(context: EventSourceRunContext): Promise<void>;
}

/**
 * Throw one when only a change by an operator can help: the source then stays
 * stopped until swamp is reloaded or restarted. Any error with the property
 * counts: `Object.assign(new Error("..."), { stopSource: true })`.
 */
export interface StopSourceError extends Error {
  readonly stopSource: true;
}
