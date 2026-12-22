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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { withMockedFetch } from "@swamp-club/swamp-testing";
import { UserError } from "../../domain/errors.ts";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  authLogin,
  type AuthLoginDeps,
  type AuthLoginEvent,
  type AuthLoginInput,
  createAuthLoginDeps,
  DeviceAuthPendingError,
  DeviceAuthRefusedError,
} from "./login.ts";

function makeDeps(overrides: Partial<AuthLoginDeps> = {}): AuthLoginDeps {
  return {
    openBrowser: () => Promise.resolve(true),
    startDeviceAuth: () =>
      Promise.resolve({
        deviceCode: "device-abc-123",
        userCode: "ABCD-1234",
        verificationUri: "https://swamp-club.com/device",
        verificationUriComplete:
          "https://swamp-club.com/device?user_code=ABCD-1234",
        expiresIn: 900,
        interval: 0.001,
      }),
    pollDeviceToken: () =>
      Promise.resolve({ accessToken: "session-token-abc" }),
    signIn: (_serverUrl: string, _username: string, _password: string) =>
      Promise.resolve({ token: "session-token-abc", username: "testuser" }),
    readCredentials: (_prefilled) =>
      Promise.resolve({ username: "testuser", password: "testpass" }),
    createApiKey: (
      _serverUrl: string,
      _sessionToken: string,
      _keyName: string,
    ) => Promise.resolve({ id: "key-id-1", key: "swamp_testapikey123456" }),
    whoami: (_serverUrl: string, _apiKey: string) =>
      Promise.resolve({
        username: "testuser",
        email: "test@example.com",
        name: "Test User",
        collectives: ["org1"],
      }),
    saveCredentials: () => Promise.resolve(),
    getHostname: () => "testhost",
    ...overrides,
  };
}

function makeInput(overrides: Partial<AuthLoginInput> = {}): AuthLoginInput {
  return {
    serverUrl: "https://swamp-club.com",
    useBrowserFlow: false,
    ...overrides,
  };
}

Deno.test("authLogin: successful device flow emits correct event sequence", async () => {
  let savedCreds: Record<string, unknown> = {};
  const deps = makeDeps({
    saveCredentials: (creds) => {
      savedCreds = creds as unknown as Record<string, unknown>;
      return Promise.resolve();
    },
  });
  const input = makeInput({ useBrowserFlow: true });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  const kinds = events.map((e) => e.kind);
  assertEquals(kinds, [
    "device_verification",
    "opening_browser",
    "polling",
    "securing_session",
    "completed",
  ]);

  const deviceEvent = events[0] as Extract<
    AuthLoginEvent,
    { kind: "device_verification" }
  >;
  assertEquals(deviceEvent.userCode, "ABCD-1234");
  assertEquals(
    deviceEvent.verificationUri,
    "https://swamp-club.com/device",
  );
  assertEquals(
    deviceEvent.verificationUriComplete,
    "https://swamp-club.com/device?user_code=ABCD-1234",
  );

  const completed = events[4] as Extract<
    AuthLoginEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.username, "testuser");
  assertEquals(completed.data.email, "test@example.com");
  assertEquals(completed.data.serverUrl, "https://swamp-club.com");
  assertEquals(completed.data.apiKey, "swamp_testapikey123456");

  assertEquals(savedCreds.username, "testuser");
  assertEquals(savedCreds.apiKey, "swamp_testapikey123456");
});

Deno.test("authLogin: browser open failure emits browser_open_failed but completes", async () => {
  const deps = makeDeps({
    openBrowser: () => Promise.resolve(false),
  });
  const input = makeInput({ useBrowserFlow: true });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  const kinds = events.map((e) => e.kind);
  assertEquals(kinds, [
    "device_verification",
    "opening_browser",
    "browser_open_failed",
    "polling",
    "securing_session",
    "completed",
  ]);

  const failedEvent = events[2] as Extract<
    AuthLoginEvent,
    { kind: "browser_open_failed" }
  >;
  assertEquals(
    failedEvent.message.includes("Could not open browser"),
    true,
  );
});

