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

const LINGERING_TIMEOUT_MS = 3_000;

/** whether systemd runs this user's services while they are signed out; null off Linux, or with no clear answer */
export async function readUserLingering(
  options: {
    readonly os?: typeof Deno.build.os;
  } = {},
): Promise<boolean | null> {
  const uid = Deno.uid();
  if ((options.os ?? Deno.build.os) !== "linux" || uid === null) return null;
  try {
    const { success, stdout } = await new Deno.Command(
      "loginctl",
      {
        args: ["show-user", String(uid), "--property=Linger"],
        stdin: "null",
        stdout: "piped",
        stderr: "null",
        signal: AbortSignal.timeout(LINGERING_TIMEOUT_MS),
      },
    ).output();
    if (!success) return null;
    const answer = new TextDecoder().decode(stdout).trim();
    if (answer === "Linger=yes") return true;
    return answer === "Linger=no" ? false : null;
  } catch {
    return null;
  }
}
