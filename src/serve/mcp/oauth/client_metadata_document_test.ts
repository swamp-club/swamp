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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  CIMD_MAX_BYTES,
  ClientMetadataFetcher,
} from "./client_metadata_document.ts";

const URL_ = "https://app.example/client.json";

function fetcherAnswering(
  answer: () => Response,
  calls: RequestInit[] = [],
  clock = { now: 0 },
) {
  return new ClientMetadataFetcher({
    now: () => clock.now,
    fetch: (_input, init) => {
      calls.push(init ?? {});
      return Promise.resolve(answer());
    },
  });
}

Deno.test("ClientMetadataFetcher: reads a document whose client_id is its URL, without following redirects", async () => {
  const calls: RequestInit[] = [];
  const fetcher = fetcherAnswering(
    () =>
      Response.json({
        client_id: URL_,
        redirect_uris: ["http://localhost/cb"],
      }),
    calls,
  );
  const result = await fetcher.get(URL_);
  assert(result.ok);
  assertEquals(result.document.redirectUris, ["http://localhost/cb"]);
  assertEquals(calls[0]?.redirect, "error");
});

Deno.test("ClientMetadataFetcher: refuses a mismatched id, missing redirects, an error status, non-JSON and an oversized body", async () => {
  const cases: [() => Response, string][] = [
    [
      () =>
        Response.json({
          client_id: "https://other/x",
          redirect_uris: ["https://a/cb"],
        }),
      "different client_id",
    ],
    [() => Response.json({ client_id: URL_ }), "redirect_uris"],
    [() => new Response("no", { status: 404 }), "HTTP 404"],
    [() => new Response("not json"), "not JSON"],
    [() => new Response("x".repeat(CIMD_MAX_BYTES + 1)), "too large"],
  ];
  for (const [answer, reason] of cases) {
    const result = await fetcherAnswering(answer).get(URL_);
    assert(!result.ok);
    assertStringIncludes(result.reason, reason);
  }
  const failing = new ClientMetadataFetcher({
    fetch: () => Promise.reject(new TypeError("redirect")),
  });
  const failed = await failing.get(URL_);
  assert(!failed.ok);
  assertStringIncludes(failed.reason, "could not be fetched");
});

Deno.test("ClientMetadataFetcher: caches by max-age, capped, and not with no-store", async () => {
  const calls: RequestInit[] = [];
  const clock = { now: 0 };
  let cacheControl = "max-age=60";
  const fetcher = fetcherAnswering(
    () =>
      Response.json(
        { client_id: URL_, redirect_uris: ["https://a/cb"] },
        { headers: { "cache-control": cacheControl } },
      ),
    calls,
    clock,
  );
  await fetcher.get(URL_);
  await fetcher.get(URL_);
  assertEquals(calls.length, 1);
  clock.now = 61_000;
  cacheControl = "no-store";
  await fetcher.get(URL_);
  await fetcher.get(URL_);
  assertEquals(calls.length, 3);
});

Deno.test("ClientMetadataFetcher: a failure is kept a minute, so a repeated bad URL fetches once", async () => {
  const calls: RequestInit[] = [];
  const clock = { now: 0 };
  const fetcher = fetcherAnswering(
    () => new Response("no", { status: 404 }),
    calls,
    clock,
  );
  await fetcher.get(URL_);
  await fetcher.get(URL_);
  assertEquals(calls.length, 1);
  clock.now = 61_000;
  await fetcher.get(URL_);
  assertEquals(calls.length, 2);
});
