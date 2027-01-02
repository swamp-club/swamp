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

import type {
  DuplicateData,
  LinkedIssueData,
  PlanData,
  PullRequestData,
} from "./schemas.ts";
import type {
  EligibleAssignee,
  FetchedIssue,
  SwampClubClient,
} from "./swamp_club.ts";

export function buildNotifyMessage(
  author: string,
  prData: PullRequestData | null,
  planData: PlanData | null,
  duplicate?: DuplicateData | null,
): string {
  if (duplicate) {
    const prText = duplicate.canonicalPrUrl
      ? ` ([PR](${duplicate.canonicalPrUrl}))`
      : "";
    return (
      `Thanks @${author} for reporting this! It turned out to be the same ` +
      `problem as #${duplicate.canonicalIssueNumber}, which has been ` +
      `fixed${prText} and shipped. We appreciate your contribution to swamp.`
    );
  }

  const mergedText = prData?.url ? `[merged](${prData.url})` : "merged";

  const summaryText = planData?.summary
    ? ` We shipped: ${planData.summary}.`
    : "";

  return (
    `Thanks @${author} for reporting this!${summaryText} ` +
    `The fix has been ${mergedText} and a release is on its way. ` +
    `We appreciate your contribution to swamp.`
  );
}

/**
 * Whether the issue author is on swamp-club's team roster. Both sides are
 * swamp-club identities, so the handle is a sound fallback when the server
 * omits the user id — unlike a GitHub login, which is a different namespace.
 */
export function isTeamMember(
  issue: Pick<FetchedIssue, "author" | "authorId">,
  roster: EligibleAssignee[],
): boolean {
  return roster.some((member) =>
    issue.authorId
      ? member.userId === issue.authorId
      : member.username === issue.author
  );
}

/** Explain why notify posted nothing and how the operator can proceed. */
export function notifyUndecided(reason: string): Error {
  return new Error(
    `${reason}, so no thank-you was posted and the phase is still notify. ` +
      "Re-run notify, pass --input force=true to thank the author anyway, " +
      "or run skip_notify.",
  );
}

/** Whether `value` parses as an http or https URL. */
export function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * A security fix must not be announced on a public issue before it ships,
 * and a public issue must not be tracked under one whose milestones its
 * reader cannot see — so a security issue is only ever carried with another
 * security issue. Returns the refusal, or null when the pair is allowed.
 */
export function securityParityError(
  primary: { number: number; type: string },
  linked: { number: number; type: string },
): string | null {
  if ((primary.type === "security") === (linked.type === "security")) {
    return null;
  }
  return `Issue #${primary.number} is ${primary.type} and #${linked.number} ` +
    `is ${linked.type}. A security issue can only be linked to another ` +
    `security issue.`;
}

/**
 * Refuse a type change on the primary that would break security parity
 * with an issue it already carries. `link_issue` checks the pair when it is
 * formed; this covers the primary's type changing afterwards, in `triage`
 * or `fast_forward`. Runs before any upstream write.
 */
export async function assertLinkedParity(
  sc: SwampClubClient,
  primary: { number: number; type: string },
  linked: LinkedIssueData[],
): Promise<void> {
  for (const entry of linked) {
    const issue = await sc.forIssue(entry.issueNumber).fetchIssue();
    if (!issue) {
      throw new Error(
        `Could not fetch linked issue #${entry.issueNumber} to check it can ` +
          `stay linked to a ${primary.type} issue.`,
      );
    }
    const refusal = securityParityError(primary, {
      number: issue.number,
      type: issue.type,
    });
    if (refusal) {
      throw new Error(
        `${refusal} Unlink #${entry.issueNumber} with unlink_issue before ` +
          `making #${primary.number} ${primary.type}.`,
      );
    }
  }
}

/**
 * Warn when the issue about to be linked is already related to another
 * issue that has not shipped: another lifecycle may be carrying it. A
 * warning, not a refusal — status walks only move forward, so a second
 * carrier's transitions are no-ops, and `related_to` is also used by hand.
 */
export async function warnIfCarriedElsewhere(
  sc: SwampClubClient,
  issue: FetchedIssue,
  primary: number,
  logger: { warning: (msg: string, props: Record<string, unknown>) => void },
): Promise<void> {
  for (const r of issue.relationships) {
    if (r.type !== "related_to" && r.type !== "duplicate_of") continue;
    if (r.otherIssueNumber === primary) continue;
    const other = await sc.forIssue(r.otherIssueNumber).fetchIssue();
    if (!other || other.status === "shipped" || other.status === "closed") {
      continue;
    }
    logger.warning(
      "#{issue} is already {type} #{other}, which is {status}; another " +
        "lifecycle may be carrying it",
      {
        issue: issue.number,
        type: r.type,
        other: r.otherIssueNumber,
        status: other.status,
      },
    );
  }
}
