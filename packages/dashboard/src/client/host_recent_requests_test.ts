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

import { assertEquals, assertRejects } from "@std/assert";
import {
  DENIAL_PAGE_SIZE,
  readRecentRequests,
  RECENT_REQUEST_COUNT,
  refusalReason,
} from "./host_recent_requests.ts";
import type { AuditEvent } from "./useAuditStream.ts";

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);

function at(secondsAgo: number): string {
  return new Date(NOW - secondsAgo * 1000).toISOString();
}

function response(
  n: number,
  overrides: Partial<AuditEvent> = {},
): AuditEvent {
  return {
    id: `e${n}`,
    timestamp: at(1000 - n),
    instanceId: "root",
    category: "admin",
    stage: "response",
    outcome: "success",
    action: "workspace.suspend",
    resourceKind: "workspace",
    resourceName: "web",
    principalKind: "user",
    principalId: "alice",
    initiatedBy: "alice",
    sourceIp: "127.0.0.1",
    requestId: `r${n}`,
    ...overrides,
  };
}

function denialOf(
  row: AuditEvent,
  overrides: Partial<AuditEvent> = {},
): AuditEvent {
  return {
    ...row,
    id: `d-${row.id}`,
    category: "access",
    outcome: "denied",
    action: "admin",
    detail: "unauthorized",
    decision: {
      action: "admin",
      resourceKind: "workspace",
      resourceName: row.resourceName,
      effect: "deny",
      grantId: null,
    },
    ...overrides,
  };
}

/** answers the lifecycle query with newest, oldest first as the root sends a page, and the denial query with denials */
function root(
  rows: AuditEvent[],
  denials: AuditEvent[] | Error = [],
  denialCursor?: string,
  denialsTruncated = false,
) {
  const calls: Record<string, unknown>[] = [];
  const request = (type: string, payload?: Record<string, unknown>) => {
    assertEquals(type, "audit.query");
    calls.push(payload ?? {});
    if (payload?.category === "access") {
      if (denials instanceof Error) return Promise.reject(denials);
      return Promise.resolve({
        events: denials,
        total: denials.length,
        cursor: denialCursor,
        ...(denialsTruncated ? { truncated: true } : {}),
      });
    }
    const limit = payload?.limit as number;
    return Promise.resolve({
      events: rows.slice(-limit),
      total: rows.length,
      cursor: rows.length > limit ? rows[rows.length - limit].id : undefined,
    });
  };
  return { request, calls };
}

Deno.test("readRecentRequests: asks for the five newest lifecycle requests of the last 24 hours, newest first", async () => {
  const rows = [1, 2, 3, 4, 5, 6, 7].map((n) => response(n));
  const { request, calls } = root(rows);
  const recent = await readRecentRequests(request, NOW);
  assertEquals(calls, [{
    actions: [
      "workspace.create",
      "workspace.suspend",
      "workspace.resume",
      "workspace.delete",
    ],
    since: new Date(NOW - 24 * 60 * 60 * 1000).toISOString(),
    limit: RECENT_REQUEST_COUNT,
    newest: true,
  }]);
  assertEquals(recent.requests.map((r) => r.id), [
    "e7",
    "e6",
    "e5",
    "e4",
    "e3",
  ]);
  assertEquals(recent.requests[0], {
    id: "e7",
    timestamp: rows[6].timestamp,
    request: "workspace.suspend",
    workspace: "web",
    result: { kind: "allowed" },
  });
});

Deno.test("readRecentRequests: reads no denials when every request was allowed", async () => {
  const { request, calls } = root([response(1), response(2)]);
  await readRecentRequests(request, NOW);
  assertEquals(calls.length, 1);
});

Deno.test("readRecentRequests: joins a failed request to the denial its request wrote", async () => {
  const allowed = response(1);
  const refused = response(2, { outcome: "failure" });
  const failed = response(3, { outcome: "failure" });
  const { request, calls } = root(
    [allowed, refused, failed],
    [denialOf(refused)],
  );
  const recent = await readRecentRequests(request, NOW);
  assertEquals(calls[1], {
    actions: ["write", "admin"],
    category: "access",
    outcome: "denied",
    since: new Date(Date.parse(refused.timestamp) - 5000).toISOString(),
    until: failed.timestamp,
    limit: DENIAL_PAGE_SIZE,
    newest: true,
  });
  assertEquals(recent.requests.map((r) => r.result), [
    { kind: "failed" },
    { kind: "refused", reason: "Needs admin on this workspace" },
    { kind: "allowed" },
  ]);
});

