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

export const EXTENSION_INSTALL_POLICY_MODES = ["off", "trusted"] as const;

export type ExtensionInstallPolicyMode =
  typeof EXTENSION_INSTALL_POLICY_MODES[number];

const duration = (description: string) =>
  z.string().describe(`${description}, a duration such as 1h, 7d or 2w`);

const directory = (description: string) =>
  z.string().describe(`${description}, relative to the repository root`);

// swamp resolves a ${{ }} expression in these keys before reading them as a
// boolean; durable and format are read as written, so they take none
const switchOrExpression = (description: string) =>
  z.union([z.boolean(), z.string()]).describe(description);

const GarbageCollectionSchema = z.strictObject({
  retention: duration(
    "Default timeframe for every kind without its own value, except data, bookkeeping and autoDefinitions",
  ).optional(),
  automatic: z.boolean().describe(
    "Whether swamp enforces the retention on its own",
  ).optional(),
  workflowRuns: duration("How long workflow-run records are kept").optional(),
  evaluatedSnapshots: duration(
    "How long evaluated workflow snapshots are kept, at most workflowRuns",
  ).optional(),
  outputs: duration("How long method outputs are kept").optional(),
  data: duration("How long data versions are kept").optional(),
  audit: duration("How long audit records are kept").optional(),
  bookkeeping: duration("How long bookkeeping records are kept").optional(),
  autoDefinitions: duration("How long auto-created definitions are kept")
    .optional(),
  versionLimits: z.boolean().describe(
    "Whether each data name's own declared garbageCollection is applied",
  ).optional(),
}).describe("How long each kind of history is kept");

const ResourceSizeSchema = z.strictObject({
  warnBytes: z.number().int().positive().describe(
    "Size in bytes above which writing a resource logs a warning",
  ).optional(),
  maxBytes: z.number().int().positive().describe(
    "Size in bytes above which writing a resource is refused",
  ).optional(),
}).describe("Per-resource size limits for writeResource");

export const DatastoreBlockSchema = z.strictObject({
  type: z.string().describe(
    "Datastore type: filesystem, or an extension datastore type such as @swamp/s3-datastore",
  ),
  path: z.string().describe("Directory of a filesystem datastore").optional(),
  bucket: z.string().describe("Legacy S3 block: the bucket").optional(),
  prefix: z.string().describe("Legacy S3 block: the key prefix").optional(),
  region: z.string().describe("Legacy S3 block: the region").optional(),
  endpoint: z.string().describe("Legacy S3 block: the endpoint URL")
    .optional(),
  forcePathStyle: switchOrExpression(
    "Legacy S3 block: whether to use path-style addressing",
  ).optional(),
  config: z.record(z.string(), z.unknown()).describe(
    "The datastore provider's own settings, such as bucket, prefix and region",
  ).optional(),
  directories: z.array(z.string()).describe(
    "Directories the datastore holds",
  ).optional(),
  exclude: z.array(z.string()).describe(
    "Paths the datastore leaves out",
  ).optional(),
  hydrationStrategy: z.string().describe(
    "full or lazy: whether a checkout hydrates everything at once or on first read",
  ).optional(),
  namespace: z.string().describe(
    "Namespace within a shared datastore",
  ).optional(),
  durable: z.boolean().describe(
    "Whether every write is made durable before the command returns",
  ).optional(),
  snapshotInterval: z.string().describe(
    "A whole number of minutes or hours, such as 30m or 1h",
  ).optional(),
  format: z.union([z.literal(2), z.literal(3)]).describe(
    "Datastore format: 2 or 3 on a filesystem datastore, 3 only on an extension datastore (absent means 2)",
  ).optional(),
  managedConfig: switchOrExpression(
    "Whether the datastore is the source of truth for configuration",
  ).optional(),
}).describe(
  "Where the repository keeps its data; a member checkout of a team-mode serve names serve with the top-level serverAddress, not here",
);

