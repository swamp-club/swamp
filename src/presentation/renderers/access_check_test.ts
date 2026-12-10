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

import { integrationRefusalReason } from "../../domain/access/grant_based_access_decision_service.ts";
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  type AccessCheckResult,
  createAccessCheckRenderer,
  runVaultAccessLines,
} from "./access_check.ts";

function makeResult(
  overrides: Partial<AccessCheckResult> = {},
): AccessCheckResult {
  return {
    subject: "user:adam",
    action: "run",
    resource: "workflow:@acme/deploy",
    collectives: [],
    decisions: [{
      effect: "allow",
      grantId: "test-uuid-1234-5678-abcd-ef0123456789",
      subject: { kind: "idp-group", name: "platform-eng" },
    }],
    ...overrides,
  };
}

Deno.test("accessCheckRenderer log: shows ALLOW", () => {
  const renderer = createAccessCheckRenderer("log");
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    renderer.render(makeResult());
  } finally {
    console.log = origLog;
  }
  assertStringIncludes(output[0], "ALLOW");
  assertStringIncludes(output[0], "test-uui");
});

Deno.test("accessCheckRenderer log: shows DENY when no decisions", () => {
  const renderer = createAccessCheckRenderer("log");
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    renderer.render(makeResult({ decisions: [] }));
  } finally {
    console.log = origLog;
  }
  assertStringIncludes(output[0], "DENY");
  assertStringIncludes(output[0], "no matching grants");
});

Deno.test("accessCheckRenderer json: outputs structured JSON", () => {
  const renderer = createAccessCheckRenderer("json");
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    renderer.render(makeResult());
  } finally {
    console.log = origLog;
  }
  const parsed = JSON.parse(output.join(""));
  assertStringIncludes(parsed.effect, "allow");
  assertStringIncludes(parsed.subject, "user:adam");
});

Deno.test("accessCheckRenderer json: implicit deny when no grants", () => {
  const renderer = createAccessCheckRenderer("json");
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    renderer.render(makeResult({ decisions: [] }));
  } finally {
    console.log = origLog;
  }
  const parsed = JSON.parse(output.join(""));
  assertStringIncludes(parsed.effect, "deny");
});

Deno.test("accessCheckRenderer log: shows DENY when deny grant precedes allow", () => {
  const renderer = createAccessCheckRenderer("log");
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    renderer.render(makeResult({
      decisions: [
        {
          effect: "deny",
          grantId: "deny-uuid-1234-5678-abcd-ef0123456789",
          subject: { kind: "user", name: "adam" },
        },
        {
          effect: "allow",
          grantId: "allow-uuid-1234-5678-abcd-ef012345678",
          subject: { kind: "user", name: "adam" },
        },
      ],
    }));
  } finally {
    console.log = origLog;
  }
  assertStringIncludes(output[0], "DENY");
});

Deno.test("accessCheckRenderer json: verdict is deny when deny grant comes first", () => {
  const renderer = createAccessCheckRenderer("json");
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    renderer.render(makeResult({
      decisions: [
        {
          effect: "deny",
          grantId: "deny-uuid-1234-5678-abcd-ef0123456789",
          subject: { kind: "user", name: "adam" },
        },
        {
          effect: "allow",
          grantId: "allow-uuid-1234-5678-abcd-ef012345678",
          subject: { kind: "user", name: "adam" },
        },
      ],
    }));
  } finally {
    console.log = origLog;
  }
  const parsed = JSON.parse(output.join(""));
  assertEquals(parsed.effect, "deny");
  assertEquals(parsed.matchingGrants.length, 2);
});

