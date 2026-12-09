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
import { isHostControlledEnvName } from "./child_env.ts";
import { WorkspaceEnv } from "./workspace_env.ts";

const arbName = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,20}$/).filter(
  (name) => !isHostControlledEnvName(name),
);
const arbValue = fc.string({ maxLength: 40 }).filter((value) =>
  !/[\r\n\0]/.test(value)
);
const arbEnv = fc.dictionary(arbName, arbValue, { maxKeys: 8 }).map(
  (values) => {
    // one spelling per name, as Windows reads them
    const seen = new Set<string>();
    return Object.fromEntries(
      Object.entries(values).filter(([name]) => {
        const key = name.toUpperCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    );
  },
);

function fileText(values: Record<string, string>): string {
  // double quotes keep surrounding spaces and any quote inside the value
  return Object.entries(values).map(([name, value]) => `${name}="${value}"`)
    .join("\n");
}

Deno.test("WorkspaceEnv.parse: any valid set of variables round-trips through the file", () => {
  fc.assert(
    fc.property(
      arbEnv,
      fc.constantFrom<typeof Deno.build.os>("linux", "windows"),
      (values, os) => {
        const result = WorkspaceEnv.parse(fileText(values), os);
        assert(result.ok, result.ok ? "" : result.reason);
        assertEquals(result.env.entries(), values);
      },
    ),
  );
});

Deno.test("WorkspaceEnv.equals: symmetric, and true exactly when the entries match", () => {
  fc.assert(
    fc.property(arbEnv, arbEnv, (a, b) => {
      const left = WorkspaceEnv.parse(fileText(a), "linux");
      const right = WorkspaceEnv.parse(fileText(b), "linux");
      assert(left.ok && right.ok);
      const equal = left.env.equals(right.env);
      assertEquals(equal, right.env.equals(left.env));
      const sameEntries = JSON.stringify(Object.entries(a).sort()) ===
        JSON.stringify(Object.entries(b).sort());
      assertEquals(equal, sameEntries);
    }),
  );
});

Deno.test("WorkspaceEnv.parse: a refusal never carries a value from the file", () => {
  const secret = fc.stringMatching(/^[A-Za-z0-9]{12,24}$/).filter((s) =>
    !/line|NAME|value|sets|quote|closed|host|workspace|serve|second|time|text|after|comment|needs|own/i
      .test(s)
  );
  const brokenLine = fc.constantFrom(
    (s: string) => `TOKEN="${s}`,
    (s: string) => `TOKEN="${s}" # ${s}`,
    (s: string) => `TOKEN = ${s}`,
    (s: string) => `${s}`,
    (s: string) => `SWAMP_HOME=${s}`,
    (s: string) => `TOKEN=${s}\0`,
    (s: string) => `TOKEN=x\nTOKEN=${s}`,
    (s: string) => `-${s}=x`,
  );
  fc.assert(
    fc.property(secret, brokenLine, (s, line) => {
      const result = WorkspaceEnv.parse(`OK=1\n${line(s)}`, "linux");
      assert(!result.ok);
      assertEquals(result.reason.includes(s), false, result.reason);
    }),
  );
});