Deno.test("authLogin: retries polling on pending status", async () => {
  let pollCount = 0;
  const deps = makeDeps({
    pollDeviceToken: () => {
      pollCount++;
      if (pollCount < 3) {
        return Promise.reject(new DeviceAuthPendingError());
      }
      return Promise.resolve({ accessToken: "session-token-abc" });
    },
  });
  const input = makeInput({ useBrowserFlow: true });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  const kinds = events.map((e) => e.kind);
  assertEquals(kinds, [
    "device_verification",
    "opening_browser",
    "polling",
    "polling",
    "polling",
    "securing_session",
    "completed",
  ]);
  assertEquals(pollCount, 3);
});

Deno.test("authLogin: yields error on poll failure", async () => {
  const deps = makeDeps({
    pollDeviceToken: () =>
      Promise.reject(
        new Error("Device authorization failed: access_denied"),
      ),
  });
  const input = makeInput({ useBrowserFlow: true });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  const kinds = events.map((e) => e.kind);
  assertEquals(kinds, [
    "device_verification",
    "opening_browser",
    "polling",
    "error",
  ]);

  const errorEvent = events[3] as Extract<
    AuthLoginEvent,
    { kind: "error" }
  >;
  assertEquals(
    errorEvent.error.message.includes("Device authorization failed"),
    true,
  );
});

Deno.test("authLogin: successful stdin flow with provided credentials", async () => {
  const deps = makeDeps();
  const input = makeInput({
    useBrowserFlow: false,
    username: "myuser",
    password: "mypass",
  });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  const kinds = events.map((e) => e.kind);
  assertEquals(kinds, ["securing_session", "completed"]);

  const completed = events[1] as Extract<
    AuthLoginEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.username, "testuser");
  assertEquals(completed.data.serverUrl, "https://swamp-club.com");
});

Deno.test("authLogin: stdin flow reads credentials when not provided", async () => {
  let readCalled = false;
  const deps = makeDeps({
    readCredentials: (_prefilled) => {
      readCalled = true;
      return Promise.resolve({ username: "interactive", password: "secret" });
    },
    signIn: (_serverUrl: string, _username: string, _password: string) =>
      Promise.resolve({ token: "tok", username: "interactive" }),
    whoami: (_serverUrl: string, _apiKey: string) =>
      Promise.resolve({
        username: "interactive",
        email: "interactive@example.com",
      }),
  });
  const input = makeInput({ useBrowserFlow: false });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  assertEquals(readCalled, true);
  const completed = events[events.length - 1] as Extract<
    AuthLoginEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.username, "interactive");
});

Deno.test("authLogin: stdin flow missing credentials yields validation error", async () => {
  const deps = makeDeps({
    readCredentials: (_prefilled) =>
      Promise.resolve({ username: "", password: "" }),
  });
  const input = makeInput({ useBrowserFlow: false });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  assertEquals(events.length, 1);
  const errorEvent = events[0] as Extract<
    AuthLoginEvent,
    { kind: "error" }
  >;
  assertEquals(errorEvent.kind, "error");
  assertEquals(errorEvent.error.code, "validation_failed");
  assertEquals(
    errorEvent.error.message,
    "Username and password are required.",
  );
});

function assertNoTerminalError(events: AuthLoginEvent[]): void {
  assertEquals(events.length, 1);
  const errorEvent = events[0] as Extract<
    AuthLoginEvent,
    { kind: "error" }
  >;
  assertEquals(errorEvent.kind, "error");
  assertEquals(errorEvent.error.code, "validation_failed");
  const message = errorEvent.error.message;
  assertEquals(
    message.startsWith("Username and password are required. "),
    true,
  );
  assertStringIncludes(message, "SWAMP_API_KEY environment variable");
  assertStringIncludes(message, "SWAMP_API_KEY_FILE");
  assertStringIncludes(
    message,
    "printf 'mypassword\\n' | swamp auth login --username alice --no-browser",
  );
}

Deno.test("authLogin: stdin flow without a terminal or username fails without prompting", async () => {
  let readCalled = false;
  const deps = makeDeps({
    readCredentials: (_prefilled) => {
      readCalled = true;
      return Promise.resolve({ username: "", password: "" });
    },
  });
  const input = makeInput({ useBrowserFlow: false, stdinIsTerminal: false });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  assertEquals(readCalled, false);
  assertNoTerminalError(events);
});

