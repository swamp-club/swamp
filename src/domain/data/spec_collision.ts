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

import { Environment } from "cel-js";
import type { Logger } from "@logtape/logtape";
import { escapeLogTemplate } from "../../infrastructure/logging/logger.ts";
import { celString } from "./data_query_command.ts";
import { type ASTNode, predicateConstrainsName } from "./query_predicate.ts";

export interface SpecCollisionSpec {
  readonly specName: string;
  readonly modelNames: readonly string[];
}

/** one data name a query result holds under more than one spec */
export interface SpecCollision {
  readonly name: string;
  readonly specs: readonly SpecCollisionSpec[];
}

export interface SpecCollisionRecord {
  readonly name: string;
  readonly specName: string;
  readonly modelName: string;
}

export function findSpecCollisions(
  records: Iterable<SpecCollisionRecord>,
): SpecCollision[] {
  const byName = new Map<string, Map<string, Set<string>>>();
  for (const { name, specName, modelName } of records) {
    let specs = byName.get(name);
    if (!specs) byName.set(name, specs = new Map());
    let models = specs.get(specName);
    if (!models) specs.set(specName, models = new Set());
    models.add(modelName);
  }
  const collisions: SpecCollision[] = [];
  for (const name of [...byName.keys()].sort()) {
    const specs = byName.get(name)!;
    if (specs.size < 2) continue;
    collisions.push({
      name,
      specs: [...specs.keys()].sort().map((specName) => ({
        specName,
        modelNames: [...specs.get(specName)!].sort(),
      })),
    });
  }
  return collisions;
}

function describeCollision(collision: SpecCollision): string {
  const specs = collision.specs.map((spec) =>
    `${celString(spec.specName)} (from ${
      spec.modelNames.map(celString).join(", ")
    })`
  );
  return `${celString(collision.name)} has specs ${specs.join(", ")}`;
}

export function formatSpecCollisionWarning(
  collisions: readonly SpecCollision[],
): string {
  const example = collisions[0].specs[0].specName;
  return "The query matched records of more than one spec under one data " +
    `name: ${collisions.map(describeCollision).join("; ")}. ` +
    `Add specName == ${celString(example)} (or the spec you mean) to the ` +
    "predicate to read one spec.";
}

export function logSpecCollisionWarning(
  logger: Logger,
  collisions: readonly SpecCollision[],
): void {
  if (collisions.length === 0) return;
  logger.warn(escapeLogTemplate(formatSpecCollisionWarning(collisions)));
}

/** the union of collisions found over separate record sets */
export function mergeSpecCollisions(
  ...sets: readonly (readonly SpecCollision[] | undefined)[]
): SpecCollision[] {
  return findSpecCollisions(
    sets.flatMap((collisions) =>
      (collisions ?? []).flatMap(({ name, specs }) =>
        specs.flatMap(({ specName, modelNames }) =>
          modelNames.map((modelName) => ({ name, specName, modelName }))
        )
      )
    ),
  );
}

function isCollisionRecord(value: unknown): value is SpecCollisionRecord {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.name === "string" &&
    typeof record.specName === "string" &&
    typeof record.modelName === "string";
}

const predicateEnvironment = new Environment({
  unlistedVariablesAreDyn: true,
  homogeneousAggregateLiterals: false,
});

// an unparseable predicate reports nothing, and malformed records are skipped
export function specCollisionsForPredicate(
  predicate: string,
  records: readonly unknown[],
): SpecCollision[] {
  let ast: ASTNode;
  try {
    ast = predicateEnvironment.parse(predicate).ast as ASTNode;
  } catch {
    return [];
  }
  if (!predicateConstrainsName(ast)) return [];
  return findSpecCollisions(records.filter(isCollisionRecord));
}
