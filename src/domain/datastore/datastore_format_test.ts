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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  assertSupportedDatastoreFormat,
  DATASTORE_FORMAT_MARKER_INVALID_CODE,
  DATASTORE_FORMAT_MARKER_MAX_BYTES,
  DATASTORE_FORMAT_MARKER_UNREADABLE_CODE,
  DATASTORE_FORMAT_UNSUPPORTED_CODE,
  type DatastoreFormatMarkerRead,
  DatastoreFormatMismatchError,
  engineForFormat,
  InvalidDatastoreFormatMarkerError,
  isBlankDatastoreFormatMarker,
  LostDatastoreFormatMarkerError,
  lostFormatMarkerAdvice,
  type LostFormatMarkerContext,
  parseDatastoreFormatMarker,
  supportedDatastoreFormatsFor,
  UnreachableDatastoreFormatMarkerError,
  UnsupportedDatastoreFormatError,
} from "./datastore_format.ts";
import { UserError } from "../errors.ts";

const SOURCE = "_control/datastore-format";

function present(value: unknown): DatastoreFormatMarkerRead {
  return {
    kind: "present",
    source: SOURCE,
    bytes: new TextEncoder().encode(
      typeof value === "string" ? value : JSON.stringify(value),
    ),
  };
}

Deno.test("assertSupportedDatastoreFormat: a missing marker is format 2 and passes", () => {
  assertEquals(assertSupportedDatastoreFormat({ kind: "absent" }), {
    kind: "supported",
    format: 2,
  });
});

Deno.test("assertSupportedDatastoreFormat: a format 2 marker passes", () => {
  assertEquals(
    assertSupportedDatastoreFormat(
      present({ format: 2, minReaderFormat: 2, writtenBy: "2026.10.08.1" }),
    ),
    { kind: "supported", format: 2 },
  );
});

Deno.test("assertSupportedDatastoreFormat: format 3 refuses with the stable code and message", () => {
  const error = assertThrows(
    () =>
      assertSupportedDatastoreFormat(
        present({ format: 3, minReaderFormat: 3, writtenBy: "2027.01.01.1" }),
        [2],
      ),
    UnsupportedDatastoreFormatError,
  );
  assertEquals(error.code, DATASTORE_FORMAT_UNSUPPORTED_CODE);
  assertEquals(
    error.message,
    "This datastore uses format 3 (written by swamp 2027.01.01.1). " +
      "This version of swamp supports format 2 only. Upgrade swamp to use " +
      "it. Nothing was changed.",
  );
  assertEquals(error.format, 3);
  assertEquals(error.minReaderFormat, 3);
  assertEquals(error.writtenBy, "2027.01.01.1");
  assertEquals(error instanceof UserError, true);
});

Deno.test("assertSupportedDatastoreFormat: format 3 without minReaderFormat refuses", () => {
  assertThrows(
    () => assertSupportedDatastoreFormat(present({ format: 3 }), [2]),
    UnsupportedDatastoreFormatError,
    "This datastore uses format 3. This version",
  );
});

Deno.test("assertSupportedDatastoreFormat: minReaderFormat 3 refuses even when format is 2", () => {
  const error = assertThrows(
    () =>
      assertSupportedDatastoreFormat(
        present({ format: 2, minReaderFormat: 3 }),
        [2],
      ),
    UnsupportedDatastoreFormatError,
  );
  assertStringIncludes(error.message, "Reading it needs format 3 support.");
});

Deno.test("assertSupportedDatastoreFormat: a newer format readable by format 2 readers passes", () => {
  assertEquals(
    assertSupportedDatastoreFormat(present({ format: 3, minReaderFormat: 2 })),
    { kind: "supported", format: 3 },
  );
});

Deno.test("assertSupportedDatastoreFormat: garbled markers refuse naming the source", () => {
  for (
    const garbled of [
      "not json",
      "[3]",
      "null",
      "3",
      { minReaderFormat: 3 },
      { format: "3" },
      { format: 0 },
      { format: 2.5 },
      { format: 3, minReaderFormat: -1 },
      { format: 2, writtenBy: 7 },
    ]
  ) {
    const error = assertThrows(
      () => assertSupportedDatastoreFormat(present(garbled)),
      InvalidDatastoreFormatMarkerError,
    );
    assertEquals(error.code, DATASTORE_FORMAT_MARKER_INVALID_CODE);
    assertStringIncludes(error.message, SOURCE);
    assertStringIncludes(error.message, "Nothing was changed.");
  }
});

