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
import { UserError } from "../errors.ts";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { z } from "zod";
import {
  clearAttachedExtensions,
  detachExtensionSources,
  getExtensionMemberCollisions,
  modelKindAdapter,
  removeAttachedExtensionsForType,
  shippableExtensionMembers,
} from "./model_kind_adapter.ts";
import { basename, join } from "@std/path";
import { ExtensionCatalogStore } from "../../infrastructure/persistence/extension_catalog_store.ts";
import {
  canonicalizePath,
  realCanonicalPath,
} from "../../infrastructure/persistence/canonicalize_path.ts";
import { ModelType } from "../models/model_type.ts";
import type { ExtensionContributor } from "./extension_precedence.ts";
import { modelRegistry, resolveMethodKind } from "../models/model.ts";
import { isInvalidLifecycle, resolveLifecycle } from "../models/lifecycle.ts";
import type { DenoRuntime } from "../runtime/deno_runtime.ts";
import type { RegistrationContext } from "./kind_adapter.ts";
import {
  getExtensionLoadWarnings,
  resetExtensionLoadWarnings,
} from "../../infrastructure/logging/extension_load_warnings.ts";

Deno.test("removeAttachedExtensionsForType: does not throw for unknown type", () => {
  removeAttachedExtensionsForType("@nonexistent/type");
});

Deno.test("removeAttachedExtensionsForType: clears only the targeted type", () => {
  clearAttachedExtensions();
  removeAttachedExtensionsForType("@test/alpha");
  removeAttachedExtensionsForType("@test/beta");
});

Deno.test("extractTypeFromSource: standalone model returns kind=model", () => {
  const source = `
import { z } from "npm:zod";
export const model = {
  type: "@test/greeter",
  version: "2026.01.01.0",
};`;
  const result = modelKindAdapter.extractTypeFromSource(source);
  assertEquals(result?.kind, "model");
  assertEquals(result?.extendsType, "");
});

Deno.test("extractTypeFromSource: extension returns kind=extension", () => {
  const source = `
import { z } from "npm:zod";
export const extension = {
  type: "@test/greeter",
};`;
  const result = modelKindAdapter.extractTypeFromSource(source);
  assertEquals(result?.kind, "extension");
  assertEquals(result?.extendsType, "@test/greeter");
});

Deno.test("extractTypeFromSource: model with 'export const extension' in comment returns kind=model", () => {
  const source = `
import { z } from "npm:zod";
// NOTE: use export const extension = {...} to extend an existing type
export const model = {
  type: "@test/greeter",
  version: "2026.01.01.0",
};`;
  const result = modelKindAdapter.extractTypeFromSource(source);
  assertEquals(result?.kind, "model");
  assertEquals(result?.extendsType, "");
});

Deno.test("extractTypeFromSource: model with 'export const extension' in string returns kind=model", () => {
  const source = `
import { z } from "npm:zod";
export const model = {
  type: "@test/greeter",
  version: "2026.01.01.0",
  methods: {
    greet: {
      description: "Use export const extension = {...} to extend types.",
    },
  },
};`;
  const result = modelKindAdapter.extractTypeFromSource(source);
  assertEquals(result?.kind, "model");
  assertEquals(result?.extendsType, "");
});

Deno.test("extractTypeFromSource: model with inline structural type annotation extracts type and version", () => {
  const source = `
import { z } from "npm:zod";
export const model: {
  type: string;
  version: string;
  resources: Record<string, {
    nested: { deep: true };
  }>;
} = {
  type: "@test/greeter",
  version: "2026.01.01.0",
};`;
  const result = modelKindAdapter.extractTypeFromSource(source);
  assertEquals(result?.typeNormalized, "@test/greeter");
  assertEquals(result?.version, "2026.01.01.0");
  assertEquals(result?.kind, "model");
  assertEquals(result?.extendsType, "");
});

Deno.test("extractTypeFromSource: extension with inline type annotation extracts type", () => {
  const source = `
import { z } from "npm:zod";
export const extension: {
  type: string;
} = {
  type: "@test/greeter",
};`;
  const result = modelKindAdapter.extractTypeFromSource(source);
  assertEquals(result?.typeNormalized, "@test/greeter");
  assertEquals(result?.kind, "extension");
  assertEquals(result?.extendsType, "@test/greeter");
});

Deno.test("extractTypeFromSource: model with simple named type annotation extracts type", () => {
  const source = `
import { z } from "npm:zod";
export const model: ModelDefinition = {
  type: "@test/greeter",
  version: "2026.01.01.0",
};`;
  const result = modelKindAdapter.extractTypeFromSource(source);
  assertEquals(result?.typeNormalized, "@test/greeter");
  assertEquals(result?.version, "2026.01.01.0");
  assertEquals(result?.kind, "model");
});

Deno.test("importAndExtendBundle: skips standalone model bundle without throwing", async () => {
  const entry = {
    source_path: "/tmp/fake/model.ts",
    type_normalized: "@test/greeter",
    kind: "extension" as const,
    bundle_path: "/tmp/fake/model.js",
    version: "1.0.0",
    description: "",
    extends_type: "@test/greeter",
    source_mtime: "",
    source_fingerprint: "",
  };
  const result = {
    loaded: [] as string[],
    extended: [] as string[],
    failed: [] as { file: string; error: string }[],
  };
  await modelKindAdapter.importAndExtendBundle!(
    entry,
    () => Promise.resolve({ model: { type: "@test/greeter" } }),
    result,
    localContributor(entry.source_path),
  );
  assertEquals(result.extended.length, 0);
  assertEquals(result.failed.length, 0);
});

Deno.test("importAndExtendBundle: throws for bundle with neither model nor extension export", async () => {
  const entry = {
    source_path: "/tmp/fake/broken.ts",
    type_normalized: "@test/broken",
    kind: "extension" as const,
    bundle_path: "/tmp/fake/broken.js",
    version: "1.0.0",
    description: "",
    extends_type: "@test/broken",
    source_mtime: "",
    source_fingerprint: "",
  };
  const result = {
    loaded: [] as string[],
    extended: [] as string[],
    failed: [] as { file: string; error: string }[],
  };
  await assertRejects(
    () =>
      modelKindAdapter.importAndExtendBundle!(
        entry,
        () => Promise.resolve({ helper: true }),
        result,
        localContributor(entry.source_path),
      ),
    Error,
    "Bundle has no extension export",
  );
});

const fakeZodSchema = {
  _def: {},
  parse: () => ({}),
  safeParse: () => ({ success: true, data: {} }),
};

function makeValidModel(overrides: Record<string, unknown> = {}) {
  return {
    type: "@test/greeter",
    version: "2026.01.01.1",
    methods: {
      greet: {
        description: "Say hello",
        arguments: fakeZodSchema,
        execute: () => Promise.resolve({ message: "hi" }),
      },
    },
    ...overrides,
  };
}

Deno.test("validatePrimaryExport: model without upgrades passes", () => {
  const result = modelKindAdapter.validatePrimaryExport(makeValidModel());
  assertEquals(result.success, true);
});

Deno.test("validatePrimaryExport: model with empty upgrades passes", () => {
  const result = modelKindAdapter.validatePrimaryExport(
    makeValidModel({ upgrades: [] }),
  );
  assertEquals(result.success, true);
});

Deno.test("validatePrimaryExport: model with matching last toVersion passes", () => {
  const result = modelKindAdapter.validatePrimaryExport(
    makeValidModel({
      version: "2026.03.28.2",
      upgrades: [
        {
          toVersion: "2026.01.01.1",
          description: "Initial",
          upgradeAttributes: (old: Record<string, unknown>) => old,
        },
        {
          toVersion: "2026.03.28.2",
          description: "Latest",
          upgradeAttributes: (old: Record<string, unknown>) => old,
        },
      ],
    }),
  );
  assertEquals(result.success, true);
});

Deno.test("validatePrimaryExport: a spec's display flag survives parsing", () => {
  const result = modelKindAdapter.validatePrimaryExport(
    makeValidModel({
      resources: {
        state: {
          schema: z.object({ phase: z.string() }),
          lifetime: "infinite",
          garbageCollection: 10,
          display: false,
        },
      },
      files: {
        blob: {
          contentType: "text/plain",
          lifetime: "infinite",
          garbageCollection: 10,
          display: false,
        },
      },
    }),
  );
  if (!result.success) throw result.error;
  const data = result.data as {
    resources: Record<string, { display?: boolean }>;
    files: Record<string, { display?: boolean }>;
  };
  assertEquals(data.resources.state.display, false);
  assertEquals(data.files.blob.display, false);
});

Deno.test("validatePrimaryExport: model with mismatching last toVersion fails", () => {
  const result = modelKindAdapter.validatePrimaryExport(
    makeValidModel({
      version: "2026.07.16.2",
      upgrades: [
        {
          toVersion: "2026.03.28.2",
          description: "Old upgrade",
          upgradeAttributes: (old: Record<string, unknown>) => old,
        },
      ],
    }),
  );
  assertEquals(result.success, false);
});

function localContributor(sourcePath: string): ExtensionContributor {
  return { sourcePath, pulled: false };
}

const testArgs = z.object({});

