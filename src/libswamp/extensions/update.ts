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
  buildUpdateResult,
  checkExtensionVersion,
  type ExtensionUpdateResult,
  type ExtensionUpdateStatus,
  type FailedStatus,
  type HeldStatus,
  type UpdateAvailableStatus,
} from "../../domain/extensions/extension_update_service.ts";
import { type Pin, PinIndex } from "../../domain/extensions/dependency_pins.ts";
import { readRecordedDependencies } from "../../infrastructure/persistence/upstream_extensions.ts";
import { ExtensionApiClient } from "../../infrastructure/http/extension_api_client.ts";
import type { ClientIdentity } from "../../infrastructure/http/client_identity.ts";
import { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import { DuplicateTypeUserError } from "../../domain/extensions/duplicate_type_user_error.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { validationFailed } from "../errors.ts";
import {
  ConflictError,
  type InstallResult,
  isScopedExtensionName,
  isVersionConstraint,
  MAX_DEPENDENCY_DEPTH,
  parseExtensionRef,
  type ShadowedTypeInfo,
} from "./pull.ts";
import { join } from "@std/path";
import { CalVer } from "../../domain/models/calver.ts";
import { parseExtensionManifest } from "../../domain/extensions/extension_manifest.ts";
import { extensionInstallRoots } from "../../infrastructure/persistence/paths.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import {
  ManagedLockfileUnpublishedError,
  refreshManagedLockfile,
} from "./managed_lockfile_transaction.ts";
import { DEFAULT_SWAMP_CLUB_URL } from "../../domain/auth/auth_credentials.ts";

function skillConflictMessage(
  name: string,
  version: string,
  skillDirs: string[],
): string {
  const noun = skillDirs.length === 1 ? "directory" : "directories";
  return `${name} does not own the existing skill ${noun} ` +
    `${skillDirs.join(", ")}; not updated. Run ` +
    `'swamp extension pull ${name}@${version}' to review and confirm.`;
}

function resolveServerUrl(): string {
  return Deno.env.get("SWAMP_CLUB_URL") ?? DEFAULT_SWAMP_CLUB_URL;
}

export type ExtensionUpdateEvent =
  | { kind: "no_extensions" }
  | { kind: "extension_not_installed"; name: string }
  | { kind: "checking"; name: string }
  | { kind: "updating"; name: string; from: string; to: string }
  | {
    kind: "orphans-pruned";
    name: string;
    from: string;
    to: string;
    paths: string[];
  }
  | {
    kind: "pin_overridden";
    name: string;
    version: string;
    pinnedBy: Pin[];
  }
  /** a pin these declare could not be read, and an extension the user did not name moved */
  | { kind: "pins_unknown"; names: string[] }
  | {
    kind: "shadowed-by-local";
    name: string;
    types: ShadowedTypeInfo[];
  }
  | {
    kind: "completed";
    data: ExtensionUpdateResult;
    mode: "check" | "update";
    fallbackLockfile?: boolean;
  }
  | { kind: "error"; error: SwampError };

export interface ExtensionUpdateInput {
  extensionName?: string;
  checkOnly: boolean;
  /** false updates only the named extension, leaving its dependencies */
  upgradeDependencies?: boolean;
  /**
   * true when the lockfile is the in-repo fallback because the datastore could
   * not be resolved, so results may not match the datastore's lockfile; carried
   * on the completed event so both output modes can say so.
   */
  fallbackLockfile?: boolean;
}

type InstallUpgrade = (
  name: string,
  version: string,
  channel?: string,
) => Promise<InstallResult | undefined>;

export interface ExtensionUpdateDeps {
  lockfileRepository: LockfileRepository;
  getExtension: (
    name: string,
    channel?: string,
  ) => Promise<
    {
      latestVersion: string | null;
      deprecatedAt?: string | null;
      deprecationReason?: string | null;
      supersededBy?: string | null;
    } | null
  >;
  /**
   * undefined when the install short-circuited (alreadyPulled in the same call
   * chain); errors propagate as throws.
   */
  installExtension: InstallUpgrade;
  /** for an extension the user did not name; defaults to installExtension */
  installDependency?: InstallUpgrade;
  /** the dependencies the installed manifest lists; null when it is not on disk */
  readDependencies: (name: string) => Promise<string[] | null>;
}

