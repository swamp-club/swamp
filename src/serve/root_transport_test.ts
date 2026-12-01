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
import { RootListener, type RootRoute } from "./host/root_route.ts";
import { createRootTransport } from "./root_transport.ts";
import { createSignInCodeRedeemClient } from "./sign_in_code_redeem_client.ts";

type Init = RequestInit & { client?: Deno.HttpClient };

const LISTENER: RootRoute = {
  kind: "listener",
  listener: RootListener.parse("http://127.0.0.1:8080"),
};

function transport(
  rootAddress: string,
  route: RootRoute,
  caCerts?: readonly string[],
) {
  const seen: { url: string; init: Init }[] = [];
  const made = createRootTransport({ rootAddress, route }, {
    caCerts,
    fetch: (input, init) => {
      seen.push({ url: String(input), init: init as Init });
      return Promise.resolve(new Response(null, { status: 404 }));
    },
  });
  return { made, seen };
}

Deno.test("createRootTransport: the listener route posts plain http to the address's host, without its path, over a direct client", async () => {
  for (
    const [address, url] of [
      ["http://127.0.0.1:8080", "http://127.0.0.1:8080/x"],
      ["http://serve.acme.internal", "http://serve.acme.internal/x"],
      ["https://serve.acme.internal", "http://serve.acme.internal/x"],
      ["https://serve.acme.internal:8443", "http://serve.acme.internal:8443/x"],
      ["https://serve.acme.internal/swamp", "http://serve.acme.internal/x"],
    ]
  ) {
    const { made, seen } = transport(address, LISTENER, ["not a certificate"]);
    await made.post("/x", { body: "{}" });
    assertEquals(seen.map((s) => s.url), [url]);
    assertEquals(seen[0].init.method, "POST");
    assert(seen[0].init.client !== undefined);
    assert(made.name.includes(address) && made.name.includes("127.0.0.1:8080"));
    made.close();
  }
});

Deno.test("createRootTransport: the verified route posts to the address itself and never over a direct client", async () => {
  const { made, seen } = transport("https://serve.acme.internal/swamp", {
    kind: "verified",
  });
  await made.post("/x", {});
  assertEquals(seen[0].url, "https://serve.acme.internal/swamp/x");
  assertEquals(seen[0].init.client, undefined);
  assertEquals(made.name, "https://serve.acme.internal/swamp");
});

Deno.test("createRootTransport: one client serves every request of a listener route", async () => {
  const { made, seen } = transport("http://127.0.0.1:8080", LISTENER);
  await made.post("/x", {});
  await made.post("/x", {});
  assert(seen[0].init.client !== undefined);
  assertEquals(seen[1].init.client === seen[0].init.client, true);
  made.close();
});

Deno.test("createRootTransport: a listener that does not answer is unavailable after one request, over no other route", async () => {
  const seen: { url: string; direct: boolean }[] = [];
  const made = createRootTransport({
    rootAddress: "https://serve.acme.internal",
    route: LISTENER,
  }, {
    fetch: (input, init) => {
      seen.push({
        url: String(input),
        direct: (init as Init).client !== undefined,
      });
      return Promise.reject(new TypeError("connection refused"));
    },
  });
  const redeemer = createSignInCodeRedeemClient({
    transport: made,
    workspace: "edge-dns",
  });
  const outcome = await redeemer.redeem("swsc1.abc");
  made.close();
  assert(!outcome.ok && outcome.reason === "unavailable");
  assertEquals(seen, [{
    url: "http://serve.acme.internal/auth/sign-in-code/redeem",
    direct: true,
  }]);
});
