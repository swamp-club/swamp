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

import { assert, assertEquals } from "@std/assert";
import { sampleFingerprintProps } from "./federation_test_helpers.ts";
import {
  HostedRepoFacts,
  type HostedRepoFactsProps,
  MAX_REPO_EXTENSIONS,
  MAX_REPO_FACT_CHARS,
  MAX_REPO_VAULT_KINDS,
} from "./hosted_repo_facts.ts";

const PROPS: HostedRepoFactsProps = {
  deploymentMode: "durable",
  datastoreKind: "@swamp/s3-datastore",
  datastoreFormat: "v3",
  vaultKinds: ["local_encryption"],
  extensions: [{ name: "@swamp/git", version: "2026.10.23.1" }],
  extensionsTotal: 1,
};

Deno.test("HostedRepoFacts.fromFingerprint: keeps the repo's own fields and nothing else", () => {
  const facts = HostedRepoFacts.fromFingerprint(sampleFingerprintProps({
    deploymentMode: "durable",
    datastoreKind: PROPS.datastoreKind,
    datastoreFormat: "v3",
    vaultKinds: PROPS.vaultKinds,
    extensions: PROPS.extensions,
  }));
  assertEquals(facts?.toJSON(), PROPS);
});

Deno.test("HostedRepoFacts.fromFingerprint: cuts a long extension list and keeps its total", () => {
  const extensions = Array.from(
    { length: MAX_REPO_EXTENSIONS + 5 },
    (_, i) => ({ name: `@acme/e${i}`, version: "1" }),
  );
  const json = HostedRepoFacts.fromFingerprint(
    sampleFingerprintProps({ extensions }),
  )?.toJSON();
  assertEquals(json?.extensions.length, MAX_REPO_EXTENSIONS);
  assertEquals(json?.extensionsTotal, MAX_REPO_EXTENSIONS + 5);
});

Deno.test("HostedRepoFacts.parse: reads a mode and format a later swamp adds, and drops a field it does not know", () => {
  const later = {
    ...PROPS,
    deploymentMode: "clustered",
    datastoreFormat: "v4",
  };
  assertEquals(
    HostedRepoFacts.parse({ ...later, hostname: "db1" })?.toJSON(),
    later,
  );
});

Deno.test("HostedRepoFacts.parse: null for a missing field and for anything past its limits", () => {
  const { datastoreKind: _, ...missing } = PROPS;
  const refused: unknown[] = [
    null,
    "durable",
    [],
    missing,
    { ...PROPS, datastoreKind: "x".repeat(MAX_REPO_FACT_CHARS + 1) },
    { ...PROPS, vaultKinds: ["a\u001b[31m"] },
    { ...PROPS, vaultKinds: ["a\u202eb"] },
    { ...PROPS, vaultKinds: ["a\u2028b"] },
    { ...PROPS, vaultKinds: Array(MAX_REPO_VAULT_KINDS + 1).fill("a") },
    { ...PROPS, extensions: [{ name: "a\nb", version: "1" }] },
    { ...PROPS, extensionsTotal: 0 },
    { ...PROPS, extensionsTotal: 1.5 },
    {
      ...PROPS,
      extensions: Array(MAX_REPO_EXTENSIONS + 1).fill(PROPS.extensions[0]),
      extensionsTotal: MAX_REPO_EXTENSIONS + 1,
    },
  ];
  for (const input of refused) {
    assertEquals(HostedRepoFacts.parse(input), null, JSON.stringify(input));
  }
});

Deno.test("HostedRepoFacts.equals: by value", () => {
  const facts = HostedRepoFacts.parse(PROPS)!;
  assert(facts.equals(HostedRepoFacts.parse(structuredClone(PROPS))!));
  assert(
    !facts.equals(
      HostedRepoFacts.parse({
        ...PROPS,
        extensions: [{ name: "@swamp/git", version: "2026.12.01.1" }],
      })!,
    ),
  );
});