export async function createExtensionUpdateDeps(options: {
  lockfilePath: string;
  repoDir: string;
  serverUrl?: string;
  identity?: ClientIdentity;
  installExtension: InstallUpgrade;
  installDependency?: InstallUpgrade;
}): Promise<ExtensionUpdateDeps> {
  const extensionClient = new ExtensionApiClient(
    options.serverUrl ?? resolveServerUrl(),
    options.identity,
  );
  const apiKey = options.identity?.bearerToken;
  return {
    lockfileRepository: await LockfileRepository.create(options.lockfilePath),
    getExtension: async (name, channel?) => {
      try {
        if (channel && channel !== "stable") {
          const versionInfo = await extensionClient.getLatestVersion(
            name,
            apiKey,
            channel,
          );
          if (!versionInfo) return null;
          const info = await extensionClient.getExtension(name, apiKey);
          return {
            latestVersion: versionInfo.version,
            deprecatedAt: info?.deprecatedAt ?? null,
            deprecationReason: info?.deprecationReason ?? null,
            supersededBy: info?.supersededBy ?? null,
          };
        }
        const info = await extensionClient.getExtension(name, apiKey);
        if (!info) return null;
        return {
          latestVersion: info.latestVersion ?? null,
          deprecatedAt: info.deprecatedAt ?? null,
          deprecationReason: info.deprecationReason ?? null,
          supersededBy: info.supersededBy ?? null,
        };
      } catch {
        return null;
      }
    },
    installExtension: options.installExtension,
    installDependency: options.installDependency,
    readDependencies: async (name) => {
      // the name comes from a pulled manifest or the lockfile, and
      // extensionInstallRoots joins it into a path without a containment check
      if (!isScopedExtensionName(name)) return [];
      const manifestPath = join(
        extensionInstallRoots(options.repoDir, name).extensionRoot,
        "manifest.yaml",
      );
      let content: string;
      try {
        content = await Deno.readTextFile(manifestPath);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return null;
        throw error;
      }
      return parseExtensionManifest(content).dependencies;
    },
  };
}

type CheckedStatus = ReturnType<typeof checkExtensionVersion> | FailedStatus;

async function checkInstalled(
  deps: ExtensionUpdateDeps,
  name: string,
  installedVersion: string,
  installedChannel: string | undefined,
): Promise<CheckedStatus> {
  const extInfo = await deps.getExtension(name, installedChannel);
  if (!extInfo) {
    return {
      status: "not_found",
      name,
      installedVersion,
      error: `Failed to fetch registry info for ${name}.`,
      channel: installedChannel,
    };
  }
  // a lockfile entry can hold a version constraint, which CalVer refuses
  if (
    extInfo.latestVersion !== null &&
    (!CalVer.isValid(installedVersion) ||
      !CalVer.isValid(extInfo.latestVersion))
  ) {
    return {
      status: "failed",
      name,
      installedVersion,
      error:
        `Cannot compare installed version ${installedVersion} with the registry's ${
          extInfo.latestVersion ?? "latest"
        }.`,
      channel: installedChannel,
    };
  }
  return checkExtensionVersion(
    name,
    installedVersion,
    extInfo.latestVersion,
    {
      deprecatedAt: extInfo.deprecatedAt ?? null,
      deprecationReason: extInfo.deprecationReason ?? null,
      supersededBy: extInfo.supersededBy ?? null,
    },
    installedChannel,
  );
}

interface UpgradeOutcome {
  status: ExtensionUpdateStatus;
  result: InstallResult | undefined;
  unpublished?: ManagedLockfileUnpublishedError;
}

