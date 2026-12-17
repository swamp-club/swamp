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

import type { CommitLogEntry } from "../../domain/datastore_v3/commit_log_entry.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";

export interface MigrateV3Excluded {
  readonly reason: string;
  readonly path: string;
  readonly detail?: string;
}

export type MigrateV3Action =
  | "rehearse"
  | "cutover"
  | "revert"
  | "verify"
  | "finish";

export interface MigrateV3Counts {
  readonly moved: Readonly<Record<string, number>>;
  readonly excluded: Readonly<Record<string, number>>;
}

export interface MigrateV3RehearseData {
  readonly action: "rehearse";
  readonly runId: string;
  readonly targetPath: string;
  readonly counts: MigrateV3Counts;
  /** every v2 file left where it is, with its reason */
  readonly excluded: readonly MigrateV3Excluded[];
  /** floors the cut-over refuses on unless --accept-dropped-floors */
  readonly droppedFloors: readonly string[];
  /** v2 paths whose every file is 0 bytes, which cutover --set-aside-empty moves aside */
  readonly emptySetAside: readonly string[];
  readonly refusals: readonly string[];
  readonly versions: number;
  readonly records: number;
  readonly filesRead: number;
  readonly bytesRead: number;
  readonly walkMs: number;
  readonly buildMs: number;
  readonly verifyMs: number;
  /** for a bucket datastore: how the cache was judged against the bucket */
  readonly bucketRead?: MigrateV3BucketRead;
  /** damage v2 already held; reported, never refused on or repaired */
  readonly damage?: MigrateV3Damage;
  /** symbolic links in v2 followed as its reads would, path to real target */
  readonly followedLinks?: readonly MigrateV3FollowedLink[];
}

export interface MigrateV3FollowedLink {
  readonly path: string;
  readonly target: string;
}

export interface MigrateV3Damage {
  /** names v2 reads at a lower version than their greatest */
  readonly backwardsLatest: readonly {
    readonly type: string;
    readonly modelId: string;
    readonly name: string;
    readonly latest: number;
    readonly greatest: number;
  }[];
  /** versions v3's first retention pass trims to each name's integer garbageCollection */
  readonly overDeclaredLimit?: {
    readonly total: number;
    readonly names: readonly {
      readonly type: string;
      readonly modelId: string;
      readonly name: string;
      readonly versions: number;
      readonly limit: number;
      readonly trimmed: number;
    }[];
  };
  /** a bucket source only: objects the index does not name, left in v2 */
  readonly orphans?: {
    /** false when the extension could not list them */
    readonly checked: boolean;
    readonly groups: readonly {
      readonly prefix: string;
      readonly count: number;
      readonly bytes: number;
    }[];
  };
  /** a bucket source only: objects whose bytes differ from their index sha256 */
  readonly indexDisagreements?: readonly string[];
}

export interface MigrateV3BucketRead {
  readonly trustedByVersion: number;
  readonly trustedByMd5: number;
  readonly fetched: number;
  readonly droppedNoObject: number;
  readonly droppedFromCache: number;
  /** indexed files gone from the bucket that the migration excludes anyway */
  readonly missingNotMoved: readonly string[];
  /** the prefix root has no v2 index, so it holds no v2 root data */
  readonly rootIndexAbsent?: true;
  readonly indexDisagreements: number;
  readonly controlPlaneFiles: number;
  /** a rehearsal's read is advisory; it takes no lock */
  readonly mode: "authoritative" | "rehearsal";
}

