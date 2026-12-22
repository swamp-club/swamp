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
import { assertStringIncludes } from "@std/assert/string-includes";
import {
  getCollectives,
  SwampClubClient,
  type WhoamiOrganization,
} from "./swamp_club_client.ts";
import { UserError } from "../../domain/errors.ts";
import { REDIRECT_REFUSED_CODE } from "./refused_redirect.ts";
import {
  configure,
  type LogRecord,
  reset as resetLogging,
} from "@logtape/logtape";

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

Deno.test("SwampClubClient - signIn routes username to /api/auth/sign-in/username", async () => {
  const mock = startMockServer((req) => {
    const url = new URL(req.url);
    assertEquals(url.pathname, "/api/auth/sign-in/username");
    return Response.json({
      token: "session-token-abc",
      user: {
        id: "u1",
        email: "test@example.com",
        name: "Test User",
        username: "testuser",
      },
    });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.signIn("testuser", "password123");
    assertEquals(result.token, "session-token-abc");
    assertEquals(result.user.username, "testuser");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - signIn routes email to /api/auth/sign-in/email", async () => {
  const mock = startMockServer(async (req) => {
    const url = new URL(req.url);
    assertEquals(url.pathname, "/api/auth/sign-in/email");
    const body = await req.json();
    assertEquals(body.email, "user@example.com");
    assertEquals(body.username, undefined);
    return Response.json({
      token: "session-token-def",
      user: {
        id: "u2",
        email: "user@example.com",
        name: "Email User",
        username: "emailuser",
      },
    });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.signIn("user@example.com", "password456");
    assertEquals(result.token, "session-token-def");
    assertEquals(result.user.username, "emailuser");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - signIn routes plus-tagged email to /api/auth/sign-in/email", async () => {
  const mock = startMockServer(async (req) => {
    const url = new URL(req.url);
    assertEquals(url.pathname, "/api/auth/sign-in/email");
    const body = await req.json();
    assertEquals(body.email, "user+tag@example.com");
    assertEquals(body.username, undefined);
    return Response.json({
      token: "session-token-plus",
      user: {
        id: "u3",
        email: "user+tag@example.com",
        name: "Plus User",
        username: "plususer",
      },
    });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.signIn("user+tag@example.com", "pass");
    assertEquals(result.token, "session-token-plus");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - signIn routes hyphenated email to /api/auth/sign-in/email", async () => {
  const mock = startMockServer(async (req) => {
    const url = new URL(req.url);
    assertEquals(url.pathname, "/api/auth/sign-in/email");
    const body = await req.json();
    assertEquals(body.email, "first-last@example.com");
    assertEquals(body.username, undefined);
    return Response.json({
      token: "session-token-hyphen",
      user: {
        id: "u4",
        email: "first-last@example.com",
        name: "Hyphen User",
        username: "hyphenuser",
      },
    });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.signIn("first-last@example.com", "pass");
    assertEquals(result.token, "session-token-hyphen");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - signIn throws UserError on 401", async () => {
  const mock = startMockServer((_req) =>
    new Response("Unauthorized", { status: 401 })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await assertRejects(
      () => client.signIn("bad", "creds"),
      UserError,
      "Invalid username/email or password",
    );
  } finally {
    await mock.shutdown();
  }
});

for (
  const [label, body] of [
    ["bare", { twoFactorRedirect: true }],
    ["with methods", { twoFactorRedirect: true, twoFactorMethods: ["totp"] }],
  ] as const
) {
  Deno.test(`SwampClubClient - signIn refuses a two-factor challenge (${label}) with guidance`, async () => {
    const mock = startMockServer((_req) => Response.json(body));
    try {
      const client = new SwampClubClient(`http://localhost:${mock.port}`);
      const err = await assertRejects(
        () => client.signIn("alice", "pw"),
        UserError,
        "two-factor authentication on",
      );
      assertStringIncludes(err.message, "browser");
      assertStringIncludes(err.message, "SWAMP_API_KEY");
    } finally {
      await mock.shutdown();
    }
  });
}

for (
  const [label, body] of [
    ["no token", { user: { username: "alice" }, secret: "s3cr3t-body" }],
    ["an empty token", { token: "", user: {}, secret: "s3cr3t-body" }],
    ["no user", { token: "t", secret: "s3cr3t-body" }],
    ["not JSON", "s3cr3t-body"],
  ] as const
) {
  Deno.test(`SwampClubClient - signIn refuses a 200 with ${label} without echoing the body`, async () => {
    const mock = startMockServer((_req) =>
      typeof body === "string" ? new Response(body) : Response.json(body)
    );
    try {
      const client = new SwampClubClient(`http://localhost:${mock.port}`);
      const err = await assertRejects(
        () => client.signIn("alice", "pw"),
        UserError,
        "Sign-in failed (HTTP 200)",
      );
      assertEquals(err.message.includes("s3cr3t-body"), false);
    } finally {
      await mock.shutdown();
    }
  });
}

Deno.test("SwampClubClient - signIn accepts a session whose user has no username", async () => {
  const mock = startMockServer((_req) =>
    Response.json({ token: "session-token-abc", user: { id: "u1" } })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.signIn("alice@example.com", "pw");
    assertEquals(result.token, "session-token-abc");
    assertEquals(result.user.username, undefined);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - createApiKey returns id and key", async () => {
  const mock = startMockServer((_req) =>
    Response.json({ id: "key-1", key: "swamp_abc123" })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.createApiKey("token", "test-key");
    assertEquals(result.id, "key-1");
    assertEquals(result.key, "swamp_abc123");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - createApiKey throws on failure", async () => {
  const mock = startMockServer((_req) =>
    new Response("Bad request", { status: 400 })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await assertRejects(
      () => client.createApiKey("token", "test-key"),
      UserError,
      "Failed to create API key",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - whoami returns user info", async () => {
  const mock = startMockServer((_req) =>
    Response.json({
      authenticated: true,
      id: "u1",
      username: "testuser",
      email: "test@example.com",
      name: "Test User",
    })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.whoami("swamp_key123");
    assertEquals(result.authenticated, true);
    assertEquals(result.username, "testuser");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - whoami returns unauthenticated on 401", async () => {
  const mock = startMockServer((_req) =>
    new Response("Unauthorized", { status: 401 })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.whoami("bad-key");
    assertEquals(result.authenticated, false);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - throws UserError on connection failure", async () => {
  const client = new SwampClubClient("http://localhost:1", {}, {
    sleep: noSleep,
  });
  await assertRejects(
    () => client.whoami("key"),
    UserError,
    "Could not connect to",
  );
});

Deno.test("SwampClubClient - sends x-api-key header for whoami", async () => {
  let capturedApiKey = "";
  const mock = startMockServer((req) => {
    capturedApiKey = req.headers.get("x-api-key") ?? "";
    return Response.json({ authenticated: true, username: "u" });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await client.whoami("my-api-key");
    assertEquals(capturedApiKey, "my-api-key");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - submitIssue posts source=swamp with input fields", async () => {
  let capturedBody: Record<string, unknown> = {};
  let capturedApiKey = "";
  const mock = startMockServer(async (req) => {
    capturedApiKey = req.headers.get("x-api-key") ?? "";
    capturedBody = await req.json();
    return Response.json(
      { issue: { number: 42, id: "issue-id-1" } },
      { status: 201 },
    );
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.submitIssue("my-api-key", {
      type: "bug",
      title: "Crash on launch",
      body: "Repro steps...",
    });
    assertEquals(result.number, 42);
    assertEquals(result.id, "issue-id-1");
    assertEquals(capturedApiKey, "my-api-key");
    assertEquals(capturedBody.source, "swamp");
    assertEquals(capturedBody.type, "bug");
    assertEquals(capturedBody.title, "Crash on launch");
    assertEquals(capturedBody.body, "Repro steps...");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - submitIssue posts a chosen source", async () => {
  let capturedBody: Record<string, unknown> = {};
  const mock = startMockServer(async (req) => {
    capturedBody = await req.json();
    return Response.json(
      { issue: { number: 42, id: "issue-id-1" } },
      { status: 201 },
    );
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await client.submitIssue("my-api-key", {
      type: "bug",
      title: "Lab filter is broken",
      body: "Repro steps...",
      source: "platform",
    });
    assertEquals(capturedBody.source, "platform");
    assertEquals(capturedBody.type, "bug");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - submitIssue throws UserError on failure", async () => {
  const mock = startMockServer((_req) =>
    new Response("Bad request", { status: 400 })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await assertRejects(
      () =>
        client.submitIssue("key", {
          type: "feature",
          title: "t",
          body: "b",
        }),
      UserError,
      "Failed to submit issue",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - updateIssueStatus sends PATCH with status", async () => {
  let capturedMethod = "";
  let capturedBody: Record<string, unknown> = {};
  let capturedApiKey = "";
  const mock = startMockServer(async (req) => {
    capturedMethod = req.method;
    capturedApiKey = req.headers.get("x-api-key") ?? "";
    capturedBody = await req.json();
    return Response.json({ issue: { number: 42, status: "closed" } });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.updateIssueStatus("my-key", 42, "closed");
    assertEquals(capturedMethod, "PATCH");
    assertEquals(capturedApiKey, "my-key");
    assertEquals(capturedBody.status, "closed");
    assertEquals(result.status, "closed");
  } finally {
    await mock.shutdown();
  }
});

const STATUS_REFUSALS: {
  httpStatus: number;
  body: string;
  status: "closed" | "open";
  code: string;
  message: string;
}[] = [
  {
    httpStatus: 401,
    body: '{"error":"Unauthorized"}',
    status: "closed",
    code: "invalid_api_key",
    message: "no longer valid",
  },
  {
    httpStatus: 403,
    body: '{"error":"Forbidden"}',
    status: "closed",
    code: "forbidden",
    message: "only its author or a Lab admin",
  },
  {
    httpStatus: 404,
    body: '{"error":"Issue not found"}',
    status: "closed",
    code: "not_found",
    message: "Issue #42 not found",
  },
  {
    httpStatus: 422,
    body: '{"error":"Cannot close issue in terminal status \\"shipped\\"."}',
    status: "closed",
    code: "invalid_transition",
    message:
      'Issue #42 cannot be closed: Cannot close issue in terminal status "shipped".',
  },
  {
    httpStatus: 422,
    body:
      '{"error":"Cannot reopen issue in status \\"open\\". Expected \\"closed\\"."}',
    status: "open",
    code: "invalid_transition",
    message: "Issue #42 cannot be reopened:",
  },
  {
    httpStatus: 500,
    body: "upstream exploded",
    status: "open",
    code: "status_change_failed",
    message: "(HTTP 500): upstream exploded",
  },
];

for (const refusal of STATUS_REFUSALS) {
  Deno.test(`SwampClubClient - updateIssueStatus to ${refusal.status} answers HTTP ${refusal.httpStatus} with code ${refusal.code}`, async () => {
    const mock = startMockServer((_req) =>
      new Response(refusal.body, { status: refusal.httpStatus })
    );
    try {
      const client = new SwampClubClient(`http://localhost:${mock.port}`);
      const error = await assertRejects(
        () => client.updateIssueStatus("key", 42, refusal.status),
        UserError,
      );
      assertEquals(error.code, refusal.code);
      assertStringIncludes(error.message, refusal.message);
      assertEquals(error.message.includes('{"error"'), false);
    } finally {
      await mock.shutdown();
    }
  });
}

Deno.test("SwampClubClient - updateIssue sends PATCH with title and body", async () => {
  let capturedMethod = "";
  let capturedBody: Record<string, unknown> = {};
  let capturedApiKey = "";
  const mock = startMockServer(async (req) => {
    capturedMethod = req.method;
    capturedApiKey = req.headers.get("x-api-key") ?? "";
    capturedBody = await req.json();
    return Response.json({
      issue: { number: 42, title: "New title", body: "New body" },
    });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.updateIssue("my-key", 42, {
      title: "New title",
      body: "New body",
    });
    assertEquals(capturedMethod, "PATCH");
    assertEquals(capturedApiKey, "my-key");
    assertEquals(capturedBody.title, "New title");
    assertEquals(capturedBody.body, "New body");
    assertEquals(result.title, "New title");
    assertEquals(result.body, "New body");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - updateIssue sends only provided fields", async () => {
  let capturedBody: Record<string, unknown> = {};
  const mock = startMockServer(async (req) => {
    capturedBody = await req.json();
    return Response.json({
      issue: { number: 1, title: "Updated title", body: "Same body" },
    });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await client.updateIssue("key", 1, { title: "Updated title" });
    assertEquals(capturedBody.title, "Updated title");
    assertEquals(capturedBody.body, undefined);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - updateIssue throws on 404", async () => {
  const mock = startMockServer((_req) =>
    new Response("Not found", { status: 404 })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await assertRejects(
      () => client.updateIssue("key", 999, { title: "x" }),
      UserError,
      "Issue #999 not found",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - updateIssue throws on 403", async () => {
  const mock = startMockServer((_req) =>
    new Response("Forbidden", { status: 403 })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await assertRejects(
      () => client.updateIssue("key", 42, { title: "x" }),
      UserError,
      "do not have permission",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - updateIssue surfaces profanity on 422", async () => {
  const mock = startMockServer((_req) =>
    Response.json(
      { error: "Profanity detected", flagged: ["badword"] },
      { status: 422 },
    )
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await assertRejects(
      () => client.updateIssue("key", 42, { title: "badword" }),
      UserError,
      "badword",
    );
  } finally {
    await mock.shutdown();
  }
});

const noSleep = () => Promise.resolve();

Deno.test("SwampClubClient - 429 surfaces Retry-After in UserError", async () => {
  const mock = startMockServer((_req) =>
    new Response("rate limited", {
      status: 429,
      headers: { "retry-after": "30" },
    })
  );
  try {
    const client = new SwampClubClient(
      `http://localhost:${mock.port}`,
      {},
      { sleep: noSleep },
    );
    const err = await assertRejects(
      () => client.fetchIssue(undefined, 1),
      UserError,
    );
    assertStringIncludes(err.message, "Rate limit exceeded");
    assertStringIncludes(err.message, "Retry in 30s");
    assertStringIncludes(err.message, "swamp auth login");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - 429 without Retry-After still surfaces sign-in hint", async () => {
  const mock = startMockServer((_req) =>
    new Response("rate limited", { status: 429 })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.fetchIssue(undefined, 1),
      UserError,
    );
    assertStringIncludes(err.message, "Rate limit exceeded");
    assertEquals(err.message.includes("Retry in"), false);
    assertStringIncludes(err.message, "swamp auth login");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - principal-scope 429 for a signed-in caller omits the sign-in hint", async () => {
  const mock = startMockServer((_req) =>
    Response.json(
      { error: "Rate limit exceeded", scope: "principal" },
      {
        status: 429,
        headers: { "retry-after": "90", "x-ratelimit-scope": "principal" },
      },
    )
  );
  try {
    const client = new SwampClubClient(
      `http://localhost:${mock.port}`,
      { bearerToken: "swamp_test" },
      { sleep: noSleep },
    );
    const err = await assertRejects(
      () => client.fetchIssue(undefined, 1),
      UserError,
    );
    assertStringIncludes(err.message, "this API key or login");
    assertStringIncludes(err.message, "Retry in 90s");
    assertEquals(err.message.includes("swamp auth login"), false);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - retries a rate-limited GET with a fresh request", async () => {
  let requests = 0;
  const mock = startMockServer((_req) => {
    requests++;
    return requests === 1
      ? new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "20", "x-ratelimit-scope": "global" },
      })
      : new Response("not found", { status: 404 });
  });
  const delays: number[] = [];
  try {
    const client = new SwampClubClient(
      `http://localhost:${mock.port}`,
      {},
      {
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
      },
    );
    await assertRejects(
      () => client.fetchIssue(undefined, 1),
      UserError,
      "Issue #1 not found.",
    );
    assertEquals(requests, 2);
    assertEquals(delays.length, 1);
    assertEquals(delays[0] >= 20_000 && delays[0] < 21_000, true);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - does not retry a rate-limited PATCH", async () => {
  let requests = 0;
  const mock = startMockServer((_req) => {
    requests++;
    return new Response("rate limited", {
      status: 429,
      headers: { "retry-after": "1", "x-ratelimit-scope": "principal" },
    });
  });
  try {
    const client = new SwampClubClient(
      `http://localhost:${mock.port}`,
      {},
      { sleep: noSleep },
    );
    await assertRejects(
      () => client.updateIssue("key", 42, { title: "t" }),
      UserError,
      "Rate limit exceeded",
    );
    assertEquals(requests, 1);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient sends both identity headers when constructed with bearerToken and distinctId", async () => {
  const captured: Record<string, string | null> = {};
  const mock = startMockServer((req) => {
    captured.authorization = req.headers.get("authorization");
    captured.distinctId = req.headers.get("swamp-distinct-id");
    return Response.json({
      issue: { number: 1, title: "x", type: "bug", status: "open" },
    });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`, {
      bearerToken: "swamp_test-key",
      distinctId: "device-uuid-abc",
    });
    await client.fetchIssue("swamp_test-key", 1);
    assertEquals(captured.authorization, "Bearer swamp_test-key");
    assertEquals(captured.distinctId, "device-uuid-abc");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient sends only Swamp-Distinct-Id when bearerToken is absent", async () => {
  const captured: Record<string, string | null> = {};
  const mock = startMockServer((req) => {
    captured.authorization = req.headers.get("authorization");
    captured.distinctId = req.headers.get("swamp-distinct-id");
    return Response.json({
      issue: { number: 1, title: "x", type: "bug", status: "open" },
    });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`, {
      distinctId: "device-uuid-xyz",
    });
    await client.fetchIssue(undefined, 1);
    assertEquals(captured.authorization, null);
    assertEquals(captured.distinctId, "device-uuid-xyz");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient sends no identity headers when constructed without identity", async () => {
  const captured: Record<string, string | null> = {};
  const mock = startMockServer((req) => {
    captured.authorization = req.headers.get("authorization");
    captured.distinctId = req.headers.get("swamp-distinct-id");
    return Response.json({
      issue: { number: 1, title: "x", type: "bug", status: "open" },
    });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await client.fetchIssue(undefined, 1);
    assertEquals(captured.authorization, null);
    assertEquals(captured.distinctId, null);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient sends constructor bearer when no caller Authorization is set", async () => {
  // Half (a) of the precedence contract: when nothing on the call sets
  // Authorization, the constructor-supplied bearer goes out.
  const captured: Record<string, string | null> = {};
  const mock = startMockServer((req) => {
    captured.authorization = req.headers.get("authorization");
    return Response.json({
      issue: { number: 1, title: "x", type: "bug", status: "open" },
    });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`, {
      bearerToken: "swamp_only-from-constructor",
    });
    // fetchIssue passes apiKey via x-api-key, not Authorization, so the
    // constructor's bearer is the only Authorization on this call
    await client.fetchIssue(undefined, 1);
    assertEquals(captured.authorization, "Bearer swamp_only-from-constructor");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient lets caller-supplied Authorization win over constructor identity", async () => {
  // createApiKey sends its own Authorization with the session token; it must
  // win over the constructor's personal-key bearer or the user-session flow
  // breaks
  const captured: Record<string, string | null> = {};
  const mock = startMockServer((req) => {
    captured.authorization = req.headers.get("authorization");
    captured.distinctId = req.headers.get("swamp-distinct-id");
    return Response.json({ id: "key-id", key: "swamp_new-key" });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`, {
      bearerToken: "swamp_ctor-bearer",
      distinctId: "device-1",
    });
    await client.createApiKey("session-token-xyz", "my-laptop");
    assertEquals(captured.authorization, "Bearer session-token-xyz");
    assertEquals(captured.distinctId, "device-1");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("submitComment: returns id on valid response", async () => {
  const mock = startMockServer((_req) =>
    Response.json({ id: "comment-abc-123" })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.submitComment("key", 42, "hello");
    assertEquals(result.id, "comment-abc-123");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("submitComment: throws when id is missing from response", async () => {
  const mock = startMockServer((_req) => Response.json({}));
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await assertRejects(
      () => client.submitComment("key", 42, "hello"),
      UserError,
      "did not return a comment ID",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("submitComment: throws when id is null", async () => {
  const mock = startMockServer((_req) => Response.json({ id: null }));
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await assertRejects(
      () => client.submitComment("key", 42, "hello"),
      UserError,
      "did not return a comment ID",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("submitComment: throws when id is empty string", async () => {
  const mock = startMockServer((_req) => Response.json({ id: "" }));
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await assertRejects(
      () => client.submitComment("key", 42, "hello"),
      UserError,
      "did not return a comment ID",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("fetchIssue: reads commentCount from top-level comments array", async () => {
  const mock = startMockServer((_req) =>
    Response.json({
      issue: {
        number: 42,
        title: "Test issue",
        type: "bug",
        status: "open",
        authorUsername: "alice",
        createdAt: "2026-07-01T09:00:00Z",
        updatedAt: "2026-07-02T09:00:00Z",
      },
      comments: [
        { id: "c1", body: "first" },
        { id: "c2", body: "second" },
      ],
    })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.fetchIssue(undefined, 42);
    assertEquals(result.commentCount, 2);
    assertEquals(result.createdAt, "2026-07-01T09:00:00Z");
    assertEquals(result.updatedAt, "2026-07-02T09:00:00Z");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("fetchIssue: returns comment bodies with author and createdAt", async () => {
  const mock = startMockServer((_req) =>
    Response.json({
      issue: {
        number: 42,
        title: "Test issue",
        type: "bug",
        status: "open",
        authorUsername: "alice",
      },
      comments: [
        {
          id: "c1",
          authorUsername: "bob",
          body: "first reply",
          createdAt: "2026-07-01T10:00:00Z",
        },
        {
          id: "c2",
          author: "carol",
          body: "second reply",
          createdAt: "2026-07-02T12:00:00Z",
        },
      ],
    })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.fetchIssue(undefined, 42);
    assertEquals(result.comments.length, 2);
    assertEquals(result.comments[0], {
      author: "bob",
      body: "first reply",
      createdAt: "2026-07-01T10:00:00Z",
    });
    assertEquals(result.comments[1], {
      author: "carol",
      body: "second reply",
      createdAt: "2026-07-02T12:00:00Z",
    });
  } finally {
    await mock.shutdown();
  }
});

Deno.test("fetchIssue: commentCount is 0 when no comments array in response", async () => {
  const mock = startMockServer((_req) =>
    Response.json({
      issue: { number: 1, title: "x", type: "bug", status: "open" },
    })
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.fetchIssue(undefined, 1);
    assertEquals(result.commentCount, 0);
    assertEquals(result.comments, []);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("fetch: connection-refused error has no timeout code", async () => {
  const client = new SwampClubClient("http://localhost:1", {}, {
    sleep: noSleep,
  });
  const err = await assertRejects(
    () => client.whoami("key"),
    UserError,
  );
  assertEquals(err.code, undefined);
  assertStringIncludes(err.message, "Could not connect to");
});

Deno.test("submitIssue: does not retry on non-timeout HTTP errors", async () => {
  let attempts = 0;
  const mock = startMockServer((_req) => {
    attempts++;
    return new Response("Server error", { status: 500 });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await assertRejects(
      () =>
        client.submitIssue("key", {
          type: "bug",
          title: "t",
          body: "b",
        }),
      UserError,
      "Failed to submit issue",
    );
    assertEquals(attempts, 1);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("submitIssue: does not retry on connection-refused errors", async () => {
  let attempts = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (...args: Parameters<typeof fetch>) => {
    attempts++;
    return originalFetch(...args);
  };
  try {
    const client = new SwampClubClient("http://localhost:1");
    await assertRejects(
      () =>
        client.submitIssue("key", {
          type: "bug",
          title: "t",
          body: "b",
        }),
      UserError,
      "Could not connect to",
    );
    assertEquals(attempts, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("submitIssue: respects caller abort signal", async () => {
  const mock = startMockServer(
    (_req) => new Promise<Response>(() => {}),
  );
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await assertRejects(
      () =>
        client.submitIssue(
          "key",
          { type: "bug", title: "t", body: "b" },
          ac.signal,
        ),
      DOMException,
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("getCollectives: returns slugs from organizations", () => {
  const slugs = getCollectives({
    authenticated: true,
    organizations: [
      { slug: "acme", name: "Acme", role: "owner", personal: false },
      { slug: "keeb", name: "keeb", role: "owner", personal: true },
    ],
  });

  assertEquals(slugs, ["acme", "keeb"]);
});

Deno.test("getCollectives: entitlement never changes the collective list", () => {
  // Extension push and pull authorize namespace ownership from this list
  // (push.ts `fetchCollectives`). Entitlement is reported in its own
  // `collectiveEntitlements` field precisely so billing can never add, drop,
  // or reorder a collective the publish path depends on.
  const organizations = [
    { slug: "acme", name: "Acme", role: "owner", personal: false },
    { slug: "keeb", name: "keeb", role: "owner", personal: true },
  ];

  const withoutEntitlement = getCollectives({
    authenticated: true,
    organizations,
  });
  const withEntitlement = getCollectives({
    authenticated: true,
    organizations,
    plan: "team",
    collectiveEntitlements: [
      {
        slug: "acme",
        plan: "team",
        planName: "Team",
        subscriptionStatus: "active",
        trial: null,
      },
      { slug: "keeb", plan: "free", planName: "Free", trial: null },
    ],
  });

  assertEquals(withEntitlement, withoutEntitlement);
  assertEquals(withEntitlement, ["acme", "keeb"]);
});

Deno.test("getCollectives: a collective missing entitlement is still listed", () => {
  // The two arrays are joined on slug, not zipped. A collective absent from
  // `collectiveEntitlements` must still authorize a push.
  const slugs = getCollectives({
    authenticated: true,
    organizations: [
      { slug: "acme", name: "Acme", role: "owner", personal: false },
      { slug: "orphan", name: "Orphan", role: "member", personal: false },
    ],
    collectiveEntitlements: [
      { slug: "acme", plan: "team", planName: "Team", trial: null },
    ],
  });

  assertEquals(slugs, ["acme", "orphan"]);
});

Deno.test("getCollectives: undefined when the server sends no organizations", () => {
  assertEquals(getCollectives({ authenticated: true }), undefined);
});

// pins WhoamiOrganization's exact key set at compile time; new whoami data goes
// in its own top-level field, because push and pull authorize namespaces from
// organizations

type WhoamiOrganizationPinnedKeys = "slug" | "name" | "role" | "personal";

type MutuallyExtends<A, B> = [A] extends [B] ? [B] extends [A] ? true
  : false
  : false;

const _whoamiOrganizationKeysArePinned: MutuallyExtends<
  keyof WhoamiOrganization,
  WhoamiOrganizationPinnedKeys
> = true;
void _whoamiOrganizationKeysArePinned;

Deno.test("WhoamiOrganization: key set is pinned at compile time", () => {
  // The real assertion is the type-level constant above, enforced by
  // `deno check`. This body is intentionally trivial.
});

Deno.test("SwampClubClient - fetchRecruitLink POSTs to /api/v1/recruit-link with the api key", async () => {
  let seenMethod = "";
  let seenPath = "";
  let seenApiKey: string | null = null;
  const mock = startMockServer((req) => {
    const url = new URL(req.url);
    seenMethod = req.method;
    seenPath = url.pathname;
    seenApiKey = req.headers.get("x-api-key");
    return Response.json({
      code: "abc123",
      url: "https://swamp.club/r/abc123",
    });
  });

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.fetchRecruitLink("swamp_test_key");

    assertEquals(seenMethod, "POST");
    assertEquals(seenPath, "/api/v1/recruit-link");
    assertEquals(seenApiKey, "swamp_test_key");
    assertEquals(result, {
      code: "abc123",
      url: "https://swamp.club/r/abc123",
    });
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - fetchRecruitLink omits x-api-key when no key is given", async () => {
  let seenApiKey: string | null = "unset";
  const mock = startMockServer((req) => {
    seenApiKey = req.headers.get("x-api-key");
    return Response.json({ code: "c", url: "https://swamp.club/r/c" });
  });

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await client.fetchRecruitLink(undefined);
    assertEquals(seenApiKey, null);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - fetchRecruitLink nudges both credential sources on 401", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "Unauthorized" }, { status: 401 })
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.fetchRecruitLink(undefined),
      UserError,
    );
    assertStringIncludes(err.message, "swamp auth login");
    assertStringIncludes(err.message, "SWAMP_API_KEY");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - fetchRecruitLink surfaces the server error string verbatim behind a status prefix", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "Your account is suspended" }, { status: 403 })
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.fetchRecruitLink("swamp_test_key"),
      UserError,
    );
    assertEquals(
      err.message,
      "Could not get your recruit link (HTTP 403): Your account is suspended",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - fetchRecruitLink falls back to raw text when the error body is not JSON", async () => {
  const mock = startMockServer(() =>
    new Response("<html>502 Bad Gateway</html>", { status: 502 })
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.fetchRecruitLink("swamp_test_key"),
      UserError,
    );
    assertStringIncludes(err.message, "HTTP 502");
    assertStringIncludes(err.message, "502 Bad Gateway");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - revokeCollectiveToken sends PATCH and resolves on {ok:true}", async () => {
  let seen: { method: string; path: string; apiKey: string | null } | null =
    null;
  const mock = startMockServer((req) => {
    seen = {
      method: req.method,
      path: new URL(req.url).pathname,
      apiKey: req.headers.get("x-api-key"),
    };
    return Response.json({ ok: true });
  });

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.revokeCollectiveToken(
      "swamp_test_key",
      "my org",
      "tok/1",
    );
    assertEquals(result, undefined);
    assertEquals(seen, {
      method: "PATCH",
      path: "/api/v1/collectives/my%20org/api-tokens/tok%2F1",
      apiKey: "swamp_test_key",
    });
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - revokeCollectiveToken rejects a 2xx that does not confirm the revoke", async () => {
  const cases: { label: string; response: () => Response }[] = [
    {
      label: "token metadata instead of ok",
      response: () =>
        Response.json({ token: { id: "tok-1", name: "ci-deploy-secret" } }),
    },
    { label: "ok false", response: () => Response.json({ ok: false }) },
    {
      label: "non-JSON",
      response: () => new Response("<html>proxy-page</html>", { status: 200 }),
    },
    {
      label: "no content",
      response: () => new Response(null, { status: 204 }),
    },
  ];

  for (const c of cases) {
    const mock = startMockServer(() => c.response());
    try {
      const client = new SwampClubClient(`http://localhost:${mock.port}`);
      const err = await assertRejects(
        () => client.revokeCollectiveToken("swamp_test_key", "myorg", "tok-1"),
        UserError,
        undefined,
        c.label,
      );
      assertStringIncludes(err.message, "without confirming", c.label);
      assertStringIncludes(err.message, "tok-1", c.label);
      assertStringIncludes(
        err.message,
        "swamp auth token list --collective myorg",
        c.label,
      );
      assertEquals(err.message.includes("ci-deploy-secret"), false, c.label);
      assertEquals(err.message.includes("proxy-page"), false, c.label);
    } finally {
      await mock.shutdown();
    }
  }
});

Deno.test("SwampClubClient - revokeCollectiveToken reports an unknown outcome when the body is cut off", async () => {
  const mock = startMockServer(() =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"ok":'));
          controller.error(new Error("connection dropped"));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.revokeCollectiveToken("swamp_test_key", "myorg", "tok-1"),
      UserError,
    );
    assertStringIncludes(err.message, "unknown");
    assertStringIncludes(err.message, "swamp auth token list");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - revokeCollectiveToken reports an unknown token on 404 Token not found", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "Token not found" }, { status: 404 })
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.revokeCollectiveToken("swamp_test_key", "myorg", "tok-1"),
      UserError,
    );
    assertEquals(
      err.message,
      'Token "tok-1" not found in collective "myorg".',
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - revokeCollectiveToken reports an unknown collective on 404 Not found", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "Not found" }, { status: 404 })
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.revokeCollectiveToken("swamp_test_key", "myorg", "tok-1"),
      UserError,
    );
    assertEquals(
      err.message,
      'Collective "myorg" not found.',
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - revokeCollectiveToken reports an unknown token on an older server's 422", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "Token not found" }, { status: 422 })
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.revokeCollectiveToken("swamp_test_key", "myorg", "tok-1"),
      UserError,
    );
    assertEquals(
      err.message,
      'Token "tok-1" not found in collective "myorg".',
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - revokeCollectiveToken surfaces the server's 422 message as is", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "Invalid token id" }, { status: 422 })
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.revokeCollectiveToken("swamp_test_key", "myorg", "tok-1"),
      UserError,
    );
    assertEquals(err.message, "Invalid token id");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - revokeCollectiveToken surfaces the server's 403 message as is", async () => {
  const mock = startMockServer(() =>
    Response.json(
      { error: "This token requires the tokens:mint scope" },
      { status: 403 },
    )
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.revokeCollectiveToken("swamp_org_key", "myorg", "tok-1"),
      UserError,
    );
    assertEquals(err.message, "This token requires the tokens:mint scope");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - deleteCollectiveToken sends DELETE and resolves on {ok:true}", async () => {
  let seen: { method: string; path: string } | null = null;
  const mock = startMockServer((req) => {
    seen = { method: req.method, path: new URL(req.url).pathname };
    return Response.json({ ok: true });
  });

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await client.deleteCollectiveToken("swamp_test_key", "myorg", "tok-1", {
      collectiveKey: false,
    });
    assertEquals(seen, {
      method: "DELETE",
      path: "/api/v1/collectives/myorg/api-tokens/tok-1",
    });
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - deleteCollectiveToken words a 401 for a collective key as needing a personal login", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "Unauthorized" }, { status: 401 })
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const collectiveErr = await assertRejects(
      () =>
        client.deleteCollectiveToken("swamp_org_key", "myorg", "tok-1", {
          collectiveKey: true,
        }),
      UserError,
    );
    assertStringIncludes(collectiveErr.message, "needs a personal login");
    assertStringIncludes(collectiveErr.message, "swamp auth token revoke");

    const personalErr = await assertRejects(
      () =>
        client.deleteCollectiveToken("swamp_test_key", "myorg", "tok-1", {
          collectiveKey: false,
        }),
      UserError,
    );
    assertEquals(
      personalErr.message,
      "Not authenticated. Sign in with `swamp auth login`.",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - createCollectiveToken sends expiresAt only when given", async () => {
  const bodies: unknown[] = [];
  const mock = startMockServer(async (req) => {
    bodies.push(await req.json());
    return Response.json({
      token: {
        id: "tok-1",
        name: "n",
        keyPrefix: "swamp_org_ab",
        enabled: true,
        expiresAt: "2026-12-03T00:00:00.000Z",
        createdAt: "2026-11-03T00:00:00.000Z",
        lastUsedAt: null,
        scopes: ["serve:*"],
        mintedByTokenId: "tok-parent",
      },
      key: "swamp_org_abc",
    });
  });

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const minted = await client.createCollectiveToken(
      "swamp_org_key",
      "myorg",
      {
        name: "n",
        scopes: ["serve:*"],
        expiresAt: "2026-12-03T00:00:00.000Z",
      },
    );
    await client.createCollectiveToken("swamp_test_key", "myorg", {
      name: "n",
      scopes: ["serve:*"],
    });
    assertEquals(bodies, [
      {
        name: "n",
        scopes: ["serve:*"],
        expiresAt: "2026-12-03T00:00:00.000Z",
      },
      { name: "n", scopes: ["serve:*"] },
    ]);
    assertEquals(minted.token.mintedByTokenId, "tok-parent");
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - createCollectiveToken surfaces the server's 403 and 422 messages as is", async () => {
  const answers = [
    Response.json(
      { error: "A minted token may only hold scopes this token holds: x:y" },
      { status: 403 },
    ),
    Response.json(
      { error: "A minted token may expire at most 90 days from now" },
      { status: 422 },
    ),
    new Response("", { status: 403 }),
  ];
  const mock = startMockServer(() => answers.shift()!);

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const create = () =>
      client.createCollectiveToken("swamp_org_key", "myorg", {
        name: "n",
        scopes: ["x:y"],
      });
    assertEquals(
      (await assertRejects(create, UserError)).message,
      "A minted token may only hold scopes this token holds: x:y",
    );
    assertEquals(
      (await assertRejects(create, UserError)).message,
      "A minted token may expire at most 90 days from now",
    );
    assertStringIncludes(
      (await assertRejects(create, UserError)).message,
      "You do not have permission to create tokens",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - revokePresentingApiKey sends DELETE /api/v1/me/api-key with only the key", async () => {
  let seen: {
    method: string;
    path: string;
    apiKey: string | null;
    body: string;
  } | null = null;
  const mock = startMockServer(async (req) => {
    seen = {
      method: req.method,
      path: new URL(req.url).pathname,
      apiKey: req.headers.get("x-api-key"),
      body: await req.text(),
    };
    return Response.json({ revoked: true, id: "key-123" });
  });

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.revokePresentingApiKey("swamp_test_key");
    assertEquals(result, { kind: "revoked", id: "key-123" });
    assertEquals(seen, {
      method: "DELETE",
      path: "/api/v1/me/api-key",
      apiKey: "swamp_test_key",
      body: "",
    });
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - revokePresentingApiKey maps 401 to already_invalid", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "Unauthorized" }, { status: 401 })
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.revokePresentingApiKey("swamp_test_key");
    assertEquals(result, { kind: "already_invalid" });
  } finally {
    await mock.shutdown();
  }
});

// A 401 from a proxy or gateway (its own auth challenge, or x-api-key
// stripped) says nothing about the key, so it must not read as invalid.
for (
  const [label, body] of [
    ["a plain-text body", "Unauthorized"],
    ["an HTML page", "<html>Proxy authentication required</html>"],
    ["an empty body", ""],
    ["JSON without an error field", '{"message":"denied"}'],
    ["a gateway's JSON error", '{"error":"invalid_token"}'],
  ]
) {
  Deno.test(`SwampClubClient - revokePresentingApiKey throws on a 401 with ${label}`, async () => {
    const mock = startMockServer(() => new Response(body, { status: 401 }));

    try {
      const client = new SwampClubClient(`http://localhost:${mock.port}`);
      const err = await assertRejects(
        () => client.revokePresentingApiKey("swamp_test_key"),
        UserError,
      );
      assertStringIncludes(err.message, "without a swamp-club error body");
    } finally {
      await mock.shutdown();
    }
  });
}

Deno.test("SwampClubClient - revokePresentingApiKey maps 403 to not_personal_key", async () => {
  const mock = startMockServer(() =>
    Response.json({ error: "Only a personal API key can revoke itself" }, {
      status: 403,
    })
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.revokePresentingApiKey("swamp_org_key");
    assertEquals(result, { kind: "not_personal_key" });
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - revokePresentingApiKey maps 404 to unsupported", async () => {
  const mock = startMockServer(() =>
    new Response("Not Found", { status: 404 })
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.revokePresentingApiKey("swamp_test_key");
    assertEquals(result, { kind: "unsupported" });
  } finally {
    await mock.shutdown();
  }
});

// A 2xx that does not confirm the revoke (an SPA index.html fallback, a
// captive portal, a proxy page) must never read as revoked: logout would
// delete credentials whose key is still valid.
for (
  const [label, body] of [
    ["an HTML page", "<!doctype html><html>app shell</html>"],
    ["a JSON null", "null"],
    ["JSON without revoked", '{"id":"key-123"}'],
    ["revoked false", '{"revoked":false,"id":"key-123"}'],
    ["an empty body", ""],
  ]
) {
  Deno.test(`SwampClubClient - revokePresentingApiKey throws on a 200 with ${label}`, async () => {
    const mock = startMockServer(() => new Response(body, { status: 200 }));

    try {
      const client = new SwampClubClient(`http://localhost:${mock.port}`);
      const err = await assertRejects(
        () => client.revokePresentingApiKey("swamp_test_key"),
        UserError,
      );
      assertStringIncludes(err.message, "without confirming");
    } finally {
      await mock.shutdown();
    }
  });
}

Deno.test("SwampClubClient - revokePresentingApiKey treats a 403 without swamp-club's body as a plain HTTP error", async () => {
  const mock = startMockServer(() =>
    new Response("<html>Forbidden by proxy</html>", { status: 403 })
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.revokePresentingApiKey("swamp_test_key"),
      UserError,
    );
    assertStringIncludes(err.message, "answered HTTP 403");
    assertEquals(err.message.includes("personal API key"), false);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - revokePresentingApiKey ends the message cleanly on an empty error body", async () => {
  const mock = startMockServer(() => new Response("  \n", { status: 502 }));

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.revokePresentingApiKey("swamp_test_key"),
      UserError,
    );
    assertEquals(
      err.message,
      `http://localhost:${mock.port} answered HTTP 502.`,
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - revokePresentingApiKey collapses a multi-line error body onto one line", async () => {
  const mock = startMockServer(() =>
    new Response("<html>\n  <body>\n    Bad gateway\n  </body>\n</html>", {
      status: 502,
    })
  );

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.revokePresentingApiKey("swamp_test_key"),
      UserError,
    );
    assertStringIncludes(
      err.message,
      "answered HTTP 502: <html> <body> Bad gateway </body> </html>",
    );
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - revokePresentingApiKey throws on 500 and truncates the body", async () => {
  const longBody = "x".repeat(5000);
  const mock = startMockServer(() => new Response(longBody, { status: 500 }));

  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const err = await assertRejects(
      () => client.revokePresentingApiKey("swamp_test_key"),
      UserError,
    );
    assertStringIncludes(err.message, "HTTP 500");
    assertEquals(err.message.includes(longBody), false);
    assertStringIncludes(err.message, "x".repeat(200) + "…");
  } finally {
    await mock.shutdown();
  }
});

async function verifyAgainst(
  handler: (req: Request) => Response | Promise<Response>,
) {
  const mock = startMockServer(handler);
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    return await client.verifyIdentity(
      "swamp_key123",
      AbortSignal.timeout(5_000),
    );
  } finally {
    await mock.shutdown();
  }
}

Deno.test("SwampClubClient.verifyIdentity: 200 authenticated is verified, with or without a proof", async () => {
  const bare = await verifyAgainst(() =>
    Response.json({ authenticated: true, username: "u" })
  );
  assertEquals(bare.outcome, { kind: "verified", freshProof: false });
  assertEquals(bare.response?.username, "u");

  const withProof = await verifyAgainst(() =>
    Response.json({
      authenticated: true,
      verificationProof: "{}",
      verificationSignature: "sig",
      publicKeys: [{ kid: "k", key: "pk" }],
    })
  );
  assertEquals(withProof.outcome, { kind: "verified", freshProof: true });
});

Deno.test("SwampClubClient.verifyIdentity: sends the key as x-api-key", async () => {
  let seen = "";
  await verifyAgainst((req) => {
    seen = req.headers.get("x-api-key") ?? "";
    return Response.json({ authenticated: true });
  });
  assertEquals(seen, "swamp_key123");
});

Deno.test("SwampClubClient.verifyIdentity: whoami's 401 and authenticated false are rejected", async () => {
  assertEquals(
    (await verifyAgainst(() =>
      Response.json({ authenticated: false }, { status: 401 })
    )).outcome,
    { kind: "rejected", status: 401 },
  );
  assertEquals(
    (await verifyAgainst(() => Response.json({ authenticated: false })))
      .outcome,
    { kind: "rejected", status: 200 },
  );
});

Deno.test("SwampClubClient.verifyIdentity: a gateway's 401 is refused, not rejected", async () => {
  for (
    const res of [
      () => new Response("Unauthorized", { status: 401 }),
      () => Response.json({ error: "invalid_token" }, { status: 401 }),
    ]
  ) {
    assertEquals((await verifyAgainst(res)).outcome, {
      kind: "refused",
      status: 401,
    });
  }
});

Deno.test("SwampClubClient.verifyIdentity: every 403 is refused, never rejected", async () => {
  // whoami never answers 403; gateways do, often with a JSON error body.
  for (
    const res of [
      () => Response.json({ error: "Forbidden" }, { status: 403 }),
      () => new Response("<html>Access denied</html>", { status: 403 }),
    ]
  ) {
    assertEquals((await verifyAgainst(res)).outcome, {
      kind: "refused",
      status: 403,
    });
  }
});

Deno.test("SwampClubClient.verifyIdentity: 429 is refused, carrying Retry-After", async () => {
  assertEquals(
    (await verifyAgainst(() =>
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "30" },
      })
    )).outcome,
    { kind: "refused", status: 429, retryAfterSeconds: 30 },
  );
});

Deno.test("SwampClubClient.verifyIdentity: 5xx is a server error", async () => {
  for (const status of [500, 502, 503]) {
    assertEquals(
      (await verifyAgainst(() => new Response("down", { status }))).outcome,
      { kind: "server_error", status },
    );
  }
});

Deno.test("SwampClubClient.verifyIdentity: a 200 that is not whoami JSON is refused", async () => {
  assertEquals(
    (await verifyAgainst(() => new Response("<html>portal</html>"))).outcome,
    { kind: "refused", status: 200 },
  );
});

Deno.test("SwampClubClient.verifyIdentity: a refused connection is unreachable", async () => {
  const client = new SwampClubClient("http://localhost:1");
  const result = await client.verifyIdentity(
    "k",
    AbortSignal.timeout(5_000),
  );
  assertEquals(result.outcome, {
    kind: "unreachable",
    reason: "connection failed",
  });
});

Deno.test("SwampClubClient.verifyIdentity: a timeout is unreachable", async () => {
  const release = Promise.withResolvers<void>();
  const mock = startMockServer(async () => {
    await release.promise;
    return Response.json({ authenticated: true });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const ac = new AbortController();
    const pending = client.verifyIdentity("k", ac.signal);
    ac.abort();
    assertEquals((await pending).outcome, {
      kind: "unreachable",
      reason: "timeout",
    });
  } finally {
    release.resolve();
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient.verifyIdentity: a 200 that is not swamp-club's answer is refused, never rejected", async () => {
  for (
    const body of ["{}", "[]", '"ok"', "1", "null", '{"authenticated":"yes"}']
  ) {
    assertEquals(
      (await verifyAgainst(() =>
        new Response(body, { headers: { "content-type": "application/json" } })
      )).outcome,
      { kind: "refused", status: 200 },
      body,
    );
  }
});

Deno.test("SwampClubClient.verifyIdentity: a body cut off by the timeout is unreachable", async () => {
  const mock = startMockServer(() => {
    const stream = new ReadableStream({ start() {} });
    return new Response(stream, { status: 200 });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    const result = await client.verifyIdentity("k", AbortSignal.timeout(200));
    assertEquals(result.outcome, { kind: "unreachable", reason: "timeout" });
  } finally {
    await mock.shutdown();
  }
});

// the last answer repeats once the script runs out
function scriptedFetch(script: (number | "timeout")[]) {
  const calls: string[] = [];
  const fetch = (url: string | URL, _init?: RequestInit) => {
    calls.push(String(url));
    const next = script[Math.min(calls.length - 1, script.length - 1)];
    if (next === "timeout") {
      return Promise.reject(
        new DOMException("The operation timed out.", "TimeoutError"),
      );
    }
    return Promise.resolve(
      next === 200
        ? Response.json({ authenticated: true, username: "u" })
        : new Response("busy", {
          status: next,
          headers: next === 429 ? { "retry-after": "1" } : {},
        }),
    );
  };
  return { calls, fetch };
}

for (const status of [502, 503, 504]) {
  Deno.test(`SwampClubClient - whoami retries an HTTP ${status} and returns the answer`, async () => {
    const { calls, fetch } = scriptedFetch([status, 200]);
    const client = new SwampClubClient("http://club.test", {}, {
      sleep: noSleep,
      fetch,
    });
    const result = await client.whoami("key");
    assertEquals(result.username, "u");
    assertEquals(calls.length, 2);
  });
}

Deno.test("SwampClubClient - whoami retries an attempt that timed out", async () => {
  const { calls, fetch } = scriptedFetch(["timeout", 200]);
  const client = new SwampClubClient("http://club.test", {}, {
    sleep: noSleep,
    fetch,
  });
  assertEquals((await client.whoami("key")).authenticated, true);
  assertEquals(calls.length, 2);
});

Deno.test("SwampClubClient - whoami that stays unavailable fails with the status and its attempts", async () => {
  const { calls, fetch } = scriptedFetch([503]);
  const client = new SwampClubClient("http://club.test", {}, {
    sleep: noSleep,
    fetch,
  });
  const error = await assertRejects(
    () => client.whoami("key"),
    UserError,
    "swamp-club is unavailable (HTTP 503, still failing after 6 attempts",
  );
  assertEquals(calls.length, 6);
  assertStringIncludes(error.message, "attempts over");
});

Deno.test("SwampClubClient - whoami with retry: false asks once, as startup scope resolution needs", async () => {
  const { calls, fetch } = scriptedFetch([503, 200]);
  const client = new SwampClubClient("http://club.test", {}, {
    sleep: noSleep,
    fetch,
  });
  await assertRejects(
    () => client.whoami("key", undefined, { retry: false }),
    UserError,
    "swamp-club is unavailable (HTTP 503). Try again in a few minutes.",
  );
  assertEquals(calls.length, 1);
});

Deno.test("SwampClubClient - whoami keeps its wording for a status that is not a server fault", async () => {
  const { fetch } = scriptedFetch([404]);
  const client = new SwampClubClient("http://club.test", {}, {
    sleep: noSleep,
    fetch,
  });
  await assertRejects(
    () => client.whoami("key"),
    UserError,
    "Whoami request failed (HTTP 404)",
  );
});

Deno.test("SwampClubClient - whoami does not retry a 401", async () => {
  const { calls, fetch } = scriptedFetch([401]);
  const client = new SwampClubClient("http://club.test", {}, {
    sleep: noSleep,
    fetch,
  });
  assertEquals(await client.whoami("bad"), { authenticated: false });
  assertEquals(calls.length, 1);
});

Deno.test("SwampClubClient - whoami waits out a 429's Retry-After and retries", async () => {
  const waits: number[] = [];
  const { calls, fetch } = scriptedFetch([429, 200]);
  const client = new SwampClubClient("http://club.test", {}, {
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
    fetch,
  });
  assertEquals((await client.whoami("key")).username, "u");
  assertEquals(calls.length, 2);
  assertEquals(waits.length, 1);
  assertEquals(waits[0] >= 1000, true);
});

Deno.test("SwampClubClient - whoami timing out on every attempt says so, with the timeout code", async () => {
  const { fetch } = scriptedFetch(["timeout"]);
  const client = new SwampClubClient("http://club.test", {}, {
    sleep: noSleep,
    fetch,
  });
  const error = await assertRejects(
    () => client.whoami("key"),
    UserError,
    "Request to http://club.test/api/whoami timed out (15s per attempt) after 6 attempts over",
  );
  assertEquals((error as UserError).code, "timeout");
});

Deno.test("SwampClubClient - whoami past the caller's deadline reports the time it took, not the attempt timeout", async () => {
  const deadline = new AbortController();
  const { fetch } = scriptedFetch([503]);
  const client = new SwampClubClient("http://club.test", {}, {
    sleep: () => {
      deadline.abort(new DOMException("deadline", "TimeoutError"));
      return Promise.reject(deadline.signal.reason);
    },
    fetch,
  });
  const error = await assertRejects(
    () => client.whoami("key", deadline.signal),
    UserError,
    "Request to http://club.test/api/whoami timed out after ",
  );
  assertEquals((error as UserError).code, "timeout");
  assertEquals(error.message.includes("15s"), false);
});

Deno.test("SwampClubClient - whoami stops retrying when the caller aborts", async () => {
  const controller = new AbortController();
  const { calls, fetch } = scriptedFetch([503]);
  const client = new SwampClubClient("http://club.test", {}, {
    sleep: () => {
      controller.abort(new DOMException("stop", "AbortError"));
      return Promise.reject(controller.signal.reason);
    },
    fetch,
  });
  await assertRejects(() => client.whoami("key", controller.signal));
  assertEquals(calls.length, 1);
});

Deno.test("SwampClubClient - verifyIdentity still asks once, so the auth gate stays fast", async () => {
  let requests = 0;
  const mock = startMockServer((_req) => {
    requests++;
    return new Response("busy", { status: 503 });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`, {}, {
      sleep: noSleep,
    });
    await client.verifyIdentity("key", AbortSignal.timeout(5000));
    assertEquals(requests, 1);
  } finally {
    await mock.shutdown();
  }
});

const inboxFixture = JSON.parse(
  await Deno.readTextFile(
    new URL("./inbox_responses.fixture.json", import.meta.url),
  ),
);

interface IdempotentRead {
  name: string;
  path: string;
  body: unknown;
  call: (client: SwampClubClient, signal?: AbortSignal) => Promise<unknown>;
}

// retrying reads other than whoami, which has its own tests; one moved back to single-attempt fetch fails these
const IDEMPOTENT_READS: IdempotentRead[] = [
  {
    name: "fetchIssue",
    path: "/api/v1/lab/issues/7",
    body: { issue: { number: 7 }, comments: [] },
    call: (client) => client.fetchIssue("key", 7),
  },
  {
    name: "searchIssues",
    path: "/api/v1/lab/issues",
    body: { issues: [], total: 0 },
    call: (client) => client.searchIssues("key", { q: "x" }),
  },
  {
    name: "fetchGenesisPass",
    path: "/api/u/someone/genesis",
    body: {},
    call: (client, signal) => client.fetchGenesisPass("someone", signal),
  },
  {
    name: "fetchGhostGenesisPass",
    path: "/api/quest/genesis/ghost",
    body: {},
    call: (client, signal) => client.fetchGhostGenesisPass(signal),
  },
  {
    name: "listCollectiveTokens",
    path: "/api/v1/collectives/acme/api-tokens",
    body: { tokens: [] },
    call: (client, signal) =>
      client.listCollectiveTokens("key", "acme", signal),
  },
  {
    name: "listInboxMessages",
    path: "/api/inbox/messages",
    body: inboxFixture.messagesPage,
    call: (client, signal) => client.listInboxMessages("key", {}, signal),
  },
  {
    name: "getInboxMessage",
    path: `/api/inbox/messages/${inboxFixture.message.id}`,
    body: inboxFixture.message,
    call: (client, signal) =>
      client.getInboxMessage("key", inboxFixture.message.id, signal),
  },
];

// the last step repeats once the script runs out
function readScript(read: IdempotentRead, script: (number | "timeout")[]) {
  const calls: URL[] = [];
  const fetch = (url: string | URL, _init?: RequestInit) => {
    calls.push(new URL(String(url)));
    const next = script[Math.min(calls.length - 1, script.length - 1)];
    if (next === "timeout") {
      return Promise.reject(
        new DOMException("The operation timed out.", "TimeoutError"),
      );
    }
    return Promise.resolve(
      next === 200
        ? Response.json(read.body)
        : Response.json({ error: "busy" }, { status: next }),
    );
  };
  return { calls, fetch };
}

for (const read of IDEMPOTENT_READS) {
  Deno.test(`SwampClubClient - ${read.name} retries a 503 and returns the answer`, async () => {
    const { calls, fetch } = readScript(read, [503, 200]);
    const client = new SwampClubClient("http://club.test", {}, {
      sleep: noSleep,
      fetch,
    });
    await read.call(client);
    assertEquals(calls.length, 2);
    assertEquals(calls[1].pathname, read.path);
  });

  Deno.test(`SwampClubClient - ${read.name} retries an attempt that timed out`, async () => {
    const { calls, fetch } = readScript(read, ["timeout", 200]);
    const client = new SwampClubClient("http://club.test", {}, {
      sleep: noSleep,
      fetch,
    });
    await read.call(client);
    assertEquals(calls.length, 2);
  });

  for (const status of [401, 403, 404]) {
    Deno.test(`SwampClubClient - ${read.name} does not retry an HTTP ${status}`, async () => {
      const { calls, fetch } = readScript(read, [status, 200]);
      const client = new SwampClubClient("http://club.test", {}, {
        sleep: noSleep,
        fetch,
      });
      await assertRejects(() => read.call(client), UserError);
      assertEquals(calls.length, 1);
    });
  }

  Deno.test(`SwampClubClient - ${read.name} stops retrying when the caller aborts`, async () => {
    const controller = new AbortController();
    const { calls, fetch } = readScript(read, [503]);
    const client = new SwampClubClient("http://club.test", {}, {
      sleep: () => {
        controller.abort(new DOMException("stop", "AbortError"));
        return Promise.reject(controller.signal.reason);
      },
      fetch,
    });
    // fetchIssue and searchIssues take no signal; an aborted wait still ends them
    await assertRejects(() => read.call(client, controller.signal));
    assertEquals(calls.length, 1);
  });
}

Deno.test("SwampClubClient - fetchIssue that stays unavailable keeps its message and names the attempts", async () => {
  const read = IDEMPOTENT_READS[0];
  const { calls, fetch } = readScript(read, [504]);
  const client = new SwampClubClient("http://club.test", {}, {
    sleep: noSleep,
    fetch,
  });
  const error = await assertRejects(
    () => read.call(client),
    UserError,
    "Failed to fetch issue #7 (HTTP 504) after 6 attempts over ",
  );
  assertEquals(calls.length, 6);
  assertStringIncludes(error.message, ': {"error":"busy"}');
});

Deno.test("SwampClubClient - getInboxMessage that stays unavailable keeps its message and names the attempts", async () => {
  const read = IDEMPOTENT_READS[6];
  const { fetch } = readScript(read, [503]);
  const client = new SwampClubClient("http://club.test", {}, {
    sleep: noSleep,
    fetch,
  });
  const error = await assertRejects(
    () => read.call(client),
    UserError,
    `Failed to fetch message ${inboxFixture.message.id} (HTTP 503) after 6 attempts over `,
  );
  assertStringIncludes(error.message, ": busy");
});

Deno.test("SwampClubClient - searchIssues' retry warning leaves out the query string", async () => {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["swamp", "http", "retry"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    const { fetch } = readScript(IDEMPOTENT_READS[1], [503, 200]);
    const client = new SwampClubClient("http://club.test", {}, {
      sleep: noSleep,
      fetch,
    });
    await client.searchIssues("key", { q: "secret-term" });
  } finally {
    await resetLogging();
  }
  assertEquals(records.length, 1);
  const line = records[0].message.join("");
  assertStringIncludes(line, "GET http://club.test/api/v1/lab/issues ");
  assertEquals(line.includes("secret-term"), false);
});

Deno.test("SwampClubClient - a write is not retried on a 503", async () => {
  let calls = 0;
  const client = new SwampClubClient("http://club.test", {}, {
    sleep: noSleep,
    fetch: () => {
      calls++;
      return Promise.resolve(
        Response.json({ error: "busy" }, { status: 503 }),
      );
    },
  });
  await assertRejects(
    () => client.markInboxRead("key", [inboxFixture.message.id]),
    UserError,
  );
  assertEquals(calls, 1);
});

/** swamp-club answering every request with a redirect to a second server */
function redirectingClub(status = 302) {
  const elsewhere: Array<{ apiKey: string | null; body: string }> = [];
  const target = startMockServer(async (req) => {
    elsewhere.push({
      apiKey: req.headers.get("x-api-key"),
      body: await req.text(),
    });
    return Response.json({ authenticated: true });
  });
  const club = startMockServer(async (req) => {
    await req.body?.cancel();
    const url = new URL(req.url);
    return new Response(null, {
      status,
      headers: { location: `http://localhost:${target.port}${url.pathname}` },
    });
  });
  return {
    client: new SwampClubClient(`http://localhost:${club.port}`, {}, {
      sleep: () => Promise.resolve(),
    }),
    elsewhere,
    async [Symbol.asyncDispose]() {
      await club.shutdown();
      await target.shutdown();
    },
  };
}

Deno.test("SwampClubClient: signIn refuses a redirect and the password never reaches its target", async () => {
  await using club = redirectingClub(307);
  const err = await assertRejects(
    () => club.client.signIn("testuser", "password-canary"),
    UserError,
  );
  assertEquals(err.code, REDIRECT_REFUSED_CODE);
  assertStringIncludes(
    err.message,
    "answered POST /api/auth/sign-in/username with a redirect (HTTP 307)",
  );
  assertEquals(club.elsewhere, []);
});

Deno.test("SwampClubClient: a retried read refuses a redirect, with or without a key", async () => {
  for (const apiKey of ["swamp_key-canary", undefined]) {
    await using club = redirectingClub();
    const err = await assertRejects(
      () => club.client.fetchIssue(apiKey, 42),
      UserError,
    );
    assertEquals(err.code, REDIRECT_REFUSED_CODE, String(apiKey));
    assertEquals(club.elsewhere, [], String(apiKey));
  }
});

Deno.test("SwampClubClient.verifyIdentity: a redirect is refused, never rejected, and not followed", async () => {
  await using club = redirectingClub();
  const result = await club.client.verifyIdentity(
    "swamp_key-canary",
    AbortSignal.timeout(5_000),
  );
  assertEquals(result.outcome, { kind: "refused", status: 302 });
  assertEquals(club.elsewhere, []);
});

Deno.test("SwampClubClient.inboxSummary: a redirect fails the summary and is not followed", async () => {
  await using club = redirectingClub();
  const result = await club.client.inboxSummary(
    "swamp_key-canary",
    null,
    AbortSignal.timeout(5_000),
  );
  assertEquals(result.kind, "failed");
  assertEquals(club.elsewhere, []);
});

Deno.test("SwampClubClient - sessionAccount reads the account behind a bearer session", async () => {
  const seen: Array<{ path: string; auth: string | null }> = [];
  const mock = startMockServer((req) => {
    seen.push({
      path: new URL(req.url).pathname,
      auth: req.headers.get("authorization"),
    });
    return Response.json({
      session: { id: "sess" },
      user: { id: "user-1", username: "ada", email: "ada@example.com" },
    });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    assertEquals(await client.sessionAccount("tok"), {
      id: "user-1",
      username: "ada",
    });
    assertEquals(seen, [{ path: "/api/auth/get-session", auth: "Bearer tok" }]);
  } finally {
    await mock.shutdown();
  }
});

Deno.test("SwampClubClient - sessionAccount is null for a session that is not live", async () => {
  for (
    const answer of [
      () => new Response("", { status: 401 }),
      () => Response.json(null),
      () => Response.json({ user: { username: "no id" } }),
    ]
  ) {
    const mock = startMockServer(answer);
    try {
      const client = new SwampClubClient(`http://localhost:${mock.port}`);
      assertEquals(await client.sessionAccount("tok"), null);
    } finally {
      await mock.shutdown();
    }
  }
});

Deno.test("SwampClubClient - endSession signs the bearer session out, and an ended one is fine", async () => {
  const seen: Array<{ method: string; path: string; auth: string | null }> = [];
  let status = 200;
  const mock = startMockServer((req) => {
    seen.push({
      method: req.method,
      path: new URL(req.url).pathname,
      auth: req.headers.get("authorization"),
    });
    return new Response("{}", { status });
  });
  try {
    const client = new SwampClubClient(`http://localhost:${mock.port}`);
    await client.endSession("tok");
    status = 401;
    await client.endSession("tok");
    status = 500;
    await assertRejects(() => client.endSession("tok"), UserError);
    assertEquals(seen[0], {
      method: "POST",
      path: "/api/auth/sign-out",
      auth: "Bearer tok",
    });
  } finally {
    await mock.shutdown();
  }
});
