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

import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "../expressions/expression_references.ts";

const count = z.number().int().nonnegative();

function isCount(value: unknown): boolean {
  return count.safeParse(value).success;
}

// z.record drops a __proto__ key, and label keys are free text
const countsByName = z.custom<Record<string, number>>(
  (value) =>
    typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.values(value).every(isCount),
  { message: "expected a mapping of names to counts" },
).transform((value) => Object.fromEntries(Object.entries(value)));

type ObjectMode = "strict" | "strip" | "loose";

function objectOf<T extends z.ZodRawShape>(shape: T, mode: ObjectMode) {
  switch (mode) {
    case "strict":
      return z.strictObject(shape);
    case "strip":
      return z.object(shape);
    case "loose":
      return z.looseObject(shape);
  }
}

const CLOSED_VALUES = {
  serveYamlVersion: z.union([z.literal(1), z.literal(2)]),
  deploymentMode: z.enum(["local", "durable", "durable (limited)"]),
  datastoreFormat: z.enum(["v2", "v3"]),
  authMode: z.enum(["none", "token", "oauth"]),
  federationRole: z.enum(["hub", "member", "none"]),
  teamRole: z.enum(["leader", "follower", "peer", "single"]),
};

// a hub must read values a later swamp adds; the closed lists bind only what this swamp emits
const OPEN_VALUES = {
  serveYamlVersion: z.number().int().positive(),
  deploymentMode: z.string().min(1),
  datastoreFormat: z.string().min(1),
  authMode: z.string().min(1),
  federationRole: z.string().min(1),
  teamRole: z.string().min(1),
};

// adding a field is an architecture decision: the allowlist is the contract
function fingerprintSchema(
  mode: ObjectMode,
  values: typeof CLOSED_VALUES | typeof OPEN_VALUES,
) {
  return objectOf({
    swampVersion: z.string(),
    platform: z.string(),
    arch: z.string(),
    serveYamlVersion: values.serveYamlVersion,
    deploymentMode: values.deploymentMode,
    datastoreKind: z.string(),
    datastoreFormat: values.datastoreFormat,
    vaultKinds: z.array(z.string()),
    authMode: values.authMode,
    tls: z.boolean(),
    remoteOnly: z.boolean(),
    loopbackOnly: z.boolean(),
    federationRole: values.federationRole,
    extensions: z.array(
      objectOf({ name: z.string(), version: z.string() }, mode),
    ),
    settingsHash: z.string().regex(/^[0-9a-f]{64}$/),
    workers: objectOf({
      total: count,
      byVersion: countsByName,
      byLabelKey: countsByName,
    }, mode),
    team: objectOf({
      role: values.teamRole,
      nodes: z.number().int().positive(),
    }, mode).nullable(),
    startedAt: z.string().nullable(),
    ready: z.boolean().nullable(),
  }, mode);
}

export const FingerprintSchema = fingerprintSchema("strict", CLOSED_VALUES);

/** what a hub accepts from a member: a newer member's unknown fields are dropped, never stored */
export const FingerprintWireSchema = fingerprintSchema("strip", OPEN_VALUES);

/** a stored record's fingerprint: a newer hub's unknown fields are read past and kept */
export const FingerprintRecordSchema = fingerprintSchema("loose", OPEN_VALUES);

export type FingerprintProps = z.infer<typeof FingerprintSchema>;
export type FingerprintWorkers = FingerprintProps["workers"];

/** outside hash(): a pool change is not configuration drift */
const POOL_FIELDS = ["workers"] as const;
/** outside hash(): known only to a running serve */
const RUNTIME_FIELDS = ["team", "startedAt", "ready"] as const;

/** left out of hash(); a change here alone never creates a data version. Seen records hold it, so unknown keys drop */
export const FingerprintRuntimeSchema = FingerprintWireSchema.pick({
  team: true,
  startedAt: true,
  ready: true,
});

export type FingerprintRuntime = z.infer<typeof FingerprintRuntimeSchema>;

export type FingerprintStaticFields = Omit<
  FingerprintProps,
  typeof POOL_FIELDS[number] | typeof RUNTIME_FIELDS[number]
>;

function normalized(props: FingerprintProps): FingerprintProps {
  return {
    ...props,
    vaultKinds: [...new Set(props.vaultKinds)].sort(),
    extensions: [...props.extensions].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    ),
  };
}

export class Fingerprint {
  /**
   * props holds the contract fields only; stored is what toJSON writes, which
   * for a record read from a newer hub also carries the fields it added
   */
  private constructor(
    private readonly props: FingerprintProps,
    private readonly stored: unknown,
  ) {}

