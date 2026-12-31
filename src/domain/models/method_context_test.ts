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

import { confineContext } from "./confined_context.ts";
import { InitiatorCheck } from "./initiator_check.ts";
import { LinkedInitiator } from "./linked_initiator.ts";
import type { CallerAccess } from "../vaults/run_scope_ports.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import { getLogger } from "@logtape/logtape";

import {
  buildMethodContext,
  type CommonMethodContextDeps,
  type MethodInvocationContext,
} from "./method_context.ts";
import { createExtensionCelEnvironment } from "../../infrastructure/cel/cel_evaluator.ts";
import { ModelType } from "./model_type.ts";
import type { DataQueryService } from "../data/data_query_service.ts";
import type { DefinitionRepository } from "../definitions/repositories.ts";
import type { OutputRepository } from "./repositories.ts";
import { VaultService } from "../vaults/vault_service.ts";
import { SecretRedactor } from "../secrets/secret_redactor.ts";
import type { UnifiedDataRepository } from "../data/repositories.ts";

function makeCommon(
  overrides: Partial<CommonMethodContextDeps> = {},
): CommonMethodContextDeps {
  const dataRepository = {} as UnifiedDataRepository;
  const definitionRepository = {} as DefinitionRepository;
  return {
    dataRepository,
    definitionRepository,
    createCelEnvironment: createExtensionCelEnvironment,
    ...overrides,
  };
}

function makeInvocation(
  overrides: Partial<MethodInvocationContext> = {},
): MethodInvocationContext {
  return {
    signal: new AbortController().signal,
    repoDir: "/tmp/test-repo",
    modelType: ModelType.create("test/model"),
    modelId: "model-id-1",
    globalArgs: { foo: "bar" },
    definition: {
      id: "def-1",
      name: "test-model",
      version: 1,
      tags: {},
    },
    methodName: "run",
    logger: getLogger(["test"]),
    ...overrides,
  };
}

Deno.test("buildMethodContext: passes through required common deps", () => {
  const dataRepository = {} as UnifiedDataRepository;
  const definitionRepository = {} as DefinitionRepository;

  const ctx = buildMethodContext(
    {
      dataRepository,
      definitionRepository,
      createCelEnvironment: createExtensionCelEnvironment,
    },
    makeInvocation(),
  );

  assertEquals(Object.getPrototypeOf(ctx.dataRepository), dataRepository);
  assertStrictEquals(ctx.definitionRepository, definitionRepository);
});

Deno.test("buildMethodContext: passes through optional common deps", () => {
  const outputRepository = {} as OutputRepository;
  const vaultService = {} as VaultService;
  const redactor = {} as SecretRedactor;
  const dataQueryService = {} as DataQueryService;

  const ctx = buildMethodContext(
    makeCommon({
      outputRepository,
      vaultService,
      redactor,
      dataQueryService,
    }),
    makeInvocation(),
  );

  assertStrictEquals(ctx.outputRepository, outputRepository);
  assertStrictEquals(Object.getPrototypeOf(ctx.vaultService), vaultService);
  assertStrictEquals(ctx.redactor, redactor);
  assertStrictEquals(ctx.dataQueryService, dataQueryService);
});

Deno.test("buildMethodContext: omitted optional common deps flow through as undefined", () => {
  const ctx = buildMethodContext(makeCommon(), makeInvocation());

  assertEquals(ctx.outputRepository, undefined);
  assertEquals(ctx.vaultService, undefined);
  assertEquals(ctx.redactor, undefined);
  assertEquals(ctx.dataQueryService, undefined);
  assertEquals(ctx.cloudControlClientFactory, undefined);
});

