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

import { Utf8DecoderStream } from "../domain/utf8_stream_decoder.ts";
import { createTlsHttpClient } from "../cli/remote_run.ts";
import {
  observationOutcome,
  observeExecution,
} from "../domain/remote/observability.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import type {
  FileWriterOverrides,
  ResourceWriteOverrides,
} from "../domain/models/model.ts";
import {
  type DataPlaneUploadState,
  DISPATCH_SECRETS_PATH,
  type DispatchSecretLoadReference,
  type DispatchSecretLoadRefusal,
  DispatchSecretLoadRefusalSchema,
  DispatchSecretLoadResponseSchema,
  MAX_DISPATCH_SECRET_CLAIMS,
  MAX_DISPATCH_SECRET_LOADS,
  type QueryDataParams,
  type ReadOutputParams,
  SOURCE_CONFIG_PATH,
  type SourceConfigResponse,
  SourceConfigResponseSchema,
  type WithheldAsset,
  WORKER_OUTPUTS_PATH,
  WORKER_QUERY_PATH,
  WRITE_OPEN_FROM_HEADER,
  WRITE_SEQ_HEADER,
} from "../domain/remote/protocol.ts";
import {
  RepeatableRequest,
  SentBytes,
  UPLOAD_CHECK_MS,
  UploadWatch,
} from "./repeatable_request.ts";
import { secretReadKey } from "../domain/vaults/secret_loader.ts";

const logger = getSwampLogger(["worker", "data-plane"]);

export const DATA_PLANE_TIMEOUT_MS = 60_000;

export const WORKER_QUERY_TIMEOUT_ENV_VAR = "SWAMP_WORKER_QUERY_TIMEOUT_MS";

// a timer delay above this overflows and fires at once
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** a value that is not a positive integer a timer can hold keeps the default */
export function resolveDataPlaneTimeoutMs(): number {
  const value = Deno.env.get(WORKER_QUERY_TIMEOUT_ENV_VAR)?.trim();
  if (value && /^[0-9]+$/.test(value)) {
    const parsed = Number(value);
    if (parsed > 0 && parsed <= MAX_TIMER_DELAY_MS) return parsed;
  }
  return DATA_PLANE_TIMEOUT_MS;
}

/**
 * serve saves an accepted write even if the worker stops waiting and writes are
 * not idempotent, so one is sent again only under its write number; a short
 * timeout would fail a step whose data was saved
 */
export const DATA_PLANE_WRITE_TIMEOUT_MS = 15 * 60_000;

/** how long a write goes unanswered before its connection is doubted */
export const WRITE_SILENT_MS = 30_000;
export const WRITE_RESEND_MS = 60_000;

/** a fetch on its own HTTP client; closing it leaves its open requests alone */
export type DataPlaneFetch = typeof fetch & { close?: () => void };

export interface RemoteDataHandle {
  dataId: string;
  name: string;
  specName: string;
  kind: "resource" | "file";
  version: number;
  size: number;
  /** absent from an orchestrator that predates it */
  sha256?: string;
  tags: Record<string, string>;
  /** absent from an orchestrator that predates it */
  specChangeWarnings?: string[];
  /** absent from an orchestrator that predates it */
  vaultValueWarnings?: string[];
}

/**
 * carries the refusal code and the reference it names, never a value or the
 * reply's text
 */
export class DispatchSecretLoadError extends Error {
  readonly code: DispatchSecretLoadRefusal | "malformed_reply";
  readonly status: number;
  readonly reference?: { vaultName: string; key: string };

  constructor(
    status: number,
    code: DispatchSecretLoadRefusal | "malformed_reply",
    reference?: { vaultName: string; key: string },
  ) {
    const refused = reference
      ? `Serve refused to load secret '${reference.key}' from vault '${reference.vaultName}' for this dispatch (${code}, HTTP ${status})`
      : `Serve refused to load this dispatch's secrets (${code}, HTTP ${status})`;
    super(
      code === "reserved_secret"
        ? `${refused}: serve never releases its control-plane vault or its own credential keys (server-token-*, worker-token-*, oauth-*) to a dispatched step, from any vault or for any principal`
        : refused,
    );
    this.name = "DispatchSecretLoadError";
    this.status = status;
    this.code = code;
    this.reference = reference;
  }
}

