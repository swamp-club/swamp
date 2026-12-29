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

import {
  parsePendingGrant,
  type PendingGrant,
} from "../domain/serve/pending_grant.ts";

const PENDING = "oauth-approval";
const ENDED = "oauth-approval-ended";

/** what a hosted serve prints while it waits on an approval, in place of a log record; null once the wait ends */
export function formatGrantLine(grant: PendingGrant | null): string {
  return JSON.stringify(
    grant === null ? { status: ENDED } : { status: PENDING, ...grant },
  );
}

export type GrantLine =
  | { readonly kind: "pending"; readonly grant: PendingGrant }
  | { readonly kind: "ended" };

/** null for any other line, and for a grant that is not well formed */
export function parseGrantLine(line: string): GrantLine | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { status, url, userCode, expiresAt } = parsed as Record<
    string,
    unknown
  >;
  if (status === ENDED) return { kind: "ended" };
  if (status !== PENDING) return null;
  const grant = parsePendingGrant({ url, userCode, expiresAt });
  return grant === null ? null : { kind: "pending", grant };
}
