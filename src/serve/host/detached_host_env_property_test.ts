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

import { assert } from "@std/assert";
import fc from "fast-check";
import { HOST_STARTED_BY_VARIABLE } from "../../domain/serve/host_record.ts";
import { SERVE_VIA_HOST_GATE_VARIABLE } from "../../domain/serve/serve_via_host_gate.ts";
import { detachedHostEnv } from "./detached_host_env.ts";

const ALLOWED = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SYSTEMROOT",
  "WINDIR",
  "SYSTEMDRIVE",
  "COMSPEC",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "USER",
  "USERNAME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "DENO_CERT",
  "DENO_TLS_CA_STORE",
  "SWAMP_CA_CERT",
  "SWAMP_NO_TELEMETRY",
  "DO_NOT_TRACK",
  "SWAMP_TELEMETRY_ENDPOINT",
  "SWAMP_CLUB_URL",
  "SWAMP_HOME",
  "SWAMP_CONFIG_DIR",
  SERVE_VIA_HOST_GATE_VARIABLE,
  HOST_STARTED_BY_VARIABLE,
]);

Deno.test("detachedHostEnv: never passes a name outside its allowlist", () => {
  fc.assert(
    fc.property(
      fc.dictionary(
        fc.string({ minLength: 1, maxLength: 24 }),
        fc.string({ maxLength: 8 }),
      ),
      fc.constantFrom("linux" as const, "darwin" as const, "windows" as const),
      (shellEnv, os) => {
        const env = detachedHostEnv(shellEnv, {
          os,
          swampHome: "/h",
          configDir: "/c",
        });
        for (const name of Object.keys(env)) {
          const key = name.toUpperCase();
          assert(
            ALLOWED.has(key) || key.startsWith("LC_"),
            `${name} passed`,
          );
        }
      },
    ),
  );
});