Deno.test("assertSupportedDatastoreFormat: invalid UTF-8 and oversize markers refuse", () => {
  assertThrows(
    () =>
      assertSupportedDatastoreFormat({
        kind: "present",
        source: SOURCE,
        bytes: new Uint8Array([0xff, 0xfe]),
      }),
    InvalidDatastoreFormatMarkerError,
  );
  assertThrows(
    () =>
      assertSupportedDatastoreFormat({
        kind: "present",
        source: SOURCE,
        bytes: new Uint8Array(DATASTORE_FORMAT_MARKER_MAX_BYTES + 1),
      }),
    InvalidDatastoreFormatMarkerError,
    "larger than",
  );
});

Deno.test("assertSupportedDatastoreFormat: a reader-detected invalid marker refuses", () => {
  assertThrows(
    () =>
      assertSupportedDatastoreFormat({
        kind: "invalid",
        source: "/ds/datastore-format.json",
        reason: "not a regular file",
      }),
    InvalidDatastoreFormatMarkerError,
    "/ds/datastore-format.json is not a valid format marker (not a regular file)",
  );
});

Deno.test("assertSupportedDatastoreFormat: a read error proceeds", () => {
  const decision = assertSupportedDatastoreFormat({
    kind: "unreadable",
    source: SOURCE,
    error: new Error("connection reset"),
  });
  assertEquals(decision.kind, "skipped");
  assertStringIncludes(
    (decision as { reason: string }).reason,
    "connection reset",
  );
});

Deno.test("assertSupportedDatastoreFormat: a datastore without a control plane proceeds", () => {
  assertEquals(
    assertSupportedDatastoreFormat({
      kind: "unsupported",
      reason: "@acme/store does not advertise controlPlane",
    }),
    { kind: "skipped", reason: "@acme/store does not advertise controlPlane" },
  );
});

Deno.test("parseDatastoreFormatMarker: tolerates unknown keys", () => {
  assertEquals(
    parseDatastoreFormatMarker(
      new TextEncoder().encode(
        JSON.stringify({ format: 3, minReaderFormat: 3, extra: { a: 1 } }),
      ),
      SOURCE,
    ),
    { format: 3, minReaderFormat: 3 },
  );
});

Deno.test("parseDatastoreFormatMarker: reads a seed id, and refuses one that is not a non-empty string (swamp-club#5507)", () => {
  const parse = (marker: unknown) =>
    parseDatastoreFormatMarker(
      new TextEncoder().encode(JSON.stringify(marker)),
      SOURCE,
    );
  assertEquals(parse({ format: 3, minReaderFormat: 3, seed: "run-1" }), {
    format: 3,
    minReaderFormat: 3,
    seed: "run-1",
  });
  for (const seed of ["", 7, null]) {
    assertThrows(
      () => parse({ format: 3, seed }),
      InvalidDatastoreFormatMarkerError,
      "seed must be a non-empty string",
    );
  }
});

Deno.test("UnsupportedDatastoreFormatError: strips control characters from writtenBy and caps its length", () => {
  const error = new UnsupportedDatastoreFormatError(
    { format: 3, writtenBy: "\u001b[31m1.0\u0007" + "x".repeat(100) },
    [2],
  );
  assertEquals(error.message.includes("\u001b"), false);
  assertEquals(error.message.includes("\u0007"), false);
  assertStringIncludes(error.message, "(written by swamp [31m1.0xxx");
  assertStringIncludes(error.message, "…)");
});

Deno.test("UnsupportedDatastoreFormatError: omits writtenBy when it is blank", () => {
  assertStringIncludes(
    new UnsupportedDatastoreFormatError({ format: 3, writtenBy: " \n" }, [2])
      .message,
    "This datastore uses format 3. ",
  );
});

Deno.test("UnsupportedDatastoreFormatError: names every supported format", () => {
  assertStringIncludes(
    new UnsupportedDatastoreFormatError({ format: 4 }, [2, 3]).message,
    "This version of swamp supports formats 2, 3 only.",
  );
});

