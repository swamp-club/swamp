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
import { TEAM_PEER_HEADER } from "./peer_auth.ts";
import {
  DRAINING_RETRY_AFTER_SECONDS,
  NOT_READY_RETRY_AFTER_SECONDS,
  readinessRefusal,
  refusedUnauthorizable,
  replayAwareGate,
  ServeAdmission,
} from "./serve_admission.ts";
import type { FollowerGate } from "./follower_requests.ts";

Deno.test("ServeAdmission: refuses with not_ready until startup completes", () => {
  const admission = new ServeAdmission();
  assertEquals(admission.phase, "starting");
  assertEquals(admission.refusal()?.code, "not_ready");
  assertEquals(
    admission.refusal()?.retryAfterSeconds,
    NOT_READY_RETRY_AFTER_SECONDS,
  );
});

Deno.test("ServeAdmission.open: admits run work", () => {
  const admission = new ServeAdmission();
  admission.open();
  assertEquals(admission.phase, "open");
  assertEquals(admission.refusal(), undefined);
});

Deno.test("ServeAdmission.beginDraining: refuses with draining once shutdown begins", () => {
  const admission = new ServeAdmission();
  admission.open();
  admission.beginDraining();
  const refusal = admission.refusal();
  assertEquals(refusal?.code, "draining");
  assertEquals(refusal?.retryAfterSeconds, DRAINING_RETRY_AFTER_SECONDS);
});

Deno.test("ServeAdmission.open: a node draining before startup finished stays draining", () => {
  const admission = new ServeAdmission();
  admission.beginDraining();
  admission.open();
  assertEquals(admission.phase, "draining");
  assertEquals(admission.refusal()?.code, "draining");
});

Deno.test("ServeAdmission.authorizes: a node that holds nothing authorizes while starting", () => {
  const admission = new ServeAdmission();
  assertEquals(admission.authorizes(), true);
});

Deno.test("ServeAdmission.authorizes: a held node authorizes only once it has opened", () => {
  const admission = new ServeAdmission();
  admission.holdAuthorization();
  assertEquals(admission.authorizes(), false);
  admission.open();
  assertEquals(admission.authorizes(), true);
  admission.beginDraining();
  assertEquals(admission.authorizes(), true);
});

Deno.test("ServeAdmission.authorizes: a held node that drains before it opened stays held", () => {
  const admission = new ServeAdmission();
  admission.holdAuthorization();
  admission.beginDraining();
  admission.open();
  assertEquals(admission.authorizes(), false);
});

const BASE = "http://serve.test";
const stays = { forwardsToLeader: false };

function request(
  path: string,
  init: { method?: string; headers?: Record<string, string> } = {},
): Request {
  return new Request(`${BASE}${path}`, {
    method: init.method ?? "GET",
    headers: init.headers,
  });
}

async function refusalOf(response: Response | undefined) {
  if (response === undefined) return undefined;
  return {
    status: response.status,
    retryAfter: response.headers.get("retry-after"),
    body: await response.text(),
  };
}

Deno.test("refusedUnauthorizable: refuses every request that carries a credential or needs one checked", async () => {
  const refused: Request[] = [
    request("/api/v1/action", {
      method: "POST",
      headers: { authorization: "Bearer caller.secret" },
    }),
    request("/data/resource", {
      headers: { authorization: "Bearer worker.secret" },
    }),
    request("/", {
      headers: { upgrade: "websocket", authorization: "Bearer a.b" },
    }),
    request("/", { headers: { "sec-websocket-protocol": "bearer.a.b" } }),
    request("/?token=a.b"),
    request("/", { headers: { [TEAM_PEER_HEADER]: "peer" } }),
    request("/api/v1/health", { headers: { cookie: "swamp_session=s" } }),
    request("/api/v1/datastore/x"),
    request("/auth/dashboard/session", { method: "POST" }),
    request("/auth/callback?code=c"),
    request("/hooks/deploy", { method: "POST" }),
    request("/internal/runs", { headers: { authorization: "Bearer a.b" } }),
  ];
  for (const req of refused) {
    const refusal = await refusalOf(refusedUnauthorizable(req, stays));
    assertEquals(refusal?.status, 503, `${req.method} ${req.url}`);
    assertEquals(
      refusal?.retryAfter,
      String(NOT_READY_RETRY_AFTER_SECONDS),
      `${req.method} ${req.url}`,
    );
    assertEquals(JSON.parse(refusal!.body).code, "not_ready");
  }
});

