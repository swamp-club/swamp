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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { assertStringIncludes } from "@std/assert";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import {
  DeviceGrantPollError,
  getUserInfo,
  InstanceNotRegisteredError,
  lookupKeyCollective,
  pollForToken,
  registerInstance,
  resolveUsername,
  sendInstanceHeartbeat,
  startDeviceGrant,
  UsernameLookupRefusedError,
  UsernameNotFoundError,
} from "./oauth_client.ts";

function startMockServer(
  handler: (req: Request) => Response | Promise<Response>,
): { port: number; shutdown: () => Promise<void> } {
  const ac = new AbortController();
  const server = Deno.serve(
    { port: 0, signal: ac.signal, onListen() {} },
    handler,
  );
  return {
    port: (server.addr as Deno.NetAddr).port,
    async shutdown() {
      ac.abort();
      await server.finished;
    },
  };
}

Deno.test("startDeviceGrant: returns device grant response with camelCase fields", async () => {
  const mock = startMockServer((req) => {
    assertEquals(new URL(req.url).pathname, "/api/auth/device/code");
    assertEquals(req.method, "POST");
    return Response.json({
      device_code: "dev-123",
      user_code: "ABCD-1234",
      verification_uri: "https://example.com/activate",
      verification_uri_complete: "https://example.com/activate?code=ABCD-1234",
      expires_in: 900,
      interval: 5,
    });
  });
  try {
    const result = await startDeviceGrant(
      `http://localhost:${mock.port}`,
      "test-client",
      AbortSignal.timeout(5000),
    );
    assertEquals(result.deviceCode, "dev-123");
    assertEquals(result.userCode, "ABCD-1234");
    assertEquals(result.verificationUri, "https://example.com/activate");
    assertEquals(
      result.verificationUriComplete,
      "https://example.com/activate?code=ABCD-1234",
    );
    assertEquals(result.expiresIn, 900);
    assertEquals(result.interval, 5);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("startDeviceGrant: omits verificationUriComplete when absent", async () => {
  const mock = startMockServer(() =>
    Response.json({
      device_code: "dev-456",
      user_code: "WXYZ-9999",
      verification_uri: "https://example.com/activate",
      expires_in: 600,
      interval: 10,
    })
  );
  try {
    const result = await startDeviceGrant(
      `http://localhost:${mock.port}`,
      "test-client",
      AbortSignal.timeout(5000),
    );
    assertEquals(result.verificationUriComplete, undefined);
    assertEquals(result.deviceCode, "dev-456");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("startDeviceGrant: sends client_id in JSON body", async () => {
  let receivedBody: Record<string, unknown> = {};
  const mock = startMockServer(async (req) => {
    receivedBody = await req.json();
    return Response.json({
      device_code: "d",
      user_code: "U",
      verification_uri: "https://example.com",
      expires_in: 60,
      interval: 5,
    });
  });
  try {
    await startDeviceGrant(
      `http://localhost:${mock.port}`,
      "my-client-id",
      AbortSignal.timeout(5000),
    );
    assertEquals(receivedBody.client_id, "my-client-id");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("startDeviceGrant: surfaces OAuth error from JSON body", async () => {
  const mock = startMockServer(() =>
    new Response(
      JSON.stringify({
        error: "invalid_client",
        error_description: "client not registered",
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    )
  );
  try {
    await assertRejects(
      () =>
        startDeviceGrant(
          `http://localhost:${mock.port}`,
          "test-client",
          AbortSignal.timeout(5000),
        ),
      Error,
      "Device authorization request failed: 400 invalid_client — client not registered",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("startDeviceGrant: falls back to statusText for non-JSON body", async () => {
  const mock = startMockServer(() =>
    new Response("Bad Request", { status: 400 })
  );
  try {
    await assertRejects(
      () =>
        startDeviceGrant(
          `http://localhost:${mock.port}`,
          "test-client",
          AbortSignal.timeout(5000),
        ),
      Error,
      "Device authorization request failed: 400",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("pollForToken: returns access token on success", async () => {
  const mock = startMockServer((req) => {
    assertEquals(new URL(req.url).pathname, "/api/auth/device/token");
    assertEquals(req.method, "POST");
    return Response.json({ access_token: "tok-abc" });
  });
  try {
    const result = await pollForToken(
      `http://localhost:${mock.port}`,
      "client-id",
      "client-secret",
      "device-code",
      AbortSignal.timeout(5000),
    );
    assertEquals(result.accessToken, "tok-abc");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("pollForToken: sends correct JSON body", async () => {
  let receivedBody: Record<string, unknown> = {};
  const mock = startMockServer(async (req) => {
    receivedBody = await req.json();
    return Response.json({ access_token: "tok" });
  });
  try {
    await pollForToken(
      `http://localhost:${mock.port}`,
      "cid",
      "csecret",
      "dcode",
      AbortSignal.timeout(5000),
    );
    assertEquals(receivedBody.client_id, "cid");
    assertEquals(receivedBody.client_secret, "csecret");
    assertEquals(receivedBody.device_code, "dcode");
    assertEquals(
      receivedBody.grant_type,
      "urn:ietf:params:oauth:grant-type:device_code",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("pollForToken: throws DeviceGrantPollError for authorization_pending", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "authorization_pending" }, { status: 400 })
  );
  try {
    const error = await assertRejects(
      () =>
        pollForToken(
          `http://localhost:${mock.port}`,
          "c",
          "s",
          "d",
          AbortSignal.timeout(5000),
        ),
      DeviceGrantPollError,
      "authorization_pending",
    );
    assertEquals(error.code, "authorization_pending");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("pollForToken: throws DeviceGrantPollError for slow_down", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "slow_down" }, { status: 400 })
  );
  try {
    const error = await assertRejects(
      () =>
        pollForToken(
          `http://localhost:${mock.port}`,
          "c",
          "s",
          "d",
          AbortSignal.timeout(5000),
        ),
      DeviceGrantPollError,
      "slow_down",
    );
    assertEquals(error.code, "slow_down");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("pollForToken: throws DeviceGrantPollError for expired_token", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "expired_token" }, { status: 400 })
  );
  try {
    const error = await assertRejects(
      () =>
        pollForToken(
          `http://localhost:${mock.port}`,
          "c",
          "s",
          "d",
          AbortSignal.timeout(5000),
        ),
      DeviceGrantPollError,
      "expired_token",
    );
    assertEquals(error.code, "expired_token");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("pollForToken: throws DeviceGrantPollError for access_denied", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "access_denied" }, { status: 400 })
  );
  try {
    const error = await assertRejects(
      () =>
        pollForToken(
          `http://localhost:${mock.port}`,
          "c",
          "s",
          "d",
          AbortSignal.timeout(5000),
        ),
      DeviceGrantPollError,
      "access_denied",
    );
    assertEquals(error.code, "access_denied");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("pollForToken: throws DeviceGrantPollError with code 'unknown' for unrecognized error code", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "server_error" }, { status: 500 })
  );
  try {
    const error = await assertRejects(
      () =>
        pollForToken(
          `http://localhost:${mock.port}`,
          "c",
          "s",
          "d",
          AbortSignal.timeout(5000),
        ),
      DeviceGrantPollError,
      "Token request failed: 500",
    );
    assertEquals(error.code, "unknown");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("pollForToken: throws DeviceGrantPollError with code 'unknown' for invalid_grant", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "invalid_grant" }, { status: 400 })
  );
  try {
    const error = await assertRejects(
      () =>
        pollForToken(
          `http://localhost:${mock.port}`,
          "c",
          "s",
          "d",
          AbortSignal.timeout(5000),
        ),
      DeviceGrantPollError,
      "Token request failed: 400",
    );
    assertEquals(error.code, "unknown");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("getUserInfo: returns user info with collectives", async () => {
  const mock = startMockServer((req) => {
    assertEquals(new URL(req.url).pathname, "/api/auth/oauth2/userinfo");
    assertEquals(req.headers.get("Authorization"), "Bearer my-token");
    return Response.json({
      sub: "user-1",
      email: "user@example.com",
      name: "Test User",
      collectives: ["org-a", "org-b"],
    });
  });
  try {
    const result = await getUserInfo(
      `http://localhost:${mock.port}`,
      "my-token",
      "collectives",
      AbortSignal.timeout(5000),
    );
    assertEquals(result.sub, "user-1");
    assertEquals(result.email, "user@example.com");
    assertEquals(result.name, "Test User");
    assertEquals(result.collectives, ["org-a", "org-b"]);
    assertEquals(result.groups, []);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("getUserInfo: reads the preferred_username claim when present (swamp-club#3076)", async () => {
  const cases: [unknown, string | undefined][] = [
    ["alice", "alice"],
    [undefined, undefined],
    ["", undefined],
    [42, undefined],
  ];
  for (const [claim, expected] of cases) {
    const mock = startMockServer(() =>
      Response.json({
        sub: "user-1",
        email: "user@example.com",
        ...(claim !== undefined ? { preferred_username: claim } : {}),
      })
    );
    try {
      const result = await getUserInfo(
        `http://localhost:${mock.port}`,
        "my-token",
        "collectives",
        AbortSignal.timeout(5000),
      );
      assertEquals(result.username, expected, `claim ${String(claim)}`);
      assertEquals("username" in result, expected !== undefined);
    } finally {
      await mock.shutdown();
    }
  }
});

Deno.test("getUserInfo: never uses collectives as groups when groups field absent", async () => {
  const mock = startMockServer(() =>
    Response.json({
      sub: "user-no-groups",
      email: "no-groups@example.com",
      collectives: ["team-a"],
    })
  );
  try {
    const result = await getUserInfo(
      `http://localhost:${mock.port}`,
      "my-token",
      "collectives",
      AbortSignal.timeout(5000),
    );
    assertEquals(result.collectives, ["team-a"]);
    assertEquals(result.groups, []);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("getUserInfo: never uses collectives as groups when groups is not an array", async () => {
  const mock = startMockServer(() =>
    Response.json({
      sub: "user-bad-groups",
      email: "bad-groups@example.com",
      collectives: ["team-a"],
      groups: "team-a",
    })
  );
  try {
    const result = await getUserInfo(
      `http://localhost:${mock.port}`,
      "my-token",
      "collectives",
      AbortSignal.timeout(5000),
    );
    assertEquals(result.collectives, ["team-a"]);
    assertEquals(result.groups, []);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("getUserInfo: uses custom groupsField", async () => {
  const mock = startMockServer(() =>
    Response.json({
      sub: "user-2",
      email: "user2@example.com",
      name: "User Two",
      teams: ["team-x"],
    })
  );
  try {
    const result = await getUserInfo(
      `http://localhost:${mock.port}`,
      "tok",
      "teams",
      AbortSignal.timeout(5000),
    );
    assertEquals(result.collectives, ["team-x"]);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("getUserInfo: defaults collectives and groups to empty arrays when fields are missing", async () => {
  const mock = startMockServer(() =>
    Response.json({
      sub: "user-3",
      email: "user3@example.com",
      name: "User Three",
    })
  );
  try {
    const result = await getUserInfo(
      `http://localhost:${mock.port}`,
      "tok",
      "collectives",
      AbortSignal.timeout(5000),
    );
    assertEquals(result.collectives, []);
    assertEquals(result.groups, []);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("getUserInfo: defaults collectives to empty array when field is not an array", async () => {
  const mock = startMockServer(() =>
    Response.json({
      sub: "user-4",
      email: "user4@example.com",
      name: "User Four",
      groups: "not-an-array",
    })
  );
  try {
    const result = await getUserInfo(
      `http://localhost:${mock.port}`,
      "tok",
      "groups",
      AbortSignal.timeout(5000),
    );
    assertEquals(result.collectives, []);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("getUserInfo: parses groups field separately from collectives", async () => {
  const mock = startMockServer(() =>
    Response.json({
      sub: "user-5",
      email: "user5@example.com",
      collectives: ["acme-corp"],
      groups: ["platform-eng", "developers"],
    })
  );
  try {
    const result = await getUserInfo(
      `http://localhost:${mock.port}`,
      "tok",
      "collectives",
      AbortSignal.timeout(5000),
    );
    assertEquals(result.collectives, ["acme-corp"]);
    assertEquals(result.groups, ["platform-eng", "developers"]);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("getUserInfo: filters non-string values from groups array", async () => {
  const mock = startMockServer(() =>
    Response.json({
      sub: "user-6",
      email: "user6@example.com",
      collectives: [],
      groups: ["valid-group", 42, null, "another-group"],
    })
  );
  try {
    const result = await getUserInfo(
      `http://localhost:${mock.port}`,
      "tok",
      "collectives",
      AbortSignal.timeout(5000),
    );
    assertEquals(result.groups, ["valid-group", "another-group"]);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("getUserInfo: throws on HTTP error", async () => {
  const mock = startMockServer(() =>
    new Response("Forbidden", { status: 403 })
  );
  try {
    await assertRejects(
      () =>
        getUserInfo(
          `http://localhost:${mock.port}`,
          "bad-token",
          "groups",
          AbortSignal.timeout(5000),
        ),
      Error,
      "Userinfo request failed: 403",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("resolveUsername: returns sub on success", async () => {
  const mock = startMockServer(() =>
    Response.json({ sub: "6a4d58696938eea73751f36b" })
  );
  try {
    const sub = await resolveUsername(
      `http://localhost:${mock.port}`,
      "swampadmin",
      "my-token",
      AbortSignal.timeout(5000),
    );
    assertEquals(sub, "6a4d58696938eea73751f36b");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("resolveUsername: throws UsernameNotFoundError on 404", async () => {
  const mock = startMockServer(() =>
    new Response("Not Found", { status: 404 })
  );
  try {
    const providerUrl = `http://localhost:${mock.port}`;
    const err = await assertRejects(
      () =>
        resolveUsername(
          providerUrl,
          "nonexistent",
          "my-token",
          AbortSignal.timeout(5000),
        ),
      UsernameNotFoundError,
      "Username 'nonexistent' not found",
    );
    assertEquals(err.username, "nonexistent");
    assertEquals(err.providerUrl, providerUrl);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("resolveUsername: a 5xx is not a UsernameNotFoundError", async () => {
  const mock = startMockServer(() =>
    new Response("Unavailable", { status: 503 })
  );
  try {
    const err = await assertRejects(
      () =>
        resolveUsername(
          `http://localhost:${mock.port}`,
          "someuser",
          "my-token",
          AbortSignal.timeout(5000),
        ),
      Error,
      "Failed to resolve username 'someuser': 503",
    );
    assert(!(err instanceof UsernameNotFoundError));
  } finally {
    await mock.shutdown();
  }
});

for (const status of [401, 403]) {
  Deno.test(`resolveUsername: a ${status} names the oauth:manage scope`, async () => {
    const mock = startMockServer(() => new Response("Forbidden", { status }));
    try {
      const providerUrl = `http://localhost:${mock.port}`;
      const err = await assertRejects(
        () =>
          resolveUsername(
            providerUrl,
            "someuser",
            "bad-token",
            AbortSignal.timeout(5000),
          ),
        UsernameLookupRefusedError,
        `Failed to resolve username 'someuser': ${status}`,
      );
      assert(!(err instanceof UsernameNotFoundError));
      assertEquals(err.username, "someuser");
      assertEquals(err.status, status);
      assertStringIncludes(err.message, `${providerUrl} refused`);
      assertStringIncludes(
        err.message,
        "if it is a collective API token, it needs the oauth:manage scope",
      );
    } finally {
      await mock.shutdown();
    }
  });
}

Deno.test("resolveUsername: sends Bearer auth header", async () => {
  let receivedAuth = "";
  const mock = startMockServer((req) => {
    receivedAuth = req.headers.get("authorization") ?? "";
    return Response.json({ sub: "abc" });
  });
  try {
    await resolveUsername(
      `http://localhost:${mock.port}`,
      "testuser",
      "my-secret-token",
      AbortSignal.timeout(5000),
    );
    assertEquals(receivedAuth, "Bearer my-secret-token");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("registerInstance: sends correct URL, headers, and body", async () => {
  let receivedPath = "";
  let receivedMethod = "";
  let receivedAuth = "";
  let receivedContentType = "";
  let receivedBody: Record<string, unknown> = {};
  const mock = startMockServer(async (req) => {
    receivedPath = new URL(req.url).pathname;
    receivedMethod = req.method;
    receivedAuth = req.headers.get("authorization") ?? "";
    receivedContentType = req.headers.get("content-type") ?? "";
    receivedBody = await req.json();
    return Response.json({
      oauthClientId: "clt-abc",
      instanceId: "inst-123",
      registeredAt: "2026-08-13T10:00:00.000Z",
      startedAt: "2026-08-13T14:00:00.000Z",
    });
  });
  try {
    const result = await registerInstance(
      `http://localhost:${mock.port}`,
      "my-api-key",
      {
        oauthClientId: "clt-abc",
        instanceId: "inst-123",
        collectiveSlugs: ["acme-corp"],
        hostname: "prod-01",
        version: "20260813.0",
        deploymentMode: "durable",
        tags: { env: "production" },
      },
      AbortSignal.timeout(5000),
    );
    assertEquals(receivedPath, "/api/v1/serve/instances");
    assertEquals(receivedMethod, "PUT");
    assertEquals(receivedAuth, "Bearer my-api-key");
    assertEquals(receivedContentType, "application/json");
    assertEquals(receivedBody.oauthClientId, "clt-abc");
    assertEquals(receivedBody.instanceId, "inst-123");
    assertEquals(receivedBody.collectiveSlugs, ["acme-corp"]);
    assertEquals(receivedBody.hostname, "prod-01");
    assertEquals(receivedBody.version, "20260813.0");
    assertEquals(receivedBody.deploymentMode, "durable");
    assertEquals(
      receivedBody.tags as Record<string, string>,
      { env: "production" },
    );
    assertEquals(result.oauthClientId, "clt-abc");
    assertEquals(result.instanceId, "inst-123");
    assertEquals(result.registeredAt, "2026-08-13T10:00:00.000Z");
    assertEquals(result.startedAt, "2026-08-13T14:00:00.000Z");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("registerInstance: throws with JSON error body on HTTP error", async () => {
  const mock = startMockServer(() =>
    Response.json(
      { error: "OAuth client not found" },
      { status: 422 },
    )
  );
  try {
    const err = await assertRejects(
      () =>
        registerInstance(
          `http://localhost:${mock.port}`,
          "tok",
          {
            oauthClientId: "bad-client",
            instanceId: "i",
            collectiveSlugs: ["org"],
            hostname: "h",
            version: "v",
            deploymentMode: "local",
          },
          AbortSignal.timeout(5000),
        ),
      Error,
    );
    assertStringIncludes(err.message, "422");
    assertStringIncludes(err.message, "OAuth client not found");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("registerInstance: throws with status text on non-JSON error body", async () => {
  const mock = startMockServer(() =>
    new Response("Internal Server Error", { status: 500 })
  );
  try {
    const err = await assertRejects(
      () =>
        registerInstance(
          `http://localhost:${mock.port}`,
          "tok",
          {
            oauthClientId: "c",
            instanceId: "i",
            collectiveSlugs: ["org"],
            hostname: "h",
            version: "v",
            deploymentMode: "local",
          },
          AbortSignal.timeout(5000),
        ),
      Error,
    );
    assertStringIncludes(err.message, "500");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("lookupKeyCollective: asks whoami with the key and returns its collective", async () => {
  let receivedPath = "";
  let receivedKey = "";
  const mock = startMockServer((req) => {
    receivedPath = new URL(req.url).pathname;
    receivedKey = req.headers.get("x-api-key") ?? "";
    return Response.json({
      authenticated: true,
      collectiveToken: true,
      collectiveSlug: "acme",
    });
  });
  try {
    const slug = await lookupKeyCollective(
      `http://localhost:${mock.port}`,
      "swamp_org_key",
      AbortSignal.timeout(5000),
    );
    assertEquals(slug, "acme");
    assertEquals(receivedPath, "/api/whoami");
    assertEquals(receivedKey, "swamp_org_key");
  } finally {
    await mock.shutdown();
  }
});

for (
  const [label, respond] of [
    ["a 401", () => Response.json({ authenticated: false }, { status: 401 })],
    ["a 5xx", () => new Response("down", { status: 503 })],
    [
      "a personal key's answer",
      () => Response.json({ authenticated: true, username: "someone" }),
    ],
    [
      "a collective answer with no slug",
      () => Response.json({ authenticated: true, collectiveToken: true }),
    ],
    ["a body that is not JSON", () => new Response("<html>")],
  ] as const
) {
  Deno.test(`lookupKeyCollective: throws on ${label}`, async () => {
    const mock = startMockServer(respond);
    try {
      const err = await assertRejects(
        () =>
          lookupKeyCollective(
            `http://localhost:${mock.port}`,
            "swamp_org_key",
            AbortSignal.timeout(5000),
          ),
        Error,
      );
      assertStringIncludes(err.message, "API key's collective");
    } finally {
      await mock.shutdown();
    }
  });
}

Deno.test("sendInstanceHeartbeat: sends the encoded oauthClientId, auth header and instanceId body", async () => {
  let receivedPath = "";
  let receivedMethod = "";
  let receivedAuth = "";
  let receivedContentType = "";
  let receivedBody = "";
  const mock = startMockServer(async (req) => {
    receivedPath = new URL(req.url).pathname;
    receivedMethod = req.method;
    receivedAuth = req.headers.get("authorization") ?? "";
    receivedContentType = req.headers.get("content-type") ?? "";
    receivedBody = await req.text();
    return Response.json({
      oauthClientId: "clt/special",
      lastHeartbeatAt: "2026-08-13T15:00:00.000Z",
      heartbeatCount: 5,
    });
  });
  try {
    const result = await sendInstanceHeartbeat(
      `http://localhost:${mock.port}`,
      "my-token",
      "clt/special",
      "inst-1",
      AbortSignal.timeout(5000),
    );
    assertEquals(
      receivedPath,
      "/api/v1/serve/instances/clt%2Fspecial/heartbeat",
    );
    assertEquals(receivedMethod, "PUT");
    assertEquals(receivedAuth, "Bearer my-token");
    assertEquals(receivedContentType, "application/json");
    assertEquals(receivedBody, '{"instanceId":"inst-1"}');
    assertEquals(result.oauthClientId, "clt/special");
    assertEquals(result.lastHeartbeatAt, "2026-08-13T15:00:00.000Z");
    assertEquals(result.heartbeatCount, 5);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("sendInstanceHeartbeat: a 404 throws InstanceNotRegisteredError carrying the server reason", async () => {
  const mock = startMockServer(() =>
    Response.json(
      { error: "No registration found for this oauthClientId" },
      { status: 404 },
    )
  );
  try {
    const err = await assertRejects(
      () =>
        sendInstanceHeartbeat(
          `http://localhost:${mock.port}`,
          "tok",
          "missing-client",
          "inst-1",
          AbortSignal.timeout(5000),
        ),
      InstanceNotRegisteredError,
    );
    assertStringIncludes(err.message, "404");
    assertStringIncludes(err.message, "No registration found");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("sendInstanceHeartbeat: throws with status text on non-JSON error body", async () => {
  const mock = startMockServer(() =>
    new Response("Bad Gateway", { status: 502 })
  );
  try {
    const err = await assertRejects(
      () =>
        sendInstanceHeartbeat(
          `http://localhost:${mock.port}`,
          "tok",
          "client-id",
          "inst-1",
          AbortSignal.timeout(5000),
        ),
      Error,
    );
    assertStringIncludes(err.message, "502");
    assertEquals(err instanceof InstanceNotRegisteredError, false);
  } finally {
    await mock.shutdown();
  }
});

async function userInfoWithLogs(
  body: Record<string, unknown>,
): Promise<{
  result: Awaited<ReturnType<typeof getUserInfo>>;
  warnings: string[];
}> {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["serve", "oauth-client"],
        lowestLevel: "info",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  const mock = startMockServer(() =>
    Response.json({ sub: "user-1", email: "user@example.com", ...body })
  );
  try {
    const result = await getUserInfo(
      `http://localhost:${mock.port}`,
      "my-token",
      "collectives",
      AbortSignal.timeout(5000),
    );
    const warnings = records
      .filter((r) => r.level === "warning")
      .map((r) => r.message.map(String).join(""));
    return { result, warnings };
  } finally {
    await mock.shutdown();
    await reset();
    await initializeLogging({});
  }
}

Deno.test("getUserInfo: an absent groups field is flagged without a warning", async () => {
  const { result, warnings } = await userInfoWithLogs({});
  assertEquals(result.collectives, []);
  assertEquals(result.collectivesFieldAbsent, true);
  assertEquals(warnings, []);
});

Deno.test("getUserInfo: a present groups field is not flagged absent, even when empty", async () => {
  const { result, warnings } = await userInfoWithLogs({ collectives: [] });
  assertEquals(result.collectives, []);
  assert(!("collectivesFieldAbsent" in result));
  assertEquals(warnings, []);
});

Deno.test("getUserInfo: a groups field that is not a list warns and reads nothing", async () => {
  const { result, warnings } = await userInfoWithLogs({ collectives: "eng" });
  assertEquals(result.collectives, []);
  assert(!("collectivesFieldAbsent" in result));
  assertEquals(warnings.length, 1);
  assertStringIncludes(warnings[0], "collectives");
  assertStringIncludes(warnings[0], "is not a list");
});

Deno.test("getUserInfo: non-string entries in the groups field are dropped with a warning", async () => {
  const { result, warnings } = await userInfoWithLogs({
    collectives: ["eng", { slug: "ops" }, 7],
  });
  assertEquals(result.collectives, ["eng"]);
  assertEquals(warnings.length, 1);
  assertStringIncludes(warnings[0], "2 entries that are not strings");
});

Deno.test("sendInstanceHeartbeat: carries the reported integrations when given", async () => {
  let receivedBody: unknown;
  const mock = startMockServer(async (req) => {
    receivedBody = await req.json();
    return Response.json({
      oauthClientId: "clt-1",
      lastHeartbeatAt: "2026-11-12T00:00:00.000Z",
      heartbeatCount: 2,
    });
  });
  try {
    await sendInstanceHeartbeat(
      `http://localhost:${mock.port}`,
      "my-token",
      "clt-1",
      "inst-1",
      AbortSignal.timeout(5000),
      [
        {
          id: "acme-slack",
          state: "revoked",
          createdAt: "2026-10-01T00:00:00.000Z",
          revokedAt: "2026-11-01T00:00:00.000Z",
        },
      ],
    );
    assertEquals(receivedBody, {
      instanceId: "inst-1",
      integrations: [{
        id: "acme-slack",
        state: "revoked",
        createdAt: "2026-10-01T00:00:00.000Z",
        revokedAt: "2026-11-01T00:00:00.000Z",
      }],
    });
  } finally {
    await mock.shutdown();
  }
});
