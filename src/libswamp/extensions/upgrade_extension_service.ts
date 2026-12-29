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

import type { Logger } from "@logtape/logtape";
import {
  ConflictError,
  createInstallContext,
  type InstallContext,
  type InstallExtensionFn,
  type InstallResult,
} from "./pull.ts";
import { InstallExtensionService } from "./install_extension_service.ts";
import { ExtensionRepository } from "../../infrastructure/persistence/extension_repository.ts";
import type { ExtensionCatalogStore } from "../../infrastructure/persistence/extension_catalog_store.ts";
import { createDefaultExtensionArchiveCache } from "../../infrastructure/persistence/extension_archive_cache.ts";
import { detectLocalEditsForExtension } from "./local_edits.ts";
import { UserError } from "../../domain/errors.ts";
import type { ClientIdentity } from "../../infrastructure/http/client_identity.ts";
import type { DenoRuntime } from "../../domain/runtime/deno_runtime.ts";

/**
 * upgrade is install of the new version, which tombstones other versions in the
 * same saveAll transaction; bulk upgrades are independent; a collision restores
 * the previous lockfile entry and roots
 */
export class UpgradeExtensionService {
  private readonly installService: InstallExtensionService;

  constructor(args: {
    denoRuntime: DenoRuntime;
    repository: ExtensionRepository;
    /**
     * test seam: tests inject a stub to exercise upgrade against a pre-staged
     * on-disk subtree.
     */
    installExtensionFn?: InstallExtensionFn;
  }) {
    this.installService = new InstallExtensionService(args);
  }

  async execute(
    name: string,
    newVersion: string,
    ctx: InstallContext,
  ): Promise<InstallResult | undefined> {
    return await this.installService.execute(
      { name, version: newVersion },
      // the upgraded extension never merges into a skill dir it does not own;
      // its dependencies still do, as on pull
      { ...ctx, refuseSkillConflicts: ctx.refuseSkillConflicts ?? true },
    );
  }
}

/** upgraded: set when that dependency already landed and the conflict is with an extension it now needs */
export type ConfirmUpgradeConflict = (
  conflict: ConflictError,
  upgraded?: { name: string; version: string },
) => Promise<boolean>;

// a lockfile snapshot is single-use, so each call builds its own context and repository; the catalog is shared
export function createUpgradeInstaller(args: {
  serverUrl: string;
  identity?: ClientIdentity;
  logger?: Logger;
  lockfilePath: string;
  skillsDirs: string[];
  repoDir: string;
  catalog: ExtensionCatalogStore;
  mountedSourceDirs: readonly string[];
  denoRuntime: DenoRuntime;
  onReplacing?: InstallContext["onReplacing"];
  onUnoptedPrerelease?: InstallContext["onUnoptedPrerelease"];
  /** false overwrites an extension's own unmodified files, and anything else only when confirmConflict allows it; defaults to true */
  force?: boolean;
  confirmConflict?: ConfirmUpgradeConflict;
  /** under force, also merge into a skill dir the extension does not own, as pull --force does */
  overwriteSkillDirs?: boolean;
  refuseUnlockedInstalls?: boolean;
}): (
  name: string,
  version: string,
  channel?: string,
) => Promise<InstallResult | undefined> {
  const install = async (
    name: string,
    version: string,
    channel: string | undefined,
    force: boolean | "self",
    overwriteSkillDirs = false,
  ): Promise<InstallResult | undefined> => {
    const installCtx = await createInstallContext(args.serverUrl, {
      logger: args.logger,
      lockfilePath: args.lockfilePath,
      skillsDirs: args.skillsDirs,
      repoDir: args.repoDir,
      force: force !== false,
      identity: args.identity,
      channel,
      archiveCache: createDefaultExtensionArchiveCache(),
    });
    installCtx.forceSelfOnly = force === "self";
    installCtx.refuseSkillConflicts = !overwriteSkillDirs;
    installCtx.refuseUnlockedInstalls = args.refuseUnlockedInstalls;
    installCtx.onReplacing = args.onReplacing;
    installCtx.onUnoptedPrerelease = args.onUnoptedPrerelease;
    const repository = new ExtensionRepository({
      catalog: args.catalog,
      lockfileRepository: installCtx.lockfileRepository,
      repoRoot: args.repoDir,
      mountedSourceDirs: args.mountedSourceDirs,
    });
    return await new UpgradeExtensionService({
      denoRuntime: args.denoRuntime,
      repository,
    }).execute(name, version, installCtx);
  };
  return async (name, version, channel) => {
    if (args.force !== false) {
      return await install(
        name,
        version,
        channel,
        true,
        args.overwriteSkillDirs,
      );
    }
    try {
      return await install(name, version, channel, false);
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      const conflict = error;
      // skillDirs are directories its lockfile entry does not own, so they are never its own files
      const ownUnmodified = conflict.skillDirs.length === 0 &&
        await detectLocalEditsForExtension(
            args.repoDir,
            name,
            args.lockfilePath,
          ) === "match";
      if (ownUnmodified) {
        try {
          return await install(name, version, channel, "self");
        } catch (nested) {
          if (!(nested instanceof ConflictError)) throw nested;
          // its own entry landed before what its new version adds conflicted, so it stays upgraded either way
          if (await args.confirmConflict?.(nested, { name, version })) {
            return await install(name, version, channel, true, true);
          }
          throw new UserError(
            `${name} was upgraded to ${version}, but files are in the way of an extension it now depends on: ${
              nested.conflicts.join(", ")
            }; run swamp extension pull ${name} to review them`,
          );
        }
      }
      if (!(await args.confirmConflict?.(conflict))) throw conflict;
      // the answer covered the skill dirs the prompt listed
      return await install(name, version, channel, true, true);
    }
  };
}
