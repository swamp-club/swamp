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
import { assertStringIncludes } from "@std/assert";
import {
  type AccessCanIResult,
  type CanIDecision,
  createAccessCanIRenderer,
} from "./access_can_i.ts";

function makeDecision(
  overrides: Partial<CanIDecision> = {},
): CanIDecision {
  return {
    action: "run",
    resource: "workflow:@acme/deploy",
    effect: "allow",
    grantId: "7f3a1234-5678-abcd-ef01-234567890abc",
    via: "idp-group:platform-eng",
    ...overrides,
  };
}

function captureRender(
  mode: "log" | "json",
  result: AccessCanIResult,
): string[] {
  const renderer = createAccessCanIRenderer(mode);
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    renderer.render(result);
  } finally {
    console.log = origLog;
  }
  return output;
}

Deno.test("createAccessCanIRenderer: returns renderer for log mode", () => {
  const renderer = createAccessCanIRenderer("log");
  assertEquals(typeof renderer.render, "function");
});

Deno.test("createAccessCanIRenderer: returns renderer for json mode", () => {
  const renderer = createAccessCanIRenderer("json");
  assertEquals(typeof renderer.render, "function");
});

Deno.test("accessCanIRenderer log: specific check shows ALLOW with grant provenance", () => {
  const output = captureRender("log", {
    principal: "user:adam",
    decisions: [makeDecision()],
    query: { action: "run", resource: "workflow:@acme/deploy" },
  });
  assertStringIncludes(output[0], "ALLOW");
  assertStringIncludes(output[0], "7f3a1234");
  assertStringIncludes(output[0], "run");
  assertStringIncludes(output[0], "workflow:@acme/deploy");
});

Deno.test("accessCanIRenderer log: specific check shows DENY with action and resource on implicit deny", () => {
  const output = captureRender("log", {
    principal: "user:adam",
    decisions: [],
    query: { action: "admin", resource: "access:*" },
  });
  assertStringIncludes(output[0], "DENY");
  assertStringIncludes(output[0], "admin");
  assertStringIncludes(output[0], "access:*");
  assertStringIncludes(output[0], "user:adam");
});

Deno.test("accessCanIRenderer log: specific check lists all grants when multiple match", () => {
  const output = captureRender("log", {
    principal: "user:adam",
    decisions: [
      makeDecision(),
      makeDecision({
        grantId: "abc12345-0000-0000-0000-000000000000",
        via: "group:admins",
        effect: "deny",
      }),
    ],
    query: { action: "run", resource: "workflow:@acme/deploy" },
  });
  assertStringIncludes(output[0], "ALLOW");
  assertStringIncludes(output[2], "All matching grants:");
  assertStringIncludes(output[3], "ALLOW");
  assertStringIncludes(output[3], "7f3a1234");
  assertStringIncludes(output[4], "DENY");
  assertStringIncludes(output[4], "abc12345");
});

Deno.test("accessCanIRenderer log: enumeration shows no grants message", () => {
  const output = captureRender("log", {
    principal: "user:adam",
    decisions: [],
  });
  assertStringIncludes(output[0], "No matching grants");
  assertStringIncludes(output[0], "user:adam");
});

Deno.test("accessCanIRenderer log: enumeration shows permissions header and decision rows", () => {
  const output = captureRender("log", {
    principal: "user:adam",
    decisions: [
      makeDecision(),
      makeDecision({
        action: "read",
        resource: "data:@acme/dev-*",
        via: "group:development",
      }),
    ],
  });
  assertStringIncludes(output[0], "Permissions for user:adam:");
  assertStringIncludes(output[1], "workflow:@acme/deploy");
  assertStringIncludes(output[1], "run");
  assertStringIncludes(output[1], "✓");
  assertStringIncludes(output[2], "data:@acme/dev-*");
  assertStringIncludes(output[2], "read");
});

Deno.test("accessCanIRenderer log: enumeration shows condition text", () => {
  const output = captureRender("log", {
    principal: "user:adam",
    decisions: [
      makeDecision({ condition: "resource.tags.env == 'staging'" }),
    ],
  });
  assertStringIncludes(output[1], "[when: resource.tags.env == 'staging']");
});

Deno.test("accessCanIRenderer log: enumeration shows deny marker for deny effect", () => {
  const output = captureRender("log", {
    principal: "user:adam",
    decisions: [
      makeDecision({ effect: "deny" }),
    ],
  });
  assertStringIncludes(output[1], "✗");
});

