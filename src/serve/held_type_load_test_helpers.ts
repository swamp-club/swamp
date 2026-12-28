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
import {
  type LifecycleDefinition,
  LifecycleDefinitionSchema,
} from "../domain/models/lifecycle.ts";
import { type ModelDefinition, modelRegistry } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";

export interface AttachedType {
  type: ModelType;
  /** registers the type, which declares no lifecycle of its own */
  register(): void;
  attach(): void;
}

const attacherPath = (type: ModelType) => `/ext/${type.normalized}.ts`;

/** a type whose lifecycle another extension attaches, on the shared registry */
export function attachedType(
  name: string,
  parts: { timers?: unknown[]; triggers?: unknown[] },
): AttachedType {
  const type = ModelType.create(`@test/${name}-${crypto.randomUUID()}`);
  const sourcePath = attacherPath(type);
  const lifecycle: LifecycleDefinition = LifecycleDefinitionSchema.parse({
    states: ["waiting", "started"],
    transitions: { begin: { from: ["waiting"], to: "started" } },
    ...parts,
  });
  return {
    type,
    register: () =>
      modelRegistry.promoteFromLazy({
        type,
        version: "2026.12.28.1",
        methods: {
          begin: {
            description: "m",
            arguments: z.object({}),
            execute: () => Promise.resolve({}),
          },
        },
      } as unknown as ModelDefinition),
    attach: () =>
      modelRegistry.recordLifecycleAttachment(type, {
        sourcePath,
        owner: "@test/process",
        lifecycle,
      }),
  };
}

/** expects an attacher for each type while fn runs, and cleans the registry after */
export async function withAttachedTypes(
  types: AttachedType[],
  fn: () => Promise<void>,
): Promise<void> {
  try {
    modelRegistry.setExpectedLifecycleAttachers(types.map(({ type }) => ({
      type: type.normalized,
      sourcePath: attacherPath(type),
      owner: "@test/process",
    })));
    await fn();
  } finally {
    modelRegistry.setExpectedLifecycleAttachers([]);
    modelRegistry.clearLoadersForTesting();
    modelRegistry.setExtensionAttacher(null);
    for (const { type } of types) modelRegistry.invalidateType(type);
  }
}

export function registerLazily({ type }: AttachedType): void {
  modelRegistry.registerLazy({
    type,
    bundlePath: "/bundles/held.js",
    sourcePath: "/ext/held.ts",
    version: "2026.12.28.1",
  });
}

/** runs look while the type is registered and its extension has yet to attach */
export async function lookDuringLoad<T>(
  held: AttachedType,
  look: () => Promise<T>,
): Promise<T> {
  const gate = Promise.withResolvers<void>();
  modelRegistry.setTypeLoader(async () => {
    held.register();
    await gate.promise;
    held.attach();
  });
  registerLazily(held);
  const loading = modelRegistry.getOrLoad(held.type);
  if (modelRegistry.get(held.type) === undefined) {
    throw new Error("the base type should be registered before its extension");
  }
  const looked = look();
  // a look that does not wait for the load is over before the gate opens
  await new Promise((resolve) => setTimeout(resolve, 10));
  gate.resolve();
  await loading;
  return await looked;
}
