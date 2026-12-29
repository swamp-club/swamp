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
 * Extension-author-facing subset of swamp's audit sink types.
 *
 * These types mirror the audit sink contract that `swamp serve` uses. A CI test
 * in the main swamp repo verifies structural compatibility with the canonical
 * types.
 */

/** The access decision behind an event, when one was made. */
export interface AuditSinkEventDecision {
  readonly action: string;
  readonly resourceKind: string;
  readonly resourceName: string;
  readonly effect: "allow" | "deny";
  readonly grantId: string | null;
  readonly principalGroups: readonly string[];
}

/**
 * One audit event. `principalUsername`, `principalEmail` and `sourceIp` arrive
 * in plain text.
 */
export interface AuditSinkEvent {
  readonly id: string;
  /** ISO 8601. */
  readonly timestamp: string;
  readonly instanceId: string;
  readonly category:
    | "auth"
    | "access"
    | "execution"
    | "secrets"
    | "admin"
    | "data"
    | "system";
  readonly stage: "request" | "response";
  readonly outcome: "success" | "failure" | "denied";
  readonly action: string;
  readonly resourceKind: string;
  readonly resourceName: string;
  readonly principalKind: string;
  readonly principalId: string;
  readonly initiatedBy: string;
  readonly principalUsername?: string;
  readonly principalEmail?: string;
  readonly client?: string;
  readonly delegation?: string;
  readonly agent?: string;
  readonly agentRunId?: string;
  readonly sourceIp: string;
  readonly requestId: string;
  readonly methodName?: string;
  readonly detail?: string;
  readonly version?: number;
  readonly sequence?: number;
  readonly digest?: string;
  readonly decision?: AuditSinkEventDecision;
  readonly hmacKeyVersion?: number;
}

/** Passed to `createSink` beside the parsed config. */
export interface AuditSinkContext {
  /** Aborted once serve is done with the sink. Pass it to `fetch`. */
  readonly signal: AbortSignal;
}

/**
 * Delivers audit events. A batch whose `write` rejects is sent again, so the
 * same event `id` can arrive more than once.
 */
export interface AuditSinkWriter {
  write(events: readonly AuditSinkEvent[]): Promise<void> | void;
  flush?(): Promise<void> | void;
  close?(): Promise<void> | void;
}