Deno.test("InvalidDatastoreFormatMarkerError: ends with a next step", () => {
  assertStringIncludes(
    new InvalidDatastoreFormatMarkerError(SOURCE, "not valid JSON").message,
    "Check who wrote it; if swamp did, report it with `swamp issue bug`.",
  );
});

Deno.test("assertSupportedDatastoreFormat: this binary reads format 3 on a filesystem datastore", () => {
  assertEquals(
    assertSupportedDatastoreFormat(
      present({ format: 3, minReaderFormat: 3 }),
      supportedDatastoreFormatsFor("filesystem"),
    ),
    { kind: "supported", format: 3 },
  );
});

Deno.test("assertSupportedDatastoreFormat: S3, GCS and extension datastores read format 3 (swamp-club#3534)", () => {
  assertEquals(
    assertSupportedDatastoreFormat(
      present({ format: 3, minReaderFormat: 3 }),
      supportedDatastoreFormatsFor("custom"),
    ),
    { kind: "supported", format: 3 },
  );
  assertThrows(
    () =>
      assertSupportedDatastoreFormat(
        present({ format: 4, minReaderFormat: 4 }),
        supportedDatastoreFormatsFor("custom"),
      ),
    UnsupportedDatastoreFormatError,
    "supports formats 2, 3 only",
  );
});

Deno.test("engineForFormat: format 2 opens v2 and format 3 opens v3", () => {
  assertEquals(engineForFormat(2), "v2");
  assertEquals(engineForFormat(3), "v3");
});

Deno.test("DatastoreFormatMismatchError: names both formats, or the missing marker", () => {
  const both = new DatastoreFormatMismatchError(2, 3);
  assertStringIncludes(both.message, "says format 2");
  assertStringIncludes(both.message, "marker says format 3");
  assertEquals(both.code, "datastore_format_mismatch");
  assertEquals(both instanceof UserError, true);
  assertStringIncludes(
    new DatastoreFormatMismatchError(3, undefined).message,
    "no readable format marker",
  );
});

// swamp-uat pins these refusals: the regexes are copied here so a change to the
// texts they match fails in this repository first
const UAT_INVALID_MARKER_MESSAGE =
  /^The datastore format marker .+ is not a valid format marker \(not valid JSON\)\. swamp will not use a datastore whose format it cannot determine\. .*Nothing was changed\.$/s;
function uatFormatMismatchMessage(configured: number, marked: number): RegExp {
  return new RegExp(
    `^The datastore config in \\.swamp\\.yaml says format ${configured}, but ` +
      `the datastore's format marker says format ${marked}\\. Check that the ` +
      "datastore path is the one setup created, or run `swamp datastore " +
      "setup` again\\. Nothing was changed\\.$",
  );
}

const LOST_CONTEXTS: readonly LostFormatMarkerContext[] = [
  "v3-config",
  "config",
  "setup-target",
];

Deno.test("isBlankDatastoreFormatMarker: an empty, whitespace or NUL marker is blank; partial JSON is not (swamp-club#3617)", () => {
  const blank = (text: string) =>
    isBlankDatastoreFormatMarker(new TextEncoder().encode(text));
  assertEquals(blank(""), true);
  assertEquals(blank(" \n\t\r "), true);
  assertEquals(blank("\0".repeat(64)), true);
  assertEquals(blank("\0 \n\0"), true);
  assertEquals(blank('{"format": 3, "minReaderFormat":'), false);
  assertEquals(blank("\0{"), false);
});

Deno.test("format refusals: the default texts are unchanged, byte for byte (swamp-club#3617)", () => {
  assertEquals(
    new InvalidDatastoreFormatMarkerError(SOURCE, "not valid JSON").message,
    `The datastore format marker ${SOURCE} is not a valid format marker ` +
      "(not valid JSON). swamp will not use a datastore whose format it " +
      "cannot determine. Check who wrote it; if swamp did, report it with " +
      "`swamp issue bug`. Nothing was changed.",
  );
  assertEquals(
    new DatastoreFormatMismatchError(2, 3).message,
    "The datastore config in .swamp.yaml says format 2, but the datastore's " +
      "format marker says format 3. Check that the datastore path is the one " +
      "setup created, or run `swamp datastore setup` again. Nothing was " +
      "changed.",
  );
  assertEquals(
    new DatastoreFormatMismatchError(3, undefined).message,
    "The datastore config in .swamp.yaml says format 3, but the datastore " +
      "has no readable format marker. Check that the datastore path is the " +
      "one setup created, or run `swamp datastore setup` again. Nothing was " +
      "changed.",
  );
});

