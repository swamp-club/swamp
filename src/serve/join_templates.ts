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
import { walk } from "@std/fs";
import {
  type AccessTranscript,
  TranscriptRecorder,
} from "../domain/datastore_v3/access_transcript.ts";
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
  JoinSnapshotRequest,
  JoinSnapshotSource,
} from "./join_snapshot_source.ts";
import {
  type DatastoreReadRecorder,
  recordingReads,
} from "./read_transcript.ts";

const logger = getSwampLogger(["serve", "join-templates"]);

/** under serve's .swamp; never synced, never a datastore subdirectory */
export const JOIN_TEMPLATES_DIR = "_join_templates";

/** env: the disk join templates may use, in bytes; 0 builds none */
export const JOIN_TEMPLATES_BYTES_ENV = "SWAMP_SERVE_JOIN_TEMPLATES_BYTES";

/** small serve disks keep room */
export const DEFAULT_JOIN_TEMPLATES_BYTES = 2 * 1024 * 1024 * 1024;

export const JOIN_TEMPLATES_MAX = 4;

export const JOIN_TEMPLATE_REFRESH_MS = 60_000;

/** a template no join used for this long is dropped at the next fold */
export const JOIN_TEMPLATE_KEEP_MS = 24 * 60 * 60 * 1000;

/** builds asked for and waiting; one more is refused until one starts */
const MAX_QUEUED_BUILDS = 8;

/** an artifact this many commits behind its template is written again */
const ARTIFACT_STALE_COMMITS = 200;

/**
 * a manifest's parts reuse its replay for this long; a grant change is never
 * served from it, a changed definition only until its template's next refresh
 */
const MATCH_CACHE_MS = 30_000;

export function joinTemplatesBytes(): number {
  const raw = Deno.env.get(JOIN_TEMPLATES_BYTES_ENV);
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_JOIN_TEMPLATES_BYTES;
  }
  const bytes = Number(raw);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    logger
      .warn`${JOIN_TEMPLATES_BYTES_ENV} must be a whole number of bytes; using ${DEFAULT_JOIN_TEMPLATES_BYTES}`;
    return DEFAULT_JOIN_TEMPLATES_BYTES;
  }
  return bytes;
}

export interface JoinTemplatesOptions {
  /** where templates and artifacts live; the node that builds clears it */
  readonly root: string;
  readonly namespace: string;
  /** names the copy; never dialled */
  readonly serverUrl: string;
  readonly diskBytes: number;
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
  readonly now?: () => number;
}

interface Artifact {
  readonly manifest: JoinArtifactManifest;
  readonly dir: string;
}

interface Template {
  readonly id: string;
  readonly caller: HttpCaller;
  readonly runtime: ProcessRuntime;
  readonly template: JoinTemplate;
  readonly recorder: TranscriptRecorder;
  transcript: AccessTranscript;
  artifact: Artifact;
  /** artifacts still kept for a download that began before a newer one */
  readonly older: Artifact[];
  lastUsed: number;
  bytes: number;
}

/**
 * ready-built member checkouts, one per distinct answer to the read filter,
 * so a new member installs one instead of loading serve's base
 */
export class JoinTemplates implements JoinSnapshotSource {
  readonly #options: JoinTemplatesOptions;
  /** serve's own: a build's requests are answered in it, never the template's */
  readonly #serveRuntime: ProcessRuntime;
  readonly #templates = new Map<string, Template>();
  readonly #queue = new Map<string, HttpCaller>();
  readonly #matches = new Map<string, { id: string; until: number }>();
  readonly #stopping = new AbortController();
  /** a build came out over budget at this point; none is tried again before it moves */
  #overBudgetAt: number | undefined;
  #wake: (() => void) | undefined;
  #loop: Promise<void> | undefined;
  #next = 0;
  #built = 0;
  #exported = 0;

  constructor(options: JoinTemplatesOptions) {
    this.#options = options;
    this.#serveRuntime = currentProcessRuntime();
  }

  get size(): number {
    return this.#templates.size;
  }

