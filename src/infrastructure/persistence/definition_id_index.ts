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

import { getLogger } from "@logtape/logtape";
import { basename, dirname, join } from "@std/path";
import type { UnreadableContentLookup } from "../../domain/datastore/datastore_sync_service.ts";
import {
  type Definition,
  type DefinitionId,
  isFilenameSafeDefinitionName,
} from "../../domain/definitions/definition.ts";
import type {
  DefinitionOwner,
  DefinitionOwnerIndex,
  DefinitionOwnerMatch,
  DefinitionOwnerView,
} from "../../domain/definitions/repositories.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import type { ObservationAttributes } from "../../domain/remote/observability.ts";
import {
  type DiagnosticPhase,
  observeDiagnosticPhase,
  outsideDiagnosticArea,
} from "../../domain/diagnostics/diagnostic_phase.ts";
import {
  activeSpanLink,
  type Link,
  runDetached,
  withRootSpan,
  withSpan,
} from "../tracing/mod.ts";
import { RUN_INDEX_RACY_WINDOW_MS } from "./run_index_cache.ts";
import { SharedIndexRead } from "./shared_index_read.ts";
import { Semaphore } from "../stream/semaphore.ts";
import { isIoError } from "./io_errors.ts";
import { comparePathsBySegment, readDirSorted } from "./sorted_dir_entries.ts";
import { warnUnreadableLeftOut } from "./unreadable_records.ts";
import {
  fingerprintMatches,
  fingerprintOf,
  type RecordFingerprint,
  statRecord,
} from "./workflow_run_index.ts";

const logger = getLogger(["definition-repo"]);

/**
 * bounds files stat'ed or read at once: overlapping requests right after a
 * write may list the same directory and must not each open a descriptor per
 * file
 */
const MAX_OPEN_FILES = 32;

// a sweep runs beside requests, so it takes fewer descriptors than a request's
// own pass and leaves the event loop to them
const SWEEP_OPEN_FILES = 8;

// bounds how long a change to a file kept across relists without a stat goes
// unseen when no lookup by id misses
const REVERIFY_INTERVAL_MS = 30_000;

// a lookup by name or id may skip relisting a directory this large for this
// long after its last listing; owner lookups never skip
const RELIST_DEFERRAL_MS = 30_000;
const DEFER_MIN_FILES = 1_000;

const BROKEN = Symbol("broken");

const SCAN_ATTRIBUTES: ObservationAttributes = {
  "swamp.diagnostic.scan_root": "all",
  "swamp.diagnostic.scan_strategy": "global_index",
};

type FoundDefinition = { definition: Definition; type: ModelType };

export interface NamedDefinitionMatch {
  definition: Definition;
  type: ModelType;
  path: string;
  segments: string[];
  primary: boolean;
}

export interface DefinitionNameIndex {
  findByName(name: string): Promise<NamedDefinitionMatch | null>;
}

export interface FindAllByIdOptions {
  // relists every directory that moved, for a caller that filters the answer
  fresh?: boolean;
}

export interface DefinitionIdLookup {
  findAllById(
    id: string,
    signal?: AbortSignal,
    options?: FindAllByIdOptions,
  ): Promise<NamedDefinitionMatch[]>;
}

export interface DefinitionFileSource {
  definitionRoots(): string[];
  readDefinitionFile(
    path: string,
    typeSegments: string[],
    isSymlink: boolean,
  ): Promise<FoundDefinition | null>;
  readonly unreadableContent?: UnreadableContentLookup;
}

// as lstat sees it: a symlink is not followed
export interface LiveDefinitionFile {
  isSymlink: boolean;
  // undefined when the platform gives no mtime
  fingerprint: RecordFingerprint | undefined;
}

export interface DefinitionIdIndexOptions {
  racyWindowMs?: number;
  reverifyIntervalMs?: number;
  relistDeferralMs?: number;
  deferMinFiles?: number;
  now?: () => number;
  stat?: (path: string) => Promise<RecordFingerprint | undefined | null>;
  // null when the file is gone or a directory on its path no longer is one
  lstat?: (path: string) => Promise<LiveDefinitionFile | null>;
}

interface IndexedFile {
  id: string | undefined;
  name: string | undefined;
  /**
   * answers a lookup of its id while fingerprint holds; never kept for a
   * symlink or a file that did not parse
   */
  owner: DefinitionOwner | undefined;
  /**
   * kept only when old enough to rule out a change within the same clock tick;
   * otherwise undefined and the file is stat'ed on every check
   */
  fingerprint: RecordFingerprint | undefined;
  // as listed, or as a later lstat found it once swapped for a symlink
  isSymlink: boolean;
  /**
   * tickets ordering a relist that kept the file without a stat against the
   * last stat of it; it is unverified while carriedAt is the later
   */
  carriedAt: number;
  verifiedAt: number;
  // moves on each #reassign, so a read another refresh overtook does not write
  // back older keys
  generation: number;
}

interface IndexedDir {
  readonly root: number;
  readonly segments: readonly string[];
  /**
   * kept only when old enough to rule out a change within the same clock tick;
   * undefined otherwise, so the directory is listed again
   */
  readonly stamp: RecordFingerprint | undefined;
  /** The listing's ticket: a listing never replaces a later one. */
  readonly ticket: number;
  // clock when the listing's readdir began
  readonly listedAt: number;
  readonly files: Map<string, IndexedFile>;
  readonly dirs: readonly string[];
}

type CheckMode = "fresh" | "deferrable";

type LookupOutcome = "hit" | "probed" | "forced" | "miss";

interface LookupTrace {
  outcome: LookupOutcome;
  probed: number;
  rechecked: boolean;
}

