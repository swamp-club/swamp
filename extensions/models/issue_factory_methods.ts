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
import { upstreamStatusForPhase } from "./_lib/issue_status.ts";
import {
  assertLinkedParity,
  buildNotifyMessage,
  isHttpUrl,
  isTeamMember,
  notifyUndecided,
  securityParityError,
  warnIfCarriedElsewhere,
} from "./_lib/lab_rules.ts";
import {
  recordLifecycle,
  recordLifecycleBestEffort,
  recordRipple,
  recordRippleBestEffort,
  recordUpstreamChange,
} from "./_lib/lifecycle_recorder.ts";
import {
  advanceLinked,
  assertLinkedOutcomes,
  linkPrOnLinked,
  type Milestone,
  mirrorMilestone,
} from "./_lib/linked_issues.ts";
import {
  AdversarialReviewSchema,
  AttestationSchema,
  ClassificationSchema,
  CodeConformanceReviewSchema,
  ContextSchema,
  DuplicateSchema,
  FeedbackSchema,
  type LinkedIssueData,
  LinkedIssuesSchema,
  LinkedOutcomeSchema,
  LinkRelationship,
  type Phase,
  type PlanData,
  PlanSchema,
  PlanStepSchema,
  PR_COOLDOWN_MS,
  PrWatchSchema,
  PullRequestSchema,
  StepVerificationSchema,
  SummarySchema,
  VerificationResultSchema,
} from "./_lib/schemas.ts";
import {
  createSwampClubClient,
  type EligibleAssignee,
  loadAuthFile,
  type SwampClubClient,
} from "./_lib/swamp_club.ts";
import { createWatchPrMethod, defaultWatchPrDeps } from "./_lib/watch_pr.ts";

type Handle = { name: string };
interface Context {
  definition: { name: string };
  logger: {
    info: (msg: string, props: Record<string, unknown>) => void;
    warning: (msg: string, props: Record<string, unknown>) => void;
  };
  signal?: AbortSignal;
  lifecycle?: { state: string };
  readResource: (
    name: string,
    version?: number,
  ) => Promise<Record<string, unknown> | null>;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<Handle>;
  runModel?: (
    options: ({ definition: string } | { modelType: string; name: string }) & {
      method: string;
      arguments?: Record<string, unknown>;
    },
  ) => Promise<{ ok: true } | { ok: false; error: { message: string } }>;
}

const ReviewedPlanSchema = AdversarialReviewSchema.extend({
  subject: z.string(),
});
const ReviewedCodeSchema = CodeConformanceReviewSchema.extend({
  subject: z.string(),
});

const records = {
  swampContext: {
    description: "The issue as the Lab had it when it was started",
    schema: ContextSchema,
  },
  swampClassification: {
    description: "Issue triage classification",
    schema: ClassificationSchema,
  },
  swampPlan: {
    description: "The plan as written, under its version number",
    schema: PlanSchema,
  },
  swampFeedback: {
    description: "Human feedback on a plan, one version per round",
    schema: FeedbackSchema.extend({ allFeedback: z.array(z.string()) }),
  },
  swampAdversarialReview: {
    description: "The latest adversarial review, and the plan it is about",
    schema: ReviewedPlanSchema,
  },
  swampApproval: {
    description: "The digest of the approved plan",
    schema: z.object({ plan: z.string(), at: z.string() }),
  },
  swampCommit: {
    description: "The commit that verify started on",
    schema: z.object({ commit: z.string(), branch: z.string() }),
  },
  swampVerificationResult: {
    description: "The verification checklist and its result",
    schema: VerificationResultSchema,
  },
  swampConformanceReview: {
    description: "The latest code conformance review, and what it is about",
    schema: ReviewedCodeSchema,
  },
  swampPullRequest: {
    description: "The pull request linked last",
    schema: PullRequestSchema,
  },
  swampPrWatch: {
    description: "How the last watch of the pull request ended",
    schema: PrWatchSchema,
  },
  swampLinkedIssues: {
    description: "Issues carried with this one",
    schema: LinkedIssuesSchema,
  },
  swampDuplicate: {
    description: "The shipped issue this one duplicates",
    schema: DuplicateSchema,
  },
  swampSummary: {
    description: "The original problem and the delivered outcome",
    schema: SummarySchema,
  },
};
type RecordName = keyof typeof records;
type Stored<N extends RecordName> = z.infer<typeof records[N]["schema"]>;

const now = () => new Date().toISOString();

async function read<N extends RecordName>(
  context: Context,
  name: N,
  version?: number,
): Promise<Stored<N> | null> {
  const found = await context.readResource(name, version);
  return found ? records[name].schema.parse(found) as Stored<N> : null;
}

const write = <N extends RecordName>(
  context: Context,
  name: N,
  data: Stored<N>,
) => context.writeResource(name, name, data as Record<string, unknown>);

/** With a type, the behavior is created when it is not there yet. */
async function run(
  context: Context,
  behavior: string,
  method: string,
  args: Record<string, unknown>,
  modelType?: string,
): Promise<void> {
  if (!context.runModel) {
    throw new Error(
      `${behavior} cannot be reached from a remote worker. Run this locally.`,
    );
  }
  const result = await context.runModel({
    ...(modelType ? { modelType, name: behavior } : { definition: behavior }),
    method,
    arguments: args,
  });
  if (!result.ok) throw new Error(result.error.message);
}

const SubjectSchema = z.object({ subject: z.string(), digest: z.string() });
async function subjectOf(context: Context, kind: "plan" | "conformance") {
  const found = await context.readResource(`subject-${kind}`);
  if (!found) throw new Error(`The item has no current ${kind}.`);
  return SubjectSchema.parse(found);
}

/** Whether a review is still about what the item has now. The ledger takes no other. */
async function isCurrent(
  context: Context,
  kind: "plan" | "conformance",
  review: { subject: string },
) {
  return (await subjectOf(context, kind)).subject === review.subject;
}

const issueNumberOf = (context: Context) =>
  Number(/^issue-(\d+)$/.exec(context.definition.name)?.[1]);

/** The version is part of the text, so the same plan written again is a new one to review. */
function planDocument(plan: PlanData) {
  const list = (items: string[]) => items.map((i) => `- ${i}`).join("\n");
  const body = [
    `Plan version ${plan.version}`,
    plan.summary,
    `## Design\n\n${plan.dddAnalysis}`,
    `## Testing\n\n${plan.testingStrategy}`,
    ...(plan.potentialChallenges.length
      ? [`## Challenges\n\n${list(plan.potentialChallenges)}`]
      : []),
  ].join("\n\n");
  const steps = plan.steps.map((step, i) => ({
    id: `step-${i + 1}`,
    text: [
      `(${step.order}) ${step.description}`,
      ...(step.files.length ? [`Files: ${step.files.join(", ")}`] : []),
      ...(step.risks ? [`Risks: ${step.risks}`] : []),
    ].join("\n"),
  }));
  return {
    body,
    steps: steps.length ? steps : [{ id: "none", text: "No steps" }],
  };
}