Deno.test("readRecentRequests: a denial of another principal, kind or later time is not the request's", async () => {
  const refused = response(2, { outcome: "failure" });
  const { request } = root([refused], [
    denialOf(refused, { principalId: "bob" }),
    denialOf(refused, { resourceKind: "access" }),
    denialOf(refused, { timestamp: at(0) }),
    denialOf(refused, { requestId: "other" }),
    denialOf(refused, { timestamp: at(1000 - 2 + 6) }),
  ]);
  const recent = await readRecentRequests(request, NOW);
  assertEquals(recent.requests[0].result, { kind: "failed" });
});

Deno.test("readRecentRequests: a failed request older than the denials read is not completed, not failed", async () => {
  const old = response(1, { outcome: "failure" });
  const recentFailed = response(900, { outcome: "failure" });
  const newer = denialOf(recentFailed, {
    id: "d-other",
    requestId: "x",
    timestamp: at(200),
  });
  const { request } = root([old, recentFailed], [newer], "d-older");
  const recent = await readRecentRequests(request, NOW);
  assertEquals(recent.requests.map((r) => r.result), [
    { kind: "failed" },
    { kind: "not_completed" },
  ]);
});

Deno.test("readRecentRequests: a root that stopped reading denials early leaves unmatched rows not completed", async () => {
  const refused = response(1, { outcome: "failure" });
  const failed = response(2, { outcome: "failure" });
  const { request } = root(
    [refused, failed],
    [denialOf(refused)],
    undefined,
    true,
  );
  const recent = await readRecentRequests(request, NOW);
  assertEquals(recent.requests.map((r) => r.result), [
    { kind: "not_completed" },
    { kind: "refused", reason: "Needs admin on this workspace" },
  ]);
});

Deno.test("readRecentRequests: a denial query that fails leaves failed rows not completed", async () => {
  const { request } = root(
    [response(1), response(2, { outcome: "failure" })],
    new Error("refused"),
  );
  const recent = await readRecentRequests(request, NOW);
  assertEquals(recent.requests.map((r) => r.result), [
    { kind: "not_completed" },
    { kind: "allowed" },
  ]);
});

Deno.test("readRecentRequests: a refused lifecycle query rejects, so the view can say why", async () => {
  const request = () => Promise.reject(new Error("denied"));
  await assertRejects(() => readRecentRequests(request, NOW), Error, "denied");
});

Deno.test("readRecentRequests: drops entries it cannot read", async () => {
  const { request } = root([
    response(1),
    { id: 7 } as unknown as AuditEvent,
  ]);
  const recent = await readRecentRequests(request, NOW);
  assertEquals(recent.requests.map((r) => r.id), ["e1"]);
});

Deno.test("refusalReason: fixed text for each denial code, and none for a code it does not know", () => {
  const row = response(1);
  assertEquals(
    refusalReason(
      denialOf(row, {
        decision: { effect: "deny", grantId: "g1" },
      }),
    ),
    "A grant denies it",
  );
  assertEquals(
    refusalReason(denialOf(row, { action: "write" })),
    "Needs write on this workspace",
  );
  assertEquals(
    refusalReason(denialOf(row, { action: "<b>x</b>" })),
    "No grant allows it",
  );
  assertEquals(
    refusalReason(denialOf(row, { detail: "operator_workspace" })),
    "Only a root admin may change a repo the host's user registered",
  );
  assertEquals(
    refusalReason(denialOf(row, { detail: "no_principal" })),
    "Not signed in",
  );
  assertEquals(
    refusalReason(denialOf(row, { detail: "access_not_configured" })),
    "The root had no access policy loaded",
  );
  assertEquals(
    refusalReason(denialOf(row, { detail: "9f86d081884c7d659a2f" })),
    null,
  );
});
