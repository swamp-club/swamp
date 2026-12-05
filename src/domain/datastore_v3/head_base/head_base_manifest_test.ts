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

import { assertEquals, assertThrows } from "@std/assert";
import {
  HeadBaseLineOrder,
  HeadBaseRefusedError,
  parseHeadBaseLine,
  parseHeadBaseManifest,
  parseHeadBaseTrailer,
} from "./head_base_manifest.ts";

const manifest = {
  format: 1,
  namespace: "",
  logId: "log-1",
  head: 42,
  generation: "g-7",
};
const sha = "a".repeat(64);

Deno.test("parseHeadBaseManifest: accepts a well-formed manifest", () => {
  assertEquals(parseHeadBaseManifest(manifest), { ...manifest, format: 1 });
});

Deno.test("parseHeadBaseManifest: refuses every malformed field", () => {
  for (
    const bad of [
      { ...manifest, format: 2 },
      { ...manifest, namespace: 3 },
      { ...manifest, logId: "" },
      { ...manifest, logId: "has space" },
      { ...manifest, head: 0 },
      { ...manifest, head: 1.5 },
      { ...manifest, head: -1 },
      { ...manifest, generation: "../x" },
      { ...manifest, generation: "G" },
      { ...manifest, partitions: [] },
      null,
      [],
      "manifest",
    ]
  ) {
    assertThrows(() => parseHeadBaseManifest(bad), HeadBaseRefusedError);
  }
});

Deno.test("parseHeadBaseTrailer: refuses malformed counts and hashes", () => {
  assertEquals(parseHeadBaseTrailer({ rows: 1, bytes: 2, sha256: sha }), {
    rows: 1,
    bytes: 2,
    sha256: sha,
  });
  for (
    const bad of [
      { rows: -1, bytes: 2, sha256: sha },
      { rows: 1, bytes: 2.5, sha256: sha },
      { rows: 1, bytes: 2, sha256: "A".repeat(64) },
      { rows: 1, bytes: 2, sha256: sha, extra: 1 },
    ]
  ) {
    assertThrows(() => parseHeadBaseTrailer(bad), HeadBaseRefusedError);
  }
});

Deno.test("parseHeadBaseLine: a line names exactly one part", () => {
  assertEquals(parseHeadBaseLine({ entry: { x: 1 } }).kind, "entry");
  assertThrows(
    () => parseHeadBaseLine({ entry: {}, trailer: {} }),
    HeadBaseRefusedError,
  );
  assertThrows(() => parseHeadBaseLine({}), HeadBaseRefusedError);
  assertThrows(() => parseHeadBaseLine({ other: 1 }), HeadBaseRefusedError);
});

function ordered(lines: unknown[]): HeadBaseLineOrder {
  const order = new HeadBaseLineOrder();
  for (const line of lines) order.accept(parseHeadBaseLine(line));
  return order;
}

Deno.test("HeadBaseLineOrder: a whole body yields its manifest", () => {
  const order = ordered([
    { manifest },
    { entry: {} },
    { entry: {} },
    { trailer: { rows: 2, bytes: 10, sha256: sha } },
  ]);
  assertEquals(order.finish(10, sha).head, 42);
});

Deno.test("HeadBaseLineOrder: refuses bodies out of order or cut short", () => {
  assertThrows(() => ordered([{ entry: {} }]), HeadBaseRefusedError);
  assertThrows(
    () => ordered([{ manifest }, { manifest }]),
    HeadBaseRefusedError,
  );
  assertThrows(
    () =>
      ordered([
        { manifest },
        { trailer: { rows: 0, bytes: 0, sha256: sha } },
        { entry: {} },
      ]),
    HeadBaseRefusedError,
  );
  assertThrows(
    () => ordered([{ manifest }, { entry: {} }]).finish(0, sha),
    HeadBaseRefusedError,
  );
});

Deno.test("HeadBaseLineOrder: refuses counts or bytes that disagree", () => {
  const body = () =>
    ordered([
      { manifest },
      { entry: {} },
      { trailer: { rows: 1, bytes: 10, sha256: sha } },
    ]);
  assertEquals(body().finish(10, sha).generation, "g-7");
  assertThrows(() => body().finish(11, sha), HeadBaseRefusedError);
  assertThrows(() => body().finish(10, "b".repeat(64)), HeadBaseRefusedError);
  assertThrows(
    () =>
      ordered([
        { manifest },
        { trailer: { rows: 1, bytes: 0, sha256: sha } },
      ]).finish(0, sha),
    HeadBaseRefusedError,
  );
});
