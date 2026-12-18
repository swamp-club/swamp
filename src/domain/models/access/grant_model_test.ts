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
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { initializeLogging } from "../../../infrastructure/logging/logger.ts";
import {
  checkGrantCreateInputs,
  type Grant,
  GRANT_MODEL_TYPE,
  grantModel,
} from "./grant_model.ts";
import { createInMemoryAccessContext } from "./access_test_helpers.ts";
import { GrantSourceSchema } from "../../access/grant_source.ts";

function createTestContext(instanceName = "test-grant") {
  return createInMemoryAccessContext(GRANT_MODEL_TYPE, instanceName);
}

const VALID_CREATE_ARGS = {
  subject: "user:adam",
  effect: "allow" as const,
  actions: ["read" as const, "run" as const],
  resourceKind: "workflow",
  resourcePattern: "@acme/*",
  source: "method",
  createdBy: "user:admin",
};

const MODEL_CREATE_ARGS = {
  ...VALID_CREATE_ARGS,
  resourceKind: "model",
  resourcePattern: "@acme/*",
};

Deno.test("create: creates a new grant", async () => {
  const { context, store } = createTestContext();
  const result = await grantModel.methods.create.execute(
    VALID_CREATE_ARGS,
    context,
  );
  assertEquals(result.dataHandles?.length, 1);
  const grant = store.get("grant-main") as unknown as Grant;
  assertEquals(grant.subject, { kind: "user", name: "adam" });
  assertEquals(grant.effect, "allow");
  assertEquals(grant.actions, ["read", "run"]);
  assertEquals(grant.resource, { kind: "workflow", pattern: "@acme/*" });
  assertEquals(grant.state, "active");
  assertEquals(grant.source, "method");
  assertEquals(grant.createdBy, { kind: "user", id: "local" });
});

Deno.test("create: the run initiator wins over creator inputs and tags", async () => {
  const { context, store } = createTestContext();
  await grantModel.methods.create.execute(VALID_CREATE_ARGS, {
    ...context,
    initiatedBy: "user:caller",
    tagOverrides: { initiatedBy: "user:other" },
  });
  const grant = store.get("grant-main") as unknown as Grant;
  assertEquals(grant.createdBy, { kind: "user", id: "caller" });
});

Deno.test("create: rejects duplicate grant", async () => {
  const { context } = createTestContext();
  await grantModel.methods.create.execute(VALID_CREATE_ARGS, context);
  await assertRejects(
    () => grantModel.methods.create.execute(VALID_CREATE_ARGS, context),
    Error,
    "already exists",
  );
});

Deno.test("create: stores valid condition as string", async () => {
  const { context, store } = createTestContext();
  await grantModel.methods.create.execute(
    {
      ...VALID_CREATE_ARGS,
      condition: 'tags.env == "staging"',
    },
    context,
  );
  const grant = store.get("grant-main") as unknown as Grant;
  assertEquals(grant.condition, 'tags.env == "staging"');
});

Deno.test("create: rejects invalid condition syntax", async () => {
  const { context } = createTestContext();
  await assertRejects(
    () =>
      grantModel.methods.create.execute(
        { ...VALID_CREATE_ARGS, condition: "name ==" },
        context,
      ),
    Error,
    "Invalid grant condition",
  );
});

Deno.test("create: rejects condition with unknown field", async () => {
  const { context } = createTestContext();
  await assertRejects(
    () =>
      grantModel.methods.create.execute(
        { ...VALID_CREATE_ARGS, condition: 'unknown_field == "value"' },
        context,
      ),
    Error,
    "Invalid grant condition",
  );
});

Deno.test("create: rejects condition exceeding length limit", async () => {
  const { context } = createTestContext();
  await assertRejects(
    () =>
      grantModel.methods.create.execute(
        { ...VALID_CREATE_ARGS, condition: "a".repeat(1025) },
        context,
      ),
    Error,
    "maximum length",
  );
});

Deno.test("create: refuses a source serve writes itself", async () => {
  for (
    const source of ["extension:my-ext", "config", "file:grants-file"]
  ) {
    const { context, store } = createTestContext();
    await assertRejects(
      () =>
        grantModel.methods.create.execute(
          { ...VALID_CREATE_ARGS, source },
          context,
        ),
      Error,
      `source ${source} is written only by serve`,
    );
    assertEquals(store.has("grant-main"), false, source);
  }
});

Deno.test("create: accepts idp-group subject", async () => {
  const { context, store } = createTestContext();
  await grantModel.methods.create.execute(
    { ...VALID_CREATE_ARGS, subject: "idp-group:platform-eng" },
    context,
  );
  const grant = store.get("grant-main") as unknown as Grant;
  assertEquals(grant.subject, { kind: "idp-group", name: "platform-eng" });
});

