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

import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

const HOST_NAME = os.hostname();

/**
 * keeps one host name for this test file and the child programs it kills. A
 * machine can be renamed while a test runs, and a dead process is judged only
 * by one that has the same host name
 */
function pinHostName(name: string): void {
  const pinnedHostName = () => name;
  os.hostname = pinnedHostName;
  Deno.hostname = pinnedHostName;
  syncBuiltinESMExports();
}

pinHostName(HOST_NAME);

/** the line of a child program that pins it too, before it opens the repo */
export function onThisHost(): string {
  return `{
  const { syncBuiltinESMExports } = await import("node:module");
  const { default: os } = await import("node:os");
  (${pinHostName})(${JSON.stringify(HOST_NAME)});
}`;
}
