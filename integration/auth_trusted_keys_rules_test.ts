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
import {
  assertPinnedSet,
  collectImportEdges,
  productionSourceFiles,
  repoRelative,
  resolveImport,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

const TEST_HELPERS = "src/domain/auth/proof_test_helpers.ts";
const PINNED_KEYS = "src/domain/auth/pinned_public_keys.ts";

async function filesMatching(pattern: RegExp): Promise<string[]> {
  const files: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    if (pattern.test(await Deno.readTextFile(path))) {
      files.push(repoRelative(path));
    }
  }
  return files.sort();
}

Deno.test("trusted keys: production builds TrustedSigningKeys only from the pinned keys, in the gate wiring", async () => {
  assertPinnedSet(
    await filesMatching(/TrustedSigningKeys\s*\.\s*pinned\s*\(/),
    ["src/cli/auth_gate.ts"],
    "TrustedSigningKeys.pinned() call sites",
    "Take the trusted keys from AuthGateDeps.trustedKeys rather than building " +
      "them again, so the gate wiring stays the one place trust is chosen.",
  );
  assertEquals(
    (await filesMatching(/TrustedSigningKeys\s*\.\s*of\s*\(/)).filter((f) =>
      f !== TEST_HELPERS
    ),
    [],
    "TrustedSigningKeys.of() is for tests: production code must never trust " +
      "a key a proof, a cache or a server response supplied.",
  );
});

Deno.test("trusted keys: only the gate wiring and whoami take the pinned keys", async () => {
  assertPinnedSet(
    await filesMatching(/\bpinnedTrustedKeys\s*\(/),
    ["src/cli/auth_gate.ts", "src/cli/commands/auth_whoami.ts"],
    "pinnedTrustedKeys() call sites",
    "Take the trusted keys from AuthGateDeps.trustedKeys; a new caller of " +
      "pinnedTrustedKeys() chooses trust outside the gate wiring.",
  );
});

Deno.test("trusted keys: only the verifier and TrustedSigningKeys import the pinned key list", async () => {
  assertPinnedSet(
    await collectImportEdges(
      SRC_DIR,
      (file, spec) => resolveImport(file, spec) === PINNED_KEYS,
    ),
    [
      "src/domain/auth/proof_verifier.ts -> src/domain/auth/pinned_public_keys.ts",
      "src/domain/auth/trusted_signing_keys.ts -> src/domain/auth/pinned_public_keys.ts",
    ],
    "imports of pinned_public_keys.ts",
    "Verify through TrustedSigningKeys.pinned() instead of reading " +
      "PINNED_PUBLIC_KEYS directly.",
  );
});

Deno.test("trusted keys: production code never imports the proof test helpers", async () => {
  assertEquals(
    await collectImportEdges(
      SRC_DIR,
      (file, spec) => resolveImport(file, spec) === TEST_HELPERS,
    ),
    [],
    "proof_test_helpers.ts mints proofs with throwaway keys; only tests may " +
      "import it.",
  );
});