Deno.test("accessCanIRenderer json: specific check includes top-level effect", () => {
  const output = captureRender("json", {
    principal: "user:adam",
    decisions: [makeDecision()],
    query: { action: "run", resource: "workflow:@acme/deploy" },
  });
  const parsed = JSON.parse(output.join(""));
  assertEquals(parsed.effect, "allow");
  assertEquals(parsed.action, "run");
  assertEquals(parsed.resource, "workflow:@acme/deploy");
  assertEquals(parsed.principal, "user:adam");
  assertEquals(parsed.decisions.length, 1);
});

Deno.test("accessCanIRenderer json: specific check implicit deny sets effect to deny", () => {
  const output = captureRender("json", {
    principal: "user:adam",
    decisions: [],
    query: { action: "admin", resource: "access:*" },
  });
  const parsed = JSON.parse(output.join(""));
  assertEquals(parsed.effect, "deny");
  assertEquals(parsed.action, "admin");
  assertEquals(parsed.resource, "access:*");
});

Deno.test("accessCanIRenderer json: enumeration outputs principal and decisions", () => {
  const output = captureRender("json", {
    principal: "user:adam",
    decisions: [makeDecision(), makeDecision({ action: "read" })],
  });
  const parsed = JSON.parse(output.join(""));
  assertEquals(parsed.principal, "user:adam");
  assertEquals(parsed.decisions.length, 2);
  assertEquals(parsed.effect, undefined);
});

Deno.test("accessCanIRenderer log: specific check shows DENY when deny decision comes first", () => {
  const output = captureRender("log", {
    principal: "user:adam",
    decisions: [
      makeDecision({ effect: "deny", via: "user:adam" }),
      makeDecision({ effect: "allow" }),
    ],
    query: { action: "run", resource: "workflow:@acme/deploy" },
  });
  assertStringIncludes(output[0], "DENY");
});

Deno.test("accessCanIRenderer json: specific check verdict is deny when deny decision comes first", () => {
  const output = captureRender("json", {
    principal: "user:adam",
    decisions: [
      makeDecision({ effect: "deny", via: "user:adam" }),
      makeDecision({ effect: "allow" }),
    ],
    query: { action: "run", resource: "workflow:@acme/deploy" },
  });
  const parsed = JSON.parse(output.join(""));
  assertEquals(parsed.effect, "deny");
  assertEquals(parsed.decisions.length, 2);
});

Deno.test("accessCanIRenderer json: method is included in output when present in query", () => {
  const output = captureRender("json", {
    principal: "user:adam",
    decisions: [makeDecision()],
    query: { action: "run", resource: "model:@acme/my-model", method: "list" },
  });
  const parsed = JSON.parse(output.join(""));
  assertEquals(parsed.method, "list");
  assertEquals(parsed.action, "run");
  assertEquals(parsed.resource, "model:@acme/my-model");
});

Deno.test("accessCanIRenderer json: method is omitted when not in query", () => {
  const output = captureRender("json", {
    principal: "user:adam",
    decisions: [makeDecision()],
    query: { action: "run", resource: "workflow:@acme/deploy" },
  });
  const parsed = JSON.parse(output.join(""));
  assertEquals(parsed.method, undefined);
});

Deno.test("accessCanIRenderer log: enumeration marks implied approve rows and explains them", () => {
  const output = captureRender("log", {
    principal: "user:swamp-resumer",
    approveRequiresExplicitGrant: false,
    decisions: [
      makeDecision({ action: "run", via: "group:swamp-lanes" }),
      makeDecision({
        action: "approve",
        via: "group:swamp-lanes",
        impliedBy: "run",
      }),
    ],
  });
  const approveRow = output.find((l) => l.includes(" approve "));
  assertStringIncludes(approveRow!, "[implied by run]");
  const runRow = output.find((l) => l.includes(" run "));
  assertEquals(runRow!.includes("[implied by run]"), false);
  assertStringIncludes(
    output[output.length - 1],
    "auth.approve-requires-explicit-grant",
  );
});

Deno.test("accessCanIRenderer log: enumeration has no note without implied approve rows", () => {
  const output = captureRender("log", {
    principal: "user:adam",
    approveRequiresExplicitGrant: true,
    decisions: [makeDecision({ action: "run" })],
  });
  assertEquals(output.some((l) => l.includes("Note:")), false);
});

Deno.test("accessCanIRenderer log: enumeration keeps columns aligned for approve", () => {
  const output = captureRender("log", {
    principal: "user:adam",
    decisions: [
      makeDecision({ action: "run" }),
      makeDecision({ action: "approve" }),
    ],
  });
  const markerColumns = output
    .filter((l) => l.includes("✓"))
    .map((l) => l.indexOf("✓"));
  assertEquals(markerColumns.length, 2);
  assertEquals(markerColumns[0], markerColumns[1]);
});