Deno.test("format refusals: lost-marker advice changes only the next step, and swamp-uat's pins still match (swamp-club#3617)", () => {
  for (const context of LOST_CONTEXTS) {
    const advice = lostFormatMarkerAdvice(context);
    const invalid = new InvalidDatastoreFormatMarkerError(
      SOURCE,
      "not valid JSON",
      advice,
    );
    assertEquals(invalid.code, DATASTORE_FORMAT_MARKER_INVALID_CODE);
    assertEquals(
      invalid.message,
      `The datastore format marker ${SOURCE} is not a valid format marker ` +
        "(not valid JSON). swamp will not use a datastore whose format it " +
        `cannot determine. ${advice} Nothing was changed.`,
    );
    assertEquals(UAT_INVALID_MARKER_MESSAGE.test(invalid.message), true);
  }
  assertEquals(
    UAT_INVALID_MARKER_MESSAGE.test(
      new InvalidDatastoreFormatMarkerError(SOURCE, "not valid JSON").message,
    ),
    true,
  );
  assertEquals(
    uatFormatMismatchMessage(2, 3).test(
      new DatastoreFormatMismatchError(2, 3).message,
    ),
    true,
  );
  const lostV3 = new DatastoreFormatMismatchError(
    3,
    undefined,
    lostFormatMarkerAdvice("v3-config"),
  );
  assertEquals(lostV3.code, "datastore_format_mismatch");
  assertEquals(
    lostV3.message,
    "The datastore config in .swamp.yaml says format 3, but the datastore " +
      "has no readable format marker. It holds a v3 commit log, so a crash " +
      "may have lost its format marker. Run `swamp doctor datastores " +
      "--repair` to check the datastore and restore the marker. Nothing was " +
      "changed.",
  );
});

Deno.test("LostDatastoreFormatMarkerError: a mismatch refusal whose advice fits where it was met (swamp-club#3617)", () => {
  for (const context of LOST_CONTEXTS) {
    const error = new LostDatastoreFormatMarkerError("/data/ds", context);
    assertEquals(error instanceof UserError, true);
    assertEquals(error.code, "datastore_format_mismatch");
    assertEquals(error.context, context);
    assertEquals(error.datastorePath, "/data/ds");
    assertEquals(
      error.message,
      "The datastore /data/ds has no format marker. swamp will not open it " +
        `as format 2. ${lostFormatMarkerAdvice(context)} Nothing was changed.`,
    );
  }
  assertStringIncludes(
    lostFormatMarkerAdvice("config"),
    "If a datastore override (SWAMP_DATASTORE or --datastore) points here, " +
      "unset it. Then run `swamp doctor datastores --repair` in the " +
      "repository whose .swamp.yaml uses this datastore with format 3",
  );
  assertStringIncludes(
    lostFormatMarkerAdvice("setup-target"),
    "swamp datastore setup filesystem --format 3",
  );
});

Deno.test("UnreachableDatastoreFormatMarkerError: says it will not open the datastore as format 2 only when the config may mean format 2 (swamp-club#3644)", () => {
  const source = "_control/datastore-format on @swamp/s3-datastore";
  const read = `The datastore format marker ${source} could not be read ` +
    "(Request aborted). ";
  const advice = "Check the datastore's connectivity and credentials, and " +
    "run the command again. Nothing was changed.";
  const clause = "It may say format 3, so swamp will not open this " +
    "datastore as format 2. ";
  const cases: [number | undefined, string][] = [
    [undefined, read + clause + advice],
    [2, read + clause + advice],
    [3, read + advice],
  ];
  for (const [configured, message] of cases) {
    const error = new UnreachableDatastoreFormatMarkerError(
      source,
      "Request aborted",
      configured,
    );
    assertEquals(error.message, message, String(configured));
    assertEquals(error.code, DATASTORE_FORMAT_MARKER_UNREADABLE_CODE);
  }
});