Deno.test("authLogin: stdin flow without a terminal fails when only --password is given", async () => {
  let readCalled = false;
  const deps = makeDeps({
    readCredentials: (_prefilled) => {
      readCalled = true;
      return Promise.resolve({ username: "", password: "pw" });
    },
  });
  const input = makeInput({
    useBrowserFlow: false,
    stdinIsTerminal: false,
    password: "pw",
  });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  assertEquals(readCalled, false);
  assertNoTerminalError(events);
});

Deno.test("authLogin: stdin flow without a terminal still reads a piped password with --username", async () => {
  let prefilledArg: { username?: string; password?: string } | undefined;
  const deps = makeDeps({
    readCredentials: (prefilled) => {
      prefilledArg = prefilled;
      return Promise.resolve({ username: "alice", password: "piped" });
    },
  });
  const input = makeInput({
    useBrowserFlow: false,
    stdinIsTerminal: false,
    username: "alice",
  });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  assertEquals(prefilledArg?.username, "alice");
  assertEquals(events[events.length - 1].kind, "completed");
});

Deno.test("authLogin: stdin flow with --username skips username prompt", async () => {
  let prefilledArg: { username?: string; password?: string } | undefined;
  const deps = makeDeps({
    readCredentials: (prefilled) => {
      prefilledArg = prefilled;
      return Promise.resolve({
        username: prefilled?.username ?? "prompted",
        password: "prompted-pass",
      });
    },
  });
  const input = makeInput({
    useBrowserFlow: false,
    username: "alice",
  });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  assertEquals(prefilledArg?.username, "alice");
  assertEquals(prefilledArg?.password, undefined);

  const kinds = events.map((e) => e.kind);
  assertEquals(kinds, ["securing_session", "completed"]);
});

Deno.test("authLogin: stdin flow with --password skips password prompt", async () => {
  let prefilledArg: { username?: string; password?: string } | undefined;
  const deps = makeDeps({
    readCredentials: (prefilled) => {
      prefilledArg = prefilled;
      return Promise.resolve({
        username: "prompted-user",
        password: prefilled?.password ?? "prompted",
      });
    },
  });
  const input = makeInput({
    useBrowserFlow: false,
    password: "secret",
  });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  assertEquals(prefilledArg?.username, undefined);
  assertEquals(prefilledArg?.password, "secret");

  const kinds = events.map((e) => e.kind);
  assertEquals(kinds, ["securing_session", "completed"]);
});

Deno.test("authLogin: stdin flow with both --username and --password skips all prompts", async () => {
  let readCalled = false;
  const deps = makeDeps({
    readCredentials: (_prefilled) => {
      readCalled = true;
      return Promise.resolve({
        username: "should-not-be-called",
        password: "x",
      });
    },
  });
  const input = makeInput({
    useBrowserFlow: false,
    username: "alice",
    password: "secret",
  });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  assertEquals(readCalled, false);

  const kinds = events.map((e) => e.kind);
  assertEquals(kinds, ["securing_session", "completed"]);
});

Deno.test("authLogin: device flow passes correct client_id and server URL", async () => {
  let capturedServerUrl = "";
  let capturedClientId = "";
  const deps = makeDeps({
    startDeviceAuth: (serverUrl, clientId) => {
      capturedServerUrl = serverUrl;
      capturedClientId = clientId;
      return Promise.resolve({
        deviceCode: "device-abc-123",
        userCode: "WXYZ-5678",
        verificationUri: "https://swamp-club.com/device",
        expiresIn: 900,
        interval: 0.001,
      });
    },
  });
  const input = makeInput({
    useBrowserFlow: true,
    serverUrl: "https://custom-server.example.com",
  });

  await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  assertEquals(capturedServerUrl, "https://custom-server.example.com");
  assertEquals(capturedClientId, "swamp-cli");
});

Deno.test("authLogin: device flow times out when expiresIn elapses", async () => {
  const deps = makeDeps({
    startDeviceAuth: () =>
      Promise.resolve({
        deviceCode: "device-abc-123",
        userCode: "ABCD-1234",
        verificationUri: "https://swamp-club.com/device",
        expiresIn: 0.001,
        interval: 0.001,
      }),
    pollDeviceToken: () => Promise.reject(new DeviceAuthPendingError()),
  });
  const input = makeInput({
    useBrowserFlow: true,
    minDeviceAuthExpiryMs: 1,
  });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.message, "Device authorization timed out");
  }
});