async function newPlan(
  context: Context,
  args: Omit<PlanData, "version" | "feedbackIncorporated" | "generatedAt">,
  feedbackIncorporated: string[] = [],
): Promise<{ plan: PlanData; handle: Handle }> {
  const plan: PlanData = {
    version: ((await read(context, "swampPlan"))?.version ?? 0) + 1,
    summary: args.summary,
    dddAnalysis: args.dddAnalysis,
    steps: args.steps,
    testingStrategy: args.testingStrategy,
    potentialChallenges: args.potentialChallenges,
    feedbackIncorporated,
    generatedAt: now(),
  };
  return { plan, handle: await write(context, "swampPlan", plan) };
}

const savePlan = (context: Context, plan: PlanData) =>
  run(context, `${context.definition.name}-plan`, "write", planDocument(plan));

// An empty title is refused by the ledger, and today's model takes one.
const titled = (text: string, fallback: string) =>
  text.split("\n")[0].trim().slice(0, 200) || fallback;

const recordPlanReview = (
  context: Context,
  { subject, findings }: Stored<"swampAdversarialReview">,
) =>
  run(context, `${context.definition.name}-findings`, "record", {
    subject,
    verifier: "adversarial",
    verdict: "pass",
    findings: findings.map((f) => ({
      ...(f.id ? { rule: f.id } : {}),
      severity: f.severity,
      title: titled(f.description, "Finding"),
      detail: f.description,
      tags: [f.category],
      data: {
        resolved: f.resolved,
        ...(f.resolutionNote ? { note: f.resolutionNote } : {}),
      },
    })),
  });

const recordCodeReview = (
  context: Context,
  { subject, steps }: Stored<"swampConformanceReview">,
) =>
  run(context, `${context.definition.name}-findings`, "record", {
    subject,
    verifier: "conformance",
    verdict: "pass",
    findings: steps.filter((s) => s.status !== "implemented").map((s) => ({
      rule: `step-${s.order}`,
      severity: "high",
      title: titled(s.description, s.status),
      detail: s.description,
      tags: [s.status],
      data: {
        resolved: Boolean(s.justification),
        ...(s.justification ? { note: s.justification } : {}),
      },
    })),
  });

const findingsSettings = {
  requiredVerifiers: { plan: ["adversarial"], conformance: ["conformance"] },
  // `resolved` is a mark on the finding, so its severity stays what the review said.
  blocking: [],
  blockWhen:
    'finding.severity in ["critical", "high"] && !("resolved" in finding.data && finding.data.resolved == true)',
};
const planSettings = { requiredSteps: [], approval: "none" };

/** Opens both ledgers and then the item, so a start that stops can run again. */
async function begin(context: Context, title: string): Promise<void> {
  const item = context.definition.name;
  for (
    const [ledger, settings] of [
      ["plan", planSettings],
      ["findings", findingsSettings],
    ] as const
  ) {
    await run(
      context,
      `${item}-${ledger}`,
      "open",
      { settings },
      `@swamp/factory/${ledger}`,
    );
  }
  await run(context, item, "open", { title });
}

async function verifiedCommit(context: Context): Promise<string> {
  const result = await read(context, "swampVerificationResult");
  if (!result?.allPassed) {
    throw new Error(
      "No passing verification result. Record 'swamp_verification_passed' for the verified commit, or 'swamp_verification_failed' to return to implementing.",
    );
  }
  const started = await read(context, "swampCommit");
  if (started && started.commit !== result.commit) {
    throw new Error(
      `The passing verification result is for ${result.commit}, but verify started on ${started.commit}. Record 'swamp_verification_passed' for ${started.commit}, or 'swamp_verification_failed' to return to implementing.`,
    );
  }
  return result.commit;
}

async function pullRequest(context: Context) {
  const found = await read(context, "swampPullRequest");
  if (!found) throw new Error("No pull request linked. Call link_pr first.");
  return found;
}

/** The pull request, once CI has had its time to run. */
async function settledPullRequest(context: Context) {
  const found = await pullRequest(context);
  const elapsed = Date.now() - Date.parse(found.linkedAt);
  if (elapsed < PR_COOLDOWN_MS) {
    const left = Math.ceil((PR_COOLDOWN_MS - elapsed) / 1000);
    throw new Error(
      `PR was linked ${
        Math.floor(elapsed / 1000)
      }s ago. Wait ${left}s more before checking PR status (3-minute cooldown for CI).`,
    );
  }
  return found;
}

const carriedBy = async (context: Context): Promise<LinkedIssueData[]> =>
  (await read(context, "swampLinkedIssues"))?.issues ?? [];

/**
 * Until the switch the Lab must be named for each command, so that no test and
 * no trial writes to the real one with the sign-in of this machine.
 */
function namedLab() {
  const swampClubUrl = Deno.env.get("ISSUE_FACTORY_LAB_URL");
  const swampClubApiKey = Deno.env.get("ISSUE_FACTORY_LAB_KEY");
  if (!swampClubUrl || !swampClubApiKey) {
    throw new Error(
      "Set ISSUE_FACTORY_LAB_URL and ISSUE_FACTORY_LAB_KEY for this command. Until the issue factory replaces the issue lifecycle, it never uses the sign-in of this machine.",
    );
  }
  return { swampClubUrl, swampClubApiKey };
}

/** The issue in the Lab, or null when the Lab cannot be reached. */
const lab = (context: Context) =>
  createSwampClubClient(
    { issueNumber: issueNumberOf(context), ...namedLab() },
    context.logger,
  );

async function requireLab(context: Context): Promise<SwampClubClient> {
  const sc = await lab(context);
  if (!sc) throw new Error("swamp-club is not reachable.");
  return sc;
}

interface Entry {
  step: string;
  status?: string;
  emoji: string;
  summary: string;
  payload?: Record<string, unknown>;
  isVerbose?: boolean;
}
const entryOf = (
  { status = "in_progress", payload = {}, isVerbose = false, ...entry }: Entry,
) => ({ ...entry, targetStatus: status, payload, isVerbose });

/**
 * Tells the Lab, before anything is written to a ledger: a ledger keeps what it
 * was given when the step fails, and the item's own records do not.
 */
