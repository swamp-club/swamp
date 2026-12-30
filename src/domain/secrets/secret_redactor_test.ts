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

import { assertEquals, assertStrictEquals } from "@std/assert";
import { SecretBagRegistry } from "../vaults/secret_bag_registry.ts";
import { VaultSecretBag } from "../vaults/vault_secret_bag.ts";
import { SecretRedactor } from "./secret_redactor.ts";

Deno.test("SecretRedactor", async (t) => {
  await t.step("basic redaction replaces secret with ***", () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("my-secret-value");
    assertEquals(
      redactor.redact("the password is my-secret-value here"),
      "the password is *** here",
    );
  });

  await t.step("secrets shorter than 3 chars are ignored", () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("ab");
    redactor.addSecret("");
    redactor.addSecret("x");
    assertEquals(redactor.hasSecrets, false);
    assertEquals(redactor.redact("ab x test"), "ab x test");
  });

  await t.step("multiple secrets are all redacted", () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("secret1");
    redactor.addSecret("secret2");
    assertEquals(
      redactor.redact("secret1 and secret2 in text"),
      "*** and *** in text",
    );
  });

  await t.step("longer secrets are replaced before shorter substrings", () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("abc");
    redactor.addSecret("abcdef");
    assertEquals(
      redactor.redact("value is abcdef here"),
      "value is *** here",
    );
  });

  await t.step("JSON-escaped variants are redacted", () => {
    const redactor = new SecretRedactor();
    redactor.addSecret('value with "quotes" inside');
    assertEquals(
      redactor.redact('data: value with \\"quotes\\" inside end'),
      "data: *** end",
    );
  });

  await t.step(
    "redact returns text unchanged when no secrets registered",
    () => {
      const redactor = new SecretRedactor();
      assertEquals(
        redactor.redact("nothing to redact here"),
        "nothing to redact here",
      );
    },
  );

  await t.step("hasSecrets property reflects state", () => {
    const redactor = new SecretRedactor();
    assertEquals(redactor.hasSecrets, false);
    redactor.addSecret("my-secret");
    assertEquals(redactor.hasSecrets, true);
  });

  await t.step("redacts multiple occurrences of the same secret", () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("token123");
    assertEquals(
      redactor.redact("token123 then token123 again"),
      "*** then *** again",
    );
  });

  await t.step("a CRLF secret is redacted in its LF-normalised form", () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("line-one\r\nline-two");
    assertEquals(
      redactor.redact("key: line-one\nline-two end"),
      "key: *** end",
    );
  });

  await t.step("a CRLF secret is still redacted in its original form", () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("line-one\r\nline-two");
    assertEquals(
      redactor.redact("key: line-one\r\nline-two end"),
      "key: *** end",
    );
  });

  await t.step("a secret ending in CR is redacted once the CR is gone", () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("token123\r");
    assertEquals(redactor.redact("token123\nnext"), "***\nnext");
  });

  await t.step("the JSON-escaped LF-normalised form is redacted", () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("line-one\r\nline-two");
    assertEquals(
      redactor.redact('{"v":"line-one\\nline-two"}'),
      '{"v":"***"}',
    );
  });

  await t.step("a CR not before an LF or the end is kept in the form", () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("abc\rdef");
    assertEquals(redactor.redact("abcdef"), "abcdef");
    assertEquals(redactor.redact("abc\rdef"), "***");
  });

  await t.step("a normalised form under 3 chars is not registered", () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("ab\r");
    assertEquals(redactor.redact("ab ab\r"), "ab ***");
  });
});

Deno.test("SecretRedactor.maskSentinelsOf: masks every sentinel the run issued before any value is registered, and hasSecrets says so", () => {
  const registry = new SecretBagRegistry();
  const redactor = new SecretRedactor();
  redactor.maskSentinelsOf(registry);
  assertEquals(redactor.hasSecrets, false);
  const bag = new VaultSecretBag(registry);
  const vault = bag.addSecret({ vaultName: "v", key: "k" }, "loc");
  const data = bag.addDataReference({ vaultName: "v", key: "j" }, "db/main.p");
  assertEquals(redactor.hasSecrets, true);
  const other = `__SWAMP_VSEC_${"ab".repeat(16)}_0__`;
  assertEquals(
    redactor.redact(`a ${vault} b ${data} c ${other}`),
    `a *** b *** c ${other}`,
  );
  redactor.addSecret("hunter2-long");
  assertEquals(redactor.redact(`${vault}=hunter2-long`), "***=***");
  assertEquals(redactor.redact("nothing here"), "nothing here");
});

