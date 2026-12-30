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
import { sourceEntry, stopSourceError } from "./event_source_test_helpers.ts";
import { channelPair } from "../../domain/remote/channel_pair_test_helpers.ts";
import { WorkerMethod } from "../../domain/remote/protocol.ts";
import { BundleRegistry } from "../bundle_registry.ts";
import { type SourceRunRequest, SourceRuns } from "../source_runs.ts";
import type { EventSourcePlacement } from "./worker_event_source.ts";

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
      await build({
        create: () => Promise.reject(stopSourceError("no zq-secret here")),
      }, { config: { a: "@vault=prod:zq-key" } }),
      "operator",
      "could not be created: no *** here",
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

function placed(bundles = new BundleRegistry()) {
  const opened: SourceRunRequest[] = [];
  const { serve, worker } = channelPair();
  worker.register(
    WorkerMethod.runSource,
    () => Promise.resolve({ status: "returned" }),
  );
  const runs = new SourceRuns();
  const open = runs.open.bind(runs);
  runs.open = (request) => {
    opened.push(request);
    return open(request);
  };
  const placement: EventSourcePlacement = {
    worker: "w-1",
    channel: () => serve,
    runs,
    bundles,
    unconfirmed: () => {},
    started: () => () => {},
  };
  return { opened, bundles, deps: { placement } };
}

Deno.test("buildEventSource: a placed source ships its bundle and unparsed config, and create never runs in serve", async () => {
  const { opened, bundles, deps } = placed();
  const create = () => {
    throw new Error("created in serve");
  };
  const result = await build({
    configSchema: z.object({
      retries: z.string().transform(Number),
      password: z.string(),
      limit: z.null(),
    }),
    create,
    bundleSourceFactory: () => Promise.resolve("export {}"),
  }, {
    config: { retries: "3", password: "@vault=prod:zq-key", limit: NaN },
    deps,
  });
  assert(result.kind === "built", JSON.stringify(result));
  assertEquals(result.built.code, create);
  await result.built.source.run({
    emit: () => Promise.resolve(),
    signal: new AbortController().signal,
  });
  assertEquals(opened[0].config, {
    config: {
      retries: "3",
      password: "zq-secret",
      limit: null,
    },
    secrets: ["zq-secret"],
  });
  assertEquals(bundles.get(opened[0].bundleFingerprint)?.js, "export {}");
  assertEquals(
    result.built.shownError(new Error("no login with zq-secret\nmore")),
    "no login with ***",
  );
});

Deno.test("buildEventSource: a placed source's bad config or missing bundle needs an operator, and a failed bundling may pass", async () => {
  const { opened, deps } = placed();
  const bundleSourceFactory = () => Promise.resolve("export {}");
  const invalid = await build({
    configSchema: z.object({ topic: z.string() }),
    bundleSourceFactory,
  }, { deps });
  assertEquals(invalid.kind, "operator");
  assertEquals((await build({}, { deps })).kind, "operator");
  const failed = await build({
    bundleSourceFactory: () => Promise.reject(new Error("no deno")),
  }, { deps });
  assertEquals(failed.kind, "passing");
  assertEquals(opened, []);
});
