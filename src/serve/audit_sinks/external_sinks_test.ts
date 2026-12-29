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
import { assertEquals, assertRejects } from "@std/assert";
import { buildExternalAuditSinks } from "./external_sinks.ts";
import type { AuditSinkConfigEntry } from "../serve_config.ts";
import { createAuditEvent } from "../../domain/serve_audit/audit_event.ts";
import { withMockedFetch } from "@swamp-club/swamp-testing";

const webhook = (
  config: Record<string, unknown> = {},
): AuditSinkConfigEntry => ({
  type: "webhook",
  config: {
    type: "webhook",
    url: "https://siem.example/audit",
    filter: { tier: "all" },
    ...config,
  },
});

const syslog: AuditSinkConfigEntry = {
  type: "syslog",
  config: { type: "syslog", host: "127.0.0.1", port: 6514 },
};

const badUrl = webhook({ url: "not a url" });

function event() {
  return createAuditEvent({
    instanceId: "test",
    category: "admin",
    stage: "response",
    outcome: "success",
    action: "serve.reload",
    resourceKind: "serve",
    resourceName: "serve",
    principalKind: "user",
    principalId: "paul",
    initiatedBy: "paul",
    sourceIp: "127.0.0.1",
    requestId: crypto.randomUUID(),
  });
}

function options(vault?: Record<string, string>) {
  let opened = 0;
  return {
    opened: () => opened,
    signal: new AbortController().signal,
    extensions: {
      resolveType: () => Promise.resolve(false),
      trustedCollectives: () => [],
    },
    openVault: () => {
      opened++;
      return Promise.resolve(
        vault
          ? {
            get: (_vault: string, key: string) => Promise.resolve(vault[key]),
          }
          : undefined,
      );
    },
  };
}

Deno.test("buildExternalAuditSinks: builds webhook and syslog sinks in config order", async () => {
  const sinks = await buildExternalAuditSinks([syslog, webhook()], options());
  try {
    assertEquals(sinks.map((sink) => sink.name), [
      "syslog:127.0.0.1:6514",
      "webhook:siem.example",
    ]);
  } finally {
    for (const sink of sinks) await sink.close();
  }
});

Deno.test("buildExternalAuditSinks: opens the vault only when there are sinks", async () => {
  const opts = options();
  assertEquals(await buildExternalAuditSinks([], opts), []);
  assertEquals(opts.opened(), 0);
});

Deno.test("buildExternalAuditSinks: a webhook sends the secret its vault reference names", async () => {
  const opts = options({ token: "s3cret" });
  const { calls } = await withMockedFetch(
    () => new Response("ok"),
    async () => {
      const [sink] = await buildExternalAuditSinks(
        [webhook({ auth: { type: "bearer", token: "@vault=main:token" } })],
        opts,
      );
      await sink.write([event()]);
      await sink.close();
    },
  );
  assertEquals(opts.opened(), 1);
  assertEquals(calls.length, 1);
  assertEquals(
    new Headers(calls[0].headers).get("authorization"),
    "Bearer s3cret",
  );
});

// an unclosed webhook sink keeps its flush interval, which the sanitizer reports
Deno.test({
  name: "buildExternalAuditSinks: a failure closes the sinks already built",
  sanitizeOps: true,
  sanitizeResources: true,
  fn: async () => {
    await assertRejects(
      () => buildExternalAuditSinks([webhook(), badUrl], options()),
      TypeError,
    );
  },
});

Deno.test("buildExternalAuditSinks: skipFailed keeps the sinks that can be built", async () => {
  const sinks = await buildExternalAuditSinks([badUrl, syslog], {
    ...options(),
    skipFailed: true,
  });
  assertEquals(sinks.map((sink) => sink.name), ["syslog:127.0.0.1:6514"]);
  for (const sink of sinks) await sink.close();
});
