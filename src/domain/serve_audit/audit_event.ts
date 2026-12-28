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

export const AUDIT_CATEGORIES = [
  "auth",
  "access",
  "execution",
  "secrets",
  "admin",
  "data",
  "system",
] as const;

export type AuditCategory = typeof AUDIT_CATEGORIES[number];

export type AuditStage = "request" | "response";

export const AUDIT_OUTCOMES = ["success", "failure", "denied"] as const;

export type AuditOutcome = typeof AUDIT_OUTCOMES[number];

export interface AuditDecision {
  readonly action: string;
  readonly resourceKind: string;
  readonly resourceName: string;
  readonly effect: "allow" | "deny";
  readonly grantId: string | null;
  readonly principalGroups: readonly string[];
}

export interface ActorIdentity {
  readonly username?: string;
  readonly email?: string;
}

export interface AuditEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly instanceId: string;
  readonly category: AuditCategory;
  readonly stage: AuditStage;
  readonly outcome: AuditOutcome;
  readonly action: string;
  readonly resourceKind: string;
  readonly resourceName: string;
  readonly principalKind: string;
  readonly principalId: string;
  readonly initiatedBy: string;
  readonly principalUsername?: string;
  readonly principalEmail?: string;
  readonly client?: string;
  /** the delegation a linked person acted under; never a token */
  readonly delegation?: string;
  /** the agent that acted for the principal, and its run */
  readonly agent?: string;
  readonly agentRunId?: string;
  readonly sourceIp: string;
  readonly requestId: string;
  readonly methodName?: string;
  readonly detail?: string;
  readonly version?: number;
  readonly sequence?: number;
  readonly digest?: string;
  readonly decision?: AuditDecision;
  readonly hmacKeyVersion?: number;
}

export type ChainedAuditEvent = AuditEvent & {
  readonly version: 1;
  readonly sequence: number;
  readonly digest: string;
};

export function createAuditEvent(
  fields: Omit<AuditEvent, "id" | "timestamp">,
): AuditEvent {
  return {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    ...fields,
  };
}
