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
import { runRetentionLabel } from "./run_retention_label.ts";

Deno.test("runRetentionLabel: names the duration and where it comes from", () => {
  assertEquals(
    runRetentionLabel({ duration: "14d", source: "workflow", enforced: true }),
    { text: "14 days · workflow override" },
  );
  assertEquals(
    runRetentionLabel({ duration: "30d", source: "repo", enforced: true }),
    { text: "30 days · inherited from repo" },
  );
  assertEquals(
    runRetentionLabel({ duration: "1mo", source: "repo", enforced: true })
      ?.text,
    "1 month · inherited from repo",
  );
});

Deno.test("runRetentionLabel: says when only swamp run gc applies it", () => {
  assertEquals(
    runRetentionLabel({ duration: "30d", source: "default", enforced: false }),
    {
      text: "30 days · run gc default",
      note: "Applied only by swamp run gc, never by an automatic pass",
    },
  );
});

Deno.test("runRetentionLabel: shows nothing for an older serve or an unexpected shape", () => {
  assertEquals(runRetentionLabel(undefined), null);
  assertEquals(runRetentionLabel({ duration: "14d" }), null);
  assertEquals(
    runRetentionLabel({ duration: "soon", source: "workflow" }),
    null,
  );
  assertEquals(
    runRetentionLabel({ duration: "14d", source: "elsewhere" }),
    null,
  );
});
