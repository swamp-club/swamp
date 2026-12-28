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
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  type StepAccessDenial,
  StepAccessDeniedError,
  type StepAccessTarget,
  type StepPrincipalPolicy,
} from "./run_step_access.ts";
import {
  checkStepAccess,
  currentVaultAccess,
  runGeneratorWithVaultAccess,
  RunVaultAccess,
  runWithVaultAccess,
  type VaultAccessDenial,
  VaultAccessDeniedError,
  type VaultAction,
  type VaultPrincipalPolicy,
  withoutVaultAccess,
} from "./run_vault_access.ts";

function policyAllowing(
  principal: string,
  allowed: Record<string, VaultAction[]>,
): VaultPrincipalPolicy & { calls: string[] } {
  const calls: string[] = [];
  return {
    principal,
    calls,
    decide(vaultName, action) {
      calls.push(`${vaultName}:${action}`);
      return allowed[vaultName]?.includes(action)
        ? { allowed: true, grantId: "g-allow", reason: "granted" }
        : { allowed: false, reason: "no grant allows it" };
    },
  };
}

Deno.test("currentVaultAccess: undefined outside any scope", () => {
  assertEquals(currentVaultAccess(), undefined);
});

Deno.test("RunVaultAccess.check: allows a vault on the list and a policy allow", async () => {
  const access = RunVaultAccess.create({
    policy: policyAllowing("user:alice", { erp: ["read"] }),
    allowedVaults: ["erp"],
    allowListSource: "wf",
  });
  await access.check("erp", "read", "get", "k");
});

Deno.test("RunVaultAccess.check: refusal names the vault and principal, never a value", async () => {
  const denials: VaultAccessDenial[] = [];
  const access = RunVaultAccess.create({
    policy: policyAllowing("user:alice", { roomcontrol: ["read"] }),
    onDenied: (d) => {
      denials.push(d);
    },
  });
  const error = await assertRejects(
    () => access.check("erp", "read", "get", "db-password"),
    VaultAccessDeniedError,
  );
  assertStringIncludes(error.message, "'erp'");
  assertStringIncludes(error.message, "user:alice");
  assertEquals(error.message.includes("db-password"), false);
  assertEquals(denials, [{
    vaultName: "erp",
    action: "read",
    principal: "user:alice",
    reason: "no grant allows it",
    secretKey: "db-password",
  }]);
});

Deno.test("RunVaultAccess.check: workflow list refusal names the workflow", async () => {
  const access = RunVaultAccess.create({
    allowedVaults: ["roomcontrol"],
    allowListSource: "deploy",
  });
  const error = await assertRejects(
    () => access.check("erp", "write", "put"),
    VaultAccessDeniedError,
  );
  assertStringIncludes(error.message, "'erp'");
  assertStringIncludes(error.message, "workflow 'deploy'");
  assertEquals(error.denial.workflow, "deploy");
});

Deno.test("RunVaultAccess.check: onDenied is called once per vault, key and action", async () => {
  let calls = 0;
  const access = RunVaultAccess.create({
    allowedVaults: [],
    onDenied: () => {
      calls++;
    },
  });
  for (let i = 0; i < 3; i++) {
    await assertRejects(() => access.check("erp", "read", "get", "k"));
  }
  assertEquals(calls, 1);
  await assertRejects(() => access.check("erp", "write", "put", "k"));
  await assertRejects(() => access.check("erp", "read", "get", "other"));
  assertEquals(calls, 3);
});

Deno.test("runWithVaultAccess: nested allow-lists intersect", async () => {
  const outer = RunVaultAccess.create({ allowedVaults: ["a", "b"] });
  const inner = RunVaultAccess.create({ allowedVaults: ["b", "c"] });
  await runWithVaultAccess(outer, () =>
    runWithVaultAccess(inner, async () => {
      const access = currentVaultAccess()!;
      assertEquals([...access.allowedVaults!], ["b"]);
      await access.check("b", "read", "get");
      await assertRejects(() => access.check("a", "read", "get"));
      await assertRejects(() => access.check("c", "read", "get"));
    }));
});

