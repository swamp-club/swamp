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
import { parse as parseYaml } from "@std/yaml";
import { getLogger } from "@logtape/logtape";
import { CalVer } from "../models/calver.ts";
import { UserError } from "../errors.ts";
import {
  isValidMinimumSwampVersion,
  MINIMUM_SWAMP_VERSION_FORMAT_MESSAGE,
} from "./minimum_swamp_version.ts";
import { isScopedExtensionName } from "./extension_name.ts";
import {
  MAX_SHARE_SLUG_LENGTH,
  SHARE_MAX_BYTES_CEILING,
  shareCollectNameProblem,
  shareCollectTypeProblem,
  shareSlugProblem,
} from "./manifest_share.ts";

const logger = getLogger(["swamp", "extensions", "manifest"]);

export const MAX_LABELS = 20;

/**
 * a pulled manifest is another author's, so its size is bounded before the YAML
 * parse
 */
export const MAX_MANIFEST_BYTES = 1024 * 1024;

export const MAX_MANIFEST_LIST_ENTRIES = 1000;

export const MAX_REPORTED_MANIFEST_ISSUES = 20;

function manifestList<T extends z.ZodType>(field: string, entry: T) {
  return z.array(entry).max(MAX_MANIFEST_LIST_ENTRIES, {
    message: `Too many ${field} (max ${MAX_MANIFEST_LIST_ENTRIES})`,
  });
}

export type PublishVisibility = "public" | "private";

const PublishVisibilitySchema = z.enum(["public", "private"]).optional();

export function resolvePublishVisibility(
  manifestVisibility: unknown,
  cliVisibility?: unknown,
): PublishVisibility | undefined {
  const manifest = PublishVisibilitySchema.safeParse(manifestVisibility);
  const cli = PublishVisibilitySchema.safeParse(cliVisibility);
  if (!manifest.success || !cli.success) {
    throw new UserError(
      'Invalid publish visibility: must be "public" or "private" when provided. Public or omission uses the registry default.',
    );
  }
  return cli.data ?? manifest.data;
}

/**
 * absolute paths and paths containing .. would escape the base directory during
 * archive creation
 */
export function isSafeRelativePath(p: string): boolean {
  if (p.startsWith("/")) return false;
  const segments = p.split(/[/\\]/);
  return !segments.includes("..");
}

const safePathString = z.string().refine(isSafeRelativePath, {
  message:
    "Path must be relative and must not contain '..' components or start with '/'",
});

/**
 * typedDir (default) resolves typed keys against configured dirs and
 * additionalFiles against the manifest dir; manifest resolves all against the
 * manifest dir, searched first for workflows and skills
 */
const PathsBaseSchema = z.enum(["typedDir", "manifest"]);

export type PathsBase = z.infer<typeof PathsBaseSchema>;

const PathsConfigSchema = z.object({
  base: PathsBaseSchema.optional(),
}).strict();

const ManifestShareSchema = z.object({
  name: z.string().refine((name) => shareSlugProblem(name) === undefined, {
    message:
      `Share name must be a lower-case slug of at most ${MAX_SHARE_SLUG_LENGTH} characters (letters, digits, '-')`,
  }),
  collect: z.object({
    type: z.string().trim().min(1, {
      message: "Share collect type is required",
    }),
    method: z.string().refine(
      (name) => shareCollectNameProblem(name) === undefined,
      {
        message:
          "Share collect method may contain only letters, digits, '.', '-' and '_'",
      },
    ),
    resource: z.string().refine(
      (name) => shareCollectNameProblem(name) === undefined,
      {
        message:
          "Share collect resource may contain only letters, digits, '.', '-' and '_'",
      },
    ),
  }),
  maxBytes: z.number().int().positive().max(SHARE_MAX_BYTES_CEILING, {
    message: `Share maxBytes must be at most ${SHARE_MAX_BYTES_CEILING}`,
  }).optional(),
});

/** a share an extension declares; maxBytes absent means DEFAULT_SHARE_MAX_BYTES */
export type ManifestShare = z.infer<typeof ManifestShareSchema>;

