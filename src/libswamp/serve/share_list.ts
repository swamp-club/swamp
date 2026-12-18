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

import type { LibSwampContext } from "../context.ts";
import type { ServeShareRecord } from "../../domain/serve/serve_share.ts";
import { MemberName } from "../../domain/serve/member_name.ts";
import {
  type FederationAdminEvent,
  runFederationAdmin,
} from "./federation_admin.ts";

/** a share as the hub's data tags describe it; listing never reads a document */
export interface FederationStoredShare {
  /** absent for data whose member definition is gone */
  readonly memberName?: string;
  readonly dataName: string;
  readonly share: string;
  readonly instanceId: string;
  readonly memberId: string;
  readonly digest: string;
  readonly withdrawn: boolean;
  readonly receivedAt: string;
}

export interface FederationShareRead {
  readonly record: ServeShareRecord;
  readonly version: number;
  readonly versions: readonly number[];
  /** when the hub wrote this version */
  readonly updatedAt?: string;
}

/** the hub's stored shares; serve's FederationHub is one */
export interface FederationShareReader {
  listShares(memberName?: string): Promise<FederationStoredShare[]>;
  readShare(
    memberName: string,
    dataName: string,
    version?: number,
  ): Promise<FederationShareRead | null>;
}

export interface FederationShareDeps {
  readonly shares: FederationShareReader;
}

export interface ShareSummary {
  readonly member: string;
  readonly memberId: string;
  readonly instanceId: string;
  readonly share: string;
  readonly digest: string;
  /** when the hub last wrote this share: its arrival, or a withdrawal */
  readonly updatedAt: string;
  readonly withdrawn: boolean;
  readonly dataName: string;
}

export interface ShareListInput {
  readonly member?: string;
}

export interface ShareListData {
  readonly shares: ShareSummary[];
}

export type ShareListEvent = FederationAdminEvent<ShareListData>;

class InvalidMemberNameError extends Error {
  readonly code = "invalid_name";
}

/** never echoes the refused value */
export function requireMemberName(name: string): string {
  const problem = MemberName.problem(name);
  if (problem !== undefined) {
    throw new InvalidMemberNameError(`Invalid member name: ${problem}`);
  }
  return name;
}

function shareSummary(
  share: FederationStoredShare & { readonly memberName: string },
): ShareSummary {
  return {
    member: share.memberName,
    memberId: share.memberId,
    instanceId: share.instanceId,
    share: share.share,
    digest: share.digest,
    updatedAt: share.receivedAt,
    withdrawn: share.withdrawn,
    dataName: share.dataName,
  };
}

function compareSummaries(a: ShareSummary, b: ShareSummary): number {
  return a.member.localeCompare(b.member) ||
    a.instanceId.localeCompare(b.instanceId) ||
    a.share.localeCompare(b.share);
}

/** whose member definition is gone, a share has no name to be read by, so it is left out */
export async function namedShares(
  reader: FederationShareReader,
  member?: string,
): Promise<Array<FederationStoredShare & { readonly memberName: string }>> {
  const listed = await reader.listShares(member);
  return listed.filter((
    share,
  ): share is FederationStoredShare & { readonly memberName: string } =>
    share.memberName !== undefined &&
    (member === undefined || share.memberName === member)
  );
}

export function shareList(
  _ctx: LibSwampContext,
  deps: FederationShareDeps,
  input: ShareListInput = {},
): AsyncGenerator<ShareListEvent> {
  return runFederationAdmin(
    "swamp.serve.member.share.list",
    "share_list_failed",
    async () => {
      const member = input.member === undefined
        ? undefined
        : requireMemberName(input.member);
      const shares = await namedShares(deps.shares, member);
      return { shares: shares.map(shareSummary).sort(compareSummaries) };
    },
  );
}
