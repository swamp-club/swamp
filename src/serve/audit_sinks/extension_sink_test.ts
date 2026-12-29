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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { z } from "zod";
import {
  type AuditEvent,
  createAuditEvent,
} from "../../domain/serve_audit/audit_event.ts";
import {
  type AuditSinkTypeInfo,
  auditSinkTypeRegistry,
} from "../../domain/serve_audit/audit_sink_type_registry.ts";
import type { AuditSinkWriter } from "../../domain/serve_audit/audit_sink_writer.ts";
import { UserError } from "../../domain/errors.ts";
import type { AuditSinkConfigEntry } from "../serve_config.ts";
import {
  buildExtensionAuditSink,
  type ExtensionSinkHost,
} from "./extension_sink.ts";

const SECRET = "s3cret-collector-token";
const never = () => new Promise<void>(() => {});

const vault = { get: () => Promise.resolve(SECRET) };

function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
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
    ...overrides,
  });
}

interface Setup {
  info?: Partial<AuditSinkTypeInfo>;
  entry?: Record<string, unknown>;
  host?: Partial<ExtensionSinkHost>;
}

async function withSink(
  writer: AuditSinkWriter,
  setup: Setup,
  fn: (
    build: () => ReturnType<typeof buildExtensionAuditSink>,
    type: string,
  ) => Promise<void>,
): Promise<void> {
  const type = `@acme/sink-${crypto.randomUUID()}` as const;
  auditSinkTypeRegistry.register({
    type,
    name: "Test",
    description: "Test sink",
    createSink: () => writer,
    origin: { kind: "local" },
    ...setup.info,
  });
  const entry: AuditSinkConfigEntry = {
    type,
    config: { type, filter: { tier: "all" }, ...setup.entry },
  };
  try {
    await fn(
      () =>
        buildExtensionAuditSink(entry, vault, {
          resolveType: () => Promise.resolve(true),
          trustedCollectives: () => [],
          callTimeoutMs: 20,
          ...setup.host,
        }),
      type,
    );
  } finally {
    auditSinkTypeRegistry.invalidateType(type);
  }
}

Deno.test("buildExtensionAuditSink: hands createSink the parsed config with nested references resolved", async () => {
  let received: unknown;
  await withSink({ write: () => {} }, {
    info: {
      configSchema: z.object({
        url: z.string(),
        batch: z.number().default(50),
        headers: z.array(z.object({ value: z.string() })),
      }),
      createSink: (config) => {
        received = config;
        return { write: () => {} };
      },
    },
    entry: {
      config: {
        url: "@vault=v:url",
        headers: [{ value: "@vault=v:h" }, { value: "plain" }],
      },
    },
  }, async (build, type) => {
    const sink = await build();
    assertEquals(sink.name, type);
    assertEquals(sink.durable, false);
    await sink.close();
  });
  assertEquals(received, {
    url: SECRET,
    batch: 50,
    headers: [{ value: SECRET }, { value: "plain" }],
  });
});

Deno.test("ExtensionAuditSink: a writer that says it is durable is still non-durable", async () => {
  const writer = { durable: true, name: "wal", write: () => {} };
  await withSink(writer, {}, async (build, type) => {
    const sink = await build();
    assertEquals([sink.name, sink.durable], [type, false]);
    await sink.close();
  });
});

Deno.test("ExtensionAuditSink.write: sends only matching events, and never an empty batch", async () => {
  const batches: string[][] = [];
  await withSink(
    {
      write: (events) => {
        batches.push(events.map((e) => e.outcome));
      },
    },
    { entry: { filter: { tier: "all", outcomes: ["denied"] } } },
    async (
      build,
    ) => {
      const sink = await build();
      await sink.write([event()]);
      await sink.write([event(), event({ outcome: "denied" })]);
      await sink.close();
    },
  );
  assertEquals(batches, [["denied"]]);
});

Deno.test("ExtensionAuditSink.write: a sink that changes an event changes only its own copy", async () => {
  const original = event();
  await withSink(
    {
      write: (events) => {
        (events[0] as { action: string }).action = "tampered";
      },
    },
    {},
    async (build) => {
      const sink = await build();
      await sink.write([original]);
      await sink.close();
    },
  );
  assertEquals(original.action, "serve.reload");
});

Deno.test("ExtensionAuditSink.write: a failure rejects without the resolved secret", async () => {
  await withSink(
    {
      write: () =>
        Promise.reject(new Error(`cannot reach https://x/${SECRET}`)),
    },
    { entry: { config: { url: "@vault=v:url" } } },
    async (build) => {
      const sink = await build();
      const error = await assertRejects(
        () => sink.write([event()]),
        Error,
        "cannot reach",
      );
      assert(!Deno.inspect(error).includes(SECRET));
      await sink.close();
    },
  );
});

