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

import { parseWorkspaceName } from "../workspace/workspace_name.ts";
import type { DigestsByKey } from "./promotion_diff.ts";
import type { PromotionRecordRead } from "./promotion_record.ts";

export interface PromotionTarget {
  readonly serverName: string;
  /** nothing shows that the server's workspace is the user's */
  readonly needsExisting: boolean;
  /** empty when the record is not of this server workspace */
  readonly sent: DigestsByKey;
}

export function promotionTarget(
  { workspace, requestedName, record }: {
    readonly workspace: string;
    readonly requestedName?: string;
    readonly record: PromotionRecordRead;
  },
): PromotionTarget {
  const recorded = record.kind === "found" ? record.record : undefined;
  const serverName = parseWorkspaceName(
    requestedName ?? recorded?.serverName ?? workspace,
  );
  if (recorded === undefined || recorded.serverName !== serverName) {
    return { serverName, needsExisting: true, sent: new Map() };
  }
  // the create was never confirmed, so a workspace of the name may be another's
  if (recorded.createPending) {
    return { serverName, needsExisting: true, sent: new Map() };
  }
  return { serverName, needsExisting: false, sent: recorded.sent };
}
