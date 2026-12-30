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

import { assertEquals, assertNotEquals } from "@std/assert";
import {
  describeUnreadReference,
  RunSensitiveValues,
  vaultReferenceText,
} from "./run_sensitive_values.ts";
import { SecretRedactor } from "./secret_redactor.ts";
import { SecretBagRegistry } from "../vaults/secret_bag_registry.ts";
import { VaultSecretBag } from "../vaults/vault_secret_bag.ts";

const source = { vaultName: "prod-vault", key: "db-password" };

Deno.test("RunSensitiveValues.addSecret: records a value with its vault source", () => {
  const values = new RunSensitiveValues();
  values.addSecret("hunter2-long", source);
  assertEquals(values.list(), [{ value: "hunter2-long", source }]);
  assertEquals(values.sourceOf("hunter2-long"), source);
  assertEquals(values.isEmpty, false);
});

Deno.test("RunSensitiveValues.addSecret: ignores values shorter than 3 characters", () => {
  const values = new RunSensitiveValues();
  values.addSecret("ab", source);
  values.addSecret("", source);
  assertEquals(values.isEmpty, true);
});

Deno.test("RunSensitiveValues.addSecret: forwards every value to the redactor", () => {
  const redactor = new SecretRedactor();
  const values = new RunSensitiveValues(redactor);
  values.addSecret("hunter2-long", source);
  values.addSecret("no-source-value");
  assertEquals(redactor.redact("a hunter2-long b"), "a *** b");
  assertEquals(redactor.redact("no-source-value"), "***");
  assertEquals(values.list().map((e) => e.value), ["hunter2-long"]);
});

Deno.test("RunSensitiveValues.list: returns longest values first", () => {
  const values = new RunSensitiveValues();
  values.addSecret("abc", source);
  values.addSecret("abcdef", { vaultName: "v", key: "k" });
  assertEquals(values.list().map((e) => e.value), ["abcdef", "abc"]);
});

Deno.test("RunSensitiveValues.placeholderFor: never merges distinct vault keys", () => {
  const values = new RunSensitiveValues();
  const names = [
    { vaultName: "a-b", key: "c" },
    { vaultName: "a", key: "b-c" },
    { vaultName: "a", key: "x/y" },
    { vaultName: "a", key: "x--y" },
    { vaultName: "a", key: ".b" },
    { vaultName: "a", key: "..b" },
  ].map((s) => values.placeholderFor(s));
  assertEquals(new Set(names).size, names.length);
  for (const name of names) {
    assertEquals(name.includes("/"), false);
    assertEquals(name.includes(".."), false);
  }
  assertEquals(names[0], "sensitive-a-b.c");
});

Deno.test("RunSensitiveValues.withPlaceholders: replaces recorded values in text", () => {
  const values = new RunSensitiveValues();
  values.addSecret("s3cr3t-token", source);
  assertEquals(
    values.withPlaceholders("deploy-s3cr3t-token"),
    "deploy-sensitive-prod-vault.db-password",
  );
  assertEquals(
    values.tagsWithPlaceholders({ env: "prod", token: "s3cr3t-token" }),
    { env: "prod", token: "sensitive-prod-vault.db-password" },
  );
});

Deno.test("RunSensitiveValues.masked: masks values, escaped forms and coerced scalars", () => {
  const values = new RunSensitiveValues();
  values.addSecret('pa"ss\nword', source);
  values.addSecret("8080", { vaultName: "v", key: "port" });
  const masked = values.masked({
    run: 'echo pa"ss\nword',
    json: JSON.stringify({ p: 'pa"ss\nword' }),
    port: 8080,
    other: 1,
  });
  assertEquals(masked, {
    run: "echo ***",
    json: '{"p":"***"}',
    port: "***",
    other: 1,
  });
});

Deno.test("vaultReferenceText: matches the reference a data record stores", () => {
  assertEquals(
    vaultReferenceText(source),
    "${{ vault.get('prod-vault', 'db-password') }}",
  );
  assertNotEquals(vaultReferenceText(source), "");
});

