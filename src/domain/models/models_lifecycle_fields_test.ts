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
import { unknownLifecycleFields } from "./lifecycle.ts";
import { modelRegistry } from "./model.ts";

Deno.test("built-in types: no lifecycle declares a field this swamp does not know", async () => {
  const unknown: string[] = [];
  let registered = 0;
  const register = modelRegistry.register;
  modelRegistry.register = function (model) {
    registered++;
    if (model.lifecycle !== undefined) {
      for (const issue of unknownLifecycleFields(model.lifecycle)) {
        unknown.push(`${model.type.normalized}: ${issue.message}`);
      }
    }
    return register.call(this, model);
  };
  try {
    await import("./models.ts");
  } finally {
    modelRegistry.register = register;
  }
  // the barrel must register here, or the check passes without looking
  assert(registered > 0, "the built-in barrel registered nothing");
  assertEquals(unknown, []);
});