Deno.test("authLogin: device flow applies minimum expiry floor over short server value", async () => {
  let pollCount = 0;
  const deps = makeDeps({
    startDeviceAuth: () =>
      Promise.resolve({
        deviceCode: "device-abc-123",
        userCode: "ABCD-1234",
        verificationUri: "https://swamp-club.com/device",
        expiresIn: 0.001,
        interval: 0.001,
      }),
    pollDeviceToken: () => {
      pollCount++;
      if (pollCount >= 3) {
        return Promise.resolve({ accessToken: "session-token-abc" });
      }
      return Promise.reject(new DeviceAuthPendingError());
    },
  });
  const input = makeInput({
    useBrowserFlow: true,
    minDeviceAuthExpiryMs: 500,
  });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  const kinds = events.map((e) => e.kind);
  assertEquals(kinds.includes("completed"), true);
  assertEquals(pollCount >= 3, true);
});

Deno.test("authLogin: slow_down increases polling interval", async () => {
  let pollCount = 0;
  const deps = makeDeps({
    startDeviceAuth: () =>
      Promise.resolve({
        deviceCode: "device-abc-123",
        userCode: "ABCD-1234",
        verificationUri: "https://swamp-club.com/device",
        expiresIn: 900,
        interval: 0.001,
      }),
    pollDeviceToken: () => {
      pollCount++;
      if (pollCount === 1) {
        return Promise.reject(new DeviceAuthPendingError(true));
      }
      return Promise.resolve({ accessToken: "session-token-abc" });
    },
  });
  const input = makeInput({ useBrowserFlow: true });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  const kinds = events.map((e) => e.kind);
  assertEquals(kinds, [
    "device_verification",
    "opening_browser",
    "polling",
    "polling",
    "securing_session",
    "completed",
  ]);
  assertEquals(pollCount, 2);
});

// swamp-club expires login keys only when their name matches this shape; any
// other name never expires, so the format is pinned here
const SERVER_LOGIN_KEY_NAME = /^cli-.{0,14}-\d{13}$/;

for (
  const hostname of ["h", "exactly14chars", "a-much-longer-hostname.local"]
) {
  Deno.test(`authLogin: key name matches the server's login-key rule (${hostname})`, async () => {
    let keyName = "";
    const deps = makeDeps({
      getHostname: () => hostname,
      createApiKey: (_serverUrl, _sessionToken, name) => {
        keyName = name;
        return Promise.resolve({ id: "key-id-1", key: "swamp_testapikey" });
      },
    });

    await collect<AuthLoginEvent>(
      authLogin(createLibSwampContext(), deps, makeInput()),
    );

    assertEquals(SERVER_LOGIN_KEY_NAME.test(keyName), true, keyName);
    // BetterAuth's maximumNameLength
    assertEquals(keyName.length <= 32, true, keyName);
  });
}

const UNREACHABLE = "http://localhost:1";

function refusedFetch(): Response {
  throw new TypeError("Fetch failed: Requests to port 1 are blocked");
}

function timedOutFetch(): Response {
  throw new DOMException("Signal timed out.", "TimeoutError");
}

function brokenBodyFetch(): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new TypeError("connection reset"));
      },
    }),
  );
}

Deno.test("createAuthLoginDeps: startDeviceAuth reports an unreachable server as a UserError", async () => {
  const deps = createAuthLoginDeps();
  await withMockedFetch(refusedFetch, async () => {
    const err = await assertRejects(
      () =>
        deps.startDeviceAuth(
          UNREACHABLE,
          "swamp-cli",
          new AbortController().signal,
        ),
      UserError,
    );
    assertEquals(
      err.message,
      "Could not connect to http://localhost:1: Fetch failed: Requests to port 1 are blocked",
    );
  });
});

Deno.test("createAuthLoginDeps: startDeviceAuth reports a timeout as a UserError", async () => {
  const deps = createAuthLoginDeps();
  await withMockedFetch(timedOutFetch, async () => {
    const err = await assertRejects(
      () =>
        deps.startDeviceAuth(
          UNREACHABLE,
          "swamp-cli",
          new AbortController().signal,
        ),
      UserError,
    );
    assertEquals(
      err.message,
      "Request to http://localhost:1/api/auth/device/code timed out.",
    );
    assertEquals(err.code, "timeout");
  });
});

