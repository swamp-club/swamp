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
import type { SwampError } from "../errors.ts";
import { UserError } from "../../domain/errors.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";

/**
 * matches the server's maximum comment length; validated client-side so callers
 * see a clear error before a round trip.
 */
export const MAX_RIPPLE_LENGTH = 65_536;

export type IssueStatusTransition = "closed" | "open";

export interface IssueCommentData {
  issueNumber: number;
  commentId: string;
  url: string;
  statusChanged?: IssueStatusTransition;
  statusError?: string;
  statusErrorCode?: string;
}

export type IssueCommentEvent =
  | { kind: "completed"; data: IssueCommentData }
  | { kind: "error"; error: SwampError };

export interface IssueCommentInput {
  issueNumber: number;
  body: string;
  statusTransition?: IssueStatusTransition;
}

export interface IssueCommentDeps {
  submitToLab: (input: {
    issueNumber: number;
    body: string;
  }) => Promise<{ commentId: string; url: string }>;
  updateStatus?: (input: {
    issueNumber: number;
    status: IssueStatusTransition;
  }) => Promise<void>;
}

/**
 * server-side checks (profanity, comment-locked, visibility) surface through
 * the infrastructure adapter as UserErrors.
 */
export async function* issueComment(
  ctx: LibSwampContext,
  deps: IssueCommentDeps,
  input: IssueCommentInput,
): AsyncIterable<IssueCommentEvent> {
  yield* withGeneratorSpan(
    "swamp.issue.comment",
    {},
    (async function* () {
      ctx.logger.debug`Posting ripple on issue #${input.issueNumber}`;

      const trimmed = input.body.trim();
      if (trimmed.length === 0) {
        throw new UserError("Ripple body must not be empty.");
      }
      if (input.body.length > MAX_RIPPLE_LENGTH) {
        throw new UserError(
          `Ripple body must not exceed ${MAX_RIPPLE_LENGTH} characters.`,
        );
      }

      const result = await deps.submitToLab({
        issueNumber: input.issueNumber,
        body: input.body,
      });

      const data: IssueCommentData = {
        issueNumber: input.issueNumber,
        commentId: result.commentId,
        url: result.url,
      };

      if (input.statusTransition && deps.updateStatus) {
        try {
          await deps.updateStatus({
            issueNumber: input.issueNumber,
            status: input.statusTransition,
          });
          data.statusChanged = input.statusTransition;
        } catch (err) {
          data.statusError = err instanceof Error ? err.message : String(err);
          data.statusErrorCode = err instanceof UserError && err.code
            ? err.code
            : "status_change_failed";
        }
      }

      yield { kind: "completed", data };
    })(),
  );
}
