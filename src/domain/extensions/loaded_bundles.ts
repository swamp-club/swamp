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

import { processRuntimeSlot } from "../../infrastructure/runtime/process_runtime.ts";

interface BundleVersions {
  readonly alive: Map<string, WeakRef<object>>;
  latest: string;
}

const bundles = processRuntimeSlot(() => ({
  byFile: new Map<string, BundleVersions>(),
  replacements: 0,
}));

export interface LoadedBundleCounts {
  /** bundle versions still in memory */
  readonly loaded: number;
  /** versions still in memory though a later one replaced them */
  readonly replaced: number;
}

/** takes a bundleImportUrl result; a data: URL names no bundle and is not counted */
export function recordLoadedBundle(importUrl: string, module: object): void {
  if (importUrl.startsWith("data:")) return;
  const state = bundles();
  const [file] = importUrl.split("?", 1);
  const versions = state.byFile.get(file);
  if (!versions) {
    state.byFile.set(file, {
      alive: new Map([[importUrl, new WeakRef(module)]]),
      latest: importUrl,
    });
    return;
  }
  if (versions.latest !== importUrl) state.replacements++;
  versions.latest = importUrl;
  versions.alive.set(importUrl, new WeakRef(module));
}

/** holds every version it counts until the caller's turn ends, as WeakRef.deref does */
export function loadedBundleCounts(): LoadedBundleCounts {
  let loaded = 0;
  let replaced = 0;
  for (const { alive, latest } of bundles().byFile.values()) {
    for (const [url, ref] of alive) {
      if (ref.deref() === undefined) {
        alive.delete(url);
        continue;
      }
      loaded++;
      if (url !== latest) replaced++;
    }
  }
  return { loaded, replaced };
}

/** how often a version was replaced since the process started */
export function bundleReplacements(): number {
  return bundles().replacements;
}
