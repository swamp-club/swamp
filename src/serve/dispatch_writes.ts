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

import type { DataPlaneUploadState } from "../domain/remote/protocol.ts";

export interface WriteReply {
  readonly status: number;
  readonly body: string | null;
}

interface NumberedWrite {
  readonly reply: Promise<WriteReply>;
  bytes: number;
  settled: boolean;
}

export const MAX_KEPT_REPLIES = 10_000;
export const MAX_KEPT_REPLY_BYTES = 4 * 1024 * 1024;
const REPLY_OVERHEAD_BYTES = 128;

/** the write was not run by this call, and its first outcome is not kept */
export class WriteOutcomeUnknownError extends Error {
  constructor(seq: number) {
    super(
      `Write ${seq} of this step was already received, and serve no longer has its outcome`,
    );
    this.name = "WriteOutcomeUnknownError";
  }
}

/**
 * One dispatch's writes. A numbered write takes effect at most once, however
 * often and however late it arrives; a repeat gets the first one's reply.
 */
export class DispatchWrites {
  readonly #writes = new Map<number, NumberedWrite>();
  readonly #uploads = new Map<string, Upload>();
  readonly #maxReplies: number;
  readonly #maxBytes: number;
  #answeredBelow = 1;
  // not a range: writes arrive out of order, and one not yet run may be lower
  readonly #forgotten = new Set<number>();
  #bytes = 0;

  constructor(options: { maxReplies?: number; maxBytes?: number } = {}) {
    this.#maxReplies = options.maxReplies ?? MAX_KEPT_REPLIES;
    this.#maxBytes = options.maxBytes ?? MAX_KEPT_REPLY_BYTES;
  }

  get size(): number {
    return this.#writes.size;
  }

  /**
   * Call only with the whole body in hand: a claim made by a request still
   * waiting for its body on a dead connection would block its own repeat.
   * `openFrom` is the lowest number the worker still has no reply to.
   */
  run(
    seq: number,
    openFrom: number,
    write: () => Promise<WriteReply>,
  ): Promise<WriteReply> {
    const known = this.#writes.get(seq);
    if (known !== undefined) return known.reply;
    this.#forgetAnswered(Math.min(openFrom, seq));
    if (seq < this.#answeredBelow || this.#forgotten.has(seq)) {
      return Promise.reject(new WriteOutcomeUnknownError(seq));
    }
    const entry: NumberedWrite = {
      reply: write(),
      bytes: 0,
      settled: false,
    };
    this.#writes.set(seq, entry);
    const settle = (bytes: number) => {
      entry.settled = true;
      if (this.#writes.get(seq) !== entry) return;
      entry.bytes = bytes + REPLY_OVERHEAD_BYTES;
      this.#bytes += entry.bytes;
      this.#trim();
    };
    entry.reply.then(
      (reply) => settle(reply.body?.length ?? 0),
      () => settle(0),
    );
    return entry.reply;
  }

  /** undefined while the writer has an upload, unless that one failed */
  beginUpload(writerId: string): Upload | undefined {
    const known = this.#uploads.get(writerId);
    if (known !== undefined && known.state().state !== "failed") {
      return undefined;
    }
    this.#uploads.delete(writerId);
    const upload = new Upload();
    this.#uploads.set(writerId, upload);
    if (this.#uploads.size > this.#maxReplies) {
      for (const [id, kept] of this.#uploads) {
        if (!kept.settled) continue;
        this.#uploads.delete(id);
        break;
      }
    }
    return upload;
  }

  upload(writerId: string): Upload | undefined {
    return this.#uploads.get(writerId);
  }

  #forgetAnswered(openFrom: number): void {
    if (openFrom <= this.#answeredBelow) return;
    this.#answeredBelow = openFrom;
    for (const [seq, entry] of this.#writes) {
      if (seq < openFrom) this.#drop(seq, entry);
    }
    for (const seq of this.#forgotten) {
      if (seq < openFrom) this.#forgotten.delete(seq);
    }
  }

  #trim(): void {
    if (
      this.#writes.size <= this.#maxReplies && this.#bytes <= this.#maxBytes
    ) return;
    for (const [seq, entry] of this.#writes) {
      if (!entry.settled) continue;
      this.#drop(seq, entry);
      this.#forgotten.add(seq);
      if (
        this.#writes.size <= this.#maxReplies && this.#bytes <= this.#maxBytes
      ) return;
    }
  }

  #drop(seq: number, entry: NumberedWrite): void {
    this.#writes.delete(seq);
    this.#bytes -= entry.bytes;
  }
}

/** a file upload, whose bytes cannot be sent twice, so its progress is reported */
export class Upload {
  readonly #abort = new AbortController();
  readonly #done = Promise.withResolvers<void>();
  #received = 0;
  #waitingForBytes = false;
  #outcome: { reply: WriteReply } | { error: string } | undefined;

  get settled(): boolean {
    return this.#outcome !== undefined;
  }

  state(): DataPlaneUploadState {
    const receivedBytes = this.#received;
    const outcome = this.#outcome;
    if (outcome === undefined) {
      return {
        state: this.#waitingForBytes ? "receiving" : "saving",
        receivedBytes,
      };
    }
    return "error" in outcome
      ? { state: "failed", receivedBytes, error: outcome.error }
      : {
        state: "saved",
        receivedBytes,
        handle: JSON.parse(outcome.reply.body ?? "null"),
      };
  }

  /** counts the body, and ends it with an error once discarded */
  body(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    const reader = source.getReader();
    const { signal } = this.#abort;
    const discarded = new Promise<never>((_, reject) => {
      const fail = () => reject(new Error("The upload was discarded"));
      if (signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
    });
    discarded.catch(() => {});
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        this.#waitingForBytes = true;
        try {
          const next = await Promise.race([reader.read(), discarded]);
          if (next.done) {
            controller.close();
            return;
          }
          this.#received += next.value.byteLength;
          controller.enqueue(next.value);
        } catch (error) {
          reader.cancel(error).catch(() => {});
          throw error;
        } finally {
          this.#waitingForBytes = false;
        }
      },
      cancel: (reason) => reader.cancel(reason),
    }, { highWaterMark: 0 });
  }

  settle(outcome: { reply: WriteReply } | { error: string }): void {
    this.#outcome ??= outcome;
    this.#done.resolve();
  }

  /** resolves once the upload has ended, saved if its last byte was already in */
  async discard(): Promise<DataPlaneUploadState> {
    this.#abort.abort();
    await this.#done.promise;
    return this.state();
  }
}
