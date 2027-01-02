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

const states = [
  "created",
  "triaging",
  "classified",
  "plan_generated",
  "approved",
  "implementing",
  "verifying",
  "pr_open",
  "pr_failed",
  "releasing",
  "notify",
  "summarizing",
  "done",
] as const;
type State = typeof states[number];

const linkable: State[] = [
  "triaging",
  "classified",
  "plan_generated",
  "approved",
  "implementing",
  "verifying",
  "pr_open",
  "pr_failed",
  "releasing",
];

/** Each method's source states, and its target. Without one the state stays. */
export const steps: Record<string, { from: State[]; to?: State }> = {
  start: {
    from: [
      "created",
      "triaging",
      "classified",
      "plan_generated",
      "approved",
      "implementing",
      "pr_open",
      "pr_failed",
      "releasing",
      "notify",
    ],
    to: "triaging",
  },
  triage: { from: ["triaging"], to: "classified" },
  fast_forward: { from: ["triaging", "classified"], to: "implementing" },
  plan: { from: ["classified"], to: "plan_generated" },
  iterate: { from: ["plan_generated", "approved"], to: "plan_generated" },
  adversarial_review: { from: ["plan_generated"] },
  resolve_findings: { from: ["plan_generated", "approved"] },
  approve: { from: ["plan_generated"], to: "approved" },
  implement: { from: ["approved", "pr_failed"], to: "implementing" },
  verify: { from: ["implementing"], to: "verifying" },
  verification_passed: { from: ["verifying"] },
  verification_failed: { from: ["verifying"], to: "implementing" },
  code_conformance_review: { from: ["verifying"] },
  justify_deviations: { from: ["verifying", "pr_failed"] },
  post_attestation: { from: ["verifying"] },
  link_pr: { from: ["verifying", "pr_open", "pr_failed"], to: "pr_open" },
  watch_pr: { from: ["pr_open"] },
  pr_merged: { from: ["pr_open"], to: "notify" },
  pr_failed: { from: ["pr_open"], to: "pr_failed" },
  complete: { from: ["verifying", "pr_open", "releasing"], to: "notify" },
  notify: { from: ["notify"], to: "summarizing" },
  skip_notify: { from: ["notify"], to: "summarizing" },
  summarize: { from: ["summarizing"], to: "done" },
  link_issue: { from: linkable },
  unlink_issue: { from: linkable },
  mark_duplicate: { from: ["triaging", "classified"], to: "notify" },
};

const record = (name: string) => `self.data["${name}"]`;
const current = (note: string) =>
  `${record(note)} != null && ${record(note)}.attributes.current`;
const clean = (kind: string) => {
  const note = `note-findings-${kind}`;
  const summary = `${record(note)}.attributes.summary`;
  return `${current(note)} && "summary" in ${record(note)}.attributes && ` +
    `${summary}.blocking == 0 && ${summary}.missingVerifiers == 0 && ` +
    `${summary}.errored == 0`;
};
const planDigest = `${record("subject-plan")}.attributes.digest`;
const verification = `${record("swampVerificationResult")}`;
const commit = `${record("swampCommit")}`;

const rules = {
  planReviewed: `${current("note-plan-plan")} && ${clean("plan")}`,
  planApproved: `${record("swampApproval")} != null && ` +
    `${record("swampApproval")}.attributes.plan == ${planDigest}`,
  commitVerified: `${verification} != null && ${commit} != null && ` +
    `${verification}.attributes.allPassed && ` +
    `${verification}.attributes.commit == ${commit}.attributes.commit`,
  codeReviewed: `${clean("conformance")} && ` +
    `${record("subject-conformance")}.attributes.digest == ` +
    `${verification}.attributes.commit + ":" + ${planDigest}`,
};
const readyForPr =
  `(${rules.planApproved}) && (${rules.commitVerified}) && (${rules.codeReviewed})`;

const gates: Record<string, { when: string; message: string }> = {
  approve: {
    when: rules.planReviewed,
    message:
      "The current plan needs an adversarial review with no open critical or high finding. Run swamp_adversarial_review or swamp_resolve_findings.",
  },
  implement: {
    when: rules.planApproved,
    message:
      "The current plan is not the approved one. Run swamp_iterate, review it and approve it.",
  },
  ...Object.fromEntries(
    [
      ["post_attestation", []],
      ["link_pr", ["pr_open"]],
      ["complete", ["pr_open", "releasing"]],
    ].map(([method, past]) => [method, {
      when: (past as string[]).map((state) => `lifecycle.state == "${state}"`)
        .concat(`(${readyForPr})`).join(" || "),
      message:
        "The verified commit needs a code conformance review against the approved plan, with every deviation justified. Run swamp_verification_passed, swamp_code_conformance_review or swamp_justify_deviations.",
    }]),
  ),
};

/** What the item's ledgers need in every state. */
const housekeeping = Object.fromEntries(
  ["note", "link", "set_field", "advance"].map((
    method,
  ) => [method, { from: [...states] }]),
);

export const extension = {
  type: "@swamp/factory/item",
  select: { name: "issue-*" },
  lifecycle: {
    states: [...states],
    initial: "created",
    final: ["done"],
    transitions: {
      ...housekeeping,
      open: { from: ["created"], to: "triaging" },
      ...Object.fromEntries(
        Object.entries(steps).map(([method, { from, to }]) => {
          const gate = gates[method];
          return [`swamp_${method}`, {
            from,
            ...(to ? { to } : {}),
            ...(gate
              ? {
                requires: {
                  when: "${{ " + gate.when + " }}",
                  message: gate.message,
                },
              }
              : {}),
          }];
        }),
      ),
    },
  },
};
