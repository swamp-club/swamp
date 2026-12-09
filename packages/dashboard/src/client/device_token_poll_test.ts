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
import { waitFor } from "@swamp-club/swamp-testing";
import {
  DEVICE_TOKEN_REQUEST_TIMEOUT_MS,
  pollDeviceToken,
  type PollDeviceTokenOptions,
} from "./device_token_poll.ts";

type Answer = Response | Error | (() => Promise<Response>);

/** answers each request in turn, recording how many ran at once */
function scripted(answers: Answer[]) {
  const state = {
    requests: 0,
    inFlight: 0,
    maxInFlight: 0,
    signals: [] as AbortSignal[],
  };
  const fetchFn = async (_input: string, init: RequestInit) => {
    state.requests++;
    state.inFlight++;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    state.signals.push(init.signal!);
    try {
      const answer = answers.shift();
      if (answer === undefined) throw new Error("no more answers");
      if (answer instanceof Error) throw answer;
      if (typeof answer === "function") return await answer();
      return answer;
    } finally {
      state.inFlight--;
    }
  };
  return { state, fetchFn };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function options(
  fetchFn: PollDeviceTokenOptions["fetchFn"],
  overrides: Partial<PollDeviceTokenOptions> = {},
): PollDeviceTokenOptions {
  return {
    url: "/auth/dashboard/device/token",
    deviceCode: "code",
    intervalSec: 5,
    expiresInSec: 900,
    signal: new AbortController().signal,
    fetchFn,
    sleep: () => Promise.resolve(),
    ...overrides,
  };
}

Deno.test("pollDeviceToken: a slow answer is never overlapped by another request", async () => {
  let answerSlow!: (resp: Response) => void;
  const slow = new Promise<Response>((resolve) => answerSlow = resolve);
  const { state, fetchFn } = scripted([
    json(202, { status: "pending" }),
    () => slow,
    new Response(null, { status: 204 }),
  ]);
  const polling = pollDeviceToken(options(fetchFn));
  await waitFor(() => state.requests === 2, "the slow request is in flight");
  answerSlow(json(202, { status: "pending" }));
  assertEquals(await polling, { kind: "authenticated" });
  assertEquals(state.maxInFlight, 1);
});

Deno.test("pollDeviceToken: each request is bounded past a slow sign-in, and never past the grant", async () => {
  const timeouts: number[] = [];
  let at = 0;
  const { fetchFn } = scripted([
    json(202, { status: "pending" }),
    new Response(null, { status: 204 }),
  ]);
  await pollDeviceToken(options(fetchFn, {
    expiresInSec: 300,
    now: () => at,
    sleep: () => {
      at += 50_000;
      return Promise.resolve();
    },
    timeoutSignal: (ms) => {
      timeouts.push(ms);
      return new AbortController().signal;
    },
  }));
  assertEquals(timeouts, [DEVICE_TOKEN_REQUEST_TIMEOUT_MS, 200_000]);
});

Deno.test("pollDeviceToken: the last request before expiry is bounded by the time left", async () => {
  const timeouts: number[] = [];
  let at = 0;
  const { fetchFn } = scripted([new Response(null, { status: 204 })]);
  await pollDeviceToken(options(fetchFn, {
    expiresInSec: 300,
    now: () => at,
    sleep: () => {
      at += 250_000;
      return Promise.resolve();
    },
    timeoutSignal: (ms) => {
      timeouts.push(ms);
      return new AbortController().signal;
    },
  }));
  assertEquals(timeouts, [50_000]);
});

Deno.test("pollDeviceToken: a grant without expiresIn still polls", async () => {
  const { state, fetchFn } = scripted([new Response(null, { status: 204 })]);
  assertEquals(
    await pollDeviceToken(options(fetchFn, { expiresInSec: 0 })),
    { kind: "authenticated" },
  );
  assertEquals(state.requests, 1);
});

Deno.test("pollDeviceToken: network errors and gateway answers without a serve error are retried", async () => {
  const { state, fetchFn } = scripted([
    new TypeError("network down"),
    new DOMException("timed out", "TimeoutError"),
    new Response("Bad Gateway", { status: 502 }),
    new Response("", { status: 504 }),
    new Response(null, { status: 204 }),
  ]);
  assertEquals(await pollDeviceToken(options(fetchFn)), {
    kind: "authenticated",
  });
  assertEquals(state.requests, 5);
});

Deno.test("pollDeviceToken: serve's own 502 ends the sign-in with its message", async () => {
  const { fetchFn } = scripted([
    json(502, { error: "Upstream provider returned an unexpected error" }),
  ]);
  assertEquals(await pollDeviceToken(options(fetchFn)), {
    kind: "failed",
    message: "Upstream provider returned an unexpected error",
  });
});

Deno.test("pollDeviceToken: terminal answers keep their messages", async () => {
  const cases: [Response, string][] = [
    [
      json(410, { error: "Device code expired" }),
      "Login expired. Please try again.",
    ],
    [
      json(403, { error: "Not admitted", reason: "not in team" }),
      "Not admitted: not in team",
    ],
    [
      json(403, { error: "Authorization denied by user" }),
      "Authorization denied by user",
    ],
    [json(500, {}), "Login failed. Please try again."],
    [
      new Response("Too Many Requests", { status: 429 }),
      "Unexpected response from server. Please try again.",
    ],
  ];
  for (const [resp, message] of cases) {
    const { fetchFn } = scripted([resp]);
    assertEquals(await pollDeviceToken(options(fetchFn)), {
      kind: "failed",
      message,
    });
  }
});

Deno.test("pollDeviceToken: past the grant's expiry it stops without another request", async () => {
  let at = 0;
  const { state, fetchFn } = scripted([json(202, { status: "pending" })]);
  const outcome = await pollDeviceToken(options(fetchFn, {
    expiresInSec: 10,
    now: () => at,
    sleep: () => {
      at += 6_000;
      return Promise.resolve();
    },
  }));
  assertEquals(outcome, {
    kind: "failed",
    message: "Login expired. Please try again.",
  });
  assertEquals(state.requests, 1);
});

Deno.test("pollDeviceToken: an abort stops the loop", async () => {
  const controller = new AbortController();
  const { fetchFn } = scripted([
    () => {
      controller.abort();
      return Promise.reject(new DOMException("aborted", "AbortError"));
    },
  ]);
  assertEquals(
    await pollDeviceToken(options(fetchFn, { signal: controller.signal })),
    { kind: "stopped" },
  );
});