const ExtensionManifestSchemaV1 = z.object({
  manifestVersion: z.literal(1),
  name: z.string().refine(
    (name) => isScopedExtensionName(name),
    {
      message:
        "Extension name must be scoped: @collective/name (lowercase, alphanumeric, hyphens, underscores, additional /segments allowed)",
    },
  ),
  version: z.string().refine(CalVer.isValid, {
    message: "Version must be valid CalVer format: YYYY.MM.DD.MICRO",
  }),
  description: z.string().optional(),
  // Checked against SPDX only by the license gate in quality and push, so
  // reading an installed extension never depends on the vendored id lists.
  license: z.string().trim().min(1, {
    message: "License must be an SPDX expression, e.g. MIT",
  }).optional(),
  visibility: PublishVisibilitySchema,
  // optional, as on the registry: null, empty and blank all mean no minimum
  minSwampVersion: z.preprocess(
    (value) =>
      value === null || (typeof value === "string" && value.trim() === "")
        ? undefined
        : value,
    z.string().refine(isValidMinimumSwampVersion, {
      message: MINIMUM_SWAMP_VERSION_FORMAT_MESSAGE,
    }).optional(),
  ),
  // The control-character check runs before url(), which strips tabs and
  // newlines from the value it passes on.
  repository: z.string().refine(
    // deno-lint-ignore no-control-regex
    (u) => !/[\x00-\x1f]/.test(u),
    {
      message:
        "Repository URL must not contain ASCII control characters (tabs, newlines, etc.)",
    },
  ).url().optional(),
  paths: PathsConfigSchema.optional(),
  workflows: manifestList("workflows", safePathString).optional(),
  models: manifestList("models", safePathString).optional(),
  // the behavior spelling of models; merged into models on parse
  behaviors: manifestList("behaviors", safePathString).optional(),
  vaults: manifestList("vaults", safePathString).optional(),
  drivers: manifestList("drivers", safePathString).optional(),
  datastores: manifestList("datastores", safePathString).optional(),
  reports: manifestList("reports", safePathString).optional(),
  webhooks: manifestList("webhooks", safePathString).optional(),
  auditSinks: manifestList("auditSinks", safePathString).optional(),
  eventSources: manifestList("eventSources", safePathString).optional(),
  skills: manifestList("skills", safePathString).optional(),
  apps: manifestList("apps", safePathString).optional(),
  shares: manifestList("shares", ManifestShareSchema).refine(
    (shares) =>
      new Set(shares.map((share) => share.name)).size === shares.length,
    { message: "Share names must be unique within an extension" },
  ).optional(),
  include: manifestList("include", safePathString).optional(),
  additionalFiles: manifestList("additionalFiles", safePathString).optional(),
  binaries: manifestList("binaries", safePathString).optional(),
  platforms: manifestList("platforms", z.string().min(1)).optional(),
  labels: z.array(z.string().min(1)).max(MAX_LABELS, {
    message: `Too many labels (max ${MAX_LABELS})`,
  }).optional(),
  releaseNotes: z.string().max(5000).optional(),
  dependencies: manifestList(
    "dependencies",
    z.string().refine((dep) => dep.includes("/"), {
      message: "Dependencies must include a slash (e.g., @collective/name)",
    }),
  ).optional(),
}).refine(
  (data) =>
    (data.models && data.models.length > 0) ||
    (data.models === undefined && data.behaviors !== undefined &&
      data.behaviors.length > 0) ||
    (data.workflows && data.workflows.length > 0) ||
    (data.vaults && data.vaults.length > 0) ||
    (data.datastores && data.datastores.length > 0) ||
    (data.reports && data.reports.length > 0) ||
    (data.webhooks && data.webhooks.length > 0) ||
    (data.auditSinks && data.auditSinks.length > 0) ||
    (data.eventSources && data.eventSources.length > 0) ||
    (data.skills && data.skills.length > 0) ||
    (data.apps && data.apps.length > 0),
  {
    message:
      "Extension must include at least one behavior, workflow, vault, datastore, report, webhook, audit sink, event source, skill, or app",
  },
).superRefine((data, ctx) => {
  for (const [index, share] of (data.shares ?? []).entries()) {
    const problem = shareCollectTypeProblem(data.name, share.collect.type);
    if (problem !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["shares", index, "collect", "type"],
        message: `Share collect type ${problem}`,
      });
    }
  }
});

