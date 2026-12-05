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
import { ServeDatastoreClient } from "./serve_datastore_client.ts";
import {
  closeSharedServeHttp,
  sharedServeHttpFor,
} from "./serve_shared_http.ts";

/** a connection-level round-robin balancer: each new TCP connection goes to the next node */
function roundRobin(ports: readonly number[]): {
  port: number;
  close: () => Promise<void>;
} {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const pipes = new Set<Promise<void>>();
  let next = 0;
  const accepting = (async () => {
    for await (const inbound of listener) {
      const port = ports[next++ % ports.length];
      const pipe = (async () => {
        const outbound = await Deno.connect({ hostname: "127.0.0.1", port });
        await Promise.allSettled([
          inbound.readable.pipeTo(outbound.writable),
          outbound.readable.pipeTo(inbound.writable),
        ]);
      })().catch(() => {});
      pipes.add(pipe);
      pipe.finally(() => pipes.delete(pipe)).catch(() => {});
    }
  })().catch(() => {});
  return {
    port: (listener.addr as Deno.NetAddr).port,
    close: async () => {
      listener.close();
      await accepting;
      await Promise.allSettled([...pipes]);
    },
  };
}

Deno.test("ServeDatastoreClient.headBase: a 409 retires the pooled connection it came on, so the next ask can reach another node behind the balancer", async () => {
  const hits = [0, 0];
  const nodes = hits.map((_, i) =>
    Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen: () => {} },
      () => {
        hits[i]++;
        return Response.json(
          { error: { code: "head_base_elsewhere" }, retry: true },
          { status: 409 },
        );
      },
    )
  );
  const balancer = roundRobin(nodes.map((n) => n.addr.port));
  const baseUrl = `http://127.0.0.1:${balancer.port}`;
  const client = new ServeDatastoreClient({
    baseUrl,
    token: "t",
    sharedHttp: () => sharedServeHttpFor(baseUrl, undefined),
  });
  try {
    for (let ask = 0; ask < 4; ask++) {
      const answer = await client.headBase(
        new AbortController().signal,
        () => Promise.resolve(undefined),
      );
      assertEquals(answer, { kind: "elsewhere", retry: true });
    }
    assert(
      hits[0] > 0 && hits[1] > 0,
      `every ask stayed on one node: ${hits}`,
    );
  } finally {
    client.close();
    await closeSharedServeHttp();
    await balancer.close();
    await Promise.all(nodes.map((n) => n.shutdown()));
  }
});