Deno.test("revoke: transitions active to revoked", async () => {
  const { context, store } = createTestContext();
  await grantModel.methods.create.execute(VALID_CREATE_ARGS, context);
  const result = await grantModel.methods.revoke.execute({}, context);
  assertEquals(result.dataHandles?.length, 1);
  const grant = store.get("grant-main") as unknown as Grant;
  assertEquals(grant.state, "revoked");
});

Deno.test("revoke: is idempotent on already-revoked grant", async () => {
  const { context } = createTestContext();
  await grantModel.methods.create.execute(VALID_CREATE_ARGS, context);
  await grantModel.methods.revoke.execute({}, context);
  const result = await grantModel.methods.revoke.execute({}, context);
  assertEquals(result.dataHandles?.length, 0);
});

Deno.test("revoke: rejects when grant does not exist", async () => {
  const { context } = createTestContext();
  await assertRejects(
    () => grantModel.methods.revoke.execute({}, context),
    Error,
    "does not exist",
  );
});

Deno.test("revoke: preserves all fields except state", async () => {
  const { context, store } = createTestContext();
  await grantModel.methods.create.execute(VALID_CREATE_ARGS, context);
  const beforeRevoke = structuredClone(
    store.get("grant-main") as unknown as Grant,
  );
  await grantModel.methods.revoke.execute({}, context);
  const afterRevoke = store.get("grant-main") as unknown as Grant;
  assertEquals(afterRevoke.id, beforeRevoke.id);
  assertEquals(afterRevoke.subject, beforeRevoke.subject);
  assertEquals(afterRevoke.source, beforeRevoke.source);
  assertEquals(afterRevoke.createdBy, beforeRevoke.createdBy);
  assertEquals(afterRevoke.createdAt, beforeRevoke.createdAt);
  assertEquals(afterRevoke.state, "revoked");
});

Deno.test("create: schema rejects invalid source value", () => {
  const result = GrantSourceSchema.safeParse("invalid");
  assertEquals(result.success, false);
});

Deno.test("create: schema accepts valid source values", () => {
  for (
    const source of [
      "method",
      "config",
      "file:test.yaml",
      "extension:my-ext",
    ]
  ) {
    const result = GrantSourceSchema.safeParse(source);
    assertEquals(result.success, true, `Expected "${source}" to be valid`);
  }
});

Deno.test("create: source field is set at creation and persisted", async () => {
  const { context, store } = createTestContext();
  await grantModel.methods.create.execute(VALID_CREATE_ARGS, context);
  const grant = store.get("grant-main") as unknown as Grant;
  assertEquals(grant.source, "method");

  await grantModel.methods.revoke.execute({}, context);
  const revoked = store.get("grant-main") as unknown as Grant;
  assertEquals(revoked.source, "method");
});

Deno.test("create: stores methods field when provided", async () => {
  const { context, store } = createTestContext();
  await grantModel.methods.create.execute(
    { ...MODEL_CREATE_ARGS, methods: ["read", "list"] },
    context,
  );
  const grant = store.get("grant-main") as unknown as Grant;
  assertEquals(grant.methods, ["read", "list"]);
});

Deno.test("create: methods field is undefined when omitted", async () => {
  const { context, store } = createTestContext();
  await grantModel.methods.create.execute(VALID_CREATE_ARGS, context);
  const grant = store.get("grant-main") as unknown as Grant;
  assertEquals(grant.methods, undefined);
});

Deno.test("revoke: preserves methods field", async () => {
  const { context, store } = createTestContext();
  await grantModel.methods.create.execute(
    { ...MODEL_CREATE_ARGS, methods: ["read"] },
    context,
  );
  await grantModel.methods.revoke.execute({}, context);
  const revoked = store.get("grant-main") as unknown as Grant;
  assertEquals(revoked.methods, ["read"]);
  assertEquals(revoked.state, "revoked");
});

Deno.test("create: refuses methods on a workflow or data grant", async () => {
  for (const resourceKind of ["workflow", "data"]) {
    const { context, store } = createTestContext();
    await assertRejects(
      () =>
        grantModel.methods.create.execute(
          { ...VALID_CREATE_ARGS, resourceKind, methods: ["run"] },
          context,
        ),
      Error,
      "Invalid grant methods",
    );
    assertEquals(store.get("grant-main"), undefined, resourceKind);
  }
});