export interface MigrateV3CutoverData {
  readonly action: "cutover";
  readonly runId: string;
  readonly targetPath: string;
  readonly counts: MigrateV3Counts;
  /** every v2 file left where it is, with its reason */
  readonly excluded: readonly MigrateV3Excluded[];
  readonly versions: number;
  readonly records: number;
  readonly changedSinceRehearsal: number;
  readonly freezeMs: number;
  /** for a filesystem datastore: the migrated log's last cursor */
  readonly switchCursor?: number;
  /** for a bucket datastore: the seed and the switch to its v3 prefix */
  readonly bucket?: MigrateV3BucketSwitch;
  /** damage v2 already held; reported, never refused on or repaired */
  readonly damage?: MigrateV3Damage;
  readonly followedLinks?: readonly MigrateV3FollowedLink[];
  /** subjects v3 will refuse data reads that v2 allowed; never applied */
  readonly grantWarnings?: readonly MigrateV3GrantWarning[];
  /** how the freeze's walk reused the rehearsal's hashes, and checked them */
  readonly fingerprintTrust?: MigrateV3FingerprintTrust;
  /** whether v3 was built from the rehearsal's copy or in full, and why */
  readonly build?: MigrateV3Build;
}

export interface MigrateV3FingerprintTrust {
  /** why no hash was reused, when none was */
  readonly off?: string;
  readonly trusted: number;
  readonly spotChecked: number;
  /** a spot-checked file whose bytes differed: every file was then re-read */
  readonly mismatch?: string;
}

export interface MigrateV3Build {
  readonly mode: "incremental" | "full";
  /** why a full build, when the rehearsal's copy could not be used */
  readonly reason?: string;
}

export interface MigrateV3GrantWarning {
  readonly subject: string;
  readonly pattern: string;
  readonly command: string;
}

export interface MigrateV3BucketSwitch {
  readonly seedId: string;
  /** where v2 readers are told the datastore moved */
  readonly movedTo: string;
  readonly commits: number;
  /** the migrated log's last commit: later ones are v3's own */
  readonly cursor: number;
  /** v2's locks are kept against old binaries until they lapse */
  readonly locksKept: boolean;
  readonly warnings: readonly string[];
  /** what the operator and the team do next, in order */
  readonly nextSteps: readonly string[];
}

/** the steps after a bucket cut-over, the same in log and JSON output */
export function bucketCutoverNextSteps(runId: string): string[] {
  return [
    `swamp datastore migrate-v3 finish --run ${runId}, or migrate-v3 revert --run ${runId} to switch back`,
    "For a team, after finish: commit this .swamp.yaml, run swamp datastore claim --address <serve address> before starting v3 serves from it (with --trusted-hosts for that address), and have each member pull it; a member refused for v2 records in .swamp/ runs swamp doctor datastores --repair -y",
  ];
}

export interface MigrateV3FinishData {
  readonly action: "finish";
  readonly runId: string;
  readonly outcome: "finished" | "reverted";
  readonly cursor?: number;
  /** v2 keys that changed after the freeze */
  readonly lateWrites: readonly string[];
  /** the fresh restore that counted v3's own commits, when one ran */
  readonly restoreMs?: number;
  readonly grantWarnings?: readonly MigrateV3GrantWarning[];
}

export interface MigrateV3RevertData {
  readonly action: "revert";
  readonly runId: string;
  readonly restored: number;
  readonly v3SetAside?: string;
  /** commits written on v3 after the switch; they stay in the v3 target */
  readonly commitsAfterSwitch?: number;
  /** v3 could not be read back, so commits after the switch went uncounted */
  readonly commitsUncounted?: boolean;
  /** a filesystem run: what stays in v3, listed in full in its file */
  readonly leftInV3?: MigrateV3LeftInV3;
  /** why listing what stays in v3 failed; the revert went ahead without it */
  readonly leftInV3Unlisted?: string;
  /** a bucket run: nothing in the checkout was moved, so no paths are counted */
  readonly bucket?: boolean;
  /** a cut-over that died was undone; the run can cut over again */
  readonly finishedCutover?: boolean;
}

export interface MigrateV3LeftInV3 {
  readonly file: string;
  readonly commits: number;
  /** commits after the switch already compacted, so not listed */
  readonly folded: number;
  readonly controlPlaneKeys: number;
  /** the cut-over stopped before recording its time, so no key was judged */
  readonly controlPlaneUnchecked?: true;
  readonly firstCommits: readonly CommitLogEntry[];
  readonly firstControlPlaneKeys: readonly string[];
}

