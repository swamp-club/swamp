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
  MigrateV3Build,
  MigrateV3Damage,
  MigrateV3Event,
  MigrateV3Excluded,
  MigrateV3FingerprintTrust,
  MigrateV3LeftInV3,
} from "../../libswamp/datastores/migrate_v3.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";

const seconds = (ms: number) => Number((ms / 1000).toFixed(1));

const LISTED_PATHS = 20;

/** what is not moved, by reason; the ones a reader must see come first, as warnings */
const LEFT_BEHIND: readonly {
  readonly reason: string;
  readonly level: "warn" | "info";
  readonly says: string;
  readonly paths: boolean;
}[] = [
  {
    reason: "pending_version",
    level: "warn",
    says: "files of data versions v2 had not finished writing are not moved",
    paths: true,
  },
  {
    reason: "incomplete_version",
    level: "warn",
    says: "files of data versions missing their raw or metadata are not moved",
    paths: true,
  },
  {
    reason: "stream_directory",
    level: "warn",
    says: "files of streams written outside the datastore are not moved",
    paths: true,
  },
  {
    reason: "excluded_by_operator",
    level: "warn",
    says: "files excluded by the operator are not moved",
    paths: true,
  },
  {
    reason: "orphan_run_snapshot",
    level: "warn",
    says:
      "snapshots of runs that never wrote a run record (stopped before it) are not moved; v2 sweeps them",
    paths: true,
  },
  {
    reason: "version_floor",
    level: "info",
    says: "version floors are carried as v3 high-water marks, not as files",
    paths: true,
  },
  {
    reason: "run_log",
    level: "info",
    says: "run logs stay in the checkout",
    paths: true,
  },
  {
    reason: "always_local",
    level: "info",
    says: "files that always stay local are not moved",
    paths: false,
  },
  {
    reason: "catalog",
    level: "info",
    says: "catalog files are rebuilt by v3, not moved",
    paths: false,
  },
];

const DAMAGE_SHOWN = 20;

/** v3 asks for read on a model's data where v2 asked only for the model */
function logGrantWarnings(
  logger: ReturnType<typeof getSwampLogger>,
  warnings:
    | readonly { subject: string; pattern: string; command: string }[]
    | undefined,
): void {
  for (const warning of warnings ?? []) {
    logger
      .warn`On v3, ${warning.subject} needs read on data:${warning.pattern}, which v2 did not require; to keep their access: ${warning.command}`;
  }
}

function logLeftInV3(
  logger: ReturnType<typeof getSwampLogger>,
  left: MigrateV3LeftInV3,
): void {
  for (const entry of left.firstCommits) {
    if (entry.principal !== undefined) {
      logger
        .warn`Left in v3: commit ${entry.cursor} at ${entry.at}, ${entry.subject} by ${entry.principal}`;
    } else {
      logger
        .warn`Left in v3: commit ${entry.cursor} at ${entry.at}, ${entry.subject} by a process on ${entry.host}`;
    }
  }
  const moreCommits = left.commits - left.firstCommits.length;
  if (moreCommits === 1) {
    logger.warn`… and 1 more commit`;
  } else if (moreCommits > 1) {
    logger.warn`… and ${moreCommits} more commits`;
  }
  if (left.folded === 1) {
    logger
      .warn`1 commit after the switch was already compacted in v3 and cannot be listed`;
  } else if (left.folded > 1) {
    logger
      .warn`${left.folded} commits after the switch were already compacted in v3 and cannot be listed one by one`;
  }
  for (const key of left.firstControlPlaneKeys) {
    logger.warn`Left in v3: control plane key ${key}, changed after the switch`;
  }
  const moreKeys = left.controlPlaneKeys - left.firstControlPlaneKeys.length;
  if (moreKeys === 1) {
    logger.warn`… and 1 more control plane key`;
  } else if (moreKeys > 1) {
    logger.warn`… and ${moreKeys} more control plane keys`;
  }
  if (left.controlPlaneUnchecked === true) {
    logger
      .warn`Control plane keys v3 changed were not checked: nothing was left to compare them with`;
  }
  if (left.commits + left.folded + left.controlPlaneKeys > 0) {
    logger.info`The full list is in ${left.file}`;
  }
}

/** what the freeze trusted or reused, and why it did not, never left unsaid */
function logFreezeShortcuts(
  logger: ReturnType<typeof getSwampLogger>,
  trust: MigrateV3FingerprintTrust | undefined,
  build: MigrateV3Build | undefined,
): void {
  if (trust?.mismatch !== undefined) {
    logger
      .warn`A spot-checked file differed from its trusted hash, so every file was re-read: ${trust.mismatch}`;
  } else if (trust?.off !== undefined) {
    logger.info`Every file was re-read under the freeze: ${trust.off}`;
  } else if (trust !== undefined) {
    logger
      .info`${trust.trusted} unchanged files kept the rehearsal's hash; ${trust.spotChecked} of them were re-read to check`;
  }
  if (build?.mode === "incremental") {
    logger.info`v3 was built from the rehearsal's copy, adding what changed`;
  } else if (build?.reason !== undefined) {
    logger.info`v3 was built in full: ${build.reason}`;
  }
}