Deno.test("SecretRedactor: without an attached registry a sentinel is text", () => {
  const registry = new SecretBagRegistry();
  const sentinel = new VaultSecretBag(registry).addSecret(
    { vaultName: "v", key: "k" },
    "loc",
  );
  const redactor = new SecretRedactor();
  assertEquals(redactor.hasSecrets, false);
  assertEquals(redactor.redact(`x ${sentinel}`), `x ${sentinel}`);
});

Deno.test("SecretRedactor.isSecret: answers for a registered value matched whole, never for a substring, a superstring or a value too short to register (swamp-club#3754)", () => {
  const redactor = new SecretRedactor();
  redactor.addSecret("73816542");
  redactor.addSecret("ab");
  assertEquals(redactor.isSecret("73816542"), true);
  assertEquals(redactor.isSecret("7381654"), false);
  assertEquals(redactor.isSecret("738165421"), false);
  assertEquals(redactor.isSecret("ab"), false);
  assertEquals(redactor.isSecret(""), false);
});

Deno.test("SecretRedactor: log masking preserves siblings and handles cycles and shared values", () => {
  const redactor = new SecretRedactor();
  const secret = { token: "private-token", short: "ab", flag: false };
  redactor.registerSensitiveJson(secret);
  const shared = Object.freeze({
    length: secret,
    safe: "public",
    ["__proto__"]: secret,
  });
  const cycle: unknown[] = [shared, shared];
  cycle.push(cycle);
  const masked = { length: "***", safe: "public", ["__proto__"]: "***" };
  assertEquals(redactor.maskLogValue(cycle), [masked, masked, "***"]);
  assertEquals(redactor.maskLogValue([false, true, "ab", "table"]), [
    "***",
    true,
    "***",
    "table",
  ]);
  assertEquals(redactor.redactLog("table private-token"), "table ***");
  assertEquals(redactor.redact("table private-token"), "table private-token");
  assertEquals(redactor.maskLogValue(new Map([[secret, 1]])), "***");
  assertEquals(redactor.maskLogValue(new Set([secret])), "***");
  assertEquals(
    redactor.maskLogValue({
      get value() {
        throw new Error("getter");
      },
    }),
    "***",
  );
});

Deno.test("SecretRedactor.addShownSecret: masks the value in everything shown and leaves stored text as written", () => {
  const redactor = new SecretRedactor();
  redactor.addSecret("argument-1");
  redactor.addShownSecret("5432");
  const text = "argument-1 on 5432";

  assertEquals(redactor.redact(text), "*** on ***");
  assertEquals(redactor.redactLog(text), "*** on ***");
  assertEquals(redactor.redactStored(text), "*** on 5432");
  assertEquals(redactor.isSecret("5432"), true);
  assertEquals(redactor.isStoredSecret("5432"), false);
  assertEquals(redactor.isStoredSecret("argument-1"), true);
});

Deno.test("SecretRedactor.addShownSecret: a value alone turns on hasSecrets but not hasStoredSecrets", () => {
  const redactor = new SecretRedactor();
  assertEquals(redactor.hasSecrets, false);
  redactor.addShownSecret("read-value");
  assertEquals(redactor.hasSecrets, true);
  assertEquals(redactor.hasStoredSecrets, false);
});

Deno.test("SecretRedactor.addShownSecret: a multi-line value is masked where a nested error indents it", () => {
  const redactor = new SecretRedactor();
  redactor.addShownSecret("first\nsecond");
  assertEquals(redactor.redact("cause: first\n    second"), "cause: ***");
});

Deno.test("SecretRedactor.leavesShownSecretIn: answers for a read value stored text keeps, not for one the stored mask covers", () => {
  const redactor = new SecretRedactor();
  redactor.addShownSecret("5432");
  redactor.addShownSecret("both-ways");
  redactor.addSecret("both-ways");

  assertEquals(redactor.leavesShownSecretIn("host:5432"), true);
  assertEquals(redactor.leavesShownSecretIn(5432), true);
  assertEquals(redactor.leavesShownSecretIn(154320), false);
  assertEquals(redactor.leavesShownSecretIn("both-ways"), false);
  assertEquals(redactor.leavesShownSecretIn("other"), false);
});

Deno.test("SecretRedactor.redactStored: masks another redactor's values in the same pass, so an overlap leaves no part readable", () => {
  const run = new SecretRedactor();
  run.addSecret("pass");
  const own = new SecretRedactor();
  own.addSecret("pass-phrase");
  assertEquals(run.redactStored("pass-phrase, pass", own), "***, ***");
  assertEquals(run.redactStored("pass-phrase"), "***-phrase");
});

Deno.test("SecretRedactor.shownSecretsIn: names the shown-only values a text holds", () => {
  const redactor = new SecretRedactor();
  assertEquals(redactor.shownSecretsIn("us-east-1"), []);
  redactor.addShownSecret("us-east-1");
  redactor.addShownSecret("eu-west-1");
  redactor.addSecret("stored-one");
  assertEquals(redactor.shownSecretsIn("in us-east-1, stored-one"), [
    "us-east-1",
  ]);
});

