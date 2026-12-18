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

import { UserError } from "../../domain/errors.ts";
import { redactServerUrl } from "../../domain/auth/server_url.ts";

export const REDIRECT_REFUSED_CODE = "redirect_refused";

/**
 * the target is shown without its query or userinfo, which can carry a
 * presigned signature or a password
 */
export function refusedRedirectError(
  serverUrl: string,
  method: string,
  path: string,
  status: number,
  location: string | null,
): UserError {
  const base = redactServerUrl(serverUrl) ?? "swamp-club";
  const endpoint = path.split("?")[0];
  let target: string | undefined;
  try {
    target = location
      ? redactServerUrl(new URL(location, `${serverUrl}${path}`).href)
      : undefined;
  } catch {
    target = undefined;
  }
  const answered = target === undefined
    ? `a redirect (HTTP ${status}) that names no usable target`
    : `a redirect (HTTP ${status}) to ${target}`;
  return new UserError(
    `${base} answered ${method.toUpperCase()} ${endpoint} with ${answered}. ` +
      "swamp does not follow a redirect that would carry your key or password, " +
      "so point SWAMP_CLUB_URL (or swamp auth login --club) at the address " +
      "that serves swamp-club directly.",
    REDIRECT_REFUSED_CODE,
  );
}