Deno.test("RunSensitiveValues.withPlaceholdersDeep: hides values before a suffix rewrites them", async () => {
  const { coerceToSuffix } = await import("../workflows/data_suffix.ts");
  const values = new RunSensitiveValues();
  const slashed = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
  const quoted = 'pa"ss\\word-long';
  values.addSecret(slashed, { vaultName: "aws", key: "secret" });
  values.addSecret(quoted, { vaultName: "db", key: "pw" });
  values.addSecret("8080", { vaultName: "net", key: "port" });
  const suffixes = [
    coerceToSuffix(values.withPlaceholdersDeep(slashed)),
    coerceToSuffix(values.withPlaceholdersDeep({
      user: "svc",
      password: slashed,
      note: "x".repeat(40),
    })),
    coerceToSuffix(values.withPlaceholdersDeep({ secret: quoted })),
    coerceToSuffix(values.withPlaceholdersDeep(8080)),
  ];
  for (const suffix of suffixes) {
    assertEquals(suffix.includes("wJalrXUtnFEMI"), false, suffix);
    assertEquals(suffix.includes('pa\\\\"ss'), false, suffix);
    assertEquals(suffix.includes("ss\\\\word"), false, suffix);
    assertEquals(suffix === "8080", false, suffix);
  }
  assertEquals(suffixes[0], "sensitive-aws.secret");
  assertEquals(suffixes[3], "sensitive-net.port");
});

Deno.test("RunSensitiveValues.masked: keeps a key named __proto__ as data", () => {
  const values = new RunSensitiveValues();
  values.addSecret("hunter2-long", { vaultName: "v", key: "k" });
  const input = JSON.parse('{"__proto__": {"pw": "hunter2-long"}, "a": 1}');
  const masked = values.masked(input) as Record<string, unknown>;
  assertEquals(Object.keys(masked), ["__proto__", "a"]);
  assertEquals(
    JSON.stringify(masked),
    '{"__proto__":{"pw":"***"},"a":1}',
  );
});

Deno.test("RunSensitiveValues.sentinels: one registry per run, shared by every bag made from it", () => {
  const values = new RunSensitiveValues();
  const a = new VaultSecretBag(values.sentinels);
  const b = new VaultSecretBag(values.sentinels);
  const sentinel = a.addSecret({ vaultName: "v", key: "k" }, "loc");
  assertEquals(
    b.withLoaded(new Map([[sentinel, "value"]])).resolveRaw(sentinel),
    "value",
  );
  assertEquals(values.sentinels.issuedEntryOf(sentinel)?.reference, {
    vaultName: "v",
    key: "k",
  });
  const own = new SecretBagRegistry();
  assertEquals(new RunSensitiveValues(undefined, own).sentinels, own);
  assertEquals(new RunSensitiveValues().sentinels !== values.sentinels, true);
});

Deno.test("RunSensitiveValues: in a typed run, masks and stand-ins derive from registered sentinels without any value (typed-secrets 3.4)", () => {
  const registry = new SecretBagRegistry();
  const redactor = new SecretRedactor();
  const values = new RunSensitiveValues(redactor, registry);
  const bag = new VaultSecretBag(registry);
  const vault = bag.addSecret(
    { vaultName: "prod", key: "db.pass" },
    "methods.run.arguments.x",
  );
  const data = bag.addDataReference(
    { vaultName: "prod", key: "api" },
    "db/main.token",
  );
  const legacy = bag.addDataSecret("legacy-value", {
    vaultName: "prod",
    key: "legacy",
  });
  const other = `__SWAMP_VSEC_${"ab".repeat(16)}_0__`;
  assertEquals(values.isEmpty, true);
  assertEquals(
    values.masked(`a ${vault} b ${data} c ${legacy} d ${other}`),
    `a *** b *** c *** d ${other}`,
  );
  assertEquals(
    values.masked({ run: `x=${vault}`, n: 1, list: [data] }),
    { run: "x=***", n: 1, list: ["***"] },
  );
  assertEquals(
    values.withPlaceholders(`t-${vault}-${data}-${legacy}-${other}`),
    `t-sensitive-prod.db%2Epass-sensitive-prod.api-sensitive-prod.legacy-${other}`,
  );
  assertEquals(
    values.tagsWithPlaceholders({ env: vault, plain: "p" }),
    { env: "sensitive-prod.db%2Epass", plain: "p" },
  );
  assertEquals(values.withPlaceholdersDeep({ a: [data], n: 2 }), {
    a: ["sensitive-prod.api"],
    n: 2,
  });
  assertEquals(redactor.hasSecrets, true);
  assertEquals(redactor.redact(`log ${vault}`), "log ***");
});

