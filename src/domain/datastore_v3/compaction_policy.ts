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

import type { CompactionReport } from "./commit_store.ts";

export interface CompactionPolicy {
  readonly minCommits: number;
  readonly retainCommits: number;
  /**
   * with a retention cutoff, commits written within this many ms are never
   * folded; ordinary compaction keeps commits by count only
   */
  readonly retainMs: number;
}

/**
 * 2,500 sits just under where loading the base costs more than replaying;
 * compacted_txns outlives the outbox retry bound, so a retry of a folded commit
 * is still a duplicate
 */
export const DEFAULT_COMPACTION_POLICY: CompactionPolicy = {
  minCommits: 500,
  retainCommits: 2_500,
  retainMs: 24 * 60 * 60 * 1000,
};

export interface CompactionCandidate {
  readonly point: number;
  readonly through: number | undefined;
  readonly commits: number;
  /** what retention alone allowed; present only when the replicated cursor held it lower */
  readonly withheld?: { readonly through: number; readonly commits: number };
}

export interface CompactionRetention {
  readonly commits: number;
  /**
   * compared to the second; without a retention cutoff it is the time the
   * policy is applied, so only a commit stamped by a clock running ahead is
   * kept by it
   */
  readonly since: string;
  /**
   * the last cursor a replica confirmed; absent when nothing replicates. A
   * takeover restores only what the replica holds, so nothing past it folds
   */
  readonly replicatedThrough?: number;
}

/**
 * with a retention cutoff, the earlier of the cutoff and now less retainMs, so
 * a commit newer than either is never folded; without one, now
 */
export function compactionBound(
  policy: CompactionPolicy,
  now: Date,
  before?: Date,
): Date {
  if (before === undefined) return new Date(now.getTime());
  return new Date(
    Math.min(now.getTime() - policy.retainMs, before.getTime()),
  );
}

/**
 * with a retention cutoff the newest-commits floor does not apply: every commit
 * written before compactionBound may be folded, however few
 */
export function retentionOf(
  policy: CompactionPolicy,
  now: Date,
  before?: Date,
  replicatedThrough?: number,
): CompactionRetention {
  return {
    commits: before === undefined ? policy.retainCommits : 0,
    since: compactionBound(policy, now, before).toISOString(),
    ...(replicatedThrough !== undefined ? { replicatedThrough } : {}),
  };
}

/**
 * with a retention cutoff any commit the retention allows is worth folding: the
 * cutoff asks that nothing older remain, not that compaction pay for itself
 */
export function compactionTarget(
  candidate: CompactionCandidate,
  policy: CompactionPolicy,
  before?: Date,
): number | undefined {
  if (candidate.through === undefined) return undefined;
  const minCommits = before === undefined ? policy.minCommits : 1;
  return candidate.commits >= minCommits ? candidate.through : undefined;
}

/** whether retention alone would have made due a run the replicated cursor held back */
export function withheldDue(
  candidate: CompactionCandidate,
  policy: CompactionPolicy,
  before?: Date,
): boolean {
  if (candidate.withheld === undefined) return false;
  return compactionTarget(
    { point: candidate.point, ...candidate.withheld },
    policy,
    before,
  ) !== undefined;
}

/**
 * one compaction asked for now: either nothing reached the policy's floor, with
 * how far off it is, or what the fold did
 */
export type HistoryCompactionRun =
  | {
    readonly due: false;
    /** commits the policy would fold, short of minCommits */
    readonly eligibleCommits: number;
    readonly minCommits: number;
    readonly retainCommits: number;
  }
  | { readonly due: true; readonly report: CompactionReport };

/**
 * a candidate compactionTarget found not due, against the floor it missed; with
 * a retention cutoff that floor is one commit and no newest ones are kept
 */
export function notDueRun(
  candidate: CompactionCandidate,
  policy: CompactionPolicy,
  before?: Date,
): HistoryCompactionRun {
  return {
    due: false,
    eligibleCommits: candidate.commits,
    minCommits: before === undefined ? policy.minCommits : 1,
    retainCommits: before === undefined ? policy.retainCommits : 0,
  };
}

/** what a history compaction folded; each batch it counts committed */
export interface HistoryCompactionTotals {
  readonly compacted: number;
  readonly batches: number;
  readonly released: number;
  readonly partitions: number;
  readonly compactedThrough: number;
}

/**
 * an operator's compaction: folded, out of budget with what it folded kept, or
 * not due and why
 */
export type HistoryCompactionOutcome =
  | ({ readonly outcome: "compacted" } & HistoryCompactionTotals)
  | (
    & { readonly outcome: "timed_out"; readonly budgetMs: number }
    & HistoryCompactionTotals
  )
  | {
    readonly outcome: "not_due";
    readonly eligibleCommits: number;
    readonly minCommits: number;
    readonly retainCommits: number;
  };
