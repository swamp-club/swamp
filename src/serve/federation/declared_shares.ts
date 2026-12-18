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

import { loadInstalledExtensionManifest } from "../../domain/extensions/installed_extension_lookup.ts";
import { isControlPlaneModelType } from "../../domain/models/control_plane_types.ts";
import {
  DEFAULT_SHARE_MAX_BYTES,
  shareCollectTypeProblem,
} from "../../domain/extensions/manifest_share.ts";
import {
  type ShareDeclaration,
  ShareName,
} from "../../domain/serve/share_name.ts";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { readInstalledEntries } from "../../infrastructure/persistence/installed_entries.ts";
import { resolvePulledExtensionsRoot } from "../../infrastructure/persistence/paths.ts";

const logger = getSwampLogger(["serve", "federation"]);

/** a pull or removal is seen within this long, without a read per request */
export const DECLARED_SHARES_TTL_MS = 30_000;

export type DeclaredShares = () => Promise<
  ReadonlyMap<string, ShareDeclaration>
>;

export interface InstalledShareOptions {
  readonly repoDir: string;
  readonly lockfilePath: string;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

export async function readInstalledShareDeclarations(
  repoDir: string,
  lockfilePath: string,
): Promise<Map<string, ShareDeclaration>> {
  const { entries } = await readInstalledEntries(lockfilePath);
  const pulledRoot = resolvePulledExtensionsRoot(repoDir);
  const declared = new Map<string, ShareDeclaration>();
  for (const name of Object.keys(entries).sort()) {
    let manifest;
    try {
      manifest = await loadInstalledExtensionManifest(pulledRoot, name);
    } catch (error) {
      logger.debug("Skipping the manifest of {name}: {error}", {
        name: escapeControlCharacters(name),
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (manifest === null || manifest.name !== name) continue;
    for (const share of manifest.shares ?? []) {
      // a control-plane type's methods handle secrets and serve's own records
      if (isControlPlaneModelType(share.collect.type)) {
        logger.warn(
          "Extension {name} declares share {share} over a control-plane type; it is ignored",
          { name, share: share.name },
        );
        continue;
      }
      // one bad declaration is skipped; it never stops the node's other shares
      const fullName = `${name}/${share.name}`;
      const nameProblem = ShareName.problem(fullName);
      if (nameProblem !== undefined) {
        logger.warn(
          "Extension {name} declares a share whose name {problem}; it is ignored",
          { name: escapeControlCharacters(name), problem: nameProblem },
        );
        continue;
      }
      const typeProblem = shareCollectTypeProblem(name, share.collect.type);
      if (typeProblem !== undefined) {
        logger.warn(
          "Extension {name} declares share {share} whose collect type {problem}; it is ignored",
          { name, share: share.name, problem: typeProblem },
        );
        continue;
      }
      const shareName = ShareName.parse(fullName);
      declared.set(shareName.value, {
        name: shareName,
        collect: share.collect,
        maxBytes: share.maxBytes ?? DEFAULT_SHARE_MAX_BYTES,
      });
    }
  }
  return declared;
}

/** read at most once per TTL, one read at a time; a failed read is retried on the next call */
export function installedShareDeclarations(
  options: InstalledShareOptions,
): DeclaredShares {
  const ttlMs = options.ttlMs ?? DECLARED_SHARES_TTL_MS;
  const now = options.now ?? Date.now;
  let cached: { at: number; value: Map<string, ShareDeclaration> } | undefined;
  let pending: Promise<Map<string, ShareDeclaration>> | undefined;
  return async () => {
    if (cached !== undefined && now() - cached.at < ttlMs) return cached.value;
    pending ??= readInstalledShareDeclarations(
      options.repoDir,
      options.lockfilePath,
    ).then((value) => {
      cached = { at: now(), value };
      return value;
    }).finally(() => {
      pending = undefined;
    });
    return await pending;
  };
}

export function acceptedShareCaps(
  declared: DeclaredShares,
): () => Promise<ReadonlyMap<string, number>> {
  return async () =>
    new Map(
      [...(await declared()).values()].map((d) => [d.name.value, d.maxBytes]),
    );
}