Deno.test("RunSensitiveValues.withPlaceholders: a sentinel a worker rebuilt has no reference and becomes the mask", () => {
  const registry = new SecretBagRegistry();
  const sentinel = `__SWAMP_VSEC_${"0".repeat(32)}_0__`;
  registry.register({ sentinel, value: "shipped", dataOrigin: true });
  const values = new RunSensitiveValues(undefined, registry);
  assertEquals(values.withPlaceholders(`t-${sentinel}`), "t-***");
  assertEquals(values.masked(`t-${sentinel}`), "t-***");
});

Deno.test("RunSensitiveValues: recorded values and registered sentinels are replaced together", () => {
  const registry = new SecretBagRegistry();
  const values = new RunSensitiveValues(undefined, registry);
  values.addSecret("hunter2-long", { vaultName: "v", key: "old" });
  const sentinel = new VaultSecretBag(registry).addSecret(
    { vaultName: "v", key: "new" },
    "loc",
  );
  assertEquals(values.masked(`${sentinel}:hunter2-long`), "***:***");
  assertEquals(
    values.withPlaceholders(`${sentinel}:hunter2-long`),
    "sensitive-v.new:sensitive-v.old",
  );
});

Deno.test("RunSensitiveValues.probeRedactor: answers the run's redactor, or undefined without one", () => {
  const redactor = new SecretRedactor();
  assertEquals(new RunSensitiveValues(redactor).probeRedactor, redactor);
  assertEquals(new RunSensitiveValues().probeRedactor, undefined);
});

Deno.test("RunSensitiveValues.withForEachStandIns: replaces every sentinel the run issued with the iteration index, and nothing in an untyped run (typed-secrets 4.1)", () => {
  const registry = new SecretBagRegistry();
  const values = new RunSensitiveValues(undefined, registry);
  const bag = new VaultSecretBag(registry);
  const vault = bag.addSecret({ vaultName: "prod", key: "A" }, "in");
  const data = bag.addDataReference({ vaultName: "prod", key: "B" }, "db");
  const other = `__SWAMP_VSEC_${"ab".repeat(16)}_0__`;
  assertEquals(
    values.withForEachStandIns(`n-${vault}-${data}-${other}-plain`, 7),
    `n-sensitive-7-sensitive-7-${other}-plain`,
  );
  assertEquals(values.withForEachStandIns("n-plain", 7), "n-plain");
});

Deno.test("RunSensitiveValues.unreadReferenceFor: finds a recorded failed read by its exact stored text", () => {
  const values = new RunSensitiveValues();
  const text = vaultReferenceText(source);
  values.recordUnread({ ...source, text, fieldPath: "ticket", reason: "down" });

  assertEquals(values.unreadReferenceFor(text), {
    ...source,
    text,
    fieldPath: "ticket",
    reason: "down",
  });
  assertEquals(values.unreadReferenceFor(`${text} `), undefined);
  assertEquals(
    values.unreadReferenceFor(vaultReferenceText({ ...source, key: "other" })),
    undefined,
  );
});

Deno.test("RunSensitiveValues.unreadReferenceFor: masks a recorded value in the reason", () => {
  const redactor = new SecretRedactor();
  const values = new RunSensitiveValues(redactor);
  const text = vaultReferenceText(source);
  values.recordUnread({
    ...source,
    text,
    fieldPath: "ticket",
    reason: "provider echoed hunter2-secret",
  });
  values.addSecret("hunter2-secret", { vaultName: "v", key: "k" });

  assertEquals(
    values.unreadReferenceFor(text)?.reason,
    "provider echoed ***",
  );
});

Deno.test("describeUnreadReference: names the vault, the key and the reason", () => {
  assertEquals(
    describeUnreadReference({
      ...source,
      text: vaultReferenceText(source),
      fieldPath: "ticket",
      reason: "op: command not found",
    }),
    "vault 'prod-vault', key 'db-password': op: command not found",
  );
});

