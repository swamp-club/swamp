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

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { UserError } from "../errors.ts";
import {
  deliveredJsonValue,
  holdsValue,
  isIssuedEntry,
  jsonEscaped,
  restoreScalar,
  SECRET_ENCODINGS,
  SecretBagRegistry,
  SENTINEL_EXACT,
} from "./secret_bag_registry.ts";
import { VaultSecretBag } from "./vault_secret_bag.ts";

const PREFIX = "0123456789abcdef".repeat(2);
const sentinel = (n: number, prefix = PREFIX) =>
  `__SWAMP_VSEC_${prefix}_${n}__`;
const REF = { vaultName: "v", key: "k" };

Deno.test("SecretBagRegistry.register: an entry is found by its sentinel, issued or shipped", () => {
  const registry = new SecretBagRegistry();
  registry.register({
    sentinel: sentinel(0),
    reference: REF,
    encoding: "raw",
    dataOrigin: false,
    location: "loc",
  });
  registry.register({ sentinel: sentinel(1), value: "two", dataOrigin: true });
  registry.register({
    sentinel: sentinel(2),
    value: "three",
    reference: REF,
    encoding: "json",
    dataOrigin: true,
  });
  assertEquals(holdsValue(registry.entryOf(sentinel(0))!), false);
  assertEquals(registry.issuedEntryOf(sentinel(0))?.reference, REF);
  assertEquals(registry.entryOf(sentinel(1))?.dataOrigin, true);
  assertEquals(registry.issuedEntryOf(sentinel(1)), undefined);
  assertEquals(isIssuedEntry(registry.entryOf(sentinel(1))!), false);
  assertEquals(registry.issuedEntryOf(sentinel(2))?.encoding, "json");
  assertEquals(registry.entryOf(sentinel(3)), undefined);
  assertEquals(
    [...registry.all()].map((e) => holdsValue(e) ? e.value : undefined),
    [undefined, "two", "three"],
  );
});

Deno.test("SecretBagRegistry.confirmExists: concurrent callers share one answer, and a confirmation is kept", async () => {
  const registry = new SecretBagRegistry();
  let asked = 0;
  const ask = () => {
    asked++;
    return Promise.resolve();
  };
  await Promise.all([
    registry.confirmExists(REF, ask),
    registry.confirmExists(REF, ask),
    registry.confirmExists({ vaultName: "v", key: "other" }, ask),
  ]);
  await registry.confirmExists(REF, ask);
  assertEquals(asked, 2);
});

Deno.test("SecretBagRegistry.confirmExists: a rejection is shared while in flight, then asked again", async () => {
  const registry = new SecretBagRegistry();
  let asked = 0;
  const failing = () => {
    asked++;
    return Promise.reject(new Error("missing"));
  };
  const results = await Promise.allSettled([
    registry.confirmExists(REF, failing),
    registry.confirmExists(REF, failing),
  ]);
  assertEquals(results.map((r) => r.status), ["rejected", "rejected"]);
  assertEquals(asked, 1);
  await assertRejects(() => registry.confirmExists(REF, failing), "missing");
  assertEquals(asked, 2);
  await registry.confirmExists(REF, () => Promise.resolve());
  await registry.confirmExists(REF, failing);
  assertEquals(asked, 2);
});

Deno.test("SecretBagRegistry.register: a sentinel is registered once", () => {
  const registry = new SecretBagRegistry();
  registry.register({ sentinel: sentinel(0), value: "a", dataOrigin: false });
  assertThrows(
    () =>
      registry.register({
        sentinel: sentinel(0),
        value: "b",
        dataOrigin: false,
      }),
    Error,
    "issued twice",
  );
  assertEquals((registry.entryOf(sentinel(0)) as { value: string }).value, "a");
});

Deno.test("SecretBagRegistry.register: refuses text that is not a sentinel", () => {
  const registry = new SecretBagRegistry();
  for (const bad of ["$(id)", "__SWAMP_VSEC_deadbeef_0__", sentinel(0) + "x"]) {
    assertThrows(
      () => registry.register({ sentinel: bad, value: "x", dataOrigin: false }),
      Error,
      "Malformed",
    );
  }
  assertEquals(registry.isEmpty, true);
});

Deno.test("SecretBagRegistry.drewPrefixOf: only prefixes its bags drew or its entries carry", () => {
  const registry = new SecretBagRegistry();
  assertEquals(registry.drewPrefixOf(sentinel(0)), false);
  registry.drawPrefix(PREFIX);
  assertEquals(registry.drewPrefixOf(sentinel(7)), true);
  assertEquals(registry.entryOf(sentinel(7)), undefined);
  const other = "f".repeat(32);
  assertEquals(registry.drewPrefixOf(sentinel(0, other)), false);
  registry.register({
    sentinel: sentinel(0, other),
    value: "shipped",
    dataOrigin: false,
  });
  assertEquals(registry.drewPrefixOf(sentinel(3, other)), true);
  assertEquals(registry.drewPrefixOf("not a sentinel"), false);
});

Deno.test("SENTINEL_EXACT: a 32-hex prefix and a counter, nothing else", () => {
  assertEquals(SENTINEL_EXACT.test(sentinel(12)), true);
  assertEquals(
    SENTINEL_EXACT.test(`__SWAMP_VSEC_${"a".repeat(31)}_0__`),
    false,
  );
  assertEquals(
    SENTINEL_EXACT.test(`__SWAMP_VSEC_${"A".repeat(32)}_0__`),
    false,
  );
  assertEquals(SENTINEL_EXACT.test(` ${sentinel(0)}`), false);
});