  /** builds that ran to the end, kept or not */
  get built(): number {
    return this.#built;
  }

  get artifactsWritten(): number {
    return this.#exported;
  }

  get enabled(): boolean {
    return this.#options.diskBytes > 0;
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
    for (const template of this.#templates.values()) {
      await template.runtime.run(() => template.template.close()).catch(
        () => {},
      );
    }
    this.#templates.clear();
  }

  async manifestFor(
    request: JoinSnapshotRequest,
  ): Promise<JoinArtifactManifest | undefined> {
    if (!this.enabled) return undefined;
    const template = await this.#matching(request);
    if (template !== undefined) {
      template.lastUsed = this.#now();
      return template.artifact.manifest;
    }
    if (this.#overBudgetAt !== request.compactionPoint) {
      this.askFor(request.caller);
    }
    return undefined;
  }

  async partFor(
    request: JoinSnapshotRequest,
    artifact: string,
    part: JoinSnapshotPart,
  ): Promise<string | undefined> {
    if (!this.enabled) return undefined;
    const template = await this.#matching(request);
    if (template === undefined) return undefined;
    const held = [template.artifact, ...template.older].find((candidate) =>
      candidate.manifest.artifact === artifact
    );
    return held === undefined ? undefined : join(held.dir, `${part}.gz`);
  }