async function tell(
  context: Context,
  entry: Entry,
  milestone?: Milestone,
  sc?: SwampClubClient | null,
): Promise<void> {
  const client = sc === undefined ? await lab(context) : sc;
  await recordLifecycle(client, entryOf(entry));
  if (!milestone) return;
  await mirrorMilestone(
    client,
    await carriedBy(context),
    issueNumberOf(context),
    milestone,
    context.logger,
  );
}

type Status = "triaged" | "in_progress" | "shipped";
/** Moves the issue one status on, and then every issue it carries. */
async function advance(
  context: Context,
  sc: SwampClubClient,
  status: Status,
): Promise<void> {
  recordUpstreamChange(
    context.logger,
    `status transition to ${status}`,
    await sc.transitionStatus(status),
  );
  await advanceLinked(sc, await carriedBy(context), status, context.logger);
}

async function retype(
  context: Context,
  sc: SwampClubClient,
  type: Stored<"swampClassification">["type"],
): Promise<void> {
  await assertLinkedParity(
    sc,
    { number: issueNumberOf(context), type },
    await carriedBy(context),
  );
  recordUpstreamChange(
    context.logger,
    "issue type update",
    await sc.updateType(type),
  );
}

/** Assigns the issue to who runs this. It never fails the step. */
async function assign(
  context: Context,
  sc: SwampClubClient,
  assigned: string[],
): Promise<void> {
  const username = (await loadAuthFile())?.username;
  const userId = username ? await sc.resolveUserId(username) : null;
  if (!username || !userId) {
    context.logger.warning(
      "Your swamp-club identity is not known, so the issue is not assigned to you",
      {},
    );
    return;
  }
  if (assigned.includes(userId)) return;
  await sc.updateAssignees([...assigned, userId]);
  await recordLifecycleBestEffort(
    sc,
    context.logger,
    entryOf({
      step: "assigned",
      status: "open",
      summary: `Assigned to ${username}`,
      emoji: "\u{1F464}",
      payload: { username, userId },
    }),
  );
}

const statusNow = (context: Context) =>
  upstreamStatusForPhase((context.lifecycle?.state ?? "triaging") as Phase);

const assertOutcomes = async (
  context: Context,
  outcomes: { issueNumber: number }[] = [],
) => assertLinkedOutcomes(await carriedBy(context), outcomes);

function method<S extends z.ZodType>(
  description: string,
  schema: S,
  execute: (args: z.infer<S>, context: Context) => Promise<Handle[]>,
  options: { rollbackOnFailure?: true; kind?: "read" } = {
    rollbackOnFailure: true,
  },
) {
  return {
    description,
    ...options,
    arguments: schema,
    execute: async (args: z.infer<S>, context: Context) => {
      if (options.kind !== "read") namedLab();
      return { dataHandles: await execute(args, context) };
    },
  };
}

const nothing = z.object({});
const planArguments = z.object({
  summary: z.string(),
  dddAnalysis: z.string(),
  steps: z.array(PlanStepSchema),
  testingStrategy: z.string(),
  potentialChallenges: z.array(z.string()),
});
const outcomeArguments = {
  outcomeMet: z.boolean(),
  linkedOutcomes: z.array(LinkedOutcomeSchema).optional(),
};
/** The pull request that fixed the other issue. What the Lab has goes first. */
function fixOf(
  context: Context,
  canonical: {
    number: number;
    githubPrUrl?: string;
    lifecyclePrUrl?: string;
  },
  given?: string,
): string | undefined {
  // It goes into a public thank-you, so only an http(s) address will do.
  let found: string | undefined;
  for (const url of [canonical.githubPrUrl, canonical.lifecyclePrUrl]) {
    if (!url || found) continue;
    if (isHttpUrl(url)) found = url;
    else {
      context.logger.warning(
        "Ignoring the PR URL recorded for #{canonical} because it is not an http(s) URL: {url}",
        { canonical: canonical.number, url },
      );
    }
  }
  if (found && given && given !== found) {
    context.logger.warning(
      "swamp-club already records {found} for #{canonical}, so the prUrl argument was not used",
      { found, canonical: canonical.number },
    );
  }
  if (!found && !given) {
    context.logger.warning(
      "No PR was found for #{canonical}. Pass prUrl to record it.",
      { canonical: canonical.number },
    );
  }
  return found ?? given;
}

/**
 * Says whether anybody was thanked. The message leaves the plan out: the linked
 * issue's reader may not see it.
 */
async function thankLinkedAuthors(
  context: Context,
  sc: SwampClubClient,
  pr: Stored<"swampPullRequest"> | null,
  known: EligibleAssignee[] | null,
): Promise<boolean> {
  const linked = await carriedBy(context);
  if (linked.length === 0) return false;
  const roster = known ?? await sc.fetchEligibleAssignees();
  if (!roster) {
    context.logger.warning(
      "Could not fetch the team roster, so no linked issue's author was thanked",
      {},
    );
    return false;
  }
  let thanked = false;
  for (const { issueNumber, author, authorId } of linked) {
    if (!author || author === "unknown") continue;
    if (isTeamMember({ author, authorId }, roster)) continue;
    const linkedSc = sc.forIssue(issueNumber);
    const posted = await recordRippleBestEffort(
      linkedSc,
      context.logger,
      buildNotifyMessage(author, pr, null),
    );
    if (!posted) continue;
    thanked = true;
    await recordLifecycleBestEffort(
      linkedSc,
      context.logger,
      entryOf({
        step: "contributor_notified",
        status: "shipped",
        summary: `Thanked @${author}`,
        emoji: "\u{1F64F}",
        payload: { author, primaryIssueNumber: issueNumberOf(context) },
      }),
    );
  }
  return thanked;
}

const watchPullRequest = createWatchPrMethod(defaultWatchPrDeps);
/** The records the watch reads, by the name it knows them under. */
const watchedRecords: Record<string, RecordName> = {
  "pullRequest-main": "swampPullRequest",
  "linkedIssues-main": "swampLinkedIssues",
};

/** What these do outside swamp cannot be taken back, so neither is their record. */
const keepsItsRecord = {};