/** every link followed is named, so nothing came from outside the datastore silently */
function logFollowedLinks(
  logger: ReturnType<typeof getSwampLogger>,
  links: readonly { path: string; target: string }[] | undefined,
): void {
  for (const link of (links ?? []).slice(0, 20)) {
    logger
      .info`Followed a symbolic link, as v2 reads it: ${link.path} -> ${link.target}`;
  }
  if ((links?.length ?? 0) > 20) {
    logger.info`… and ${links!.length - 20} more symbolic links followed`;
  }
}

/** report only: damage v2 already held, for the operator to weigh */
function logDamage(
  logger: ReturnType<typeof getSwampLogger>,
  damage: MigrateV3Damage | undefined,
  runId: string,
): void {
  if (damage === undefined) return;
  const latest = damage.backwardsLatest;
  if (latest.length > 0) {
    logger
      .warn`${latest.length} names in v2 read an older version than their newest; v3 keeps what v2 reads`;
    for (const n of latest.slice(0, DAMAGE_SHOWN)) {
      logger
        .warn`  ${n.type}/${n.modelId}/${n.name}: latest ${n.latest}, newest ${n.greatest}`;
    }
    if (latest.length > DAMAGE_SHOWN) {
      logger.warn`  … and ${latest.length - DAMAGE_SHOWN} more`;
    }
  }
  const over = damage.overDeclaredLimit;
  if (over !== undefined && over.total > 0) {
    logger
      .warn`${over.total} versions are over their name's declared garbageCollection limit: v3's first retention pass will trim them (back up or raise the limit first to keep them)`;
    for (const n of over.names) {
      logger
        .warn`  ${n.type}/${n.modelId}/${n.name}: ${n.versions} versions, limit ${n.limit}, ${n.trimmed} trimmed`;
    }
  }
  const orphans = damage.orphans;
  if (orphans !== undefined && !orphans.checked) {
    logger
      .warn`Objects the v2 index does not list were not checked: this datastore extension does not list them`;
  } else if (orphans !== undefined && orphans.groups.length > 0) {
    const count = orphans.groups.reduce((n, g) => n + g.count, 0);
    logger
      .warn`${count} objects the v2 index does not list are left in v2, not migrated`;
    for (const g of orphans.groups.slice(0, DAMAGE_SHOWN)) {
      logger.warn`  ${g.prefix}: ${g.count} objects, ${g.bytes} bytes`;
    }
    if (orphans.groups.length > DAMAGE_SHOWN) {
      logger.warn`  … and ${orphans.groups.length - DAMAGE_SHOWN} more paths`;
    }
  }
  const disagree = damage.indexDisagreements ?? [];
  if (disagree.length > 0) {
    logger
      .warn`${disagree.length} objects differ from their index sha256; the objects' bytes were migrated, as v2 serves them`;
    for (const path of disagree.slice(0, DAMAGE_SHOWN)) {
      logger.warn`  ${path}`;
    }
    if (disagree.length > DAMAGE_SHOWN) {
      logger.warn`  … and ${disagree.length - DAMAGE_SHOWN} more`;
    }
  }
  if (
    latest.length > 0 || disagree.length > 0 ||
    (orphans !== undefined &&
      (!orphans.checked || orphans.groups.length > 0))
  ) {
    logger
      .info`The full report is damage.json in run ${runId}'s directory; nothing was refused or repaired`;
  }
}

/** a count per reason, then the paths a reader may need to act on */
function logLeftBehind(
  logger: ReturnType<typeof getSwampLogger>,
  excluded: readonly MigrateV3Excluded[],
): void {
  const byReason = new Map<string, string[]>();
  for (const entry of excluded) {
    const paths = byReason.get(entry.reason) ?? [];
    paths.push(entry.path);
    byReason.set(entry.reason, paths);
  }
  for (const { reason, level, says, paths } of LEFT_BEHIND) {
    const listed = byReason.get(reason);
    if (listed === undefined) continue;
    const log = (message: string, properties: Record<string, unknown>) =>
      level === "warn"
        ? logger.warn(message, properties)
        : logger.info(message, properties);
    log(`{count} ${says}`, { count: listed.length });
    if (!paths) continue;
    for (const path of listed.slice(0, LISTED_PATHS)) log("  {path}", { path });
    if (listed.length > LISTED_PATHS) {
      log("  … and {more} more", { more: listed.length - LISTED_PATHS });
    }
  }
}

