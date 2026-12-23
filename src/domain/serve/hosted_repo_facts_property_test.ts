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
import fc from "fast-check";
import {
  HostedRepoFacts,
  type HostedRepoFactsProps,
} from "./hosted_repo_facts.ts";

const arbText = fc.string({ maxLength: 40 });
const arbProps: fc.Arbitrary<HostedRepoFactsProps> = fc.record({
  deploymentMode: arbText,
  datastoreKind: arbText,
  datastoreFormat: arbText,
  vaultKinds: fc.array(arbText, { maxLength: 30 }),
  extensions: fc.array(fc.record({ name: arbText, version: arbText }), {
    maxLength: 10,
  }),
  extensionsTotal: fc.nat({ max: 20 }),
});

Deno.test("HostedRepoFacts: what is accepted survives JSON, and equality is symmetric", () => {
  fc.assert(
    fc.property(arbProps, arbProps, (one, two) => {
      const a = HostedRepoFacts.parse(one);
      const b = HostedRepoFacts.parse(two);
      if (a === null) return;
      const again = HostedRepoFacts.parse(JSON.parse(JSON.stringify(a)));
      assert(again !== null && a.equals(again) && again.equals(a));
      if (b !== null) assertEquals(a.equals(b), b.equals(a));
    }),
  );
});

Deno.test("HostedRepoFacts.parse: never throws, whatever it is given", () => {
  fc.assert(
    fc.property(fc.anything(), (input) => {
      HostedRepoFacts.parse(input);
    }),
  );
});
