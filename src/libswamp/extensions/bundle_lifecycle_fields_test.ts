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

import { assertEquals } from "@std/assert";
import type {
  BundleProber,
  BundleProbeRequest,
  BundleProbeResult,
} from "../../domain/extensions/bundle_prober.ts";
import { readBundleLifecycleFields } from "./bundle_lifecycle_fields.ts";

Deno.test("readBundleLifecycleFields: maps each bundle's probe to its fields, none, or unknown, and releases the prober", async () => {
  const results: Record<string, BundleProbeResult> = {
    declares: {
      tag: "primary",
      typeNormalized: "@test/a",
      version: "2026.12.17.1",
      description: "",
      lifecycleFields: ["transition.limit"],
    },
    attaches: { tag: "secondary", typeNormalized: "@test/b" },
    helper: { tag: "no-export" },
    broken: { tag: "import-failed", message: "boom" },
    slow: { tag: "timed-out", timeoutMs: 10_000 },
  };
  const requests: BundleProbeRequest[] = [];
  let released = false;
  const prober: BundleProber = {
    async probe(request) {
      requests.push(request);
      const source = await Deno.readTextFile(new URL(request.importUrl));
      return results[source];
    },
    release() {
      released = true;
      return Promise.resolve();
    },
  };
  const fields = await readBundleLifecycleFields(
    new Map(Object.keys(results).map((name) => [`${name}.js`, name])),
    prober,
  );
  assertEquals(Object.fromEntries(fields), {
    "declares.js": ["transition.limit"],
    "attaches.js": [],
    "helper.js": [],
    "broken.js": undefined,
    "slow.js": undefined,
  });
  assertEquals(requests.every((r) => r.lifecycleFields === true), true);
  assertEquals(requests.every((r) => r.kind === "model"), true);
  assertEquals(released, true);
});
