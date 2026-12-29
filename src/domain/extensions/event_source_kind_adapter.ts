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

import { z } from "zod";
import { isZodSchemaLike } from "../zod_compat.ts";
import type { EventSource } from "../event_sources/event_source.ts";
import {
  EVENT_SOURCE_TYPE_PATTERN,
  eventSourceTypeRegistry,
} from "../event_sources/event_source_type_registry.ts";
import {
  EXPORT_DECLARATION_PATTERNS,
  sourceFromExportDeclaration,
} from "./export_declaration.ts";
import type {
  KindAdapter,
  RegistrationContext,
  ValidationResult,
} from "./kind_adapter.ts";
import { workerBundleFields } from "./worker_bundle_source.ts";

const UserEventSourceSchema = z.object({
  type: z.string().refine(
    (t) => EVENT_SOURCE_TYPE_PATTERN.test(t),
    {
      message: "Event source type must match @collective/name",
    },
  ),
  name: z.string(),
  description: z.string(),
  configSchema: z.custom<z.ZodTypeAny>(isZodSchemaLike, {
    message: "must be a Zod schema",
  }).optional(),
  create: z.custom<
    (config: Record<string, unknown>) => EventSource | Promise<EventSource>
  >((val) => typeof val === "function", { message: "must be a function" }),
});

export const eventSourceKindAdapter: KindAdapter = {
  kind: "eventSource",
  bundleSubdir: "event-source-bundles",
  catalogKinds: ["eventSource"],
  primaryExportKey: "eventSource",
  exportRegex: EXPORT_DECLARATION_PATTERNS.eventSource,
  useResolver: true,

  validatePrimaryExport(exported: unknown): ValidationResult {
    const result = UserEventSourceSchema.safeParse(exported);
    if (result.success) {
      return { success: true, data: result.data as Record<string, unknown> };
    }
    return { success: false, error: result.error };
  },

  formatValidationError(error: z.ZodError): string {
    return error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
  },

  normalizeType(validated: Record<string, unknown>): string {
    return String(validated.type).toLowerCase();
  },

  extractTypeFromSource(source: string) {
    const declaration = sourceFromExportDeclaration(
      source,
      EXPORT_DECLARATION_PATTERNS.eventSource,
    );
    if (declaration === null) return null;
    const typeMatch = declaration.match(
      /export\s+const\s+eventSource\b[\s\S]*?=\s*\{[\s\S]*?type\s*:\s*["']([^"']+)["']/,
    );
    if (!typeMatch) return null;
    return {
      typeNormalized: typeMatch[1].toLowerCase(),
      version: "",
      kind: "eventSource" as const,
      extendsType: "",
    };
  },

  register(
    typeNormalized: string,
    validated: Record<string, unknown>,
    _module: Record<string, unknown>,
    context: RegistrationContext,
  ): void {
    const v = validated as z.infer<typeof UserEventSourceSchema>;
    eventSourceTypeRegistry.register({
      type: v.type,
      name: v.name,
      description: v.description,
      configSchema: v.configSchema,
      create: v.create,
      ...(context.origin ? { origin: context.origin } : {}),
      ...workerBundleFields(typeNormalized, context),
    });
  },

  registerLazy(entry): void {
    eventSourceTypeRegistry.registerLazy({
      type: entry.type_normalized,
      bundlePath: entry.bundle_path,
      sourcePath: entry.source_path,
      version: entry.version,
    });
  },

  promoteFromLazy(
    typeNormalized: string,
    validated: Record<string, unknown>,
    _module: Record<string, unknown>,
    context: RegistrationContext,
  ): void {
    const v = validated as z.infer<typeof UserEventSourceSchema>;
    eventSourceTypeRegistry.promoteFromLazy({
      type: v.type,
      name: v.name,
      description: v.description,
      configSchema: v.configSchema,
      create: v.create,
      ...(context.origin ? { origin: context.origin } : {}),
      ...workerBundleFields(typeNormalized, context),
    });
  },

  hasType(typeNormalized: string): boolean {
    return eventSourceTypeRegistry.has(typeNormalized);
  },

  isFullyLoaded(typeNormalized: string): boolean {
    return eventSourceTypeRegistry.get(typeNormalized) !== undefined;
  },
};
