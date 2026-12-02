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

import { join, resolve } from "@std/path";
import { getSwampLogger } from "../logging/logger.ts";
import { writeFileDurably } from "./atomic_stream_write.ts";
import { withSpan } from "../tracing/tracer.ts";
import { processRuntimeSlot } from "../runtime/process_runtime.ts";
import {
  JOIN_SNAPSHOT_PARTS,
  joinManifestMismatch,
  type JoinSnapshotManifest,
  parseJoinManifest,
  readJoinFiles,
} from "./join_snapshot.ts";
import type { ServeDatastoreClient } from "./serve_datastore_client.ts";
import type { ServeUpstreamState } from "./serve_upstream_state.ts";
import type { SqliteCommitStore } from "./sqlite_commit_store.ts";
import type { JoinFileEntry, SqliteReadModel } from "./sqlite_read_model.ts";
import { V3WriterBusyError } from "./v3_writer_lock.ts";

const logger = getSwampLogger(["datastore", "v3", "serve"]);

/** left while an install runs; one found means a crash part way */
export const JOIN_INSTALL_MARKER = "join-install.json";

const MAX_JOIN_FILE_BYTES = 1024 * 1024 * 1024;

/** a part's gzip may expand this far, and never past the cap */
const MAX_PART_EXPANSION = 64;
const MAX_PART_BYTES = 4 * 1024 * 1024 * 1024;

/** the namespaces a join may write: the default one and this copy's */
function heldNamespaces(ports: JoinSnapshotPorts): string[] {
  return [...new Set(["", ports.namespace])];
}

/** the manifest bounds what was sent, not what it expands to */
function expansionCap(
  part: string,
  size: number,
): TransformStream<Uint8Array, Uint8Array> {
  const limit = Math.min(size * MAX_PART_EXPANSION, MAX_PART_BYTES);
  let expanded = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      expanded += chunk.length;
      if (expanded > limit) {
        throw new Error(
          `join snapshot part ${part} expands past ${limit} bytes`,
        );
      }
      controller.enqueue(chunk);
    },
  });
}

export interface JoinSnapshotPorts {
  readonly client: Pick<
    ServeDatastoreClient,
    "joinSnapshot" | "downloadJoinSnapshotPart"
  >;
  readonly copyDir: string;
  readonly namespace: string;
  readonly commitStore: Pick<
    SqliteCommitStore,
    "installJoinCopy" | "lastCursor" | "compactionPoint"
  >;
  readonly state: Pick<
    ServeUpstreamState,
    | "basePoint"
    | "feedCursor"
    | "hasReadFeed"
    | "joinRefusal"
    | "recordJoinInstalled"
  >;
  readonly readModel: Pick<
    SqliteReadModel,
    "installJoin" | "markReplayPending" | "isFresh"
  >;
  readonly outboxEmpty: () => Promise<boolean>;
  /** the copy's writer lease, taken before the read model's section */
  readonly lockCopy: () => Promise<() => Promise<void>>;
  /** false once another writer took the lease over */
  readonly leaseCurrent: () => boolean;
}

export type JoinOutcome =
  | { readonly installed: true; readonly files: number }
  | { readonly installed: false; readonly reason: string };

const joinsInProcess = processRuntimeSlot(() =>
  new Map<string, Promise<JoinOutcome>>()
);

/** copies this runtime is installing into: their marker is never a crash */
const installingInProcess = processRuntimeSlot(() => new Set<string>());

/**
 * a brand-new copy installs serve's join snapshot for its caller instead of
 * paging the base and rebuilding; anything short of a whole install leaves the
 * copy to page serve's base
 */
