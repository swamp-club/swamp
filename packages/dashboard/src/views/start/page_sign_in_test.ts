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
  beginPageSignIn,
  pageSignInStatus,
  pollPageSignIn,
} from "./page_sign_in.ts";

function fakeFetch(
  answer: (url: string, init?: RequestInit) => Response,
  seen: Array<{ url: string; init?: RequestInit }> = [],
): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init });
    return Promise.resolve(answer(url, init));
  }) as typeof fetch;
}

Deno.test("pageSignInStatus: reads whether sign-in is needed, sending the page token", async () => {
  const seen: Array<{ url: string; init?: RequestInit }> = [];
  const status = await pageSignInStatus(
    fakeFetch(() => Response.json({ required: true, signedIn: false }), seen),
    "tok",
  );
  assertEquals(status, { required: true, signedIn: false });
  assertEquals(seen[0].url, "/start/auth/status");
  assertEquals(seen[0].init?.method, "POST");
  assertEquals(
    (seen[0].init?.headers as Record<string, string>)["x-swamp-start-token"],
    "tok",
  );
});

Deno.test("pageSignInStatus: any unclear answer connects as before", async () => {
  for (
    const answer of [
      () => new Response("Not found", { status: 404 }),
      () => Response.json(null),
      () => new Response("not json"),
    ]
  ) {
    assertEquals(
      await pageSignInStatus(fakeFetch(answer), "tok"),
      { required: false, signedIn: false },
    );
  }
  const failing = (() => Promise.reject(new Error("offline"))) as typeof fetch;
  assertEquals(await pageSignInStatus(failing, "tok"), {
    required: false,
    signedIn: false,
  });
});

Deno.test("beginPageSignIn: returns the code, or the server's reason it could not start", async () => {
  const code = {
    pendingId: "p",
    userCode: "ABCD",
    verificationUri: "https://swamp-club.example/device",
    intervalMs: 5000,
    expiresAt: 1,
  };
  assertEquals(
    await beginPageSignIn(fakeFetch(() => Response.json(code)), "tok"),
    code,
  );
  await assertRejects(
    () =>
      beginPageSignIn(
        fakeFetch(() => Response.json({ error: "no club" }, { status: 502 })),
        "tok",
      ),
    Error,
    "no club",
  );
});

Deno.test("pollPageSignIn: passes the server's answer through, and a failed request is a refusal", async () => {
  assertEquals(
    await pollPageSignIn(
      fakeFetch(() => Response.json({ kind: "signed_in", username: "ada" })),
      "tok",
      "p",
    ),
    { kind: "signed_in", username: "ada" },
  );
  assertEquals(
    (await pollPageSignIn(
      fakeFetch(() => new Response("", { status: 500 })),
      "tok",
      "p",
    )).kind,
    "refused",
  );
});
