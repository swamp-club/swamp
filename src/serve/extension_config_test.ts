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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { z } from "zod";
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";
import { within } from "../domain/extensions/extension_config.ts";
import { SecretRedactor } from "../domain/secrets/secret_redactor.ts";
import {
  readConfigReferences,
  readExtensionConfig,
  readsVault,
} from "./extension_config.ts";

const vault = {
  get: (name: string, key: string) => Promise.resolve(`${name}-${key}-value`),
};

Deno.test("readExtensionConfig: reads references at any depth and gives what the schema delivers", async () => {
  const redactor = new SecretRedactor();
  const config = await withMockedEnv(
    { EVENT_USER: "from-the-env" },
    () =>
      readExtensionConfig({
        subject: "event source '@acme/kafka'",
        config: {
          user: "@env=EVENT_USER",
          tls: { keys: ["@vault=ops:broker"] },
        },
        schema: z.object({
          user: z.string(),
          tls: z.object({ keys: z.array(z.string()) }),
          retries: z.number().default(3),
        }),
        vault,
        redactor,
      }),
  );
  assertEquals(config, {
    user: "from-the-env",
    tls: { keys: ["ops-broker-value"] },
    retries: 3,
  });
  assertEquals(
    redactor.redact("from-the-env ops-broker-value").includes("value"),
    false,
  );
});

Deno.test("readExtensionConfig: a refusal names the extension and the field, not a secret", async () => {
  const error = await assertRejects(() =>
    readExtensionConfig({
      subject: "event source '@acme/kafka'",
      config: { port: "@vault=ops:broker" },
      schema: z.object({
        port: z.string().refine(() => false, {
          error: (issue) => `not a port: ${issue.input}`,
        }),
      }),
      vault,
      redactor: new SecretRedactor(),
    })
  );
  const message = (error as Error).message;
  assertStringIncludes(message, "event source '@acme/kafka'");
  assertStringIncludes(message, "port");
  assertEquals(message.includes("ops-broker-value"), false);
});

Deno.test("readConfigReferences: a missing reference is an error, and a literal is left alone", async () => {
  const read = (config: Record<string, unknown>) =>
    withMockedEnv({ EVENT_ABSENT: undefined }, () =>
      readConfigReferences({
        subject: "event source '@acme/kafka'",
        config,
        vault: undefined,
        redactor: new SecretRedactor(),
      }));
  assertEquals(await read({ at: "a@env=b", n: 1, none: null }), {
    at: "a@env=b",
    n: 1,
    none: null,
  });
  await assertRejects(() => read({ user: "@env=EVENT_ABSENT" }));
});

Deno.test("readsVault: true only when some value refers to a vault", () => {
  assertEquals(readsVault({ a: [{ b: "@vault=ops:key" }] }), true);
  assertEquals(
    readsVault({ a: "@env=X", b: null, c: "x @vault=ops:k" }),
    false,
  );
});

Deno.test("within: rejects once the time is over, naming the call", async () => {
  assertEquals(await within(Promise.resolve(1), 60_000, "create"), 1);
  const never = new Promise<never>(() => {});
  const error = await assertRejects(() => within(never, 1, "create"));
  assertEquals((error as Error).message, "create did not finish within 1ms");
});