Deno.test("buildMethodContext: a vault read is masked by the time the method has the value", async () => {
  const reads: unknown[][] = [];
  const vaultService = new VaultService();
  vaultService.get = (...read) => {
    reads.push(read);
    return Promise.resolve("vault-value-1");
  };
  const redactor = new SecretRedactor();
  const ctx = buildMethodContext(
    makeCommon({ vaultService, redactor }),
    makeInvocation(),
  );
  assertEquals(redactor.hasSecrets, false);

  const value = await ctx.vaultService!.get("v", "k", "caller");

  assertEquals(value, "vault-value-1");
  assertEquals(redactor.redact(`got ${value}`), "got ***");
  assertEquals(redactor.redactStored(`got ${value}`), "got vault-value-1");
  assertEquals(reads, [["v", "k", "caller"]]);
});

Deno.test("buildMethodContext: a failed vault read keeps its error and masks nothing", async () => {
  const refusal = new Error("refused");
  const vaultService = new VaultService();
  vaultService.get = () => Promise.reject(refusal);
  const redactor = new SecretRedactor();
  const ctx = buildMethodContext(
    makeCommon({ vaultService, redactor }),
    makeInvocation(),
  );

  const error = await assertRejects(() => ctx.vaultService!.get("v", "k"));

  assertStrictEquals(error, refusal);
  assertEquals(redactor.hasSecrets, false);
});

Deno.test("buildMethodContext: the method's vault service still answers as the run's own", () => {
  const vaultService = new VaultService();
  vaultService.getVaultNames = () => ["a", "b"];
  const ctx = buildMethodContext(
    makeCommon({ vaultService, redactor: new SecretRedactor() }),
    makeInvocation(),
  );

  assert(ctx.vaultService instanceof VaultService);
  assertEquals(ctx.vaultService.getUserVaultNames(), ["a", "b"]);
});

Deno.test("buildMethodContext: without a redactor the vault service is handed on as it is", () => {
  const vaultService = new VaultService();
  const ctx = buildMethodContext(
    makeCommon({ vaultService }),
    makeInvocation(),
  );

  assertStrictEquals(ctx.vaultService, vaultService);
});

Deno.test("buildMethodContext: passes through invocation overlay fields", () => {
  const modelType = ModelType.create("test/model");
  const signal = new AbortController().signal;
  const logger = getLogger(["test"]);
  const onEvent = () => {};

  const ctx = buildMethodContext(
    makeCommon(),
    {
      signal,
      repoDir: "/tmp/foo",
      modelType,
      modelId: "m1",
      globalArgs: { a: 1 },
      definition: { id: "d1", name: "n1", version: 2, tags: { t: "v" } },
      methodName: "go",
      logger,
      runtimeTags: { run: "tag" },
      tagOverrides: { source: "test" },
      dataOutputOverrides: [{ specName: "out" }],
      onEvent,
      skipCheckNames: ["a"],
      skipCheckLabels: ["b"],
      skipAllChecks: true,
      skipReportNames: ["r1"],
      skipReportLabels: ["r2"],
      skipAllReports: false,
      reportNames: ["only"],
      reportLabels: ["label"],
      vaultSecrets: { list: () => [] } as unknown as MethodInvocationContext[
        "vaultSecrets"
      ],
      unresolvedMethodArgs: { arg: "sentinel" },
    },
  );

  assertStrictEquals(ctx.signal, signal);
  assertEquals(ctx.repoDir, "/tmp/foo");
  assertStrictEquals(ctx.modelType, modelType);
  assertEquals(ctx.modelId, "m1");
  assertEquals(ctx.globalArgs, { a: 1 });
  assertEquals(ctx.definition, {
    id: "d1",
    name: "n1",
    version: 2,
    tags: { t: "v" },
  });
  assertEquals(ctx.methodName, "go");
  assertStrictEquals(ctx.logger, logger);
  assertEquals(ctx.runtimeTags, { run: "tag" });
  assertEquals(ctx.tagOverrides, { source: "test" });
  assertEquals(ctx.dataOutputOverrides, [{ specName: "out" }]);
  assertStrictEquals(ctx.onEvent, onEvent);
  assertEquals(ctx.skipCheckNames, ["a"]);
  assertEquals(ctx.skipCheckLabels, ["b"]);
  assertEquals(ctx.skipAllChecks, true);
  assertEquals(ctx.skipReportNames, ["r1"]);
  assertEquals(ctx.skipReportLabels, ["r2"]);
  assertEquals(ctx.skipAllReports, false);
  assertEquals(ctx.reportNames, ["only"]);
  assertEquals(ctx.reportLabels, ["label"]);
  assertEquals(ctx.unresolvedMethodArgs, { arg: "sentinel" });
});