function captureLog(result: AccessCheckResult): string[] {
  const renderer = createAccessCheckRenderer("log");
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

const impliedApprove = makeResult({
  action: "approve",
  decisions: [{
    effect: "allow",
    grantId: "test-uuid-1234-5678-abcd-ef0123456789",
    subject: { kind: "group", name: "swamp-lanes" },
    impliedBy: "run",
  }],
});

Deno.test("accessCheckRenderer log: marks approve implied by run and names the server setting", () => {
  const output = captureLog({
    ...impliedApprove,
    approveRequiresExplicitGrant: false,
  });
  assertStringIncludes(output[0], "ALLOW");
  assertStringIncludes(output[0], "[implied by run]");
  const note = output[output.length - 1];
  assertStringIncludes(note, "allowed only through a run grant");
  assertStringIncludes(note, "auth.approve-requires-explicit-grant");
});

Deno.test("accessCheckRenderer log: local check hint names the serve flag", () => {
  const output = captureLog(impliedApprove);
  assertStringIncludes(
    output[output.length - 1],
    "--approve-requires-explicit-grant",
  );
});

Deno.test("accessCheckRenderer log: no note when an explicit approve grant also allows", () => {
  const output = captureLog({
    ...impliedApprove,
    decisions: [
      ...impliedApprove.decisions,
      {
        effect: "allow",
        grantId: "second-uuid-1234",
        subject: { kind: "user", name: "adam" },
      },
    ],
  });
  assertEquals(output.some((l) => l.includes("Note:")), false);
});

Deno.test("accessCheckRenderer log: states the policy when the server requires an explicit approve grant", () => {
  const output = captureLog({
    ...impliedApprove,
    decisions: [],
    approveRequiresExplicitGrant: true,
  });
  assertStringIncludes(output[0], "DENY (implicit)");
  assertStringIncludes(output[1], "run grants do not count");
});

Deno.test("accessCheckRenderer log: no approval note for other actions", () => {
  const output = captureLog(makeResult({ approveRequiresExplicitGrant: true }));
  assertEquals(output.length, 1);
});

Deno.test("accessCheckRenderer json: includes impliedBy and the approval policy", () => {
  const renderer = createAccessCheckRenderer("json");
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    renderer.render({ ...impliedApprove, approveRequiresExplicitGrant: false });
  } finally {
    console.log = origLog;
  }
  const parsed = JSON.parse(output.join(""));
  assertEquals(parsed.approveRequiresExplicitGrant, false);
  assertEquals(parsed.matchingGrants[0].impliedBy, "run");
});

Deno.test("accessCheckRenderer json: omits the approval policy for a local check", () => {
  const renderer = createAccessCheckRenderer("json");
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    renderer.render(impliedApprove);
  } finally {
    console.log = origLog;
  }
  const parsed = JSON.parse(output.join(""));
  assertEquals("approveRequiresExplicitGrant" in parsed, false);
});

const impliedSignal = makeResult({
  action: "signal",
  decisions: [{
    effect: "allow",
    grantId: "test-uuid-1234-5678-abcd-ef0123456789",
    subject: { kind: "group", name: "swamp-lanes" },
    impliedBy: "run",
  }],
});

Deno.test("accessCheckRenderer log: marks signal implied by run and names the signal setting", () => {
  const output = captureLog({
    ...impliedSignal,
    signalRequiresExplicitGrant: false,
  });
  assertStringIncludes(output[0], "[implied by run]");
  const note = output[output.length - 1];
  assertStringIncludes(note, "signal is allowed only through a run grant");
  assertStringIncludes(note, "auth.signal-requires-explicit-grant");
  assertEquals(note.includes("approve"), false);
});

Deno.test("accessCheckRenderer log: states the policy when the server requires an explicit signal grant", () => {
  const output = captureLog({
    ...impliedSignal,
    decisions: [],
    signalRequiresExplicitGrant: true,
    approveRequiresExplicitGrant: false,
  });
  assertStringIncludes(output[0], "DENY (implicit)");
  assertStringIncludes(output[1], "Signal policy");
  assertStringIncludes(output[1], "run grants do not count");
});

Deno.test("accessCheckRenderer log: an approve check gets no signal note", () => {
  const output = captureLog({
    ...impliedApprove,
    decisions: [],
    signalRequiresExplicitGrant: true,
  });
  assertEquals(output.length, 1);
});

Deno.test("accessCheckRenderer json: includes the signal policy when the server reports it", () => {
  const renderer = createAccessCheckRenderer("json");
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    renderer.render({ ...impliedSignal, signalRequiresExplicitGrant: true });
    renderer.render(impliedSignal);
  } finally {
    console.log = origLog;
  }
  assertEquals(JSON.parse(output[0]).signalRequiresExplicitGrant, true);
  assertEquals("signalRequiresExplicitGrant" in JSON.parse(output[1]), false);
});

