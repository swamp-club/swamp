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

import {
  holdsValue,
  isIssuedEntry,
  type ReferenceOnlyEntry,
  type SecretReference,
} from "./secret_bag_registry.ts";
import { secretReferenceError } from "./secret_reference_errors.ts";
import type { ProbeRedactor } from "./secret_reference_check.ts";
import { currentVaultAccess } from "./run_vault_access.ts";
import { VaultSecretBag } from "./vault_secret_bag.ts";
import type { VaultService } from "./vault_service.ts";

export const LOAD_PURPOSE = "expression:vault-resolve";

export interface SecretRead {
  reference: SecretReference;
  location: string;
}

export function secretReadKey(reference: SecretReference): string {
  return `${reference.vaultName}\u0000${reference.key}`;
}

/**
 * answers a value for every reference keyed by secretReadKey, or throws naming
 * the reference that failed, never a value
 */
export interface SecretValueSource {
  read(reads: readonly SecretRead[]): Promise<ReadonlyMap<string, string>>;
}

export interface SecretScope {
  readonly within: <T>(fn: () => T) => T;
  holdsExpression(
    expression: { readonly path: string; readonly raw: string },
  ): boolean;
  holdsKeys(keys: readonly (string | number)[]): boolean;
}

function vaultServiceSource(
  vaultService: () => Promise<VaultService>,
): SecretValueSource {
  return {
    async read(reads) {
      const service = await vaultService();
      const values = new Map<string, string>();
      for (const { reference, location } of reads) {
        const { vaultName, key } = reference;
        try {
          values.set(
            secretReadKey(reference),
            await service.get(vaultName, key, LOAD_PURPOSE),
          );
        } catch (error) {
          throw secretReferenceError(
            `Failed to load secret '${key}' from vault '${vaultName}' (at ${location})`,
            error,
            reference,
          );
        }
      }
      return values;
    },
  };
}

/**
 * reads through VaultService.get inside the run's ambient vault access, so
 * grants and the workflow's vaults: list apply and a sentinel is never a grant
 */
export class SecretLoader {
  #source: SecretValueSource;
  // Unset for a loader over another source, which reads every value itself.
  #vaultService?: () => Promise<VaultService>;
  readonly #redactor?: ProbeRedactor;
  #scope?: SecretScope;

  constructor(
    vaultService: () => Promise<VaultService>,
    redactor?: ProbeRedactor,
  ) {
    this.#source = vaultServiceSource(vaultService);
    this.#vaultService = vaultService;
    this.#redactor = redactor;
  }

  static fromSource(
    source: SecretValueSource,
    redactor?: ProbeRedactor,
  ): SecretLoader {
    const loader = new SecretLoader(
      () => Promise.reject(new Error("This loader reads through its source")),
      redactor,
    );
    loader.#source = source;
    loader.#vaultService = undefined;
    return loader;
  }

  /**
   * a secret is read in the scope only where the scope holds every place it is
   * delivered to
   */
  scopedTo(scope: SecretScope | undefined): SecretLoader {
    const loader = new SecretLoader(
      this.#vaultService ??
        (() => Promise.reject(new Error("This loader reads its source"))),
      this.#redactor,
    );
    loader.#source = this.#source;
    loader.#vaultService = this.#vaultService;
    loader.#scope = scope;
    return loader;
  }

  /**
   * a failed read throws before anything is delivered, naming the vault, key
   * and location, never a value; without marked, stored data masks every value
   */
  async load(
    bag: VaultSecretBag,
    data: unknown,
    marked?: ReadonlySet<string>,
  ): Promise<VaultSecretBag> {
    const references = new Map<string, ReferenceOnlyEntry>();
    const unscoped = new Set<string>();
    const approved = new Set<string>();
    const walk = (value: unknown, keys: readonly (string | number)[]): void => {
      if (typeof value === "string") {
        for (const match of value.matchAll(VaultSecretBag.SENTINEL_PATTERN)) {
          const entry = bag.registry.entryOf(match[0]);
          if (entry && isIssuedEntry(entry) && !holdsValue(entry)) {
            references.set(match[0], entry);
            const held = this.#scope?.holdsKeys(keys) === true;
            (held ? approved : unscoped).add(secretReadKey(entry.reference));
          }
        }
      } else if (Array.isArray(value)) {
        value.forEach((item, index) => walk(item, [...keys, index]));
      } else if (value !== null && typeof value === "object") {
        for (const [key, item] of Object.entries(value)) {
          walk(item, [...keys, key]);
        }
      }
    };
    walk(data, []);
    if (references.size === 0) return bag;

    const reads = new Map<string, SecretRead>();
    for (const { reference, location } of references.values()) {
      const id = secretReadKey(reference);
      if (!reads.has(id)) reads.set(id, { reference, location });
    }
    const scope = this.#scope;
    const own = [...reads].filter(([id]) => unscoped.has(id));
    const scoped = [...reads].filter(([id]) => !unscoped.has(id));
    const read = await this.#read(bag, new Map(own));
    // one named in an approved place too must also be allowed there
    for (const [id, { reference, location }] of own) {
      if (scope === undefined || !approved.has(id)) continue;
      const { vaultName, key } = reference;
      try {
        await scope.within(() =>
          currentVaultAccess()?.check(vaultName, "read", "get", key)
        );
      } catch (error) {
        throw secretReferenceError(
          `Failed to load secret '${key}' from vault '${vaultName}' (at ${location})`,
          error,
          reference,
        );
      }
    }
    if (scope !== undefined && scoped.length > 0) {
      const more = await scope.within(() => this.#read(bag, new Map(scoped)));
      for (const [id, value] of more) read.set(id, value);
    }
    const values = new Map<string, string>();
    for (const id of reads.keys()) {
      const value = read.get(id);
      if (value === undefined) {
        const { reference, location: where } = reads.get(id)!;
        throw new Error(
          `Failed to load secret '${reference.key}' from vault '${reference.vaultName}' (at ${where}): no value was returned`,
        );
      }
      if (marked === undefined || marked.has(id)) {
        this.#redactor?.addSecret(value);
      } else {
        this.#redactor?.addShownSecret(value);
      }
    }
    for (const [sentinel, { reference }] of references) {
      values.set(sentinel, read.get(secretReadKey(reference))!);
    }
    return bag.withLoaded(values);
  }

  async #read(
    bag: VaultSecretBag,
    reads: ReadonlyMap<string, SecretRead>,
  ): Promise<Map<string, string>> {
    const read = new Map<string, string>();
    if (this.#vaultService !== undefined) {
      const probed = new Map<string, string>();
      for (const [id, { reference }] of reads) {
        const value = bag.registry.takeProbedValue(reference);
        if (value !== undefined) probed.set(id, value);
      }
      if (probed.size > 0) {
        const service = await this.#vaultService();
        for (const [id, value] of probed) {
          const { reference, location } = reads.get(id)!;
          const { vaultName, key } = reference;
          try {
            await service.recordDelivery(vaultName, key, LOAD_PURPOSE);
          } catch (error) {
            throw secretReferenceError(
              `Failed to load secret '${key}' from vault '${vaultName}' (at ${location})`,
              error,
              reference,
            );
          }
          read.set(id, value);
        }
      }
    }
    const unread = [...reads].filter(([id]) => !read.has(id));
    if (unread.length > 0) {
      const values = await this.#source.read(unread.map(([, r]) => r));
      for (const [id] of unread) {
        const value = values.get(id);
        if (value !== undefined) read.set(id, value);
      }
    }
    return read;
  }
}