Deno.test("accessCanIRenderer log: specific approve check explains a run-only allow", () => {
  const output = captureRender("log", {
    principal: "user:swamp-resumer",
    query: { action: "approve", resource: "workflow:@acme/deploy" },
    approveRequiresExplicitGrant: false,
    decisions: [makeDecision({ action: "approve", impliedBy: "run" })],
  });
  assertStringIncludes(output[0], "[implied by run]");
  assertStringIncludes(
    output[output.length - 1],
    "allowed only through a run grant",
  );
});

Deno.test("accessCanIRenderer json: includes impliedBy and the approval policy", () => {
  const output = captureRender("json", {
    principal: "user:swamp-resumer",
    approveRequiresExplicitGrant: true,
    decisions: [makeDecision({ action: "approve", impliedBy: "run" })],
  });
  const parsed = JSON.parse(output.join(""));
  assertEquals(parsed.approveRequiresExplicitGrant, true);
  assertEquals(parsed.decisions[0].impliedBy, "run");
});

Deno.test("accessCanIRenderer log: enumeration explains implied signal rows with the signal setting", () => {
  const output = captureRender("log", {
    principal: "user:swamp-resumer",
    approveRequiresExplicitGrant: false,
    signalRequiresExplicitGrant: false,
    decisions: [
      makeDecision({ action: "run", via: "group:swamp-lanes" }),
      makeDecision({
        action: "approve",
        via: "group:swamp-lanes",
        impliedBy: "run",
      }),
      makeDecision({
        action: "signal",
        via: "group:swamp-lanes",
        impliedBy: "run",
      }),
    ],
  });
  const signalRow = output.find((l) => l.includes(" signal "));
  assertStringIncludes(signalRow!, "[implied by run]");
  const notes = output.filter((l) => l.startsWith("Note:"));
  assertEquals(notes.length, 2);
  assertStringIncludes(notes[0], "auth.approve-requires-explicit-grant");
  assertStringIncludes(notes[1], "auth.signal-requires-explicit-grant");
});

Deno.test("accessCanIRenderer log: an implied approve row alone gets no signal note", () => {
  const output = captureRender("log", {
    principal: "user:swamp-resumer",
    decisions: [
      makeDecision({ action: "approve", impliedBy: "run" }),
    ],
  });
  const notes = output.filter((l) => l.startsWith("Note:"));
  assertEquals(notes.length, 1);
  assertStringIncludes(notes[0], "approve rows");
});

Deno.test("accessCanIRenderer json: includes the signal policy when the server reports it", () => {
  const output = captureRender("json", {
    principal: "user:adam",
    signalRequiresExplicitGrant: true,
    decisions: [makeDecision({ action: "signal" })],
  });
  assertEquals(JSON.parse(output.join("")).signalRequiresExplicitGrant, true);
});

Deno.test("accessCanIRenderer: a run-time vault decision is shown in log and json modes", () => {
  const runVaultAccess = {
    vault: "erp",
    action: "read",
    allowed: false,
    restricted: true,
    rule: "vault-scoped",
    reason:
      "the principal holds vault grants and none allows read on vault:erp",
  };
  const result: AccessCanIResult = {
    principal: "user:bot",
    decisions: [],
    query: { action: "read", resource: "vault:erp" },
    runVaultAccess,
  };
  const lines = captureRender("log", result);
  assertEquals(lines.slice(-2), [
    "",
    "In serve runs: DENY read vault erp (vault-scoped)",
  ]);
  const json = JSON.parse(captureRender("json", result).join("\n"));
  assertEquals(json.runVaultAccess, runVaultAccess);
});

Deno.test("accessCanIRenderer log: the run-time vault line is spaced alike after an implicit deny and a matched grant", () => {
  const runVaultAccess = {
    vault: "erp",
    action: "read",
    allowed: true,
    restricted: false,
    rule: "unscoped",
    reason: "no vault grant applies to the principal",
  };
  const query = { action: "read", resource: "vault:erp" };
  const implicit = captureRender("log", {
    principal: "user:bot",
    decisions: [],
    query,
    runVaultAccess,
  });
  const matched = captureRender("log", {
    principal: "user:bot",
    decisions: [makeDecision({ action: "read", resource: "vault:erp" })],
    query,
    runVaultAccess,
  });
  const expected = [
    "",
    "In serve runs: ALLOW read vault erp (not vault-scoped)",
  ];
  assertEquals(implicit.slice(-2), expected);
  assertEquals(matched.slice(-2), expected);
});