/** named: installExtension forces this extension's own files, so only a skill dir can conflict */
async function* upgradeExtension(
  install: InstallUpgrade,
  s: UpdateAvailableStatus,
  installedChannel: string | undefined,
  named: boolean,
): AsyncGenerator<ExtensionUpdateEvent, UpgradeOutcome> {
  yield {
    kind: "updating",
    name: s.name,
    from: s.installedVersion,
    to: s.latestVersion,
  };

  let unpublished: ManagedLockfileUnpublishedError | undefined;
  try {
    let result: InstallResult | undefined;
    try {
      result = await install(
        s.name,
        s.latestVersion,
        installedChannel,
      );
    } catch (error) {
      // updated and recorded; only the datastore publish failed. Count
      // it as updated and raise the error after the report.
      if (!(error instanceof ManagedLockfileUnpublishedError)) {
        throw error;
      }
      unpublished = error;
      result = undefined;
    }
    if (result && result.pruned.length > 0) {
      yield {
        kind: "orphans-pruned",
        name: s.name,
        from: s.installedVersion,
        to: s.latestVersion,
        paths: result.pruned,
      };
    }
    if (result?.shadowedTypes && result.shadowedTypes.length > 0) {
      yield {
        kind: "shadowed-by-local",
        name: s.name,
        types: result.shadowedTypes,
      };
    }
    return {
      status: {
        status: "updated",
        name: s.name,
        previousVersion: s.installedVersion,
        newVersion: s.latestVersion,
        channel: s.channel,
      },
      result,
      unpublished,
    };
  } catch (error) {
    // declined, or no one to ask: available, not failed
    if (error instanceof ConflictError && !named) {
      return {
        status: {
          ...s,
          reason:
            `its upgrade would overwrite existing files; run swamp extension pull ${s.name} to review them`,
        },
        result: undefined,
      };
    }
    // update has no --force; a skill dir conflict sends the user to
    // pull, which asks before writing into the dir.
    const message = error instanceof ConflictError
      ? skillConflictMessage(s.name, s.latestVersion, error.skillDirs)
      : error instanceof Error
      ? error.message
      : String(error);
    // A collision whose rollback could not restore the lockfile
    // keeps the new version installed: say so, not "failed".
    const kept = error instanceof DuplicateTypeUserError &&
        error.rollback.status === "kept"
      ? error.rollback.kept.find((k) => k.name === s.name)
      : undefined;
    return {
      status: kept
        ? {
          status: "kept_with_collision",
          name: s.name,
          previousVersion: s.installedVersion,
          newVersion: kept.version,
          error: message,
          channel: s.channel,
        }
        : {
          status: "failed",
          name: s.name,
          installedVersion: s.installedVersion,
          error: `Update failed: ${message}`,
          channel: s.channel,
        },
      result: undefined,
    };
  }
}

interface DependencyReference {
  name: string;
  /** the exact version the reference names; null for none or a range */
  pinnedVersion: string | null;
}

/** null for a reference whose name is not a scoped extension name */
function parseDependency(dependency: string): DependencyReference | null {
  try {
    const { name, version } = parseExtensionRef(dependency);
    if (!isScopedExtensionName(name)) return null;
    return {
      name,
      pinnedVersion: version !== null && !isVersionConstraint(version)
        ? version
        : null,
    };
  } catch {
    return null;
  }
}

function parseReferences(
  ctx: LibSwampContext,
  name: string,
  dependencies: string[],
): DependencyReference[] {
  return dependencies.flatMap((dependency) => {
    const reference = parseDependency(dependency);
    if (reference === null) {
      ctx.logger.debug`Skipping dependency ${dependency} of ${name}`;
    }
    return reference ?? [];
  });
}

function pinnedReferences(references: DependencyReference[]) {
  return references.flatMap((r) =>
    r.pinnedVersion === null ? [] : [{ name: r.name, version: r.pinnedVersion }]
  );
}

// the lockfile's record first, so a checkout without the files decides the same; null when unknown
async function installedDependencies(
  ctx: LibSwampContext,
  deps: ExtensionUpdateDeps,
  name: string,
): Promise<string[] | null> {
  const entry = deps.lockfileRepository.getEntry(name);
  const recorded = entry ? readRecordedDependencies(entry) : null;
  if (recorded !== null) return recorded;
  try {
    return await deps.readDependencies(name);
  } catch (error) {
    ctx.logger.debug`Could not read the dependencies of ${name}: ${
      error instanceof Error ? error.message : String(error)
    }`;
    return null;
  }
}