function loadChunks(
  references: readonly DispatchSecretLoadReference[],
): DispatchSecretLoadReference[][] {
  const chunks: DispatchSecretLoadReference[][] = [];
  let chunk: DispatchSecretLoadReference[] = [];
  let claims = new Set<string>();
  for (const reference of references) {
    const claim = reference.resource
      ? `${reference.resource.name}\u0000${reference.resource.version}`
      : undefined;
    const newClaim = claim !== undefined && !claims.has(claim);
    if (
      chunk.length >= MAX_DISPATCH_SECRET_LOADS ||
      (newClaim && claims.size >= MAX_DISPATCH_SECRET_CLAIMS)
    ) {
      chunks.push(chunk);
      chunk = [];
      claims = new Set();
    }
    chunk.push(reference);
    if (claim !== undefined) claims.add(claim);
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

export interface DataPlaneClientOptions {
  baseUrl: string;
  credential: () => string;
  /** Per-request timeout for reads; bulk uploads get no upper bound. */
  timeoutMs?: number;
  writeTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  maxCacheEntries?: number;
  extraHeaders?: Record<string, string>;
  /** a fetch that shares no connection with an earlier one, for a reconnect */
  freshFetch?: () => DataPlaneFetch;
  /** serve runs a numbered write once, so one without a reply is sent again */
  writeOnce?: boolean;
  uploadCheckMs?: number;
  uploadStallMs?: number;
  uploadUnseenMs?: number;
  writeSilentMs?: number;
  writeResendMs?: number;
}

function combineSignals(
  timeoutSignal: AbortSignal | undefined,
  signal?: AbortSignal,
): AbortSignal | undefined {
  const signals = [timeoutSignal, signal].filter((s) => s !== undefined);
  if (signals.length === 0) {
    return undefined;
  }
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

/** the upload can no longer give the step a file */
class UploadLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadLostError";
  }
}

/** executables is the subset of files declared in the manifest's binaries */
export interface BundleAssetListing {
  files: string[];
  executables: string[];
  withheld: WithheldAsset[];
}

export class DataPlaneClient {
  readonly #options: DataPlaneClientOptions;
  #fetch: DataPlaneFetch;
  readonly #timeoutMs: number;
  readonly #writeTimeoutMs: number;
  readonly #maxCacheEntries: number;
  /** Immutable (contentPath) → bytes. Versioned handles never change. */
  readonly #artifactCache = new Map<string, Uint8Array>();
  /** what a reconnect does to each request or upload still without a reply */
  readonly #unanswered = new Set<() => void>();
  readonly #openWrites = new Set<number>();
  #nextWrite = 1;

  constructor(options: DataPlaneClientOptions) {
    this.#options = options;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DATA_PLANE_TIMEOUT_MS;
    this.#writeTimeoutMs = options.writeTimeoutMs ??
      DATA_PLANE_WRITE_TIMEOUT_MS;
    this.#maxCacheEntries = options.maxCacheEntries ?? 1_000;
  }

  get cachedArtifactCount(): number {
    return this.#artifactCache.size;
  }

  /** the worker's connections may be dead, so nothing waits on them alone */
  reconnected(): void {
    this.#renewFetch();
    for (const again of [...this.#unanswered]) again();
  }

  #renewFetch(): void {
    const fresh = this.#options.freshFetch?.();
    if (fresh === undefined) return;
    this.#fetch.close?.();
    this.#fetch = fresh;
  }

  /** requests that fall silent on one connection share its replacement */
  #doubt(used: DataPlaneFetch): void {
    if (used === this.#fetch) this.#renewFetch();
  }

  /** the reply to `send`, which a reconnect repeats when that is safe */
  async #reply(
    send: (fetch: DataPlaneFetch, signal: AbortSignal) => Promise<Response>,
    how: { repeatable: boolean; onceOnly: boolean },
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    let used = this.#fetch;
    const request = new RepeatableRequest((attempt) => {
      used = this.#fetch;
      return send(used, attempt);
    }, { signal });
    if (!how.repeatable) return await request.start();
    const again = () => request.repeat();
    this.#unanswered.add(again);
    let silence: ReturnType<typeof setTimeout> | undefined;
    // only where serve runs it once: a stalled serve gets the write twice
    if (how.onceOnly) {
      const silent = () => {
        this.#doubt(used);
        request.repeat();
        silence = setTimeout(
          silent,
          this.#options.writeResendMs ?? WRITE_RESEND_MS,
        );
      };
      silence = setTimeout(
        silent,
        this.#options.writeSilentMs ?? WRITE_SILENT_MS,
      );
    }
    try {
      return await request.start();
    } finally {
      clearTimeout(silence);
      this.#unanswered.delete(again);
    }
  }

  async #request(
    method: string,
    path: string,
    init?: {
      body?: BodyInit;
      signal?: AbortSignal;
      timeoutMs?: number | null;
      write?: boolean;
      /** a file's content: never sent twice */
      upload?: boolean;
      headers?: Record<string, string>;
      /**
       * Hand back a reply that is not OK rather than throw on it, for a
       * caller that reads the refusal body itself and must never echo it.
       */
      refusalsToCaller?: boolean;
    },
  ): Promise<Response> {
    const url = routeUrl(this.#options.baseUrl, path);
    const timeoutMs = init?.timeoutMs !== undefined
      ? init.timeoutMs
      : init?.write
      ? this.#writeTimeoutMs
      : this.#timeoutMs;
    const timeoutSignal = timeoutMs === null
      ? undefined
      : AbortSignal.timeout(timeoutMs);
    const signal = combineSignals(timeoutSignal, init?.signal);
    const writeSeq = this.#options.writeOnce && init?.write && !init.upload
      ? this.#nextWrite++
      : undefined;
    if (writeSeq !== undefined) this.#openWrites.add(writeSeq);
    let response: Response;
    const requestId = crypto.randomUUID();
    const observation = observeExecution("data.client", {
      "swamp.request.id": requestId,
      "swamp.data.write": init?.write ?? false,
    });
    try {
      response = await observation.run(() =>
        this.#reply(
          (fetch, attempt) =>
            fetch(url, {
              method,
              body: init?.body,
              headers: {
                ...this.#options.extraHeaders,
                authorization: `Bearer ${this.#options.credential()}`,
                ...init?.headers,
                ...observation.carrier,
                "x-swamp-request-id": requestId,
                ...(writeSeq === undefined ? {} : {
                  [WRITE_SEQ_HEADER]: String(writeSeq),
                  [WRITE_OPEN_FROM_HEADER]: String(
                    lowestOpen(this.#openWrites),
                  ),
                }),
              },
              signal: combineSignals(signal, attempt),
            }),
          {
            repeatable: !init?.upload &&
              (!init?.write || writeSeq !== undefined),
            onceOnly: writeSeq !== undefined,
          },
          signal,
        )
      );
    } catch (error) {
      observation.attributes({
        "swamp.commit.state": init?.write ? "unknown" : "not_applicable",
        "swamp.reconciliation": "unsupported",
      });
      observation.end(
        init?.signal?.aborted
          ? "cancelled"
          : timeoutSignal?.aborted
          ? "timeout"
          : observationOutcome(error),
      );
      // Only this request's own deadline is reworded. The bare DOMException
      // text ("The operation was aborted due to timeout") names neither serve
      // nor the request, and a cancelled step keeps its own abort reason.
      if (timeoutSignal?.aborted && !init?.signal?.aborted) {
        throw new Error(
          `Serve did not answer ${method} ${path} within ` +
            `${timeoutMs! / 1000}s` +
            (init?.write
              ? "; serve may still have saved this write"
              : init?.timeoutMs === undefined
              ? `; set ${WORKER_QUERY_TIMEOUT_ENV_VAR} on the worker to wait longer`
              : ""),
          { cause: error },
        );
      }
      throw error;
    } finally {
      if (writeSeq !== undefined) this.#openWrites.delete(writeSeq);
    }
    if (!response.ok && init?.refusalsToCaller) {
      observation.attributes({ "http.response.status_code": response.status });
      observation.end("error");
      return response;
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      observation.attributes({ "http.response.status_code": response.status });
      observation.end("error");
      throw new Error(
        `Data plane ${method} ${path} failed (${response.status}): ${detail}`,
      );
    }
    observation.attributes({ "http.response.status_code": response.status });
    if (!response.body) {
      observation.end("ok");
      return response;
    }
    const reader = response.body.getReader();
    let bytes = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const result = await reader.read();
          if (result.done) {
            observation.attributes({ "swamp.response.bytes": bytes });
            observation.end("ok");
            reader.releaseLock();
            controller.close();
          } else {
            bytes += result.value.byteLength;
            controller.enqueue(result.value);
          }
        } catch (error) {
          observation.attributes({
            "swamp.response.bytes": bytes,
            "swamp.response.partial": true,
            "swamp.commit.state": init?.write ? "unknown" : "not_applicable",
            "swamp.reconciliation": "unsupported",
          });
          observation.end(
            init?.signal?.aborted
              ? "cancelled"
              : timeoutSignal?.aborted
              ? "timeout"
              : observationOutcome(error),
          );
          reader.releaseLock();
          controller.error(error);
        }
      },
      async cancel(reason) {
        observation.end("cancelled");
        try {
          await reader.cancel(reason);
        } finally {
          reader.releaseLock();
        }
      },
    }, { highWaterMark: 0 });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  /**
   * the route answers all or nothing, so a refusal throws a
   * DispatchSecretLoadError naming its code and reference, never a value;
   * nothing is cached
   */
  async loadSecrets(
    references: readonly DispatchSecretLoadReference[],
    signal?: AbortSignal,
  ): Promise<Map<string, string>> {
    const distinct = new Map<string, DispatchSecretLoadReference>();
    for (const reference of references) {
      const id = secretReadKey(reference);
      // A claim only widens what serve admits, so the first one is kept.
      if (!distinct.has(id)) distinct.set(id, reference);
    }
    const values = new Map<string, string>();
    for (const chunk of loadChunks([...distinct.values()])) {
      const response = await this.#request("POST", DISPATCH_SECRETS_PATH, {
        body: JSON.stringify({ references: chunk }),
        headers: { "content-type": "application/json" },
        signal,
        refusalsToCaller: true,
      });
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new DispatchSecretLoadError(response.status, "malformed_reply");
      }
      if (!response.ok) {
        const refusal = DispatchSecretLoadRefusalSchema.safeParse(body);
        throw refusal.success
          ? new DispatchSecretLoadError(
            response.status,
            refusal.data.code,
            refusal.data.reference,
          )
          : new DispatchSecretLoadError(response.status, "malformed_reply");
      }
      const reply = DispatchSecretLoadResponseSchema.safeParse(body);
      if (!reply.success) {
        throw new DispatchSecretLoadError(response.status, "malformed_reply");
      }
      for (const { vaultName, key, value } of reply.data.values) {
        values.set(secretReadKey({ vaultName, key }), value);
      }
    }
    return values;
  }

  /** an event source's config; a refusal's text is left out, as nothing vouches for it */
  async loadSourceConfig(signal?: AbortSignal): Promise<SourceConfigResponse> {
    const response = await this.#request("POST", SOURCE_CONFIG_PATH, {
      signal,
      refusalsToCaller: true,
    });
    const body: unknown = await response.json().catch(() => undefined);
    const reply = SourceConfigResponseSchema.safeParse(body);
    if (!response.ok || !reply.success) {
      throw new Error(
        `Serve did not hand over the source's config (HTTP ${response.status})`,
      );
    }
    return reply.data;
  }

  async readArtifact(
    contentPath: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const cached = this.#artifactCache.get(contentPath);
    if (cached !== undefined) {
      return cached;
    }
    const response = await this.#request("GET", contentPath, { signal });
    const bytes = new Uint8Array(await response.arrayBuffer());
    this.#artifactCache.set(contentPath, bytes);
    if (this.#artifactCache.size > this.#maxCacheEntries) {
      const oldest = this.#artifactCache.keys().next().value;
      if (oldest !== undefined) {
        this.#artifactCache.delete(oldest);
      }
    }
    return bytes;
  }

  /** serves a cached body but never stores one, so a large body is not held whole */
  async *streamArtifact(
    contentPath: string,
    signal?: AbortSignal,
  ): AsyncGenerator<Uint8Array> {
    const cached = this.#artifactCache.get(contentPath);
    if (cached !== undefined) {
      yield cached;
      return;
    }
    // the read bound runs only while serve owes bytes, never while the caller
    // holds a chunk, so a slow consumer of a long stream is not cut off
    const timeoutMs = this.#timeoutMs;
    const route = contentPath;
    const idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const awaitServe = async <T>(waiting: string, step: Promise<T>) => {
      let onStall = () => {};
      const stalled = new Promise<never>((_, reject) => {
        onStall = () => reject(idle.signal.reason);
        idle.signal.addEventListener("abort", onStall, { once: true });
      });
      timer = setTimeout(
        () =>
          idle.abort(
            new Error(
              `Serve ${waiting} GET ${route} within ${timeoutMs / 1000}s; ` +
                `set ${WORKER_QUERY_TIMEOUT_ENV_VAR} on the worker to wait longer`,
            ),
          ),
        timeoutMs,
      );
      try {
        return await Promise.race([step, stalled]);
      } catch (error) {
        if (idle.signal.aborted && !signal?.aborted) throw idle.signal.reason;
        throw error;
      } finally {
        clearTimeout(timer);
        idle.signal.removeEventListener("abort", onStall);
      }
    };
    const response = await awaitServe(
      "did not answer",
      this.#request("GET", contentPath, {
        signal: combineSignals(idle.signal, signal),
        timeoutMs: null,
      }),
    );
    if (!response.body) return;
    const reader = response.body.getReader();
    let done = false;
    try {
      while (true) {
        const result = await awaitServe("sent no data for", reader.read());
        if (result.done) {
          done = true;
          return;
        }
        yield result.value;
      }
    } finally {
      if (!done) await reader.cancel().catch(() => {});
    }
  }

  async writeResource(
    body: {
      specName: string;
      name: string;
      data: Record<string, unknown>;
      overrides?: ResourceWriteOverrides;
    },
    signal?: AbortSignal,
  ): Promise<RemoteDataHandle> {
    const response = await this.#request("POST", "/data/resource", {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      signal,
      write: true,
    });
    return await response.json() as RemoteDataHandle;
  }

  async deleteResource(
    body: { name: string },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#request("DELETE", "/data/resource", {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      signal,
      write: true,
    });
  }

  async openWriter(
    body: {
      specName: string;
      name: string;
      overrides?: FileWriterOverrides;
      /** a serialized content reference; sent only to a serve that stamps it */
      contentRef?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ writerId: string; dataId: string; contentRef?: string }> {
    const response = await this.#request("POST", "/data/writers", {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      signal,
      write: true,
    });
    return await response.json() as {
      writerId: string;
      dataId: string;
      contentRef?: string;
    };
  }

  /** Durable once resolved — the live-log append contract. */
  async writeLine(
    writerId: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const response = await this.#request(
      "POST",
      `/data/writers/${writerId}/line`,
      {
        body: text,
        signal,
        write: true,
      },
    );
    // The successful headers acknowledge the append. Body cleanup cannot
    // revoke that result; the response observation records transport failure.
    await response.body?.cancel().catch(() => {});
  }

  async writeContent(
    writerId: string,
    content: Uint8Array | ReadableStream<Uint8Array> | string,
    signal?: AbortSignal,
  ): Promise<RemoteDataHandle> {
    const upload = async (
      // Uint8Array views are valid fetch bodies; the lib typing is narrower.
      body: BodyInit,
      signal?: AbortSignal,
    ) => {
      const response = await this.#request(
        "POST",
        `/data/writers/${writerId}/content`,
        { body, signal, timeoutMs: null, write: true, upload: true },
      );
      return await response.json() as RemoteDataHandle;
    };
    if (!this.#options.writeOnce) {
      return await upload(content as BodyInit, signal);
    }
    const stallMs = this.#options.uploadStallMs;
    const { body, sent } = content instanceof ReadableStream
      ? SentBytes.of(content, stallMs)
      : {
        body: content,
        sent: SentBytes.whole(
          typeof content === "string"
            ? new TextEncoder().encode(content).byteLength
            : content.byteLength,
          stallMs,
        ),
      };
    // aborts the upload once its outcome is known another way
    const settled = new AbortController();
    const checked = Promise.withResolvers<RemoteDataHandle>();
    checked.promise.catch(() => {});
    const used = this.#fetch;
    const progress = new UploadWatch(
      sent,
      this.#options.uploadCheckMs,
      this.#options.uploadUnseenMs,
    );
    let watching = false;
    const watch = () => {
      if (watching) return;
      watching = true;
      this.#watchUpload(
        writerId,
        progress,
        combineSignals(settled.signal, signal)!,
      ).then(checked.resolve, (error: unknown) => {
        // the upload itself reports a cancel or its own end
        if (!settled.signal.aborted && !signal?.aborted) checked.reject(error);
      });
    };
    const reconnected = () => {
      progress.reconnected();
      watch();
    };
    this.#unanswered.add(reconnected);
    const silence = setTimeout(() => {
      // the checks must not wait on the connection they are to judge
      this.#doubt(used);
      watch();
    }, this.#options.writeSilentMs ?? WRITE_SILENT_MS);
    try {
      return await Promise.race([
        upload(body as BodyInit, combineSignals(settled.signal, signal)),
        checked.promise,
      ]);
    } finally {
      clearTimeout(silence);
      this.#unanswered.delete(reconnected);
      settled.abort();
    }
  }

  /** resolves with the saved file, or rejects once the upload is known lost */
  async #watchUpload(
    writerId: string,
    watch: UploadWatch,
    signal: AbortSignal,
  ): Promise<RemoteDataHandle> {
    const checkMs = this.#options.uploadCheckMs ?? UPLOAD_CHECK_MS;
    const ask = async (method: "GET" | "DELETE") => {
      const response = await this.#request(
        method,
        `/data/writers/${writerId}`,
        { signal, refusalsToCaller: true },
      );
      if (response.status === 404) {
        await response.body?.cancel();
        throw new UploadLostError(
          "Serve no longer knows of the file's upload, so whether it was saved is unknown",
        );
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      }
      return await response.json() as DataPlaneUploadState;
    };
    while (true) {
      signal.throwIfAborted();
      const used = this.#fetch;
      try {
        const state = await ask("GET");
        const verdict = watch.observe(state);
        if (state.state === "saved") return state.handle as RemoteDataHandle;
        if (state.state === "failed") {
          // the upload's own reply names the reason, if it can still arrive
          await pause(checkMs, signal);
          throw new UploadLostError("Serve could not save the file");
        }
        if (verdict === "stalled") {
          const ended = await ask("DELETE");
          if (ended.state === "saved") return ended.handle as RemoteDataHandle;
          throw new UploadLostError(
            "The file's upload was cut off when the worker lost its connection to serve, and the file was not saved",
          );
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof UploadLostError) throw error;
        this.#doubt(used);
        logger.debug("Could not check an upload: {error}", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await pause(checkMs, signal);
    }
  }

  async finalizeWriter(
    writerId: string,
    signal?: AbortSignal,
  ): Promise<RemoteDataHandle> {
    const response = await this.#request(
      "POST",
      `/data/writers/${writerId}/finalize`,
      { signal, write: true },
    );
    return await response.json() as RemoteDataHandle;
  }

  async fetchBundle(
    fingerprint: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const response = await this.#request(
      "GET",
      `/bundle/${encodeURIComponent(fingerprint)}`,
      { signal, timeoutMs: null },
    );
    return await response.text();
  }

  async fetchAsset(
    fingerprint: string,
    relPath: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const encoded = relPath.split("/").map(encodeURIComponent).join("/");
    const response = await this.#request(
      "GET",
      `/bundle/${encodeURIComponent(fingerprint)}/file/${encoded}`,
      { signal },
    );
    return new Uint8Array(await response.arrayBuffer());
  }

  queryData(
    params: QueryDataParams,
    signal?: AbortSignal,
  ): Promise<unknown[]> {
    return this.#readList(WORKER_QUERY_PATH, params, signal);
  }

  readOutputList(
    params: ReadOutputParams,
    signal?: AbortSignal,
  ): Promise<unknown[]> {
    return this.#readList(WORKER_OUTPUTS_PATH, params, signal);
  }

  async #readList(
    path: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<unknown[]> {
    const response = await this.#request("POST", path, {
      body: JSON.stringify(params),
      headers: { "content-type": "application/json" },
      signal,
    });
    return await readStreamedList(response, path);
  }

  async listAssets(
    fingerprint: string,
    signal?: AbortSignal,
  ): Promise<BundleAssetListing> {
    const response = await this.#request(
      "GET",
      `/bundle/${encodeURIComponent(fingerprint)}/files`,
      { signal },
    );
    const body = await response.json() as {
      files: string[];
      executables?: string[];
      withheld?: WithheldAsset[];
    };
    return {
      files: body.files,
      executables: body.executables ?? [],
      withheld: body.withheld ?? [],
    };
  }
}

