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

import "../src/domain/models/models.ts";
import { assert, assertEquals } from "@std/assert";
import { Ceiling } from "../src/domain/access/ceiling.ts";
import { IntegrationDirectory } from "../src/domain/access/integration_directory.ts";
import type { Integration } from "../src/domain/models/access/integration_model.ts";
import { createRecordLock } from "../src/serve/deps.ts";
import { IntegrationStore } from "../src/serve/integration_store.ts";
import { withServeRepo } from "./serve_request_harness.ts";

function integration(overrides: Partial<Integration> = {}): Integration {
  return {
    id: "mcp-local",
    name: "A local MCP client",
    credentialHash: `sha256:${"a".repeat(64)}`,
    ceiling: {
      version: 1,
      ceiling: [{ actions: ["read"], resource: "workflow:*" }],
    },
    ceilingDigest: "sha256:digest",
    state: "active",
    createdAt: new Date().toISOString(),
    mcpOAuthEntry: "local",
    ...overrides,
  };
}

Deno.test("IntegrationStore: creates one record the directory reads, and returns an existing one untouched", async () => {
  await withServeRepo(async (repo) => {
    const directory = new IntegrationDirectory(
      repo.repoContext.unifiedDataRepo,
      { eventBus: repo.repoContext.eventBus },
    );
    await directory.reload();
    try {
      const store = new IntegrationStore({
        repoDir: repo.repoDir,
        repoContext: repo.repoContext,
        lock: createRecordLock(
          repo.repoDir,
          repo.repoContext,
          repo.datastoreConfig,
          undefined,
          undefined,
        ),
        directory,
      });
      assertEquals(await store.read("mcp-local"), null);
      const [a, b] = await Promise.all([
        store.createIfAbsent(integration()),
        store.createIfAbsent(integration({ name: "second writer" })),
      ]);
      assertEquals(a.kind, "created");
      assertEquals(
        b.kind,
        "created",
        "one in-process create serves both callers",
      );
      const again = await store.createIfAbsent(integration({ name: "later" }));
      assertEquals(again.kind, "existing");
      assertEquals(again.integration.name, "A local MCP client");
      assertEquals((await store.read("mcp-local"))?.mcpOAuthEntry, "local");
      const standing = directory.standingOf("mcp-local");
      assert(standing.kind === "active", standing.kind);
    } finally {
      await directory.dispose();
    }
  });
});

Deno.test("IntegrationStore: narrowMcpCeiling narrows a serve-owned integration, never widens, and never writes an operator's", async () => {
  await withServeRepo(async (repo) => {
    const directory = new IntegrationDirectory(
      repo.repoContext.unifiedDataRepo,
      { eventBus: repo.repoContext.eventBus },
    );
    await directory.reload();
    const narrowed: string[] = [];
    directory.onNarrowed((changes) =>
      narrowed.push(...changes.map((c) => c.id))
    );
    try {
      const store = new IntegrationStore({
        repoDir: repo.repoDir,
        repoContext: repo.repoContext,
        lock: createRecordLock(
          repo.repoDir,
          repo.repoContext,
          repo.datastoreConfig,
          undefined,
          undefined,
        ),
        directory,
      });
      const wide = Ceiling.parse({
        version: 1,
        ceiling: [{ actions: ["read", "run"], resource: "workflow:*" }],
      });
      const deploy = Ceiling.parse({
        version: 1,
        ceiling: [{ actions: ["read"], resource: "workflow:deploy" }],
      });
      await store.createIfAbsent(integration({ ceiling: wide.toDocument() }));
      await store.createIfAbsent(
        integration({ id: "mcp-ops", mcpOAuthEntry: undefined }),
      );
      assertEquals(
        (await store.narrowMcpCeiling("mcp-missing", "missing", deploy)).kind,
        "absent",
      );
      assertEquals(
        (await store.narrowMcpCeiling("mcp-ops", "ops", deploy)).kind,
        "not_owned",
      );
      assertEquals(
        (await store.narrowMcpCeiling("mcp-local", "other", deploy)).kind,
        "not_owned",
      );

      const out = await store.narrowMcpCeiling("mcp-local", "local", deploy);
      assertEquals(out.kind, "narrowed");
      const stored = await store.read("mcp-local");
      assertEquals(stored?.ceiling, deploy.toDocument());
      assertEquals(stored?.ceilingDigest, await deploy.digest());
      assertEquals(stored?.previousCeilingDigest, "sha256:digest");
      const standing = directory.standingOf("mcp-local");
      assert(standing.kind === "active" && standing.ceiling.equals(deploy));
      assertEquals(narrowed, ["mcp-local"]);

      assertEquals(
        (await store.narrowMcpCeiling("mcp-local", "local", wide)).kind,
        "unchanged",
        "a wider ceiling never widens it",
      );
      assertEquals(
        (await store.read("mcp-local"))?.ceiling,
        deploy.toDocument(),
      );
      const prefix = Ceiling.parse({
        version: 1,
        ceiling: [{ actions: ["read"], resource: "workflow:a*" }],
      });
      await store.createIfAbsent(
        integration({
          id: "mcp-other",
          mcpOAuthEntry: "other",
          ceiling: prefix.toDocument(),
        }),
      );
      const redundant = Ceiling.parse({
        version: 1,
        ceiling: [
          { actions: ["read"], resource: "workflow:a*" },
          { actions: ["read"], resource: "workflow:ab" },
        ],
      });
      assert(!prefix.intersect(redundant).equals(prefix));
      assertEquals(
        (await store.narrowMcpCeiling("mcp-other", "other", redundant)).kind,
        "unchanged",
        "a ceiling allowing the same, written differently, writes nothing",
      );
      assertEquals(narrowed, ["mcp-local"]);
      assertEquals(
        (await store.read("mcp-ops"))?.ceiling,
        integration().ceiling,
      );
    } finally {
      await directory.dispose();
    }
  });
});
