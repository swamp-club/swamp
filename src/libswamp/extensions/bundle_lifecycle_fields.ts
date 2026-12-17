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

import { join, toFileUrl } from "@std/path";
import type { BundleProber } from "../../domain/extensions/bundle_prober.ts";
import { ProcessBundleProber } from "../../infrastructure/runtime/process_bundle_prober.ts";

/**
 * each model bundle's lifecycle fields, loaded in isolation as the extension
 * loader loads it; undefined for a bundle that could not be loaded
 */
export async function readBundleLifecycleFields(
  bundles: ReadonlyMap<string, string>,
  prober: BundleProber = new ProcessBundleProber(),
): Promise<Map<string, readonly string[] | undefined>> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_ext_fields_" });
  const fields = new Map<string, readonly string[] | undefined>();
  try {
    let i = 0;
    for (const [entry, js] of bundles) {
      const path = join(dir, `bundle_${i++}.js`);
      await Deno.writeTextFile(path, js);
      const result = await prober.probe({
        importUrl: toFileUrl(path).href,
        kind: "model",
        lifecycleFields: true,
      });
      fields.set(
        entry,
        result.tag === "primary" || result.tag === "secondary"
          ? result.lifecycleFields ?? []
          : result.tag === "no-export"
          ? []
          : undefined,
      );
    }
  } finally {
    await prober.release();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
  return fields;
}
