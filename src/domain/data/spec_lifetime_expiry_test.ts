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
import { nameExpiry } from "./spec_lifetime_expiry.ts";

interface Row {
  specName?: string;
  marker?: boolean;
  expired?: boolean;
  unreadable?: boolean;
}

function judge(history: Record<number, Row>) {
  const asked: number[] = [];
  const result = nameExpiry(
    Object.keys(history).map(Number),
    (version) => {
      const row = history[version];
      return Promise.resolve(
        row.unreadable
          ? null
          : { specName: row.specName, marker: row.marker ?? false },
      );
    },
    (version) => {
      asked.push(version);
      return Promise.resolve(history[version].expired ?? false);
    },
  );
  return { result, asked };
}

Deno.test("nameExpiry: an expired newer spec goes and a live older spec stays", async () => {
  const { result } = judge({
    1: { specName: "metrics" },
    2: { specName: "server", expired: true },
  });
  assertEquals(await result, {
    kind: "specs",
    versions: [2],
    specNames: ["server"],
  });
});

Deno.test("nameExpiry: every version of an expired spec goes, interleaved with a live one", async () => {
  const { result } = judge({
    1: { specName: "server", expired: true },
    2: { specName: "metrics" },
    3: { specName: "server", expired: true },
    4: { specName: "metrics" },
    5: { specName: "server", expired: true },
  });
  assertEquals(await result, {
    kind: "specs",
    versions: [1, 3, 5],
    specNames: ["server"],
  });
});

Deno.test("nameExpiry: the name goes whole when every spec is expired", async () => {
  const { result } = judge({
    1: { specName: "metrics", expired: true },
    2: { specName: "server", expired: true },
  });
  assertEquals(await result, { kind: "whole" });
});

Deno.test("nameExpiry: an expired older spec goes under a live latest", async () => {
  const { result } = judge({
    1: { specName: "server", expired: true },
    2: { specName: "metrics" },
  });
  assertEquals(await result, {
    kind: "specs",
    versions: [1],
    specNames: ["server"],
  });
});

Deno.test("nameExpiry: a live latest expires nothing when every older spec is live", async () => {
  const { result } = judge({
    1: { specName: "server" },
    2: { specName: "metrics" },
  });
  assertEquals(await result, { kind: "none" });
});

Deno.test("nameExpiry: expired untagged versions stay under a live latest", async () => {
  const { result } = judge({
    1: { expired: true },
    2: { specName: "server", expired: true },
    3: { specName: "metrics" },
  });
  assertEquals(await result, {
    kind: "specs",
    versions: [2],
    specNames: ["server"],
  });
});

Deno.test("nameExpiry: one spec expires whole by its latest version alone", async () => {
  const { result, asked } = judge({
    1: { specName: "server" },
    2: { specName: "server", expired: true },
  });
  assertEquals(await result, { kind: "whole" });
  assertEquals(asked, [2]);
});

Deno.test("nameExpiry: untagged versions expire as one group and add no spec name", async () => {
  const { result } = judge({
    1: { specName: "metrics" },
    2: { expired: true },
    3: { expired: true },
  });
  assertEquals(await result, {
    kind: "specs",
    versions: [2, 3],
    specNames: [],
  });
});

Deno.test("nameExpiry: a spec only below a marker does not keep the name", async () => {
  const { result, asked } = judge({
    1: { specName: "metrics" },
    2: { specName: "metrics", marker: true },
    3: { specName: "server", expired: true },
  });
  assertEquals(await result, { kind: "whole" });
  assertEquals(asked, [3]);
});

Deno.test("nameExpiry: versions below a marker never join a partial expiry", async () => {
  const { result } = judge({
    1: { specName: "server", expired: true },
    2: { specName: "server", marker: true },
    3: { specName: "metrics" },
    4: { specName: "server", expired: true },
  });
  assertEquals(await result, {
    kind: "specs",
    versions: [4],
    specNames: ["server"],
  });
});

Deno.test("nameExpiry: a marker as the highest version expires nothing", async () => {
  const { result } = judge({
    1: { specName: "server", expired: true },
    2: { specName: "server", marker: true },
  });
  assertEquals(await result, { kind: "none" });
});

Deno.test("nameExpiry: an unreadable version is skipped and never listed", async () => {
  const { result } = judge({
    1: { specName: "metrics" },
    2: { unreadable: true },
    3: { specName: "server", expired: true },
  });
  assertEquals(await result, {
    kind: "specs",
    versions: [3],
    specNames: ["server"],
  });
});
