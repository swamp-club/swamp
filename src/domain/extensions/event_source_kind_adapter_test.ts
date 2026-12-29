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
import { join } from "@std/path";
import { z } from "zod";
import { eventSourceKindAdapter } from "./event_source_kind_adapter.ts";
import type { RegistrationContext } from "./kind_adapter.ts";
import type { DenoRuntime } from "../runtime/deno_runtime.ts";
import { SWAMP_SUBDIRS } from "../../infrastructure/persistence/paths.ts";
import { eventSourceTypeRegistry } from "../event_sources/event_source_type_registry.ts";

function contextWith(
  origin: RegistrationContext["origin"],
): RegistrationContext {
  const denoRuntime: DenoRuntime = {
    ensureDeno: () => Promise.resolve("/usr/bin/false"),
    getDenoEnv: () => ({}),
  };
  return {
    absolutePath: "/ext/eventSource.ts",
    denoPath: "/usr/bin/false",
    denoRuntime,
    repoDir: null,
    ...(origin ? { origin } : {}),
  };
}

function validExport(overrides: Record<string, unknown> = {}) {
  return {
    type: "@myorg/telegram",
    name: "Telegram",
    description: "Emits Telegram messages",
    configSchema: z.object({ botToken: z.string() }),
    create: () => ({ run: () => Promise.resolve() }),
    ...overrides,
  };
}

Deno.test("eventSourceKindAdapter.validatePrimaryExport: accepts a valid eventSource export", () => {
  const result = eventSourceKindAdapter.validatePrimaryExport(validExport());
  assertEquals(result.success, true);
  if (result.success) {
    assertEquals(
      eventSourceKindAdapter.normalizeType(result.data),
      "@myorg/telegram",
    );
  }
});

Deno.test("eventSourceKindAdapter.validatePrimaryExport: rejects unscoped type", () => {
  const result = eventSourceKindAdapter.validatePrimaryExport(
    validExport({ type: "telegram" }),
  );
  assertEquals(result.success, false);
});

Deno.test("eventSourceKindAdapter.validatePrimaryExport: rejects missing create", () => {
  const result = eventSourceKindAdapter.validatePrimaryExport(
    validExport({ create: "nope" }),
  );
  assertEquals(result.success, false);
});

Deno.test("eventSourceKindAdapter.extractTypeFromSource: reads type from export const eventSource", () => {
  const source = [
    "export const eventSource = {",
    '  type: "@MyOrg/Telegram",',
    '  name: "Telegram",',
    "  create() {},",
    "};",
  ].join("\n");
  assertEquals(eventSourceKindAdapter.extractTypeFromSource(source), {
    typeNormalized: "@myorg/telegram",
    version: "",
    kind: "eventSource",
    extendsType: "",
  });
  assertEquals(
    eventSourceKindAdapter.extractTypeFromSource("export const vault = {};"),
    null,
  );
});

Deno.test("eventSourceKindAdapter.extractTypeFromSource: ignores a declaration inside a comment (swamp-club#2876)", () => {
  assertEquals(
    eventSourceKindAdapter.extractTypeFromSource(
      '// export const eventSource = { type: "@acme/thing" }',
    ),
    null,
  );
  const result = eventSourceKindAdapter.extractTypeFromSource(
    '// export const eventSource = { type: "@acme/thing" }\n' +
      'export const eventSource = { type: "@real/hook" };',
  );
  assertEquals(result?.typeNormalized, "@real/hook");
});

Deno.test("eventSourceKindAdapter.register: stores the origin the loader decided", () => {
  const type = `@myorg/hook-${crypto.randomUUID()}`;
  try {
    eventSourceKindAdapter.register(
      type,
      validExport({ type }),
      {},
      contextWith({ kind: "pulled", extensionName: "@myorg/hooks" }),
    );
    assertEquals(eventSourceTypeRegistry.get(type)?.origin, {
      kind: "pulled",
      extensionName: "@myorg/hooks",
    });
  } finally {
    eventSourceTypeRegistry.invalidateType(type);
  }
});

