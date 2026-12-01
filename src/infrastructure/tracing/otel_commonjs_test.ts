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

Deno.test("otel_commonjs: a dynamic import resolves every re-export by name", async () => {
  const otel = await import("./otel_commonjs.ts");
  assertEquals(
    new otel.AsyncLocalStorageContextManager().constructor.name,
    "AsyncLocalStorageContextManager",
  );
  assertEquals(typeof otel.context.active, "function");
  assertEquals(typeof otel.propagation.extract, "function");
  assertEquals(typeof otel.trace.disable, "function");
  assertEquals(otel.ATTR_SERVICE_NAME, "service.name");
  assertEquals(otel.ATTR_SERVICE_VERSION, "service.version");
});
