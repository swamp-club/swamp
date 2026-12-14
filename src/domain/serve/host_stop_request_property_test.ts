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
import fc from "fast-check";
import { HOST_STOP_REASONS } from "./host_record.ts";
import {
  hostStopRequestText,
  parseHostStopRequest,
} from "./host_stop_request.ts";

Deno.test("parseHostStopRequest: any text reads as a known reason", () => {
  fc.assert(fc.property(fc.option(fc.string(), { nil: null }), (text) => {
    assert(HOST_STOP_REASONS.includes(parseHostStopRequest(text)));
  }));
});

Deno.test("parseHostStopRequest: reads back the reason hostStopRequestText wrote", () => {
  fc.assert(fc.property(fc.constantFrom(...HOST_STOP_REASONS), (reason) => {
    assertEquals(parseHostStopRequest(hostStopRequestText(reason)), reason);
  }));
});