async function readStreamedList(
  response: Response,
  route: string,
): Promise<unknown[]> {
  const fail = (why: string) => new Error(`Data plane POST ${route} ${why}`);
  const items: unknown[] = [];
  let count: number | undefined;
  const take = (line: string) => {
    if (line.length === 0) return;
    if (count !== undefined) throw fail("sent a line after its trailer");
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw fail("sent a malformed line; the reply was cut off or corrupted");
    }
    const entry = parsed as Record<string, unknown> | null;
    if (entry !== null && typeof entry === "object" && "item" in entry) {
      items.push(entry.item);
    } else if (
      entry !== null && typeof entry === "object" &&
      typeof entry.count === "number"
    ) {
      count = entry.count;
    } else {
      throw fail("sent a line that is neither a record nor its trailer");
    }
  };
  // a record can span thousands of chunks: scan only each new chunk and join
  // a line's pieces once, so reading stays linear in the reply size
  let pending: string[] = [];
  if (response.body) {
    for await (
      const chunk of response.body.pipeThrough(new Utf8DecoderStream())
    ) {
      let start = 0;
      let newline = chunk.indexOf("\n");
      while (newline !== -1) {
        pending.push(chunk.slice(start, newline));
        take(pending.join(""));
        pending = [];
        start = newline + 1;
        newline = chunk.indexOf("\n", start);
      }
      if (start < chunk.length) pending.push(chunk.slice(start));
    }
  }
  take(pending.join(""));
  if (count === undefined) {
    throw fail("ended before its trailer; the reply was cut off");
  }
  if (count !== items.length) {
    throw fail(`announced ${count} records but sent ${items.length}`);
  }
  return items;
}

