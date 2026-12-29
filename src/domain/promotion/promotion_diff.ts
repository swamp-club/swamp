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

import type { ItemDigest } from "./item_digest.ts";

export const PROMOTION_STATES = [
  "in_sync",
  "server_own",
  "new",
  "removed_here",
  "removed_there",
  "server_changed",
  "changed",
  "conflict",
] as const;

export type PromotionState = typeof PROMOTION_STATES[number];

export interface PromotionDigests {
  readonly local: ItemDigest | undefined;
  readonly sent: ItemDigest | undefined;
  readonly server: ItemDigest | undefined;
}

export type DigestsByKey = ReadonlyMap<string, ItemDigest>;

function same(a: ItemDigest | undefined, b: ItemDigest | undefined): boolean {
  return a === undefined || b === undefined ? a === b : a.equals(b);
}

// the first row that applies decides, so the order is the rule
export function promotionState(
  { local, sent, server }: PromotionDigests,
): PromotionState {
  if (same(local, server)) return "in_sync";
  if (local === undefined && sent === undefined) return "server_own";
  if (sent === undefined && server === undefined) return "new";
  if (local === undefined) return "removed_here";
  if (server === undefined && same(local, sent)) return "removed_there";
  if (same(local, sent)) return "server_changed";
  if (same(server, sent)) return "changed";
  return "conflict";
}

/** keyed by `promotionItemKey` */
export function drawPromotionDiff(
  digests: {
    readonly local: DigestsByKey;
    readonly sent: DigestsByKey;
    readonly server: DigestsByKey;
  },
): Map<string, PromotionState> {
  const keys = new Set([
    ...digests.local.keys(),
    ...digests.sent.keys(),
    ...digests.server.keys(),
  ]);
  return new Map(
    [...keys].sort().map((key) => [
      key,
      promotionState({
        local: digests.local.get(key),
        sent: digests.sent.get(key),
        server: digests.server.get(key),
      }),
    ]),
  );
}