interface ValidationCounts {
  readonly mode: CheckMode;
  // directories whose stat moved or is too recent to trust, left unrelisted
  readonly deferred: string[];
  dirsChecked: number;
  dirsRelisted: number;
  dirsJoined: number;
  filesParsed: number;
  filesJoined: number;
  readonly joinedFrom: Map<string, Link>;
}

interface VerifyCounts {
  verified: number;
  reread: number;
}

type VerifyTrigger = "sweep" | "miss";

const MAX_JOIN_LINKS = 8;

/**
 * answers a lookup by id from each file's stored owner fields while its lstat
 * holds; a relist keeps a <name>.yaml without a stat, so a change to it is seen
 * at a lookup by id that misses or at the reverify interval, failing open
 */
export class DefinitionIdIndex
  implements DefinitionOwnerIndex, DefinitionNameIndex, DefinitionIdLookup {
  readonly #source: DefinitionFileSource;
  readonly #racyWindowMs: number;
  readonly #reverifyIntervalMs: number;
  readonly #relistDeferralMs: number;
  readonly #deferMinFiles: number;
  readonly #now: () => number;
  readonly #stat: (
    path: string,
  ) => Promise<RecordFingerprint | undefined | null>;
  readonly #lstat: (path: string) => Promise<LiveDefinitionFile | null>;
  readonly #dirs = new Map<string, IndexedDir>();
  readonly #pathsById = new Map<string, Set<string>>();
  readonly #pathsByName = new Map<string, Set<string>>();
  #definitions = 0;
  readonly #openFiles = new Semaphore(MAX_OPEN_FILES);
  readonly #listing = new Map<
    string,
    {
      ticket: number;
      stamp: RecordFingerprint | undefined;
      read: SharedIndexRead<number>;
      owner: Link | undefined;
    }
  >();
  #ticket = 0;
  #sweptAt: number | undefined;
  #lastCarry = 0;
  #verifiedThrough = 0;
  #verifying:
    | {
      ticket: number;
      trigger: VerifyTrigger;
      read: SharedIndexRead<VerifyCounts>;
    }
    | undefined;
  // saves noted while their directory was being listed, by the ticket they
  // were noted at
  readonly #notes = new Map<string, Map<string, number>>();
  #noted = 0;
  readonly #lifetime = new AbortController();
  // at most one sweep runs; one that comes due meanwhile runs after it
  #sweeping: Promise<void> | undefined;
  #sweepDue:
    | { sweptAt: number; startedAt: number; origin: Link | undefined }
    | undefined;

  constructor(
    source: DefinitionFileSource,
    options: DefinitionIdIndexOptions = {},
  ) {
    this.#source = source;
    this.#racyWindowMs = options.racyWindowMs ?? RUN_INDEX_RACY_WINDOW_MS;
    this.#reverifyIntervalMs = options.reverifyIntervalMs ??
      REVERIFY_INTERVAL_MS;
    this.#relistDeferralMs = options.relistDeferralMs ?? RELIST_DEFERRAL_MS;
    this.#deferMinFiles = options.deferMinFiles ?? DEFER_MIN_FILES;
    this.#now = options.now ?? Date.now;
    this.#stat = options.stat ?? statRecord;
    this.#lstat = options.lstat ?? lstatDefinitionFile;
  }

  // a file this process just saved, so a lookup finds it without a relist
  async noteWritten(path: string): Promise<void> {
    const dirPath = dirname(path);
    const fileName = basename(path);
    if (!fileName.endsWith(".yaml")) return;
    if (this.#listing.has(dirPath)) {
      const notes = this.#notes.get(dirPath) ?? new Map<string, number>();
      notes.set(fileName, ++this.#ticket);
      this.#notes.set(dirPath, notes);
      return;
    }
    // neither listed nor being listed: its first listing reads it
    if (!this.#dirs.has(dirPath)) return;
    try {
      await this.#note(dirPath, fileName);
    } catch (error) {
      // the save stands; the directory's next listing reads the file
      const msg = error instanceof Error ? error.message : String(error);
      logger.debug`Could not note saved definition ${path}: ${msg}`;
    }
  }

  async #note(dirPath: string, fileName: string): Promise<void> {
    const known = this.#dirs.get(dirPath)?.files.get(fileName);
    if (known) {
      // stat'ed and read again at the next check
      known.fingerprint = undefined;
      this.#noted++;
      return;
    }
    if (await this.#insert(dirPath, fileName)) this.#noted++;
  }

  // a known noted file is read again; the next listing reads the others
  #forgetNotes(dirPath: string): void {
    const notes = this.#notes.get(dirPath);
    if (!notes) return;
    this.#notes.delete(dirPath);
    const files = this.#dirs.get(dirPath)?.files;
    for (const fileName of notes.keys()) {
      const known = files?.get(fileName);
      if (known) known.fingerprint = undefined;
    }
  }

  // a note taken after this listing began may name a file its readdir missed
  async #applyNotes(dirPath: string, listedTicket: number): Promise<void> {
    const notes = this.#notes.get(dirPath);
    if (!notes) return;
    this.#notes.delete(dirPath);
    for (const [fileName, notedAt] of notes) {
      if (notedAt <= listedTicket) continue;
      try {
        await this.#note(dirPath, fileName);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.debug`Could not note saved definition ${fileName}: ${msg}`;
      }
    }
  }

  async settled(): Promise<void> {
    while (this.#sweeping) await this.#sweeping;
  }

  async close(): Promise<void> {
    this.#lifetime.abort();
    await this.settled();
  }

  async begin(signal?: AbortSignal): Promise<DefinitionOwnerView> {
    signal?.throwIfAborted();
    // the check is the owner_index phase so definition files it reads are
    // counted apart from the request's other work
    await this.#check("owner_index", {}, "fresh", signal);
    return {
      findAllById: (id) => this.#findAllById(id, signal),
      // a miss by name does not verify: a kept file is named after the name
      // it declares
      findAllByName: (name) => this.#ownersOf({ name }, signal),
    };
  }

  /**
   * definitions come before auto-definitions so a definition shadows an
   * auto-definition of the same name, as a scan of every definition does
   */
  async findByName(
    name: string,
    signal?: AbortSignal,
  ): Promise<NamedDefinitionMatch | null> {
    signal?.throwIfAborted();
    const deferred = await this.#check(
      "definition_scan",
      SCAN_ATTRIBUTES,
      "deferrable",
      signal,
    );
    return await this.#traceLookup("name", async (trace) => {
      const [found] = await this.#readDeclaring({ name }, true, signal);
      if (found) {
        trace.outcome = "hit";
        return found;
      }
      if (deferred.length === 0) return null;
      // saves write a safe name only as <name>.yaml; files written otherwise
      // wait for a relist
      if (isFilenameSafeDefinitionName(name)) {
        trace.probed = deferred.length;
        if (await this.#probe(deferred, name, signal) === 0) return null;
        const [probed] = await this.#readDeclaring({ name }, true, signal);
        if (probed) trace.outcome = "probed";
        return probed ?? null;
      }
      trace.rechecked = true;
      await this.#check("definition_scan", SCAN_ATTRIBUTES, "fresh", signal);
      const [fresh] = await this.#readDeclaring({ name }, true, signal);
      if (fresh) trace.outcome = "forced";
      return fresh ?? null;
    });
  }

  // every file is read, unlike an owner lookup, since callers need the whole
  // definition and its path
  async findAllById(
    id: string,
    signal?: AbortSignal,
    options: FindAllByIdOptions = {},
  ): Promise<NamedDefinitionMatch[]> {
    signal?.throwIfAborted();
    const deferred = await this.#check(
      "definition_scan",
      SCAN_ATTRIBUTES,
      options.fresh ? "fresh" : "deferrable",
      signal,
    );
    return await this.#traceLookup("id", async (trace) => {
      if (deferred.length > 0) {
        const found = await this.#matching({ id }, false, signal);
        if (found.length > 0) {
          trace.outcome = "hit";
          return found;
        }
        trace.rechecked = true;
        await this.#check("definition_scan", SCAN_ATTRIBUTES, "fresh", signal);
      }
      const found = await this.#readDeclaring({ id }, false, signal);
      if (found.length > 0) trace.outcome = trace.rechecked ? "forced" : "hit";
      return found;
    });
  }

  // after the check, so the validate span keeps its parent
  async #traceLookup<T>(
    lookup: "name" | "id",
    fn: (trace: LookupTrace) => Promise<T>,
  ): Promise<T> {
    return await withSpan(
      "swamp.serve.definition_index.lookup",
      { "definition_index.lookup": lookup },
      async (span) => {
        const trace: LookupTrace = {
          outcome: "miss",
          probed: 0,
          rechecked: false,
        };
        try {
          return await fn(trace);
        } finally {
          const noted = this.#noted;
          this.#noted = 0;
          span.setAttributes({
            "definition_index.outcome": trace.outcome,
            "definition_index.dirs_probed": trace.probed,
            "definition_index.rechecked": trace.rechecked,
            "definition_index.files_noted": noted,
          });
        }
      },
    );
  }

  async #check(
    phaseName: DiagnosticPhase,
    attributes: ObservationAttributes,
    mode: CheckMode,
    signal: AbortSignal | undefined,
  ): Promise<string[]> {
    const deferred: string[] = [];
    await observeDiagnosticPhase(phaseName, attributes, async (phase) => {
      const cold = this.#dirs.size === 0;
      const counts: ValidationCounts = {
        mode,
        deferred,
        dirsChecked: 0,
        dirsRelisted: 0,
        dirsJoined: 0,
        filesParsed: 0,
        filesJoined: 0,
        joinedFrom: new Map(),
      };
      try {
        await withSpan(
          "swamp.serve.definition_index.validate",
          {},
          async (span) => {
            try {
              const roots = this.#source.definitionRoots();
              for (const [root, path] of roots.entries()) {
                const relisted = counts.dirsRelisted;
                await this.#validateDir(path, root, [], counts, signal);
                // a scan names the auto-definitions the datastore could not
                // materialise, so a listing of them does too
                if (root > 0 && counts.dirsRelisted > relisted) {
                  await warnUnreadableLeftOut(
                    this.#source.unreadableContent,
                    path,
                  );
                }
              }
              this.#sweep();
              span.setAttributes({
                "definition_index.definitions": this.#definitions,
                "definition_index.dirs_checked": counts.dirsChecked,
                "definition_index.dirs_relisted": counts.dirsRelisted,
                "definition_index.dirs_joined": counts.dirsJoined,
                "definition_index.files_parsed": counts.filesParsed,
                "definition_index.files_joined": counts.filesJoined,
                "definition_index.check_mode": mode,
                "definition_index.dirs_deferred": deferred.length,
              });
            } finally {
              // a joined listing ran under the request that started it; the
              // link names that request without reparenting its work
              if (counts.joinedFrom.size > 0) {
                span.addLinks([...counts.joinedFrom.values()]);
              }
            }
          },
        );
      } finally {
        phase.attributes({
          "swamp.diagnostic.cache": cold
            ? "cold"
            : counts.dirsRelisted === 0 && counts.filesParsed === 0
            ? "warm"
            : "refreshed",
          "swamp.diagnostic.definitions": this.#definitions,
          "swamp.diagnostic.dirs_checked": counts.dirsChecked,
          "swamp.diagnostic.dirs_relisted": counts.dirsRelisted,
          "swamp.diagnostic.dirs_joined": counts.dirsJoined,
          "swamp.diagnostic.files_parsed": counts.filesParsed,
          "swamp.diagnostic.files_joined": counts.filesJoined,
          "swamp.diagnostic.check_mode": mode,
          "swamp.diagnostic.dirs_deferred": deferred.length,
        });
      }
    });
    return deferred;
  }

  async #validateDir(
    path: string,
    root: number,
    segments: readonly string[],
    counts: ValidationCounts,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    signal?.throwIfAborted();
    counts.dirsChecked++;
    // Any listing started from here on reads what was stored before this
    // check began, so it may be shared whatever its stat.
    const checkedAt = ++this.#ticket;
    const statAt = this.#now();
    const stamp = this.#settled(await this.#stat(path), statAt);
    signal?.throwIfAborted();
    if (stamp === null) {
      this.#drop(path);
      return;
    }
    let dir = this.#dirs.get(path);
    if (
      dir && !this.#trusted(dir.stamp, stamp) &&
      counts.mode === "deferrable" && this.#deferrable(dir)
    ) {
      counts.deferred.push(path);
      counts.filesParsed += await this.#rereadUnsettled(path, dir, signal);
    } else if (!dir || !this.#trusted(dir.stamp, stamp)) {
      counts.filesParsed += await this.#relist(
        path,
        root,
        segments,
        stamp,
        checkedAt,
        counts,
        signal,
      );
      counts.dirsRelisted++;
      dir = this.#dirs.get(path);
      if (!dir) return;
    } else {
      counts.filesParsed += await this.#rereadUnsettled(path, dir, signal);
    }
    for (const name of dir.dirs) {
      await this.#validateDir(
        join(path, name),
        root,
        [...segments, name],
        counts,
        signal,
      );
    }
  }

  /**
   * a large directory of type files, listed recently: relisting it costs a
   * readdir of every entry, so a lookup that can tell a miss without one waits
   */
  #deferrable(dir: IndexedDir): boolean {
    if (dir.root === 0 || dir.dirs.length > 0) return false;
    if (dir.files.size < this.#deferMinFiles) return false;
    const elapsed = this.#now() - dir.listedAt;
    return elapsed >= 0 && elapsed < this.#relistDeferralMs;
  }

  // name is filename-safe, so the path stays in the directory
  async #probe(
    deferred: readonly string[],
    name: string,
    signal: AbortSignal | undefined,
  ): Promise<number> {
    let inserted = 0;
    for (const path of deferred) {
      signal?.throwIfAborted();
      if (await this.#insert(path, `${name}.yaml`)) inserted++;
    }
    return inserted;
  }

  async #insert(dirPath: string, fileName: string): Promise<boolean> {
    const dir = this.#dirs.get(dirPath);
    if (!dir || dir.files.has(fileName)) return false;
    const filePath = join(dirPath, fileName);
    const statAt = this.#now();
    let live: LiveDefinitionFile | null;
    try {
      live = await this.#lstat(filePath);
    } catch (error) {
      if (isIoError(error)) throw error;
      return false;
    }
    if (live === null) return false;
    const found = await this.#source.readDefinitionFile(
      filePath,
      [...dir.segments],
      live.isSymlink,
    );
    // a listing that replaced this one since already says whether the file is there
    if (this.#dirs.get(dirPath) !== dir || dir.files.has(fileName)) {
      return false;
    }
    const file: IndexedFile = {
      id: found?.definition.id,
      name: found?.definition.name,
      owner: found && !live.isSymlink ? ownerOf(found) : undefined,
      fingerprint: live.isSymlink
        ? undefined
        : this.#settled(live.fingerprint, statAt) ?? undefined,
      isSymlink: live.isSymlink,
      carriedAt: 0,
      verifiedAt: 0,
      generation: 0,
    };
    dir.files.set(fileName, file);
    this.#index(file, filePath);
    return true;
  }

  /**
   * waits only on a listing started after this check began, or from the same
   * stat when that stat is old enough to trust
   */
  async #relist(
    path: string,
    root: number,
    segments: readonly string[],
    stamp: RecordFingerprint | undefined,
    checkedAt: number,
    counts: ValidationCounts,
    signal: AbortSignal | undefined,
  ): Promise<number> {
    const running = this.#listing.get(path);
    if (
      running && !running.read.signal.aborted &&
      (running.ticket > checkedAt || this.#trusted(running.stamp, stamp))
    ) {
      const files = await running.read.get(signal);
      counts.dirsJoined++;
      counts.filesJoined += files;
      // Linked only once joined, so links and dirs_joined agree.
      const owner = running.owner;
      if (owner && counts.joinedFrom.size < MAX_JOIN_LINKS) {
        counts.joinedFrom.set(owner.context.spanId, owner);
      }
      return files;
    }
    const ticket = ++this.#ticket;
    const read = new SharedIndexRead(
      async (sharedSignal) => {
        try {
          return await this.#list(
            path,
            root,
            segments,
            stamp,
            ticket,
            sharedSignal,
          );
        } catch (error) {
          this.#forgetNotes(path);
          throw error;
        }
      },
      () => {
        if (this.#listing.get(path)?.read === read) this.#listing.delete(path);
      },
    );
    this.#listing.set(path, { ticket, stamp, read, owner: activeSpanLink() });
    return await read.get(signal);
  }

  async #list(
    path: string,
    root: number,
    segments: readonly string[],
    stamp: RecordFingerprint | undefined,
    ticket: number,
    signal: AbortSignal,
  ): Promise<number> {
    const listedAt = this.#now();
    let entries: Deno.DirEntry[];
    try {
      entries = await readDirSorted(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      this.#drop(path);
      return 0;
    }
    signal.throwIfAborted();
    const previous = this.#dirs.get(path);
    const files = new Map<string, IndexedFile>();
    const dirs: string[] = [];
    const yamlFiles: Deno.DirEntry[] = [];
    const carried = new Set<string>();
    for (const entry of entries) {
      if ((entry.isFile || entry.isSymlink) && entry.name.endsWith(".yaml")) {
        const known = previous?.files.get(entry.name);
        if (entry.isFile && known && isNameDerived(entry.name, known)) {
          files.set(entry.name, known);
          carried.add(entry.name);
        } else {
          yamlFiles.push(entry);
        }
      } else if (entry.isDirectory) {
        dirs.push(entry.name);
      }
    }
    let parsed = 0;
    await inBatches(yamlFiles, signal, async (entry) => {
      await this.#openFiles.acquire(signal);
      try {
        // Read before adding: `parsed += await` would add to the value
        // read before the await, losing the other files' counts.
        const read = await this.#listFile(
          path,
          entry,
          segments,
          previous,
          files,
        );
        parsed += read;
      } finally {
        this.#openFiles.release();
      }
    });
    signal.throwIfAborted();
    this.#commit(
      path,
      { root, segments, stamp, ticket, listedAt, files, dirs },
      carried,
    );
    await this.#applyNotes(path, ticket);
    return parsed;
  }

  async #listFile(
    path: string,
    entry: Deno.DirEntry,
    segments: readonly string[],
    previous: IndexedDir | undefined,
    files: Map<string, IndexedFile>,
  ): Promise<number> {
    const filePath = join(path, entry.name);
    const statAt = this.#now();
    const stat = await this.#statFile(filePath, true);
    if (stat === BROKEN) {
      files.set(entry.name, {
        id: undefined,
        name: undefined,
        owner: undefined,
        fingerprint: undefined,
        isSymlink: entry.isSymlink,
        carriedAt: 0,
        verifiedAt: 0,
        generation: 0,
      });
      return 0;
    }
    const fingerprint = this.#settled(stat, statAt);
    if (fingerprint === null) {
      // A symlink whose target is missing stays listed, so its target is
      // stat'ed on each check and read once it appears: the link's own
      // directory need not change when it does.
      if (entry.isSymlink) {
        files.set(entry.name, {
          id: undefined,
          name: undefined,
          owner: undefined,
          fingerprint: undefined,
          isSymlink: true,
          carriedAt: 0,
          verifiedAt: 0,
          generation: 0,
        });
      }
      return 0;
    }
    const known = previous?.files.get(entry.name);
    if (
      known?.id !== undefined && this.#trusted(known.fingerprint, fingerprint)
    ) {
      files.set(entry.name, known);
      return 0;
    }
    const found = await this.#source.readDefinitionFile(
      filePath,
      [...segments],
      entry.isSymlink,
    );
    files.set(entry.name, {
      id: found?.definition.id,
      name: found?.definition.name,
      owner: found && !entry.isSymlink ? ownerOf(found) : undefined,
      fingerprint,
      isSymlink: entry.isSymlink,
      carriedAt: 0,
      verifiedAt: 0,
      generation: 0,
    });
    return 1;
  }

  /**
   * symlink targets can change without the directory's stat moving, so
   * symlinks, unparsed files and files a lookup found rewritten are stat'ed on
   * each check
   */
  async #rereadUnsettled(
    path: string,
    dir: IndexedDir,
    signal: AbortSignal | undefined,
  ): Promise<number> {
    let parsed = 0;
    for (const [name, file] of dir.files) {
      if (
        file.id !== undefined && file.fingerprint !== undefined &&
        !file.isSymlink
      ) {
        continue;
      }
      signal?.throwIfAborted();
      const filePath = join(path, name);
      const statAt = this.#now();
      const stat = await this.#statFile(filePath, false);
      if (stat === BROKEN) continue;
      const fingerprint = this.#settled(stat, statAt);
      if (fingerprint === null) continue;
      const reread = await this.#refresh(
        filePath,
        dir.segments,
        file,
        fingerprint,
        file.isSymlink,
      );
      if (reread) parsed++;
    }
    return parsed;
  }

  // isSymlink is the path now where the caller lstat'ed it
  async #refresh(
    path: string,
    segments: readonly string[],
    file: IndexedFile,
    fingerprint: RecordFingerprint | undefined,
    isSymlink: boolean,
  ): Promise<boolean> {
    const swapped = isSymlink !== file.isSymlink;
    if (!swapped && this.#trusted(file.fingerprint, fingerprint)) return false;
    const generation = file.generation;
    const found = await this.#source.readDefinitionFile(
      path,
      [...segments],
      isSymlink,
    );
    // read as a symlink from here on, so its target stays contained
    if (swapped && this.#isCurrent(path, file)) file.isSymlink = isSymlink;
    this.#writeBack(
      path,
      file,
      generation,
      found,
      isSymlink,
      swapped ? undefined : fingerprint,
    );
    return true;
  }

  /**
   * a read another read overtook keeps the newer keys, and leaves the file to
   * be stat'ed and read again only if the two disagree on them
   */
  #writeBack(
    path: string,
    file: IndexedFile,
    generation: number,
    found: FoundDefinition | null | undefined,
    isSymlink: boolean,
    fingerprint: RecordFingerprint | undefined,
  ): void {
    if (!this.#isCurrent(path, file)) return;
    if (file.generation !== generation) {
      if (
        found?.definition.id !== file.id || found?.definition.name !== file.name
      ) {
        file.fingerprint = undefined;
      }
      return;
    }
    file.fingerprint = fingerprint;
    this.#reassign(path, file, found, isSymlink);
  }

  // the check's sweep clock starts at the first check, so a cold start does not
  // sweep at once
  #sweep(): void {
    const now = this.#now();
    if (this.#sweptAt === undefined) {
      this.#sweptAt = now;
      return;
    }
    // a clock stepped back sweeps at once rather than waiting out the step
    const elapsed = now - this.#sweptAt;
    if (elapsed >= 0 && elapsed < this.#reverifyIntervalMs) return;
    if (this.#lifetime.signal.aborted) return;
    // set before the pass so concurrent checks do not each start one, and put
    // back if it fails so the next check sweeps again
    const sweptAt = this.#sweptAt;
    this.#sweptAt = now;
    if (!this.#hasUnverified()) return;
    if (this.#sweeping) {
      this.#sweepDue = { sweptAt, startedAt: now, origin: activeSpanLink() };
      return;
    }
    this.#startSweep(sweptAt, now, activeSpanLink());
  }

  /**
   * detached from the request that came due, so its reads count toward no
   * request's phase and its span roots a trace of its own
   */
  #startSweep(
    sweptAt: number,
    startedAt: number,
    origin: Link | undefined,
  ): void {
    const signal = this.#lifetime.signal;
    const pass = runDetached(() =>
      outsideDiagnosticArea(async () => {
        try {
          await this.#verify("sweep", signal, origin);
        } catch (error) {
          if (this.#sweptAt === startedAt) this.#sweptAt = sweptAt;
          if (!signal.aborted) {
            const msg = error instanceof Error ? error.message : String(error);
            logger.warn`Definition index sweep failed: ${msg}`;
          }
        }
      })
    );
    this.#sweeping = pass.finally(() => {
      this.#sweeping = undefined;
      const due = this.#sweepDue;
      this.#sweepDue = undefined;
      if (due && !signal.aborted && this.#hasUnverified()) {
        this.#startSweep(due.sweptAt, due.startedAt, due.origin);
      }
    });
  }

  #hasUnverified(): boolean {
    return this.#lastCarry > this.#verifiedThrough;
  }

  // joins a running pass only if no relist kept a file since it began, and a
  // request never joins a sweep, which runs at its lower width
  async #verify(
    trigger: VerifyTrigger,
    signal: AbortSignal | undefined,
    origin?: Link,
  ): Promise<VerifyCounts> {
    const running = this.#verifying;
    if (
      running && !running.read.signal.aborted &&
      running.ticket > this.#lastCarry &&
      (running.trigger === "miss" || trigger === "sweep")
    ) {
      return await running.read.get(signal);
    }
    const ticket = ++this.#ticket;
    const read = new SharedIndexRead(
      (sharedSignal) => this.#verifyKept(ticket, trigger, sharedSignal, origin),
      () => {
        if (this.#verifying?.read === read) this.#verifying = undefined;
      },
    );
    this.#verifying = { ticket, trigger, read };
    return await read.get(signal);
  }

  /**
   * lstat, not stat, so a file swapped for a symlink since it was listed is
   * read as a symlink and its target must stay contained in the repo
   */
  async #verifyKept(
    ticket: number,
    trigger: VerifyTrigger,
    signal: AbortSignal,
    origin: Link | undefined,
  ): Promise<VerifyCounts> {
    const sweep = trigger === "sweep";
    return await (sweep ? withRootSpan : withSpan)(
      "swamp.serve.definition_index.verify",
      { "definition_index.verify_trigger": trigger },
      async (span) => {
        if (origin) span.addLinks([origin]);
        const kept: { path: string; dir: IndexedDir; file: IndexedFile }[] = [];
        for (const [dirPath, dir] of this.#dirs) {
          for (const [name, file] of dir.files) {
            if (file.carriedAt > file.verifiedAt) {
              kept.push({ path: join(dirPath, name), dir, file });
            }
          }
        }
        const counts: VerifyCounts = { verified: 0, reread: 0 };
        try {
          const batch = sweep ? SWEEP_OPEN_FILES : MAX_OPEN_FILES;
          await inBatches(kept, signal, async ({ path, dir, file }) => {
            await this.#openFiles.acquire(signal);
            try {
              const statAt = this.#now();
              const live = await this.#lstat(path);
              counts.verified++;
              // Gone: the directory's next listing drops it.
              if (live !== null) {
                const settled = this.#settled(live.fingerprint, statAt) ??
                  undefined;
                const reread = await this.#refresh(
                  path,
                  dir.segments,
                  file,
                  settled,
                  live.isSymlink,
                );
                if (reread) counts.reread++;
              }
              file.verifiedAt = Math.max(file.verifiedAt, ticket);
            } finally {
              this.#openFiles.release();
            }
          }, batch);
          signal.throwIfAborted();
          this.#verifiedThrough = Math.max(this.#verifiedThrough, ticket);
        } finally {
          span.setAttributes({
            "definition_index.files_verified": counts.verified,
            "definition_index.files_reread": counts.reread,
          });
        }
        return counts;
      },
    );
  }

  async #findAllById(
    id: DefinitionId,
    signal: AbortSignal | undefined,
  ): Promise<DefinitionOwnerMatch[]> {
    const found = await this.#ownersOf({ id }, signal);
    if (found.length > 0 || !this.#hasUnverified()) return found;
    await this.#verify("miss", signal);
    return await this.#ownersOf({ id }, signal);
  }

  // the stat is taken before the read, so a write during the read leaves a
  // stat the next lookup sees has moved
  async #ownersOf(
    key: { id: string; name?: undefined } | { id?: undefined; name: string },
    signal: AbortSignal | undefined,
  ): Promise<DefinitionOwnerMatch[]> {
    const indexed = key.id !== undefined
      ? this.#pathsById.get(key.id)
      : this.#pathsByName.get(key.name);
    const declares = (definition: Pick<Definition, "id" | "name">) =>
      key.id !== undefined
        ? definition.id === key.id
        : definition.name === key.name;
    const found: DefinitionOwnerMatch[] = [];
    for (const { path, dir } of this.#inScanOrder(indexed)) {
      signal?.throwIfAborted();
      const file = dir?.files.get(basename(path));
      const statAt = this.#now();
      const live = dir && file ? await this.#lstat(path) : null;
      // Gone since it was listed (the view lasts the whole request): it owns
      // nothing, and is no broken definition to warn about.
      if (!dir || !file || live === null) {
        this.#forget(file ?? { id: key.id, name: key.name }, path);
        continue;
      }
      const settled = this.#settled(live.fingerprint, statAt) ?? undefined;
      // Whether it is a symlink now, not when listed: a file swapped for a
      // symlink since must still have its target contained in the repo.
      if (
        !live.isSymlink && file.owner !== undefined &&
        declares(file.owner.definition) && revealsRewrites(settled) &&
        this.#trusted(file.fingerprint, settled)
      ) {
        found.push({ ...copyOf(file.owner), primary: dir.root === 0 });
        continue;
      }
      const generation = file.generation;
      const read = await this.#source.readDefinitionFile(
        path,
        [...dir.segments],
        live.isSymlink,
      );
      if (read && declares(read.definition)) {
        found.push({ ...ownerOf(read), primary: dir.root === 0 });
        // the name moves with the kept stat, or a listing trusting that stat
        // would index the file under a name it no longer declares; a symlink's
        // own stat says nothing of its target, so none is kept
        if (!live.isSymlink) {
          this.#writeBack(path, file, generation, read, false, settled);
        }
        continue;
      }
      // Rewritten since it was listed: index it under what it declares now,
      // and read it again on the next check. A listing that replaced the
      // entry while this read ran already says what the file declares.
      this.#writeBack(path, file, generation, read, live.isSymlink, undefined);
    }
    return found;
  }

  // only a lookup by id verifies kept files on a miss: a kept file is named
  // after the name it declares
  async #readDeclaring(
    key: { id: string; name?: undefined } | { id?: undefined; name: string },
    firstOnly: boolean,
    signal: AbortSignal | undefined,
  ): Promise<NamedDefinitionMatch[]> {
    const found = await this.#matching(key, firstOnly, signal);
    if (
      key.id === undefined || found.length > 0 || !this.#hasUnverified()
    ) {
      return found;
    }
    await this.#verify("miss", signal);
    return await this.#matching(key, firstOnly, signal);
  }

  /**
   * the files indexed under `key` that still declare it, in the order a scan
   * of every definition reads them; always read, since callers run it
   */
  async #matching(
    key: { id: string; name?: undefined } | { id?: undefined; name: string },
    firstOnly: boolean,
    signal: AbortSignal | undefined,
  ): Promise<NamedDefinitionMatch[]> {
    const indexed = key.id !== undefined
      ? this.#pathsById.get(key.id)
      : this.#pathsByName.get(key.name);
    const declares = (definition: Definition) =>
      key.id !== undefined
        ? definition.id === key.id
        : definition.name === key.name;
    const found: NamedDefinitionMatch[] = [];
    for (const { path, dir } of this.#inScanOrder(indexed)) {
      signal?.throwIfAborted();
      const file = dir?.files.get(basename(path));
      // Whether it is a symlink now, not when listed: a file swapped for a
      // symlink since must still have its target contained in the repo.
      const live = dir && file ? await this.#lstat(path) : null;
      // Gone since it was listed (the view lasts the whole request): it owns
      // nothing, and is no broken definition to warn about.
      if (!dir || !file || live === null) {
        this.#forget(file ?? { id: key.id, name: key.name }, path);
        continue;
      }
      const generation = file.generation;
      const read = await this.#source.readDefinitionFile(
        path,
        [...dir.segments],
        live.isSymlink,
      );
      if (read && declares(read.definition)) {
        found.push({
          definition: read.definition,
          type: read.type,
          path,
          segments: [...dir.segments],
          primary: dir.root === 0,
        });
        // Its other key changed since it was indexed: catch the maps up, and
        // stat it on the next check.
        if (
          read.definition.id !== file.id || read.definition.name !== file.name
        ) {
          this.#writeBack(
            path,
            file,
            generation,
            read,
            live.isSymlink,
            undefined,
          );
        }
        if (firstOnly) break;
        continue;
      }
      // Rewritten since it was listed: index it under what it declares now,
      // and read it again on the next check. A listing that replaced the
      // entry while this read ran already says what the file declares.
      this.#writeBack(path, file, generation, read, live.isSymlink, undefined);
    }
    return found;
  }

  #inScanOrder(
    paths: ReadonlySet<string> | undefined,
  ): { path: string; dir: IndexedDir | undefined }[] {
    return [...paths ?? []]
      .map((path) => ({ path, dir: this.#dirs.get(dirname(path)) }))
      .sort((a, b) =>
        (a.dir?.root ?? 0) - (b.dir?.root ?? 0) ||
        comparePathsBySegment(a.path, b.path)
      );
  }

  /**
   * I/O errors are raised; any other stat failure (symlink loop, path through a
   * regular file) marks the file BROKEN: it owns nothing and is stat'ed each
   * check, as a scan skips it with a warning
   */
  async #statFile(
    path: string,
    warn: boolean,
  ): Promise<RecordFingerprint | undefined | null | typeof BROKEN> {
    try {
      return await this.#stat(path);
    } catch (error) {
      if (isIoError(error)) throw error;
      if (warn) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.warn`Skipping broken definition file ${path}: ${msg}`;
      }
      return BROKEN;
    }
  }

  /**
   * settle at take time, not compare time, so a change in the next tick cannot
   * hide behind a stat that later looks old; ctime counts too, as a rewrite
   * that resets mtime moves only it
   */
  #settled(
    stat: RecordFingerprint | undefined | null,
    statAt: number,
  ): RecordFingerprint | undefined | null {
    if (!stat) return stat;
    const threshold = statAt - this.#racyWindowMs;
    return stat.mtimeMs <= threshold &&
        (stat.ctimeMs === undefined || stat.ctimeMs <= threshold)
      ? stat
      : undefined;
  }

  #trusted(
    stored: RecordFingerprint | undefined,
    current: RecordFingerprint | undefined,
  ): boolean {
    if (!stored || !current || !fingerprintMatches(stored, current)) {
      return false;
    }
    const threshold = this.#now() - this.#racyWindowMs;
    return current.mtimeMs <= threshold &&
      (current.ctimeMs === undefined || current.ctimeMs <= threshold);
  }

  /**
   * an entry both listings hold as the same object is not unindexed: #reassign
   * keeps the maps in step with a current entry's keys
   */
  #commit(
    path: string,
    dir: IndexedDir,
    carried: ReadonlySet<string>,
  ): void {
    const previous = this.#dirs.get(path);
    if (previous && previous.ticket > dir.ticket) return;
    // A listing that ends after its parent's listing dropped it must not
    // bring back a directory that is gone.
    if (dir.segments.length > 0) {
      const parent = this.#dirs.get(dirname(path));
      if (!parent?.dirs.includes(basename(path))) return;
    }
    if (previous) {
      for (const [name, file] of previous.files) {
        if (dir.files.get(name) !== file) this.#unindex(file, join(path, name));
      }
      for (const name of previous.dirs) {
        if (!dir.dirs.includes(name)) this.#drop(join(path, name));
      }
    }
    // Taken at commit, after the listing's readdir, so a verification that
    // began before it cannot mark a kept file verified.
    const stamp = ++this.#ticket;
    for (const [name, file] of dir.files) {
      if (carried.has(name)) file.carriedAt = stamp;
      else file.verifiedAt = stamp;
      // a no-op for an entry still indexed; one a lookup unindexed comes back
      this.#index(file, join(path, name));
    }
    if (carried.size > 0) this.#lastCarry = stamp;
    this.#dirs.set(path, dir);
  }

  #drop(path: string): void {
    const dir = this.#dirs.get(path);
    if (!dir) return;
    this.#dirs.delete(path);
    for (const [name, file] of dir.files) {
      this.#unindex(file, join(path, name));
    }
    for (const name of dir.dirs) this.#drop(join(path, name));
  }

  #isCurrent(path: string, file: IndexedFile): boolean {
    return this.#dirs.get(dirname(path))?.files.get(basename(path)) === file;
  }

  // isSymlink is the path now, which a lookup knows and the listing may not
  #reassign(
    path: string,
    file: IndexedFile,
    found: FoundDefinition | null | undefined,
    isSymlink: boolean = file.isSymlink,
  ): void {
    this.#unindex(file, path);
    file.generation++;
    file.isSymlink = isSymlink;
    file.id = found?.definition.id;
    file.name = found?.definition.name;
    file.owner = found && !isSymlink ? ownerOf(found) : undefined;
    this.#index(file, path);
  }

  #index(
    file: { id: string | undefined; name: string | undefined },
    path: string,
  ): void {
    if (addPath(this.#pathsById, file.id, path)) this.#definitions++;
    addPath(this.#pathsByName, file.name, path);
  }

  #unindex(
    file: { id: string | undefined; name: string | undefined },
    path: string,
  ): void {
    if (removePath(this.#pathsById, file.id, path)) this.#definitions--;
    removePath(this.#pathsByName, file.name, path);
  }

  // a file a lookup found gone: a file created under its name is read at the
  // next listing, never kept with the gone one's keys
  #forget(
    file: {
      id: string | undefined;
      name: string | undefined;
      fingerprint?: RecordFingerprint | undefined;
    },
    path: string,
  ): void {
    this.#unindex(file, path);
    if ("fingerprint" in file) file.fingerprint = undefined;
  }
}

function addPath(
  paths: Map<string, Set<string>>,
  key: string | undefined,
  path: string,
): boolean {
  if (key === undefined) return false;
  const keyed = paths.get(key);
  if (keyed?.has(path)) return false;
  if (keyed) keyed.add(path);
  else paths.set(key, new Set([path]));
  return true;
}

function removePath(
  paths: Map<string, Set<string>>,
  key: string | undefined,
  path: string,
): boolean {
  if (key === undefined) return false;
  const keyed = paths.get(key);
  if (!keyed?.delete(path)) return false;
  if (keyed.size === 0) paths.delete(key);
  return true;
}

async function inBatches<T>(
  items: readonly T[],
  signal: AbortSignal,
  each: (item: T) => Promise<void>,
  size = MAX_OPEN_FILES,
): Promise<void> {
  for (let i = 0; i < items.length; i += size) {
    signal.throwIfAborted();
    await Promise.all(items.slice(i, i + size).map(each));
  }
}

/**
 * a file swamp saved under the name it declares: a save of another definition
 * creates another file, so a save changes only its id under this file name
 */
function isNameDerived(fileName: string, file: IndexedFile): boolean {
  return !file.isSymlink && file.id !== undefined &&
    file.fingerprint !== undefined && file.name !== undefined &&
    isFilenameSafeDefinitionName(file.name) && fileName === `${file.name}.yaml`;
}

function ownerOf({ definition, type }: FoundDefinition): DefinitionOwner {
  const { id, name, tags } = definition;
  return { definition: { id, name, tags: { ...tags } }, type };
}

// a ctime or an inode moves when a same-size rewrite sets the mtime back
function revealsRewrites(stat: RecordFingerprint | undefined): boolean {
  return stat?.ctimeMs !== undefined || stat?.ino !== undefined;
}

// copied so a request that changes its owner cannot reach the next request
function copyOf({ definition, type }: DefinitionOwner): DefinitionOwner {
  const { id, name, tags } = definition;
  return { definition: { id, name, tags: { ...tags } }, type };
}

async function lstatDefinitionFile(
  path: string,
): Promise<LiveDefinitionFile | null> {
  try {
    const info = await Deno.lstat(path);
    return {
      isSymlink: info.isSymlink,
      fingerprint: fingerprintOf(info),
    };
  } catch (error) {
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.NotADirectory
    ) {
      return null;
    }
    throw error;
  }
}