Deno.test("eventSourceKindAdapter.promoteFromLazy: stores the origin the loader decided", () => {
  const type = `@myorg/hook-${crypto.randomUUID()}`;
  try {
    eventSourceKindAdapter.registerLazy(
      {
        type_normalized: type,
        bundle_path: "/b.js",
        source_path: "/s.ts",
        version: "1",
      } as Parameters<typeof eventSourceKindAdapter.registerLazy>[0],
    );
    eventSourceKindAdapter.promoteFromLazy(
      type,
      validExport({ type }),
      {},
      contextWith({ kind: "local" }),
    );
    assertEquals(eventSourceTypeRegistry.get(type)?.origin, { kind: "local" });
  } finally {
    eventSourceTypeRegistry.invalidateType(type);
  }
});

Deno.test("eventSourceKindAdapter.register: leaves origin unset when the loader gave none", () => {
  const type = `@myorg/hook-${crypto.randomUUID()}`;
  try {
    eventSourceKindAdapter.register(
      type,
      validExport({ type }),
      {},
      contextWith(undefined),
    );
    assertEquals(eventSourceTypeRegistry.get(type)?.origin, undefined);
  } finally {
    eventSourceTypeRegistry.invalidateType(type);
  }
});

Deno.test("eventSourceKindAdapter: bundles go to the shared event source bundle folder", () => {
  assertEquals(
    eventSourceKindAdapter.bundleSubdir,
    SWAMP_SUBDIRS.eventSourceBundles,
  );
});

Deno.test("eventSourceKindAdapter.validatePrimaryExport: refuses a type serve.yaml could not name", () => {
  for (const type of ["myorg/telegram", "telegram", "@myorg/Telegram"]) {
    assertEquals(
      eventSourceKindAdapter.validatePrimaryExport(validExport({ type }))
        .success,
      false,
    );
  }
});

Deno.test("eventSourceKindAdapter.formatValidationError: names every field that breaks the shape", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ type: "telegram" }, "type"],
    [{ name: undefined }, "name"],
    [{ description: 3 }, "description"],
    [{ configSchema: {} }, "configSchema"],
    [{ create: undefined }, "create"],
  ];
  for (const [override, field] of cases) {
    const result = eventSourceKindAdapter.validatePrimaryExport(
      validExport(override),
    );
    assertEquals(result.success, false);
    if (result.success) continue;
    const message = eventSourceKindAdapter.formatValidationError(result.error);
    assertEquals(message.startsWith(`${field}: `), true, message);
  }
});

Deno.test("eventSourceKindAdapter: both ways to register keep what a worker's bundle is built from", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-event-source-kind-" });
  const type = `@myorg/hook-${crypto.randomUUID()}`;
  try {
    await Deno.writeTextFile(
      join(root, "manifest.yaml"),
      'manifestVersion: 1\nname: "@myorg/hooks"\nversion: "2026.12.29.1"\neventSources: [a.ts]\nadditionalFiles: [a.txt]\n',
    );
    const context = {
      ...contextWith({ kind: "local" }),
      absolutePath: join(root, "a.ts"),
      repoDir: root,
    };
    for (const register of ["register", "promoteFromLazy"] as const) {
      eventSourceKindAdapter[register](
        type,
        validExport({ type }),
        {},
        context,
      );
      const info = eventSourceTypeRegistry.get(type);
      assertEquals(typeof info?.bundleSourceFactory, "function", register);
      assertEquals(info?.extensionFilesRoot, root);
      assertEquals(await info?.readExtensionDeclaredAssets?.(), {
        additionalFiles: ["a.txt"],
        binaries: [],
      });
      eventSourceTypeRegistry.invalidateType(type);
    }
  } finally {
    eventSourceTypeRegistry.invalidateType(type);
    await Deno.remove(root, { recursive: true });
  }
});