Deno.test("accessCheckRenderer log: the run-time vault line is a short tag, spaced alike after an implicit deny and a matched grant", () => {
  const runVaultAccess = {
    vault: "erp",
    action: "read",
    allowed: false,
    restricted: true,
    rule: "vault-scoped",
    reason:
      "the principal holds vault grants and none allows read on vault:erp; add a vault:erp allow grant for read to this principal",
  };
  const implicit = captureLog(makeResult({ decisions: [], runVaultAccess }));
  const matched = captureLog(makeResult({ runVaultAccess }));
  const expected = ["", "In serve runs: DENY read vault erp (vault-scoped)"];
  assertEquals(implicit.slice(-2), expected);
  assertEquals(matched.slice(-2), expected);
});

Deno.test("runVaultAccessLines: a refusal that is not about scoping names its rule", () => {
  const base = { vault: "erp", action: "read" as const, reason: "r" };
  assertEquals(
    runVaultAccessLines({
      ...base,
      allowed: false,
      restricted: false,
      rule: "vault-deny",
      grantId: "g1",
    }),
    ["In serve runs: DENY read vault erp (vault deny)"],
  );
  assertEquals(
    runVaultAccessLines({
      ...base,
      vault: "_token-secrets",
      allowed: false,
      restricted: false,
      rule: "reserved",
    }),
    ["In serve runs: DENY read vault _token-secrets (reserved vault)"],
  );
  assertEquals(
    runVaultAccessLines({
      ...base,
      allowed: false,
      restricted: true,
      rule: "vault-scoped",
    }),
    ["In serve runs: DENY read vault erp (vault-scoped)"],
  );
  assertEquals(
    runVaultAccessLines({
      ...base,
      allowed: true,
      restricted: false,
      rule: "unscoped",
    }),
    ["In serve runs: ALLOW read vault erp (not vault-scoped)"],
  );
});

const impliedTag = makeResult({
  action: "tag",
  decisions: [{
    effect: "allow",
    grantId: "test-uuid-1234-5678-abcd-ef0123456789",
    subject: { kind: "user", name: "member" },
    impliedBy: "write",
  }],
});

Deno.test("accessCheckRenderer log: marks tag implied by write and names the tag setting", () => {
  const output = captureLog({ ...impliedTag, tagRequiresExplicitGrant: false });
  assertStringIncludes(output[0], "[implied by write]");
  const note = output[output.length - 1];
  assertStringIncludes(note, "tag is allowed only through a write grant");
  assertStringIncludes(note, "auth.tag-requires-explicit-grant");
});

Deno.test("accessCheckRenderer log: states the policy when the server requires an explicit tag grant", () => {
  const output = captureLog({
    ...impliedTag,
    decisions: [],
    tagRequiresExplicitGrant: true,
    approveRequiresExplicitGrant: true,
    signalRequiresExplicitGrant: true,
  });
  assertStringIncludes(output[0], "DENY (implicit)");
  assertStringIncludes(output[1], "Tag policy");
  assertStringIncludes(output[1], "write grants do not count");
});

Deno.test("accessCheckRenderer log: a write check gets no tag note", () => {
  const output = captureLog({
    ...impliedTag,
    action: "write",
    decisions: [],
    tagRequiresExplicitGrant: true,
  });
  assertEquals(output.length, 1);
});

Deno.test("accessCheckRenderer json: includes the tag policy when the server reports it", () => {
  const renderer = createAccessCheckRenderer("json");
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    renderer.render({ ...impliedTag, tagRequiresExplicitGrant: true });
    renderer.render(impliedTag);
  } finally {
    console.log = origLog;
  }
  assertEquals(JSON.parse(output[0]).tagRequiresExplicitGrant, true);
  assertEquals(JSON.parse(output[0]).matchingGrants[0].impliedBy, "write");
  assertEquals("tagRequiresExplicitGrant" in JSON.parse(output[1]), false);
});

Deno.test("accessCheckRenderer: names the checked method in log and JSON output", () => {
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    createAccessCheckRenderer("log").render(makeResult({ method: "put" }));
    createAccessCheckRenderer("json").render(makeResult({ method: "put" }));
    createAccessCheckRenderer("json").render(makeResult());
  } finally {
    console.log = origLog;
  }
  assertStringIncludes(output[0], "method put");
  assertEquals(JSON.parse(output[1]).method, "put");
  assertEquals("method" in JSON.parse(output[2]), false);
});

