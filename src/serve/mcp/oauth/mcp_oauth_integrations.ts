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

import type { Ceiling } from "../../../domain/access/ceiling.ts";
import {
  type McpOAuthClientEntry,
  mcpOAuthIntegrationId,
} from "../../../domain/access/mcp_oauth_client_policy.ts";
import { generateIntegrationCredential } from "../../../domain/access/integration_credential.ts";
import type { Integration } from "../../../domain/models/access/integration_model.ts";
import type { IntegrationStanding } from "../../../domain/access/integration_directory.ts";

export interface McpOAuthIntegrationStore {
  read(id: string): Promise<Integration | null>;
  createIfAbsent(
    integration: Integration,
  ): Promise<{ kind: "created" | "existing"; integration: Integration }>;
}

export interface McpOAuthIntegrationsDeps {
  readonly store: McpOAuthIntegrationStore;
  readonly standingOf: (id: string) => IntegrationStanding;
  readonly now?: () => number;
  readonly onCreated?: (integration: Integration) => void;
}

export type EnsuredIntegration =
  | { readonly ok: true; readonly id: string; readonly ceiling: Ceiling }
  | {
    readonly ok: false;
    readonly code:
      | "integration_taken"
      | "client_revoked"
      | "integration_unknown";
    readonly message: string;
  };

/**
 * one integration per allowlist entry, whoever signs in and however the app
 * registered; revoking it stops that app
 */
export class McpOAuthIntegrations {
  readonly #deps: McpOAuthIntegrationsDeps;

  constructor(deps: McpOAuthIntegrationsDeps) {
    this.#deps = deps;
  }

  async ensure(
    entry: McpOAuthClientEntry,
    ceiling: Ceiling,
  ): Promise<EnsuredIntegration> {
    const id = mcpOAuthIntegrationId(entry.name);
    let record = await this.#deps.store.read(id);
    if (record === null) {
      const nowMs = this.#deps.now?.() ?? Date.now();
      // nobody holds this credential, so the link routes never accept it
      const unused = await generateIntegrationCredential(id);
      const outcome = await this.#deps.store.createIfAbsent({
        id,
        name: entry.displayName,
        credentialHash: unused.hash,
        ceiling: ceiling.toDocument(),
        ceilingDigest: await ceiling.digest(),
        state: "active",
        createdAt: new Date(nowMs).toISOString(),
        mcpOAuthEntry: entry.name,
      });
      record = outcome.integration;
      if (outcome.kind === "created") this.#deps.onCreated?.(record);
    }
    if (record.mcpOAuthEntry !== entry.name) {
      return {
        ok: false,
        code: "integration_taken",
        message:
          `The integration ${id} was registered by an operator, so this serve won't use it for the MCP client ${entry.name}; rename the allowlist entry or revoke that integration`,
      };
    }
    if (record.state === "revoked") {
      return {
        ok: false,
        code: "client_revoked",
        message:
          `${entry.displayName} was revoked on this serve (integration ${id}), so it can't sign in`,
      };
    }
    const standing = this.#deps.standingOf(id);
    if (standing.kind === "revoked") {
      return {
        ok: false,
        code: "client_revoked",
        message:
          `${entry.displayName} was revoked on this serve (integration ${id}), so it can't sign in`,
      };
    }
    if (standing.kind !== "active") {
      return {
        ok: false,
        code: "integration_unknown",
        message:
          "This serve is still loading its integrations; try signing in again shortly",
      };
    }
    return { ok: true, id, ceiling: standing.ceiling };
  }
}