interface PinState {
  index: PinIndex;
  /** installed extensions whose pins cannot be read in this checkout; treated as declaring none */
  unknown: Set<string>;
}

async function collectPins(
  ctx: LibSwampContext,
  deps: ExtensionUpdateDeps,
  extra?: { pinner: string; references: DependencyReference[] },
): Promise<PinState> {
  const index = new PinIndex();
  const unknown = new Set<string>();
  for (const name of Object.keys(deps.lockfileRepository.getAllEntries())) {
    if (!isScopedExtensionName(name)) continue;
    const dependencies = await installedDependencies(ctx, deps, name);
    if (dependencies === null) {
      unknown.add(name);
      continue;
    }
    index.replace(
      name,
      pinnedReferences(parseReferences(ctx, name, dependencies)),
    );
  }
  if (extra) index.replace(extra.pinner, pinnedReferences(extra.references));
  return { index, unknown };
}

function heldStatus(
  name: string,
  entry: { version: string; channel?: string },
  latestVersion: string | null,
  pinnedBy: Pin[],
  reason: string,
): HeldStatus {
  return {
    status: "held",
    name,
    installedVersion: entry.version,
    latestVersion,
    pinnedBy,
    reason,
    channel: entry.channel,
  };
}

/** only an unnamed move could have been held, and never by the moved extension's own pins */
function unreadPins(
  pins: PinState,
  statuses: ExtensionUpdateStatus[],
  named?: string,
): string[] {
  const moved = statuses.filter((s) =>
    s.name !== named &&
    (s.status === "updated" || s.status === "update_available")
  ).map((s) => s.name);
  return [...pins.unknown].filter((u) => moved.some((m) => m !== u)).sort();
}

type NodePlan =
  | { kind: "report"; status: CheckedStatus | HeldStatus }
  | { kind: "install"; status: UpdateAvailableStatus };

/** named: the user asked for this extension, so pins never hold it */
async function planNode(
  deps: ExtensionUpdateDeps,
  name: string,
  entry: { version: string; channel?: string },
  pins: PinIndex,
  named: boolean,
): Promise<NodePlan> {
  const decision = named
    ? { kind: "free" as const }
    : pins.decide(name, entry.version);
  if (decision.kind === "move") {
    return {
      kind: "install",
      status: {
        status: "update_available",
        name,
        installedVersion: entry.version,
        latestVersion: decision.version,
        channel: entry.channel,
        reason: `to the pinned version: ${
          decision.pinnedBy.map((p) => `${p.by} pins ${p.version}`).join(", ")
        }`,
        pinnedBy: decision.pinnedBy,
      },
    };
  }
  const status = await checkInstalled(deps, name, entry.version, entry.channel);
  if (decision.kind === "hold") {
    const newer = status.status === "update_available";
    // a deprecation or a failed check says more than the hold
    if (!newer && (decision.atPin || status.status !== "up_to_date")) {
      return { kind: "report", status };
    }
    return {
      kind: "report",
      status: heldStatus(
        name,
        entry,
        newer ? status.latestVersion : null,
        decision.pinnedBy,
        decision.reason,
      ),
    };
  }
  if (status.status !== "update_available") return { kind: "report", status };
  return { kind: "install", status };
}

/** an install's pins, and those of every dependency it put in alongside, which collectPins never saw */
function recordPins(
  ctx: LibSwampContext,
  pins: PinState,
  result: InstallResult,
): void {
  pins.index.replace(
    result.name,
    pinnedReferences(parseReferences(ctx, result.name, result.dependencies)),
  );
  pins.unknown.delete(result.name);
  for (const added of result.dependencyResults) recordPins(ctx, pins, added);
}

interface ClosureOutcome {
  statuses: ExtensionUpdateStatus[];
  results: InstallResult[];
  unpublished?: ManagedLockfileUnpublishedError;
}

