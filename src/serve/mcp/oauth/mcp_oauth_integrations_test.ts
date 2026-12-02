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

import { assert, assertEquals } from "@std/assert";
import { Ceiling } from "../../../domain/access/ceiling.ts";
import type { IntegrationStanding } from "../../../domain/access/integration_directory.ts";
import { McpOAuthClientPolicy } from "../../../domain/access/mcp_oauth_client_policy.ts";
import type { Integration } from "../../../domain/models/access/integration_model.ts";
import { McpOAuthIntegrations } from "./mcp_oauth_integrations.ts";

const CEILING = Ceiling.parse({
  version: 1,
  ceiling: [{ resource: "workflow:*", actions: ["read"] }],
});

class MemoryStore {
  records = new Map<string, Integration>();
  creates = 0;
  read(id: string) {
    return Promise.resolve(this.records.get(id) ?? null);
  }
  createIfAbsent(integration: Integration) {
    const existing = this.records.get(integration.id);
    if (existing) {
      return Promise.resolve({
        kind: "existing" as const,
        integration: existing,
      });
    }
    this.creates++;
    this.records.set(integration.id, integration);
    return Promise.resolve({ kind: "created" as const, integration });
  }
  narrowed: Array<{ id: string; entry: string; ceiling: Ceiling }> = [];
  failFor = new Set<string>();
  narrowMcpCeiling(id: string, entry: string, ceiling: Ceiling) {
    this.narrowed.push({ id, entry, ceiling });
    if (this.failFor.has(id)) return Promise.reject(new Error("lock lost"));
    const record = this.records.get(id);
    if (record === undefined) {
      return Promise.resolve({ kind: "absent" as const });
    }
    const integration = { ...record, ceiling: ceiling.toDocument() };
    this.records.set(id, integration);
    return Promise.resolve({ kind: "narrowed" as const, integration });
  }
}

function rig(standing: (id: string) => IntegrationStanding) {
  const store = new MemoryStore();
  const created: Integration[] = [];
  const narrowed: Integration[] = [];
  const integrations = new McpOAuthIntegrations({
    store,
    standingOf: standing,
    onCreated: (i) => created.push(i),
    onNarrowed: (i) => narrowed.push(i),
  });
  const entry = McpOAuthClientPolicy.parse({ clients: [{ builtin: "claude" }] })
    .entryNamed("claude")!;
  return { store, created, narrowed, integrations, entry };
}

const active = (): IntegrationStanding => ({
  kind: "active",
  ceiling: CEILING,
});

Deno.test("McpOAuthIntegrations.ensure: creates the entry's integration once, marked as serve's own", async () => {
  const { store, created, integrations, entry } = rig(active);
  const first = await integrations.ensure(entry, CEILING);
  const second = await integrations.ensure(entry, CEILING);
  assert(first.ok && second.ok);
  assertEquals(first.id, "mcp-claude");
  assertEquals(store.creates, 1);
  assertEquals(created.length, 1);
  const record = store.records.get("mcp-claude")!;
  assertEquals(record.mcpOAuthEntry, "claude");
  assertEquals(record.name, "Claude");
  assertEquals(record.state, "active");
  assert(record.credentialHash.startsWith("sha256:"));
});

Deno.test("McpOAuthIntegrations.ensure: an operator's integration under that id is never taken over", async () => {
  const { store, integrations, entry } = rig(active);
  store.records.set("mcp-claude", {
    id: "mcp-claude",
    name: "Something else",
    credentialHash: `sha256:${"a".repeat(64)}`,
    ceiling: CEILING.toDocument(),
    ceilingDigest: "sha256:x",
    state: "active",
    createdAt: new Date().toISOString(),
  });
  const result = await integrations.ensure(entry, CEILING);
  assert(!result.ok);
  assertEquals(result.code, "integration_taken");
});

Deno.test("McpOAuthIntegrations.ensure: a revoked app is refused, from the record or the directory", async () => {
  const fromRecord = rig(active);
  fromRecord.store.records.set("mcp-claude", {
    id: "mcp-claude",
    name: "Claude",
    credentialHash: `sha256:${"a".repeat(64)}`,
    ceiling: CEILING.toDocument(),
    ceilingDigest: "sha256:x",
    state: "revoked",
    createdAt: new Date().toISOString(),
    mcpOAuthEntry: "claude",
  });
  const a = await fromRecord.integrations.ensure(fromRecord.entry, CEILING);
  assert(!a.ok);
  assertEquals(a.code, "client_revoked");

  const fromDirectory = rig(() => ({ kind: "revoked" }));
  const b = await fromDirectory.integrations.ensure(
    fromDirectory.entry,
    CEILING,
  );
  assert(!b.ok);
  assertEquals(b.code, "client_revoked");
});

Deno.test("McpOAuthIntegrations.ensure: a directory still loading answers integration_unknown", async () => {
  const { integrations, entry } = rig(() => ({ kind: "unknown" }));
  const result = await integrations.ensure(entry, CEILING);
  assert(!result.ok);
  assertEquals(result.code, "integration_unknown");
});

Deno.test("McpOAuthIntegrations.ensure: answers the integration's live ceiling, not the one it was created with", async () => {
  const narrower = Ceiling.parse({
    version: 1,
    ceiling: [{ resource: "workflow:deploy", actions: ["read"] }],
  });
  const { integrations, entry } = rig(() => ({
    kind: "active",
    ceiling: narrower,
  }));
  const result = await integrations.ensure(entry, CEILING);
  assert(result.ok);
  assert(result.ceiling.equals(narrower));
});

Deno.test("McpOAuthIntegrations.applyPolicy: narrows every entry's integration to its ceiling, and one failure leaves the others narrowed", async () => {
  const { store, narrowed, integrations, entry } = rig(active);
  await integrations.ensure(entry, CEILING);
  const deploy = Ceiling.parse({
    version: 1,
    ceiling: [{ resource: "workflow:deploy", actions: ["read"] }],
  });
  const policy = McpOAuthClientPolicy.parse({
    clients: [
      { builtin: "claude" },
      { builtin: "chatgpt" },
      { builtin: "local" },
    ],
    "default-ceiling": deploy.toDocument(),
  });
  store.failFor.add("mcp-chatgpt");
  await integrations.applyPolicy(policy);
  assertEquals(
    store.narrowed.map((n) => n.id),
    policy.entries.map((e) => `mcp-${e.name}`),
  );
  assert(store.narrowed.every((n) => n.ceiling.equals(deploy)));
  assertEquals(narrowed.map((i) => i.id), ["mcp-claude"]);
});
