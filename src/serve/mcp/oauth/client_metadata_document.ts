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

import { z } from "zod";

export const CIMD_FETCH_TIMEOUT_MS = 5_000;
export const CIMD_MAX_BYTES = 64 * 1024;
export const CIMD_MAX_CACHE_MS = 24 * 60 * 60 * 1000;
const CIMD_DEFAULT_CACHE_MS = 5 * 60 * 1000;
const CIMD_MAX_CACHED = 100;
const CIMD_FAILURE_CACHE_MS = 60_000;

const DocumentSchema = z.object({
  client_id: z.string(),
  client_name: z.string().max(200).optional(),
  redirect_uris: z.array(z.string().max(512)).min(1).max(20),
  token_endpoint_auth_method: z.string().optional(),
});

export interface ClientMetadataDocument {
  readonly clientId: string;
  readonly clientName?: string;
  readonly redirectUris: readonly string[];
}

export type DocumentResult =
  | { readonly ok: true; readonly document: ClientMetadataDocument }
  | { readonly ok: false; readonly reason: string };

export interface ClientMetadataFetcherDeps {
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

function cacheLifeOf(header: string | null): number {
  if (header === null) return CIMD_DEFAULT_CACHE_MS;
  if (/\b(no-store|no-cache)\b/i.test(header)) return 0;
  const maxAge = /\bmax-age=(\d+)/i.exec(header);
  if (maxAge === null) return CIMD_DEFAULT_CACHE_MS;
  return Math.min(Number(maxAge[1]) * 1000, CIMD_MAX_CACHE_MS);
}

/**
 * the caller checks the URL against the allowlist before asking, so serve only
 * ever fetches what an operator listed (no redirects, a timeout and a size cap)
 */
export class ClientMetadataFetcher {
  readonly #deps: ClientMetadataFetcherDeps;
  readonly #cache = new Map<
    string,
    { document: ClientMetadataDocument; expiresAt: number }
  >();
  // a failure is kept a minute, so repeating a bad URL fetches nothing
  readonly #failures = new Map<string, { reason: string; expiresAt: number }>();

  constructor(deps: ClientMetadataFetcherDeps = {}) {
    this.#deps = deps;
  }

  async get(url: string): Promise<DocumentResult> {
    const now = this.#deps.now?.() ?? Date.now();
    const cached = this.#cache.get(url);
    if (cached !== undefined && cached.expiresAt > now) {
      return { ok: true, document: cached.document };
    }
    this.#cache.delete(url);
    const failed = this.#failures.get(url);
    if (failed !== undefined && failed.expiresAt > now) {
      return { ok: false, reason: failed.reason };
    }
    const result = await this.#fetch(url, now);
    if (!result.ok) {
      if (this.#failures.size >= CIMD_MAX_CACHED) {
        this.#failures.delete(this.#failures.keys().next().value!);
      }
      this.#failures.set(url, {
        reason: result.reason,
        expiresAt: now + CIMD_FAILURE_CACHE_MS,
      });
    } else {
      this.#failures.delete(url);
    }
    return result;
  }

  async #fetch(url: string, now: number): Promise<DocumentResult> {
    let response: Response;
    try {
      response = await (this.#deps.fetch ?? fetch)(url, {
        redirect: "error",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(
          this.#deps.timeoutMs ?? CIMD_FETCH_TIMEOUT_MS,
        ),
      });
    } catch (error) {
      return {
        ok: false,
        reason: `the client's metadata document could not be fetched: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return {
        ok: false,
        reason:
          `the client's metadata document answered HTTP ${response.status}`,
      };
    }
    const text = await readCapped(response);
    if (text === null) {
      return {
        ok: false,
        reason: "the client's metadata document is too large",
      };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return {
        ok: false,
        reason: "the client's metadata document is not JSON",
      };
    }
    const parsed = DocumentSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        reason: "the client's metadata document has no valid redirect_uris",
      };
    }
    if (parsed.data.client_id !== url) {
      return {
        ok: false,
        reason:
          "the client's metadata document names a different client_id than its URL",
      };
    }
    const document: ClientMetadataDocument = {
      clientId: url,
      ...(parsed.data.client_name !== undefined
        ? { clientName: parsed.data.client_name }
        : {}),
      redirectUris: parsed.data.redirect_uris,
    };
    const life = cacheLifeOf(response.headers.get("cache-control"));
    if (life > 0) {
      if (this.#cache.size >= CIMD_MAX_CACHED) {
        this.#cache.delete(this.#cache.keys().next().value!);
      }
      this.#cache.set(url, { document, expiresAt: now + life });
    }
    return { ok: true, document };
  }
}

async function readCapped(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > CIMD_MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}