Deno.test("SecretBagRegistry: a data-origin reference entry is issued, holds no value, and reads as data origin", () => {
  const registry = new SecretBagRegistry();
  registry.register({
    sentinel: sentinel(0),
    reference: REF,
    encoding: "raw",
    dataOrigin: true,
    location:
      "data.latest of model 'db' record r1 version 1 (data.latest), field 'k'",
  });
  const entry = registry.issuedEntryOf(sentinel(0))!;
  assertEquals(isIssuedEntry(entry), true);
  assertEquals(holdsValue(entry), false);
  assertEquals(entry.dataOrigin, true);
  assertEquals("value" in entry, false);
});

Deno.test("SecretBagRegistry.independent: a new registry has no entries, prefixes or existence answers", async () => {
  {
    const registry = new SecretBagRegistry();
    registry.register({
      sentinel: sentinel(0),
      reference: REF,
      encoding: "raw",
      dataOrigin: false,
      location: "loc",
    });
    let asked = 0;
    const ask = () => {
      asked++;
      return Promise.resolve();
    };
    await registry.confirmExists(REF, ask);
    const nested = registry.independent();
    assertEquals(nested.isEmpty, true);
    assertEquals(nested.entryOf(sentinel(0)), undefined);
    assertEquals(nested.drewPrefixOf(sentinel(0)), false);
    // The parent's answer is not reused: the nested registry asks again.
    await nested.confirmExists(REF, ask);
    assertEquals(asked, 2);
    nested.register({
      sentinel: sentinel(0, "f".repeat(32)),
      reference: REF,
      encoding: "raw",
      dataOrigin: false,
      location: "nested",
    });
    assertEquals([...registry.all()].length, 1);
    assertEquals(registry.drewPrefixOf(sentinel(0, "f".repeat(32))), false);
  }
});

Deno.test("restoreScalar: restores a number or boolean, and a rotated value fails naming the reference and location, never the value (typed-secrets 4.4)", () => {
  const reference = { vaultName: "prod", key: "port" };
  assertEquals(restoreScalar("number", "8080", reference, "loc"), 8080);
  assertEquals(restoreScalar("number", " 1.5 ", reference, "loc"), 1.5);
  assertEquals(restoreScalar("boolean", "false", reference, "loc"), false);
  for (
    const [encoding, value] of [["number", "eight"], ["number", ""], [
      "boolean",
      "yes",
    ]] as const
  ) {
    const error = assertThrows(
      () => restoreScalar(encoding, value, reference, "run-1 inputs.port"),
      UserError,
      `no longer a ${encoding}`,
    );
    assertEquals(error.message.includes("'prod'"), true);
    assertEquals(error.message.includes("'port'"), true);
    assertEquals(error.message.includes("run-1 inputs.port"), true);
    assertEquals(value !== "" && error.message.includes(value), false);
  }
  assertEquals(jsonEscaped('a"b\\c'), 'a\\"b\\\\c');
  assertEquals(SECRET_ENCODINGS, ["raw", "json", "number", "boolean"]);
});

Deno.test("deliveredJsonValue: the number or boolean canonical JSON text holds, and the text itself for an object, a list, a string, null, a non-canonical number or text that is not JSON (swamp-club#3967)", () => {
  assertEquals(deliveredJsonValue("8080"), 8080);
  assertEquals(deliveredJsonValue("-1.5"), -1.5);
  assertEquals(deliveredJsonValue("true"), true);
  assertEquals(deliveredJsonValue("false"), false);
  for (
    const text of [
      '{"a":["b",1]}',
      "[1,2]",
      '"text"',
      "null",
      "8080.0",
      "1e3",
      " 8080",
      "not json",
      "",
    ]
  ) {
    assertEquals(deliveredJsonValue(text), text, text);
  }
});

Deno.test("SecretBagRegistry.takeProbedValue: a held probe value is taken once, and no entry or serialization carries it", () => {
  const registry = new SecretBagRegistry();
  const reference = { vaultName: "v", key: "a" };
  const bag = new VaultSecretBag(registry);
  bag.addSecret(reference, "loc");
  registry.holdProbedValue(reference, "probed-value");

  assertEquals(
    [...registry.all()].some((entry) =>
      JSON.stringify(entry).includes("probed-value")
    ),
    false,
  );
  assertEquals(JSON.stringify(registry).includes("probed-value"), false);
  assertEquals(registry.takeProbedValue(reference), "probed-value");
  assertEquals(registry.takeProbedValue(reference), undefined);
});

Deno.test("SecretBagRegistry.discardProbedValues: drops every held value", () => {
  const registry = new SecretBagRegistry();
  registry.holdProbedValue({ vaultName: "v", key: "a" }, "value-a");
  registry.holdProbedValue({ vaultName: "w", key: "a" }, "value-w");
  registry.discardProbedValues();
  assertEquals(
    registry.takeProbedValue({ vaultName: "v", key: "a" }),
    undefined,
  );
  assertEquals(
    registry.takeProbedValue({ vaultName: "w", key: "a" }),
    undefined,
  );
});
