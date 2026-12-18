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

import { ModelType } from "../model_type.ts";
import type { InstanceId } from "../../serve/instance_id.ts";
import type { ShareName } from "../../serve/share_name.ts";

// importing serve_share_model.ts registers the type, so code that only names it imports this
export const SERVE_SHARE_MODEL_TYPE = ModelType.create("swamp/serve-share");

export const SERVE_SHARE_SPEC = "share";

/** the tags every share record carries, so a reader lists shares without reading a document */
export const SHARE_TAGS = {
  share: "share",
  instanceId: "instanceId",
  memberId: "memberId",
  digest: "digest",
  withdrawn: "withdrawn",
} as const;

/**
 * a share name holds '@' and '/', so the data name carries a hash of it; the
 * share tag and the record name the share itself
 */
export async function shareDataName(
  share: ShareName,
  instanceId: InstanceId,
): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(share.value),
  );
  const hex = Array.from(
    new Uint8Array(hash).subarray(0, 16),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  return `share-${hex}-${instanceId.value}`;
}