export interface MigrateV3Finding {
  readonly check: string;
  readonly detail: string;
  readonly path?: string;
  readonly partition?: string;
  readonly key?: string;
  readonly expected?: string;
  readonly actual?: string;
}

export interface MigrateV3VerifyData {
  readonly action: "verify";
  readonly runId: string;
  readonly targetPath: string;
  readonly ok: boolean;
  readonly mismatches: readonly MigrateV3Finding[];
  /** mismatches past the list cap, counted only */
  readonly unlisted: number;
  /** differences writes made after the switch explain */
  readonly notes: readonly MigrateV3Finding[];
  readonly checked: Readonly<Record<string, number>>;
  readonly durationsMs: Readonly<Record<string, number>>;
  readonly switchCursor?: number;
  readonly commitsAfterSwitch: number;
}

export type MigrateV3Data =
  | MigrateV3RehearseData
  | MigrateV3CutoverData
  | MigrateV3RevertData
  | MigrateV3VerifyData
  | MigrateV3FinishData;

export type MigrateV3Event =
  | {
    kind: "started";
    action: MigrateV3Action;
    runId: string;
    v2Root: string;
    targetPath?: string;
    /** external: the v2 datastore lives outside the checkout */
    external?: boolean;
  }
  | { kind: "completed"; data: MigrateV3Data }
  | { kind: "error"; error: SwampError };

export interface MigrateV3Input {
  readonly action: MigrateV3Action;
  readonly runId: string;
  readonly v2Root: string;
  readonly targetPath?: string;
  readonly external?: boolean;
}

export interface MigrateV3Deps {
  readonly rehearse: (
    signal: AbortSignal,
  ) => Promise<Omit<MigrateV3RehearseData, "action">>;
  readonly cutover: (
    signal: AbortSignal,
  ) => Promise<Omit<MigrateV3CutoverData, "action">>;
  readonly revert: () => Promise<Omit<MigrateV3RevertData, "action">>;
  readonly verify: (
    signal: AbortSignal,
  ) => Promise<Omit<MigrateV3VerifyData, "action">>;
  readonly finish?: (
    signal: AbortSignal,
  ) => Promise<Omit<MigrateV3FinishData, "action">>;
}

export async function* datastoreMigrateV3(
  ctx: LibSwampContext,
  deps: MigrateV3Deps,
  input: MigrateV3Input,
): AsyncIterable<MigrateV3Event> {
  yield* withGeneratorSpan(
    "swamp.datastore.migrate_v3",
    { "swamp.datastore.migrate_v3.action": input.action },
    (async function* () {
      yield {
        kind: "started" as const,
        action: input.action,
        runId: input.runId,
        v2Root: input.v2Root,
        ...(input.targetPath !== undefined
          ? { targetPath: input.targetPath }
          : {}),
        ...(input.external ? { external: true } : {}),
      };
      switch (input.action) {
        case "rehearse":
          yield {
            kind: "completed" as const,
            data: {
              action: "rehearse" as const,
              ...(await deps.rehearse(ctx.signal)),
            },
          };
          return;
        case "cutover":
          yield {
            kind: "completed" as const,
            data: {
              action: "cutover" as const,
              ...(await deps.cutover(ctx.signal)),
            },
          };
          return;
        case "revert":
          yield {
            kind: "completed" as const,
            data: { action: "revert" as const, ...(await deps.revert()) },
          };
          return;
        case "verify":
          yield {
            kind: "completed" as const,
            data: {
              action: "verify" as const,
              ...(await deps.verify(ctx.signal)),
            },
          };
          return;
        case "finish":
          if (deps.finish === undefined) {
            throw new Error("Internal error: finish has no implementation");
          }
          yield {
            kind: "completed" as const,
            data: {
              action: "finish" as const,
              ...(await deps.finish(ctx.signal)),
            },
          };
          return;
      }
    })(),
  );
}