async function* walkDependencyClosure(
  ctx: LibSwampContext,
  deps: ExtensionUpdateDeps,
  start: string[],
  visited: Set<string>,
  pins: PinState,
  checkOnly: boolean,
  options: { maxDepth?: number; named?: string },
): AsyncGenerator<ExtensionUpdateEvent, ClosureOutcome> {
  const maxDepth = options.maxDepth ?? MAX_DEPENDENCY_DEPTH;
  const statuses: ExtensionUpdateStatus[] = [];
  const results: InstallResult[] = [];
  let unpublished: ManagedLockfileUnpublishedError | undefined;
  const queue: Array<{ name: string; depth: number }> = [];
  const enqueue = (name: string, depth: number) => {
    if (visited.has(name)) return;
    visited.add(name);
    queue.push({ name, depth });
  };
  for (const name of start) enqueue(name, 0);

  while (queue.length > 0) {
    // a cancelled request stops before the next node; what already landed stays recorded
    if (ctx.signal.aborted) break;
    const { name, depth } = queue.shift()!;
    const entry = deps.lockfileRepository.getEntry(name);
    if (!entry) continue;

    const named = name === options.named;
    yield { kind: "checking", name };
    const plan = await planNode(deps, name, entry, pins.index, named);
    let dependencies: string[] | undefined;
    if (plan.kind === "install" && !checkOnly) {
      const overridden = pins.index.pinsOn(name).filter((p) =>
        p.version !== plan.status.latestVersion
      );
      if (named && overridden.length > 0) {
        yield {
          kind: "pin_overridden",
          name,
          version: plan.status.latestVersion,
          pinnedBy: overridden,
        };
      }
      const install = named
        ? deps.installExtension
        : deps.installDependency ?? deps.installExtension;
      const outcome = yield* upgradeExtension(
        install,
        plan.status,
        entry.channel,
        named,
      );
      statuses.push(outcome.status);
      unpublished ??= outcome.unpublished;
      if (outcome.result) {
        results.push(outcome.result);
        dependencies = outcome.result.dependencies;
        recordPins(ctx, pins, outcome.result);
      }
      await deps.lockfileRepository.refresh();
    } else {
      statuses.push(plan.status);
    }

    if (depth >= maxDepth) continue;
    const references = parseReferences(
      ctx,
      name,
      dependencies ?? await installedDependencies(ctx, deps, name) ?? [],
    );
    for (const reference of references) enqueue(reference.name, depth + 1);
  }
  return { statuses, results, unpublished };
}

export interface DependencyUpgradeOutcome {
  /** only the dependencies that changed, are held, or could not be checked or upgraded */
  updates: ExtensionUpdateStatus[];
  /** the install result of each dependency upgraded */
  results: InstallResult[];
  /** pins other installed extensions hold on the pulled extension that its version does not match */
  pinOverrides?: Pin[];
  /** installed extensions whose pins could not be read, when a dependency moved */
  pinsUnknown?: string[];
  unpublished?: ManagedLockfileUnpublishedError;
}

/** brings a pulled extension's installed dependencies to latest, or to their pins, as a pull resolves missing ones */
export function createDependencyUpgrader(
  ctx: LibSwampContext,
  deps: ExtensionUpdateDeps,
): (pulled: InstallResult) => Promise<DependencyUpgradeOutcome> {
  return async (pulled) => {
    // the snapshot predates the pull this follows
    await deps.lockfileRepository.refresh();
    const start = parseReferences(ctx, pulled.name, pulled.dependencies);
    const pins = await collectPins(ctx, deps, {
      pinner: pulled.name,
      references: start,
    });
    const walk = walkDependencyClosure(
      ctx,
      deps,
      start.map((r) => r.name),
      new Set([pulled.name]),
      pins,
      false,
      {},
    );
    let step = await walk.next();
    while (!step.done) step = await walk.next();
    const pinOverrides = pins.index.pinsOn(pulled.name).filter((p) =>
      p.version !== pulled.version
    );
    const pinsUnknown = unreadPins(pins, step.value.statuses);
    return {
      updates: step.value.statuses.filter((s) =>
        s.status !== "up_to_date" && s.status !== "deprecated"
      ),
      results: step.value.results,
      ...(pinOverrides.length > 0 ? { pinOverrides } : {}),
      ...(pinsUnknown.length > 0 ? { pinsUnknown } : {}),
      unpublished: step.value.unpublished,
    };
  };
}