Deno.test("ExtensionAuditSink: a hanging flush and close give up, and close aborts the signal", async () => {
  let signal: AbortSignal | undefined;
  await withSink({ write: () => {} }, {
    info: {
      createSink: (_config, context) => {
        signal = context.signal;
        return { write: () => {}, flush: never, close: never };
      },
    },
  }, async (build) => {
    const sink = await build();
    await assertRejects(() => sink.flush(), Error, "flush did not finish");
    await assertRejects(() => sink.flush(), Error, "still running");
    assertEquals(signal?.aborted, false);
    await assertRejects(() => sink.close(), Error, "close did not finish");
    assertEquals(signal?.aborted, true);
  });
});

Deno.test("ExtensionAuditSink: closes once and drops later writes", async () => {
  const calls: string[] = [];
  await withSink(
    {
      write: () => {
        calls.push("write");
      },
      close: () => {
        calls.push("close");
      },
    },
    {},
    async (build) => {
      const sink = await build();
      await sink.close();
      await sink.close();
      await sink.write([event()]);
      await sink.flush();
    },
  );
  assertEquals(calls, ["close"]);
});

Deno.test("ExtensionAuditSink.write: closes a pulled sink once its collective is no longer trusted", async () => {
  const calls: string[] = [];
  let trusted: string[] = ["acme"];
  await withSink(
    {
      write: () => {
        calls.push("write");
      },
      close: () => {
        calls.push("close");
      },
    },
    {
      info: { origin: { kind: "pulled", extensionName: "@acme/sinks" } },
      host: { trustedCollectives: () => trusted },
    },
    async (build) => {
      const sink = await build();
      await sink.write([event()]);
      trusted = [];
      await sink.write([event()]);
      await sink.write([event()]);
    },
  );
  assertEquals(calls, ["write", "close"]);
});

Deno.test("buildExtensionAuditSink: refuses a pulled type from an untrusted collective before running its code", async () => {
  let created = false;
  await withSink({ write: () => {} }, {
    info: {
      origin: { kind: "pulled", extensionName: "@acme/sinks" },
      createSink: () => {
        created = true;
        return { write: () => {} };
      },
    },
  }, async (build) => {
    await assertRejects(build, UserError, "swamp extension trust add acme");
  });
  assertEquals(created, false);
});

Deno.test("buildExtensionAuditSink: an unknown type points at extension search", async () => {
  await withSink({ write: () => {} }, {
    host: { resolveType: () => Promise.resolve(false) },
  }, async (build) => {
    await assertRejects(build, UserError, "swamp extension search");
  });
});

const refusals: [string, z.ZodTypeAny][] = [
  [
    "a dynamic message",
    z.object({
      url: z.string().refine(() => false, {
        error: (issue) => `bad ${issue.input}`,
      }),
    }),
  ],
  [
    "a sensitive field",
    z.object({
      url: z.string().meta({ sensitive: true }).refine(() => false, {
        error: (issue) => `bad ${issue.input}`,
      }),
    }),
  ],
  [
    "a scalar schema",
    z.any().transform((value, ctx) => {
      ctx.addIssue({ code: "custom", message: JSON.stringify(value) });
      return z.NEVER;
    }),
  ],
  [
    "a schema that throws",
    z.any().transform((value) => {
      throw new Error(JSON.stringify(value));
    }),
  ],
];
for (const [label, configSchema] of refusals) {
  Deno.test(`buildExtensionAuditSink: a config refused by ${label} never prints the secret`, async () => {
    await withSink({ write: () => {} }, {
      info: { configSchema },
      entry: { config: { url: "@vault=v:url" } },
    }, async (build) => {
      const error = await assertRejects(
        build,
        UserError,
        "Invalid config for audit sink",
      );
      assert(!Deno.inspect(error).includes(SECRET), error.message);
    });
  });
}

Deno.test("buildExtensionAuditSink: a literal value in a sensitive field is masked when the schema refuses it", async () => {
  const literal = "written-in-serve-yaml";
  await withSink({ write: () => {} }, {
    info: {
      configSchema: z.object({
        token: z.string().meta({ sensitive: true }).refine(() => false, {
          error: (issue) => `bad ${issue.input}`,
        }),
      }),
    },
    entry: { config: { token: literal } },
  }, async (build) => {
    const error = await assertRejects(build, UserError, "token");
    assert(!error.message.includes(literal), error.message);
  });
});