export const RepoMarkerSchema = z.strictObject({
  swampVersion: z.string().describe(
    "Version of swamp that initialized or last upgraded the repository",
  ),
  initializedAt: z.string().describe("When the repository was initialized"),
  upgradedAt: z.string().describe("When the repository was last upgraded")
    .optional(),
  modelsDir: directory("Directory behavior sources load from").optional(),
  workflowsDir: directory("Directory workflow files load from").optional(),
  vaultsDir: directory("Directory vault sources load from").optional(),
  datastoresDir: directory("Directory datastore sources load from")
    .optional(),
  reportsDir: directory("Directory report sources load from").optional(),
  webhooksDir: directory("Directory webhook verifier sources load from")
    .optional(),
  auditSinksDir: directory("Directory audit sink sources load from")
    .optional(),
  eventSourcesDir: directory("Directory event source files load from")
    .optional(),
  repoId: z.string().describe("The repository's UUID").optional(),
  telemetryEndpoint: z.string().describe(
    "Endpoint usage telemetry is sent to",
  ).optional(),
  telemetryDisabled: z.boolean().describe(
    "Whether usage telemetry is off for this repository",
  ).optional(),
  telemetryKeepFlushed: z.boolean().describe(
    "Whether telemetry already sent is kept on disk",
  ).optional(),
  tools: z.array(z.string()).describe(
    "AI tools whose skills and settings swamp manages",
  ).optional(),
  tool: z.string().meta({
    description: "Legacy single AI tool; use tools",
    deprecated: true,
  }).optional(),
  logLevel: z.string().describe("Default log level").optional(),
  gitignoreManaged: z.boolean().describe(
    "Whether swamp manages the repository's .gitignore entries",
  ).optional(),
  datastore: DatastoreBlockSchema.optional(),
  trustedCollectives: z.array(z.string()).describe(
    "Collectives whose extensions are trusted",
  ).optional(),
  trustMemberCollectives: z.boolean().describe(
    "Whether extensions from collectives you belong to are trusted",
  ).optional(),
  extensionInstallPolicy: z.enum(EXTENSION_INSTALL_POLICY_MODES).describe(
    "Whether explicit extension installs are limited to trusted collectives",
  ).optional(),
  skillMigrationDismissed: z.boolean().describe(
    "Whether the skill migration notice was dismissed",
  ).optional(),
  autoGc: z.boolean().describe(
    "Whether every write prunes data versions by their declared policy",
  ).optional(),
  garbageCollection: GarbageCollectionSchema.optional(),
  resourceSize: ResourceSizeSchema.optional(),
  defaultVault: z.string().describe(
    "Vault used when a command names none",
  ).optional(),
  serverAddress: z.string().describe(
    "Default swamp serve URL for the repository; a member checkout of a team-mode serve sets it here, at the top level",
  ).optional(),
}).describe("Swamp repository configuration (.swamp.yaml)");

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(
  Object.keys(RepoMarkerSchema.shape),
);
const DATASTORE_KEYS: ReadonlySet<string> = new Set(
  Object.keys(DatastoreBlockSchema.shape),
);

/** keeps a file with thousands of stray keys from flooding the log */
export const MAX_KEY_FINDINGS_PER_BLOCK = 20;

export type MarkerBlock = "top" | "datastore";

export type RepoMarkerKeyFinding =
  | {
    readonly kind: "unknown";
    readonly block: MarkerBlock;
    readonly key: string;
  }
  | {
    readonly kind: "misplaced";
    readonly block: MarkerBlock;
    readonly key: string;
  }
  | { readonly kind: "provider_setting"; readonly key: string }
  | {
    readonly kind: "more";
    readonly block: MarkerBlock;
    readonly count: number;
  };

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function capped(
  block: MarkerBlock,
  findings: RepoMarkerKeyFinding[],
): RepoMarkerKeyFinding[] {
  if (findings.length <= MAX_KEY_FINDINGS_PER_BLOCK) return findings;
  return [
    ...findings.slice(0, MAX_KEY_FINDINGS_PER_BLOCK),
    {
      kind: "more",
      block,
      count: findings.length - MAX_KEY_FINDINGS_PER_BLOCK,
    },
  ];
}

/**
 * keys .swamp.yaml carries that swamp does not read where they sit; the
 * removed driver fields are refused elsewhere and the garbageCollection and
 * resourceSize blocks check their own keys
 */
export function checkRepoMarkerKeys(raw: unknown): RepoMarkerKeyFinding[] {
  if (!isMapping(raw)) return [];
  const top: RepoMarkerKeyFinding[] = [];
  for (const key of Object.keys(raw)) {
    if (TOP_LEVEL_KEYS.has(key)) continue;
    if (key === "defaultDriver" || key === "defaultDriverConfig") continue;
    top.push(
      DATASTORE_KEYS.has(key)
        ? { kind: "misplaced", block: "top", key }
        : { kind: "unknown", block: "top", key },
    );
  }

  const datastore = raw.datastore;
  const inDatastore: RepoMarkerKeyFinding[] = [];
  if (isMapping(datastore)) {
    const providerBacked = typeof datastore.type === "string" &&
      datastore.type !== "filesystem";
    for (const key of Object.keys(datastore)) {
      if (DATASTORE_KEYS.has(key)) continue;
      if (TOP_LEVEL_KEYS.has(key)) {
        inDatastore.push({ kind: "misplaced", block: "datastore", key });
      } else if (providerBacked) {
        inDatastore.push({ kind: "provider_setting", key });
      } else {
        inDatastore.push({ kind: "unknown", block: "datastore", key });
      }
    }
  }

  return [...capped("top", top), ...capped("datastore", inDatastore)];
}

// JSON quoting escapes C0 controls; C1 controls and bidi overrides can also
// restyle or reorder a terminal line, so they are escaped too
function quoted(text: string): string {
  return JSON.stringify(text).replace(
    /[\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function keyPath(block: MarkerBlock, key: string): string {
  return quoted(block === "top" ? key : `datastore.${key}`);
}

/** the warning for one finding; every key is quoted and escaped */
export function formatRepoMarkerKeyFinding(
  finding: RepoMarkerKeyFinding,
): string {
  switch (finding.kind) {
    case "unknown":
      return `ignoring unknown key ${keyPath(finding.block, finding.key)}`;
    case "misplaced":
      return finding.block === "top"
        ? `ignoring ${keyPath("top", finding.key)}: it belongs under datastore`
        : `ignoring ${
          keyPath("datastore", finding.key)
        }: it belongs at the top level of .swamp.yaml, not under datastore`;
    case "provider_setting":
      return `ignoring unknown key ${
        keyPath("datastore", finding.key)
      }: a datastore provider's own settings go under datastore.config`;
    case "more":
      return `ignoring ${finding.count} more unknown ${
        finding.count === 1 ? "key" : "keys"
      } ${finding.block === "top" ? "at the top level" : "under datastore"}`;
  }
}
