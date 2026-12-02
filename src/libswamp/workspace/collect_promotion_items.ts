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

import { serverNameViolation } from "../../domain/promotion/server_name_rule.ts";
import { join } from "@std/path";
import { otherLockfileNames } from "../../infrastructure/persistence/installed_entries.ts";
import type { Definition } from "../../domain/definitions/definition.ts";
import type { DefinitionRepository } from "../../domain/definitions/repositories.ts";
import { UserError } from "../../domain/errors.ts";
import { extensionDependencyName } from "../../domain/extensions/extension_manifest.ts";
import { ReleaseChannel } from "../../domain/extensions/release_channel.ts";
import { isControlPlaneModelType } from "../../domain/models/control_plane_types.ts";
import type { ModelRegistry } from "../../domain/models/model.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import {
  PromotionItem,
  promotionItemKey,
  type PromotionItemKind,
} from "../../domain/promotion/promotion_item.ts";
import type {
  PromotionHold,
  PromotionPlanInput,
} from "../../domain/promotion/promotion_plan.ts";
import type {
  NamedItem,
  ReferenceTargets,
  StepReference,
  UnresolvedStepReference,
} from "../../domain/promotion/step_references.ts";
import {
  type BehaviorSchemas,
  refusedSensitivePaths,
} from "../../domain/promotion/vault_reference_rule.ts";
import type { VaultConfig } from "../../domain/vaults/vault_config.ts";
import { isReservedVaultName } from "../../domain/vaults/vault_name.ts";
import type {
  VaultTypeInfo,
  VaultTypeRegistry,
} from "../../domain/vaults/vault_type_registry.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import { listWorkflows } from "../../domain/workflows/workflow_listing.ts";
import { readManifestDependenciesAt } from "../../infrastructure/persistence/local_manifest_reader.ts";
import { resolvePulledExtensionsRoot } from "../../infrastructure/persistence/paths.ts";
import { assertContainedPath } from "../../infrastructure/persistence/safe_path.ts";
import type {
  ReadableVaultConfigs,
  YamlVaultConfigRepository,
} from "../../infrastructure/persistence/yaml_vault_config_repository.ts";
import type { LibSwampContext } from "../context.ts";
import {
  createExtensionListDeps,
  extensionList,
  type ExtensionListEntry,
} from "../extensions/list.ts";
import {
  detectLocalEditsForExtension,
  type LocalEditsStatus,
} from "../extensions/local_edits.ts";
import { isVersionConstraint } from "../extensions/pull.ts";
import { result } from "../stream.ts";
import {
  type ExtensionCodeDirs,
  findLocalExtensionCode,
  type LocalExtensionCode,
} from "./local_extension_code.ts";

/** the types of the workspace collected, which another repo's must not stand in for */
export interface WorkspaceTypes {
  /** undefined when the type is not loaded; never installs it */
  behaviorSchemas(type: ModelType): Promise<BehaviorSchemas | undefined>;
  /** undefined when the type is not loaded; never installs it */
  vaultType(type: string): Promise<VaultTypeInfo | undefined>;
}

export interface PromotionCollectionDeps {
  readonly types: WorkspaceTypes;
  localCode(): Promise<LocalExtensionCode>;
  extensions(): Promise<readonly ExtensionListEntry[]>;
  localEdits(entry: ExtensionListEntry): Promise<LocalEditsStatus>;
  extensionDependencies(name: string): readonly string[];
  vaults(): Promise<ReadableVaultConfigs>;
  behaviors(): Promise<readonly StoredBehavior[]>;
  /** the workspace's own, without those of its extensions */
  workflows(): Promise<readonly Workflow[]>;
  /** every workflow a step of this workspace can name */
  workflowTargets(): Promise<readonly NamedItem[]>;
}

interface StoredBehavior {
  readonly definition: Definition;
  readonly type: ModelType;
}

export type ExtensionRefusalReason =
  | Exclude<LocalEditsStatus, "match">
  | "no-exact-version"
  | "other-version-on-disk";

export interface RefusedExtension {
  readonly name: string;
  readonly reason: ExtensionRefusalReason;
}

export interface DuplicatedItem {
  readonly kind: PromotionItemKind;
  readonly name: string;
}

export interface WorkspaceRefusals {
  readonly extensions: readonly RefusedExtension[];
  readonly localCode: LocalExtensionCode;
  readonly duplicated: readonly DuplicatedItem[];
}

export interface PromotionCollection {
  readonly local: PromotionPlanInput["local"];
  /** by extension name; the stable channel when it has none */
  readonly channels: ReadonlyMap<string, string>;
  /** by item key: the type that is not loaded */
  readonly unloadedTypes: ReadonlyMap<string, string>;
  /** by item key; paths only, never a value */
  readonly refusedPaths: ReadonlyMap<string, readonly string[]>;
  /** by item key: the naming rule a create on the server would refuse it by */
  readonly nameRules: ReadonlyMap<string, string>;
  /** by item key */
  readonly unresolved: ReadonlyMap<string, readonly UnresolvedStepReference[]>;
  /** by item key */
  readonly computed: ReadonlyMap<string, readonly StepReference[]>;
}

