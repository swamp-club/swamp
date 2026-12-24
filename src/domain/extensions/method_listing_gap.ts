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
  type ArgumentGap,
  readMethodListing,
} from "./extension_content_extractor.ts";

/**
 * bare: listed by name only, without description or arguments; omitted: spreads
 * (as ...x) or a whole methods value push could not read, so none of it is listed
 */
export interface MethodListingGap {
  bare: string[];
  omitted: string[];
  /** what push could not read of the global arguments and of read methods' arguments */
  arguments: ArgumentGap[];
}

/** built on the catalog's own listing, so it flags exactly what that listing could not read */
export function unlistedMethods(content: string): MethodListingGap | null {
  const listing = readMethodListing(content);
  if (
    !listing ||
    (listing.unreadKeys.length === 0 && listing.unreadSources.length === 0 &&
      listing.argumentGaps.length === 0)
  ) {
    return null;
  }
  return {
    bare: listing.unreadKeys,
    omitted: listing.unreadSources,
    arguments: listing.argumentGaps,
  };
}