const LITERAL = "written-in-serve-yaml";
const sensitive = z.string().meta({ sensitive: true });
const literals: [string, z.ZodTypeAny, Record<string, unknown>, string][] = [
  ["a field", z.object({ token: sensitive }), { token: LITERAL }, LITERAL],
  [
    "a nested array",
    z.object({ auth: z.object({ tokens: z.array(sensitive) }) }),
    { auth: { tokens: ["other", LITERAL] } },
    LITERAL,
  ],
  [
    "a field its schema rewrites, as written",
    z.object({ token: sensitive.transform((t) => `Bearer:${btoa(t)}`) }),
    { token: LITERAL },
    LITERAL,
  ],
  [
    "a field its schema rewrites, as delivered",
    z.object({ token: sensitive.transform((t) => btoa(t)) }),
    { token: LITERAL },
    btoa(LITERAL),
  ],
  [
    "a config its schema turns into one string",
    z.object({ token: sensitive }).transform(({ token }) => btoa(token)),
    { token: LITERAL },
    btoa(LITERAL),
  ],
];
for (const [label, configSchema, config, secret] of literals) {
  Deno.test(`ExtensionAuditSink: a literal in ${label} never reaches an error when marked sensitive`, async () => {
    const fail = () => Promise.reject(new Error(`cannot send ${secret}`));
    await withSink({ write: fail, flush: fail, close: fail }, {
      info: { configSchema },
      entry: { config },
    }, async (build) => {
      const sink = await build();
      for (
        const call of [
          () => sink.write([event()]),
          () => sink.flush(),
          () => sink.close(),
        ]
      ) {
        const error = await assertRejects(call, Error, "cannot send");
        assert(!Deno.inspect(error).includes(secret), error.message);
      }
    });
    await withSink({ write: () => {} }, {
      info: {
        configSchema,
        createSink: () => {
          throw new Error(`cannot start with ${secret}`);
        },
      },
      entry: { config },
    }, async (build) => {
      const error = await assertRejects(build, UserError, "cannot start");
      assert(!error.message.includes(secret), error.message);
    });
  });
}

Deno.test("buildExtensionAuditSink: a schema that throws never prints a literal in a sensitive field", async () => {
  await withSink({ write: () => {} }, {
    info: {
      configSchema: z.object({
        token: sensitive.transform((t) => {
          throw new Error(`cannot decode ${btoa(t)} from ${t}`);
        }),
      }),
    },
    entry: { config: { token: LITERAL } },
  }, async (build) => {
    const error = await assertRejects(build, UserError, "Invalid config");
    assert(!error.message.includes(LITERAL), error.message);
    assert(!error.message.includes(btoa(LITERAL)), error.message);
  });
});

Deno.test("ExtensionAuditSink.write: a literal in a field not marked sensitive stays readable in the error", async () => {
  await withSink(
    { write: () => Promise.reject(new Error("no topic audit-events")) },
    {
      info: { configSchema: z.object({ topic: z.string(), token: sensitive }) },
      entry: { config: { topic: "audit-events", token: LITERAL } },
    },
    async (build) => {
      const sink = await build();
      await assertRejects(
        () => sink.write([event()]),
        Error,
        "no topic audit-events",
      );
      await sink.close();
    },
  );
});

Deno.test("buildExtensionAuditSink: createSink that throws, hangs or returns no write is refused", async () => {
  const cases: [AuditSinkTypeInfo["createSink"], string][] = [
    [() => {
      throw new Error(`no route to ${SECRET}`);
    }, "no route to"],
    [never as unknown as AuditSinkTypeInfo["createSink"], "did not finish"],
    [
      (() => ({})) as unknown as AuditSinkTypeInfo["createSink"],
      "write function",
    ],
  ];
  for (const [createSink, expected] of cases) {
    await withSink({ write: () => {} }, {
      info: { createSink },
      entry: { config: { url: "@vault=v:url" } },
    }, async (build) => {
      const error = await assertRejects(
        build,
        UserError,
        "could not be created",
      );
      assertStringIncludes(error.message, expected);
      assert(!error.message.includes(SECRET));
    });
  }
});

Deno.test("buildExtensionAuditSink: a sink that starts after its timeout is closed", async () => {
  const start = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  await withSink({ write: () => {} }, {
    info: {
      createSink: async () => {
        await start.promise;
        return { write: () => {}, close: () => closed.resolve() };
      },
    },
  }, async (build) => {
    await assertRejects(build, UserError, "did not finish");
    start.resolve();
    await closed.promise;
  });
});
