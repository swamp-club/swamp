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
import type { Definition } from "../domain/definitions/definition.ts";
import {
  type DefinitionApprovals,
  definitionDigest,
} from "../domain/models/definition_approval.ts";
import { sha256Hex } from "../domain/serve/federation_secret.ts";
import type { ModelType } from "../domain/models/model_type.ts";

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

  async approve(type: ModelType, definition: Definition): Promise<void> {
    const record = { digest: definitionDigest(type, definition) };
    await this.#store.put(
      keyOf(type, definition),
      new TextEncoder().encode(JSON.stringify(record)),
    );
  }

  async isApproved(type: ModelType, definition: Definition): Promise<boolean> {
    const bytes = await this.#store.get(keyOf(type, definition));
    if (bytes === null) return false;
    const record = ApprovalSchema.safeParse(
      JSON.parse(new TextDecoder().decode(bytes)),
    );
    return record.success &&
      record.data.digest === definitionDigest(type, definition);
  }
}

/** hashed, since a pushed definition's id is its writer's own text */
function keyOf(type: ModelType, definition: Definition): string {
  const name = JSON.stringify([type.normalized, definition.id]);
  return `${PREFIX}${sha256Hex(name)}.json`;
}