export async function* extensionUpdate(
  ctx: LibSwampContext,
  deps: ExtensionUpdateDeps,
  input: ExtensionUpdateInput,
): AsyncIterable<ExtensionUpdateEvent> {
  yield* withGeneratorSpan(
    "swamp.extension.update",
    {},
    (async function* () {
      ctx.logger.debug`Executing extension update`;

      // choose targets from the datastore's lockfile, not a stale cache.
      await refreshManagedLockfile(deps.lockfileRepository);
      const upstream = deps.lockfileRepository.getAllEntries();
      const installedNames = Object.keys(upstream);

      if (installedNames.length === 0) {
        yield { kind: "no_extensions" };
        yield {
          kind: "completed",
          data: buildUpdateResult([]),
          mode: input.checkOnly ? "check" : "update",
          fallbackLockfile: input.fallbackLockfile,
        };
        return;
      }

      if (input.extensionName) {
        if (!isScopedExtensionName(input.extensionName)) {
          yield {
            kind: "error",
            error: validationFailed(
              `Invalid extension name: "${input.extensionName}". Must match @collective/name pattern.`,
            ),
          };
          return;
        }
        // an own key only: a name such as constructor must not read as installed
        if (!Object.hasOwn(upstream, input.extensionName)) {
          yield { kind: "extension_not_installed", name: input.extensionName };
          yield {
            kind: "error",
            error: validationFailed(
              `Extension ${input.extensionName} is not installed. Use 'swamp extension pull ${input.extensionName}' to install it.`,
            ),
          };
          return;
        }
        const pins = await collectPins(ctx, deps);
        const closure = yield* walkDependencyClosure(
          ctx,
          deps,
          [input.extensionName],
          new Set(),
          pins,
          input.checkOnly,
          {
            maxDepth: input.upgradeDependencies === false
              ? 0
              : MAX_DEPENDENCY_DEPTH,
            named: input.extensionName,
          },
        );
        const unread = unreadPins(pins, closure.statuses, input.extensionName);
        if (unread.length > 0) yield { kind: "pins_unknown", names: unread };
        yield {
          kind: "completed",
          data: buildUpdateResult(closure.statuses),
          mode: input.checkOnly ? "check" : "update",
          ...(input.checkOnly
            ? { fallbackLockfile: input.fallbackLockfile }
            : {}),
        };
        if (closure.unpublished) throw closure.unpublished;
        return;
      }

      // every decision is made against the pins as installed before this run
      const pins = await collectPins(ctx, deps);
      const plans: NodePlan[] = [];
      for (const name of installedNames) {
        yield { kind: "checking", name };
        plans.push(
          await planNode(deps, name, upstream[name], pins.index, false),
        );
      }

      if (input.checkOnly) {
        const statuses = plans.map((p) => p.status);
        const unread = unreadPins(pins, statuses);
        if (unread.length > 0) yield { kind: "pins_unknown", names: unread };
        yield {
          kind: "completed",
          data: buildUpdateResult(statuses),
          mode: "check",
          fallbackLockfile: input.fallbackLockfile,
        };
        return;
      }

      const finalStatuses: ExtensionUpdateStatus[] = [];
      let unpublished: ManagedLockfileUnpublishedError | undefined;
      for (const plan of plans) {
        if (plan.kind === "install") {
          const outcome = yield* upgradeExtension(
            deps.installExtension,
            plan.status,
            upstream[plan.status.name]?.channel,
            true,
          );
          finalStatuses.push(outcome.status);
          unpublished ??= outcome.unpublished;
        } else {
          finalStatuses.push(plan.status);
        }
      }

      const unread = unreadPins(pins, finalStatuses);
      if (unread.length > 0) yield { kind: "pins_unknown", names: unread };
      yield {
        kind: "completed",
        data: buildUpdateResult(finalStatuses),
        mode: "update",
      };
      if (unpublished) throw unpublished;
    })(),
  );
}
