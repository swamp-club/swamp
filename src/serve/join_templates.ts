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

import { statfs } from "node:fs/promises";
import { join } from "@std/path";
import { walk } from "@std/fs";
import { TranscriptRecorder } from "../domain/datastore_v3/access_transcript.ts";
import {
  type JoinArtifactManifest,
  JoinTemplate,
} from "../infrastructure/datastore_v3/join_template_build.ts";
import type { JoinSnapshotPart } from "../infrastructure/datastore_v3/join_snapshot.ts";
import {
  READER_FEATURES,
  ServeDatastoreClient,
} from "../infrastructure/datastore_v3/serve_datastore_client.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import {
  currentProcessRuntime,
  ProcessRuntime,
} from "../infrastructure/runtime/process_runtime.ts";
import { withSpan } from "../infrastructure/tracing/tracer.ts";
import type { HttpCaller } from "./http_caller_auth.ts";
import type {
  HeldJoinPart,
  JoinSnapshotRequest,
  JoinSnapshotSource,
} from "./join_snapshot_source.ts";
import {
  type TemplateVersion,
  TemplateVersions,
} from "./join_template_versions.ts";
import {
  type DatastoreReadRecorder,
  recordingReads,
} from "./read_transcript.ts";

const logger = getSwampLogger(["serve", "join-templates"]);

/** under serve's .swamp; never synced, never a datastore subdirectory */
export const JOIN_TEMPLATES_DIR = "_join_templates";

/** env: the disk join templates may use, in bytes; 0 builds none */
export const JOIN_TEMPLATES_BYTES_ENV = "SWAMP_SERVE_JOIN_TEMPLATES_BYTES";

/** the least a store's templates are given, however small the store */
export const DEFAULT_JOIN_TEMPLATES_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * a template is a checkout copy plus its artifact, and a refresh holds a second
 * artifact beside the old one, so it takes more than the store's size
 */
const TEMPLATE_STORE_RATIO = 2.75;

/** templates leave the disk this much free, a tenth of it at most this */
const MIN_FREE_BYTES = 5 * 1024 * 1024 * 1024;
const MAX_RESERVE_BYTES = 20 * 1024 * 1024 * 1024;

/** a refused size is tried again once the budget grows past it by this */
const BUDGET_RETRY_GROWTH = 1.1;

export const JOIN_TEMPLATES_MAX = 4;

export const JOIN_TEMPLATE_REFRESH_MS = 60_000;

/** a template no join used for this long is dropped at the next fold */
export const JOIN_TEMPLATE_KEEP_MS = 24 * 60 * 60 * 1000;

/** builds asked for and waiting; one more is refused until one starts */
const MAX_QUEUED_BUILDS = 8;

/** an artifact this many commits behind its template is written again */
const ARTIFACT_STALE_COMMITS = 200;

/**
 * off unless set: a build loads the leader's commits, so a serve builds
 * templates only when its operator gives them a budget
 */
export function joinTemplatesBytes(): number {
  const raw = Deno.env.get(JOIN_TEMPLATES_BYTES_ENV);
  if (raw === undefined || raw.trim() === "") return 0;
  const bytes = Number(raw);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    logger
      .warn`${JOIN_TEMPLATES_BYTES_ENV} must be a whole number of bytes; join templates stay off`;
    return 0;
  }
  return bytes;
}

export interface DiskSpace {
  readonly free: number;
  readonly total: number;
}

/** the volume holding `path`; undefined where it cannot be read */
export async function diskSpaceOf(
  path: string,
): Promise<DiskSpace | undefined> {
  try {
    const space = await statfs(path);
    return {
      free: Number(space.bavail) * Number(space.bsize),
      total: Number(space.blocks) * Number(space.bsize),
    };
  } catch (error) {
    logger.debug`The disk's free space could not be read: ${error}`;
    return undefined;
  }
}

