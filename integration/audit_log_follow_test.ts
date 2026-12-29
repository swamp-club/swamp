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

import { assertEquals } from "@std/assert";
import { followAuditLog } from "../src/cli/commands/audit_log_follow.ts";
import { AuditChainState } from "../src/domain/serve_audit/audit_chain.ts";
import { createAuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import { AuditQueryService } from "../src/domain/serve_audit/audit_query_service.ts";
import type { AuditStore } from "../src/domain/serve_audit/audit_store.ts";

const DATE = "2026-01-15";

async function storeOf(actions: readonly string[]): Promise<AuditStore> {
  const chain = new AuditChainState();
  const lines: string[] = [];
  for (const [index, action] of actions.entries()) {
    const event = createAuditEvent({
      instanceId: "inst-1",
      category: "execution",
      stage: "response",
      outcome: "success",
      action,
      resourceKind: "model",
      resourceName: "m",
      principalKind: "user",
      principalId: "user-1",
      initiatedBy: "user:user-1",
      sourceIp: "127.0.0.1",
      requestId: crypto.randomUUID(),
    });
    const timestamp = `${DATE}T10:00:0${index}.000Z`;
    lines.push(JSON.stringify(await chain.chain({ ...event, timestamp })));
  }
  const batch = new TextEncoder().encode(lines.join("\n") + "\n");
  const key = `events/${DATE}/batch.jsonl`;
  return {
    put: () => Promise.resolve(),
    get: (asked) => Promise.resolve(asked === key ? batch : null),
    list: (prefix) => Promise.resolve(key.startsWith(prefix) ? [key] : []),
    delete: () => Promise.resolve(),
  };
}

async function follow(
  limit: number,
  serve: "current" | "older",
): Promise<string[]> {
  const service = new AuditQueryService(
    await storeOf(["a", "b", "c", "d", "e"]),
  );
  const window = {
    since: `${DATE}T00:00:00.000Z`,
    until: `${DATE}T23:59:59.999Z`,
    limit,
  };
  const printed: string[] = [];
  await followAuditLog({
    openSubscription: () =>
      Promise.resolve({ events: (async function* () {})(), close: () => {} }),
    query: async (start) => {
      const result = await service.query(
        serve === "current" ? { ...window, ...start } : window,
      );
      return { ...result, events: result.events.map((e) => ({ ...e })) };
    },
    render: {
      history: (events) => printed.push(...events.map((e) => `${e.action}`)),
      truncated: () => printed.push("truncated"),
      olderServe: () => printed.push("older serve"),
      live: () => printed.push("live"),
    },
    signal: new AbortController().signal,
  });
  return printed;
}

Deno.test("followAuditLog: a current serve with more events than the limit prints the newest and no older-serve note", async () => {
  assertEquals(await follow(2, "current"), ["d", "e"]);
  assertEquals(await follow(1, "current"), ["e"]);
});

Deno.test("followAuditLog: a serve that ignores newest prints the oldest events and the older-serve note", async () => {
  assertEquals(await follow(2, "older"), ["a", "b", "older serve"]);
});

Deno.test("followAuditLog: a window that fits in the limit prints no older-serve note from either serve", async () => {
  const all = ["a", "b", "c", "d", "e"];
  assertEquals(await follow(5, "current"), all);
  assertEquals(await follow(5, "older"), all);
});
