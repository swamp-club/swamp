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
import type {
  AuditSinkContext,
  AuditSinkWriter,
} from "../serve_audit/audit_sink_writer.ts";
import { auditSinkTypeRegistry } from "../serve_audit/audit_sink_type_registry.ts";
import {
  EXPORT_DECLARATION_PATTERNS,
  sourceFromExportDeclaration,
} from "./export_declaration.ts";
import type {
  KindAdapter,
  RegistrationContext,
  ValidationResult,
} from "./kind_adapter.ts";

const USER_AUDIT_SINK_TYPE_PATTERN = /^@[a-z0-9_-]+\/[a-z0-9_-]+$/;

const UserAuditSinkSchema = z.object({
  type: z.string().refine(
    (t) => USER_AUDIT_SINK_TYPE_PATTERN.test(t),
    {
      message: "Audit sink type must match @collective/name",
    },
  ),
  name: z.string(),
  description: z.string(),
  configSchema: z.custom<z.ZodTypeAny>(isZodSchemaLike).optional(),
  createSink: z.custom<
    (
      config: Record<string, unknown>,
      context: AuditSinkContext,
    ) => AuditSinkWriter | Promise<AuditSinkWriter>
  >((val) => typeof val === "function"),
});

export const auditSinkKindAdapter: KindAdapter = {
  kind: "auditSink",
  bundleSubdir: "audit-sink-bundles",
  catalogKinds: ["auditSink"],
  primaryExportKey: "auditSink",
  exportRegex: EXPORT_DECLARATION_PATTERNS.auditSink,
  useResolver: true,

  validatePrimaryExport(exported: unknown): ValidationResult {
    const result = UserAuditSinkSchema.safeParse(exported);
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
      EXPORT_DECLARATION_PATTERNS.auditSink,
    );
    if (declaration === null) return null;
    const typeMatch = declaration.match(
      /export\s+const\s+auditSink\b[\s\S]*?=\s*\{[\s\S]*?type\s*:\s*["']([^"']+)["']/,
    );
    if (!typeMatch) return null;
    return {
      typeNormalized: typeMatch[1].toLowerCase(),
      version: "",
      kind: "auditSink" as const,
      extendsType: "",
    };
  },

  register(
    _typeNormalized: string,
    validated: Record<string, unknown>,
    _module: Record<string, unknown>,
    context: RegistrationContext,
  ): void {
    const v = validated as z.infer<typeof UserAuditSinkSchema>;
    auditSinkTypeRegistry.register({
      type: v.type,
      name: v.name,
      description: v.description,
      configSchema: v.configSchema,
      createSink: v.createSink,
      ...(context.origin ? { origin: context.origin } : {}),
    });
  },

  registerLazy(entry): void {
    auditSinkTypeRegistry.registerLazy({
      type: entry.type_normalized,
      bundlePath: entry.bundle_path,
      sourcePath: entry.source_path,
      version: entry.version,
    });
  },

  promoteFromLazy(
    _typeNormalized: string,
    validated: Record<string, unknown>,
    _module: Record<string, unknown>,
    context: RegistrationContext,
  ): void {
    const v = validated as z.infer<typeof UserAuditSinkSchema>;
    auditSinkTypeRegistry.promoteFromLazy({
      type: v.type,
      name: v.name,
      description: v.description,
      configSchema: v.configSchema,
      createSink: v.createSink,
      ...(context.origin ? { origin: context.origin } : {}),
    });
  },

  hasType(typeNormalized: string): boolean {
    return auditSinkTypeRegistry.has(typeNormalized);
  },

  isFullyLoaded(typeNormalized: string): boolean {
    return auditSinkTypeRegistry.get(typeNormalized) !== undefined;
  },
};
