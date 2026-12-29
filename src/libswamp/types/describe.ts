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
  type ModelDefinition,
  modelRegistry,
} from "../../domain/models/model.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import {
  attachedLifecycleGraphs,
  type LifecycleGraph,
  lifecycleGraph,
  type LifecycleGraphError,
} from "../../domain/models/lifecycle.ts";
import {
  extensionCandidateNames,
  resolveModelType,
} from "../../domain/extensions/extension_auto_resolver.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { behaviorTypeNotFound } from "../errors.ts";
import {
  buildDataOutputSpecs,
  type DataOutputSpecDescribeData,
  type MethodDescribeData,
  toMethodDescribeData,
  zodToJsonSchema,
} from "./schema_helpers.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
export interface TypeDescribeData {
  type: {
    raw: string;
    normalized: string;
  };
  version: string;
  globalArguments?: object;
  dataOutputSpecs?: DataOutputSpecDescribeData[];
  methods: MethodDescribeData[];
  /** present only for a type with a lifecycle, or an attached one that cannot be used */
  lifecycle?: LifecycleGraph | LifecycleGraphError;
  /** each lifecycle attached to it, in place of lifecycle, when two or more attach and one selects */
  attachedLifecycles?: Array<LifecycleGraph | LifecycleGraphError>;
}

export type TypeDescribeEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: TypeDescribeData }
  | { kind: "error"; error: SwampError };

export interface TypeDescribeDeps {
  resolveModelType: (
    type: ModelType,
  ) => Promise<ModelDefinition | undefined>;
  typesProvidedByExtension?: (extensionName: string) => string[];
  /** absent where no outbound registry lookup is wanted */
  findExtensionForType?: (normalizedType: string) => Promise<string | null>;
}

export function createTypeDescribeDeps(
  options: {
    findExtensionForType?: (normalizedType: string) => Promise<string | null>;
  } = {},
): TypeDescribeDeps {
  return {
    ...(options.findExtensionForType
      ? { findExtensionForType: options.findExtensionForType }
      : {}),
    resolveModelType: (type) => resolveModelType(type, null),
    typesProvidedByExtension: (extensionName) =>
      modelRegistry.typesProvidedByExtension(extensionName).map((t) =>
        t.normalized
      ),
  };
}

function lifecycleBlock(
  definition: ModelDefinition,
): {
  lifecycle?: LifecycleGraph | LifecycleGraphError;
  attachedLifecycles?: Array<LifecycleGraph | LifecycleGraphError>;
} {
  const attachedLifecycles = attachedLifecycleGraphs(
    definition,
    definition.methods,
  );
  if (attachedLifecycles) return { attachedLifecycles };
  const lifecycle = lifecycleGraph(definition, definition.methods);
  return lifecycle ? { lifecycle } : {};
}

export async function* typeDescribe(
  _ctx: LibSwampContext,
  deps: TypeDescribeDeps,
  modelType: ModelType,
): AsyncIterable<TypeDescribeEvent> {
  yield* withGeneratorSpan(
    "swamp.type.describe",
    {},
    (async function* () {
      yield { kind: "resolving" };

      const definition = await deps.resolveModelType(modelType);
      if (!definition) {
        const installed = installedProvider(modelType.normalized, deps);
        const hint = installed !== null
          ? installedExtensionHint(installed.name, installed.types)
          : registryHint(
            modelType.normalized,
            await registryProvider(modelType.normalized, deps),
          );
        yield {
          kind: "error",
          error: behaviorTypeNotFound(`${modelType.raw}\n\n${hint}`),
        };
        return;
      }

      const globalArguments = definition.globalArguments
        ? zodToJsonSchema(definition.globalArguments)
        : undefined;

      const specs = buildDataOutputSpecs(
        definition.resources,
        definition.files,
      );

      const methods: MethodDescribeData[] = Object.entries(definition.methods)
        .map(
          ([name, method]) => toMethodDescribeData(name, method),
        );

      yield {
        kind: "completed",
        data: {
          type: {
            raw: modelType.raw,
            normalized: modelType.normalized,
          },
          version: definition.version,
          globalArguments,
          dataOutputSpecs: specs.length > 0 ? specs : undefined,
          methods,
          ...lifecycleBlock(definition),
        },
      };
    })(),
  );
}

function installedExtensionHint(
  extensionName: string,
  types: string[],
): string {
  if (types.length === 1) {
    return `Did you mean ${
      types[0]
    }? (provided by installed extension ${extensionName})`;
  }
  return `Did you mean one of these types provided by installed extension ${extensionName}?\n` +
    types.map((type) => `  ${type}`).join("\n");
}

function installedProvider(
  normalized: string,
  deps: TypeDescribeDeps,
): { name: string; types: string[] } | null {
  if (!deps.typesProvidedByExtension) return null;
  for (const name of extensionCandidateNames(normalized)) {
    const types = deps.typesProvidedByExtension(name);
    if (types.length > 0) return { name, types };
  }
  return null;
}

async function registryProvider(
  normalized: string,
  deps: TypeDescribeDeps,
): Promise<string | null> {
  if (!deps.findExtensionForType) return null;
  try {
    return await deps.findExtensionForType(normalized);
  } catch {
    return null;
  }
}

/** names an extension only when the registry lookup returned one */
function registryHint(normalized: string, installName: string | null): string {
  const search = `This type may be available as an extension:\n` +
    `  Search:  swamp extension search ${deriveSearchTerm(normalized)}`;
  return installName === null
    ? search
    : `${search}\n  Install: swamp extension pull ${installName}`;
}

function deriveSearchTerm(normalized: string): string {
  let stripped = normalized;
  if (stripped.startsWith("@")) {
    stripped = stripped.slice(1);
  }
  const firstSlash = stripped.indexOf("/");
  if (firstSlash !== -1) {
    return stripped.slice(firstSlash + 1);
  }
  return stripped;
}