Deno.test("buildMethodContext: outputId becomes the context's current output id", () => {
  const ctx = buildMethodContext(makeCommon(), {
    ...makeInvocation(),
    outputId: "output-1",
  });

  assertEquals(ctx._currentOutputId, "output-1");
});

Deno.test("buildMethodContext: no outputId leaves no current output id key", () => {
  const ctx = buildMethodContext(makeCommon(), makeInvocation());

  assertEquals("_currentOutputId" in ctx, false);
});

Deno.test("buildMethodContext: queryData is not populated by the factory", () => {
  // queryData is derived at the executor boundary from dataQueryService.
  // Factory output has no queryData of its own — the field is left
  // undefined so the executor can bind it consistently.
  const ctx = buildMethodContext(
    makeCommon({ dataQueryService: {} as DataQueryService }),
    makeInvocation(),
  );

  assertEquals(ctx.queryData, undefined);
});

Deno.test("buildMethodContext: calledBy is carried when supplied and leaves no key otherwise", () => {
  const calledBy = {
    kind: "behavior" as const,
    modelType: "@acme/ledger",
    modelName: "findings",
    method: "record",
  };

  assertEquals(
    buildMethodContext(makeCommon(), makeInvocation({ calledBy })).calledBy,
    calledBy,
  );
  assertEquals(
    "calledBy" in buildMethodContext(makeCommon(), makeInvocation()),
    false,
  );
});

Deno.test("buildMethodContext: initiatorChecked is carried only from a check serve made, and not into a second context", () => {
  const context = buildMethodContext(
    makeCommon(),
    makeInvocation({ initiatorChecked: new InitiatorCheck("direct:cli") }),
  );
  assertEquals(context.initiatorChecked, { client: "direct:cli" });

  for (const copied of [context.initiatorChecked, { client: "direct:cli" }]) {
    assertEquals(
      "initiatorChecked" in buildMethodContext(
        makeCommon(),
        makeInvocation({
          initiatorChecked: copied as unknown as InitiatorCheck,
        }),
      ),
      false,
    );
  }
});

Deno.test("confineContext: removes initiatorChecked, so that it cannot read as true", () => {
  const context = buildMethodContext(
    makeCommon(),
    makeInvocation({ initiatorChecked: new InitiatorCheck("direct:cli") }),
  );
  const confined = confineContext(context, {} as CallerAccess);
  assertEquals("initiatorChecked" in confined, false);
  assertEquals(confined.methodName, context.methodName);
});

Deno.test("initiatorLinked: carried only from what serve made, not into a second context, and removed from a confined one", () => {
  const view = { app: "ops", link: "l1", consentedAt: "2026-12-01" };
  const context = buildMethodContext(
    makeCommon(),
    makeInvocation({ initiatorLinked: new LinkedInitiator(view) }),
  );
  assertEquals(context.initiatorLinked, view);
  assertEquals("initiatorChecked" in context, false);
  for (const copied of [context.initiatorLinked, view]) {
    assertEquals(
      "initiatorLinked" in buildMethodContext(
        makeCommon(),
        makeInvocation({
          initiatorLinked: copied as unknown as LinkedInitiator,
        }),
      ),
      false,
    );
  }
  const confined = confineContext(context, {} as CallerAccess);
  assertEquals("initiatorLinked" in confined, false);
});