Deno.test("refusedUnauthorizable: lets through a credential-free GET, and dashboard files from a signed-in browser", () => {
  const allowed: Request[] = [
    request("/ready"),
    request("/health"),
    request("/"),
    request("/auth/info"),
    request("/dashboard-theme"),
    request("/assets/index.js", { headers: { cookie: "swamp_session=s" } }),
    request("/apps/x/index.html", { headers: { cookie: "swamp_session=s" } }),
    request("/ready", { method: "HEAD" }),
  ];
  for (const req of allowed) {
    assertEquals(
      refusedUnauthorizable(req, stays),
      undefined,
      `${req.method} ${req.url}`,
    );
  }
});

Deno.test("refusedUnauthorizable: lets through a request the node forwards to its leader, but never an upgrade", () => {
  const forwards = { forwardsToLeader: true };
  assertEquals(
    refusedUnauthorizable(
      request("/data/resource", {
        headers: { authorization: "Bearer worker.secret" },
      }),
      forwards,
    ),
    undefined,
  );
  assertEquals(
    refusedUnauthorizable(
      request("/hooks/deploy", { method: "POST" }),
      forwards,
    ),
    undefined,
  );
  assertEquals(
    refusedUnauthorizable(
      request("/data/resource", {
        headers: { upgrade: "websocket", authorization: "Bearer a.b" },
      }),
      forwards,
    )?.status,
    503,
  );
});

Deno.test("refusedUnauthorizable: answers a valid, an invalid, a malformed and no token with the same bytes", async () => {
  const headerSets: Record<string, string>[] = [
    { authorization: "Bearer member.real-secret" },
    { authorization: "Bearer member.wrong-secret" },
    { authorization: "Bearer not-a-token" },
    {},
  ];
  const answers = await Promise.all(
    headerSets.map((headers) =>
      refusalOf(
        refusedUnauthorizable(
          request("/api/v1/action", { method: "POST", headers }),
          stays,
        ),
      )
    ),
  );
  for (const answer of answers) assertEquals(answer, answers[0]);
});

Deno.test("ServeAdmission: a node rebuilding its copy authorizes nothing, whatever its phase, until it has settled", () => {
  let rebuilding = true;
  const admission = new ServeAdmission({ rebuilding: () => rebuilding });
  admission.open();
  assertEquals(admission.authorizes(), false);
  assertEquals(admission.rebuilding(), true);
  assertEquals(admission.notReadyCause(), "rebuilding");
  rebuilding = false;
  assertEquals(admission.authorizes(), true);
  assertEquals(admission.notReadyCause(), "starting");
});

Deno.test("notReadyResponse: a rebuilding node keeps code not_ready and says it is rebuilding, not starting", async () => {
  const starting = await refusalOf(
    refusedUnauthorizable(request("/api/v1/action", { method: "POST" }), {
      forwardsToLeader: false,
    }),
  );
  const rebuilding = await refusalOf(
    refusedUnauthorizable(request("/api/v1/action", { method: "POST" }), {
      forwardsToLeader: false,
      cause: "rebuilding",
    }),
  );
  assertEquals(JSON.parse(starting!.body).code, "not_ready");
  assertEquals(JSON.parse(rebuilding!.body).code, "not_ready");
  assertEquals(rebuilding!.status, 503);
  assertEquals(
    JSON.parse(rebuilding!.body).message.includes("rebuilding"),
    true,
  );
  assertEquals(
    JSON.parse(starting!.body).message.includes("starting"),
    true,
  );
});

Deno.test("readinessRefusal: /ready names a rebuild only while the node rebuilds", () => {
  let rebuilding = true;
  const admission = { rebuilding: () => rebuilding };
  assertEquals(readinessRefusal(admission), "read_model_replaying");
  rebuilding = false;
  assertEquals(readinessRefusal(admission), undefined);
});

Deno.test("replayAwareGate: reads are stale while the node rebuilds, and the gate is otherwise unchanged", () => {
  let rebuilding = true;
  let stale = false;
  const gate: FollowerGate = {
    role: "follower",
    leader: () => undefined,
    isStale: () => stale,
  };
  const wrapped = replayAwareGate(gate, { rebuilding: () => rebuilding });
  assertEquals(wrapped.role, "follower");
  assertEquals(wrapped.isStale(), true);
  rebuilding = false;
  assertEquals(wrapped.isStale(), false);
  stale = true;
  assertEquals(wrapped.isStale(), true);
});
