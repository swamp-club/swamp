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

import type { CommitChange } from "../../../domain/datastore_v3/commit_store.ts";
import type { ObservedBaseEntry } from "../../../domain/datastore_v3/observed_base.ts";
import type {
  ObservedBaseFileRows,
  SqliteCommitStore,
} from "../sqlite_commit_store.ts";
import { getSwampLogger } from "../../logging/logger.ts";
import { type Span, withSpan } from "../../tracing/tracer.ts";
import { projectBaseEntry } from "./base_entry_projection.ts";
import type { FoldGeneration } from "./head_base_fold.ts";

const logger = getSwampLogger(["serve", "head-base"]);

/** a published fold held open for one stream; release lets it be deleted */
export interface HeldGeneration {
  readonly generation: FoldGeneration;
  readonly logId: string;
  /** false once a restore or a stop means it may not be streamed further */
  stillApplied(): Promise<boolean>;
  release(): void;
}

/** what a node offers: a fold, while it follows and is current */
export interface HeadBaseSource {
  /** undefined when this node holds no current fold, or is at its stream cap */
  hold(principal: string): HeldGeneration | undefined;
}

/** entries and commits handed to the folder per message */
export const FOLD_BATCH = 1_000;
/** a fold copies the whole base, so it waits for the interval or this many commits */
export const FOLD_MIN_COMMITS = 200;
export const FOLD_INTERVAL_MS = 300_000;
/** however many commits are pending, folds are never closer together than this */
export const FOLD_FLOOR_MS = 60_000;
/** a failed refresh reseeds after this, doubling per failure up to the cap */
export const FOLD_RETRY_MS = 10_000;
export const FOLD_RETRY_CAP_MS = 600_000;
/** streams one node serves at once, and one per principal */
export const HEAD_BASE_STREAMS = 4;

/** the folder; a fold is aborted between its compaction batches */
export interface FolderPort {
  beginSeed(): Promise<void>;
  addSeed(entries: readonly ObservedBaseEntry[]): Promise<void>;
  finishSeed(point: number, rows: ObservedBaseFileRows): Promise<void>;
  append(changes: readonly CommitChange[]): Promise<void>;
  fold(signal: AbortSignal): Promise<FoldGeneration>;
  close(): Promise<void>;
}

export interface HeadBaseDriverDeps {
  readonly namespace: string;
  readonly copy: () => SqliteCommitStore | undefined;
  /** the last cursor whose policy and resolver effects this node applied */
  readonly bound: () => number | undefined;
  readonly offering: () => boolean;
  readonly folder: () => FolderPort;
  readonly removeGeneration: (path: string) => Promise<void>;
  readonly now?: () => number;
}

/** which copy a fold was built from: a restore keeps the log id, so the file and head commit are named too */
interface CopyIdentity {
  readonly store: SqliteCommitStore;
  readonly fileGeneration: number;
  readonly logId: string;
  /** the commit at the fold's head, when it appended one past its seed */
  readonly headTxn: string | undefined;
}

interface Published {
  readonly generation: FoldGeneration;
  readonly logId: string;
  readonly from: CopyIdentity;
  holds: number;
}

/**
 * Keeps one follower's head base current: seeds its folder from the copy's
 * own base, feeds it commits through the applied bound, folds, and publishes
 * each fold as a generation that streams hold until they end.
 */
export class HeadBaseDriver implements HeadBaseSource {
  readonly #deps: HeadBaseDriverDeps;
  #folder: FolderPort | undefined;
  #logId: string | undefined;
  #from: CopyIdentity | undefined;
  #head = 0;
  #current: Published | undefined;
  readonly #retired = new Set<Published>();
  readonly #streaming = new Set<string>();
  #lastFold = 0;
  #pending = 0;
  #running: Promise<void> | undefined;
  readonly #removals = new Set<Promise<void>>();
  readonly #abort = new AbortController();
  #stopped = false;
  #closing: Promise<void> | undefined;
  #skip: string | undefined;
  #failures = 0;
  #failedWith: string | undefined;
  #retryAt = 0;

  constructor(deps: HeadBaseDriverDeps) {
    this.#deps = deps;
  }

  hold(principal: string): HeldGeneration | undefined {
    const current = this.#current;
    if (
      this.#stopped || current === undefined || !this.#deps.offering() ||
      !this.#stillApplied(current) ||
      this.#streaming.has(principal) ||
      this.#streaming.size >= HEAD_BASE_STREAMS
    ) {
      return undefined;
    }
    current.holds++;
    this.#streaming.add(principal);
    let released = false;
    return {
      generation: current.generation,
      logId: current.logId,
      stillApplied: async () =>
        !this.#stopped && this.#stillApplied(current) &&
        await this.#stillHolds(current.from, current.generation.head),
      release: () => {
        if (released) return;
        released = true;
        current.holds--;
        this.#streaming.delete(principal);
        if (current !== this.#current && current.holds === 0) {
          this.#retire(current);
        }
      },
    };
  }

