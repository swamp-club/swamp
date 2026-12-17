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

import type { z } from "zod";
import { UserError } from "../errors.ts";
import {
  getSensitiveFieldsForResolution,
  parseStoredVaultReference,
  placeKeysOf,
  SENSITIVE_FIELDS_ALL,
} from "../models/data_writer.ts";
import type { ResourceOutputSpec } from "../models/model.ts";
import { ModelType } from "../models/model_type.ts";
import {
  maskRefusedIssues,
  type ReportedIssue,
} from "../models/sensitive_field_extractor.ts";
import { ResourceSensitiveFieldsInvalidError } from "../vaults/secret_reference_errors.ts";
import { MAX_CAPABILITY_PREDICATE_LENGTH } from "./data_query_service.ts";
import type { DataRecord } from "./data_record.ts";

export interface FindResourceQuery {
  modelType: string;
  spec: string;
  name: string;
}

export interface FoundResource {
  modelName: string;
  modelId: string;
  modelType: string;
  namespace: string;
  name: string;
  version: number;
  attributes: Record<string, unknown>;
}

export interface InvalidResource {
  modelName: string;
  modelId: string;
  modelType: string;
  namespace: string;
  name: string;
  version: number;
  reason: string;
  issues: ReportedIssue[];
}

export interface FindResourceResult {
  records: FoundResource[];
  invalid: InvalidResource[];
}

export interface FindResourcePorts {
  /** must load attributes: the predicate never names them */
  query: (predicate: string) => Promise<DataRecord[]>;
  callerModelType: ModelType;
  callerResources: Record<string, ResourceOutputSpec> | undefined;
}

export function findResourcePredicate(query: FindResourceQuery): string {
  return lookupOf(query).predicate;
}

function lookupOf(
  query: FindResourceQuery,
): { predicate: string; modelType: string } {
  for (const field of ["modelType", "spec", "name"] as const) {
    const value = (query as unknown as Record<string, unknown>)?.[field];
    if (typeof value !== "string" || value.trim() === "") {
      throw new UserError(
        `findResource: ${field} must be a non-empty string`,
      );
    }
  }
  let modelType: string;
  try {
    modelType = ModelType.create(query.modelType).normalized;
  } catch (error) {
    throw new UserError(
      `findResource: modelType: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  // a delete or rename leaves a marker as the latest version; != keeps rows of unknown lifecycle
  const predicate = `modelType == ${JSON.stringify(modelType)}` +
    ` && specName == ${JSON.stringify(query.spec)}` +
    ` && name == ${JSON.stringify(query.name)}` +
    ` && dataType == "resource" && lifecycle != "deleted"`;
  if (predicate.length > MAX_CAPABILITY_PREDICATE_LENGTH) {
    throw new UserError(
      `findResource: the lookup's query is ${predicate.length} characters, over the ${MAX_CAPABILITY_PREDICATE_LENGTH}-character limit; shorten the model type, spec or name`,
    );
  }
  return { predicate, modelType };
}

/** bad stored records go to invalid and never throw */
export async function findResources(
  query: FindResourceQuery,
  ports: FindResourcePorts,
): Promise<FindResourceResult> {
  const { predicate, modelType } = lookupOf(query);
  const ownType = modelType === ports.callerModelType.normalized;
  const resources = ports.callerResources ?? {};
  const spec = ownType && Object.hasOwn(resources, query.spec)
    ? resources[query.spec]
    : undefined;
  if (ownType && !spec) {
    const declared = Object.keys(resources).join(", ");
    throw new UserError(
      `findResource: spec '${query.spec}' is not a resource spec of '${ports.callerModelType.normalized}'. Declared resource specs: ${
        declared || "(none)"
      }`,
    );
  }

  const result: FindResourceResult = { records: [], invalid: [] };
  for (const record of await ports.query(predicate)) {
    const identity = {
      modelName: record.modelName,
      modelId: record.modelId,
      modelType: record.modelType,
      namespace: record.namespace,
      name: record.name,
      version: record.version,
    };
    const attributes = record.attributes ?? {};
    const refusal = spec
      ? checkAttributes(spec, ports.callerResources, record, attributes)
      : undefined;
    if (refusal) {
      result.invalid.push({ ...identity, ...refusal });
    } else {
      result.records.push({ ...identity, attributes });
    }
  }
  return result;
}

function checkAttributes(
  spec: ResourceOutputSpec,
  resources: Record<string, ResourceOutputSpec> | undefined,
  record: DataRecord,
  attributes: Record<string, unknown>,
): { reason: string; issues: ReportedIssue[] } | undefined {
  let vaulted: (string | number)[][];
  try {
    vaulted = vaultedPlaces(
      attributes,
      getSensitiveFieldsForResolution(
        record.tags ?? {},
        resources,
        record.name,
      ),
    );
  } catch (error) {
    if (error instanceof ResourceSensitiveFieldsInvalidError) {
      return { reason: error.message, issues: [] };
    }
    throw error;
  }

  let parsed: ReturnType<z.ZodTypeAny["safeParse"]>;
  try {
    parsed = spec.schema.safeParse(attributes);
  } catch {
    // the schema's own code threw, and its message may carry the input
    return {
      reason:
        `the '${record.specName}' schema check threw while reading the stored attributes`,
      issues: [],
    };
  }
  if (parsed.success) return undefined;

  // a vaulted field holds its reference text, which a typed schema refuses
  const issues = parsed.error.issues.filter((issue) =>
    !vaulted.some((place) => startsWith(issue.path, place))
  );
  if (issues.length === 0) return undefined;
  return {
    reason:
      `the stored attributes do not match the '${record.specName}' schema`,
    issues: maskRefusedIssues(spec.schema, attributes, issues),
  };
}

function vaultedPlaces(
  attributes: Record<string, unknown>,
  sensitiveFields: ReturnType<typeof getSensitiveFieldsForResolution>,
): (string | number)[][] {
  if (sensitiveFields === null) return [];
  const places = sensitiveFields === SENSITIVE_FIELDS_ALL
    ? Object.keys(attributes).map((key) => [key])
    : sensitiveFields.map(placeKeysOf);
  return places.filter((keys) => {
    const value = valueAt(attributes, keys);
    return typeof value === "string" &&
      parseStoredVaultReference(value) !== undefined;
  });
}

function valueAt(
  data: Record<string, unknown>,
  keys: readonly (string | number)[],
): unknown {
  let current: unknown = data;
  for (const key of keys) {
    if (
      current === null || typeof current !== "object" ||
      !Object.hasOwn(current, key)
    ) {
      return undefined;
    }
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
}

function startsWith(
  path: readonly PropertyKey[],
  place: readonly (string | number)[],
): boolean {
  return place.length <= path.length &&
    place.every((key, i) => String(path[i]) === String(key));
}
