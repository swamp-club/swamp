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

import type { CommitJSON } from "../../domain/datastore_v3/commit.ts";
import type { CommitChange } from "../../domain/datastore_v3/commit_store.ts";
import {
  type ObservedBaseEntry,
  observedBaseEntryToJSON,
} from "../../domain/datastore_v3/observed_base.ts";
import type { ObservedBaseFileRows } from "../../infrastructure/datastore_v3/sqlite_commit_store.ts";
import type { FolderPort } from "./head_base_driver.ts";
import { type FoldGeneration, HeadBaseFolder } from "./head_base_fold.ts";

export type FoldRequest =
  | { readonly op: "open"; readonly dir: string; readonly namespace: string }
  | { readonly op: "beginSeed" }
  | {
    readonly op: "addSeed";
    readonly namespace: string;
    readonly entries: readonly Record<string, unknown>[];
  }
  | {
    readonly op: "finishSeed";
    readonly point: number;
    readonly rows: ObservedBaseFileRows;
  }
  | {
    readonly op: "append";
    readonly changes: readonly {
      readonly cursor: number;
      readonly commit: CommitJSON;
    }[];
  }
  | { readonly op: "fold" }
  | { readonly op: "close" };

/** how long a closing Worker may take to close its stores before it is ended */
const CLOSE_GRACE_MS = 2_000;

export class InProcessFolder implements FolderPort {
  readonly #folder: HeadBaseFolder;

  constructor(dir: string, namespace: string) {
    this.#folder = new HeadBaseFolder(dir, namespace);
  }

  beginSeed(): Promise<void> {
    this.#folder.beginSeed();
    return Promise.resolve();
  }
  addSeed(entries: readonly ObservedBaseEntry[]): Promise<void> {
    this.#folder.addSeed(entries);
    return Promise.resolve();
  }
  finishSeed(point: number, rows: ObservedBaseFileRows): Promise<void> {
    return this.#folder.finishSeed(point, rows);
  }
  append(changes: readonly CommitChange[]): Promise<void> {
    return this.#folder.append(changes);
  }
  fold(): Promise<FoldGeneration> {
    return this.#folder.fold();
  }
  close(): Promise<void> {
    return this.#folder.close();
  }
}

/**
 * The folder in a Worker of its own, so a fold never runs on serve's event
 * loop. Closing ends the Worker after a short grace and rejects whatever it
 * was doing, so a lease take never waits on a fold.
 */
export class WorkerFolder implements FolderPort {
  readonly #worker: Worker;
  readonly #namespace: string;
  readonly #pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  readonly #loaded: Promise<void>;
  #next = 0;
  #closed: Promise<void> | undefined;

  constructor(dir: string, namespace: string) {
    this.#namespace = namespace;
    this.#worker = new Worker(
      new URL("./head_base_fold_worker.ts", import.meta.url),
      { type: "module" },
    );
    let loaded!: () => void;
    this.#loaded = new Promise((resolve) => loaded = resolve);
    this.#worker.onmessage = (event: MessageEvent) => {
      const data = event.data as {
        kind?: string;
        id?: number;
        result?: unknown;
        error?: string;
      };
      if (data.kind === "loaded") {
        loaded();
        return;
      }
      const waiting = this.#pending.get(data.id!);
      if (waiting === undefined) return;
      this.#pending.delete(data.id!);
      if (data.error !== undefined) waiting.reject(new Error(data.error));
      else waiting.resolve(data.result);
    };
    this.#worker.onerror = (event) => {
      event.preventDefault();
      this.#failAll(
        new Error(`The head-base fold Worker failed: ${event.message}`),
      );
    };
    this.#post({ op: "open", dir, namespace }).catch(() => {});
  }

  async #post(request: FoldRequest): Promise<unknown> {
    if (this.#closed !== undefined && request.op !== "close") {
      throw new Error("The head-base fold Worker is closed");
    }
    await this.#loaded;
    const id = this.#next++;
    return await new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#worker.postMessage({ id, request });
    });
  }

  #failAll(error: Error): void {
    for (const waiting of this.#pending.values()) waiting.reject(error);
    this.#pending.clear();
  }

  async beginSeed(): Promise<void> {
    await this.#post({ op: "beginSeed" });
  }
  async addSeed(entries: readonly ObservedBaseEntry[]): Promise<void> {
    await this.#post({
      op: "addSeed",
      namespace: this.#namespace,
      entries: entries.map(observedBaseEntryToJSON),
    });
  }
  async finishSeed(point: number, rows: ObservedBaseFileRows): Promise<void> {
    await this.#post({ op: "finishSeed", point, rows });
  }
  async append(changes: readonly CommitChange[]): Promise<void> {
    await this.#post({
      op: "append",
      changes: changes.map((change) => ({
        cursor: change.cursor,
        commit: change.commit.toJSON(),
      })),
    });
  }
  async fold(): Promise<FoldGeneration> {
    return await this.#post({ op: "fold" }) as FoldGeneration;
  }

  close(): Promise<void> {
    this.#closed ??= this.#close();
    return this.#closed;
  }

  async #close(): Promise<void> {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const waiting of pending) {
      waiting.reject(new Error("The head-base fold was stopped"));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#post({ op: "close" }),
        new Promise((resolve) => timer = setTimeout(resolve, CLOSE_GRACE_MS)),
      ]).catch(() => {});
    } finally {
      clearTimeout(timer);
      this.#failAll(new Error("The head-base fold was stopped"));
      this.#worker.terminate();
    }
  }
}
