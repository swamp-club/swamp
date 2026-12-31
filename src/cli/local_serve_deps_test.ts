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
import { ModelRegistry } from "../domain/models/model.ts";
import type { LifecycleDefinition } from "../domain/models/lifecycle.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { typesWithLifecycle } from "./local_serve_deps.ts";

const LIFECYCLE: LifecycleDefinition = {
  states: ["new", "done"],
  initial: "new",
  final: ["done"],
  transitions: { ship: { from: ["new"], to: "done" } },
};

Deno.test("typesWithLifecycle: finds an own and an attached lifecycle, with no behavior made", async () => {
  const registry = new ModelRegistry();
  const register = (name: string, lifecycle?: LifecycleDefinition) =>
    registry.register({
      type: ModelType.create(name),
      version: "2026.01.01.1",
      methods: {},
      ...(lifecycle ? { lifecycle } : {}),
    });
  register("@shop/plain");
  register("@shop/order", LIFECYCLE);
  register("@shop/item");
  register("@shop/broken");
  registry.recordLifecycleAttachment("@shop/item", {
    sourcePath: "/ext/process.ts",
    owner: "@shop/process",
    lifecycle: LIFECYCLE,
    select: { name: "change-*" },
  });
  registry.recordLifecycleAttachment("@shop/broken", {
    sourcePath: "/ext/bad.ts",
    owner: "@shop/bad",
    refusal: "it is invalid",
  });
  assertEquals(await typesWithLifecycle(registry), [
    "@shop/item",
    "@shop/order",
  ]);
});