  /** refuses a missing field or any field outside the contract */
  static create(input: unknown): Fingerprint {
    const props = normalized(FingerprintSchema.parse(input));
    return new Fingerprint(props, props);
  }

  static fromJSON(json: unknown): Fingerprint {
    return Fingerprint.create(json);
  }

  static fromWire(input: unknown): Fingerprint {
    const props = normalized(FingerprintWireSchema.parse(input));
    return new Fingerprint(props, props);
  }

  static fromRecord(input: unknown): Fingerprint {
    const stored = FingerprintRecordSchema.parse(input);
    return new Fingerprint(
      normalized(FingerprintWireSchema.parse(stored)),
      stored,
    );
  }

  toJSON(): FingerprintProps {
    return structuredClone(this.stored) as FingerprintProps;
  }

  /** the contract fields alone, whatever a record carried beside them */
  fields(): FingerprintProps {
    return structuredClone(this.props);
  }

  staticFields(): FingerprintStaticFields {
    const fields: Record<string, unknown> = { ...this.props };
    for (const key of [...POOL_FIELDS, ...RUNTIME_FIELDS]) delete fields[key];
    return structuredClone(fields) as FingerprintStaticFields;
  }

  runtime(): FingerprintRuntime {
    return structuredClone({
      team: this.props.team,
      startedAt: this.props.startedAt,
      ready: this.props.ready,
    });
  }

  /** changes only when configuration does */
  hash(): string {
    return sha256(canonicalJson(this.staticFields()));
  }

  equals(other: Fingerprint): boolean {
    return canonicalJson(this.props) === canonicalJson(other.props);
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** the merged serve settings the settings hash reads, by their merged option names */
export interface FingerprintSettingsSource {
  readonly authMode: string;
  /** a path: only whether it is set reaches the hash */
  readonly certFile?: string;
  readonly remoteOnly: boolean;
  readonly verifyOnEnroll: boolean;
  readonly dispatchEnvAllow?: string;
  readonly reservedWorkerLabels?: string;
  readonly maxConcurrentRuns?: number;
  readonly minWorkers?: number;
  readonly maxRunsPerPrincipal?: number;
  readonly maxRunDuration?: string;
  readonly approveRequiresExplicitGrant: boolean;
  readonly signalRequiresExplicitGrant: boolean;
  readonly tagRequiresExplicitGrant: boolean;
  readonly stepsRequireExplicitGrant?: boolean;
  readonly grantReload: string;
  readonly hotReload: boolean;
  readonly reusePort: boolean;
  readonly schedule: boolean;
  readonly dashboard: boolean;
  readonly autoResume: boolean;
  readonly shutdownDrainTimeout?: string;
  readonly restrictedModelTypes?: string;
  readonly restrictedCommands?: string;
}

function names(list: string | undefined): string[] {
  if (list === undefined) return [];
  return [
    ...new Set(list.split(",").map((s) => s.trim()).filter((s) => s !== "")),
  ].sort();
}

// copies field by field, so a setting outside the list can never reach the hash
export function computeSettingsHash(source: FingerprintSettingsSource): string {
  const reservedWorkerLabels = names(source.reservedWorkerLabels);
  return sha256(canonicalJson({
    // only when set, so a node without it hashes as it did before the setting
    ...(reservedWorkerLabels.length > 0 ? { reservedWorkerLabels } : {}),
    ...(source.stepsRequireExplicitGrant
      ? { stepsRequireExplicitGrant: true }
      : {}),
    ...(source.minWorkers !== undefined
      ? { minWorkers: source.minWorkers }
      : {}),
    authMode: source.authMode,
    tls: !!source.certFile,
    remoteOnly: source.remoteOnly,
    verifyOnEnroll: source.verifyOnEnroll,
    dispatchEnvAllow: names(source.dispatchEnvAllow),
    maxConcurrentRuns: source.maxConcurrentRuns ?? null,
    maxRunsPerPrincipal: source.maxRunsPerPrincipal ?? null,
    maxRunDuration: source.maxRunDuration ?? null,
    approveRequiresExplicitGrant: source.approveRequiresExplicitGrant,
    signalRequiresExplicitGrant: source.signalRequiresExplicitGrant,
    tagRequiresExplicitGrant: source.tagRequiresExplicitGrant,
    grantReload: source.grantReload,
    hotReload: source.hotReload,
    reusePort: source.reusePort,
    schedule: source.schedule,
    dashboard: source.dashboard,
    autoResume: source.autoResume,
    shutdownDrainTimeout: source.shutdownDrainTimeout ?? null,
    restrictedModelTypes: names(source.restrictedModelTypes),
    restrictedCommands: names(source.restrictedCommands),
  }));
}