export function createDataPlaneFetch(
  caCerts: string[] | undefined,
  createClient: (options: Deno.CreateHttpClientOptions) => Deno.HttpClient =
    createTlsHttpClient,
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  if (!caCerts?.length) {
    return baseFetch;
  }
  const client = createClient({ caCerts });
  return (input, init) => baseFetch(input, { ...init, client });
}

/** numbers are added in order, so the first is the lowest */
function lowestOpen(open: ReadonlySet<number>): number {
  return open.values().next().value!;
}

/** resolves after `ms`, or as soon as `signal` aborts */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
  });
}

/** a fetch with connections of its own, which the shared default never has */
export function createFreshDataPlaneFetch(
  caCerts: string[] | undefined,
): DataPlaneFetch {
  const client = createTlsHttpClient(caCerts?.length ? { caCerts } : {});
  const onClient: typeof fetch = (input, init) =>
    fetch(input, { ...init, client });
  return Object.assign(onClient, { close: () => client.close() });
}

function routeUrl(baseUrl: string, route: string): URL {
  const base = new URL(baseUrl);
  if (!base.pathname.endsWith("/")) {
    base.pathname = `${base.pathname}/`;
  }
  // ./ keeps a colon in the route's first segment from parsing as a scheme
  const url = new URL(`./${route.replace(/^\/+/, "")}`, base);
  // dot segments must not carry the credential out of the base path
  if (!url.pathname.startsWith(base.pathname)) {
    throw new Error(`Data plane route ${route} leaves the base path`);
  }
  return url;
}

/**
 * A proxy's declared prefix counts only when it starts the worker's own connect
 * path, so a proxy can shorten that path but never point it elsewhere.
 */
function mountPrefix(connectedPath: string, declaredPrefix?: string): string {
  if (declaredPrefix === undefined) {
    return "/";
  }
  const prefix = declaredPrefix.replace(/\/+$/, "");
  if (!prefix.startsWith("/")) {
    return "/";
  }
  const connected = connectedPath.replace(/\/+$/, "");
  if (connected !== prefix && !connected.startsWith(`${prefix}/`)) {
    return "/";
  }
  return `${prefix}/`;
}

export function dataPlaneUrlFromConnectUrl(
  connectUrl: string,
  forwardedPrefix?: string,
): string {
  const url = new URL(connectUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = mountPrefix(url.pathname, forwardedPrefix);
  url.search = "";
  url.hash = "";
  logger.debug("Derived data plane url {url}", { url: url.href });
  return url.href;
}
