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

import { assertThrows } from "@std/assert";
import { UserError } from "../../domain/errors.ts";
import { DEFAULT_HOST_YAML } from "./default_host_yaml.ts";
import { HostConfig } from "./host_config.ts";
import { hostLayout } from "./host_layout.ts";
import { refuseHostConfig } from "./local_host_config.ts";

const LAYOUT = hostLayout({
  configDir: "/home/tester/.config/swamp",
  dataDir: "/home/tester/.swamp",
});
const parse = (text: string) =>
  refuseHostConfig(HostConfig.parse(text, LAYOUT));
const TLS = "  cert-file: c.pem\n  key-file: k.pem\n";

for (
  const [what, yaml, message] of [
    [
      "a listener off loopback",
      `listen:\n  host: 0.0.0.0\n${TLS}address: https://127.0.0.1:8080\n`,
      "reachable from outside",
    ],
    [
      "a public address",
      "address: https://swamp.example.com\n",
      "reachable from outside",
    ],
    [
      "a proxy",
      "address: http://127.0.0.1:8080\ntrust-proxy: true\n",
      "reachable from outside",
    ],
    [
      "a root of its own",
      "address: http://127.0.0.1:8080\nroot: /repos/root\n",
      "sets root: /repos/root",
    ],
  ] as const
) {
  Deno.test(`refuseHostConfig: refuses ${what}`, () => {
    assertThrows(() => parse(yaml), UserError, message);
  });
}

Deno.test("refuseHostConfig: allows the defaults and loopback of either family", () => {
  parse(DEFAULT_HOST_YAML);
  parse('listen:\n  host: "::1"\naddress: http://[::1]:8080\n');
});