class LogDatastoreMigrateV3Renderer implements Renderer<MigrateV3Event> {
  handlers(): EventHandlers<MigrateV3Event> {
    const logger = getSwampLogger(["datastore", "migrate-v3"]);
    return {
      started: (e) => {
        switch (e.action) {
          case "rehearse":
            logger
              .info`Rehearsing migration ${e.runId}: v2 at ${e.v2Root} to v3 at ${e.targetPath}; v2 keeps serving`;
            break;
          case "cutover":
            if (e.external) {
              logger
                .warn`The v2 datastore at ${e.v2Root} is outside this checkout: stop every other checkout and host that uses it first; they would go on writing v2 after the switch`;
            }
            logger
              .info`Cutting over migration ${e.runId}: v2 at ${e.v2Root} to v3 at ${e.targetPath}; once the cut-over's checks pass, v2 is frozen until v3 is verified and switched in`;
            break;
          case "revert":
            logger.info`Switching migration ${e.runId} back to v2`;
            break;
          case "verify":
            logger
              .info`Verifying migration ${e.runId}: the live v3 datastore against v2 as it was frozen`;
            break;
          case "finish":
            logger
              .info`Finishing migration ${e.runId}: checking v2 for writes since the freeze`;
            break;
        }
      },
      completed: (e) => {
        const data = e.data;
        switch (data.action) {
          case "rehearse": {
            logger
              .info`Built and verified ${data.versions} data versions and ${data.records} other records in ${
              seconds(data.walkMs + data.buildMs + data.verifyMs)
            }s (list ${seconds(data.walkMs)}s, build ${
              seconds(data.buildMs)
            }s, verify ${seconds(data.verifyMs)}s)`;
            logger
              .info`Read ${data.filesRead} files, ${data.bytesRead} bytes`;
            if (data.bucketRead !== undefined) {
              const read = data.bucketRead;
              if (read.mode === "rehearsal") {
                logger
                  .info`From the bucket, without its lock (advisory): ${read.trustedByVersion} cached files trusted by version, ${read.trustedByMd5} by MD5, ${read.fetched} fetched; ${read.controlPlaneFiles} control-plane files`;
              } else {
                logger
                  .info`From the bucket, under the freeze: ${read.trustedByVersion} cached files trusted by version, ${read.trustedByMd5} by MD5, ${read.fetched} fetched; ${read.controlPlaneFiles} control-plane files`;
              }
              if (read.rootIndexAbsent) {
                logger
                  .info`The prefix root has no v2 index, so it holds no v2 root data; only the namespace moves`;
              }
              for (const path of read.missingNotMoved.slice(0, 20)) {
                logger.warn`Missing from the bucket, not moved: ${path}`;
              }
              if (read.droppedNoObject > 0 || read.droppedFromCache > 0) {
                logger
                  .info`Left out: ${read.droppedNoObject} index entries with no object, ${read.droppedFromCache} cache files no longer in the index`;
              }
            }
            logLeftBehind(logger, data.excluded);
            logDamage(logger, data.damage, data.runId);
            logFollowedLinks(logger, data.followedLinks);
            for (const refusal of data.refusals.slice(0, 20)) {
              logger.warn`Cannot move: ${refusal}`;
            }
            if (data.refusals.length > 20) {
              logger.warn`… and ${data.refusals.length - 20} more`;
            }
            if (data.refusals.length > 0) {
              logger
                .warn`Cut-over refuses until these ${data.refusals.length} records are resolved`;
            }
            for (const path of data.emptySetAside.slice(0, 20)) {
              logger
                .warn`Every file is empty (a write that never finished): ${path}`;
            }
            if (data.emptySetAside.length > 20) {
              logger.warn`… and ${data.emptySetAside.length - 20} more empty`;
            }
            if (data.emptySetAside.length > 0) {
              logger
                .warn`cutover --set-aside-empty moves these ${data.emptySetAside.length} aside under the freeze, and revert puts them back`;
            }
            for (const floor of data.droppedFloors.slice(0, 20)) {
              logger.warn`Version floor cannot be carried: ${floor}`;
            }
            if (data.droppedFloors.length > 0) {
              logger
                .warn`Cut-over refuses on these ${data.droppedFloors.length} floors unless --accept-dropped-floors: v3 could then reuse their deleted version numbers`;
            }
            break;
          }
          case "cutover":
            if (data.bucket !== undefined) {
              const bucket = data.bucket;
              logger
                .info`Switched to v3 at ${bucket.movedTo}: ${bucket.commits} commits seeded, through commit ${bucket.cursor}`;
              logger.info`Writes were frozen for ${seconds(data.freezeMs)}s`;
              logFreezeShortcuts(logger, undefined, data.build);
              for (const warning of bucket.warnings) logger.warn`${warning}`;
              logDamage(logger, data.damage, data.runId);
              logGrantWarnings(logger, data.grantWarnings);
              if (bucket.locksKept) {
                logger
                  .info`v2 stays locked against older swamp binaries for 7 days; finish the migration well before then`;
              }
              const [next, ...team] = bucket.nextSteps;
              if (next !== undefined) logger.info`Next: ${next}`;
              for (const step of team) logger.info`${step}`;
              break;
            }
            logger
              .info`Switched to v3 at ${data.targetPath}: ${data.versions} data versions and ${data.records} other records, ${data.changedSinceRehearsal} changed since the rehearsal`;
            logger.info`Writes were frozen for ${seconds(data.freezeMs)}s`;
            if (data.switchCursor !== undefined) {
              logger
                .info`v3's commit log was at cursor ${data.switchCursor} at the switch; swamp datastore log --since ${data.switchCursor} lists every commit after it`;
            }
            logFreezeShortcuts(logger, data.fingerprintTrust, data.build);
            logLeftBehind(logger, data.excluded);
            logDamage(logger, data.damage, data.runId);
            logFollowedLinks(logger, data.followedLinks);
            logGrantWarnings(logger, data.grantWarnings);
            logger
              .info`To switch back: swamp datastore migrate-v3 revert --run ${data.runId}`;
            break;
          case "revert":
            if (data.bucket) {
              logger.info`Switched back to v2`;
            } else {
              logger
                .info`Switched back to v2: ${data.restored} paths restored`;
            }
            if (data.v3SetAside !== undefined) {
              logger
                .info`Records written in the checkout after the switch were set aside in ${data.v3SetAside}`;
            }
            if (
              data.commitsAfterSwitch !== undefined &&
              data.commitsAfterSwitch > 0
            ) {
              logger
                .warn`${data.commitsAfterSwitch} commits were written on v3 after the switch; they stay in the v3 datastore and are not on v2`;
            }
            if (data.leftInV3 !== undefined) {
              logLeftInV3(logger, data.leftInV3);
            }
            if (data.leftInV3Unlisted !== undefined) {
              logger
                .warn`What stays in v3 could not be listed, so the revert went ahead without the list; v3's commits are still in the v3 directory: ${data.leftInV3Unlisted}`;
            }
            if (data.commitsUncounted) {
              logger
                .warn`The published v3 datastore could not be read back, so its commits since the switch were not counted; any there stay in v3 and are not on v2`;
            }
            if (data.finishedCutover) {
              logger
                .info`The cut-over that stopped part-way is undone; run cutover again when ready`;
            }
            break;
          case "finish":
            if (data.restoreMs !== undefined) {
              logger
                .info`Read the published v3 lineage again, to count its own commits, in ${
                seconds(data.restoreMs)
              }s`;
            }
            if (data.outcome === "finished") {
              logger
                .info`Migration ${data.runId} is finished: v2 stays moved, and its objects stay until you delete them`;
              logGrantWarnings(logger, data.grantWarnings);
            } else {
              for (const key of data.lateWrites.slice(0, 20)) {
                logger.warn`Changed on v2 after the freeze: ${key}`;
              }
              logger
                .warn`v2 changed after the freeze and v3 had no commits of its own, so the migration was reverted: v2 is live again. Migrate again later`;
            }
            break;
          case "verify": {
            const total = Object.values(data.durationsMs).reduce(
              (sum, ms) => sum + ms,
              0,
            );
            for (const mismatch of data.mismatches.slice(0, 20)) {
              logger.error`${mismatch.check}: ${mismatch.detail} ${
                mismatch.path ?? mismatch.key ?? ""
              }`;
            }
            const more = data.mismatches.length - 20 + data.unlisted;
            if (more > 0) logger.error`… and ${more} more mismatches`;
            if (data.switchCursor === undefined) {
              logger
                .warn`The run recorded no switch point, so only what later writes can add or move is treated as theirs`;
            }
            if (data.notes.length > 0) {
              logger
                .info`${data.notes.length} differences come from ${data.commitsAfterSwitch} commits made after the switch`;
            }
            if (data.ok) {
              logger
                .info`v3 at ${data.targetPath} holds everything v2 held at the freeze; verified in ${
                seconds(total)
              }s`;
            }
            break;
          }
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class JsonDatastoreMigrateV3Renderer implements Renderer<MigrateV3Event> {
  handlers(): EventHandlers<MigrateV3Event> {
    return {
      started: () => {},
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

export function createDatastoreMigrateV3Renderer(
  mode: OutputMode,
): Renderer<MigrateV3Event> {
  switch (mode) {
    case "json":
      return new JsonDatastoreMigrateV3Renderer();
    case "log":
      return new LogDatastoreMigrateV3Renderer();
  }
}