Deno.test("createAuthLoginDeps: startDeviceAuth reports a body that fails mid-read as a UserError", async () => {
  const deps = createAuthLoginDeps();
  await withMockedFetch(brokenBodyFetch, async () => {
    const err = await assertRejects(
      () =>
        deps.startDeviceAuth(
          UNREACHABLE,
          "swamp-cli",
          new AbortController().signal,
        ),
      UserError,
    );
    assertEquals(
      err.message,
      "Could not connect to http://localhost:1: connection reset",
    );
  });
});

Deno.test("createAuthLoginDeps: startDeviceAuth keeps the HTTP error message", async () => {
  const deps = createAuthLoginDeps();
  await withMockedFetch([new Response("nope", { status: 500 })], async () => {
    const err = await assertRejects(
      () =>
        deps.startDeviceAuth(
          UNREACHABLE,
          "swamp-cli",
          new AbortController().signal,
        ),
      UserError,
    );
    assertEquals(err.message, "Failed to start device authorization: 500 nope");
  });
});

Deno.test("createAuthLoginDeps: pollDeviceToken reports an unreachable server as a UserError", async () => {
  const deps = createAuthLoginDeps();
  await withMockedFetch(refusedFetch, async () => {
    const err = await assertRejects(
      () =>
        deps.pollDeviceToken(
          UNREACHABLE,
          "device-abc-123",
          "swamp-cli",
          new AbortController().signal,
        ),
      UserError,
    );
    assertEquals(
      err.message,
      "Could not connect to http://localhost:1: Fetch failed: Requests to port 1 are blocked",
    );
  });
});

Deno.test("createAuthLoginDeps: pollDeviceToken reports a body that fails mid-read as a UserError", async () => {
  const deps = createAuthLoginDeps();
  await withMockedFetch(brokenBodyFetch, async () => {
    const err = await assertRejects(
      () =>
        deps.pollDeviceToken(
          UNREACHABLE,
          "device-abc-123",
          "swamp-cli",
          new AbortController().signal,
        ),
      UserError,
    );
    assertEquals(
      err.message,
      "Could not connect to http://localhost:1: connection reset",
    );
  });
});

Deno.test("createAuthLoginDeps: pollDeviceToken keeps the pending response", async () => {
  const deps = createAuthLoginDeps();
  await withMockedFetch(
    [Response.json({ error: "authorization_pending" }, { status: 400 })],
    async () => {
      await assertRejects(
        () =>
          deps.pollDeviceToken(
            UNREACHABLE,
            "device-abc-123",
            "swamp-cli",
            new AbortController().signal,
          ),
        DeviceAuthPendingError,
      );
    },
  );
});

Deno.test("authLogin: device flow rethrows a start failure before any event", async () => {
  const deps = makeDeps({
    startDeviceAuth: () =>
      Promise.reject(
        new UserError("Could not connect to http://localhost:1: refused"),
      ),
  });
  const events: AuthLoginEvent[] = [];
  await assertRejects(
    async () => {
      for await (
        const event of authLogin(
          createLibSwampContext(),
          deps,
          makeInput({ useBrowserFlow: true }),
        )
      ) {
        events.push(event);
      }
    },
    UserError,
    "Could not connect to http://localhost:1",
  );
  assertEquals(events, []);
});

Deno.test("authLogin: device flow reports a poll connection failure as a user error", async () => {
  const deps = createAuthLoginDeps();
  const events = await withMockedFetch(
    refusedFetch,
    () =>
      collect<AuthLoginEvent>(
        authLogin(
          createLibSwampContext(),
          {
            ...makeDeps(),
            pollDeviceToken: deps.pollDeviceToken,
          },
          makeInput({ useBrowserFlow: true, serverUrl: UNREACHABLE }),
        ),
      ),
  );

  const last = events.result[events.result.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "user_error");
    assertEquals(
      last.error.message,
      "Could not connect to http://localhost:1: Fetch failed: Requests to port 1 are blocked",
    );
  }
});

