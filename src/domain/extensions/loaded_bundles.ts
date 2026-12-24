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

const loadedUrls = processRuntimeSlot(() => new Map<string, Set<string>>());

export interface LoadedBundleCounts {
  /** every bundle version imported, all still in memory */
  readonly loaded: number;
  /** versions a later one replaced, which only a restart frees */
  readonly replaced: number;
}

/** takes a bundleImportUrl result; a data: URL names no bundle and is not counted */
export function recordLoadedBundle(importUrl: string): void {
  if (importUrl.startsWith("data:")) return;
  const [bundle] = importUrl.split("?", 1);
  const versions = loadedUrls().get(bundle);
  if (versions) versions.add(importUrl);
  else loadedUrls().set(bundle, new Set([importUrl]));
}

export function loadedBundleCounts(): LoadedBundleCounts {
  let loaded = 0;
  for (const versions of loadedUrls().values()) loaded += versions.size;
  return { loaded, replaced: loaded - loadedUrls().size };
}
