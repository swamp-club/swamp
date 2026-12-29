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
import {
  extractProjectedRows,
  extractSearchWindow,
  extractTotal,
  queriedContent,
} from "./extract.ts";

Deno.test("extractTotal: reads total beside data in a paged response", () => {
  assertEquals(extractTotal({ data: { results: [] }, total: 42 }), 42);
});

Deno.test("extractTotal: returns null when the server reports no total", () => {
  assertEquals(extractTotal({ data: { results: [] } }), null);
  assertEquals(extractTotal({ total: "42" }), null);
  assertEquals(extractTotal(null), null);
});

Deno.test("extractSearchWindow: reads since and the oldest start beside data", () => {
  assertEquals(
    extractSearchWindow({
      data: { results: [] },
      total: 3,
      since: "2026-10-14T17:00:00.000Z",
      oldestStartedAt: "2026-10-14T17:20:00.000Z",
    }),
    {
      since: "2026-10-14T17:00:00.000Z",
      oldestStartedAt: "2026-10-14T17:20:00.000Z",
    },
  );
});

Deno.test("extractSearchWindow: an older serve's response has no window", () => {
  assertEquals(extractSearchWindow({ data: { results: [] }, total: 3 }), {});
  assertEquals(extractSearchWindow({ since: 5, oldestStartedAt: null }), {});
  assertEquals(extractSearchWindow(null), {});
});

Deno.test("extractProjectedRows: reads a select's projected rows, skipping non-objects", () => {
  assertEquals(
    extractProjectedRows({
      data: { projected: { rows: [{ a: 1 }, null, "x", [1], { b: 2 }] } },
    }),
    [{ a: 1 }, { b: 2 }],
  );
  assertEquals(
    extractProjectedRows({ data: { results: [{ a: 1 }], total: 1 } }),
    [],
  );
  assertEquals(extractProjectedRows(null), []);
});

Deno.test("queriedContent: text as is, parsed JSON pretty-printed, null as unavailable", () => {
  assertEquals(queriedContent("hello"), "hello");
  assertEquals(queriedContent(""), "");
  assertEquals(queriedContent({ ok: true }), '{\n  "ok": true\n}');
  assertEquals(queriedContent([1]), "[\n  1\n]");
  assertEquals(queriedContent(null), null);
  assertEquals(queriedContent(undefined), null);
});