Deno.test("runWithVaultAccess: an inner scope cannot replace the outer policy", async () => {
  const outerPolicy = policyAllowing("bot:outer", { erp: ["read"] });
  const innerPolicy = policyAllowing("bot:inner", {
    erp: ["read"],
    payroll: ["read"],
  });
  await runWithVaultAccess(
    RunVaultAccess.create({ policy: outerPolicy }),
    () =>
      runWithVaultAccess(
        RunVaultAccess.create({ policy: innerPolicy }),
        async () => {
          const access = currentVaultAccess()!;
          const error = await assertRejects(
            () => access.check("payroll", "read", "get"),
            VaultAccessDeniedError,
          );
          assertStringIncludes(error.message, "bot:outer");
          await access.check("erp", "read", "get");
          assertEquals(innerPolicy.calls.includes("erp:read"), true);
        },
      ),
  );
});

Deno.test("runWithVaultAccess: an inner scope without a policy inherits the outer one", async () => {
  const outerPolicy = policyAllowing("bot:outer", { erp: ["read"] });
  await runWithVaultAccess(
    RunVaultAccess.create({ policy: outerPolicy }),
    () =>
      runWithVaultAccess(
        RunVaultAccess.create({ allowedVaults: ["erp", "payroll"] }),
        async () => {
          await assertRejects(() =>
            currentVaultAccess()!.check("payroll", "read", "get")
          );
          await currentVaultAccess()!.check("erp", "read", "get");
        },
      ),
  );
});

Deno.test("runWithVaultAccess: concurrent scopes stay isolated", async () => {
  const seen = await Promise.all(
    ["a", "b", "c"].map((name) =>
      runWithVaultAccess(
        RunVaultAccess.create({ allowedVaults: [name] }),
        async () => {
          await Promise.resolve();
          await new Promise<void>((resolve) => queueMicrotask(resolve));
          return [...currentVaultAccess()!.allowedVaults!];
        },
      )
    ),
  );
  assertEquals(seen, [["a"], ["b"], ["c"]]);
  assertEquals(currentVaultAccess(), undefined);
});

Deno.test("withoutVaultAccess: leaves the scope for control-plane work", async () => {
  await runWithVaultAccess(
    RunVaultAccess.create({ allowedVaults: [] }),
    async () => {
      assert(currentVaultAccess() !== undefined);
      await withoutVaultAccess(async () => {
        await Promise.resolve();
        assertEquals(currentVaultAccess(), undefined);
      });
      assert(currentVaultAccess() !== undefined);
    },
  );
});

Deno.test("runGeneratorWithVaultAccess: every next() runs in the scope, the consumer does not", async () => {
  async function* inner(): AsyncGenerator<string[] | undefined> {
    yield currentVaultAccess() && [...currentVaultAccess()!.allowedVaults!];
    await Promise.resolve();
    yield currentVaultAccess() && [...currentVaultAccess()!.allowedVaults!];
  }
  const seen: (string[] | undefined)[] = [];
  for await (
    const value of runGeneratorWithVaultAccess(
      RunVaultAccess.create({ allowedVaults: ["a"] }),
      inner,
    )
  ) {
    seen.push(value);
    assertEquals(currentVaultAccess(), undefined);
  }
  assertEquals(seen, [["a"], ["a"]]);
});

Deno.test("runGeneratorWithVaultAccess: narrows the scope the stream starts in", async () => {
  async function* inner(): AsyncGenerator<string[]> {
    yield [...currentVaultAccess()!.allowedVaults!];
  }
  const values = await runWithVaultAccess(
    RunVaultAccess.create({ allowedVaults: ["a", "b"] }),
    async () => {
      const out: string[][] = [];
      for await (
        const v of runGeneratorWithVaultAccess(
          RunVaultAccess.create({ allowedVaults: ["b", "c"] }),
          inner,
        )
      ) out.push(v);
      return out;
    },
  );
  assertEquals(values, [["b"]]);
});

Deno.test("runGeneratorWithVaultAccess: no access and no scope delegates unchanged", async () => {
  async function* inner(): AsyncGenerator<number, string> {
    yield 1;
    return "done";
  }
  const gen = runGeneratorWithVaultAccess(undefined, inner);
  assertEquals(await gen.next(), { value: 1, done: false });
  assertEquals(await gen.next(), { value: "done", done: true });
});

Deno.test("runGeneratorWithVaultAccess: forwards return() inside the scope", async () => {
  let finalScope: unknown = "unset";
  async function* inner(): AsyncGenerator<number> {
    try {
      yield 1;
      yield 2;
    } finally {
      finalScope = currentVaultAccess()?.allowedVaults;
    }
  }
  const gen = runGeneratorWithVaultAccess(
    RunVaultAccess.create({ allowedVaults: ["a"] }),
    inner,
  );
  await gen.next();
  await gen.return(undefined);
  assertInstanceOf(finalScope, Set);
  assertEquals([...(finalScope as Set<string>)], ["a"]);
});

