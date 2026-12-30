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

export const PrincipalKindSchema = z.enum(["user", "worker", "service"]);

/** what serve records for every caller when it runs without sign-in */
export const ANONYMOUS_PRINCIPAL = "@anonymous";

export type PrincipalKind = z.infer<typeof PrincipalKindSchema>;

/**
 * no other service: id exists, so a misspelt one is refused rather than
 * silently matching nothing
 */
export const SERVICE_PRINCIPAL_IDS = [
  "scheduler",
  "webhook",
  "lifecycle-timer",
  "lifecycle-trigger",
  "signal-trigger",
  "event-source",
] as const;

export function isServicePrincipalId(id: string): boolean {
  return (SERVICE_PRINCIPAL_IDS as readonly string[]).includes(id);
}

export const SERVICE_PRINCIPAL_CHOICES = SERVICE_PRINCIPAL_IDS.map((id) =>
  `"service:${id}"`
).join(" or ");

function describeAlternatives(items: readonly string[]): string {
  const quoted = items.map((item) => `"${item}"`);
  return `${quoted.slice(0, -1).join(", ")} or ${quoted[quoted.length - 1]}`;
}

export const PrincipalSchema = z.object({
  kind: PrincipalKindSchema,
  id: z.string().min(1),
});

export type Principal = z.infer<typeof PrincipalSchema>;

export function parsePrincipal(value: string): Principal {
  return parsePrincipalOfKinds(value, PrincipalKindSchema.options);
}

/**
 * error messages name exactly the accepted kinds, so a caller that cannot take
 * every kind never suggests one it would refuse
 */
export function parsePrincipalOfKinds(
  value: string,
  kinds: readonly PrincipalKind[],
): Principal {
  const colonIndex = value.indexOf(":");
  if (colonIndex === -1) {
    throw new Error(
      `Invalid principal "${value}": expected ${
        describeAlternatives(kinds.map((k) => `${k}:<id>`))
      }`,
    );
  }
  const kind = value.slice(0, colonIndex);
  const id = value.slice(colonIndex + 1);
  if (id.length === 0) {
    throw new Error(`Invalid principal "${value}": id cannot be empty`);
  }
  const parsed = PrincipalKindSchema.safeParse(kind);
  if (!parsed.success || !kinds.includes(parsed.data)) {
    throw new Error(
      `Invalid principal kind "${kind}": expected ${
        describeAlternatives(kinds)
      }`,
    );
  }
  if (parsed.data === "service" && !isServicePrincipalId(id)) {
    throw new Error(
      `Invalid principal "${value}": expected ${SERVICE_PRINCIPAL_CHOICES}`,
    );
  }
  return { kind: parsed.data, id };
}

export function principalToString(principal: Principal): string {
  return `${principal.kind}:${principal.id}`;
}

/**
 * user:<username> when serve recorded a name for a user principal, the
 * recorded principal otherwise; the rule serve's audit events use for initiatedBy
 */
export function principalLabel(
  principal: string,
  username: string | undefined,
): string {
  if (!username || !principal.startsWith("user:")) return principal;
  return `user:${username}`;
}
