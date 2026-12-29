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

export const MAX_GRANT_URL_CHARS = 2_048;
/** a provider's lifetime for a code is cut to this, so one grant cannot hold a start open for days */
export const MAX_GRANT_LIFETIME_MS = 60 * 60_000;

/** no one approved the code in time, so another start may ask again */
export const DEVICE_GRANT_EXPIRED_CODE = "device_grant_expired";

const USER_CODE = /^[\x21-\x7e]{1,64}$/;

/** an OAuth device grant a serve waits on a person to approve */
export interface PendingGrant {
  readonly url: string;
  readonly userCode: string;
  /** ISO 8601 */
  readonly expiresAt: string;
}

/** null unless every field is one a page or terminal can show as it is */
export function parsePendingGrant(fields: {
  readonly url: unknown;
  readonly userCode: unknown;
  readonly expiresAt: unknown;
}): PendingGrant | null {
  const { userCode, expiresAt } = fields;
  const url = webUrl(fields.url);
  if (url === null) return null;
  if (typeof userCode !== "string" || !USER_CODE.test(userCode)) return null;
  if (typeof expiresAt !== "string") return null;
  const at = Date.parse(expiresAt);
  return Number.isNaN(at)
    ? null
    : { url, userCode, expiresAt: new Date(at).toISOString() };
}

// the parsed form, so a control character or a lookalike host is shown escaped
function webUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_GRANT_URL_CHARS) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return url.href.length > MAX_GRANT_URL_CHARS ? null : url.href;
}

export function grantExpired(grant: PendingGrant, nowMs: number): boolean {
  return Date.parse(grant.expiresAt) <= nowMs;
}