export function joinFromSnapshot(
  ports: JoinSnapshotPorts,
  signal: AbortSignal,
): Promise<JoinOutcome> {
  const key = resolve(ports.copyDir);
  const running = joinsInProcess().get(key);
  if (running !== undefined) return running;
  const join = withSpan(
    "swamp.datastore.v3.join_snapshot",
    {},
    async (span) => {
      const outcome = await joinOnce(ports, signal);
      span.setAttributes({
        "swamp.datastore.v3.join_snapshot.installed": outcome.installed,
        ...(outcome.installed
          ? { "swamp.datastore.v3.join_snapshot.files": outcome.files }
          : { "swamp.datastore.v3.join_snapshot.fallback": outcome.reason }),
      });
      return outcome;
    },
  ).finally(() => joinsInProcess().delete(key));
  joinsInProcess().set(key, join);
  return join;
}

async function fresh(ports: JoinSnapshotPorts): Promise<string | undefined> {
  if (
    ports.state.basePoint() !== 0 || ports.state.feedCursor() !== 0 ||
    ports.state.hasReadFeed()
  ) {
    return "the copy has read serve's feed";
  }
  if (
    ports.commitStore.lastCursor() !== 0 ||
    await ports.commitStore.compactionPoint() !== 0
  ) {
    return "the copy holds commits";
  }
  if (!ports.readModel.isFresh()) return "the read model holds state";
  if (!await ports.outboxEmpty()) return "the outbox holds commits";
  return undefined;
}