Deno.test("create: refuses a vault grant method that is not a vault verb, and stores vault verbs", async () => {
  const vault = {
    ...VALID_CREATE_ARGS,
    actions: ["read" as const, "write" as const],
    resourceKind: "vault",
    resourcePattern: "prod",
  };
  const refused = createTestContext();
  await assertRejects(
    () =>
      grantModel.methods.create.execute(
        { ...vault, methods: ["put", "read"] },
        refused.context,
      ),
    Error,
    "'read' is not a vault verb",
  );
  const { context, store } = createTestContext();
  await grantModel.methods.create.execute(
    { ...vault, methods: ["put", "get"] },
    context,
  );
  assertEquals((store.get("grant-main") as unknown as Grant).methods, [
    "put",
    "get",
  ]);
});

async function capturingWarnings(fn: () => Promise<void>): Promise<string[]> {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      { category: ["test"], lowestLevel: "warning", sinks: ["capture"] },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    await fn();
  } finally {
    await reset();
    await initializeLogging({});
  }
  return records.map((record) => record.message.map(String).join(""));
}

for (
  const condition of [
    'modelType == "AWS::EC2::VPC"',
    'modelType != "@Exp/Probe"',
    'modelType in ["Acme.Tools.X"]',
    'modelType.startsWith("AWS::")',
  ]
) {
  Deno.test(`create: refuses a modelType literal spelled ${condition}`, async () => {
    const { context, store } = createTestContext();
    await assertRejects(
      () =>
        grantModel.methods.create.execute(
          {
            ...VALID_CREATE_ARGS,
            resourceKind: "model",
            resourcePattern: "*",
            condition,
          },
          context,
        ),
      Error,
      "matches no type as written",
    );
    assertEquals(store.has("grant-main"), false);
  });
}

Deno.test("create: accepts a bare modelType literal (built-in types are bare)", async () => {
  const { context, store } = createTestContext();
  await grantModel.methods.create.execute(
    {
      ...VALID_CREATE_ARGS,
      effect: "deny",
      resourceKind: "model",
      resourcePattern: "*",
      condition: 'modelType == "exp/probe"',
    },
    context,
  );
  assertEquals(store.has("grant-main"), true);
});

Deno.test("create: refuses an access name literal spelling a control-plane type with @", async () => {
  const { context } = createTestContext();
  await assertRejects(
    () =>
      grantModel.methods.create.execute(
        {
          ...VALID_CREATE_ARGS,
          actions: ["admin"],
          resourceKind: "access",
          resourcePattern: "*",
          condition: 'name == "@swamp/grant"',
        },
        context,
      ),
    Error,
    "swamp/grant",
  );
});

for (
  const [effect, pattern, canonical] of [
    ["allow", "@Acme/*", "model:@acme/*"],
    ["deny", "AWS::EC2::*", "model:aws/ec2/*"],
  ] as const
) {
  Deno.test(`create: stores a ${effect} on model:${pattern} and warns with ${canonical}`, async () => {
    const { context, store } = createTestContext();
    const warnings = await capturingWarnings(async () => {
      await grantModel.methods.create.execute(
        {
          ...VALID_CREATE_ARGS,
          effect,
          resourceKind: "model",
          resourcePattern: pattern,
        },
        context,
      );
    });
    const grant = store.get("grant-main") as unknown as Grant;
    assertEquals(grant.resource, { kind: "model", pattern });
    assertEquals(warnings.length, 1);
    assertEquals(warnings[0].includes(canonical), true);
  });
}

Deno.test("create: does not warn for a canonical selector", async () => {
  const { context } = createTestContext();
  const warnings = await capturingWarnings(async () => {
    await grantModel.methods.create.execute(
      {
        ...VALID_CREATE_ARGS,
        resourceKind: "model",
        resourcePattern: "@acme/*",
      },
      context,
    );
  });
  assertEquals(warnings, []);
});

Deno.test("create: lists each refused condition literal on its own line", async () => {
  const { context } = createTestContext();
  const error = await assertRejects(
    () =>
      grantModel.methods.create.execute(
        {
          ...VALID_CREATE_ARGS,
          resourceKind: "model",
          resourcePattern: "*",
          condition: 'modelType == "AWS::EC2::VPC" || modelType == "Acme.X"',
        },
        context,
      ),
    Error,
  );
  assertEquals(
    error.message.split("\n").filter((line) => line.startsWith("  - "))
      .length,
    2,
  );
});

