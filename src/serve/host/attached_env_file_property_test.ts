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
import { SERVE_VIA_HOST_GATE_VARIABLE } from "../../domain/serve/serve_via_host_gate.ts";
import { SERVE_ENV_MAP } from "../serve_env_map.ts";
import { attachedEnvOf, parseAttachedEnv } from "./attached_env_file.ts";

const WITHHELD = [
  SERVE_VIA_HOST_GATE_VARIABLE,
  ...Object.values(SERVE_ENV_MAP).filter((name) => name !== "SWAMP_CA_CERT"),
  "SWAMP_OAUTH_CLIENT_SECRET",
  "SWAMP_OAUTH_CLIENT_SECRET_FILE",
];

const arbCase = (name: string) =>
  fc.array(fc.boolean(), { minLength: name.length, maxLength: name.length })
    .map((flips) =>
      [...name].map((c, i) => flips[i] ? c.toLowerCase() : c).join("")
    );

const arbName = fc.oneof(
  fc.constantFrom(...WITHHELD).chain(arbCase),
  fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,12}$/),
);

Deno.test("attachedEnvOf: no withheld name survives in any case, and what is kept reads back as written", () => {
  fc.assert(
    fc.property(
      fc.dictionary(arbName, fc.string({ unit: "grapheme", maxLength: 20 })),
      (shell) => {
        const env = attachedEnvOf(shell, "/repo");
        const withheld = new Set(WITHHELD);
        for (const name of Object.keys(env)) {
          assert(!withheld.has(name.toUpperCase()), name);
        }
        const parsed = parseAttachedEnv(JSON.stringify(env));
        assert(typeof parsed !== "string");
        assertEquals({ ...parsed }, { ...env });
      },
    ),
  );
});