export interface ExtensionManifest {
  manifestVersion: 1;
  name: string;
  version: string;
  description: string | undefined;
  license?: string;
  visibility?: PublishVisibility;
  minSwampVersion?: string;
  repository: string | undefined;
  paths: { base: PathsBase };
  workflows: string[];
  /**
   * from models: or its behavior spelling behaviors:; a pushed manifest always
   * lists them under models:
   */
  models: string[];
  /**
   * Set when the author listed the model entry points under `behaviors:`:
   * they then resolve from the behaviors directory. Absent for `models:`.
   */
  modelsKey?: "behaviors";
  vaults: string[];
  datastores: string[];
  reports: string[];
  webhooks: string[];
  auditSinks: string[];
  eventSources: string[];
  skills: string[];
  /** Folders holding an `app.yaml`, relative to the manifest. */
  apps: string[];
  shares?: ManifestShare[];
  include: string[];
  additionalFiles: string[];
  binaries: string[];
  platforms: string[];
  labels: string[];
  releaseNotes: string | undefined;
  dependencies: string[];
}

export function extensionDependencyName(spec: string): string {
  const versionSepIdx = spec.indexOf("@", 1);
  return versionSepIdx === -1 ? spec : spec.slice(0, versionSepIdx);
}

export function parseExtensionManifest(content: string): ExtensionManifest {
  // A string's length never exceeds its UTF-8 size, so the first test refuses
  // an oversized manifest without encoding it.
  if (
    content.length > MAX_MANIFEST_BYTES ||
    new TextEncoder().encode(content).byteLength > MAX_MANIFEST_BYTES
  ) {
    throw new UserError(
      "Extension manifest is larger than 1 MiB.",
    );
  }
  const raw = parseYaml(content);

  if (typeof raw !== "object" || raw === null) {
    throw new UserError("Extension manifest must be a YAML object.");
  }

  const obj = raw as Record<string, unknown>;

  if (!("manifestVersion" in obj) || obj.manifestVersion === undefined) {
    throw new UserError(
      "Extension manifest is missing 'manifestVersion'. Add 'manifestVersion: 1' to your manifest.",
    );
  }

  if (obj.manifestVersion !== 1) {
    throw new UserError(
      `Unsupported manifest version: ${obj.manifestVersion}. Only version 1 is supported.`,
    );
  }

  const result = ExtensionManifestSchemaV1.safeParse(raw);

  if (!result.success) {
    const issues = result.error.issues;
    const messages = issues.slice(0, MAX_REPORTED_MANIFEST_ISSUES).map(
      (issue) => {
        const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
        return `  - ${path}${issue.message}`;
      },
    );
    if (issues.length > MAX_REPORTED_MANIFEST_ISSUES) {
      messages.push(
        `  - and ${issues.length - MAX_REPORTED_MANIFEST_ISSUES} more`,
      );
    }
    throw new UserError(
      `Invalid extension manifest:\n${messages.join("\n")}`,
    );
  }

  // the behavior spelling is read only when models: is absent; a stray
  // behaviors: key beside models: stays dropped
  const behaviors = result.data.models === undefined
    ? result.data.behaviors
    : undefined;

  if (result.data.drivers && result.data.drivers.length > 0) {
    logger
      .warn`The 'drivers' field in extension manifests is deprecated and will be removed in a future version. Driver entries are ignored.`;
  }

  return {
    manifestVersion: result.data.manifestVersion,
    name: result.data.name,
    version: result.data.version,
    description: result.data.description,
    ...(result.data.license ? { license: result.data.license } : {}),
    ...(result.data.visibility ? { visibility: result.data.visibility } : {}),
    ...(result.data.minSwampVersion !== undefined
      ? { minSwampVersion: result.data.minSwampVersion }
      : {}),
    repository: result.data.repository,
    paths: { base: result.data.paths?.base ?? "typedDir" },
    workflows: result.data.workflows ?? [],
    models: result.data.models ?? behaviors ?? [],
    ...(behaviors !== undefined ? { modelsKey: "behaviors" as const } : {}),
    vaults: result.data.vaults ?? [],
    datastores: result.data.datastores ?? [],
    reports: result.data.reports ?? [],
    webhooks: result.data.webhooks ?? [],
    auditSinks: result.data.auditSinks ?? [],
    eventSources: result.data.eventSources ?? [],
    skills: result.data.skills ?? [],
    apps: result.data.apps ?? [],
    ...(result.data.shares !== undefined && result.data.shares.length > 0
      ? { shares: result.data.shares }
      : {}),
    include: result.data.include ?? [],
    additionalFiles: result.data.additionalFiles ?? [],
    binaries: result.data.binaries ?? [],
    platforms: result.data.platforms ?? [],
    labels: result.data.labels ?? [],
    releaseNotes: result.data.releaseNotes,
    dependencies: result.data.dependencies ?? [],
  };
}
