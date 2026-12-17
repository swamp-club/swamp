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
import { probeModule } from "./bundle_probe.ts";

const SCHEMA =
  "{ _def: {}, parse: () => ({}), safeParse: () => ({ success: true, data: {} }) }";

function modelModule(type: string): string {
  const source = `export const model = { type: "${type}", ` +
    `version: "2026.12.17.1", methods: { go: { description: "Go", ` +
    `arguments: ${SCHEMA}, execute: () => Promise.resolve({}) } }, ` +
    `lifecycle: { states: ["a", "b", "c"], transitions: { go: { from: ["a"], ` +
    `to: "b", limit: { times: 3, then: "c" } }, back: { from: ["b", "c"], ` +
    `to: "a" } } } };\n`;
  return `data:application/javascript,${encodeURIComponent(source)}`;
}

Deno.test("probeModule: reports a model's lifecycle fields only when asked", async () => {
  const type = `@test/probe-fields-${crypto.randomUUID().slice(0, 8)}`;
  const plain = await probeModule({
    importUrl: modelModule(type),
    kind: "model",
  });
  assertEquals(plain.tag, "primary");
  assertEquals("lifecycleFields" in plain, false);

  const asked = await probeModule({
    importUrl: modelModule(`${type}-asked`),
    kind: "model",
    lifecycleFields: true,
  });
  assertEquals(asked.tag, "primary");
  if (asked.tag !== "primary") return;
  assertEquals(asked.lifecycleFields?.includes("transition.limit"), true);
  assertEquals(asked.lifecycleFields?.includes("lifecycle.states"), true);
});

Deno.test("probeModule: an attached lifecycle's fields are reported for an extension export", async () => {
  const source =
    `export const extension = { type: ["@test/a-${
      crypto.randomUUID().slice(0, 8)
    }"], lifecycle: { states: ["a", "b"], transitions: { go: { from: ["a"], ` +
    `to: "b" } }, triggers: [{ on: { schedule: "0 * * * *" }, run: "go", ` +
    `signal: {} }] } };\n`;
  const result = await probeModule({
    importUrl: `data:application/javascript,${encodeURIComponent(source)}`,
    kind: "model",
    lifecycleFields: true,
  });
  assertEquals(result.tag, "secondary");
  if (result.tag !== "secondary") return;
  assertEquals(result.lifecycleFields?.includes("trigger.signal"), true);
});
