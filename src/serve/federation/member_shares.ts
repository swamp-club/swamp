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

import type { UnifiedDataRepository } from "../../domain/data/repositories.ts";
import type { InstanceId } from "../../domain/serve/instance_id.ts";
import {
  MAX_SHARES_PER_CHECK_IN,
  shareDataNameFor,
  type ShareDeclaration,
  ShareDigest,
} from "../../domain/serve/share_name.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import type { DeclaredShares } from "./declared_shares.ts";

const logger = getSwampLogger(["serve", "federation", "member"]);

/** a share's document as this instance would upload it: the exact bytes and their digest */
export interface ShareDocument {
  readonly digest: ShareDigest;
  readonly bytes: Uint8Array;
}

export interface MemberShares {
  /**
   * every configured share this instance has data for; undefined when the
   * data could not be read, so the check-in sends no list and withdraws nothing
   */
  collect(): Promise<ReadonlyMap<string, ShareDocument> | undefined>;
}

export interface RepoMemberSharesOptions {
  /** serve.yaml's federation.share, already validated */
  readonly names: readonly string[];
  readonly declared: DeclaredShares;
  readonly dataRepo: Pick<
    UnifiedDataRepository,
    "findAllForType" | "getContent"
  >;
  readonly instanceId: InstanceId;
}

interface Cached {
  readonly key: string;
  readonly document: ShareDocument | undefined;
}

/** reads each configured share's declared data for this instance; newest definition wins */
export class RepoMemberShares implements MemberShares {
  readonly #options: RepoMemberSharesOptions;
  readonly #cache = new Map<string, Cached>();
  readonly #warned = new Set<string>();

  constructor(options: RepoMemberSharesOptions) {
    this.#options = options;
  }

  async collect(): Promise<ReadonlyMap<string, ShareDocument> | undefined> {
    const names = this.#options.names.slice(0, MAX_SHARES_PER_CHECK_IN);
    try {
      const declared = await this.#options.declared();
      const documents = new Map<string, ShareDocument>();
      for (const name of names) {
        const declaration = declared.get(name);
        if (declaration === undefined) {
          this.#warnOnce(
            `undeclared:${name}`,
            "serve.yaml shares {share}, which no installed extension declares; it is not sent",
            { share: name },
          );
          continue;
        }
        const document = await this.#read(declaration);
        if (document !== undefined) documents.set(name, document);
      }
      return documents;
    } catch (error) {
      this.#warnOnce(
        "unreadable",
        "Shares not read this check-in, so none is sent or withdrawn: {error}",
        { error: error instanceof Error ? error.message : String(error) },
      );
      return undefined;
    }
  }

  async #read(
    declaration: ShareDeclaration,
  ): Promise<ShareDocument | undefined> {
    const name = declaration.name.value;
    const dataName = shareDataNameFor(declaration, this.#options.instanceId);
    const items = await this.#options.dataRepo.findAllForType(
      declaration.dataType,
    );
    let newest: (typeof items)[number] | undefined;
    for (const item of items) {
      if (item.data.name !== dataName || item.data.isDeleted) continue;
      if (
        newest === undefined ||
        item.data.createdAt.getTime() > newest.data.createdAt.getTime()
      ) {
        newest = item;
      }
    }
    if (newest === undefined) return undefined;
    const key = `${newest.modelId}|${newest.data.version}`;
    const cached = this.#cache.get(name);
    if (cached?.key === key) return cached.document;
    const document = await this.#document(declaration, newest);
    this.#cache.set(name, { key, document });
    return document;
  }

  async #document(
    declaration: ShareDeclaration,
    item: { modelId: string; data: { name: string; version: number } },
  ): Promise<ShareDocument | undefined> {
    const name = declaration.name.value;
    const bytes = await this.#options.dataRepo.getContent(
      declaration.dataType,
      item.modelId,
      item.data.name,
      item.data.version,
    );
    if (bytes === null) return undefined;
    if (bytes.byteLength > declaration.maxBytes) {
      this.#warnOnce(
        `too-large:${name}`,
        "Share {share} is {size} bytes, over its {max}-byte cap; it is not sent",
        { share: name, size: bytes.byteLength, max: declaration.maxBytes },
      );
      return undefined;
    }
    try {
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      this.#warnOnce(
        `not-json:${name}`,
        "Share {share}'s data is not JSON; it is not sent",
        { share: name },
      );
      return undefined;
    }
    return { digest: await ShareDigest.of(bytes), bytes };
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
