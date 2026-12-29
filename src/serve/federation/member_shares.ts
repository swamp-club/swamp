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

import type { ModelDefinition } from "../../domain/models/model.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import {
  MAX_SHARES_PER_CHECK_IN,
  type ShareDeclaration,
  ShareDigest,
} from "../../domain/serve/share_name.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import {
  NodeLocalRunError,
  runMethodOnThisNode,
} from "../node_local_method_run.ts";
import type { DeclaredShares } from "./declared_shares.ts";

const logger = getSwampLogger(["serve", "federation", "member"]);
const collectorLogger = getSwampLogger(["serve", "federation", "share"]);

export const DEFAULT_SHARE_COLLECT_INTERVAL_MS = 60 * 60_000;

export interface ShareDocument {
  readonly digest: ShareDigest;
  readonly bytes: Uint8Array;
}

export interface MemberShares {
  /**
   * every configured share this instance has a document for; undefined until
   * the first collection, so the check-in sends no list and withdraws nothing
   */
  collect(): Promise<ReadonlyMap<string, ShareDocument> | undefined>;
  start?(): void;
  stop?(): Promise<void>;
}

/** the document's bytes, or undefined when the method wrote no such resource */
export type ShareCollector = (
  declaration: ShareDeclaration,
  signal: AbortSignal,
) => Promise<Uint8Array | undefined>;

export interface NodeLocalSharesOptions {
  /** serve.yaml's federation.share, already validated */
  readonly names: readonly string[];
  readonly declared: DeclaredShares;
  readonly collector: ShareCollector;
  readonly intervalMs?: number;
}

export interface CollectOnThisNodeOptions {
  readonly repoDir: string;
  readonly instanceId: string;
  readonly lookupModel: (
    type: ModelType,
  ) => Promise<ModelDefinition | undefined>;
  readonly timeoutMs?: number;
}

/** runs the share's collect method in this process; the last write of its resource is the document */
export function collectOnThisNode(
  options: CollectOnThisNodeOptions,
): ShareCollector {
  // a run past its timeout may still be going; a share never has two at once
  const running = new Map<string, Promise<unknown>>();
  return async (declaration, signal) => {
    const name = declaration.name.value;
    if (running.has(name)) {
      throw new NodeLocalRunError(
        `the previous collection of ${name} is still running`,
      );
    }
    const { resources } = await runMethodOnThisNode({
      onRunStarted: (run) => {
        const settled = run.then(() => {}, () => {}).finally(() => {
          if (running.get(name) === settled) running.delete(name);
        });
        running.set(name, settled);
      },
      modelType: declaration.collect.type,
      method: declaration.collect.method,
      definitionName: declaration.name.value,
      repoDir: options.repoDir,
      instanceId: options.instanceId,
      lookupModel: options.lookupModel,
      logger: collectorLogger,
      signal,
      ...(options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
    });
    const written = resources.findLast((r) =>
      r.specName === declaration.collect.resource
    );
    if (written === undefined) return undefined;
    return new TextEncoder().encode(JSON.stringify(written.content));
  };
}

/**
 * collects each configured share on this node at start and then every
 * interval, keeping only the latest documents, in memory; a failing collector
 * keeps its last document and never reaches the check-in
 */
export class NodeLocalShares implements MemberShares {
  readonly #options: NodeLocalSharesOptions;
  readonly #stopped = new AbortController();
  readonly #documents = new Map<string, ShareDocument>();
  readonly #warned = new Set<string>();
  #collected = false;
  #loop: Promise<void> | undefined;

  constructor(options: NodeLocalSharesOptions) {
    this.#options = options;
  }

  collect(): Promise<ReadonlyMap<string, ShareDocument> | undefined> {
    return Promise.resolve(
      this.#collected ? new Map(this.#documents) : undefined,
    );
  }

  start(): void {
    if (this.#loop !== undefined) return;
    this.#loop = this.#run().catch((error) => {
      logger.warn("Share collection stopped: {error}", {
        error: messageOf(error),
      });
    });
  }

  async stop(): Promise<void> {
    this.#stopped.abort();
    await this.#loop;
  }

  async collectNow(): Promise<void> {
    const names = this.#options.names.slice(0, MAX_SHARES_PER_CHECK_IN);
    let declared: ReadonlyMap<string, ShareDeclaration>;
    try {
      declared = await this.#options.declared();
    } catch (error) {
      logger.warn("Shares not collected: {error}", { error: messageOf(error) });
      return;
    }
    for (const name of names) {
      if (this.#stopped.signal.aborted) return;
      const declaration = declared.get(name);
      if (declaration === undefined) {
        this.#documents.delete(name);
        this.#warnOnce(
          `undeclared:${name}`,
          "serve.yaml shares {share}, which no installed extension declares; it is not sent",
          { share: name },
        );
        continue;
      }
      await this.#collectOne(declaration);
    }
    for (const name of [...this.#documents.keys()]) {
      if (!names.includes(name)) this.#documents.delete(name);
    }
    this.#collected = true;
  }

  async #run(): Promise<void> {
    const intervalMs = this.#options.intervalMs ??
      DEFAULT_SHARE_COLLECT_INTERVAL_MS;
    while (!this.#stopped.signal.aborted) {
      await this.collectNow();
      await this.#sleep(intervalMs);
    }
  }

  async #collectOne(declaration: ShareDeclaration): Promise<void> {
    const name = declaration.name.value;
    let bytes: Uint8Array | undefined;
    try {
      bytes = await this.#options.collector(
        declaration,
        this.#stopped.signal,
      );
    } catch (error) {
      if (this.#stopped.signal.aborted) return;
      logger.warn(
        "Share {share} was not collected, so its last document stands: {error}",
        { share: name, error: messageOf(error) },
      );
      return;
    }
    if (bytes === undefined) {
      this.#documents.delete(name);
      this.#warnOnce(
        `unwritten:${name}`,
        "Share {share}'s collect method wrote no {resource} resource; it is not sent",
        { share: name, resource: declaration.collect.resource },
      );
      return;
    }
    if (bytes.byteLength > declaration.maxBytes) {
      this.#documents.delete(name);
      this.#warnOnce(
        `too-large:${name}`,
        "Share {share} is {size} bytes, over its {max}-byte cap; it is not sent",
        { share: name, size: bytes.byteLength, max: declaration.maxBytes },
      );
      return;
    }
    this.#documents.set(name, { digest: await ShareDigest.of(bytes), bytes });
  }

  #sleep(ms: number): Promise<void> {
    const signal = this.#stopped.signal;
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done, { once: true });
    });
  }

  #warnOnce(
    key: string,
    message: string,
    properties: Record<string, unknown>,
  ): void {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    logger.warn(message, properties);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
