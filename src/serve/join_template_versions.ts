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
import type { AccessTranscript } from "../domain/datastore_v3/access_transcript.ts";
import type { JoinSnapshotPart } from "../infrastructure/datastore_v3/join_snapshot.ts";
import type { JoinArtifactManifest } from "../infrastructure/datastore_v3/join_template_build.ts";
import type {
  HeldJoinPart,
  JoinSnapshotRequest,
} from "./join_snapshot_source.ts";

/**
 * one artifact with the transcript that judged what it holds; never changed,
 * so a caller matched against its transcript is served exactly its files
 */
export interface TemplateVersion {
  readonly id: string;
  readonly templateId: string;
  readonly transcript: AccessTranscript;
  readonly manifest: JoinArtifactManifest;
  readonly dir: string;
  readonly droppedPartial: boolean;
}

interface Kept {
  readonly version: TemplateVersion;
  holds: number;
  retired: boolean;
}

/**
 * a manifest's parts reuse its replay for this long; a change of resolver
 * answers within it serves a version built under answers true at build time
 */
const MATCH_CACHE_MS = 30_000;

/**
 * a version is valid while serve still holds its artifact's cursor, and across
 * a fold only if its feed never dropped a commit some of whose ops the caller
 * may read
 */
export function versionValid(version: TemplateVersion, point: number): boolean {
  const position = version.manifest.position;
  return position.feedCursor >= point &&
    (position.basePoint === point || !version.droppedPartial);
}

/**
 * each template's current version, and every retired one a download still
 * reads; a retired version's files go once nothing holds them
 */
export class TemplateVersions {
  readonly #current = new Map<string, Kept>();
  readonly #kept = new Map<string, Kept>();
  readonly #matches = new Map<string, { version: string; until: number }>();
  readonly #drop: (version: TemplateVersion) => Promise<void>;
  readonly #dropping = new Set<Promise<void>>();
  readonly #now: () => number;

  constructor(
    drop: (version: TemplateVersion) => Promise<void>,
    now: () => number = Date.now,
  ) {
    this.#drop = drop;
    this.#now = now;
  }

  /** a version still kept, current or retired, by its artifact */
  keptOf(artifact: string): TemplateVersion | undefined {
    for (const kept of this.#kept.values()) {
      if (kept.version.manifest.artifact === artifact) return kept.version;
    }
    return undefined;
  }

  currentTemplateIds(): string[] {
    return [...this.#current.keys()];
  }

  currentOf(templateId: string): TemplateVersion | undefined {
    return this.#current.get(templateId)?.version;
  }

  /** makes `version` its template's current one; the one before retires */
  publish(version: TemplateVersion): void {
    const kept: Kept = { version, holds: 0, retired: false };
    this.#kept.set(version.id, kept);
    const before = this.#current.get(version.templateId);
    this.#current.set(version.templateId, kept);
    if (before !== undefined) this.#retire(before);
  }

  /** the template is gone: its current version retires */
  remove(templateId: string): void {
    const before = this.#current.get(templateId);
    this.#current.delete(templateId);
    if (before !== undefined) this.#retire(before);
  }

  /** the first current version whose recorded answers this caller gives now */
  async match(
    request: JoinSnapshotRequest,
  ): Promise<TemplateVersion | undefined> {
    const key = this.#cacheKey(request);
    const cached = key === undefined ? undefined : this.#cached(key);
    if (cached !== undefined && !cached.retired) return cached.version;
    for (const kept of [...this.#current.values()]) {
      const version = kept.version;
      if (!versionValid(version, request.compactionPoint)) continue;
      if (await version.transcript.replay(request.answerer, request.features)) {
        if (key !== undefined) {
          this.#matches.set(key, {
            version: version.id,
            until: this.#now() + MATCH_CACHE_MS,
          });
        }
        return version;
      }
    }
    return undefined;
  }

  /**
   * a part of exactly the named version, held until released; undefined when
   * that version is gone or this caller no longer answers as it was built
   */
  async hold(
    request: JoinSnapshotRequest,
    artifact: string,
    part: JoinSnapshotPart,
  ): Promise<HeldJoinPart | undefined> {
    const kept = [...this.#kept.values()].find((candidate) =>
      candidate.version.manifest.artifact === artifact
    );
    if (kept === undefined) return undefined;
    // held before any await, so a retire meanwhile cannot drop its files
    kept.holds++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      kept.holds--;
      if (kept.retired && kept.holds === 0) this.#dropNow(kept);
    };
    try {
      const key = this.#cacheKey(request);
      const cached = key === undefined ? undefined : this.#cached(key);
      const valid = cached?.version.id === kept.version.id ||
        (versionValid(kept.version, request.compactionPoint) &&
          await kept.version.transcript.replay(
            request.answerer,
            request.features,
          ));
      if (!valid || !this.#kept.has(kept.version.id)) {
        release();
        return undefined;
      }
      return { path: join(kept.version.dir, `${part}.gz`), release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** bytes of retired versions a download still reads */
  retiredHeldBytes(): number {
    let bytes = 0;
    for (const kept of this.#kept.values()) {
      if (!kept.retired || kept.holds === 0) continue;
      for (const part of Object.values(kept.version.manifest.parts)) {
        bytes += part.size;
      }
    }
    return bytes;
  }

  /** every drop this started, for a stop to await */
  async drained(): Promise<void> {
    while (this.#dropping.size > 0) await Promise.all([...this.#dropping]);
  }

  #retire(kept: Kept): void {
    kept.retired = true;
    for (const [key, entry] of this.#matches) {
      if (entry.version === kept.version.id) this.#matches.delete(key);
    }
    if (kept.holds === 0) this.#dropNow(kept);
  }

  #dropNow(kept: Kept): void {
    if (!this.#kept.delete(kept.version.id)) return;
    const dropping = this.#drop(kept.version).catch(() => {}).finally(() =>
      this.#dropping.delete(dropping)
    );
    this.#dropping.add(dropping);
  }

  #cached(key: string): Kept | undefined {
    const entry = this.#matches.get(key);
    if (entry === undefined) return undefined;
    if (entry.until <= this.#now()) {
      this.#matches.delete(key);
      return undefined;
    }
    return this.#kept.get(entry.version);
  }

  #cacheKey(request: JoinSnapshotRequest): string | undefined {
    return request.accessKey === undefined ? undefined : [
      request.caller.principal,
      request.accessKey,
      request.compactionPoint,
      [...request.features].sort().join(","),
    ].join("\0");
  }
}
