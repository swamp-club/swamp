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

import type { PendingGrant } from "../../domain/serve/pending_grant.ts";
import { canonicalServerUrl } from "../auth/oauth_client_register.ts";

/** an OAuth approval as a caller allowed to give it sees it */
export interface HostedWorkspaceApproval {
  readonly code: string;
  readonly url: string;
  /** where the URL leads, to show beside one that is no link */
  readonly host: string;
  /** null when the URL is not on the root's own provider: shown as text, never opened */
  readonly link: string | null;
  /** by the root's clock, since the reader's may be wrong */
  readonly secondsLeft: number;
}

export function approvalOf(
  grant: PendingGrant,
  /** null when the root signs no one in with OAuth */
  rootProvider: string | null,
  now: Date,
): HostedWorkspaceApproval {
  const url = new URL(grant.url);
  return {
    code: grant.userCode,
    url: grant.url,
    host: url.host,
    link: isOnProvider(url, rootProvider) ? grant.url : null,
    secondsLeft: Math.max(
      0,
      Math.floor((Date.parse(grant.expiresAt) - now.getTime()) / 1000),
    ),
  };
}

// the workspace names its own provider, so its word alone must not make a link an admin follows
function isOnProvider(url: URL, provider: string | null): boolean {
  if (provider === null || url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  const trusted = canonicalServerUrl(provider);
  return URL.canParse(trusted) &&
    canonicalServerUrl(url.origin) === new URL(trusted).origin;
}
