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

import { assert } from "@std/assert";
import fc from "fast-check";
import {
  commitConfirmDeadlineAt,
  CONFIRM_FLOOR_MS,
  FORWARD_COMMIT_RESPONSE_BASE_MS,
  MIN_SERVE_UPLOAD_BYTES_PER_SECOND,
} from "./serve_request_deadlines.ts";
import { SERVE_COMMIT_RESPONSE_BASE_MS } from "./serve_datastore_client.ts";
import { CONFIRM_BOUND_MS } from "../../serve/datastore_api.ts";

// Times run from the send; serve's handler starts once the headers arrive, a
// hop later, and the body's upload is inside every side's allowance.
const commit = fc.record({
  hopMs: fc.integer({ min: 0, max: 300 }),
  stagesMs: fc.integer({ min: 0, max: 20_000 }),
  replyBuildMs: fc.integer({ min: 0, max: 300 }),
  bodyBytes: fc.integer({ min: 0, max: 64 * 1024 * 1024 }),
});

function allowanceMs(bodyBytes: number): number {
  return Math.ceil(bodyBytes * 1000 / MIN_SERVE_UPLOAD_BYTES_PER_SECOND);
}

Deno.test("commitConfirmDeadlineAt: serve's reply reaches a forwarding follower and a member before their deadlines whenever the floor leaves room", () => {
  fc.assert(
    fc.property(commit, ({ hopMs, stagesMs, replyBuildMs, bodyBytes }) => {
      const arrivedAt = hopMs;
      const confirmStart = arrivedAt + stagesMs;
      const deadline = commitConfirmDeadlineAt(
        arrivedAt,
        confirmStart,
        CONFIRM_BOUND_MS,
        bodyBytes,
      );
      const upload = allowanceMs(bodyBytes);
      fc.pre(
        confirmStart + CONFIRM_FLOOR_MS <=
          arrivedAt + FORWARD_COMMIT_RESPONSE_BASE_MS - 1_000 + upload,
      );
      const replied = deadline + replyBuildMs + hopMs;
      assert(
        replied <= FORWARD_COMMIT_RESPONSE_BASE_MS + upload,
        `reply at ${replied}, forward deadline ${
          FORWARD_COMMIT_RESPONSE_BASE_MS + upload
        }`,
      );
      assert(replied <= SERVE_COMMIT_RESPONSE_BASE_MS + upload);
    }),
    { numRuns: 5_000 },
  );
});

Deno.test("commitConfirmDeadlineAt: the confirm always gets its floor and never more than its bound", () => {
  fc.assert(
    fc.property(commit, ({ hopMs, stagesMs, bodyBytes }) => {
      const confirmStart = hopMs + stagesMs;
      const deadline = commitConfirmDeadlineAt(
        hopMs,
        confirmStart,
        CONFIRM_BOUND_MS,
        bodyBytes,
      );
      assert(deadline >= confirmStart + CONFIRM_FLOOR_MS);
      assert(deadline <= confirmStart + CONFIRM_BOUND_MS);
    }),
    { numRuns: 5_000 },
  );
});