export type PromotionCollectionResult =
  | { readonly ok: true; readonly collection: PromotionCollection }
  | { readonly ok: false; readonly refusals: WorkspaceRefusals };

/** for a process that loads its extensions from the workspace itself */
export function typesOfRegistries(
  models: ModelRegistry,
  vaults: VaultTypeRegistry,
): WorkspaceTypes {
  return {
    behaviorSchemas: async (type) => {
      await models.ensureLoaded();
      await models.ensureTypeLoaded(type);
      return models.get(type);
    },
    vaultType: async (type) => {
      await vaults.ensureLoaded();
      await vaults.ensureTypeLoaded(type);
      return vaults.get(type);
    },
  };
}

export function createPromotionCollectionDeps(options: {
  readonly repoDir: string;
  readonly lockfilePath: string;
  /** the in-repo lockfile that auto-resolved extensions are recorded in */
  readonly localLockfilePath?: string;
  readonly codeDirs: ExtensionCodeDirs;
  readonly types: WorkspaceTypes;
  readonly definitions: Pick<DefinitionRepository, "findAllGlobal">;
  readonly vaults: Pick<YamlVaultConfigRepository, "findAllReadable">;
  readonly ownWorkflows: Pick<WorkflowRepository, "findAll">;
  readonly allWorkflows: WorkflowRepository;
  readonly ctx: LibSwampContext;
}): PromotionCollectionDeps {
  const { repoDir, lockfilePath, localLockfilePath } = options;
  const pulledRoot = resolvePulledExtensionsRoot(repoDir);
  return {
    types: options.types,
    localCode: () => findLocalExtensionCode(repoDir, options.codeDirs),
    extensions: async () => {
      const deps = await createExtensionListDeps(
        repoDir,
        lockfilePath,
        localLockfilePath,
      );
      const { data } = await result(extensionList(options.ctx, deps));
      return data.extensions;
    },
    localEdits: async ({ name, autoResolved }) => {
      try {
        assertContainedPath(name, pulledRoot);
      } catch {
        return "no-anchor";
      }
      const ownLockfile = autoResolved
        ? localLockfilePath ?? lockfilePath
        : lockfilePath;
      return await detectLocalEditsForExtension(
        repoDir,
        name,
        ownLockfile,
        undefined,
        (await otherLockfileNames(repoDir, ownLockfile)).names,
      );
    },
    extensionDependencies: (name) =>
      readManifestDependenciesAt(join(pulledRoot, name, "manifest.yaml")),
    vaults: () => options.vaults.findAllReadable(),
    behaviors: () => options.definitions.findAllGlobal(),
    workflows: () => options.ownWorkflows.findAll(),
    workflowTargets: () => listWorkflows(options.allWorkflows),
  };
}

/** reads the workspace and writes nothing */
export async function collectPromotionItems(
  ctx: LibSwampContext,
  deps: PromotionCollectionDeps,
): Promise<PromotionCollectionResult> {
  const localCode = await deps.localCode();
  const extensions = await deps.extensions();
  const refusedExtensions = await refusedExtensionsOf(deps, extensions);
  const { configs, unreadable } = await deps.vaults();
  for (const { path } of unreadable) {
    ctx.logger.warn`Skipping vault config file ${path}, which does not parse`;
  }
  const vaults = configs.filter(({ name }) => !isReservedVaultName(name));
  const behaviors = (await deps.behaviors())
    .filter(({ type }) => !isControlPlaneModelType(type.normalized));
  const workflows = await deps.workflows();
  const duplicated = [
    ...duplicates("vault", vaults),
    ...duplicates("behavior", behaviors.map(({ definition }) => definition)),
    ...duplicates("workflow", workflows),
  ];
  if (
    refusedExtensions.length > 0 || localCode.files.length > 0 ||
    localCode.mounts.length > 0 || duplicated.length > 0
  ) {
    return {
      ok: false,
      refusals: { extensions: refusedExtensions, localCode, duplicated },
    };
  }

  const items: PromotionItem[] = extensions.map(({ name, version }) =>
    PromotionItem.extension(name, version)
  );
  const held = new Map<string, PromotionHold>();
  const unloadedTypes = new Map<string, string>();
  const holdUnloaded = ({ key, content }: PromotionItem) => {
    held.set(key, "type_not_loaded");
    unloadedTypes.set(key, content.type as string);
  };
  for (const vault of vaults) {
    const { item, type } = await collectVault(deps.types, vault);
    items.push(item);
    if (type === undefined) holdUnloaded(item);
    else if (requiresConfig(type)) held.set(item.key, "vault_needs_config");
  }
  const refusedPaths = new Map<string, readonly string[]>();
  for (const behavior of behaviors) {
    const { item, refused } = await collectBehavior(deps.types, behavior);
    items.push(item);
    if (refused === undefined) {
      holdUnloaded(item);
      continue;
    }
    if (refused.length === 0) continue;
    held.set(item.key, "vault_rule");
    refusedPaths.set(item.key, refused);
  }
  const unresolved = new Map<string, readonly UnresolvedStepReference[]>();
  const computed = new Map<string, readonly StepReference[]>();
  const targets: ReferenceTargets = {
    behaviors: behaviors.map(({ definition: { id, name } }) => ({ id, name })),
    workflows: await deps.workflowTargets(),
  };
  for (const workflow of workflows) {
    const key = promotionItemKey("workflow", workflow.name);
    const named = readItem(
      "workflow",
      workflow.name,
      () => PromotionItem.workflow(workflow.toData(), targets),
    );
    if (!named.ok) {
      held.set(key, "unresolved_step_id");
      unresolved.set(key, named.unresolved);
      continue;
    }
    items.push(named.item);
    if (named.computed.length > 0) computed.set(key, named.computed);
  }
  const nameRules = new Map<string, string>();
  for (const { key, kind, name } of items) {
    const rule = serverNameViolation(kind, name);
    // another hold blocks it already, and outlives a server that has the item
    if (rule === undefined || held.has(key)) continue;
    held.set(key, "name_refused");
    nameRules.set(key, rule);
  }
  return {
    ok: true,
    collection: {
      local: { items, held, dependencies: dependenciesOf(deps, extensions) },
      channels: channelsOf(extensions),
      unloadedTypes,
      refusedPaths,
      nameRules,
      unresolved,
      computed,
    },
  };
}