Deno.test("RunSensitiveValues.addDisplayLiteral: masks the value in the display view only", () => {
  const values = new RunSensitiveValues();
  values.addSecret("vault-value", source);
  values.addDisplayLiteral("typed-in-value");
  assertEquals(
    values.maskedForDisplay({ a: "typed-in-value", b: "x vault-value" }),
    { a: "***", b: "x ***" },
  );
  assertEquals(values.masked({ a: "typed-in-value" }), { a: "typed-in-value" });
  assertEquals(values.list(), [{ value: "vault-value", source }]);
  assertEquals(values.sourceOf("typed-in-value"), undefined);
});

Deno.test("RunSensitiveValues.addDisplayLiteral: leaves the record empty of referenced values", () => {
  const values = new RunSensitiveValues();
  values.addDisplayLiteral("typed-in-value");
  assertEquals(values.isEmpty, true);
  assertEquals(values.withPlaceholders("typed-in-value"), "typed-in-value");
});

Deno.test("RunSensitiveValues.addDisplayLiteral: ignores values shorter than 3 characters", () => {
  const values = new RunSensitiveValues();
  values.addDisplayLiteral("ab");
  assertEquals(values.maskedForDisplay({ a: "ab" }), { a: "ab" });
});

Deno.test("RunSensitiveValues.maskedForDisplay: masks a number equal to a literal but never a boolean", () => {
  const values = new RunSensitiveValues();
  values.addDisplayLiteral("4667");
  values.addDisplayLiteral("true");
  assertEquals(values.maskedForDisplay({ pin: 4667, on: true }), {
    pin: "***",
    on: true,
  });
});

Deno.test("RunSensitiveValues.maskedForDisplay: masks the JSON-escaped form of a literal", () => {
  const values = new RunSensitiveValues();
  values.addDisplayLiteral('pa"ss');
  assertEquals(values.maskedForDisplay('{"p":"pa\\"ss"}'), '{"p":"***"}');
});

Deno.test("RunSensitiveValues.maskedForDisplay: masks the longer of two overlapping values whole", () => {
  const values = new RunSensitiveValues();
  values.addDisplayLiteral("secret");
  values.addSecret("secret-plus", source);
  assertEquals(values.maskedForDisplay("secret-plus"), "***");
});

Deno.test("RunSensitiveValues.maskedForDisplay: a value recorded after a mask call is masked by the next one", () => {
  const values = new RunSensitiveValues();
  values.addDisplayLiteral("first-literal");
  assertEquals(
    values.maskedForDisplay("first-literal second-literal"),
    "*** second-literal",
  );
  assertEquals(values.masked("vault-value-x"), "vault-value-x");
  values.addDisplayLiteral("second-literal");
  values.addSecret("vault-value-x", source);
  assertEquals(
    values.maskedForDisplay("first-literal second-literal vault-value-x"),
    "*** *** ***",
  );
  assertEquals(
    values.masked("vault-value-x first-literal"),
    "*** first-literal",
  );
});

Deno.test("RunSensitiveValues: a value escaped more than once is masked, stood in for and found", () => {
  for (const secret of ['Kq"Kq', "Kq\nKq", "Kq\\Kq", 'Kq"\\\nKq']) {
    const values = new RunSensitiveValues();
    values.addSecret(secret, source);
    const twice = (value: string) =>
      JSON.stringify({ b: JSON.stringify({ s: value }) });
    const text = twice(secret);
    const standIn = twice("sensitive-prod-vault.db-password");
    assertEquals(values.masked({ text }), { text: twice("***") });
    assertEquals(values.maskedForDisplay([text]), [twice("***")]);
    assertEquals(values.withPlaceholders(text), standIn);
    assertEquals({ ...values.withPlaceholdersDeep({ text }) as object }, {
      text: standIn,
    });
    assertEquals({ ...values.tagsWithPlaceholders({ text }) }, {
      text: standIn,
    });
    assertEquals(values.occursIn(text), true);
    assertEquals(values.withRecordedReplaced(text, () => "x"), twice("x"));
  }
});

Deno.test("RunSensitiveValues.masked: a field whose JSON the mask would break is hidden whole", () => {
  const values = new RunSensitiveValues();
  values.addSecret("Kq\\", source);
  assertEquals(values.masked([JSON.stringify({ s: 'Kq\\"x' }), "Kq\\ y"]), [
    "***",
    "*** y",
  ]);
});
