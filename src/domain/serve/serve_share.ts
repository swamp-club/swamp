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

import { z } from "zod";
import { normalizedUuid } from "./instance_id.ts";
import { MemberName } from "./member_name.ts";
import { ShareDigest, ShareName } from "./share_name.ts";

const uuid = z.string().refine((value) => normalizedUuid(value) === value);

/** a member instance's latest document for one share, as the hub stores it */
export const ServeShareRecordSchema = z.looseObject({
  memberName: z.string().refine((value) =>
    MemberName.problem(value) === undefined
  ),
  memberId: uuid,
  instanceId: uuid,
  share: z.string().refine((value) => ShareName.problem(value) === undefined),
  digest: z.string().refine((value) => ShareDigest.isValid(value)),
  receivedAt: z.string().datetime(),
  /** the share left the member's serve.yaml; the last document is kept */
  withdrawn: z.boolean(),
  document: z.unknown(),
});

export type ServeShareRecord = z.infer<typeof ServeShareRecordSchema>;
