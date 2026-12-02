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

import { readMethodListing } from "./extension_content_extractor.ts";

/**
 * bare: listed by name only, without description or arguments; omittedSpreads:
 * spreads whose keys push could not read, so their methods are not listed
 */
export interface MethodListingGap {
  bare: string[];
  omittedSpreads: string[];
}

/** built on the catalog's own listing, so it flags exactly what that listing could not read */
export function unlistedMethods(content: string): MethodListingGap | null {
  const listing = readMethodListing(content);
  if (
    !listing ||
    (listing.unreadKeys.length === 0 && listing.unreadSpreads.length === 0)
  ) {
    return null;
  }
  return { bare: listing.unreadKeys, omittedSpreads: listing.unreadSpreads };
}
