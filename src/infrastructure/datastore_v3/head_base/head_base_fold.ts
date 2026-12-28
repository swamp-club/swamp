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

import { join } from "@std/path";
import type { CommitChange } from "../../../domain/datastore_v3/commit_store.ts";
import { DEFAULT_COMPACTION_POLICY } from "../../../domain/datastore_v3/compaction_policy.ts";
import type { ObservedBaseEntry } from "../../../domain/datastore_v3/observed_base.ts";
import {
  type ObservedBaseFileRows,
  ObservedBaseStaging,
  SqliteCommitStore,
} from "../sqlite_commit_store.ts";

const WORKING_FILE = "working.db";
const SEED_FILE = "seed.db";
export const GENERATION_PREFIX = "gen-";
/** the fold's directory, under the follower copy's own */
export const HEAD_BASE_FOLD_DIR = "head-base";
/** off withholds the head base on every node; on is the default */
export const HEAD_BASE_SWITCH_ENV = "SWAMP_SERVE_HEAD_BASE";
/** how often a follower checks whether a fold is due */
export const HEAD_BASE_TICK_MS = 10_000;

/** a fold published as a file that is never written again */
export interface FoldGeneration {
  readonly generation: string;
  readonly path: string;
  readonly head: number;
  readonly compactMs: number;
  readonly copyMs: number;
  readonly bytes: number;
}

function removeFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      Deno.removeSync(path + suffix);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}

/** a retired generation's file and its WAL beside it */
export async function removeFoldGeneration(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    await Deno.remove(path + suffix).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
  }
}

/**
 * A follower's private fold of its copy: seeded once from the copy's own base,
 * then fed the copy's commits at the leader's cursors and folded through each
 * applied head. Never opens the copy itself, so a lease take never waits on it.
 */
export class HeadBaseFolder {
  readonly #dir: string;
  readonly #namespace: string;
  #staging: ObservedBaseStaging | undefined;
  #store: SqliteCommitStore | undefined;
  #head = 0;

  constructor(dir: string, namespace: string) {
    this.#dir = dir;
    this.#namespace = namespace;
  }

  /** the cursor the working fold holds commits through; 0 before a seed */
  get head(): number {
    return this.#head;
  }

  beginSeed(): void {
    this.#staging?.close();
    this.#staging = undefined;
    Deno.mkdirSync(this.#dir, { recursive: true });
    removeFiles(join(this.#dir, WORKING_FILE));
    this.#staging = ObservedBaseStaging.create(
      join(this.#dir, SEED_FILE),
      this.#namespace,
    );
    this.#head = 0;
  }

  addSeed(entries: readonly ObservedBaseEntry[]): void {
    if (this.#staging === undefined) {
      throw new Error("Internal error: a head-base seed was not begun");
    }
    this.#staging.add(entries);
  }

  async finishSeed(point: number, rows: ObservedBaseFileRows): Promise<void> {
    const staging = this.#staging;
    if (staging === undefined) {
      throw new Error("Internal error: a head-base seed was not begun");
    }
    this.#staging = undefined;
    try {
      // no fence yet: the copy's is newer than the commits replayed after the
      // seed, and append raises it to each commit's as the copy saw them
      staging.finish(point, { ...rows, fence: [] });
    } finally {
      staging.close();
    }
    await this.#store?.close();
    Deno.renameSync(
      join(this.#dir, SEED_FILE),
      join(this.#dir, WORKING_FILE),
    );
    this.#store = SqliteCommitStore.open(join(this.#dir, WORKING_FILE), {
      replayed: true,
    });
    this.#head = point;
  }

  async append(changes: readonly CommitChange[]): Promise<void> {
    const store = this.#working();
    for (const change of changes) {
      if (change.cursor <= this.#head) continue;
      const fence = change.commit.fence;
      if (fence !== undefined && fence > (store.writerFence() ?? 0)) {
        await store.raiseWriterFence(fence);
      }
      await store.appendFromLeader(change);
      this.#head = change.cursor;
    }
  }

  async fold(signal?: AbortSignal): Promise<FoldGeneration> {
    const store = this.#working();
    const compacting = performance.now();
    await store.compactHistory(this.#head, {
      fence: store.writerFence(),
      signal,
      pruneRemovedBefore: new Date(
        Date.now() - DEFAULT_COMPACTION_POLICY.retainMs,
      ),
    });
    // closing checkpoints the WAL, so the copy is the whole fold
    await store.close();
    this.#store = undefined;
    const compactMs = Math.round(performance.now() - compacting);
    const copying = performance.now();
    const generation = `${this.#head}-${crypto.randomUUID()}`;
    const path = join(this.#dir, `${GENERATION_PREFIX}${generation}.db`);
    try {
      await Deno.copyFile(join(this.#dir, WORKING_FILE), path);
    } catch (error) {
      await removeFoldGeneration(path).catch(() => {});
      throw error;
    } finally {
      this.#store = SqliteCommitStore.open(join(this.#dir, WORKING_FILE), {
        replayed: true,
      });
    }
    return {
      generation,
      path,
      head: this.#head,
      compactMs,
      copyMs: Math.round(performance.now() - copying),
      bytes: (await Deno.stat(path)).size,
    };
  }

  async close(): Promise<void> {
    this.#staging?.close();
    this.#staging = undefined;
    await this.#store?.close();
    this.#store = undefined;
  }

  #working(): SqliteCommitStore {
    if (this.#store === undefined) {
      throw new Error("Internal error: the head-base fold has no seed");
    }
    return this.#store;
  }
}
