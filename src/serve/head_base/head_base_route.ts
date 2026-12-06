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

import type { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";
import { createHash } from "node:crypto";
import {
  HEAD_BASE_FORMAT,
  type HeadBaseManifest,
} from "../../domain/datastore_v3/head_base/head_base_manifest.ts";
import { observedBaseEntryToJSON } from "../../domain/datastore_v3/observed_base.ts";
import { SqliteCommitStore } from "../../infrastructure/datastore_v3/sqlite_commit_store.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import {
  type BaseReadFilter,
  projectBaseEntry,
} from "../../infrastructure/datastore_v3/head_base/base_entry_projection.ts";
import type { HeadBaseSource } from "../../infrastructure/datastore_v3/head_base/head_base_driver.ts";

const logger = getSwampLogger(["serve", "head-base"]);

export const HEAD_BASE_ELSEWHERE_CODE = "head_base_elsewhere";
export const HEAD_BASE_CONTENT_TYPE = "application/gzip";
/** a stream nobody pulls from for this long gives up its slot and generation */
export const HEAD_BASE_IDLE_MS = 60_000;

const STREAM_PAGE = 500;

/** `retry` says another node may hold one: false on a team with no follower */
function elsewhere(retry: boolean): Response {
  return Response.json(
    {
      error: {
        code: HEAD_BASE_ELSEWHERE_CODE,
        message: "This node holds no head base; ask another",
      },
      retry,
    },
    { status: 409 },
  );
}

/**
 * One generation, filtered for this caller as the paged base is, as gzipped
 * NDJSON: a manifest, the entries, and a trailer over the uncompressed lines.
 */
export function streamHeadBase(
  source: HeadBaseSource | undefined,
  namespace: string,
  principal: string,
  filterNow: () => BaseReadFilter | undefined,
  followersMayHoldOne = true,
): Response {
  const held = source?.hold(principal);
  if (held === undefined) return elsewhere(followersMayHoldOne);
  let store: SqliteCommitStore;
  try {
    store = SqliteCommitStore.open(held.generation.path);
  } catch (error) {
    held.release();
    logger
      .warn`Could not open head-base generation ${held.generation.generation}: ${error}`;
    return elsewhere(followersMayHoldOne);
  }
  const encoder = new TextEncoder();
  const hash = createHash("sha256");
  let bytes = 0;
  let rows = 0;
  let after: string | undefined;
  let started = false;
  let done = false;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const announced = new Set<string>();
  const partitions = new Map<string, PartitionKey>();
  const opened = performance.now();
  let producing = 0;
  let pages = 0;
  let pulled: number | undefined;
  let pulling: number | undefined;
  let waiting = 0;
  const finish = async () => {
    if (done) return;
    done = true;
    clearTimeout(idle);
    const now = performance.now();
    if (pulling !== undefined) {
      producing += now - pulling;
      pulling = undefined;
    }
    const total = Math.round(now - opened);
    logger
      .info`Streamed head base ${held.generation.generation} to ${principal}: ${rows} rows, ${bytes} bytes in ${pages} pages over ${total} ms, ${
      Math.round(producing)
    } ms producing and ${Math.round(waiting)} ms waiting on the reader`;
    try {
      await store.close();
    } finally {
      held.release();
    }
  };
  const counted = (text: string): Uint8Array<ArrayBuffer> => {
    const encoded = encoder.encode(text);
    hash.update(encoded);
    bytes += encoded.length;
    return encoded;
  };
  const line = (
    value: unknown,
    count: boolean,
  ): Uint8Array<ArrayBuffer> => {
    const text = JSON.stringify(value) + "\n";
    return count ? counted(text) : encoder.encode(text);
  };
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      idle = idleTimer(controller);
    },
    async pull(controller) {
      clearTimeout(idle);
      idle = idleTimer(controller);
      pulling = performance.now();
      if (pulled !== undefined) waiting += pulling - pulled;
      try {
        if (!started) {
          started = true;
          const manifest: HeadBaseManifest = {
            format: HEAD_BASE_FORMAT,
            namespace,
            logId: held.logId,
            head: held.generation.head,
            generation: held.generation.generation,
          };
          controller.enqueue(line({ manifest }, true));
          return;
        }
        // a pull that sends nothing is never called again, so pages this
        // caller may not read are passed over until one sends or the base ends
        let sentAny = false;
        do {
          // judged per page, as paged base reads are: a restore or a revoke
          // mid-stream ends it with no trailer, so nothing is installed
          clearTimeout(idle);
          idle = idleTimer(controller);
          if (!await held.stillApplied()) {
            throw new Error("The head base is no longer applied on this node");
          }
          const filter = filterNow();
          // decisions hold only under the filter they were made with
          const cache = { partitions, decisions: new Map<string, boolean>() };
          const page = await store.readCompactedBase(after, STREAM_PAGE);
          pages++;
          let text = "";
          for (const entry of page.entries) {
            if (entry.namespace !== namespace) continue;
            const sent = await projectBaseEntry(
              entry,
              announced,
              store,
              filter,
              cache,
            );
            for (const one of sent ?? []) {
              text += JSON.stringify({ entry: observedBaseEntryToJSON(one) }) +
                "\n";
              rows++;
              sentAny = true;
            }
          }
          if (text !== "") controller.enqueue(counted(text));
          after = page.next;
        } while (!sentAny && after !== undefined);
        if (after === undefined) {
          // a restore during the last page leaves the stream without a trailer
          if (!await held.stillApplied()) {
            throw new Error("The head base is no longer applied on this node");
          }
          controller.enqueue(
            line(
              { trailer: { rows, bytes, sha256: hash.digest("hex") } },
              false,
            ),
          );
          await finish();
          controller.close();
        }
      } catch (error) {
        await finish();
        controller.error(error);
      } finally {
        pulled = performance.now();
        if (pulling !== undefined) producing += pulled - pulling;
        pulling = undefined;
      }
    },
    async cancel() {
      await finish();
    },
  });
  function idleTimer(
    controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>,
  ): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      finish().then(
        () => controller.error(new Error("The head-base reader went idle")),
        () => {},
      );
    }, HEAD_BASE_IDLE_MS);
    Deno.unrefTimer(timer as unknown as number);
    return timer;
  }
  return new Response(body.pipeThrough(new CompressionStream("gzip")), {
    status: 200,
    headers: { "content-type": HEAD_BASE_CONTENT_TYPE },
  });
}
