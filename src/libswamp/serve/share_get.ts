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
import { ShareName } from "../../domain/serve/share_name.ts";
import {
  isPartialId,
  matchByPartialId,
} from "../../domain/models/model_lookup.ts";
import {
  type FederationAdminEvent,
  runFederationAdmin,
} from "./federation_admin.ts";
import {
  type FederationShareDeps,
  type FederationStoredShare,
  namedShares,
  requireMemberName,
} from "./share_list.ts";

export interface ShareGetInput {
  readonly member: string;
  /** an instance id, or a prefix of one that names a single instance */
  readonly instance: string;
  /** required only when the instance holds more than one share */
  readonly share?: string;
  readonly version?: number;
}

export interface ShareGetData {
  readonly record: ServeShareRecord;
  readonly version: number;
  /** every version the hub keeps, oldest first */
  readonly versions: number[];
  readonly dataName: string;
  /** when the hub wrote this version; an older serve's reply leaves it out */
  readonly updatedAt?: string;
}

export type ShareGetEvent = FederationAdminEvent<ShareGetData>;

class ShareLookupError extends Error {
  constructor(
    readonly code: "not_found" | "ambiguous_instance" | "ambiguous_share",
    message: string,
  ) {
    super(message);
  }
}

const LIST_HINT = "swamp serve member share list shows the stored shares";

function sameId(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function resolveInstance(
  member: string,
  shares: readonly FederationStoredShare[],
  instance: string,
): string {
  const ids = [...new Set(shares.map((share) => share.instanceId))].sort();
  const exact = ids.find((id) => sameId(id, instance));
  if (exact !== undefined) return exact;
  if (isPartialId(instance)) {
    const matched = matchByPartialId(
      ids.map((id) => ({ id, item: id })),
      instance,
    );
    if (matched.status === "found") return matched.match;
    if (matched.status === "ambiguous") {
      throw new ShareLookupError(
        "ambiguous_instance",
        `'${instance}' matches ${matched.matches.length} instances of '${member}': ${
          matched.matches.map((m) => m.id).join(", ")
        }; give more of the id`,
      );
    }
  }
  // a value that is no id prefix is never echoed: it may hold anything
  const named = isPartialId(instance) ? `'${instance}'` : "that id";
  throw new ShareLookupError(
    "not_found",
    `No instance of '${member}' matches ${named}; ${LIST_HINT}`,
  );
}

function resolveShare(
  member: string,
  instanceId: string,
  held: readonly FederationStoredShare[],
  share: string | undefined,
): FederationStoredShare {
  if (share !== undefined) {
    const found = held.find((s) => s.share === share);
    if (found !== undefined) return found;
    const named = ShareName.problem(share) === undefined
      ? `'${share}'`
      : "that name";
    throw new ShareLookupError(
      "not_found",
      `Instance ${instanceId} of '${member}' holds no share named ${named}; ${LIST_HINT}`,
    );
  }
  if (held.length === 1) return held[0];
  throw new ShareLookupError(
    "ambiguous_share",
    `Instance ${instanceId} of '${member}' holds ${held.length} shares: ${
      held.map((s) => s.share).sort().join(", ")
    }; pick one with --share`,
  );
}

export function shareGet(
  _ctx: LibSwampContext,
  deps: FederationShareDeps,
  input: ShareGetInput,
): AsyncGenerator<ShareGetEvent> {
  return runFederationAdmin(
    "swamp.serve.member.share.get",
    "share_get_failed",
    async () => {
      const member = requireMemberName(input.member);
      const shares = await namedShares(deps.shares, member);
      if (shares.length === 0) {
        throw new ShareLookupError(
          "not_found",
          `No shares are stored for member '${member}'; ${LIST_HINT}`,
        );
      }
      const instanceId = resolveInstance(member, shares, input.instance);
      const stored = resolveShare(
        member,
        instanceId,
        shares.filter((s) => s.instanceId === instanceId),
        input.share,
      );
      const read = await deps.shares.readShare(
        member,
        stored.dataName,
        input.version,
      );
      if (read === null) {
        throw new ShareLookupError(
          "not_found",
          input.version === undefined
            ? `The share ${stored.share} of instance ${instanceId} is no longer stored`
            : `The share ${stored.share} of instance ${instanceId} has no version ${input.version}`,
        );
      }
      return {
        record: read.record,
        version: read.version,
        versions: [...read.versions],
        dataName: stored.dataName,
        ...(read.updatedAt !== undefined ? { updatedAt: read.updatedAt } : {}),
      };
    },
  );
}