async function refusedExtensionsOf(
  deps: PromotionCollectionDeps,
  extensions: readonly ExtensionListEntry[],
): Promise<RefusedExtension[]> {
  const refused: RefusedExtension[] = [];
  for (const entry of extensions) {
    const reason = await extensionRefusal(deps, entry);
    if (reason !== undefined) refused.push({ name: entry.name, reason });
  }
  return refused;
}

async function extensionRefusal(
  deps: PromotionCollectionDeps,
  entry: ExtensionListEntry,
): Promise<ExtensionRefusalReason | undefined> {
  if (!isExactVersion(entry.version)) return "no-exact-version";
  const edits = await deps.localEdits(entry);
  if (edits !== "match") return edits;
  return entry.onDiskVersion === undefined
    ? undefined
    : "other-version-on-disk";
}

// the lockfile is repo-controlled, so the version can be anything
function isExactVersion(version: unknown): boolean {
  return typeof version === "string" && version !== "" &&
    version === version.trim() && !isVersionConstraint(version);
}

function channelsOf(
  extensions: readonly ExtensionListEntry[],
): Map<string, string> {
  const channels = new Map<string, string>();
  for (const { name, channel } of extensions) {
    if (channel !== undefined && ReleaseChannel.isValid(channel)) {
      channels.set(name, channel);
    }
  }
  return channels;
}

function dependenciesOf(
  deps: PromotionCollectionDeps,
  extensions: readonly ExtensionListEntry[],
): Map<string, readonly string[]> {
  return new Map(
    extensions.map(({ name }) => [
      name,
      deps.extensionDependencies(name).map(extensionDependencyName),
    ]),
  );
}

function duplicates(
  kind: PromotionItemKind,
  items: readonly { readonly name: string }[],
): DuplicatedItem[] {
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const { name } of items) {
    if (seen.has(name)) duplicated.add(name);
    seen.add(name);
  }
  return [...duplicated].map((name) => ({ kind, name }));
}

async function collectVault(
  types: WorkspaceTypes,
  vault: VaultConfig,
): Promise<{ item: PromotionItem; type: VaultTypeInfo | undefined }> {
  const item = PromotionItem.vault(vault.type, vault.name);
  const type = await loadedOrUndefined(() =>
    types.vaultType(item.content.type as string)
  );
  return { item, type };
}

function requiresConfig(type: VaultTypeInfo): boolean {
  if (type.isBuiltIn || !type.createProvider || !type.configSchema) {
    return false;
  }
  try {
    return !type.configSchema.safeParse({}).success;
  } catch {
    // an extension's schema can throw, which is not an answer
    return true;
  }
}

async function collectBehavior(
  types: WorkspaceTypes,
  { definition, type }: StoredBehavior,
): Promise<{
  item: PromotionItem;
  /** undefined when the type gives no schemas to check with */
  refused: readonly string[] | undefined;
}> {
  const item = readItem(
    "behavior",
    definition.name,
    () => PromotionItem.behavior(type.normalized, definition.toData()),
  );
  const schemas = await loadedOrUndefined(() => types.behaviorSchemas(type));
  if (schemas === undefined) return { item, refused: undefined };
  try {
    return { item, refused: refusedSensitivePaths(item, schemas) };
  } catch {
    // a schema's error can hold a value, so nothing of it is kept
    return { item, refused: undefined };
  }
}

async function loadedOrUndefined<T>(
  load: () => Promise<T | undefined>,
): Promise<T | undefined> {
  try {
    return await load();
  } catch {
    // a type that fails to load is one that is not loaded
    return undefined;
  }
}

function readItem<T>(
  kind: PromotionItemKind,
  name: string,
  read: () => T,
): T {
  try {
    return read();
  } catch {
    // a parse error can quote a value of the definition
    throw new UserError(`The ${kind} "${name}" could not be read.`);
  }
}
