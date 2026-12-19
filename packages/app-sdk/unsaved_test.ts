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
import { UnsavedReports } from "./unsaved.ts";

Deno.test("UnsavedReports: posts only when the combined state changes", () => {
  const posted: boolean[] = [];
  const reports = new UnsavedReports((unsaved) => posted.push(unsaved));
  const form = Symbol("form");
  const notes = Symbol("notes");
  reports.report(form, false);
  reports.report(form, true);
  reports.report(form, true);
  reports.report(notes, true);
  reports.report(form, false);
  assertEquals(posted, [true]);
  reports.report(notes, false);
  assertEquals(posted, [true, false]);
});

Deno.test("UnsavedReports: a holder that leaves clears its report", () => {
  const posted: boolean[] = [];
  const reports = new UnsavedReports((unsaved) => posted.push(unsaved));
  const form = Symbol("form");
  reports.report(form, true);
  reports.report(form, false);
  reports.report(form, false);
  assertEquals(posted, [true, false]);
});