  /**
   * judged again at every offer: a restore since the fold may have rolled the
   * copy back or onto another log, and the next refresh is up to a tick away
   */
  #stillApplied(published: Published): boolean {
    const bound = this.#deps.bound();
    const copy = this.#deps.copy();
    return bound !== undefined && published.generation.head <= bound &&
      copy === published.from.store &&
      copy.fileGeneration() === published.from.fileGeneration &&
      copy.logId() === published.logId;
  }

  /** the copy still holds the very commit the fold's head was taken at */
  async #stillHolds(from: CopyIdentity, head: number): Promise<boolean> {
    if (from.headTxn === undefined) return true;
    let at;
    try {
      at = await from.store.changesSince(head - 1, 1);
    } catch {
      return false;
    }
    return at[0]?.cursor === head && at[0].commit.txnId === from.headTxn;
  }

  refresh(signal: AbortSignal): Promise<void> {
    if (this.#running !== undefined) return this.#running;
    this.#running = this.#refreshOrBackOff(
      AbortSignal.any([signal, this.#abort.signal]),
    ).finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  /** a failed refresh reseeds after a growing wait, saying each distinct failure once */
  async #refreshOrBackOff(signal: AbortSignal): Promise<void> {
    const now = (this.#deps.now ?? Date.now)();
    if (now < this.#retryAt) return;
    try {
      await this.#refresh(signal);
      if (this.#failures > 0) {
        logger
          .info`The head base is folded again after ${this.#failures} failed refreshes`;
      }
      this.#failures = 0;
      this.#failedWith = undefined;
    } catch (error) {
      if (signal.aborted) throw error;
      this.#failures++;
      const wait = Math.min(
        FOLD_RETRY_MS * 2 ** (this.#failures - 1),
        FOLD_RETRY_CAP_MS,
      );
      this.#retryAt = now + wait;
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.#failedWith) {
        this.#failedWith = message;
        logger
          .info`The head base could not be refreshed (${this.#failures} failures so far); it is seeded afresh in ${
          Math.round(wait / 1000)
        } s: ${message}`;
      }
      await this.#drop();
    }
  }

  async #refresh(signal: AbortSignal): Promise<void> {
    if (this.#stopped) return;
    if (!this.#deps.offering()) {
      this.#skipped("this node is not a current follower");
      await this.#drop();
      return;
    }
    const copy = this.#deps.copy();
    const bound = this.#deps.bound();
    if (copy === undefined || bound === undefined) {
      this.#skipped("its copy or applied bound is not known yet");
      return;
    }
    this.#skipped(undefined);
    // a restore keeps the log id, so the copy's file and the commit at the
    // fold's head must also be the ones it folded, or it is built afresh
    if (
      this.#folder !== undefined &&
      (copy !== this.#from?.store ||
        copy.fileGeneration() !== this.#from.fileGeneration ||
        !await this.#stillHolds(this.#from, this.#head))
    ) {
      logger
        .info`This copy was restored under the head base's fold; it is seeded afresh`;
      await this.#drop();
    }
    if (this.#folder === undefined || copy.logId() !== this.#logId) {
      await this.#drop();
      await this.#seed(copy, signal);
    }
    // a seed at a base past the applied bound would stream what a revoke not
    // yet applied hides: nothing is published until the effects catch up
    if (this.#head > bound) {
      this.#skipped(
        "this copy's base is past the commits whose effects it has applied",
      );
      return;
    }
    const folder = this.#folder;
    if (folder === undefined) {
      logger
        .info`The head base's seed was cut off by a change to this copy's base; it is seeded afresh on the next refresh`;
      return;
    }
    let appended = 0;
    while (this.#head < bound) {
      signal.throwIfAborted();
      const changes = (await copy.changesSince(this.#head, FOLD_BATCH))
        .filter((change) => change.cursor <= bound);
      if (changes.length === 0) break;
      // a restore swapped the copy's lineage between reads: seed again next time
      if (copy.logId() !== this.#logId) {
        await this.#drop();
        return;
      }
      await folder.append(changes);
      this.#head = changes[changes.length - 1].cursor;
      this.#from = {
        ...this.#from!,
        headTxn: changes[changes.length - 1].commit.txnId,
      };
      appended += changes.length;
    }
    const now = (this.#deps.now ?? Date.now)();
    this.#pending += appended;
    // a copy with no commits yet has nothing a member could install
    if (this.#head === 0) return;
    const behind = this.#current === undefined ||
      this.#head > this.#current.generation.head;
    const since = now - this.#lastFold;
    const due = this.#current === undefined ||
      (this.#pending >= FOLD_MIN_COMMITS && since >= FOLD_FLOOR_MS) ||
      since >= FOLD_INTERVAL_MS;
    if (!behind || !due) return;
    signal.throwIfAborted();
    const from = this.#current?.generation.head ?? 0;
    const generation = await withSpan(
      "swamp.datastore.v3.head_base.fold",
      {},
      async (span) => {
        const folded = await folder.fold(signal);
        span.setAttributes({
          "swamp.datastore.v3.head_base.generation": folded.generation,
          "swamp.datastore.v3.head_base.from_head": from,
          "swamp.datastore.v3.head_base.to_head": folded.head,
          "swamp.datastore.v3.head_base.commits_appended": this.#pending,
          "swamp.datastore.v3.head_base.compact_ms": folded.compactMs,
          "swamp.datastore.v3.head_base.copy_ms": folded.copyMs,
          "swamp.datastore.v3.head_base.bytes": folded.bytes,
        });
        return folded;
      },
    );
    this.#lastFold = now;
    const pending = this.#pending;
    this.#pending = 0;
    const previous = this.#current;
    this.#current = {
      generation,
      logId: this.#logId!,
      from: this.#from!,
      holds: 0,
    };
    if (previous !== undefined && previous.holds === 0) this.#retire(previous);
    logger
      .info`Published head base ${generation.generation} at ${generation.head}: ${pending} commits appended, folded in ${generation.compactMs} ms, ${generation.bytes} bytes copied in ${generation.copyMs} ms`;
  }

  #seed(copy: SqliteCommitStore, signal: AbortSignal): Promise<void> {
    return withSpan(
      "swamp.datastore.v3.head_base.seed",
      {},
      (span) => this.#seedNow(copy, signal, span),
    );
  }

  async #seedNow(
    copy: SqliteCommitStore,
    signal: AbortSignal,
    span: Span,
  ): Promise<void> {
    logger.info`Seeding the head base from this copy's base`;
    const folder = this.#deps.folder();
    let pages = 0;
    let sent = 0;
    this.#folder = folder;
    this.#logId = copy.logId();
    await folder.beginSeed();
    const announced = new Set<string>();
    let after: string | undefined;
    let point: number | undefined;
    do {
      signal.throwIfAborted();
      const page = await copy.readCompactedBase(after, FOLD_BATCH);
      if (point !== undefined && page.point !== point) {
        // the copy was compacted or restored mid-seed: begin again next time
        await this.#drop();
        return;
      }
      point = page.point;
      const entries: ObservedBaseEntry[] = [];
      for (const entry of page.entries) {
        if (entry.namespace !== this.#deps.namespace) continue;
        const projected = await projectBaseEntry(
          entry,
          announced,
          copy,
          undefined,
        );
        for (const one of projected ?? []) entries.push(one);
      }
      await folder.addSeed(entries);
      pages++;
      sent += entries.length;
      after = page.next;
    } while (after !== undefined);
    const rows = await copy.fileIdentityRows();
    // marks and identity were read after the last page: a restore landing
    // between them pairs this point with another's, so the seed starts over
    if (
      await copy.compactionPoint() !== point || copy.logId() !== this.#logId ||
      rows.logId !== this.#logId
    ) {
      logger
        .info`The head base's seed saw this copy restored mid-way; it is seeded afresh on the next refresh`;
      await this.#drop();
      return;
    }
    await folder.finishSeed(point, rows);
    this.#head = point;
    this.#from = {
      store: copy,
      fileGeneration: copy.fileGeneration(),
      logId: copy.logId(),
      headTxn: undefined,
    };
    span.setAttributes({
      "swamp.datastore.v3.head_base.point": point,
      "swamp.datastore.v3.head_base.pages": pages,
      "swamp.datastore.v3.head_base.entries": sent,
    });
    logger
      .info`Seeded the head base from this copy's base at ${point}: ${sent} entries in ${pages} pages`;
  }

  /** said once per change of reason, so a head base never goes missing silently */
  #skipped(reason: string | undefined): void {
    if (reason === this.#skip) return;
    this.#skip = reason;
    if (reason !== undefined) {
      logger.info`No head base is folded on this node: ${reason}`;
    }
  }

  #retire(published: Published): void {
    this.#retired.add(published);
    const removal = this.#deps.removeGeneration(published.generation.path)
      .catch((error) => {
        logger
          .warn`Could not remove head base ${published.generation.generation}: ${error}`;
      })
      .finally(() => {
        this.#retired.delete(published);
        this.#removals.delete(removal);
      });
    this.#removals.add(removal);
  }

  async #drop(): Promise<void> {
    const current = this.#current;
    this.#current = undefined;
    if (current !== undefined && current.holds === 0) this.#retire(current);
    const folder = this.#folder;
    this.#folder = undefined;
    this.#logId = undefined;
    this.#head = 0;
    this.#pending = 0;
    this.#from = undefined;
    await folder?.close();
  }

  /** a lease take never waits: an uninterruptible copy in flight ends after it */
  abandon(): void {
    this.#stopped = true;
    // a seed stops between pages and a fold between compaction batches
    this.#abort.abort();
    this.#closing ??= (async () => {
      await this.#running?.catch(() => {});
      await this.#drop();
      await Promise.all(this.#removals);
    })();
  }

  /** once an abandoned driver's last work has ended, removals a late stream started too */
  async settled(): Promise<void> {
    await this.#closing;
    while (this.#removals.size > 0) await Promise.all(this.#removals);
  }

  async stop(): Promise<void> {
    this.abandon();
    await this.settled();
  }
}
