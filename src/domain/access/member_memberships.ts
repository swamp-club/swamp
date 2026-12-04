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

/** the collectives and IdP groups one source says a member holds */
export interface MembershipSet {
  readonly collectives: readonly string[];
  readonly groups: readonly string[];
}

export type MembershipSourceKind = "link" | "login";

/**
 * one record serve holds for a member: a serve link (delegation) with its
 * linked person, or a server token an OAuth login issued
 */
export interface MembershipSource {
  readonly kind: MembershipSourceKind;
  readonly memberships: MembershipSet;
  /** a standing link, or an active unexpired login token */
  readonly live: boolean;
  /** when live, how recent the source is; otherwise when it ended */
  readonly atMs: number;
}

export interface MemberMemberships {
  readonly live?: MembershipSet & { readonly source: MembershipSourceKind };
  /** set only when there is no live source; it may only add denies */
  readonly remembered?: MembershipSet;
}

const KIND_RANK: Record<MembershipSourceKind, number> = { link: 0, login: 1 };

/**
 * a link is re-read more often than a login, so it wins; sources are never
 * merged, so a stale one cannot widen what a live one allows
 */
export function resolveMemberMemberships(
  sources: readonly MembershipSource[],
): MemberMemberships {
  let live: MembershipSource | undefined;
  let ended: MembershipSource | undefined;
  for (const source of sources) {
    if (source.live) {
      if (
        live === undefined ||
        KIND_RANK[source.kind] < KIND_RANK[live.kind] ||
        (source.kind === live.kind && source.atMs > live.atMs)
      ) live = source;
    } else if (ended === undefined || source.atMs > ended.atMs) {
      ended = source;
    }
  }
  if (live !== undefined) {
    return { live: { ...copy(live.memberships), source: live.kind } };
  }
  return ended === undefined ? {} : { remembered: copy(ended.memberships) };
}

function copy(set: MembershipSet): MembershipSet {
  return { collectives: [...set.collectives], groups: [...set.groups] };
}