/** a SQLite file and its write-ahead log */
export async function databaseBytes(path: string): Promise<number> {
  let bytes = 0;
  for (const file of [path, `${path}-wal`]) {
    try {
      bytes += (await Deno.lstat(file)).size;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return bytes;
}

export interface JoinTemplatesOptions {
  /** where templates and artifacts live; the node that builds clears it */
  readonly root: string;
  readonly namespace: string;
  /** names the copy; never dialled */
  readonly serverUrl: string;
  /** set by the env; 0 builds none; unset follows the store */
  readonly diskBytes?: number;
  /** serve's store on disk, which the default budget follows */
  readonly storeBytes?: () => Promise<number>;
  /** the volume the templates live on; undefined when it cannot be read */
  readonly diskSpace?: () => Promise<DiskSpace | undefined>;
  readonly maxTemplates?: number;
  readonly refreshMs?: number;
  /** builds run only while this node may answer joins */
  readonly builds: () => boolean;
  /** answers a datastore request as `caller`, its read filter recorded */
  readonly answerAs: (
    req: Request,
    caller: HttpCaller,
    recorder: DatastoreReadRecorder,
  ) => Promise<Response>;
  readonly compactionPoint: () => Promise<number>;
  /** the log serve keeps now; a template of another log is never offered */
  readonly logId?: () => string | undefined;
  readonly now?: () => number;
  /** a test's seam: runs between a refresh's artifact and its publish */
  readonly afterArtifact?: () => Promise<void>;
  /** commits a template follows before its artifact is written again */
  readonly artifactStaleCommits?: number;
}

interface Template {
  readonly id: string;
  readonly caller: HttpCaller;
  readonly runtime: ProcessRuntime;
  readonly template: JoinTemplate;
  readonly recorder: TranscriptRecorder;
  lastUsed: number;
  bytes: number;
}

/**
 * ready-built member checkouts, one per distinct answer to the read filter,
 * so a new member installs one instead of loading serve's base; every reader
 * works on one immutable version of a template, never on the template itself
 */
export class JoinTemplates implements JoinSnapshotSource {
  readonly #options: JoinTemplatesOptions;
  /** serve's own: a build's requests are answered in it, never the template's */
  readonly #serveRuntime: ProcessRuntime;
  readonly #templates = new Map<string, Template>();
  readonly #versions: TemplateVersions;
  readonly #queue = new Map<string, HttpCaller>();
  readonly #stopping = new AbortController();
  /**
   * a build came out over budget: none is tried again at its point until the
   * budget grows past what it needed
   */
  #overBudget: { readonly point: number; readonly needed: number } | undefined;
  #wake: (() => void) | undefined;
  #loop: Promise<void> | undefined;
  #next = 0;
  #built = 0;
  #requested = 0;
  #exported = 0;

  constructor(options: JoinTemplatesOptions) {
    this.#options = options;
    this.#serveRuntime = currentProcessRuntime();
    this.#versions = new TemplateVersions(
      (version) => Deno.remove(version.dir, { recursive: true }),
      () => this.#now(),
    );
  }

  get size(): number {
    return this.#templates.size;
  }

  /** current versions whose template is gone, which nothing would retire */
  get orphanedVersions(): number {
    return this.#versions.currentTemplateIds()
      .filter((id) => !this.#templates.has(id)).length;
  }

  /** builds asked for and queued */
  get requested(): number {
    return this.#requested;
  }

  /** builds that ran to the end, kept or not */
  get built(): number {
    return this.#built;
  }

  get artifactsWritten(): number {
    return this.#exported;
  }

  get enabled(): boolean {
    return this.#options.diskBytes !== 0;
  }

  async start(): Promise<void> {
    if (!this.enabled || this.#loop !== undefined) return;
    // a node that does not build never clears what the building node keeps
    if (this.#options.builds()) {
      await Deno.remove(this.#options.root, { recursive: true }).catch(
        () => {},
      );
    }
    await Deno.mkdir(this.#options.root, { recursive: true });
    this.#loop = this.#run();
  }

  async stop(): Promise<void> {
    this.#stopping.abort();
    this.#wake?.();
    await this.#loop;
    for (const template of [...this.#templates.values()]) {
      await this.#discard(template);
    }
    await this.#versions.drained();
  }

  async manifestFor(
    request: JoinSnapshotRequest,
  ): Promise<JoinArtifactManifest | undefined> {
    if (!this.enabled) return undefined;
    const version = await this.#versions.match(request);
    if (version !== undefined) {
      const template = this.#templates.get(version.templateId);
      if (this.#ofAnotherLog(version.manifest)) {
        if (template !== undefined) await this.#discard(template);
        this.askFor(request.caller);
        return undefined;
      }
      if (template !== undefined) template.lastUsed = this.#now();
      return version.manifest;
    }
    const refused = this.#overBudget;
    if (
      refused === undefined || refused.point !== request.compactionPoint ||
      (await this.#budget()).bytes >= refused.needed * BUDGET_RETRY_GROWTH
    ) {
      this.askFor(request.caller);
    }
    return undefined;
  }

  holdPart(
    request: JoinSnapshotRequest,
    artifact: string,
    part: JoinSnapshotPart,
  ): Promise<HeldJoinPart | undefined> {
    if (!this.enabled) return Promise.resolve(undefined);
    return this.#versions.hold(request, artifact, part).then((held) => {
      if (held === undefined || !this.#logMoved(artifact)) return held;
      held.release();
      return undefined;
    });
  }

  /** queues a build as `caller`; one already queued for it is kept */
  askFor(caller: HttpCaller): void {
    if (!this.enabled || !this.#options.builds()) return;
    if (this.#queue.has(caller.principal)) return;
    if (this.#queue.size >= MAX_QUEUED_BUILDS) return;
    this.#requested++;
    this.#queue.set(caller.principal, caller);
    this.#wake?.();
  }

  async #run(): Promise<void> {
    const signal = this.#stopping.signal;
    while (!signal.aborted) {
      try {
        const queued = this.#queue.entries().next();
        if (!queued.done && this.#options.builds()) {
          const [key, caller] = queued.value;
          this.#queue.delete(key);
          await this.#build(caller, signal);
        } else if (this.#options.builds()) {
          await this.#refreshAll(signal);
        }
      } catch (error) {
        if (signal.aborted) break;
        logger.warn`A join template could not be built or refreshed: ${error}`;
      }
      if (this.#queue.size > 0 && this.#options.builds()) continue;
      await this.#sleep(this.#options.refreshMs ?? JOIN_TEMPLATE_REFRESH_MS);
    }
  }

  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.#wake = done;
      if (this.#stopping.signal.aborted) done();
    });
  }

  #fetchAs(
    caller: HttpCaller,
    reads: DatastoreReadRecorder,
  ): (input: Request | URL | string, init?: RequestInit) => Promise<Response> {
    return (input, init) =>
      this.#serveRuntime.run(() =>
        this.#options.answerAs(new Request(input, init), caller, reads)
      );
  }

  async #build(caller: HttpCaller, signal: AbortSignal): Promise<void> {
    await withSpan("swamp.serve.join_templates.build", {}, async (span) => {
      const id = `t${this.#next++}-${crypto.randomUUID().slice(0, 8)}`;
      const runtime = new ProcessRuntime(`join-template-${id}`);
      const recorder = new TranscriptRecorder(READER_FEATURES);
      const fetch = this.#fetchAs(caller, recordingReads(recorder));
      const checkout = join(this.#options.root, id);
      const started = performance.now();
      const point = await this.#options.compactionPoint();
      // measured before the build, whose own bytes the free space then lacks
      const budget = await this.#budget();
      let template: JoinTemplate | undefined;
      let version: TemplateVersion | undefined;
      try {
        const opened = await runtime.run(() =>
          JoinTemplate.open({
            repoDir: checkout,
            serverUrl: this.#options.serverUrl,
            namespace: this.#options.namespace,
            client: () =>
              new ServeDatastoreClient({
                baseUrl: this.#options.serverUrl,
                namespace: this.#options.namespace,
                fetch,
              }),
          })
        );
        template = opened;
        await runtime.run(() => opened.catchUp(signal));
        version = await this.#writeVersion(
          id,
          runtime,
          opened,
          recorder,
          signal,
        );
        const entry: Template = {
          id,
          caller,
          runtime,
          template: opened,
          recorder,
          lastUsed: this.#now(),
          bytes: await sizeOf(checkout) + await sizeOf(version.dir),
        };
        this.#built++;
        span.setAttributes({
          "swamp.serve.join_templates.build_ms": Math.round(
            performance.now() - started,
          ),
          "swamp.serve.join_templates.questions": version.transcript.size,
          "swamp.serve.join_templates.bytes": entry.bytes,
        });
        span.setAttributes({
          "swamp.serve.join_templates.budget": budget.bytes,
        });
        if (entry.bytes > budget.bytes) {
          logger
            .warn`A join template needs ${entry.bytes} bytes, more than the ${budget.bytes} join templates may use (${budget.how}); new members load serve's base. Set ${JOIN_TEMPLATES_BYTES_ENV} to allow more.`;
          this.#overBudget = { point, needed: entry.bytes };
          await runtime.run(() => opened.close()).catch(() => {});
          await Deno.remove(checkout, { recursive: true }).catch(() => {});
          await Deno.remove(version.dir, { recursive: true }).catch(() => {});
          return;
        }
        this.#overBudget = undefined;
        this.#templates.set(id, entry);
        this.#versions.publish(version);
        await this.#evict(budget.bytes);
      } catch (error) {
        const opened = template;
        if (opened !== undefined) {
          await runtime.run(() => opened.close()).catch(() => {});
        }
        await Deno.remove(checkout, { recursive: true }).catch(() => {});
        if (version !== undefined) {
          await Deno.remove(version.dir, { recursive: true }).catch(() => {});
        }
        throw error;
      }
    });
  }

  /**
   * a new version: the artifact as the template stands, with the transcript
   * of every question asked up to then, which covers all it holds
   */
  async #writeVersion(
    templateId: string,
    runtime: ProcessRuntime,
    template: JoinTemplate,
    recorder: TranscriptRecorder,
    signal: AbortSignal,
  ): Promise<TemplateVersion> {
    const transcript = recorder.finish();
    const droppedPartial = recorder.droppedPartial;
    const id = crypto.randomUUID();
    const dir = join(this.#options.root, "artifacts", id);
    try {
      const manifest = await runtime.run(() =>
        template.writeArtifact(dir, signal)
      );
      this.#exported++;
      return { id, templateId, transcript, manifest, dir, droppedPartial };
    } catch (error) {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
      throw error;
    }
  }

  async #refreshAll(signal: AbortSignal): Promise<void> {
    const point = await this.#options.compactionPoint();
    for (const entry of [...this.#templates.values()]) {
      if (signal.aborted) return;
      const current = this.#versions.currentOf(entry.id);
      if (current === undefined) continue;
      if (
        current.manifest.position.basePoint !== point &&
        entry.recorder.droppedPartial
      ) {
        await this.#discard(entry);
        if (this.#now() - entry.lastUsed < JOIN_TEMPLATE_KEEP_MS) {
          this.askFor(entry.caller);
        }
        continue;
      }
      try {
        await this.#refresh(entry, current, point, signal);
      } catch (error) {
        if (signal.aborted) return;
        // an answer that changed mid-life cannot stand for any caller
        logger.debug`A join template was dropped: ${error}`;
        await this.#discard(entry);
      }
    }
    await this.#evict((await this.#budget()).bytes);
  }

  async #refresh(
    entry: Template,
    current: TemplateVersion,
    point: number,
    signal: AbortSignal,
  ): Promise<void> {
    const before = current.manifest.position.feedCursor;
    await entry.runtime.run(() => entry.template.catchUp(signal));
    const moved = await entry.runtime.run(() => entry.template.feedCursor()) -
      before;
    // an artifact serve folded past is written again whatever moved
    if (
      moved < (this.#options.artifactStaleCommits ?? ARTIFACT_STALE_COMMITS) &&
      before >= point
    ) {
      return;
    }
    const version = await this.#writeVersion(
      entry.id,
      entry.runtime,
      entry.template,
      entry.recorder,
      signal,
    );
    await this.#options.afterArtifact?.();
    // discarded while it was written: nothing would ever retire it
    if (this.#templates.get(entry.id) !== entry) {
      await Deno.remove(version.dir, { recursive: true }).catch(() => {});
      return;
    }
    this.#versions.publish(version);
    entry.bytes = await sizeOf(join(this.#options.root, entry.id)) +
      await sizeOf(version.dir);
  }

  /** what templates may hold now, and what set it */
  async #budget(): Promise<{ bytes: number; how: string }> {
    const set = this.#options.diskBytes;
    let bytes: number;
    let how: string;
    if (set !== undefined) {
      bytes = set;
      how = `set by ${JOIN_TEMPLATES_BYTES_ENV}`;
    } else {
      const store = await this.#options.storeBytes?.() ?? 0;
      const max = this.#options.maxTemplates ?? JOIN_TEMPLATES_MAX;
      bytes = Math.max(
        DEFAULT_JOIN_TEMPLATES_BYTES,
        Math.ceil(max * TEMPLATE_STORE_RATIO * store),
      );
      how = `room for ${max} templates of a ${store}-byte store`;
    }
    const space = await this.#options.diskSpace?.();
    if (space !== undefined) {
      const reserve = Math.max(
        MIN_FREE_BYTES,
        Math.min(space.total * 0.1, MAX_RESERVE_BYTES),
      );
      // the templates' own bytes are theirs, so filling the disk never shrinks it
      const cap = space.free + this.#heldBytes() - reserve;
      if (cap < bytes) {
        bytes = Math.max(0, Math.floor(cap));
        how = `capped by the disk's free space`;
      }
    }
    return { bytes, how };
  }

  #heldBytes(): number {
    let bytes = this.#versions.retiredHeldBytes();
    for (const template of this.#templates.values()) bytes += template.bytes;
    return bytes;
  }

  async #evict(budget: number): Promise<void> {
    const max = this.#options.maxTemplates ?? JOIN_TEMPLATES_MAX;
    const total = () =>
      [...this.#templates.values()].reduce((sum, t) => sum + t.bytes, 0);
    while (
      this.#templates.size > max ||
      // a download's hold on a retired version is passing: it never empties the cache
      (this.#templates.size > 1 &&
        total() > budget - this.#versions.retiredHeldBytes()) ||
      (this.#templates.size === 1 && total() > budget)
    ) {
      const oldest = [...this.#templates.values()].sort((a, b) =>
        a.lastUsed - b.lastUsed
      )[0];
      await this.#discard(oldest);
    }
  }

  /** its versions retire, and go once no download holds them */
  async #discard(entry: Template): Promise<void> {
    this.#templates.delete(entry.id);
    this.#versions.remove(entry.id);
    await entry.runtime.run(() => entry.template.close()).catch(() => {});
    await Deno.remove(join(this.#options.root, entry.id), { recursive: true })
      .catch(() => {});
  }

  #ofAnotherLog(manifest: JoinArtifactManifest): boolean {
    const current = this.#options.logId?.();
    const built = manifest.position.logId;
    return current !== undefined && built !== undefined && built !== current;
  }

  /** a part of a version built from a log serve no longer keeps */
  #logMoved(artifact: string): boolean {
    for (const template of this.#templates.values()) {
      const version = this.#versions.currentOf(template.id);
      if (version?.manifest.artifact === artifact) {
        return this.#ofAnotherLog(version.manifest);
      }
    }
    return false;
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }
}

async function sizeOf(dir: string): Promise<number> {
  let bytes = 0;
  for await (const entry of walk(dir, { includeDirs: false })) {
    try {
      bytes += (await Deno.lstat(entry.path)).size;
    } catch {
      // gone meanwhile
    }
  }
  return bytes;
}