Deno.test("accessCanIRenderer log: a trigger principal's run-time decision names its runs", () => {
  const log = captureRender("log", {
    principal: "service:webhook",
    decisions: [makeDecision({ action: "read", resource: "vault:erp" })],
    query: { action: "read", resource: "vault:erp" },
    runVaultAccess: {
      vault: "erp",
      action: "read",
      allowed: true,
      restricted: false,
      rule: "unscoped",
      reason: "no vault grant applies to the principal",
      triggerScope: "every scheduled or webhook run",
    },
  }).join("\n");
  assertStringIncludes(log, "In serve runs: ALLOW read vault erp");
  assertStringIncludes(log, "every scheduled or webhook run");
});

Deno.test("accessCanIRenderer log: enumeration explains implied tag rows with the tag setting (swamp-club#3085)", () => {
  const output = captureRender("log", {
    principal: "user:member",
    tagRequiresExplicitGrant: false,
    decisions: [
      makeDecision({ action: "write", resource: "model:*" }),
      makeDecision({ action: "tag", resource: "model:*", impliedBy: "write" }),
    ],
  });
  const tagRow = output.find((l) => l.includes(" tag "));
  assertStringIncludes(tagRow!, "[implied by write]");
  const notes = output.filter((l) => l.startsWith("Note:"));
  assertEquals(notes.length, 1);
  assertStringIncludes(notes[0], "tag rows marked [implied by write]");
  assertStringIncludes(notes[0], "auth.tag-requires-explicit-grant");
});

Deno.test("accessCanIRenderer json: includes the tag policy and impliedBy write", () => {
  const output = captureRender("json", {
    principal: "user:member",
    tagRequiresExplicitGrant: true,
    decisions: [makeDecision({ action: "tag", impliedBy: "write" })],
  });
  const parsed = JSON.parse(output.join(""));
  assertEquals(parsed.tagRequiresExplicitGrant, true);
  assertEquals(parsed.decisions[0].impliedBy, "write");
});

Deno.test("accessCanIRenderer log: a decision on the run says so in the headline", () => {
  const query = { action: "approve", resource: "workflow:w" };
  const lone = captureRender("log", {
    principal: "user:adam",
    query,
    decisions: [makeDecision({ dependsOn: ["run"] })],
  } as AccessCanIResult);
  assertStringIncludes(lone[0], "(depends on the run)");
  const withDeny = captureRender("log", {
    principal: "user:adam",
    query,
    decisions: [
      makeDecision(),
      makeDecision({ effect: "deny", dependsOn: ["run"] }),
    ],
  } as AccessCanIResult);
  assertStringIncludes(withDeny[0], "(a deny depends on the run)");
});

Deno.test("accessCanIRenderer log: a specific check names the admin fallback", () => {
  const output = captureRender("log", {
    principal: "user:p",
    decisions: [makeDecision({
      grantId: "adm1n000-5678-abcd-ef01-234567890abc",
      action: "admin",
      resource: "access:*",
      via: "user:p",
      adminFallback: true,
    })],
    query: { action: "run", resource: "workflow:echo" },
  });
  assertEquals(output.length, 1);
  assertStringIncludes(
    output[0],
    "ALLOW (admin fallback) — no grant decides run → workflow:echo",
  );
  assertStringIncludes(
    output[0],
    "user:p holds admin on access:* via grant adm1n000…",
  );
});

Deno.test("accessCanIRenderer: a listing notes the admin fallback in log and json", () => {
  const result: AccessCanIResult = {
    principal: "user:p",
    decisions: [
      makeDecision({ action: "admin", resource: "access:*", via: "user:p" }),
    ],
    adminFallback: true,
  };
  const log = captureRender("log", result);
  assertStringIncludes(
    log.join("\n"),
    "Admin on access:* allows every action that no grant above allows or denies.",
  );
  assertEquals(
    JSON.parse(captureRender("json", result).join("\n")).adminFallback,
    true,
  );
  const without = captureRender("json", {
    ...result,
    adminFallback: undefined,
  });
  assertEquals("adminFallback" in JSON.parse(without.join("\n")), false);
});

Deno.test("accessCanIRenderer log: an admin fallback still shows a pending deny and every matching grant", () => {
  const output = captureRender("log", {
    principal: "user:p",
    decisions: [
      makeDecision({
        grantId: "adm1n000-5678-abcd-ef01-234567890abc",
        via: "user:p",
        adminFallback: true,
      }),
      makeDecision({
        effect: "deny",
        grantId: "pend1ng0-5678-abcd-ef01-234567890abc",
        via: "user:p",
        condition: 'run.initiatedBy == "user:p"',
        dependsOn: ["run.initiatedBy"],
      }),
    ],
    query: { action: "approve", resource: "workflow:echo" },
  });
  assertStringIncludes(output[0], "ALLOW (admin fallback)");
  assertStringIncludes(output[0], "(a deny depends on the run)");
  assertStringIncludes(output.join("\n"), "pend1ng0…");
});
