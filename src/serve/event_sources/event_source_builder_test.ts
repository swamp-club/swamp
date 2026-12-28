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
import { z } from "zod";
import type { EventSource } from "../../domain/event_sources/event_source.ts";
import {
  type EventSourceTypeInfo,
  eventSourceTypeRegistry,
} from "../../domain/event_sources/event_source_type_registry.ts";
import { WebhookEnvironmentError } from "../webhook.ts";
import {
  buildEventSource,
  type EventSourceBuilderDeps,
} from "./event_source_builder.ts";
import { sourceEntry } from "./event_source_test_helpers.ts";

const SOURCE: EventSource = { run: () => Promise.resolve() };

async function build(
  info: Partial<EventSourceTypeInfo> | undefined,
  options: {
    config?: Record<string, unknown>;
    deps?: Partial<EventSourceBuilderDeps>;
  } = {},
) {
  const type = `@acme/${crypto.randomUUID()}`;
  if (info !== undefined) {
    eventSourceTypeRegistry.register({
      type,
      name: "fake",
      description: "a fake",
      create: () => SOURCE,
      ...info,
    });
  }
  try {
    return await buildEventSource(
      sourceEntry({ type, config: options.config }),
      {
        resolveType: () => Promise.resolve(info !== undefined),
        trustedCollectives: () => ["acme"],
        openVault: () =>
          Promise.resolve({
            get: (_vault, key) =>
              key === "zq-key"
                ? Promise.resolve("zq-secret")
                : Promise.reject(new Error("no")),
            getVaultNames: () => ["prod"],
          }),
        ...options.deps,
      },
    );
  } finally {
    eventSourceTypeRegistry.invalidateType(type);
  }
}

Deno.test("buildEventSource: hands create its config as the schema delivers it, with references read", async () => {
  let given: unknown;
  const build1 = await build({
    configSchema: z.object({ topic: z.string().default("all"), auth: z.any() }),
    create: (config) => {
      given = config;
      return SOURCE;
    },
  }, { config: { auth: { password: "@vault=prod:zq-key" } } });
  assertEquals(build1.kind, "built");
  assertEquals(given, { topic: "all", auth: { password: "zq-secret" } });
});

Deno.test("buildEventSource: what only an operator can fix is told apart from what may pass", async () => {
  const cases: [Awaited<ReturnType<typeof build>>, string, string][] = [
    [await build(undefined), "operator", "not provided by any installed"],
    [
      await build({}, { deps: { trustedCollectives: () => [] } }),
      "operator",
      "does not trust",
    ],
    [
      await build({ configSchema: z.object({ topic: z.string() }) }),
      "operator",
      "Invalid config for event source",
    ],
    [
      await build({}, { config: { a: "@file=/nonexistent/zq" } }),
      "operator",
      "could not be read",
    ],
    [
      await build({ create: () => ({}) as EventSource }),
      "operator",
      "a run function",
    ],
    [
      await build({}, {
        config: { a: "@vault=prod:k" },
        deps: {
          openVault: () =>
            Promise.reject(new WebhookEnvironmentError("vault is away")),
        },
      }),
      "passing",
      "vault is away",
    ],
    [
      await build({}, { config: { a: "@vault=prod:k" } }),
      "passing",
      "could not be resolved",
    ],
    [
      await build({ create: () => Promise.reject(new Error("no broker")) }),
      "passing",
      "no broker",
    ],
    [
      await build({ create: () => new Promise(() => {}) }, {
        deps: { createTimeoutMs: 5 },
      }),
      "passing",
      "did not finish within",
    ],
    [
      await build({}, {
        deps: { resolveType: () => Promise.reject(new Error("offline")) },
      }),
      "passing",
      "offline",
    ],
  ];
  for (const [result, kind, message] of cases) {
    assertEquals(result.kind, kind, message);
    assert(result.kind !== "built");
    assert(result.message.includes(message), result.message);
  }
});

Deno.test("buildEventSource: a local type needs no trust, and a revoked collective is seen by a built source", async () => {
  const local = await build({ origin: { kind: "local" } }, {
    deps: { trustedCollectives: () => [] },
  });
  assertEquals(local.kind, "built");
  let trusted = ["acme"];
  const pulled = await build({ origin: { kind: "pulled" } }, {
    deps: { trustedCollectives: () => trusted },
  });
  assert(pulled.kind === "built");
  assertEquals(pulled.built.untrustedCollective(), undefined);
  trusted = [];
  assertEquals(pulled.built.untrustedCollective(), "acme");
});

Deno.test("buildEventSource: an extension's error is shown as one short line without the config's secrets", async () => {
  const result = await build({
    configSchema: z.object({
      typed: z.string().meta({ sensitive: true }),
      read: z.string(),
    }),
  }, { config: { typed: "zq-typed", read: "@vault=prod:zq-key" } });
  assert(result.kind === "built");
  const shown = result.built.shownError(
    new Error(`bad login zq-typed / zq-secret\u001b[31m\nzq second line`),
  );
  assert(!shown.includes("zq"), shown);
  assert(!shown.includes("\u001b"));
  assertEquals(
    result.built.shownError(new Error("x".repeat(1_000))).length,
    203,
  );
});