function logOutput(result: AccessCheckResult): string[] {
  const renderer = createAccessCheckRenderer("log");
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

const RUN_DECISION = {
  grantId: "test-uuid-1234-5678-abcd-ef0123456789",
  subject: { kind: "user" as const, name: "adam" },
  condition: "principal.sub != run.initiator.sub",
  dependsOn: ["run"],
};

Deno.test("accessCheckRenderer log: a lone decision on the run says so in the headline", () => {
  const [headline] = logOutput(
    makeResult({ decisions: [{ effect: "allow", ...RUN_DECISION }] }),
  );
  assertStringIncludes(headline, "(depends on the run)");
});

Deno.test("accessCheckRenderer log: an allow with a deny on the run says the deny depends on it", () => {
  const output = logOutput(makeResult({
    decisions: [
      {
        effect: "allow",
        grantId: "allow-uuid",
        subject: { kind: "user", name: "adam" },
      },
      { effect: "deny", ...RUN_DECISION },
    ],
  }));
  assertStringIncludes(output[0], "(a deny depends on the run)");
  assertStringIncludes(output.join("\n"), "(depends on the run)");
});

Deno.test("accessCheckRenderer: names the simulated client in log and json", () => {
  assertStringIncludes(
    logOutput(makeResult({ client: "integration:slack" }))[0],
    "as integration:slack",
  );
  const renderer = createAccessCheckRenderer("json");
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    renderer.render(makeResult({ client: "integration:slack" }));
  } finally {
    console.log = origLog;
  }
  assertEquals(JSON.parse(output[0]).client, "integration:slack");
});

Deno.test("accessCheckRenderer log: a later allow on the run is not called a deny", () => {
  const [headline] = logOutput(makeResult({
    decisions: [
      {
        effect: "allow",
        grantId: "allow-uuid",
        subject: { kind: "user", name: "adam" },
      },
      { effect: "allow", ...RUN_DECISION },
    ],
  }));
  assertEquals(headline.includes("depends on the run"), false);
});

Deno.test("integrationRefusalReason: names each built-in refusal, and no grant", () => {
  assertEquals(
    integrationRefusalReason("builtin:integration-ceiling"),
    "above the integration's ceiling",
  );
  assertEquals(
    integrationRefusalReason("builtin:integration-unknown"),
    "the integration is not registered",
  );
  assertEquals(
    integrationRefusalReason("builtin:integration-revoked"),
    "the integration was revoked",
  );
  assertEquals(integrationRefusalReason("a-real-grant"), undefined);
});

function captureCheck(mode: "log" | "json", result: AccessCheckResult) {
  const renderer = createAccessCheckRenderer(mode);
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

const ADMIN_FALLBACK_RESULT = makeResult({
  decisions: [{
    effect: "allow",
    grantId: "adm1n000-5678-abcd-ef01-234567890abc",
    subject: { kind: "user", name: "adam" },
    adminFallback: true,
  }],
});

Deno.test("accessCheckRenderer log: names the admin fallback instead of a matching grant", () => {
  const output = captureCheck("log", ADMIN_FALLBACK_RESULT);
  assertEquals(output.length, 1);
  assertStringIncludes(output[0], "ALLOW (admin fallback)");
  assertStringIncludes(
    output[0],
    "no grant decides run → workflow:@acme/deploy",
  );
  assertStringIncludes(
    output[0],
    "user:adam holds admin on access:* via grant adm1n000…",
  );
});

Deno.test("accessCheckRenderer json: marks the admin fallback on the decision", () => {
  const parsed = JSON.parse(
    captureCheck("json", ADMIN_FALLBACK_RESULT).join("\n"),
  );
  assertEquals(parsed.effect, "allow");
  assertEquals(parsed.matchingGrants[0].adminFallback, true);
});

Deno.test("accessCheckRenderer log: an admin fallback still shows a pending deny, every matching grant and the approval note", () => {
  const output = captureCheck("log", {
    ...ADMIN_FALLBACK_RESULT,
    action: "approve",
    approveRequiresExplicitGrant: false,
    decisions: [
      ...ADMIN_FALLBACK_RESULT.decisions,
      {
        effect: "deny",
        grantId: "pend1ng0-5678-abcd-ef01-234567890abc",
        subject: { kind: "user", name: "adam" },
        condition: 'run.initiatedBy == "user:adam"',
        dependsOn: ["run.initiatedBy"],
      },
    ],
  });
  assertStringIncludes(output[0], "ALLOW (admin fallback)");
  assertStringIncludes(output[0], "(a deny depends on the run)");
  assertStringIncludes(output.join("\n"), "All matching grants:");
  assertStringIncludes(output.join("\n"), "pend1ng0…");
});
