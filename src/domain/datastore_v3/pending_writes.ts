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

import type { OutboxEntry } from "./commit_outbox.ts";
import { finalKeyStates } from "./materialisation.ts";
import type { PutOp } from "./op.ts";
import { dataNameOfKey } from "./recovery_scope.ts";

/** a pending key's last change: the put that will land, or null to remove */
export interface PendingChange {
  readonly sequence: number;
  readonly put: PutOp | null;
}

/**
 * what the outbox has yet to land: entries marked offline, whatever their
 * writer, in the order the flush sends them; a prepared entry may still drop
 * until outbox recovery settles it, and rejected, quarantined and abandoned
 * entries never land, so none of those is pending
 */
export class PendingWrites {
  readonly #changes = new Map<string, PendingChange>();
  readonly #names = new Set<string>();
  readonly #units = new Set<string>();

  private constructor() {}

  static none(): PendingWrites {
    return new PendingWrites();
  }

  static of(entries: readonly OutboxEntry[]): PendingWrites {
    const pending = new PendingWrites();
    const landing = entries
      .filter((entry) =>
        entry.abandonedAt === undefined && entry.state === "offline"
      )
      .sort((a, b) => a.sequence - b.sequence);
    for (const entry of landing) {
      pending.#units.add(entry.unitId);
      const namespace = entry.commit.namespace;
      for (const change of finalKeyStates(entry.commit)) {
        const key = change.key.toString();
        pending.#changes.set(entryKey(namespace, key), {
          sequence: entry.sequence,
          put: change.put,
        });
        const name = dataNameOfKey(key);
        if (name !== undefined) {
          pending.#names.add(
            entryKey(
              namespace,
              `data/${name.type}/${name.modelId}/${name.name}`,
            ),
          );
        }
      }
    }
    return pending;
  }

  get size(): number {
    return this.#changes.size;
  }

  /** the change the flush will land last on `key`, if any */
  changeOf(namespace: string, key: string): PendingChange | undefined {
    return this.#changes.get(entryKey(namespace, key));
  }

  /** every key a pending entry of `namespace` changes */
  *keysOf(namespace: string): Iterable<string> {
    const prefix = entryKey(namespace, "");
    for (const key of this.#changes.keys()) {
      if (key.startsWith(prefix)) yield key.slice(prefix.length);
    }
  }

  /** whether a pending change lies under the `data/<type>/<id>/<name>` prefix */
  hasName(namespace: string, prefix: string): boolean {
    return this.#names.has(entryKey(namespace, prefix));
  }

  /** a journal row of one of these units is a pending entry's, not in doubt */
  holdsUnit(unitId: string): boolean {
    return this.#units.has(unitId);
  }
}

function entryKey(namespace: string, key: string): string {
  return `${namespace}\0${key}`;
}