Deno.test("assertSupportedDatastoreFormat: a moved v2 datastore's refusal names where it moved and how to follow it, not an upgrade (swamp-club#5512)", () => {
  const error = assertThrows(
    () =>
      assertSupportedDatastoreFormat(present({
        format: 2,
        minReaderFormat: 1000,
        movedTo: "s3://bucket/prefix-v3",
        writtenBy: "swamp-migrate",
      })),
    UnsupportedDatastoreFormatError,
  );
  assertStringIncludes(error.message, "moved to s3://bucket/prefix-v3");
  assertStringIncludes(error.message, "pull the commit that switched");
  assertEquals(error.message.includes("Upgrade swamp"), false);
  assertEquals(error.code, DATASTORE_FORMAT_UNSUPPORTED_CODE);
});

Deno.test("assertSupportedDatastoreFormat: a datastore under migration says so, with when and where it started (swamp-club#5512)", () => {
  const error = assertThrows(
    () =>
      assertSupportedDatastoreFormat(present({
        format: 2,
        minReaderFormat: 1000,
        migrating: {
          startedAt: "2026-12-08T01:00:00Z",
          host: "laptop\u001b[31m",
          nonce: "n",
        },
      })),
    UnsupportedDatastoreFormatError,
  );
  assertStringIncludes(
    error.message,
    "being migrated to v3 (started 2026-12-08T01:00:00Z on laptop[31m)",
  );
  assertEquals(error.message.includes("\u001b"), false);
  assertEquals(error.message.includes("Upgrade swamp"), false);
});

Deno.test("parseDatastoreFormatMarker: keeps a well-typed movedTo and migrating, and ignores mistyped ones without refusing the marker (swamp-club#5512)", () => {
  const parse = (value: unknown) =>
    parseDatastoreFormatMarker(
      new TextEncoder().encode(JSON.stringify(value)),
      SOURCE,
    );
  assertEquals(
    parse({
      format: 2,
      movedTo: "gs://b/p",
      migrating: { startedAt: "t", host: "h", nonce: "n" },
    }),
    {
      format: 2,
      movedTo: "gs://b/p",
      migrating: { startedAt: "t", host: "h" },
    },
  );
  assertEquals(parse({ format: 2, movedTo: 7, migrating: "yes" }), {
    format: 2,
  });
  // a mistyped field changes no decision: format 2 still passes
  assertEquals(
    assertSupportedDatastoreFormat(present({ format: 2, movedTo: 7 })),
    { kind: "supported", format: 2 },
  );
});

Deno.test("assertSupportedDatastoreFormat: a movedTo with spaces, a web scheme or hidden characters shows as unreadable, never altered, and still refuses; an S3, GCS or other backend location is shown (swamp-club#5512)", () => {
  for (
    const movedTo of [
      "s3://bucket/‮exe.v3",
      "s3://bu​cket/p",
      "s3://bucket/p Run: rm -rf ~",
      "https://evil.example/x",
      "mongodb://h/swamp tenant a",
      "file:///etc/passwd",
      "s3://bucket/a b",
      `s3://bucket/${"p".repeat(600)}`,
      "",
    ]
  ) {
    const error = assertThrows(
      () =>
        assertSupportedDatastoreFormat(present({
          format: 2,
          minReaderFormat: 1000,
          movedTo,
        })),
      UnsupportedDatastoreFormatError,
    );
    assertStringIncludes(error.message, "moved (location unreadable)");
    assertEquals(error.message.includes(movedTo || "\u0000"), false);
  }
  for (
    const movedTo of [
      "s3://my-bucket/swamp-v3",
      "gs://b.example/p/q",
      "mongodb://db1:27017,db2:27017/swamp/acme/team-v3",
    ]
  ) {
    const error = assertThrows(
      () =>
        assertSupportedDatastoreFormat(present({
          format: 2,
          minReaderFormat: 1000,
          movedTo,
        })),
      UnsupportedDatastoreFormatError,
    );
    assertStringIncludes(error.message, `moved to ${movedTo}.`);
  }
});

Deno.test("assertSupportedDatastoreFormat: a migrating host or writtenBy loses bidi, zero-width and separator characters before it is shown (swamp-club#5512)", () => {
  const error = assertThrows(
    () =>
      assertSupportedDatastoreFormat(present({
        format: 2,
        minReaderFormat: 1000,
        migrating: { host: "lap‮top​ " },
      })),
    UnsupportedDatastoreFormatError,
  );
  assertStringIncludes(error.message, "(on laptop)");
});