for (
  const [label, refused, expected] of [
    [
      "a subject with no kind",
      { subject: "adam" },
      'Invalid subject "adam": expected',
    ],
    [
      "a CEL syntax error",
      { condition: "tags.env ==" },
      "Invalid grant condition: CEL syntax error",
    ],
    [
      "an unknown CEL variable",
      { condition: 'bogusvar == "x"' },
      "Invalid grant condition: CEL type error: Unknown variable: bogusvar",
    ],
    [
      "a modelType literal not spelled as stored",
      {
        resourceKind: "model",
        resourcePattern: "*",
        condition: 'modelType == "ACME::Deploy"',
      },
      "Invalid grant condition:\n  - modelType is compared with 'ACME::Deploy'",
    ],
  ] as const
) {
  Deno.test(`checkGrantCreateInputs: refuses ${label} with the message create refuses it with`, async () => {
    const args = { ...VALID_CREATE_ARGS, ...refused };
    const checked = assertThrows(() => checkGrantCreateInputs(args), Error);
    const { context, store } = createTestContext();
    const created = await assertRejects(
      () => grantModel.methods.create.execute(args, context),
      Error,
    );
    assertStringIncludes(checked.message, expected);
    assertEquals(checked.message, created.message);
    assertEquals(store.has("grant-main"), false);
  });
}

Deno.test("checkGrantCreateInputs: returns the parsed inputs and selector warnings without throwing", () => {
  const checked = checkGrantCreateInputs({
    ...VALID_CREATE_ARGS,
    resourceKind: "model",
    resourcePattern: "@Acme/*",
    condition: 'tags.env == "prod"',
  });
  assertEquals(checked.subject, { kind: "user", name: "adam" });
  assertEquals(checked.resource, { kind: "model", pattern: "@Acme/*" });
  assertEquals(checked.warnings.length, 1);
  assertEquals(checked.warnings[0].message.includes("model:@acme/*"), true);
});

Deno.test("checkGrantCreateInputs: refuses the run on any action but approve, and returns condition warnings", () => {
  const self = {
    ...VALID_CREATE_ARGS,
    effect: "deny" as const,
    condition: "principal.sub == run.initiator.sub",
  };
  assertThrows(
    () => checkGrantCreateInputs({ ...self, actions: ["run"] }),
    Error,
    "names run",
  );
  for (
    const condition of [
      "!run.initiator.sub",
      'run.serveDriven == "false"',
      "run.initiator.sub > 1",
      'principal.sub == "x" && !run.initiator.sub',
    ]
  ) {
    for (const effect of ["allow", "deny"] as const) {
      assertThrows(
        () =>
          checkGrantCreateInputs({
            ...self,
            effect,
            actions: ["approve"],
            condition,
          }),
        Error,
        "Invalid grant condition: Condition",
      );
    }
  }
  for (
    const condition of ["principal.sub > 1", "tags.env > 1", "!name == true"]
  ) {
    assertThrows(
      () =>
        checkGrantCreateInputs({
          ...VALID_CREATE_ARGS,
          effect: "deny",
          condition,
        }),
      Error,
      "Invalid grant condition",
    );
  }
  assertStringIncludes(
    checkGrantCreateInputs({
      ...VALID_CREATE_ARGS,
      effect: "deny",
      condition: 'tags.env == "prod"',
    }).warnings[0].message,
    "without checking the tag exists",
  );
  assertEquals(
    checkGrantCreateInputs({ ...self, actions: ["approve"] }).warnings,
    [],
  );
  const warned = checkGrantCreateInputs({
    ...VALID_CREATE_ARGS,
    condition: 'client != "direct:cli"',
  });
  assertStringIncludes(warned.warnings[0].message, "not a security boundary");
});

function storedGrant(source: string): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "user", name: "p" },
    effect: "deny",
    actions: ["run"],
    resource: { kind: "workflow", pattern: "*" },
    state: "active",
    source,
    createdBy: { kind: "user", id: "system" },
    createdAt: "2026-01-01T00:00:00Z",
  };
}

Deno.test("revoke: refuses a grant from a grants file, --admins or an extension, naming where to change it", async () => {
  for (
    const [source, home] of [
      ["file:grants-dir/deny-p.yaml", "grants file grants-dir/deny-p.yaml"],
      ["config", "serve's --admins"],
      ["extension:acme", "extension acme"],
    ]
  ) {
    const { context, store } = createTestContext();
    const grant = storedGrant(source);
    store.set("grant-main", grant as unknown as Record<string, unknown>);
    await assertRejects(
      () => grantModel.methods.revoke.execute({}, context),
      Error,
      `Grant ${grant.id} cannot be revoked: it comes from ${home}; change it there`,
    );
    assertEquals(
      (store.get("grant-main") as unknown as Grant).state,
      "active",
      source,
    );
  }
});
