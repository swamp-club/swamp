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
import { inAutoupdateUnit } from "./systemd_scheduler.ts";

Deno.test("inAutoupdateUnit: true only for the autoupdate's own service unit", () => {
  assertEquals(
    inAutoupdateUnit(
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/swamp-autoupdate.service\n",
    ),
    true,
  );
  assertEquals(
    inAutoupdateUnit("0::/system.slice/swamp-autoupdate.service\n"),
    true,
  );
  for (
    const other of [
      "0::/system.slice/cron.service\n",
      "0::/user.slice/user-1000.slice/session-2.scope\n",
      "0::/system.slice/not-swamp-autoupdate.service.d\n",
      "",
    ]
  ) {
    assertEquals(inAutoupdateUnit(other), false);
  }
});