  /** the first template whose recorded answers this caller gives now */
  async #matching(
    request: JoinSnapshotRequest,
  ): Promise<Template | undefined> {
    const key = request.accessKey === undefined ? undefined : [
      request.caller.principal,
      request.accessKey,
      request.compactionPoint,
      [...request.features].sort().join(","),
    ].join("\0");
    const now = this.#now();
    if (key !== undefined) {
      const cached = this.#matches.get(key);
      const template = cached === undefined
        ? undefined
        : this.#templates.get(cached.id);
      if (
        cached !== undefined && cached.until > now && template !== undefined
      ) {
        return template;
      }
      this.#matches.delete(key);
    }
    for (const template of this.#templates.values()) {
      if (!this.#stillValid(template, request.compactionPoint)) continue;
      if (
        await template.transcript.replay(request.answerer, request.features)
      ) {
        if (key !== undefined) {
          this.#matches.set(key, {
            id: template.id,
            until: now + MATCH_CACHE_MS,
          });
        }
        return template;
      }
    }
    return undefined;
  }

  /**
   * a member reads on from the artifact's cursor, so serve must still hold it;
   * across a fold, a template equals a fresh join only if its feed never
   * dropped a commit some of whose ops the caller may read
   */
  #stillValid(template: Template, point: number): boolean {
    const position = template.artifact.manifest.position;
    return position.feedCursor >= point &&
      (position.basePoint === point || !template.recorder.droppedPartial);
  }

  #canRefresh(template: Template, point: number): boolean {
    return template.artifact.manifest.position.basePoint === point ||
      !template.recorder.droppedPartial;
  }

  /** queues a build as `caller`; one already queued for it is kept */
  askFor(caller: HttpCaller): void {
    if (!this.enabled || !this.#options.builds()) return;
    if (this.#queue.has(caller.principal)) return;
    if (this.#queue.size >= MAX_QUEUED_BUILDS) return;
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
      const repoDir = join(this.#options.root, id);
      const started = performance.now();
      const point = await this.#options.compactionPoint();
      let template: JoinTemplate | undefined;
      try {
        const opened = await runtime.run(() =>
          JoinTemplate.open({
            repoDir: join(repoDir, "checkout"),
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
        const artifact = await this.#writeArtifact(
          runtime,
          opened,
          repoDir,
          signal,
        );
        const entry: Template = {
          id,
          caller,
          runtime,
          template: opened,
          recorder,
          transcript: recorder.finish(),
          artifact,
          older: [],
          lastUsed: this.#now(),
          bytes: await sizeOf(repoDir),
        };
        span.setAttributes({
          "swamp.serve.join_templates.build_ms": Math.round(
            performance.now() - started,
          ),
          "swamp.serve.join_templates.questions": entry.transcript.size,
          "swamp.serve.join_templates.bytes": entry.bytes,
        });
        this.#built++;
        if (entry.bytes > this.#options.diskBytes) {
          logger
            .warn`A join template needs ${entry.bytes} bytes, more than ${JOIN_TEMPLATES_BYTES_ENV} allows (${this.#options.diskBytes}); members load serve's base until serve folds again`;
          this.#overBudgetAt = point;
          await this.#discard(entry);
          return;
        }
        this.#overBudgetAt = undefined;
        this.#templates.set(id, entry);
        await this.#evict();
      } catch (error) {
        const opened = template;
        if (opened !== undefined) {
          await runtime.run(() => opened.close()).catch(() => {});
        }
        await Deno.remove(repoDir, { recursive: true }).catch(() => {});
        throw error;
      }
    });
  }

  async #writeArtifact(
    runtime: ProcessRuntime,
    template: JoinTemplate,
    repoDir: string,
    signal: AbortSignal,
  ): Promise<Artifact> {
    const dir = join(repoDir, `artifact-${crypto.randomUUID().slice(0, 8)}`);
    try {
      const manifest = await runtime.run(() =>
        template.writeArtifact(dir, signal)
      );
      this.#exported++;
      return { manifest, dir };
    } catch (error) {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
      throw error;
    }
  }

  async #refreshAll(signal: AbortSignal): Promise<void> {
    const point = await this.#options.compactionPoint();
    for (const entry of [...this.#templates.values()]) {
      if (signal.aborted) return;
      if (!this.#canRefresh(entry, point)) {
        await this.#discard(entry);
        if (this.#now() - entry.lastUsed < JOIN_TEMPLATE_KEEP_MS) {
          this.askFor(entry.caller);
        }
        continue;
      }
      try {
        await this.#refresh(entry, point, signal);
      } catch (error) {
        if (signal.aborted) return;
        // an answer that changed mid-life cannot stand for any caller
        logger.debug`A join template was dropped: ${error}`;
        await this.#discard(entry);
      }
    }
    await this.#evict();
  }

  async #refresh(
    entry: Template,
    point: number,
    signal: AbortSignal,
  ): Promise<void> {
    const before = entry.artifact.manifest.position.feedCursor;
    await entry.runtime.run(() => entry.template.catchUp(signal));
    entry.transcript = entry.recorder.finish();
    const moved = await entry.runtime.run(() => entry.template.feedCursor()) -
      before;
    // an artifact serve folded past is written again whatever moved
    if (moved < ARTIFACT_STALE_COMMITS && before >= point) return;
    const artifact = await this.#writeArtifact(
      entry.runtime,
      entry.template,
      join(this.#options.root, entry.id),
      signal,
    );
    // the one before stays for downloads under way; any older is dropped
    for (const old of entry.older.splice(0)) {
      await Deno.remove(old.dir, { recursive: true }).catch(() => {});
    }
    entry.older.push(entry.artifact);
    entry.artifact = artifact;
    entry.bytes = await sizeOf(join(this.#options.root, entry.id));
    this.#matches.clear();
  }

  async #evict(): Promise<void> {
    const max = this.#options.maxTemplates ?? JOIN_TEMPLATES_MAX;
    const total = () =>
      [...this.#templates.values()].reduce((sum, t) => sum + t.bytes, 0);
    while (
      this.#templates.size > max ||
      (this.#templates.size > 0 && total() > this.#options.diskBytes)
    ) {
      const oldest = [...this.#templates.values()].sort((a, b) =>
        a.lastUsed - b.lastUsed
      )[0];
      await this.#discard(oldest);
    }
  }

  async #discard(entry: Template): Promise<void> {
    this.#templates.delete(entry.id);
    this.#matches.clear();
    await entry.runtime.run(() => entry.template.close()).catch(() => {});
    await Deno.remove(join(this.#options.root, entry.id), { recursive: true })
      .catch(() => {});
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
