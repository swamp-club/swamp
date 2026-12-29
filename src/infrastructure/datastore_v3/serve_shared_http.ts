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

import { processRuntimeSlot } from "../runtime/process_runtime.ts";

/**
 * one connection to a serve that every client of the process shares, so a
 * command pays one handshake; a client's close never closes it, the process's
 * teardown does
 */
export class SharedServeHttp {
  readonly #make: () => Deno.HttpClient;
  #current: Deno.HttpClient | undefined;
  readonly #inFlight = new Map<Deno.HttpClient, number>();
  readonly #retired = new Set<Deno.HttpClient>();
  #closed = false;
  #warming: Promise<void> | undefined;
  #stopWarming: AbortController | undefined;

  constructor(make: () => Deno.HttpClient) {
    this.#make = make;
  }

  /** the connection a request goes on, held until settle */
  take(): Deno.HttpClient {
    if (this.#closed) {
      throw new Error("The shared connection to serve is closed");
    }
    this.#current ??= this.#make();
    const client = this.#current;
    this.#inFlight.set(client, (this.#inFlight.get(client) ?? 0) + 1);
    return client;
  }

  settle(client: Deno.HttpClient): void {
    const left = (this.#inFlight.get(client) ?? 1) - 1;
    if (left > 0) {
      this.#inFlight.set(client, left);
      return;
    }
    this.#inFlight.delete(client);
    if (this.#retired.delete(client)) client.close();
  }

  /** the next request opens a fresh connection; requests on this one finish */
  retire(client: Deno.HttpClient): void {
    if (client !== this.#current) return;
    this.#current = undefined;
    if (this.#inFlight.has(client)) this.#retired.add(client);
    else client.close();
  }

  /**
   * opens the connection with a request whose answer nobody reads, so the
   * command's first real request finds it open; never awaited ahead of one
   */
  warm(
    url: string,
    headers: Readonly<Record<string, string>>,
    timeoutMs: number,
  ): void {
    if (this.#closed || this.#warming !== undefined) return;
    let client: Deno.HttpClient;
    try {
      client = this.take();
    } catch {
      // an unreadable cert store fails here: the first real request reports it
      return;
    }
    const stop = new AbortController();
    this.#stopWarming = stop;
    this.#warming = fetch(url, {
      client,
      headers,
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(timeoutMs)]),
    }).then(async (response) => {
      await response.body?.cancel();
    }).catch(() => {}).finally(() => this.settle(client));
  }

  /** at teardown, after every user of the connection has finished */
  async close(): Promise<void> {
    this.#stopWarming?.abort();
    await this.#warming;
    this.#closed = true;
    const clients = new Set([...this.#retired]);
    if (this.#current !== undefined) clients.add(this.#current);
    this.#current = undefined;
    this.#retired.clear();
    this.#inFlight.clear();
    for (const client of clients) client.close();
  }
}

const sharedServeHttpState = processRuntimeSlot<{
  readonly byServe: Map<string, SharedServeHttp>;
}>(() => ({ byServe: new Map() }));

export function sharedServeHttpFor(
  serverUrl: string,
  caCerts: readonly string[] | undefined,
): SharedServeHttp {
  const key = JSON.stringify([serverUrl, caCerts ?? []]);
  const byServe = sharedServeHttpState().byServe;
  let shared = byServe.get(key);
  if (shared === undefined) {
    const certs = caCerts === undefined ? undefined : [...caCerts];
    shared = new SharedServeHttp(() =>
      Deno.createHttpClient(certs !== undefined ? { caCerts: certs } : {})
    );
    byServe.set(key, shared);
  }
  return shared;
}

/** serve's health route under the serve URL's own path, as requests' routes are */
export function serveHealthUrl(serverUrl: string): string {
  return `${serverUrl.replace(/\/+$/, "")}/health`;
}

/** once the process's serve traffic has ended */
export async function closeSharedServeHttp(): Promise<void> {
  const byServe = sharedServeHttpState().byServe;
  const closing = [...byServe.values()];
  byServe.clear();
  await Promise.all(closing.map((shared) => shared.close()));
}