function keyConditionedPolicy(
  vault: string,
): VaultPrincipalPolicy & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    principal: "user:bot",
    calls,
    decide(vaultName, action, _method, secretKey, options) {
      calls.push([vaultName, action, secretKey, options?.keyUnknown]);
      if (vaultName !== vault) return { allowed: true, reason: "granted" };
      return options?.keyUnknown
        ? { allowed: false, undetermined: true, reason: "key condition" }
        : { allowed: false, reason: "denied by grant g-key" };
    },
  };
}

Deno.test("RunVaultAccess.check: with keyUnknown an outcome that depends on the key is not refused or reported", async () => {
  const denials: VaultAccessDenial[] = [];
  const policy = keyConditionedPolicy("outputs");
  const access = RunVaultAccess.create({
    policy,
    onDenied: (d) => {
      denials.push(d);
    },
  });
  await access.check("outputs", "write", "put", undefined, {
    keyUnknown: true,
  });
  assertEquals(
    await access.decide("outputs", "write", "put", undefined, {
      keyUnknown: true,
    }),
    { allowed: false, undetermined: true },
  );
  assertEquals(denials, []);
  assertEquals(policy.calls[0], ["outputs", "write", undefined, true]);
  await assertRejects(
    () => access.check("outputs", "write", "put", "k"),
    VaultAccessDeniedError,
    "denied by grant g-key",
  );
  assertEquals(denials.length, 1);
});

Deno.test("RunVaultAccess.check: an undetermined decision without keyUnknown refuses", async () => {
  const access = RunVaultAccess.create({
    policy: {
      principal: "user:bot",
      decide: () => ({
        allowed: false,
        undetermined: true,
        reason: "key condition",
      }),
    },
  });
  await assertRejects(
    () => access.check("outputs", "write", "put"),
    VaultAccessDeniedError,
  );
});

Deno.test("RunVaultAccess.check: with keyUnknown a workflow list and another policy still refuse", async () => {
  const listed = RunVaultAccess.create({
    policy: keyConditionedPolicy("outputs"),
    allowedVaults: ["erp"],
    allowListSource: "wf",
  });
  const error = await assertRejects(
    () =>
      listed.check("outputs", "write", "put", undefined, { keyUnknown: true }),
    VaultAccessDeniedError,
  );
  assertEquals(error.denial.workflow, "wf");

  const nested = RunVaultAccess.create({
    policy: keyConditionedPolicy("outputs"),
  }).narrowedBy(RunVaultAccess.create({
    policy: policyAllowing("user:other", {}),
  }));
  const refused = await assertRejects(
    () =>
      nested.check("outputs", "write", "put", undefined, { keyUnknown: true }),
    VaultAccessDeniedError,
  );
  assertEquals(refused.denial.principal, "user:other");
});

const BEHAVIOR: StepAccessTarget = {
  kind: "behavior",
  name: "other-model",
  modelType: "command/shell",
  tags: {},
  methodName: "execute",
  typeExecution: false,
};

function stepPolicy(
  principal: string,
  allows: (target: StepAccessTarget) => boolean,
  active = true,
): StepPrincipalPolicy {
  return {
    principal,
    active: () => active,
    decide: (target) =>
      allows(target)
        ? { allowed: true, reason: "granted" }
        : { allowed: false, grantId: "g-deny", reason: "denied by test" },
  };
}

Deno.test("RunVaultAccess.checkStep: a refusal names the target and principal and calls the hook", async () => {
  const denials: StepAccessDenial[] = [];
  const access = RunVaultAccess.create({
    stepPolicy: stepPolicy("user:u", () => false),
    onStepDenied: (denial) => {
      denials.push(denial);
    },
  });
  const error = await assertRejects(
    () => access.checkStep(BEHAVIOR),
    StepAccessDeniedError,
  );
  assertStringIncludes(
    error.message,
    "Running behavior 'other-model' (method 'execute') is refused for user:u: denied by test",
  );
  assertEquals(denials.map((d) => [d.principal, d.grantId]), [[
    "user:u",
    "g-deny",
  ]]);
});

