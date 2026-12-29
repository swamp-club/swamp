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
import { withMockedFetch } from "@swamp-club/swamp-testing";
import type { RepoMarkerData } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { createLibSwampContext } from "../context.ts";
import { collect } from "../testing.ts";
import {
  createTrustAddDeps,
  trustAdd,
  type TrustAddDeps,
} from "./trust_add.ts";
import type { TrustModifyEvent } from "./trust.ts";

function makeDeps(overrides?: {
  marker?: RepoMarkerData | null;
}): TrustAddDeps {
  return {
    readMarker: () => Promise.resolve(overrides?.marker ?? null),
    writeMarker: () => Promise.resolve(),
    countVisibleExtensions: () => {
      throw new Error("the registry must not be asked");
    },
  };
}

const baseMarker: RepoMarkerData = {
  swampVersion: "1.0.0",
  initializedAt: "2026-01-01T00:00:00Z",
};

Deno.test("trust add adds a collective to the list", async () => {
  const ctx = createLibSwampContext();
  let writtenMarker: RepoMarkerData | undefined;
  const deps: TrustAddDeps = {
    readMarker: () => Promise.resolve({ ...baseMarker }),
    writeMarker: (data) => {
      writtenMarker = data;
      return Promise.resolve();
    },
    countVisibleExtensions: () => Promise.resolve(1),
  };

  const events = await collect<TrustModifyEvent>(trustAdd(ctx, deps, "myorg"));

  assertEquals(events, [
    { kind: "resolving" },
    {
      kind: "completed",
      data: {
        action: "added",
        collective: "myorg",
        trustedCollectives: ["swamp", "myorg"],
        registryCheck: "found",
      },
    },
  ]);
  assertEquals(writtenMarker?.trustedCollectives, ["swamp", "myorg"]);
});

Deno.test("trust add errors on invalid collective name", async () => {
  const ctx = createLibSwampContext();
  const deps = makeDeps({ marker: baseMarker });

  const events = await collect<TrustModifyEvent>(
    trustAdd(ctx, deps, "INVALID!"),
  );

  assertEquals(events.length, 2);
  const last = events[1] as Extract<TrustModifyEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
});

Deno.test("trust add errors when collective already exists", async () => {
  const ctx = createLibSwampContext();
  const deps = makeDeps({
    marker: { ...baseMarker, trustedCollectives: ["swamp", "si"] },
  });

  const events = await collect<TrustModifyEvent>(trustAdd(ctx, deps, "swamp"));

  assertEquals(events.length, 2);
  const last = events[1] as Extract<TrustModifyEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "already_exists");
});

Deno.test("trust add errors when not in a swamp repo", async () => {
  const ctx = createLibSwampContext();
  const deps = makeDeps({ marker: null });

  const events = await collect<TrustModifyEvent>(trustAdd(ctx, deps, "myorg"));

  assertEquals(events.length, 2);
  const last = events[1] as Extract<TrustModifyEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
});

Deno.test("trust add initializes from defaults when trustedCollectives is undefined", async () => {
  const ctx = createLibSwampContext();
  let writtenMarker: RepoMarkerData | undefined;
  const deps: TrustAddDeps = {
    readMarker: () => Promise.resolve({ ...baseMarker }),
    writeMarker: (data) => {
      writtenMarker = data;
      return Promise.resolve();
    },
    countVisibleExtensions: () => Promise.resolve(1),
  };

  const events = await collect<TrustModifyEvent>(trustAdd(ctx, deps, "neworg"));

  const completed = events[1] as Extract<
    TrustModifyEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.trustedCollectives, ["swamp", "neworg"]);
  assertEquals(writtenMarker?.trustedCollectives, ["swamp", "neworg"]);
});

async function addWithRegistry(
  countVisibleExtensions: TrustAddDeps["countVisibleExtensions"],
) {
  let written: string[] | undefined;
  const events = await collect<TrustModifyEvent>(trustAdd(
    createLibSwampContext(),
    {
      readMarker: () => Promise.resolve({ ...baseMarker }),
      writeMarker: (data) => {
        written = data.trustedCollectives;
        return Promise.resolve();
      },
      countVisibleExtensions,
    },
    "dougshaefer",
  ));
  const last = events[events.length - 1];
  return {
    written,
    registryCheck: last.kind === "completed"
      ? last.data.registryCheck
      : last.kind,
  };
}

Deno.test("trust add saves the collective and reports when the registry shows no extensions", async () => {
  const asked: string[] = [];
  const result = await addWithRegistry((collective, signal) => {
    assertEquals(signal.aborted, false);
    asked.push(collective);
    return Promise.resolve(0);
  });

  assertEquals(asked, ["dougshaefer"]);
  assertEquals(result, {
    written: ["swamp", "dougshaefer"],
    registryCheck: "no_extensions",
  });
});

Deno.test("trust add saves the collective when the registry check fails", async () => {
  const result = await addWithRegistry(() =>
    Promise.reject(new Error("connection refused"))
  );

  assertEquals(result, {
    written: ["swamp", "dougshaefer"],
    registryCheck: "unavailable",
  });
});

Deno.test("createTrustAddDeps: counts extensions of the collective in every channel", async () => {
  const urls: URL[] = [];
  const { result: count } = await withMockedFetch((request) => {
    urls.push(new URL(request.url));
    return Response.json({
      extensions: [],
      meta: { total: 3, page: 1, perPage: 1 },
    });
  }, () =>
    createTrustAddDeps("/nonexistent", {}).countVisibleExtensions(
      "myorg",
      new AbortController().signal,
    ));

  assertEquals(count, 3);
  assertEquals(urls.length, 1);
  assertEquals(urls[0].searchParams.get("collective"), "myorg");
  assertEquals(urls[0].searchParams.getAll("channel"), [
    "stable",
    "rc",
    "beta",
  ]);
});

for (
  const [name, response] of [
    ["an error", () => Response.json({ error: "expired" }, { status: 401 })],
    ["no total", () => Response.json({ extensions: [], meta: {} })],
  ] as const
) {
  Deno.test(`trust add reports the check as unavailable when the registry answers with ${name}`, async () => {
    const { countVisibleExtensions } = createTrustAddDeps("/nonexistent", {});
    const { result } = await withMockedFetch(
      response,
      () => addWithRegistry(countVisibleExtensions),
    );

    assertEquals(result, {
      written: ["swamp", "dougshaefer"],
      registryCheck: "unavailable",
    });
  });
}
