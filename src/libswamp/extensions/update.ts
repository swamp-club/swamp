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
} from "../../domain/extensions/extension_update_service.ts";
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
  type ShadowedTypeInfo,
} from "./pull.ts";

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
  /**
   * true when the lockfile is the in-repo fallback because the datastore could
   * not be resolved, so results may not match the datastore's lockfile; carried
   * on the completed event so both output modes can say so.
   */
  fallbackLockfile?: boolean;
}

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
  installExtension: (
    name: string,
    version: string,
    channel?: string,
  ) => Promise<InstallResult | undefined>;
}

export async function createExtensionUpdateDeps(options: {
  lockfilePath: string;
  serverUrl?: string;
  identity?: ClientIdentity;
  installExtension: (
    name: string,
    version: string,
    channel?: string,
  ) => Promise<InstallResult | undefined>;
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

      let targetNames: string[];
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
        targetNames = [input.extensionName];
      } else {
        targetNames = installedNames;
      }

      const statuses: ExtensionUpdateStatus[] = [];
      for (const name of targetNames) {
        yield { kind: "checking", name };
        const installedVersion = upstream[name].version;
        const installedChannel = upstream[name].channel;

        const extInfo = await deps.getExtension(name, installedChannel);
        if (!extInfo) {
          statuses.push({
            status: "not_found",
            name,
            installedVersion,
            error: `Failed to fetch registry info for ${name}.`,
            channel: installedChannel,
          });
          continue;
        }

        statuses.push(
          checkExtensionVersion(
            name,
            installedVersion,
            extInfo.latestVersion,
            {
              deprecatedAt: extInfo.deprecatedAt ?? null,
              deprecationReason: extInfo.deprecationReason ?? null,
              supersededBy: extInfo.supersededBy ?? null,
            },
            installedChannel,
          ),
        );
      }

      if (input.checkOnly) {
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
      for (const s of statuses) {
        if (s.status === "update_available") {
          yield {
            kind: "updating",
            name: s.name,
            from: s.installedVersion,
            to: s.latestVersion,
          };

          try {
            let result: Awaited<ReturnType<typeof deps.installExtension>>;
            try {
              result = await deps.installExtension(
                s.name,
                s.latestVersion,
                upstream[s.name]?.channel,
              );
            } catch (error) {
              // updated and recorded; only the datastore publish failed. Count
              // it as updated and raise the error after the report.
              if (!(error instanceof ManagedLockfileUnpublishedError)) {
                throw error;
              }
              unpublished ??= error;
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
            finalStatuses.push({
              status: "updated",
              name: s.name,
              previousVersion: s.installedVersion,
              newVersion: s.latestVersion,
              channel: s.channel,
            });
          } catch (error) {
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
            finalStatuses.push(
              kept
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
            );
          }
        } else {
          finalStatuses.push(s);
        }
      }

      yield {
        kind: "completed",
        data: buildUpdateResult(finalStatuses),
        mode: "update",
      };
      if (unpublished) throw unpublished;
    })(),
  );
}