async function joinOnce(
  ports: JoinSnapshotPorts,
  signal: AbortSignal,
): Promise<JoinOutcome> {
  const marker = join(ports.copyDir, JOIN_INSTALL_MARKER);
  const judged = await judgeMarker(ports, marker);
  if (judged !== undefined) return judged;
  const notFresh = await fresh(ports);
  if (notFresh !== undefined) return { installed: false, reason: notFresh };
  let manifest: JoinSnapshotManifest;
  try {
    const raw = await ports.client.joinSnapshot(signal);
    if (raw === undefined) {
      return { installed: false, reason: "serve has no join snapshot" };
    }
    manifest = parseJoinManifest(raw);
  } catch (error) {
    if (signal.aborted) throw error;
    return { installed: false, reason: describe(error) };
  }
  const mismatch = joinManifestMismatch(manifest, ports.namespace);
  if (mismatch !== undefined) return { installed: false, reason: mismatch };
  const staging = join(
    ports.copyDir,
    `join-staging-${crypto.randomUUID()}`,
  );
  await Deno.mkdir(staging, { recursive: true });
  try {
    try {
      await download(ports, manifest, staging, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      return { installed: false, reason: describe(error) };
    }
    let release: () => Promise<void>;
    try {
      release = await ports.lockCopy();
    } catch (error) {
      if (!(error instanceof V3WriterBusyError)) throw error;
      // another writer holds the copy for longer than a join waits
      logger.debug`Not installing serve's join snapshot: ${error}`;
      return { installed: false, reason: "the copy is busy" };
    }
    const installing = installingInProcess();
    const key = resolve(ports.copyDir);
    installing.add(key);
    try {
      const raced = await fresh(ports);
      if (raced !== undefined) return { installed: false, reason: raced };
      // before anything is replaced: a refused join leaves the copy as it was
      const refused = ports.state.joinRefusal(manifest.position);
      if (refused !== undefined) return { installed: false, reason: refused };
      // durable first: a power cut must never leave a half install unmarked
      await writeFileDurably(
        marker,
        new TextEncoder().encode(
          JSON.stringify({ artifact: manifest.artifact }),
        ),
        signal,
      );
      try {
        const files = await ports.readModel.installJoin({
          stateDb: join(staging, "readModel.sqlite"),
          catalogDb: join(staging, "catalog.sqlite"),
          files: stagedFiles(
            join(staging, "files.gz"),
            manifest.parts.files.size,
          ),
          namespaces: heldNamespaces(ports),
        }, signal);
        if (!ports.leaseCurrent()) {
          throw new Error("another writer took the copy's lease over");
        }
        // last: until the copy holds commits, a failure leaves a fresh join
        await ports.commitStore.installJoinCopy(
          join(staging, "commits.sqlite"),
          heldNamespaces(ports),
        );
        ports.state.recordJoinInstalled(
          manifest.position,
          manifest.fingerprint!,
        );
        await Deno.remove(marker);
        return { installed: true, files: files.files };
      } catch (error) {
        ports.readModel.markReplayPending();
        await Deno.remove(marker).catch(() => {});
        if (signal.aborted) throw error;
        logger
          .warn`Could not install serve's join snapshot, so this checkout loads serve's base instead: ${error}`;
        return { installed: false, reason: describe(error) };
      }
    } finally {
      installing.delete(key);
      await release();
    }
  } finally {
    await Deno.remove(staging, { recursive: true }).catch(() => {});
  }
}

/**
 * a marker is judged only under the copy's lease: one another process is
 * installing behind is waited out, and one no live holder keeps is a crash
 */
async function judgeMarker(
  ports: JoinSnapshotPorts,
  marker: string,
): Promise<JoinOutcome | undefined> {
  if (!await exists(marker)) return undefined;
  if (installingInProcess().has(resolve(ports.copyDir))) {
    return { installed: false, reason: "this process is installing a join" };
  }
  let release: () => Promise<void>;
  try {
    release = await ports.lockCopy();
  } catch (error) {
    if (!(error instanceof V3WriterBusyError)) throw error;
    // never judged: a replay over a live install costs only a replay
    ports.readModel.markReplayPending();
    return { installed: false, reason: "an install holds the copy" };
  }
  try {
    if (!await exists(marker)) return undefined;
    // a crash part way: whatever went in is replayed over from the copy
    ports.readModel.markReplayPending();
    await Deno.remove(marker);
    return { installed: false, reason: "an earlier install was cut short" };
  } finally {
    await release();
  }
}

/** every part in parallel, each checked against the manifest as it lands */
async function download(
  ports: JoinSnapshotPorts,
  manifest: JoinSnapshotManifest,
  staging: string,
  given: AbortSignal,
): Promise<void> {
  // the first failure stops the others, and all settle before it is thrown
  const parts = new AbortController();
  const signal = AbortSignal.any([given, parts.signal]);
  const one = async (part: typeof JOIN_SNAPSHOT_PARTS[number]) => {
    const expected = manifest.parts[part];
    const gz = join(staging, `${part}.gz`);
    const got = await ports.client.downloadJoinSnapshotPart(
      manifest.artifact,
      part,
      expected.size,
      gz,
      signal,
    );
    if (got.sha256 !== expected.sha256 || got.size !== expected.size) {
      throw new Error(`join snapshot part ${part} does not match its manifest`);
    }
    if (part === "files") return;
    const input = await Deno.open(gz, { read: true });
    const output = await Deno.open(join(staging, `${part}.sqlite`), {
      write: true,
      createNew: true,
    });
    await input.readable
      .pipeThrough(new DecompressionStream("gzip"))
      .pipeThrough(expansionCap(part, expected.size))
      .pipeTo(output.writable);
  };
  const settled = await Promise.allSettled(
    JOIN_SNAPSHOT_PARTS.map((part) =>
      one(part).catch((error) => {
        parts.abort(error);
        throw error;
      })
    ),
  );
  const failed = settled.find((result) => result.status === "rejected");
  if (failed !== undefined) throw (failed as PromiseRejectedResult).reason;
}

/** opened only once read, so an install refused before it leaves no handle */
async function* stagedFiles(
  path: string,
  size: number,
): AsyncGenerator<JoinFileEntry> {
  const file = await Deno.open(path, { read: true });
  yield* readJoinFiles(
    file.readable
      .pipeThrough(new DecompressionStream("gzip"))
      .pipeThrough(expansionCap("files", size)),
    MAX_JOIN_FILE_BYTES,
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