Deno.test("RunVaultAccess.checkStep: a narrowed scope holds the step to every policy", async () => {
  const outer = RunVaultAccess.create({
    stepPolicy: stepPolicy("user:run", () => true),
  });
  const narrowed = outer.narrowedBy(
    RunVaultAccess.create({
      stepPolicy: stepPolicy("user:resumer", () => false),
    }),
  );
  await outer.checkStep(BEHAVIOR);
  const error = await assertRejects(
    () => narrowed.checkStep(BEHAVIOR),
    StepAccessDeniedError,
  );
  assertEquals(error.denial.principal, "user:resumer");
});

Deno.test("RunVaultAccess.checkStep: only the refusing policy's hook is called", async () => {
  const heard: string[] = [];
  const access = RunVaultAccess.create({
    stepPolicy: stepPolicy("user:run", () => false),
    onStepDenied: () => {
      heard.push("run");
    },
  }).narrowedBy(RunVaultAccess.create({
    stepPolicy: stepPolicy("user:resumer", () => true),
    onStepDenied: () => {
      heard.push("resumer");
    },
  }));
  await assertRejects(() => access.checkStep(BEHAVIOR), StepAccessDeniedError);
  assertEquals(heard, ["run"]);
});

Deno.test("checkStepAccess: builds no target outside a scope or when every policy is inactive", async () => {
  let built = 0;
  const target = () => {
    built++;
    return BEHAVIOR;
  };
  await checkStepAccess(target);
  await runWithVaultAccess(
    RunVaultAccess.create({
      stepPolicy: stepPolicy("user:u", () => false, false),
    }),
    () => checkStepAccess(target),
  );
  await runWithVaultAccess(
    RunVaultAccess.create({ allowedVaults: ["erp"] }),
    () => checkStepAccess(target),
  );
  assertEquals(built, 0);
  await assertRejects(
    () =>
      runWithVaultAccess(
        RunVaultAccess.create({
          stepPolicy: stepPolicy("user:u", () => false),
        }),
        () => checkStepAccess(target),
      ),
    StepAccessDeniedError,
  );
  assertEquals(built, 1);
});

Deno.test("checkStepAccess: a nested scope keeps the outer step policy", async () => {
  const outer = RunVaultAccess.create({
    stepPolicy: stepPolicy("user:u", () => false),
  });
  await assertRejects(
    () =>
      runWithVaultAccess(outer, () =>
        runWithVaultAccess(
          RunVaultAccess.create({ allowedVaults: ["erp"] }),
          () => checkStepAccess(() => BEHAVIOR),
        )),
    StepAccessDeniedError,
  );
});

Deno.test("RunVaultAccess.forDefinition: refused while either the starter or the resumer is limited by nothing", async () => {
  const limited = policyAllowing("user:alice", { crm: ["read"] });
  const unlimited: VaultPrincipalPolicy = {
    principal: "user:bob",
    decide: () => ({ allowed: true, byDefault: true, reason: "no grants" }),
  };
  for (
    const [starter, resumer] of [[limited, unlimited], [unlimited, limited]]
  ) {
    const denials: VaultAccessDenial[] = [];
    const access = RunVaultAccess.create({
      policy: starter,
      onDenied: (denial) => void denials.push(denial),
    }).narrowedBy(RunVaultAccess.create({ policy: resumer }))
      .forDefinition("helper");
    const error = await assertRejects(
      () => access.check("agents", "read", "get", "key"),
      VaultAccessDeniedError,
    );
    assertEquals(error.code, "vault_access_not_set_up");
    assertStringIncludes(error.message, "--subject user:bob --allow read");
    assertEquals(denials.map((denial) => denial.principal), ["user:bob"]);
  }
  await RunVaultAccess.create({ policy: limited }).forDefinition("helper")
    .check("agents", "read", "get", "key");
});

Deno.test("RunVaultAccess.forDefinition: an approval overrides a refusal by grants, never one for want of a known runner", async () => {
  const refusing = (notByApproval?: string): VaultPrincipalPolicy => ({
    principal: "user:bob",
    decide: () => ({ allowed: false, notByApproval, reason: "refused" }),
  });
  const read = (policy: VaultPrincipalPolicy) =>
    RunVaultAccess.create({ policy }).forDefinition("helper")
      .check("agents", "read", "get", "key");
  await read(refusing());
  const error = await assertRejects(
    () => read(refusing("no longer known")),
    VaultAccessDeniedError,
  );
  assertEquals(error.code, "vault_access_denied");
});
