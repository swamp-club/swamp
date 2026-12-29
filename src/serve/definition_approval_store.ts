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
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import { sha256Hex } from "../domain/serve/federation_secret.ts";
import type {
  DefinitionApprovals,
  DefinitionContent,
} from "../domain/vaults/run_scope_ports.ts";

const PREFIX = "definition-approvals/";

const ApprovalSchema = z.object({ digest: z.string() });

/**
 * one record per definition, the last content an admin saved, so an earlier
 * version is not approved by having once been. No data request reaches it
 */
export class ControlPlaneDefinitionApprovals implements DefinitionApprovals {
  readonly #store: ControlPlaneStore;

  constructor(store: ControlPlaneStore) {
    this.#store = store;
  }

  async approve(content: DefinitionContent): Promise<void> {
    const record = { digest: content.digest };
    await this.#store.put(
      keyOf(content),
      new TextEncoder().encode(JSON.stringify(record)),
    );
  }

  async revoke(definition: Omit<DefinitionContent, "digest">): Promise<void> {
    await this.#store.delete(keyOf(definition));
  }

  async isApproved(content: DefinitionContent): Promise<boolean> {
    const bytes = await this.#store.get(keyOf(content));
    if (bytes === null) return false;
    let record: unknown;
    try {
      record = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return false;
    }
    const parsed = ApprovalSchema.safeParse(record);
    return parsed.success && parsed.data.digest === content.digest;
  }
}

/** hashed, since a pushed definition's id is its writer's own text */
function keyOf(content: Omit<DefinitionContent, "digest">): string {
  const name = JSON.stringify([content.type, content.id]);
  return `${PREFIX}${sha256Hex(name)}.json`;
}