/** Every method under the name it has today. */
export const methods = {
  start: method(
    "Begin the issue, or go back to triage",
    nothing,
    async (_args, context) => {
      const sc = await requireLab(context);
      const issue = await sc.fetchIssue();
      if (!issue) {
        throw new Error(
          `swamp-club issue #${
            issueNumberOf(context)
          } was not found. Create the issue in swamp-club first, then run 'swamp_start'.`,
        );
      }
      const { title, body, type, status, author, comments } = issue;
      const handle = await write(context, "swampContext", {
        title,
        body,
        type,
        status,
        author,
        comments,
        fetchedAt: now(),
      });
      await tell(
        context,
        {
          step: "triage_started",
          status: "open",
          summary: "Triage started",
          emoji: "\u{1F50D}",
          payload: { issueNumber: issueNumberOf(context) },
        },
        undefined,
        sc,
      );
      await assign(context, sc, issue.assignees.map((a) => a.userId));
      // Once the item is open its ledgers are too, maybe with newer settings.
      if (context.lifecycle?.state === "created") {
        await begin(context, titled(title, context.definition.name));
      }
      return [handle];
    },
  ),
  review: method(
    "Show a version of the plan, or the current one",
    z.object({ version: z.number().optional() }),
    async ({ version }, context) => {
      const plan = await read(context, "swampPlan", version);
      if (!plan) throw new Error("No plan exists yet. Run 'plan' first.");
      context.logger.info(
        "Plan v{version}:\n{summary}\n\nSteps:\n{steps}\n\nTesting: {testing}",
        {
          version: plan.version,
          summary: plan.summary,
          steps: plan.steps.map((s) => `  ${s.order}. ${s.description}`)
            .join("\n"),
          testing: plan.testingStrategy,
        },
      );
      return [];
    },
    { kind: "read" },
  ),
  triage: method(
    "Record the issue classification",
    ClassificationSchema.omit({ classifiedAt: true }),
    async (args, context) => {
      if (
        args.isRegression &&
        !(args.regressionEvidence && args.regressionCounterEvidence &&
          args.regressionVerdict && args.regressionVerdictReasoning)
      ) {
        throw new Error(
          "Regression classification requires adversarial verification: " +
            "regressionEvidence, regressionCounterEvidence, regressionVerdict, " +
            "and regressionVerdictReasoning are all required when isRegression is true.",
        );
      }
      const downgraded = args.isRegression &&
        args.regressionVerdict === "downgraded";
      const found = {
        ...args,
        ...(downgraded
          ? { isRegression: false, regressionIntroducedIn: undefined }
          : {}),
      };
      const handle = await write(context, "swampClassification", {
        ...found,
        classifiedAt: now(),
      });
      const sc = await lab(context);
      if (sc) {
        await retype(context, sc, args.type);
        await advance(context, sc, "triaged");
        const label = found.isRegression ? " (regression)" : "";
        await tell(
          context,
          {
            step: "classified",
            status: "triaged",
            summary: `Classified as ${args.type}${label} (${args.confidence})`,
            emoji: "\u{1F4CB}",
            payload: { ...found, isRegression: found.isRegression ?? false },
          },
          undefined,
          sc,
        );
      }
      return [handle];
    },
  ),
  plan: method(
    "Write the first plan",
    planArguments,
    async (args, context) => {
      const { plan, handle } = await newPlan(context, args);
      const { version } = plan;
      await tell(context, {
        step: "plan_generated",
        status: "triaged",
        summary:
          `Implementation plan generated (v${version}) \u2014 ${args.summary}`,
        emoji: "\u{1F4DD}",
        payload: { version, ...args },
        isVerbose: true,
      });
      await savePlan(context, plan);
      return [handle];
    },
  ),
  iterate: method(
    "Revise the plan with feedback",
    planArguments.extend({ feedback: z.string() }),
    async ({ feedback, ...args }, context) => {
      const reviewed = await read(context, "swampPlan");
      const last = await read(context, "swampFeedback");
      const allFeedback = [...(last?.allFeedback ?? []), feedback];
      const round = (last?.round ?? 0) + 1;
      const feedbackHandle = await write(context, "swampFeedback", {
        round,
        feedback,
        planVersionReviewed: reviewed?.version ?? 0,
        submittedAt: now(),
        allFeedback,
      });
      const { plan, handle } = await newPlan(context, args, allFeedback);
      const reopened = context.lifecycle?.state === "approved";
      const { dddAnalysis: _, ...revision } = args;
      await tell(context, {
        step: "plan_revised",
        status: statusNow(context),
        summary: `${
          reopened ? "Approved plan reopened and revised" : "Plan revised"
        } (v${plan.version}) \u2014 feedback round ${round}`,
        emoji: "\u{1F504}",
        payload: {
          version: plan.version,
          feedbackRound: round,
          ...(reopened ? { reopenedFromApproved: true } : {}),
          feedback,
          ...revision,
        },
        isVerbose: true,
      });
      await savePlan(context, plan);
      return [feedbackHandle, handle];
    },
  ),
  adversarial_review: method(
    "Record the adversarial review of the current plan",
    AdversarialReviewSchema.pick({ findings: true }),
    async ({ findings }, context) => {
      const { subject } = await subjectOf(context, "plan");
      const review = {
        subject,
        planVersion: (await read(context, "swampPlan"))?.version ?? 0,
        findings,
        reviewedAt: now(),
      };
      const handle = await write(context, "swampAdversarialReview", review);
      const count = (severity: string) =>
        findings.filter((f) => f.severity === severity).length;
      const [critical, high] = [count("critical"), count("high")];
      const { planVersion } = review;
      await tell(context, {
        step: "adversarial_review",
        status: "triaged",
        summary:
          `Adversarial review (plan v${planVersion}): ${critical} critical, ${high} high`,
        emoji: "\u{1F50D}",
        payload: {
          planVersion,
          findings,
          critical,
          high,
          medium: count("medium"),
          low: count("low"),
          blockers: critical + high,
        },
        isVerbose: true,
      });
      await recordPlanReview(context, review);
      return [handle];
    },
  ),
  resolve_findings: method(
    "Mark adversarial findings as resolved",
    z.object({
      resolutions: z.array(
        z.object({ findingId: z.string(), resolutionNote: z.string() }),
      ),
    }),
    async ({ resolutions }, context) => {
      const found = await read(context, "swampAdversarialReview");
      if (!found) {
        throw new Error(
          "No adversarial review exists. Run 'swamp_adversarial_review' first.",
        );
      }
      const notes = new Map(
        resolutions.map((r) => [r.findingId, r.resolutionNote]),
      );
      const review = {
        ...found,
        findings: found.findings.map((f) => {
          const resolutionNote = notes.get(f.id);
          return resolutionNote ? { ...f, resolved: true, resolutionNote } : f;
        }),
        reviewedAt: now(),
      };
      const handle = await write(context, "swampAdversarialReview", review);
      const remaining =
        review.findings.filter((f) =>
          !f.resolved && ["critical", "high"].includes(f.severity)
        ).length;
      await tell(context, {
        step: "findings_resolved",
        status: "triaged",
        summary:
          `${resolutions.length} finding(s) resolved, ${remaining} blocking remain`,
        emoji: "\u{2705}",
        payload: { resolved: resolutions.length, remaining, resolutions },
      });
      if (await isCurrent(context, "plan", review)) {
        await recordPlanReview(context, review);
      }
      return [handle];
    },
  ),
  approve: method(
    "Approve the current plan",
    nothing,
    async (_args, context) => {
      const handle = await write(context, "swampApproval", {
        plan: (await subjectOf(context, "plan")).digest,
        at: now(),
      });
      const plan = await read(context, "swampPlan");
      const sc = await lab(context);
      if (sc && plan) {
        await advance(context, sc, "in_progress");
        await tell(
          context,
          {
            step: "plan_approved",
            summary:
              `Plan approved (v${plan.version}) \u2014 implementation starting`,
            emoji: "\u{2705}",
            payload: {
              version: plan.version,
              summary: plan.summary,
              stepsCount: plan.steps.length,
            },
            isVerbose: true,
          },
          undefined,
          sc,
        );
      }
      return [handle];
    },
  ),
  implement: method(
    "Start the implementation",
    nothing,
    async (_args, context) => {
      await tell(context, {
        step: "implementation_started",
        summary: "Implementation started",
        emoji: "\u{1F680}",
      }, { step: "implementation_started" });
      return [];
    },
  ),
  fast_forward: method(
    "Record work that is already done, and go on to implementing",
    z.object({
      summary: z.string(),
      steps: z.array(PlanStepSchema),
      testingStrategy: z.string(),
    }),
    async (args, context) => {
      const classification = await write(context, "swampClassification", {
        type: "platform",
        confidence: "high",
        reasoning: "Ad-hoc work — retroactive tracking issue created",
        classifiedAt: now(),
      });
      const { plan, handle } = await newPlan(context, {
        ...args,
        dddAnalysis: "Retroactive — work already completed",
        potentialChallenges: [],
      });
      const sc = await lab(context);
      if (sc) {
        await retype(context, sc, "platform");
        // The Lab refuses a jump from open to in_progress. It also refuses to
        // go back, which is what a second run asks when the first got further.
        const triaged = await sc.transitionStatus("triaged");
        if (!triaged.ok) {
          recordUpstreamChange(
            context.logger,
            "status transition to in_progress",
            await sc.walkStatusTo("in_progress"),
          );
        }
        await advance(context, sc, "in_progress");
        await tell(
          context,
          {
            step: "fast_forwarded",
            summary:
              `Lifecycle fast-forwarded for ad-hoc work — ${args.summary}`,
            emoji: "\u{23E9}",
            payload: {
              summary: args.summary,
              stepsCount: args.steps.length,
              testingStrategy: args.testingStrategy,
            },
            isVerbose: true,
          },
          undefined,
          sc,
        );
      }
      await savePlan(context, plan);
      const { subject, digest } = await subjectOf(context, "plan");
      const review = {
        subject,
        planVersion: plan.version,
        findings: [],
        reviewedAt: now(),
      };
      const handles = [
        classification,
        handle,
        await write(context, "swampAdversarialReview", review),
        await write(context, "swampApproval", { plan: digest, at: now() }),
      ];
      await recordPlanReview(context, review);
      return handles;
    },
  ),
  verify: method(
    "Start the verification of a commit",
    z.object({ commit: z.string(), branch: z.string() }),
    async (args, context) => {
      const handle = await write(context, "swampCommit", args);
      await tell(context, {
        step: "verification_started",
        summary: `Verification started for ${args.commit} on ${args.branch}`,
        emoji: "\u{1F50D}",
        payload: args,
      });
      return [handle];
    },
  ),
  verification_passed: method(
    "Record the verification checklist",
    z.object({
      workflowRunId: z.string(),
      commit: z.string(),
      branch: z.string(),
      steps: z.array(
        VerificationResultSchema.shape.steps.element.extend({
          method: z.string().default("execute"),
        }),
      ),
    }),
    async (args, context) => {
      const started = await read(context, "swampCommit");
      if (started && started.commit !== args.commit) {
        throw new Error(
          `verify started on ${started.commit}, not ${args.commit}. Record 'swamp_verification_failed' for ${started.commit}, then 'swamp_verify' the new commit.`,
        );
      }
      const count = (status: string) =>
        args.steps.filter((s) => s.status === status).length;
      const stepsCompleted = count("succeeded");
      const stepsTotal = args.steps.length;
      const handle = await write(context, "swampVerificationResult", {
        ...args,
        allPassed: count("failed") === 0,
        stepsCompleted,
        stepsTotal,
        stepsSkipped: count("skipped"),
        stepsFailed: count("failed"),
        verifiedAt: now(),
      });
      const { workflowRunId, commit } = args;
      await tell(context, {
        step: "verification_passed",
        summary: `Verification passed: ${stepsCompleted}/${stepsTotal} steps`,
        emoji: "✅",
        payload: { workflowRunId, commit, stepsCompleted, stepsTotal },
      }, { step: "verification_passed", commit });
      return [handle];
    },
  ),
  verification_failed: method(
    "Go back to implementing after a failed verification",
    z.object({
      workflowRunId: z.string(),
      commit: z.string(),
      branch: z.string(),
      failureReason: z.string(),
    }),
    async ({ branch: _, ...failure }, context) => {
      await tell(context, {
        step: "verification_failed",
        summary: `Verification failed: ${failure.failureReason}`,
        emoji: "❌",
        payload: failure,
      });
      return [];
    },
  ),
  code_conformance_review: method(
    "Record how the verified commit compares with the approved plan",
    z.object({ steps: z.array(StepVerificationSchema) }),
    async ({ steps }, context) => {
      const commit = await verifiedCommit(context);
      const plan = await subjectOf(context, "plan");
      const planVersion = (await read(context, "swampPlan"))?.version ?? 0;
      const deviations = steps.filter((s) => s.status !== "implemented");
      const deviated = deviations.length;
      const implemented = steps.length - deviated;
      const unjustified = deviations.filter((s) => !s.justification).length;
      await tell(context, {
        step: "code_conformance_review",
        summary:
          `Code conformance review of ${commit} (plan v${planVersion}): ${implemented} implemented, ${deviated} deviated (${unjustified} unjustified)`,
        emoji: "\u{1F50D}",
        payload: {
          commit,
          planVersion,
          steps,
          implemented,
          deviated,
          unjustified,
        },
        isVerbose: true,
      });
      await run(context, context.definition.name, "advance", {
        kind: "conformance",
        digest: `${commit}:${plan.digest}`,
      });
      const review = {
        subject: (await subjectOf(context, "conformance")).subject,
        planVersion,
        commit,
        steps,
        reviewedAt: now(),
      };
      const handle = await write(context, "swampConformanceReview", review);
      await recordCodeReview(context, review);
      return [handle];
    },
  ),
  justify_deviations: method(
    "Say why the code differs from the plan",
    z.object({
      justifications: z.array(
        z.object({ order: z.number(), justification: z.string() }),
      ),
    }),
    async ({ justifications }, context) => {
      const found = await read(context, "swampConformanceReview");
      if (!found) {
        throw new Error(
          "No code conformance review exists. Run 'swamp_code_conformance_review' first.",
        );
      }
      const reasons = new Map(
        justifications.map((j) => [j.order, j.justification]),
      );
      const review = {
        ...found,
        steps: found.steps.map((s) => {
          const justification = reasons.get(s.order);
          return justification ? { ...s, justification } : s;
        }),
        reviewedAt: now(),
      };
      const handle = await write(context, "swampConformanceReview", review);
      const remaining =
        review.steps.filter((s) =>
          s.status !== "implemented" && !s.justification
        ).length;
      await tell(context, {
        step: "deviations_justified",
        summary:
          `${justifications.length} deviation(s) justified, ${remaining} unjustified remain`,
        emoji: "\u{2705}",
        payload: {
          justified: justifications.length,
          remaining,
          justifications,
        },
      });
      if (await isCurrent(context, "conformance", review)) {
        await recordCodeReview(context, review);
      }
      return [handle];
    },
  ),
  post_attestation: method(
    "Post the attestation of the reviewed commit",
    z.object({ attestation: z.string().min(1) }),
    async ({ attestation }, context) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(attestation);
      } catch {
        throw new Error("attestation input is not valid JSON");
      }
      const checked = AttestationSchema.safeParse(parsed);
      if (!checked.success) {
        throw new Error(
          `attestation does not match AttestationSchema:\n${
            z.prettifyError(checked.error)
          }`,
        );
      }
      // The gate ties the ledger's review to this commit. The item's own review
      // record can be of an older one when the ledger was written directly.
      const commit = await verifiedCommit(context);
      if (checked.data.subject.commit !== commit) {
        throw new Error(
          `The attestation is for ${checked.data.subject.commit}, but the code conformance review covers ${commit}.`,
        );
      }
      const sc = await requireLab(context);
      const { id } = await sc.postAttestation(checked.data);
      // It is posted, so nothing after this may fail the step: a second run
      // would post it twice.
      await recordLifecycleBestEffort(
        sc,
        context.logger,
        entryOf({
          step: "attestation_posted",
          summary: "Verification attestation posted to swamp-club",
          emoji: "\u{1F4DC}",
          payload: {
            attestationId: id,
            commit,
            gatePassed: checked.data.gate.allPassed,
          },
        }),
      );
      await mirrorMilestone(
        sc,
        await carriedBy(context),
        issueNumberOf(context),
        { step: "attestation_posted", attestationId: id, commit },
        context.logger,
      );
      context.logger.info("Attestation {id} posted", { id });
      return [];
    },
    keepsItsRecord,
  ),
  link_pr: method(
    "Link the pull request",
    z.object({ url: z.string().min(1) }),
    async ({ url }, context) => {
      const attempt =
        ((await read(context, "swampPullRequest"))?.attempt ?? 0) + 1;
      const handle = await write(context, "swampPullRequest", {
        url,
        attempt,
        linkedAt: now(),
      });
      const sc = await lab(context);
      if (sc) {
        recordUpstreamChange(
          context.logger,
          "PR link on the issue",
          await sc.linkPr(url),
        );
      }
      await linkPrOnLinked(sc, await carriedBy(context), url, context.logger);
      await tell(
        context,
        {
          step: "pr_linked",
          summary: `PR linked (attempt ${attempt}): ${url}`,
          emoji: "\u{1F517}",
          payload: { url, attempt },
        },
        { step: "pr_linked", url, attempt },
        sc,
      );
      return [handle];
    },
  ),
  watch_pr: method(
    "Watch the pull request on GitHub, then close out the issue or record the failure",
    watchPullRequest.arguments,
    async (args, context) => {
      const { runModel } = context;
      const { dataHandles } = await watchPullRequest.execute(args, {
        ...context,
        definition: { id: context.definition.name },
        readResource: (name) =>
          context.readResource(watchedRecords[name] ?? name),
        writeResource: (_spec, _name, data) =>
          write(context, "swampPrWatch", PrWatchSchema.parse(data)),
        runModel: runModel &&
          ((options) =>
            runModel({ ...options, method: `swamp_${options.method}` })),
      });
      return dataHandles;
    },
    keepsItsRecord,
  ),
  pr_merged: method(
    "Record that the pull request was merged",
    z.object({ mergedAt: z.string().optional() }),
    async ({ mergedAt }, context) => {
      const { url, attempt = 1, linkedAt } = await settledPullRequest(context);
      const merged = { url, attempt, mergedAt: mergedAt ?? now() };
      const handle = await write(context, "swampPullRequest", {
        ...merged,
        linkedAt,
      });
      const sc = await lab(context);
      if (sc) {
        await advance(context, sc, "shipped");
        await tell(
          context,
          {
            step: "pr_merged",
            status: "shipped",
            summary: `PR merged (attempt ${attempt}): ${url} \u2014 shipped`,
            emoji: "\u{1F389}",
            payload: merged,
          },
          { step: "pr_merged", url, attempt },
          sc,
        );
      }
      return [handle];
    },
  ),
  pr_failed: method(
    "Record that the pull request failed",
    z.object({ reason: z.string().min(1) }),
    async ({ reason }, context) => {
      const { url, attempt = 1, linkedAt } = await settledPullRequest(context);
      const handle = await write(context, "swampPullRequest", {
        url,
        attempt,
        linkedAt,
        failedAt: now(),
        failureReason: reason,
      });
      await tell(context, {
        step: "pr_failed",
        summary: `PR failed (attempt ${attempt}): ${reason}`,
        emoji: "\u{274C}",
        payload: { url, attempt, reason },
      }, { step: "pr_failed", url, attempt });
      return [handle];
    },
  ),
  complete: method(
    "Close out without a pull request",
    nothing,
    async (_args, context) => {
      const sc = await lab(context);
      if (sc) {
        await advance(context, sc, "shipped");
        await tell(
          context,
          {
            step: "complete",
            status: "shipped",
            summary: "Complete",
            emoji: "\u{2705}",
          },
          { step: "complete" },
          sc,
        );
      }
      return [];
    },
  ),
  notify: method(
    "Thank the author, unless they are on the team, and go on to the summary",
    z.object({
      message: z.string().optional(),
      force: z.boolean().optional(),
    }),
    async ({ message, force }, context) => {
      const sc = await lab(context);
      if (!sc) {
        context.logger.warning("Nobody was thanked", {});
        return [];
      }
      const issueNumber = issueNumberOf(context);
      const issue = await sc.fetchIssue();
      if (!issue) {
        throw notifyUndecided(
          `Could not fetch issue #${issueNumber} to identify its author`,
        );
      }
      const pr = await read(context, "swampPullRequest");
      const author = issue.author === "unknown" ? undefined : issue.author;
      let roster: EligibleAssignee[] | null = null;
      if (author && !force) {
        roster = await sc.fetchEligibleAssignees();
        if (!roster) {
          throw notifyUndecided(
            `Could not confirm whether @${author} is a swamp-club team member (the eligible-assignees lookup failed)`,
          );
        }
      }
      const onTheTeam = roster !== null && isTeamMember(issue, roster);
      const thank = author !== undefined && !onTheTeam;
      if (thank) {
        await recordRipple(
          sc,
          message ?? buildNotifyMessage(
            author,
            pr,
            await read(context, "swampPlan"),
            await read(context, "swampDuplicate"),
          ),
        );
      }
      const thankedLinked = await thankLinkedAuthors(context, sc, pr, roster);
      const entry = entryOf(
        onTheTeam
          ? {
            step: "notification_skipped",
            status: "shipped",
            summary: `Skipped thanks: @${author} is a swamp-club team member`,
            emoji: "\u{23ED}\u{FE0F}",
            payload: { author, reason: "team_member" },
          }
          : {
            step: "contributor_notified",
            status: "shipped",
            summary: author
              ? `Thanked @${author}`
              : "Notification skipped (unknown author)",
            emoji: "\u{1F64F}",
            payload: { author: author ?? "unknown" },
          },
      );
      // Once somebody was thanked nothing may fail the step: it would not move
      // on, and a second run would thank them twice.
      if (thank || thankedLinked) {
        await recordLifecycleBestEffort(sc, context.logger, entry);
      } else {
        await recordLifecycle(sc, entry);
      }
      return [];
    },
    keepsItsRecord,
  ),
  skip_notify: method(
    "Go on to the summary",
    nothing,
    async (_args, context) => {
      await tell(context, {
        step: "notification_skipped",
        status: "shipped",
        summary: "Contributor notification skipped",
        emoji: "\u{23ED}\u{FE0F}",
      });
      return [];
    },
  ),
  summarize: method(
    "Record the original problem and the delivered outcome",
    z.object({
      originalProblem: z.string(),
      deliveredOutcome: z.string(),
      ...outcomeArguments,
    }),
    async ({ linkedOutcomes, ...args }, context) => {
      await assertOutcomes(context, linkedOutcomes);
      const handle = await write(context, "swampSummary", {
        ...args,
        ...(linkedOutcomes?.length ? { linkedOutcomes } : {}),
        summarizedAt: now(),
      });
      const entry = (
        outcome: { deliveredOutcome: string; outcomeMet: boolean },
        payload: Record<string, unknown>,
      ) => ({
        step: "session_summarized",
        status: "shipped",
        summary: `Outcome ${
          outcome.outcomeMet ? "met" : "NOT met"
        }: ${outcome.deliveredOutcome}`,
        emoji: "\u{1F4DD}",
        payload,
      });
      const sc = await lab(context);
      await tell(context, entry(args, args), undefined, sc);
      for (const { issueNumber, ...outcome } of linkedOutcomes ?? []) {
        await recordLifecycleBestEffort(
          sc && sc.forIssue(issueNumber),
          context.logger,
          entryOf(entry(outcome, {
            primaryIssueNumber: issueNumberOf(context),
            deliveredOutcome: outcome.deliveredOutcome,
            outcomeMet: outcome.outcomeMet,
          })),
        );
      }
      return [handle];
    },
  ),
  link_issue: method(
    "Carry another issue with this one, because the same work fixes it",
    z.object({
      issueNumber: z.number().int().positive(),
      relationship: LinkRelationship.default("related_to"),
      reason: z.string().optional(),
    }),
    async ({ issueNumber: target, relationship, reason }, context) => {
      const primary = issueNumberOf(context);
      if (target === primary) {
        throw new Error(`Issue #${primary} cannot be linked to itself.`);
      }
      const sc = await requireLab(context);
      const linkedSc = sc.forIssue(target);
      const own = await sc.fetchIssue();
      if (!own) {
        throw new Error(`Could not fetch issue #${primary} from swamp-club.`);
      }
      const other = await linkedSc.fetchIssue();
      if (!other) {
        throw new Error(
          `swamp-club issue #${target} was not found, so it cannot be linked.`,
        );
      }
      if (other.status === "shipped") {
        throw new Error(
          `Issue #${target} has already shipped, so there is nothing for this lifecycle to carry.`,
        );
      }
      const parity = securityParityError(own, other);
      if (parity) throw new Error(parity);
      await warnIfCarriedElsewhere(sc, other, primary, context.logger);

      const carried = await carriedBy(context);
      const previous = carried.find((i) => i.issueNumber === target);
      if (previous && previous.relationship !== relationship) {
        throw new Error(
          `Issue #${target} is already linked as ${previous.relationship}. Unlink it with swamp_unlink_issue before linking it as ${relationship}.`,
        );
      }
      const handle = await write(context, "swampLinkedIssues", {
        issues: [
          ...carried.filter((i) => i !== previous),
          {
            issueNumber: target,
            relationship,
            title: other.title,
            author: other.author === "unknown" ? undefined : other.author,
            authorId: other.authorId,
            reason,
            linkedAt: now(),
          },
        ],
        updatedAt: now(),
      });

      // The entries come last: they cannot be taken back, and the rest can run
      // again.
      const duplicate = relationship === "duplicate_of";
      const status = statusNow(context);
      recordUpstreamChange(
        context.logger,
        `${relationship} relationship between #${primary} and #${target}`,
        duplicate
          ? await linkedSc.addRelationship("duplicate_of", primary)
          : await sc.addRelationship("related_to", target),
      );
      recordUpstreamChange(
        context.logger,
        `status transition of linked issue #${target} to ${status}`,
        await linkedSc.walkStatusTo(status),
      );
      const pr = await read(context, "swampPullRequest");
      if (pr) {
        recordUpstreamChange(
          context.logger,
          `PR link on linked issue #${target}`,
          await linkedSc.linkPr(pr.url),
        );
      }
      await tell(
        context,
        {
          step: "issue_linked",
          status,
          summary: `Carrying #${target} (${
            duplicate ? "duplicate" : "sibling"
          }) with this issue`,
          emoji: "\u{1F517}",
          payload: { linkedIssueNumber: target, relationship, reason },
        },
        undefined,
        sc,
      );
      const reopened = other.status === "closed";
      await recordLifecycleBestEffort(
        linkedSc,
        context.logger,
        entryOf({
          step: "linked",
          status,
          summary: `${
            duplicate ? "Marked as a duplicate of" : "Fixed alongside"
          } #${primary} — the work is tracked there${
            reopened ? " (reopened from closed)" : ""
          }`,
          emoji: "\u{1F517}",
          payload: { primaryIssueNumber: primary, relationship, reopened },
        }),
      );
      return [handle];
    },
  ),
  unlink_issue: method(
    "Stop carrying a linked issue. Its status stays what it is",
    z.object({
      issueNumber: z.number().int().positive(),
      reason: z.string().min(1),
    }),
    async ({ issueNumber: target, reason }, context) => {
      const primary = issueNumberOf(context);
      const carried = await carriedBy(context);
      const entry = carried.find((i) => i.issueNumber === target);
      if (!entry) {
        throw new Error(`Issue #${target} is not linked to #${primary}.`);
      }
      const sc = await requireLab(context);
      const linkedSc = sc.forIssue(target);
      const handle = await write(context, "swampLinkedIssues", {
        issues: carried.filter((i) => i !== entry),
        updatedAt: now(),
      });
      const other = await linkedSc.fetchIssue();
      if (!other) {
        throw new Error(`Could not fetch issue #${target} from swamp-club.`);
      }
      // The direction link_issue made, so a link made by hand the other way
      // stays.
      const direction = entry.relationship === "duplicate_of"
        ? "outgoing"
        : "incoming";
      const link = other.relationships.find((r) =>
        r.type === entry.relationship && r.otherIssueNumber === primary &&
        r.direction === direction
      );
      if (link) {
        recordUpstreamChange(
          context.logger,
          `removal of the relationship between #${primary} and #${target}`,
          await linkedSc.removeRelationship(link.id),
        );
      } else {
        context.logger.warning(
          "No {type} relationship between #{primary} and #{linked} was found in swamp-club, so none was removed",
          { type: entry.relationship, primary, linked: target },
        );
      }
      const emoji = "\u{2702}\u{FE0F}";
      await tell(
        context,
        {
          step: "issue_unlinked",
          status: statusNow(context),
          summary: `No longer carrying #${target}: ${reason}`,
          emoji,
          payload: { linkedIssueNumber: target, reason },
        },
        undefined,
        sc,
      );
      await recordLifecycleBestEffort(
        linkedSc,
        context.logger,
        entryOf({
          step: "unlinked",
          status: other.status,
          summary:
            `No longer carried by #${primary}. Its status stays ${other.status} — close or re-triage this issue if that is wrong.`,
          emoji,
          payload: { primaryIssueNumber: primary },
        }),
      );
      return [handle];
    },
  ),
  mark_duplicate: method(
    "Ship this issue as a duplicate of one that has shipped",
    z.object({
      of: z.number().int().positive(),
      reason: z.string().min(1),
      prUrl: z.url({ protocol: /^https?$/ }).optional(),
    }),
    async ({ of, reason, prUrl }, context) => {
      const issueNumber = issueNumberOf(context);
      if (of === issueNumber) {
        throw new Error(
          `Issue #${issueNumber} cannot be a duplicate of itself.`,
        );
      }
      const carried = await carriedBy(context);
      if (carried.length > 0) {
        throw new Error(
          `Issue #${issueNumber} carries linked issue(s) ${
            carried.map((i) => `#${i.issueNumber}`).join(", ")
          }. Unlink them with swamp_unlink_issue first.`,
        );
      }
      const sc = await requireLab(context);
      const canonical = await sc.forIssue(of).fetchIssue();
      if (!canonical) {
        throw new Error(`swamp-club issue #${of} was not found.`);
      }
      if (canonical.status === "closed") {
        throw new Error(
          `Issue #${of} was closed without shipping, so there is no fix to ship #${issueNumber} with.`,
        );
      }
      if (canonical.status !== "shipped") {
        throw new Error(
          `Issue #${of} has not shipped yet (it is ${canonical.status}). Carry this issue with it instead: run swamp_link_issue on issue-${of} with issueNumber=${issueNumber} and relationship=duplicate_of.`,
        );
      }
      const own = await sc.fetchIssue();
      if (!own) {
        throw new Error(
          `Could not fetch issue #${issueNumber} from swamp-club.`,
        );
      }
      const fix = fixOf(context, canonical, prUrl);
      const handle = await write(context, "swampDuplicate", {
        canonicalIssueNumber: of,
        canonicalTitle: canonical.title,
        ...(fix ? { canonicalPrUrl: fix } : {}),
        reason,
        markedAt: now(),
      });
      recordUpstreamChange(
        context.logger,
        `duplicate_of relationship to #${of}`,
        await sc.addRelationship("duplicate_of", of),
      );
      // Before the walk, so the reporter's shipped notification shows it.
      if (fix) {
        recordUpstreamChange(
          context.logger,
          "PR link on the issue",
          await sc.linkPr(fix),
        );
      }
      recordUpstreamChange(
        context.logger,
        "status transition to shipped",
        await sc.walkStatusTo("shipped"),
      );
      const reopened = own.status === "closed";
      // By number only: the other issue may be restricted to admins.
      await tell(
        context,
        {
          step: "duplicate_shipped",
          status: "shipped",
          summary: `Shipped as a duplicate of #${of}${
            fix ? `: ${fix}` : " — no PR was found for it"
          }${reopened ? " (reopened from closed)" : ""}`,
          emoji: "\u{1F501}",
          payload: { canonicalIssueNumber: of, prUrl: fix, reason, reopened },
        },
        undefined,
        sc,
      );
      return [handle];
    },
  ),
};

export const extension = {
  type: "@swamp/factory/item",
  resources: Object.fromEntries(
    Object.entries(records).map(([name, { description, schema }]) => [name, {
      description,
      schema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    }]),
  ),
  methods: [
    Object.fromEntries(
      Object.entries(methods).map((
        [name, definition],
      ) => [`swamp_${name}`, definition]),
    ),
  ],
};
