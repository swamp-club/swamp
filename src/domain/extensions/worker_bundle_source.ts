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

import { dirname, join, resolve } from "@std/path";
import { getLogger } from "@logtape/logtape";
import { bundleExtension } from "../models/bundle.ts";
import type { DeclaredExtensionAssets } from "../models/model.ts";
import { SWAMP_DATA_DIR } from "../../infrastructure/persistence/paths.ts";
import type { AddOnSource } from "./kind_adapter.ts";
import { parseExtensionManifest } from "./extension_manifest.ts";
import {
  sourceSnapshotChanged,
  StaleExtensionSourceError,
} from "./source_snapshot.ts";

const logger = getLogger(["swamp", "models", "loader"]);
export interface ExtensionAssets {
  filesRoot: string;
  manifestPath: string;
}

export function resolveExtensionAssets(
  sourcePath: string,
  repoDir: string | null,
): ExtensionAssets | undefined {
  let currentDir = dirname(sourcePath);
  const root = resolve("/");
  while (true) {
    const manifestPath = join(currentDir, "manifest.yaml");
    try {
      Deno.lstatSync(manifestPath);
      const normalized = currentDir.replace(/\\/g, "/");
      const isPulled = normalized.includes(
        `/${SWAMP_DATA_DIR}/pulled-extensions/`,
      ) || normalized.includes(
        `/${SWAMP_DATA_DIR}/config/pulled-extensions/`,
      );
      const filesRoot = isPulled ? join(currentDir, "files") : currentDir;
      return { filesRoot, manifestPath };
    } catch {
      // Not here; walk up.
    }

    if (repoDir && resolve(currentDir) === resolve(repoDir)) break;
    const parent = dirname(currentDir);
    if (parent === currentDir || parent === root) return undefined;
    currentDir = parent;
  }
  return undefined;
}

/**
 * read on every call so a dispatch ships what the manifest declares now; an
 * unreadable manifest declares nothing, as it would after a restart
 */
export function createDeclaredAssetsReader(
  manifestPath: string,
): () => Promise<DeclaredExtensionAssets> {
  return async () => {
    try {
      const content = await Deno.readTextFile(manifestPath);
      const manifest = parseExtensionManifest(content);
      return {
        additionalFiles: manifest.additionalFiles,
        binaries: manifest.binaries,
      };
    } catch {
      logger
        .warn`Failed to parse manifest at ${manifestPath} for declared assets; defaulting to empty`;
      return { additionalFiles: [], binaries: [] };
    }
  };
}

/**
 * bundles only the source the type was registered from: once that changed on
 * disk it refuses until a reload re-registers, so workers never get code the
 * process does not run
 */
export function createBundleSourceFactory(
  typeNormalized: string,
  context: AddOnSource,
  options?: { readonly addOn?: boolean },
): () => Promise<string> {
  let bundlePromise: Promise<string> | undefined;
  return () => {
    bundlePromise ??= (async () => {
      if (
        context.sourceSnapshot &&
        await sourceSnapshotChanged(context.sourceSnapshot)
      ) {
        throw new StaleExtensionSourceError(
          typeNormalized,
          context.extensionName,
          options,
        );
      }
      const denoPath = await context.denoRuntime.ensureDeno();
      return bundleExtension(
        context.absolutePath,
        denoPath,
        {
          selfContained: true,
          noConfig: context.pulled === true,
          env: context.denoRuntime.getDenoEnv(),
        },
      );
    })().catch((error) => {
      bundlePromise = undefined;
      logger
        .warn`Failed to create self-contained bundle for ${context.absolutePath}: ${error}`;
      throw error;
    });
    return bundlePromise;
  };
}