Deno.test("authLogin: device flow reports expiry during a poll request as timed out", async () => {
  const deps = makeDeps({
    startDeviceAuth: () =>
      Promise.resolve({
        deviceCode: "device-abc-123",
        userCode: "ABCD-1234",
        verificationUri: "https://swamp-club.com/device",
        expiresIn: 0.001,
        interval: 0.001,
      }),
    // A request still in flight when the device code expires is aborted by
    // the expiry signal.
    pollDeviceToken: (_serverUrl, _deviceCode, _clientId, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
  });
  const input = makeInput({
    useBrowserFlow: true,
    minDeviceAuthExpiryMs: 50,
  });

  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );

  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  if (last.kind === "error") {
    assertEquals(last.error.code, "user_error");
    assertEquals(last.error.message, "Device authorization timed out");
  }
});

Deno.test("authLogin: refreshes account notices after the login is saved and reported", async () => {
  const order: string[] = [];
  const deps = makeDeps({
    saveCredentials: () => {
      order.push("save");
      return Promise.resolve();
    },
    refreshAccountNotices: () => {
      order.push("refresh");
      return Promise.resolve();
    },
  });
  for await (
    const event of authLogin(
      createLibSwampContext(),
      deps,
      makeInput({ useBrowserFlow: false, username: "u", password: "p" }),
    )
  ) {
    if (event.kind === "completed") order.push("completed");
  }
  assertEquals(order, ["save", "completed", "refresh"]);
});

Deno.test("createAuthLoginDeps: signIn reports a two-factor challenge as a UserError", async () => {
  const deps = createAuthLoginDeps();
  await withMockedFetch(
    () => Response.json({ twoFactorRedirect: true }),
    async () => {
      await assertRejects(
        () => deps.signIn(UNREACHABLE, "alice", "pw"),
        UserError,
        "two-factor authentication on",
      );
    },
  );
});

Deno.test("authLogin: a refused password sign-in creates and saves no key", async () => {
  let created = false;
  let saved = false;
  const deps = makeDeps({
    signIn: () => Promise.reject(new UserError("refused")),
    createApiKey: () => {
      created = true;
      return Promise.resolve({ id: "k", key: "swamp_k" });
    },
    saveCredentials: () => {
      saved = true;
      return Promise.resolve();
    },
  });
  const input = makeInput({
    useBrowserFlow: false,
    username: "alice",
    password: "pw",
  });
  await assertRejects(
    () => collect(authLogin(createLibSwampContext(), deps, input)),
    UserError,
    "refused",
  );
  assertEquals(created, false);
  assertEquals(saved, false);
});

Deno.test("authLogin: a password sign-in without a username takes it from whoami", async () => {
  const deps = makeDeps({
    signIn: () => Promise.resolve({ token: "session-token-abc" }),
  });
  const input = makeInput({
    useBrowserFlow: false,
    username: "alice@example.com",
    password: "pw",
  });
  const events = await collect<AuthLoginEvent>(
    authLogin(createLibSwampContext(), deps, input),
  );
  const completed = events.at(-1) as Extract<
    AuthLoginEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.username, "testuser");
});

async function pollFailure(answer: () => Response): Promise<unknown> {
  const deps = createAuthLoginDeps();
  let caught: unknown = null;
  await withMockedFetch(answer, async () => {
    caught = await deps.pollDeviceToken(
      "http://swamp-club.example",
      "dev",
      "swamp-cli",
      new AbortController().signal,
    ).then(() => null, (error) => error);
  });
  return caught;
}

Deno.test("createAuthLoginDeps: pollDeviceToken marks only swamp-club's refusal of the code as a refusal", async () => {
  const refusals = [
    () => new Response("denied", { status: 403 }),
    () => new Response("gone", { status: 410 }),
    () => Response.json({ error: "access_denied" }, { status: 400 }),
    () => Response.json({ error: "expired_token" }, { status: 400 }),
  ];
  for (const answer of refusals) {
    const error = await pollFailure(answer);
    assertEquals(error instanceof DeviceAuthRefusedError, true);
  }
  const passing = [
    refusedFetch,
    () => new Response("Bad gateway", { status: 502 }),
    () => Response.json({ error: "server_error" }, { status: 500 }),
  ];
  for (const answer of passing) {
    const error = await pollFailure(answer);
    assertEquals(error instanceof UserError, true);
    assertEquals(error instanceof DeviceAuthRefusedError, false);
  }
});
