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
import { z } from "zod";
import { auditSinkKindAdapter } from "./audit_sink_kind_adapter.ts";
import type { RegistrationContext } from "./kind_adapter.ts";
import type { DenoRuntime } from "../runtime/deno_runtime.ts";
import { SWAMP_SUBDIRS } from "../../infrastructure/persistence/paths.ts";
import { auditSinkTypeRegistry } from "../serve_audit/audit_sink_type_registry.ts";

function contextWith(
  origin: RegistrationContext["origin"],
): RegistrationContext {
  const denoRuntime: DenoRuntime = {
    ensureDeno: () => Promise.resolve("/usr/bin/false"),
    getDenoEnv: () => ({}),
  };
  return {
    absolutePath: "/ext/auditSink.ts",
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
    description: "Telegram bot auditSink",
    configSchema: z.object({ botToken: z.string() }),
    createSink: () => ({ write: () => {} }),
    ...overrides,
  };
}

Deno.test("auditSinkKindAdapter.validatePrimaryExport: accepts a valid auditSink export", () => {
  const result = auditSinkKindAdapter.validatePrimaryExport(validExport());
  assertEquals(result.success, true);
  if (result.success) {
    assertEquals(
      auditSinkKindAdapter.normalizeType(result.data),
      "@myorg/telegram",
    );
  }
});

Deno.test("auditSinkKindAdapter.validatePrimaryExport: rejects unscoped type", () => {
  const result = auditSinkKindAdapter.validatePrimaryExport(
    validExport({ type: "telegram" }),
  );
  assertEquals(result.success, false);
});

Deno.test("auditSinkKindAdapter.validatePrimaryExport: rejects missing createSink", () => {
  const result = auditSinkKindAdapter.validatePrimaryExport(
    validExport({ createSink: "nope" }),
  );
  assertEquals(result.success, false);
});

Deno.test("auditSinkKindAdapter.extractTypeFromSource: reads type from export const auditSink", () => {
  const source = [
    "export const auditSink = {",
    '  type: "@MyOrg/Telegram",',
    '  name: "Telegram",',
    "  createSink() {},",
    "};",
  ].join("\n");
  assertEquals(auditSinkKindAdapter.extractTypeFromSource(source), {
    typeNormalized: "@myorg/telegram",
    version: "",
    kind: "auditSink",
    extendsType: "",
  });
  assertEquals(
    auditSinkKindAdapter.extractTypeFromSource("export const vault = {};"),
    null,
  );
});

Deno.test("auditSinkKindAdapter.extractTypeFromSource: ignores a declaration inside a comment (swamp-club#2876)", () => {
  assertEquals(
    auditSinkKindAdapter.extractTypeFromSource(
      '// export const auditSink = { type: "@acme/thing" }',
    ),
    null,
  );
  const result = auditSinkKindAdapter.extractTypeFromSource(
    '// export const auditSink = { type: "@acme/thing" }\n' +
      'export const auditSink = { type: "@real/hook" };',
  );
  assertEquals(result?.typeNormalized, "@real/hook");
});

Deno.test("auditSinkKindAdapter.register: stores the origin the loader decided", () => {
  const type = `@myorg/hook-${crypto.randomUUID()}`;
  try {
    auditSinkKindAdapter.register(
      type,
      validExport({ type }),
      {},
      contextWith({ kind: "pulled", extensionName: "@myorg/hooks" }),
    );
    assertEquals(auditSinkTypeRegistry.get(type)?.origin, {
      kind: "pulled",
      extensionName: "@myorg/hooks",
    });
  } finally {
    auditSinkTypeRegistry.invalidateType(type);
  }
});

Deno.test("auditSinkKindAdapter.promoteFromLazy: stores the origin the loader decided", () => {
  const type = `@myorg/hook-${crypto.randomUUID()}`;
  try {
    auditSinkKindAdapter.registerLazy(
      {
        type_normalized: type,
        bundle_path: "/b.js",
        source_path: "/s.ts",
        version: "1",
      } as Parameters<typeof auditSinkKindAdapter.registerLazy>[0],
    );
    auditSinkKindAdapter.promoteFromLazy(
      type,
      validExport({ type }),
      {},
      contextWith({ kind: "local" }),
    );
    assertEquals(auditSinkTypeRegistry.get(type)?.origin, { kind: "local" });
  } finally {
    auditSinkTypeRegistry.invalidateType(type);
  }
});

Deno.test("auditSinkKindAdapter.register: leaves origin unset when the loader gave none", () => {
  const type = `@myorg/hook-${crypto.randomUUID()}`;
  try {
    auditSinkKindAdapter.register(
      type,
      validExport({ type }),
      {},
      contextWith(undefined),
    );
    assertEquals(auditSinkTypeRegistry.get(type)?.origin, undefined);
  } finally {
    auditSinkTypeRegistry.invalidateType(type);
  }
});

Deno.test("auditSinkKindAdapter: bundles go to the shared audit sink bundle folder", () => {
  assertEquals(
    auditSinkKindAdapter.bundleSubdir,
    SWAMP_SUBDIRS.auditSinkBundles,
  );
});

Deno.test("auditSinkKindAdapter.validatePrimaryExport: refuses a type serve.yaml could not name", () => {
  for (const type of ["myorg/telegram", "telegram", "@myorg/Telegram"]) {
    assertEquals(
      auditSinkKindAdapter.validatePrimaryExport(validExport({ type })).success,
      false,
    );
  }
});