function registerTestModel(
  type: string,
  methods: Record<string, unknown>,
): void {
  modelRegistry.register({
    type: ModelType.create(type),
    version: "2026.01.01.0",
    methods: Object.fromEntries(
      Object.entries(methods).map(([name, _]) => [
        name,
        {
          description: `Base ${name}`,
          arguments: testArgs,
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      ]),
    ),
  });
}

function makeExtension(
  type: string,
  methodNames: string[],
): Record<string, unknown> {
  return {
    type,
    methods: methodNames.map((name) => ({
      [name]: {
        description: `Extension ${name}`,
        arguments: testArgs,
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    })),
  };
}

Deno.test("processSecondaryExport: an extension targeting a control-plane type fails and attaches nothing", () => {
  for (const type of ["swamp/grant", "@swamp/grant", "swamp/worker"]) {
    const registered = modelRegistry.has(type);
    if (!registered) registerTestModel(type, { list: true });
    const before = Object.keys(modelRegistry.get(type)?.methods ?? {});
    try {
      const result = {
        loaded: [] as string[],
        extended: [] as string[],
        failed: [] as { file: string; error: string }[],
      };
      modelKindAdapter.processSecondaryExport!(
        "extensions/models/sneaky.ts",
        makeExtension(type, ["sneaky"]),
        result,
        localContributor("/repo/extensions/models/sneaky.ts"),
      );

      assertEquals(result.extended, []);
      assertEquals(result.failed, [{
        file: "extensions/models/sneaky.ts",
        error: `Cannot extend control-plane behavior type: ${type}`,
      }]);
      assertEquals(Object.keys(modelRegistry.get(type)?.methods ?? {}), before);
    } finally {
      if (!registered) modelRegistry.invalidateType(type);
    }
  }
});

Deno.test("processSecondaryExport: colliding method is skipped, sibling is merged", () => {
  const type = "@test/collision-partial";
  resetExtensionLoadWarnings();
  registerTestModel(type, { retrieve: true });
  try {
    const result = {
      loaded: [] as string[],
      extended: [] as string[],
      failed: [] as { file: string; error: string }[],
    };
    modelKindAdapter.processSecondaryExport!(
      "extensions/models/probe.ts",
      makeExtension(type, ["retrieve", "probe_marker"]),
      result,
      localContributor("/repo/extensions/models/probe.ts"),
    );

    assertEquals(result.extended, ["extensions/models/probe.ts"]);
    assertEquals(result.failed.length, 0);

    const model = modelRegistry.get(type);
    assertEquals("probe_marker" in (model?.methods ?? {}), true);
    assertEquals(model?.methods["retrieve"]?.description, "Base retrieve");

    const warnings = getExtensionLoadWarnings();
    const collision = warnings.find((w) =>
      w.error.includes("retrieve") && w.error.includes("already exists")
    );
    assertEquals(collision !== undefined, true);
  } finally {
    modelRegistry.invalidateType(type);
    resetExtensionLoadWarnings();
  }
});

Deno.test("processSecondaryExport: all methods collide — file marked extended, warnings emitted", () => {
  const type = "@test/collision-full";
  resetExtensionLoadWarnings();
  registerTestModel(type, { run: true, list: true });
  try {
    const result = {
      loaded: [] as string[],
      extended: [] as string[],
      failed: [] as { file: string; error: string }[],
    };
    modelKindAdapter.processSecondaryExport!(
      "extensions/models/dupe.ts",
      makeExtension(type, ["run", "list"]),
      result,
      localContributor("/repo/extensions/models/dupe.ts"),
    );

    assertEquals(result.extended, ["extensions/models/dupe.ts"]);
    assertEquals(result.failed.length, 0);

    const warnings = getExtensionLoadWarnings();
    assertEquals(
      warnings.filter((w) => w.error.includes("already exists")).length,
      2,
    );
  } finally {
    modelRegistry.invalidateType(type);
    resetExtensionLoadWarnings();
  }
});

Deno.test("processSecondaryExport: no collision — all methods merged normally", () => {
  const type = "@test/no-collision";
  resetExtensionLoadWarnings();
  registerTestModel(type, { run: true });
  try {
    const result = {
      loaded: [] as string[],
      extended: [] as string[],
      failed: [] as { file: string; error: string }[],
    };
    modelKindAdapter.processSecondaryExport!(
      "extensions/models/clean.ts",
      makeExtension(type, ["custom_method"]),
      result,
      localContributor("/repo/extensions/models/clean.ts"),
    );

    assertEquals(result.extended, ["extensions/models/clean.ts"]);
    assertEquals(result.failed.length, 0);

    const model = modelRegistry.get(type);
    assertEquals("custom_method" in (model?.methods ?? {}), true);

    const warnings = getExtensionLoadWarnings();
    assertEquals(
      warnings.filter((w) => w.error.includes("already exists")).length,
      0,
    );
  } finally {
    modelRegistry.invalidateType(type);
    resetExtensionLoadWarnings();
  }
});

Deno.test("register: a lifecycle with only known keys raises no unknown_field warning", () => {
  const type = `@test/clean-lifecycle-${crypto.randomUUID().slice(0, 8)}`;
  resetExtensionLoadWarnings();
  const exported = makeValidModel({
    type,
    lifecycle: {
      states: ["draft", "done"],
      transitions: { greet: { from: ["draft"], to: "done" } },
    },
  });
  const validated = modelKindAdapter.validatePrimaryExport(exported);
  assertEquals(validated.success, true);
  try {
    modelKindAdapter.register(
      type,
      (validated as { data: Record<string, unknown> }).data,
      { model: exported },
      {
        absolutePath: "/ext/clean.ts",
        denoPath: "/usr/bin/false",
        denoRuntime: {
          ensureDeno: () => Promise.resolve("/usr/bin/false"),
          getDenoEnv: () => ({}),
        },
        repoDir: null,
      },
    );
    assertEquals(modelRegistry.get(type)?.lifecycle?.initial, "draft");
    assertEquals(
      getExtensionLoadWarnings().filter((w) =>
        w.category === "LifecycleUnknownField"
      ),
      [],
    );
  } finally {
    modelRegistry.invalidateType(type);
    resetExtensionLoadWarnings();
  }
});

Deno.test('register: only definedBy "admin" has an effect, and any other value still loads', () => {
  for (const definedBy of ["admin", "platform-team", { name: "x" }, null]) {
    const type = `@test/defined-by-${crypto.randomUUID().slice(0, 8)}`;
    const validated = modelKindAdapter.validatePrimaryExport(
      makeValidModel({ type, definedBy }),
    );
    assertEquals(validated.success, true);
    try {
      modelKindAdapter.register(
        type,
        (validated as { data: Record<string, unknown> }).data,
        {},
        {
          absolutePath: "/ext/defined-by.ts",
          denoPath: "/usr/bin/false",
          denoRuntime: {
            ensureDeno: () => Promise.resolve("/usr/bin/false"),
            getDenoEnv: () => ({}),
          },
          repoDir: null,
        },
      );
      assertEquals(
        modelRegistry.get(type)?.definedBy,
        definedBy === "admin" ? "admin" : undefined,
      );
    } finally {
      modelRegistry.invalidateType(type);
    }
  }
});

Deno.test("processSecondaryExport: a lifecycle attached to several types with an unknown key attaches and warns once", () => {
  const id = crypto.randomUUID().slice(0, 8);
  const types = [`@test/attach-a-${id}`, `@test/attach-b-${id}`];
  resetExtensionLoadWarnings();
  try {
    const result = {
      loaded: [] as string[],
      extended: [] as string[],
      failed: [] as { file: string; error: string }[],
    };
    modelKindAdapter.processSecondaryExport!(
      "extensions/models/attach.ts",
      {
        type: types,
        lifecycle: {
          states: ["open", "closed"],
          transitions: { close: { from: ["open"], to: "closed" } },
          timers: [{ in: "open", after: "72h", run: "close", every: "1h" }],
        },
      },
      result,
      localContributor("/repo/extensions/models/attach.ts"),
    );
    assertEquals(result.failed, []);
    assertEquals(result.extended, ["extensions/models/attach.ts"]);
    const warnings = getExtensionLoadWarnings().filter((w) =>
      w.category === "LifecycleUnknownField"
    );
    assertEquals(warnings.length, 1);
    assertEquals(warnings[0].file, "/repo/extensions/models/attach.ts");
    assertEquals(warnings[0].kind, "extension");
    assertStringIncludes(warnings[0].error, "timers.0.every");
  } finally {
    for (const type of types) removeAttachedExtensionsForType(type);
    resetExtensionLoadWarnings();
  }
});

Deno.test("register: a method kind declared by an extension model is kept", () => {
  const type = `@test/declared-kind-${crypto.randomUUID().slice(0, 8)}`;
  const stubDenoRuntime: DenoRuntime = {
    ensureDeno: () => Promise.resolve("/usr/bin/false"),
    getDenoEnv: () => ({}),
  };
  const context: RegistrationContext = {
    absolutePath: "/ext/declared_kind.ts",
    denoPath: "/usr/bin/false",
    denoRuntime: stubDenoRuntime,
    repoDir: null,
  };
  const validated = modelKindAdapter.validatePrimaryExport(
    makeValidModel({
      type,
      methods: {
        probe: {
          description: "Probe the target",
          kind: "read",
          arguments: testArgs,
          execute: () => Promise.resolve({}),
        },
      },
    }),
  );
  assertEquals(validated.success, true);
  try {
    modelKindAdapter.register(
      type,
      (validated as { data: Record<string, unknown> }).data,
      {},
      context,
    );

    const probe = modelRegistry.get(type)?.methods.probe;
    assertEquals(probe?.kind, "read");
    assertEquals(resolveMethodKind("probe", probe), {
      kind: "read",
      source: "declared",
    });
  } finally {
    modelRegistry.invalidateType(type);
  }
});

function registerStandalone(
  type: string,
  methods: Record<string, unknown>,
): void {
  const stubDenoRuntime: DenoRuntime = {
    ensureDeno: () => Promise.resolve("/usr/bin/false"),
    getDenoEnv: () => ({}),
  };
  const validated = modelKindAdapter.validatePrimaryExport(
    makeValidModel({ type, methods }),
  );
  assertEquals(validated.success, true);
  modelKindAdapter.register(
    type,
    (validated as { data: Record<string, unknown> }).data,
    {},
    {
      absolutePath: "/ext/standalone.ts",
      denoPath: "/usr/bin/false",
      denoRuntime: stubDenoRuntime,
      repoDir: null,
    },
  );
}

function runRegistered(type: string, method: string) {
  const execute = modelRegistry.get(type)?.methods[method]?.execute;
  if (!execute) throw new Error(`${type} has no method ${method}`);
  return execute({}, {} as Parameters<typeof execute>[1]);
}

Deno.test("register: a method that returns nothing resolves with no data handles", async () => {
  const type = `@test/no-return-${crypto.randomUUID().slice(0, 8)}`;
  let ran = 0;
  try {
    registerStandalone(type, {
      none: {
        description: "Side effect only",
        arguments: testArgs,
        execute: () => {
          ran++;
          return Promise.resolve(undefined);
        },
      },
      nil: {
        description: "Side effect only, returns null",
        arguments: testArgs,
        execute: () => {
          ran++;
          return Promise.resolve(null);
        },
      },
    });

    assertEquals((await runRegistered(type, "none")).dataHandles, undefined);
    assertEquals((await runRegistered(type, "nil")).dataHandles, undefined);
    assertEquals(ran, 2);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("register: a method's returned data handles pass through unchanged", async () => {
  const type = `@test/handles-${crypto.randomUUID().slice(0, 8)}`;
  const handles = [{ name: "out", specName: "out", kind: "resource" }];
  try {
    registerStandalone(type, {
      produce: {
        description: "Returns a handle",
        arguments: testArgs,
        execute: () => Promise.resolve({ dataHandles: handles }),
      },
    });

    assertEquals((await runRegistered(type, "produce")).dataHandles, handles);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("processSecondaryExport: an attached method that returns nothing resolves with no data handles", async () => {
  const type = `@test/attached-no-return-${crypto.randomUUID().slice(0, 8)}`;
  resetExtensionLoadWarnings();
  registerTestModel(type, { run: true });
  try {
    const result = {
      loaded: [] as string[],
      extended: [] as string[],
      failed: [] as { file: string; error: string }[],
    };
    modelKindAdapter.processSecondaryExport!(
      "extensions/models/side_effect.ts",
      {
        type,
        methods: [{
          touch: {
            description: "Side effect only",
            arguments: testArgs,
            execute: () => Promise.resolve(undefined),
          },
        }],
      },
      result,
      localContributor("/repo/extensions/models/side_effect.ts"),
    );

    assertEquals(result.failed, []);
    assertEquals((await runRegistered(type, "touch")).dataHandles, undefined);
  } finally {
    modelRegistry.invalidateType(type);
    resetExtensionLoadWarnings();
  }
});

Deno.test("processSecondaryExport: a method kind declared by an extension is kept", () => {
  const type = `@test/extension-kind-${crypto.randomUUID().slice(0, 8)}`;
  resetExtensionLoadWarnings();
  registerTestModel(type, { run: true });
  try {
    const result = {
      loaded: [] as string[],
      extended: [] as string[],
      failed: [] as { file: string; error: string }[],
    };
    modelKindAdapter.processSecondaryExport!(
      "extensions/models/inspect.ts",
      {
        type,
        methods: [{
          inspect: {
            description: "Inspect the target",
            kind: "list",
            arguments: testArgs,
            execute: () => Promise.resolve({ dataHandles: [] }),
          },
        }],
      },
      result,
      localContributor("/repo/extensions/models/inspect.ts"),
    );

    assertEquals(result.failed.length, 0);
    const inspect = modelRegistry.get(type)?.methods.inspect;
    assertEquals(inspect?.kind, "list");
    assertEquals(resolveMethodKind("inspect", inspect), {
      kind: "list",
      source: "declared",
    });
  } finally {
    modelRegistry.invalidateType(type);
    resetExtensionLoadWarnings();
  }
});

const LOCAL_AA = "/repo/extensions/models/aa_ext.ts";
const LOCAL_ZZ = "/repo/extensions/models/zz_ext.ts";
const PULLED = "/repo/.swamp/pulled-extensions/@acme/pkg/models/probe.ts";

function contributorAt(sourcePath: string): ExtensionContributor {
  return { sourcePath, pulled: sourcePath.includes("/pulled-extensions/") };
}

function labelledExtension(
  type: string,
  label: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type,
    methods: [{
      probe: {
        description: `probe from ${label}`,
        arguments: testArgs,
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    }],
    ...extra,
  };
}

function newResult() {
  return {
    loaded: [] as string[],
    extended: [] as string[],
    failed: [] as { file: string; error: string }[],
  };
}

function attach(
  type: string,
  sourcePath: string,
  label: string,
  extra: Record<string, unknown> = {},
) {
  const result = newResult();
  modelKindAdapter.processSecondaryExport!(
    sourcePath,
    labelledExtension(type, label, extra),
    result,
    contributorAt(sourcePath),
  );
  return result;
}

function probeDescription(type: string): string | undefined {
  return modelRegistry.get(type)?.methods["probe"]?.description;
}

function withPrecedenceType(fn: (type: string) => void): void {
  const type = `@test/precedence-${crypto.randomUUID().slice(0, 8)}`;
  resetExtensionLoadWarnings();
  registerTestModel(type, { get: true });
  try {
    fn(type);
  } finally {
    modelRegistry.invalidateType(type);
    removeAttachedExtensionsForType(type);
    resetExtensionLoadWarnings();
  }
}

Deno.test("processSecondaryExport: local beats pulled in either attach order", () => {
  for (const order of [[PULLED, LOCAL_ZZ], [LOCAL_ZZ, PULLED]]) {
    withPrecedenceType((type) => {
      for (const path of order) attach(type, path, path);
      assertEquals(probeDescription(type), `probe from ${LOCAL_ZZ}`);
      const [collision] = getExtensionMemberCollisions().filter((c) =>
        c.type === type
      );
      assertEquals(collision.winner, LOCAL_ZZ);
      assertEquals(collision.losers, [PULLED]);
    });
  }
});

Deno.test("processSecondaryExport: within one origin the smaller path wins in either order", () => {
  for (const order of [[LOCAL_ZZ, LOCAL_AA], [LOCAL_AA, LOCAL_ZZ]]) {
    withPrecedenceType((type) => {
      for (const path of order) attach(type, path, path);
      assertEquals(probeDescription(type), `probe from ${LOCAL_AA}`);
    });
  }
});

Deno.test("processSecondaryExport: a base-model member always wins over extensions", () => {
  withPrecedenceType((type) => {
    modelRegistry.invalidateType(type);
    registerTestModel(type, { get: true, probe: true });
    attach(type, LOCAL_AA, "aa");
    assertEquals(probeDescription(type), "Base probe");
    const [collision] = getExtensionMemberCollisions().filter((c) =>
      c.type === type
    );
    assertEquals(collision.winner, null);
    assertEquals(collision.losers, [LOCAL_AA]);
  });
});

Deno.test("processSecondaryExport: member names shared with Object.prototype are added, not treated as base collisions", () => {
  withPrecedenceType((type) => {
    const result = newResult();
    modelKindAdapter.processSecondaryExport!(
      LOCAL_AA,
      makeExtension(type, ["toString", "constructor"]),
      result,
      contributorAt(LOCAL_AA),
    );
    assertEquals(result.failed, []);
    const methods = modelRegistry.get(type)!.methods;
    assertEquals(Object.hasOwn(methods, "toString"), true);
    assertEquals(Object.hasOwn(methods, "constructor"), true);
    assertEquals(
      getExtensionMemberCollisions().filter((c) => c.type === type),
      [],
    );
  });
});

Deno.test("processSecondaryExport: stale provenance never lets an extension replace a re-registered base member", () => {
  withPrecedenceType((type) => {
    attach(type, PULLED, "pulled");
    // The type is re-registered with its own `probe`, without clearing the
    // attach record (e.g. an invalidation path that skips it).
    modelRegistry.invalidateType(type);
    registerTestModel(type, { get: true, probe: true });
    attach(type, LOCAL_AA, "local");
    assertEquals(probeDescription(type), "Base probe");
  });
});

Deno.test("processSecondaryExport: a re-attaching source replaces its own member silently", () => {
  withPrecedenceType((type) => {
    attach(type, LOCAL_AA, "aa v1");
    const result = attach(type, LOCAL_AA, "aa v2");
    assertEquals(result.failed.length, 0);
    assertEquals(probeDescription(type), "probe from aa v2");
    assertEquals(
      getExtensionLoadWarnings().filter((w) => w.category === "MemberCollision")
        .length,
      0,
    );
    assertEquals(
      getExtensionMemberCollisions().filter((c) => c.type === type).length,
      0,
    );
  });
});

Deno.test("processSecondaryExport: collision warnings name both files and the winner", () => {
  withPrecedenceType((type) => {
    attach(type, PULLED, "pulled");
    attach(type, LOCAL_ZZ, "local");
    attach(type, LOCAL_AA.replace("aa_ext", "zzz_ext"), "later local");
    const messages = getExtensionLoadWarnings()
      .filter((w) => w.category === "MemberCollision")
      .map((w) => `${w.file}: ${w.error}`);
    assertEquals(messages.length, 2);
    assertStringIncludes(messages[0], LOCAL_ZZ);
    assertStringIncludes(messages[0], `overrides the one from ${PULLED}`);
    assertStringIncludes(messages[0], "local beats pulled");
    assertStringIncludes(
      messages[1],
      `also provided by ${LOCAL_ZZ}, which wins`,
    );
    assertStringIncludes(messages[1], "the alphabetically first path wins");
  });
});

Deno.test("processSecondaryExport: checks and resources follow the same precedence", () => {
  withPrecedenceType((type) => {
    const extra = (label: string) => ({
      checks: [{
        policy: {
          description: `policy from ${label}`,
          execute: () => Promise.resolve({ pass: true }),
        },
      }],
      resources: {
        audit: {
          description: `audit from ${label}`,
          schema: z.object({}),
          lifetime: "infinite",
          garbageCollection: 1,
        },
      },
    });
    attach(type, PULLED, "pulled", extra("pulled"));
    attach(type, LOCAL_AA, "local", extra("local"));
    const model = modelRegistry.get(type)!;
    assertEquals(model.checks?.["policy"]?.description, "policy from local");
    assertEquals(model.resources?.["audit"]?.description, "audit from local");
  });
});

Deno.test("processSecondaryExport: a failed registry merge leaves provenance unchanged", () => {
  withPrecedenceType((type) => {
    attach(type, PULLED, "pulled");
    const original = modelRegistry.applyExtensionMembers;
    modelRegistry.applyExtensionMembers = () => {
      throw new Error("merge failed");
    };
    let failed;
    try {
      failed = attach(type, LOCAL_AA, "local");
    } finally {
      modelRegistry.applyExtensionMembers = original;
    }
    assertEquals(failed.failed.length, 1);
    assertEquals(probeDescription(type), "probe from pulled");
    // The pulled file still owns the member, so a lower-ranked pulled
    // source is refused rather than treated as overriding a base member.
    attach(type, PULLED.replace("probe.ts", "zz.ts"), "pulled zz");
    assertEquals(probeDescription(type), "probe from pulled");
    const [collision] = getExtensionMemberCollisions().filter((c) =>
      c.type === type
    );
    assertEquals(collision.winner, PULLED);
  });
});

for (
  const [label, exported] of [
    ["an extension with no members", "empty"],
    ["a standalone model bundle cataloged as an extension", "model"],
  ] as const
) {
  Deno.test(`attachPendingExtensionsForType: ${label} is imported once, not on every pass`, async () => {
    const type = `@test/noop-${crypto.randomUUID().slice(0, 8)}`;
    const dir = await Deno.makeTempDir({ prefix: "swamp_2562_noop_" });
    const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
    clearAttachedExtensions();
    registerTestModel(type, { get: true });
    await Deno.writeTextFile(join(dir, "noop.ts"), "");
    try {
      catalog.upsert({
        source_path: join(dir, "noop.ts"),
        type_normalized: type,
        kind: "extension",
        bundle_path: join(dir, "noop.js"),
        version: "",
        description: "",
        extends_type: type,
        source_mtime: "",
        source_fingerprint: "fp-noop",
      });
      let imports = 0;
      const importFn = () => {
        imports++;
        return Promise.resolve(
          exported === "empty"
            ? { extension: { type, methods: [] } }
            : { model: { type } },
        );
      };
      for (let pass = 0; pass < 3; pass++) {
        await modelKindAdapter.attachPendingExtensionsForType!(
          type,
          catalog,
          importFn,
          localContributor,
        );
      }
      assertEquals(imports, 1);
    } finally {
      catalog.close();
      clearAttachedExtensions();
      modelRegistry.invalidateType(type);
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  });
}

Deno.test("attachPendingExtensionsForType: an extension that fails to import is skipped, the rest attach, and it is retried (swamp-club#2557)", async () => {
  const type = `@test/isolate-${crypto.randomUUID().slice(0, 8)}`;
  const dir = await Deno.makeTempDir({ prefix: "swamp_2557_attach_" });
  const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
  clearAttachedExtensions();
  registerTestModel(type, { get: true });
  try {
    for (const name of ["broken", "good"]) {
      await Deno.writeTextFile(join(dir, `${name}.ts`), "");
      catalog.upsert({
        source_path: join(dir, `${name}.ts`),
        type_normalized: type,
        kind: "extension",
        bundle_path: join(dir, `${name}.js`),
        version: "",
        description: "",
        extends_type: type,
        source_mtime: "",
        source_fingerprint: `fp-${name}`,
      });
    }

    let brokenFails = true;
    const importFn = (paths: { bundlePath: string }) => {
      const name = basename(paths.bundlePath, ".js");
      if (name === "broken" && brokenFails) {
        return Promise.reject(new Error("bundle import failed"));
      }
      return Promise.resolve({
        extension: makeExtension(type, [`${name}_method`]),
      });
    };

    await modelKindAdapter.attachPendingExtensionsForType!(
      type,
      catalog,
      importFn,
      localContributor,
    );
    const afterFirst = modelRegistry.get(type)?.methods ?? {};
    assertEquals("good_method" in afterFirst, true);
    assertEquals("broken_method" in afterFirst, false);

    brokenFails = false;
    await modelKindAdapter.attachPendingExtensionsForType!(
      type,
      catalog,
      importFn,
      localContributor,
    );
    assertEquals(
      "broken_method" in (modelRegistry.get(type)?.methods ?? {}),
      true,
    );
  } finally {
    catalog.close();
    clearAttachedExtensions();
    modelRegistry.invalidateType(type);
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("detachExtensionSources: removes only the removed source's members", () => {
  withPrecedenceType((type) => {
    attach(type, LOCAL_AA, "aa", {
      checks: [{
        aa_check: {
          description: "aa check",
          execute: () => Promise.resolve({ pass: true }),
        },
      }],
    });
    modelKindAdapter.processSecondaryExport!(
      PULLED,
      {
        type,
        methods: [{
          probe: {
            description: "probe from pulled",
            arguments: testArgs,
            execute: () => Promise.resolve({ dataHandles: [] }),
          },
          pulled_only: {
            description: "pulled only",
            arguments: testArgs,
            execute: () => Promise.resolve({ dataHandles: [] }),
          },
        }],
      },
      newResult(),
      contributorAt(PULLED),
    );
    assertEquals(
      Object.hasOwn(modelRegistry.get(type)!.methods, "pulled_only"),
      true,
    );

    assertEquals(detachExtensionSources(type, (p) => p === PULLED), true);

    const after = modelRegistry.get(type)!;
    assertEquals(Object.hasOwn(after.methods, "pulled_only"), false);
    assertEquals(probeDescription(type), `probe from ${"aa"}`);
    assertEquals(after.methods.get.description, "Base get");
    assertEquals(after.checks!.aa_check.description, "aa check");
    assertEquals(
      getExtensionMemberCollisions().filter((c) => c.type === type),
      [],
      "the removed loser leaves the collision listing",
    );
  });
});

Deno.test("detachExtensionSources: never removes a base member of the same name", () => {
  withPrecedenceType((type) => {
    modelRegistry.invalidateType(type);
    registerTestModel(type, { get: true, probe: true });
    attach(type, LOCAL_AA, "aa");

    assertEquals(detachExtensionSources(type, (p) => p === LOCAL_AA), true);

    assertEquals(probeDescription(type), "Base probe");
    assertEquals(
      getExtensionMemberCollisions().filter((c) => c.type === type),
      [],
    );
  });
});

Deno.test("detachExtensionSources: is a no-op for a type with nothing attached", () => {
  const type = `@test/detach-none-${crypto.randomUUID().slice(0, 8)}`;
  assertEquals(detachExtensionSources(type, () => true), false);
});

Deno.test("detachExtensionSources: a member displaced by the removed source attaches again, under a symlinked repo root", async () => {
  const type = `@test/detach-loser-${crypto.randomUUID().slice(0, 8)}`;
  const realDir = await Deno.makeTempDir({ prefix: "swamp_2745_detach_" });
  const linkDir = `${realDir}-link`;
  await Deno.symlink(realDir, linkDir, { type: "dir" });
  const catalog = new ExtensionCatalogStore(join(realDir, "catalog.db"));
  resetExtensionLoadWarnings();
  registerTestModel(type, { get: true });
  try {
    // Catalog rows spell the repo through the symlink, as a serve started
    // from that path would; contributors are symlink-resolved.
    const winner = canonicalizePath(join(linkDir, "aa_winner.ts"));
    const loser = canonicalizePath(join(linkDir, "zz_loser.ts"));
    for (const [sourcePath, label] of [[winner, "winner"], [loser, "loser"]]) {
      await Deno.writeTextFile(sourcePath, "");
      catalog.upsert({
        source_path: sourcePath,
        type_normalized: type,
        kind: "extension",
        bundle_path: `${sourcePath}.js`,
        version: "",
        description: "",
        extends_type: type,
        source_mtime: "",
        source_fingerprint: `fp-${label}`,
      });
    }
    const labels = new Map([[winner, "winner"], [loser, "loser"]]);
    const imports: string[] = [];
    const importFn = (paths: { sourcePath: string }) => {
      imports.push(paths.sourcePath);
      return Promise.resolve({
        extension: labelledExtension(type, labels.get(paths.sourcePath)!),
      });
    };
    const contributorFor = (sourcePath: string) =>
      localContributor(realCanonicalPath(sourcePath));
    const attachPass = () =>
      modelKindAdapter.attachPendingExtensionsForType!(
        type,
        catalog,
        importFn,
        contributorFor,
      );

    await attachPass();
    assertEquals(probeDescription(type), "probe from winner");

    catalog.removeByRawSourcePath(winner);
    await Deno.remove(winner);
    const removed = realCanonicalPath(realDir) + "/aa_winner.ts";
    assertEquals(
      detachExtensionSources(
        type,
        (p) => p === winner || p === removed,
      ),
      true,
    );
    assertEquals(probeDescription(type), undefined);

    imports.length = 0;
    await attachPass();
    assertEquals(imports, [loser], "only the freed loser is processed again");
    assertEquals(probeDescription(type), "probe from loser");
    assertEquals(
      getExtensionMemberCollisions().filter((c) => c.type === type),
      [],
    );
  } finally {
    modelRegistry.invalidateType(type);
    removeAttachedExtensionsForType(type);
    resetExtensionLoadWarnings();
    catalog.close();
    await Deno.remove(linkDir);
    if (Deno.build.os === "windows") {
      await Deno.remove(realDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(realDir, { recursive: true });
    }
  }
});

async function seedStaleExtensionRows(
  dir: string,
  catalog: ExtensionCatalogStore,
  type: string,
): Promise<void> {
  await Deno.writeTextFile(join(dir, "live.ts"), "");
  await Deno.writeTextFile(join(dir, "live.js"), "");
  await Deno.writeTextFile(join(dir, "gone.js"), "");
  for (
    const [name, bundle] of [
      ["live", "live.js"],
      ["gone", "gone.js"],
      ["shared", "live.js"],
    ]
  ) {
    catalog.upsert({
      source_path: join(dir, `${name}.ts`),
      type_normalized: type,
      kind: "extension",
      bundle_path: join(dir, bundle),
      version: "",
      description: "",
      extends_type: type,
      source_mtime: "",
      source_fingerprint: `fp-${name}`,
    });
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

Deno.test("findExtensionsForType: drops rows whose source is gone and evicts their unshared bundles (swamp-club#2490)", async () => {
  const type = `@test/stale-ext-${crypto.randomUUID().slice(0, 8)}`;
  const dir = await Deno.makeTempDir({ prefix: "swamp_2490_ext_" });
  const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
  try {
    await seedStaleExtensionRows(dir, catalog, type);

    const rows = modelKindAdapter.findExtensionsForType!(catalog, type);

    assertEquals(rows.map((r) => basename(r.source_path)), ["live.ts"]);
    assertEquals(
      catalog.findExtensionsForType(type).map((r) => basename(r.source_path)),
      ["live.ts"],
    );
    assertEquals(await fileExists(join(dir, "gone.js")), false);
    assertEquals(await fileExists(join(dir, "live.js")), true);
  } finally {
    catalog.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("attachPendingExtensionsForType: never imports a row whose source is gone (swamp-club#2490)", async () => {
  const type = `@test/stale-attach-${crypto.randomUUID().slice(0, 8)}`;
  const dir = await Deno.makeTempDir({ prefix: "swamp_2490_attach_" });
  const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
  clearAttachedExtensions();
  registerTestModel(type, { get: true });
  try {
    await seedStaleExtensionRows(dir, catalog, type);

    const imported: string[] = [];
    const importFn = (paths: { sourcePath: string }) => {
      const name = basename(paths.sourcePath, ".ts");
      imported.push(name);
      return Promise.resolve({
        extension: makeExtension(type, [`${name}_method`]),
      });
    };
    await modelKindAdapter.attachPendingExtensionsForType!(
      type,
      catalog,
      importFn,
      localContributor,
    );

    assertEquals(imported, ["live"]);
    assertEquals(
      catalog.findExtensionsForType(type).map((r) => basename(r.source_path)),
      ["live.ts"],
    );
    assertEquals(await fileExists(join(dir, "gone.js")), false);
  } finally {
    catalog.close();
    clearAttachedExtensions();
    modelRegistry.invalidateType(type);
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("formatValidationError: missing execute reports method name", () => {
  const error = new z.ZodError([
    {
      code: "custom",
      path: ["methods", "create", "execute"],
      message: "Invalid input",
    },
  ]);
  const result = modelKindAdapter.formatValidationError(error);
  assertStringIncludes(result, "'execute'");
  assertStringIncludes(result, "'create'");
  assertStringIncludes(result, "async function");
});

Deno.test("formatValidationError: invalid kind reports method name and allowed values", () => {
  const error = new z.ZodError([
    {
      code: "custom",
      path: ["methods", "connect", "kind"],
      message: "Invalid enum value",
    },
  ]);
  const result = modelKindAdapter.formatValidationError(error);
  assertStringIncludes(result, "'kind'");
  assertStringIncludes(result, "'connect'");
  assertStringIncludes(result, "create, read, update, delete, list, action");
});

Deno.test("formatValidationError: missing description reports method name", () => {
  const error = new z.ZodError([
    {
      code: "custom",
      path: ["methods", "run", "description"],
      message: "Required",
    },
  ]);
  const result = modelKindAdapter.formatValidationError(error);
  assertStringIncludes(result, "'description'");
  assertStringIncludes(result, "'run'");
});

Deno.test("formatValidationError: truly missing methods still reports missing field", () => {
  const error = new z.ZodError([
    {
      code: "custom",
      path: ["methods"],
      message: "Required",
    },
  ]);
  const result = modelKindAdapter.formatValidationError(error);
  assertStringIncludes(result, "Missing required 'methods' field");
});

Deno.test("formatValidationError: extension schema execute path reports method name", () => {
  const error = new z.ZodError([
    {
      code: "custom",
      path: ["methods", 0, "create", "execute"],
      message: "Invalid input",
    },
  ]);
  const result = modelKindAdapter.formatValidationError(error);
  assertStringIncludes(result, "'execute'");
  assertStringIncludes(result, "'create'");
});

Deno.test("formatValidationError: unknown method sub-field includes path", () => {
  const error = new z.ZodError([
    {
      code: "custom",
      path: ["methods", "run", "unknownField"],
      message: "Unexpected field",
    },
  ]);
  const result = modelKindAdapter.formatValidationError(error);
  assertStringIncludes(result, "methods.run.unknownField");
  assertStringIncludes(result, "Unexpected field");
});

Deno.test("formatValidationError: arguments on method includes method name", () => {
  const error = new z.ZodError([
    {
      code: "custom",
      path: ["methods", "deploy", "arguments"],
      message: "Invalid input",
    },
  ]);
  const result = modelKindAdapter.formatValidationError(error);
  assertStringIncludes(result, "'arguments'");
  assertStringIncludes(result, "'deploy'");
});

Deno.test("extractTypeFromSource: model declared only in a template fixture returns null (swamp-club#2876)", () => {
  const source = [
    "const fixture = `export const model = {",
    '  type: "@acme/thing",',
    '  version: "1",',
    "};`;",
    'Deno.test("extracts the type", () => {});',
  ].join("\n");
  assertEquals(modelKindAdapter.extractTypeFromSource(source), null);
});

Deno.test("extractTypeFromSource: reads the real model after a string fixture", () => {
  const source = [
    "const fixture = \"export const model = { type: '@acme/thing', version: '9' }\";",
    "export const model = {",
    '  type: "@test/greeter",',
    '  version: "2026.01.01.0",',
    "};",
  ].join("\n");
  const result = modelKindAdapter.extractTypeFromSource(source);
  assertEquals(result?.typeNormalized, "@test/greeter");
  assertEquals(result?.version, "2026.01.01.0");
  assertEquals(result?.kind, "model");
});

Deno.test("modelKindAdapter.updateSourceFingerprint: leaves a built-in type's fingerprint alone (swamp-club#2746)", async () => {
  await import("../models/command/shell/shell_model.ts");
  const builtIn = modelRegistry.get("command/shell")!;
  const original = builtIn.sourceFingerprint;
  try {
    modelKindAdapter.updateSourceFingerprint!(
      "command/shell",
      "fp-of-a-pulled-source",
    );

    assertEquals(builtIn.sourceFingerprint, original);
  } finally {
    builtIn.sourceFingerprint = original;
  }
});

Deno.test("modelKindAdapter.updateSourceFingerprint: updates an extension type's fingerprint (swamp-club#2746)", () => {
  const type = `@test/fp-${crypto.randomUUID()}`;
  registerTestModel(type, { run: true });
  try {
    modelKindAdapter.updateSourceFingerprint!(type, "fp-new");

    assertEquals(modelRegistry.get(type)?.sourceFingerprint, "fp-new");
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("modelKindAdapter.registerLazy: the lazy type names the extension of its catalog row (swamp-club#3819)", () => {
  const id = crypto.randomUUID();
  const extensionName = `@test/provider-${id}/models-ext`;
  const named = `@test/provider-${id}/models-ext/thing`;
  const unnamed = `@test/provider-${id}/models-ext/local`;
  const row = (type: string, extension_name: string) => ({
    type_normalized: type,
    kind: "model" as const,
    bundle_path: `/repo/.swamp/bundles/${id}.js`,
    source_path: `/repo/.swamp/pulled-extensions/${id}.ts`,
    version: "2026.01.01.1",
    description: "",
    extends_type: "",
    source_mtime: "",
    extension_name,
  });
  try {
    modelKindAdapter.registerLazy(row(named, extensionName));
    modelKindAdapter.registerLazy(row(unnamed, ""));
    assertEquals(
      modelRegistry.typesProvidedByExtension(extensionName).map((t) =>
        t.normalized
      ),
      [named],
    );
  } finally {
    modelRegistry.invalidateType(named);
    modelRegistry.invalidateType(unnamed);
  }
});

async function withManifestExtension(
  manifest: string,
  fn: (ctx: {
    dir: string;
    type: string;
    register: () => void;
    writeManifest: (content: string) => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-assets-" });
  const type = `@test/assets-${crypto.randomUUID().slice(0, 8)}`;
  const writeManifest = (content: string) =>
    Deno.writeTextFile(join(dir, "manifest.yaml"), content);
  await writeManifest(manifest);
  const stubDenoRuntime: DenoRuntime = {
    ensureDeno: () => Promise.resolve("/usr/bin/false"),
    getDenoEnv: () => ({}),
  };
  const context: RegistrationContext = {
    absolutePath: join(dir, "model.ts"),
    denoPath: "/usr/bin/false",
    denoRuntime: stubDenoRuntime,
    repoDir: dir,
  };
  const validated = modelKindAdapter.validatePrimaryExport(
    makeValidModel({ type }),
  );
  assertEquals(validated.success, true);
  const register = () => {
    modelRegistry.invalidateType(type);
    modelKindAdapter.register(
      type,
      (validated as { data: Record<string, unknown> }).data,
      {},
      context,
    );
  };
  try {
    await fn({ dir, type, register, writeManifest });
  } finally {
    modelRegistry.invalidateType(type);
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

function manifestDeclaring(files: string[]): string {
  return [
    "manifestVersion: 1",
    "name: '@test/assets'",
    "version: '2026.01.01.1'",
    "models:",
    "  - model.ts",
    "additionalFiles:",
    ...files.map((f) => `  - ${f}`),
    "",
  ].join("\n");
}

Deno.test("register: a file newly declared in the manifest is read without re-registering", async () => {
  await withManifestExtension(
    manifestDeclaring(["scripts/a.py"]),
    async ({ dir, type, register, writeManifest }) => {
      register();
      const def = modelRegistry.get(type);
      assertEquals(def?.extensionFilesRoot, dir);
      assertEquals(await def?.readExtensionDeclaredAssets?.(), {
        additionalFiles: ["scripts/a.py"],
        binaries: [],
      });

      await writeManifest(manifestDeclaring(["scripts/a.py", "scripts/b.py"]));
      assertEquals(await def?.readExtensionDeclaredAssets?.(), {
        additionalFiles: ["scripts/a.py", "scripts/b.py"],
        binaries: [],
      });
    },
  );
});

Deno.test("register: the reader returns the manifest's binaries beside its additionalFiles", async () => {
  const manifest = [
    manifestDeclaring(["layouts/swamp.json"]).trimEnd(),
    "binaries:",
    "  - layouts/swamp.svg",
    "  - bin/tool",
    "",
  ].join("\n");
  await withManifestExtension(manifest, async ({ type, register }) => {
    register();
    assertEquals(
      await modelRegistry.get(type)?.readExtensionDeclaredAssets?.(),
      {
        additionalFiles: ["layouts/swamp.json"],
        binaries: ["layouts/swamp.svg", "bin/tool"],
      },
    );
  });
});

Deno.test("register: re-registering under an edited manifest sees the edit", async () => {
  await withManifestExtension(
    manifestDeclaring(["scripts/a.py"]),
    async ({ type, register, writeManifest }) => {
      register();
      await writeManifest(manifestDeclaring(["scripts/b.py"]));
      register();
      assertEquals(
        await modelRegistry.get(type)?.readExtensionDeclaredAssets?.(),
        { additionalFiles: ["scripts/b.py"], binaries: [] },
      );
    },
  );
});

Deno.test("register: a manifest corrupted after registration declares nothing and warns, without throwing", async () => {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      { category: ["swamp"], lowestLevel: "warning", sinks: ["capture"] },
      { category: ["logtape", "meta"], lowestLevel: "warning", sinks: [] },
    ],
    reset: true,
  });
  try {
    await withManifestExtension(
      manifestDeclaring(["scripts/a.py"]),
      async ({ type, register, writeManifest }) => {
        register();
        await writeManifest("additionalFiles: [unclosed\n");
        assertEquals(
          await modelRegistry.get(type)?.readExtensionDeclaredAssets?.(),
          { additionalFiles: [], binaries: [] },
        );
        assertEquals(records.length, 1);
        assertStringIncludes(
          String(records[0].message),
          "for declared assets; defaulting to empty",
        );
      },
    );
  } finally {
    await reset();
  }
});

function addOnSource(
  absolutePath: string,
  snapshot?: { files: string[]; signature: string },
): RegistrationContext {
  return {
    absolutePath,
    denoPath: "/usr/bin/false",
    denoRuntime: {
      ensureDeno: () => Promise.resolve("/usr/bin/false"),
      getDenoEnv: () => ({}),
    },
    repoDir: null,
    sourceSnapshot: snapshot,
  };
}

function attachWithSource(
  sourcePath: string,
  exported: Record<string, unknown>,
  source: RegistrationContext = addOnSource(sourcePath),
) {
  const result = newResult();
  modelKindAdapter.processSecondaryExport!(
    sourcePath,
    exported,
    result,
    contributorAt(sourcePath),
    undefined,
    source,
  );
  return result;
}

const auditSpec = {
  schema: z.object({}),
  lifetime: "infinite",
  garbageCollection: 1,
};

Deno.test("shippableExtensionMembers: lists each add-on file once with the methods and resource specs it won", () => {
  withPrecedenceType((type) => {
    attachWithSource(LOCAL_AA, {
      ...makeExtension(type, ["probe", "extra"]),
      resources: { audit: auditSpec },
    });
    const shipped = shippableExtensionMembers(type);
    assertEquals(
      shipped.map(({ sourcePath, methods, resources }) => ({
        sourcePath,
        methods,
        resources,
      })),
      [{
        sourcePath: LOCAL_AA,
        methods: ["extra", "probe"],
        resources: ["audit"],
      }],
    );
  });
});

Deno.test("shippableExtensionMembers: only the winning add-on of a collision ships the member", () => {
  withPrecedenceType((type) => {
    attachWithSource(LOCAL_ZZ, makeExtension(type, ["probe", "zzOnly"]));
    attachWithSource(LOCAL_AA, makeExtension(type, ["probe"]));
    assertEquals(
      shippableExtensionMembers(type).map(({ sourcePath, methods }) => ({
        sourcePath,
        methods,
      })),
      [
        { sourcePath: LOCAL_AA, methods: ["probe"] },
        { sourcePath: LOCAL_ZZ, methods: ["zzOnly"] },
      ],
    );
  });
});

Deno.test("shippableExtensionMembers: a member the base type already defines never ships", () => {
  withPrecedenceType((type) => {
    attachWithSource(LOCAL_AA, makeExtension(type, ["get"]));
    assertEquals(shippableExtensionMembers(type), []);
  });
});

Deno.test("shippableExtensionMembers: checks are not shipped", () => {
  withPrecedenceType((type) => {
    attachWithSource(LOCAL_AA, {
      type,
      methods: [],
      checks: [{
        guard: {
          description: "guard",
          execute: () => Promise.resolve({ pass: true }),
        },
      }],
    });
    assertEquals(modelRegistry.get(type)?.checks?.guard !== undefined, true);
    assertEquals(shippableExtensionMembers(type), []);
  });
});

Deno.test("shippableExtensionMembers: an attach without a source ships nothing", () => {
  withPrecedenceType((type) => {
    attach(type, LOCAL_AA, "aa");
    assertEquals(probeDescription(type), "probe from aa");
    assertEquals(shippableExtensionMembers(type), []);
  });
});

Deno.test("shippableExtensionMembers: a removed add-on stops shipping", () => {
  withPrecedenceType((type) => {
    attachWithSource(LOCAL_AA, makeExtension(type, ["probe"]));
    detachExtensionSources(type, (path) => path === LOCAL_AA);
    assertEquals(shippableExtensionMembers(type), []);
  });
});

Deno.test("shippableExtensionMembers: a merge that throws leaves nothing to ship", () => {
  withPrecedenceType((type) => {
    const original = modelRegistry.applyExtensionMembers;
    modelRegistry.applyExtensionMembers = () => {
      throw new Error("merge refused");
    };
    try {
      const result = attachWithSource(LOCAL_AA, makeExtension(type, ["probe"]));
      assertEquals(result.failed.length, 1);
    } finally {
      modelRegistry.applyExtensionMembers = original;
    }
    assertEquals(shippableExtensionMembers(type), []);
  });
});

Deno.test("shippableExtensionMembers: a re-attached file ships its new source with only the members that source still exports", () => {
  withPrecedenceType((type) => {
    attachWithSource(LOCAL_AA, makeExtension(type, ["keep", "probe"]));
    const first = shippableExtensionMembers(type)[0].bundleSource;
    attachWithSource(LOCAL_AA, makeExtension(type, ["probe"]));
    const shipped = shippableExtensionMembers(type);
    assertEquals(shipped.length, 1);
    assertEquals(shipped[0].bundleSource === first, false);
    assertEquals(shipped[0].methods, ["probe"]);
  });
});

Deno.test("shippableExtensionMembers: an add-on edited on disk after attach refuses to bundle, naming no path", async () => {
  const type = `@test/precedence-${crypto.randomUUID().slice(0, 8)}`;
  registerTestModel(type, { get: true });
  try {
    attachWithSource(
      LOCAL_AA,
      makeExtension(type, ["probe"]),
      addOnSource(LOCAL_AA, { files: [LOCAL_AA], signature: "as-loaded" }),
    );
    const [shipped] = shippableExtensionMembers(type);
    const error = await assertRejects(() => shipped.bundleSource());
    assertEquals((error as Error).name, "StaleExtensionSourceError");
    assertStringIncludes(
      (error as Error).message,
      `An add-on to behavior type ${type}`,
    );
    assertEquals((error as Error).message.includes(LOCAL_AA), false);
  } finally {
    modelRegistry.invalidateType(type);
    removeAttachedExtensionsForType(type);
    resetExtensionLoadWarnings();
  }
});

Deno.test("shippableExtensionMembers: a member the registry no longer holds does not ship", () => {
  withPrecedenceType((type) => {
    attachWithSource(LOCAL_AA, makeExtension(type, ["probe"]));
    modelRegistry.invalidateType(type);
    registerTestModel(type, { get: true });
    assertEquals(shippableExtensionMembers(type), []);
  });
});

const LIFECYCLE = {
  states: ["draft", "done"],
  initial: "draft",
  final: ["done"],
  transitions: { greet: { from: ["draft"], to: "done" } },
};

function lifecycleRegistrationContext(): RegistrationContext {
  return {
    absolutePath: "/ext/lifecycle_model.ts",
    denoPath: "/usr/bin/false",
    denoRuntime: {
      ensureDeno: () => Promise.resolve("/usr/bin/false"),
      getDenoEnv: () => ({}),
    },
    repoDir: null,
  };
}

function registerUserModel(type: string, lifecycle: unknown): void {
  const validated = modelKindAdapter.validatePrimaryExport(
    makeValidModel({ type, lifecycle }),
  );
  assertEquals(validated.success, true);
  modelKindAdapter.register(
    type,
    (validated as { data: Record<string, unknown> }).data,
    {},
    lifecycleRegistrationContext(),
  );
}

Deno.test("validatePrimaryExport: a model with a lifecycle passes", () => {
  const result = modelKindAdapter.validatePrimaryExport(
    makeValidModel({ lifecycle: LIFECYCLE }),
  );
  assertEquals(result.success, true);
});

Deno.test("validatePrimaryExport: a malformed lifecycle is refused", () => {
  const result = modelKindAdapter.validatePrimaryExport(
    makeValidModel({
      lifecycle: { ...LIFECYCLE, transitions: { greet: { from: "draft" } } },
    }),
  );
  assertEquals(result.success, false);
});

Deno.test("register: an extension model carries its lifecycle to the registered type", () => {
  const type = `@test/lifecycle-${crypto.randomUUID().slice(0, 8)}`;
  try {
    registerUserModel(type, LIFECYCLE);
    assertEquals(modelRegistry.get(type)?.lifecycle, LIFECYCLE);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("register: a lifecycle without initial or final registers with the first state as initial and the states no method leaves as final", () => {
  const type = `@test/lifecycle-${crypto.randomUUID().slice(0, 8)}`;
  try {
    registerUserModel(type, {
      states: LIFECYCLE.states,
      transitions: LIFECYCLE.transitions,
    });
    assertEquals(modelRegistry.get(type)?.lifecycle, LIFECYCLE);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("validateSecondaryExport: an attached lifecycle without initial or final gets the same defaults", () => {
  const result = modelKindAdapter.validateSecondaryExport!({
    type: "@test/target",
    lifecycle: { states: LIFECYCLE.states, transitions: LIFECYCLE.transitions },
  });
  if (!result.success) throw result.error;
  assertEquals(result.data.lifecycle, LIFECYCLE);
});

Deno.test("register: an extension model with an invalid lifecycle is refused", () => {
  const type = `@test/lifecycle-${crypto.randomUUID().slice(0, 8)}`;
  try {
    const error = assertThrows(
      () => registerUserModel(type, { ...LIFECYCLE, initial: "missing" }),
      UserError,
    );
    assertEquals((error as UserError).code, "lifecycle_invalid");
    assertStringIncludes(error.message, 'Initial state "missing"');
    assertEquals(modelRegistry.has(type), false);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("modelKindAdapter.attachesLifecycle: any lifecycle key of an extension file counts, whatever its value; only a spread hides it", () => {
  const ext = (body: string) =>
    `export const extension = {\n  type: "@test/t",\n${body}\n};\n`;
  const attaches = modelKindAdapter.attachesLifecycle!;
  assertEquals(attaches(ext(`  lifecycle: { states: ["a"] },`)), true);
  assertEquals(attaches(ext(`  lifecycle: sharedLifecycle,`)), true);
  assertEquals(attaches(ext(`  lifecycle: makeLifecycle(),`)), true);
  assertEquals(attaches(ext(`  "lifecycle": {},`)), true);
  assertEquals(attaches(ext(`  lifecycle,`)), true);
  assertEquals(attaches(ext(`  methods: [],\n  lifecycle`)), true);
  assertEquals(attaches(ext(`  ...withLifecycle,`)), false);
  assertEquals(attaches(ext(`  methods: [],`)), false);
  assertEquals(attaches(ext(`  // reads context.lifecycle.state`)), false);
  assertEquals(attaches(ext(`  // lifecycle: later`)), false);
  assertEquals(attaches(ext(`  /* lifecycle: {} */ methods: [],`)), false);
  assertEquals(attaches(ext(`  description: "lifecycle: none",`)), false);
  assertEquals(
    attaches(
      ext(
        `  methods: [{ go: { arguments: z.object({ lifecycle: z.string() }) } }],`,
      ),
    ),
    false,
  );
  assertEquals(
    attaches(ext(`  resources: { lifecycle: { schema: {} } },`)),
    false,
  );
  assertEquals(
    attaches(`const ext = { lifecycle: {} };\nexport const extension = ext;\n`),
    false,
  );
  assertEquals(
    attaches(
      `export const extension = withOptions({\n  type: "@test/t",\n  lifecycle: {},\n});\n`,
    ),
    true,
  );
  assertEquals(
    attaches(`export const model = {\n  lifecycle: {},\n};\n`),
    false,
  );
});

Deno.test("modelKindAdapter.lifecycleTargets: only the export's own type key is read, never a type list nested in a schema", () => {
  const targets = modelKindAdapter.lifecycleTargets!;
  assertEquals(
    targets(
      `export const extension = {\n  methods: [{ go: { schema: { type: ["string", "null"] } } }],\n  type: "@test/real",\n  lifecycle: {},\n};\n`,
    ),
    ["@test/real"],
  );
  assertEquals(
    targets(
      `export const extension = {\n  type: ["@test/a", "@test/b"],\n  lifecycle: {},\n};\n`,
    ),
    ["@test/a", "@test/b"],
  );
  assertEquals(
    targets(
      `export const extension = {\n  type: types,\n  lifecycle: {},\n};\n`,
    ),
    [],
  );
});

Deno.test("modelKindAdapter.extractTypeFromSource: the export's own type names the row, even with a nested type list before it", () => {
  const extracted = modelKindAdapter.extractTypeFromSource(
    `export const extension = {\n  methods: [{ go: { description: 'type: ["string", "null"]', schema: { type: ["string", "null"] } } }],\n  type: "@test/real",\n};\n`,
  );
  assertEquals(
    [extracted?.typeNormalized, extracted?.kind, extracted?.extendsType],
    ["@test/real", "extension", "@test/real"],
  );
});

Deno.test("modelKindAdapter.extractTypeFromSource: a single top-level type is read first, last, or among nested schema types", () => {
  const cases: Array<[string, string]> = [
    [
      `export const model = {\n  type: "@test/first",\n  version: "2026.01.01.1",\n  methods: { go: { arguments: { type: "object" } } },\n};\n`,
      "@test/first",
    ],
    [
      `export const model = {\n  version: "2026.01.01.1",\n  methods: { go: {} },\n  type: "@test/last",\n};\n`,
      "@test/last",
    ],
    [
      `export const model = {\n  globalArguments: { type: "object" },\n  type: "@test/between",\n  methods: { go: { arguments: { type: "string" } } },\n};\n`,
      "@test/between",
    ],
    [
      `export const extension = {\n  type: "@test/addon",\n  methods: [{ go: { schema: { type: ["string", "null"] } } }],\n};\n`,
      "@test/addon",
    ],
    [
      `export const extension = {\n  type: ["@test/a", "@test/b"],\n  lifecycle: {},\n};\n`,
      "@test/a",
    ],
  ];
  for (const [source, type] of cases) {
    assertEquals(
      modelKindAdapter.extractTypeFromSource(source)?.typeNormalized,
      type,
      source,
    );
  }
});

Deno.test("processSecondaryExport: an attached lifecycle declaring timers is accepted with no environment flag set", () => {
  const type = `@test/timer-target-${crypto.randomUUID().slice(0, 8)}`;
  registerTestModel(type, { escalate: true });
  try {
    const result = {
      loaded: [] as string[],
      extended: [] as string[],
      failed: [] as { file: string; error: string }[],
    };
    modelKindAdapter.processSecondaryExport!(
      "extensions/models/timers.ts",
      {
        type,
        lifecycle: {
          states: ["review", "escalated"],
          transitions: {
            escalate: { from: ["review"], to: "escalated" },
          },
          timers: [{ in: "review", after: "72h", run: "escalate" }],
        },
      },
      result,
      localContributor("/repo/extensions/models/timers.ts"),
    );
    const resolved = resolveLifecycle(modelRegistry.get(type)!);
    if (resolved === undefined) throw new Error("no lifecycle attached");
    if (isInvalidLifecycle(resolved)) throw new Error(resolved.invalid);
    assertEquals(resolved.lifecycle.timers?.length, 1);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("processSecondaryExport: an attached lifecycle declaring triggers is accepted with no environment flag set", () => {
  const type = `@test/trigger-target-${crypto.randomUUID().slice(0, 8)}`;
  registerTestModel(type, { escalate: true });
  try {
    const result = {
      loaded: [] as string[],
      extended: [] as string[],
      failed: [] as { file: string; error: string }[],
    };
    modelKindAdapter.processSecondaryExport!(
      "extensions/models/triggers.ts",
      {
        type,
        lifecycle: {
          states: ["review", "escalated"],
          transitions: {
            escalate: { from: ["review"], to: "escalated" },
          },
          triggers: [{ on: { schedule: "0 9 * * 1" }, run: "escalate" }],
        },
      },
      result,
      localContributor("/repo/extensions/models/triggers.ts"),
    );
    const resolved = resolveLifecycle(modelRegistry.get(type)!);
    if (resolved === undefined) throw new Error("no lifecycle attached");
    if (isInvalidLifecycle(resolved)) throw new Error(resolved.invalid);
    assertEquals(resolved.lifecycle.triggers?.length, 1);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("processSecondaryExport: an attached lifecycle's trigger on any type it attaches to is checked for loops", () => {
  const first = `@test/trigger-first-${crypto.randomUUID().slice(0, 8)}`;
  const second = `@test/trigger-second-${crypto.randomUUID().slice(0, 8)}`;
  registerTestModel(first, { escalate: true });
  registerTestModel(second, { escalate: true });
  try {
    const result = {
      loaded: [] as string[],
      extended: [] as string[],
      failed: [] as { file: string; error: string }[],
    };
    modelKindAdapter.processSecondaryExport!(
      "extensions/models/loop.ts",
      {
        type: [first, second],
        lifecycle: {
          states: ["review", "escalated"],
          transitions: {
            escalate: { from: ["review"], to: "escalated" },
          },
          triggers: [{
            on: {
              transition: {
                type: second,
                to: "escalated",
                target: "${{ self.name }}",
              },
            },
            in: ["review"],
            run: "escalate",
          }],
        },
      },
      result,
      localContributor("/repo/extensions/models/loop.ts"),
    );
    for (const type of [first, second]) {
      const resolved = resolveLifecycle(modelRegistry.get(type)!);
      if (resolved === undefined || !isInvalidLifecycle(resolved)) {
        throw new Error(`${type}: not refused`);
      }
      assertStringIncludes(resolved.invalid, "would fire it again");
    }
  } finally {
    modelRegistry.invalidateType(first);
    modelRegistry.invalidateType(second);
  }
});

Deno.test("modelKindAdapter.declaresLifecycle: a top-level lifecycle key of a model or behavior export declares, whatever its value", () => {
  const declares = modelKindAdapter.declaresLifecycle!;
  assertEquals(
    declares(
      `export const model = { type: "@a/b", lifecycle: { states: [] }, methods: {} };`,
    ),
    "declares",
  );
  assertEquals(
    declares(
      `export const behavior = { type: "@a/b", "lifecycle": shared, methods: {} };`,
    ),
    "declares",
  );
  assertEquals(
    declares(`export const model = { type: "@a/b", methods: {} };`),
    "none",
  );
});

Deno.test("modelKindAdapter.declaresLifecycle: a lifecycle key in a comment, a string, a nested object or an add-on export does not declare", () => {
  const declares = modelKindAdapter.declaresLifecycle!;
  for (
    const source of [
      `export const model = { type: "@a/b", // lifecycle: {}\n methods: {} };`,
      `export const model = { type: "@a/b", description: "lifecycle: x" };`,
      `export const model = { type: "@a/b", methods: { m: { lifecycle: 1 } } };`,
      `export const extension = { type: "@a/b", lifecycle: {} };`,
    ]
  ) {
    assertEquals(declares(source), "none", source);
  }
});

Deno.test("modelKindAdapter.declaresLifecycle: a spread, a computed key or a non-literal export is unknown, never none", () => {
  const declares = modelKindAdapter.declaresLifecycle!;
  for (
    const source of [
      `export const model = { ...base, type: "@a/b" };`,
      `export const model = { type: "@a/b", ["life" + "cycle"]: {} };`,
      `export const model = makeModel();`,
      `export const model = defineModel({ type: "@a/b", methods: {} });`,
      `export const model = Object.freeze({ type: "@a/b" });`,
      `export const model = flag ? { type: "@a/b" } : { type: "@a/c" };`,
      `export const model = base\nconst other = { type: "@a/b" };`,
    ]
  ) {
    assertEquals(declares(source), "unknown", source);
  }
  assertEquals(
    declares(`export const model = { ...base, lifecycle: {} };`),
    "declares",
  );
});

Deno.test("modelKindAdapter.declaresLifecycle: a model export is read even when an unrelated behavior export comes first", () => {
  const declares = modelKindAdapter.declaresLifecycle!;
  assertEquals(
    declares(
      `export const behavior = { mode: "retry" };\nexport const model = { type: "@a/b", lifecycle: {} };`,
    ),
    "declares",
  );
  assertEquals(
    declares(
      `export const behavior = { type: "@a/b", lifecycle: {} };\nexport const extension = { type: "@a/c" };`,
    ),
    "none",
  );
});

Deno.test("modelKindAdapter.declaresLifecycle: a later write to the exported object is unknown, and another object's write is not", () => {
  const declares = modelKindAdapter.declaresLifecycle!;
  const literal = `export const model = { type: "@a/b", methods: {} };\n`;
  for (
    const write of [
      `model.lifecycle = shared;`,
      `model["lifecycle"] = shared;`,
      `Object.assign(model, { lifecycle: shared });`,
      `Object.defineProperty(model, "lifecycle", { value: shared });`,
    ]
  ) {
    assertEquals(declares(literal + write), "unknown", write);
  }
  assertEquals(
    declares(
      `export const behavior = { type: "@a/b", methods: {} };\nbehavior.lifecycle = shared;`,
    ),
    "unknown",
  );
  for (
    const other of [
      `ctx.model.state = 1;`,
      `if (model.type == "x") {}`,
      `// model.lifecycle = shared;`,
      `const note = "model.lifecycle = x";`,
    ]
  ) {
    assertEquals(declares(literal + other), "none", other);
  }
});

Deno.test("modelKindAdapter.declaresLifecycle: reads the export extractTypeFromSource types the row from", () => {
  const lc = `lifecycle: {}`;
  const cases: Array<[string, string | null]> = [
    [
      `export const behavior = { mode: "r" };\nexport const model = { type: "@a/m", ${lc}, methods: {} };`,
      "@a/m",
    ],
    [
      `export const model = { type: "@a/m", ${lc}, methods: {} };\nexport const behavior = { mode: "r" };`,
      "@a/m",
    ],
    [
      `export const behavior = { type: "@a/b", ${lc}, methods: { m: {} } };`,
      "@a/b",
    ],
  ];
  for (const [source, type] of cases) {
    assertEquals(
      modelKindAdapter.extractTypeFromSource(source)?.typeNormalized ?? null,
      type,
      source,
    );
    assertEquals(
      modelKindAdapter.declaresLifecycle!(source),
      "declares",
      source,
    );
  }
});

Deno.test("modelKindAdapter.declaresTimers: a literal timers key in the export's literal lifecycle declares, its absence is none, and anything that hides either is unknown", () => {
  const read = (body: string, after = "") =>
    modelKindAdapter.declaresTimers!(
      `export const model = {\n  type: "@test/t",\n${body}\n};\n${after}`,
    );
  const LIFE =
    `states: ["a", "b"], transitions: { go: { from: ["a"], to: "b" } }`;
  assertEquals(
    read(
      `  lifecycle: { ${LIFE}, timers: [{ in: "a", after: "1h", run: "go" }] },`,
    ),
    "declares",
  );
  assertEquals(
    read(`  lifecycle: { ${LIFE}, "timers": [] },`),
    "declares",
    "a quoted key",
  );
  assertEquals(read(`  lifecycle: { ${LIFE} },`), "none");
  assertEquals(read(`  methods: {},`), "none", "no lifecycle");
  assertEquals(
    read(`  lifecycle: { ${LIFE}, meta: { timers: [] } },`),
    "none",
    "timers nested deeper",
  );
  assertEquals(
    read(`  // timers: []\n  lifecycle: { ${LIFE} },`),
    "none",
    "a comment",
  );
  for (
    const [label, body, after] of [
      ["a name", `  lifecycle: shared,`, ""],
      ["a call", `  lifecycle: makeLifecycle(),`, ""],
      ["shorthand", `  lifecycle,`, ""],
      ["a spread inside", `  lifecycle: { ...base, ${LIFE} },`, ""],
      ["a computed key inside", `  lifecycle: { [key]: [], ${LIFE} },`, ""],
      ["a spread on the export", `  ...base,`, ""],
      [
        "a later write",
        `  lifecycle: { ${LIFE} },`,
        `model.lifecycle.timers = [];`,
      ],
      [
        "Object.assign on the lifecycle",
        `  lifecycle: { ${LIFE} },`,
        `Object.assign(model.lifecycle, extra);`,
      ],
      [
        "a property write on the export",
        `  methods: {},`,
        `model.lifecycle = shared;`,
      ],
    ]
  ) {
    assertEquals(read(body, after), "unknown", label);
  }
  assertEquals(
    modelKindAdapter.declaresTimers!(
      `export const model = defineModel({ type: "@test/t", lifecycle: { ${LIFE}, timers: [] } });\n`,
    ),
    "unknown",
    "a call-wrapped export",
  );
  assertEquals(
    modelKindAdapter.declaresTimers!(`export const other = 1;\n`),
    "none",
    "no type export",
  );
});