Deno.test("SecretRedactor.maskShown: masks text and keys anywhere, a number only when whole, and never a boolean or null", () => {
  const redactor = new SecretRedactor();
  redactor.addSecret("marked-value");
  redactor.addShownSecret("shown-value");
  redactor.addShownSecret("48151");
  redactor.addShownSecret("true");
  const value = {
    text: "a shown-value and a marked-value",
    list: ["shown-value", 48151, 481510, 0.48151],
    on: true,
    none: null,
    missing: undefined,
    "shown-value": { inner: "marked-value" },
  };
  const before = structuredClone(value);
  assertEquals(
    redactor.maskShown(value),
    {
      text: "a *** and a ***",
      list: ["***", "***", 481510, 0.48151],
      on: true,
      none: null,
      missing: undefined,
      "***": { inner: "***" },
    } as unknown as typeof value,
  );
  assertEquals(value, before);
});

Deno.test("SecretRedactor.maskShown: keys that mask to one name are numbered past the ones already there", () => {
  const redactor = new SecretRedactor();
  redactor.addShownSecret("first-value");
  redactor.addShownSecret("second-value");
  assertEquals<Record<string, number>>(
    redactor.maskShown<Record<string, number>>({
      "first-value": 1,
      "second-value": 2,
      "*** (2)": 3,
      "***": 4,
    }),
    { "*** (2)": 3, "***": 4, "*** (3)": 1, "*** (4)": 2 },
  );
});

Deno.test("SecretRedactor.maskShown: a __proto__ key stays a plain field", () => {
  const redactor = new SecretRedactor();
  redactor.addShownSecret("shown-value");
  const masked = redactor.maskShown(
    JSON.parse('{"__proto__":{"x":"shown-value"}}'),
  );
  assertEquals(JSON.stringify(masked), '{"__proto__":{"x":"***"}}');
});

Deno.test("SecretRedactor.maskShown: a run that read no secret gets the same value back", () => {
  const value = { text: "plain" };
  assertStrictEquals(new SecretRedactor().maskShown(value), value);
});

Deno.test("SecretRedactor.maskShown: a value with its own JSON form is masked in that form", () => {
  const redactor = new SecretRedactor();
  redactor.addShownSecret("2026-12-30");
  assertEquals<unknown>(
    redactor.maskShown({
      kept: new Date(0),
      hidden: new Date("2026-12-30T00:00:00.000Z"),
      link: new URL("https://example.com/a"),
    }),
    {
      kept: "1970-01-01T00:00:00.000Z",
      hidden: "***T00:00:00.000Z",
      link: "https://example.com/a",
    },
  );
});

const AWKWARD = ['Kq"Kq', "Kq\nKq", "Kq\\Kq", 'Kq"\\\nKq'];
const twice = (value: string) =>
  JSON.stringify({ b: JSON.stringify({ s: value }) });

Deno.test("SecretRedactor: a secret escaped more than once is masked in every kind of text", () => {
  for (const secret of AWKWARD) {
    const text = twice(secret);
    const stored = new SecretRedactor();
    stored.addSecret(secret);
    assertEquals(stored.redact(text), twice("***"));
    assertEquals(stored.redactStored(text), twice("***"));
    assertEquals(stored.redactStoredField(text), twice("***"));
    assertEquals(
      stored.redactLog(Deno.inspect({ text })).includes("Kq"),
      false,
    );
    assertEquals(stored.maskShown({ [text]: text }), {
      [twice("***")]: twice("***"),
    });

    const shown = new SecretRedactor();
    shown.addShownSecret(secret);
    assertEquals(shown.redact(text), twice("***"));
    assertEquals(shown.redactStored(text), text);
    assertEquals(shown.leavesShownSecretIn(text), true);
    assertEquals(shown.shownSecretsIn(text), [secret]);
  }
});

Deno.test("SecretRedactor: a key kept on one line is masked once a method decodes it", () => {
  const redactor = new SecretRedactor();
  redactor.addSecret("BEGIN\\nKq\\nEND");
  assertEquals(redactor.redact("BEGIN\nKq\nEND"), "***");
  assertEquals(redactor.redactStored(twice("BEGIN\nKq\nEND")), twice("***"));
});

Deno.test("SecretRedactor: a field whose JSON the mask would break is hidden whole", () => {
  const redactor = new SecretRedactor();
  redactor.addSecret("Kq\\");
  const text = twice('Kq\\"x');
  assertEquals(redactor.redactStoredField(text), "***");
  assertEquals(redactor.maskShown({ text, other: "kept" }), {
    text: "***",
    other: "kept",
  });
});
