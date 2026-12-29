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

import { UserError } from "../../domain/errors.ts";
import { type CommandRunner, runCommand } from "./schtasks.ts";

export const RUN_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

/** the current user's Run key: Explorer starts each entry at sign-in, and writing it needs no admin rights */
export class RunKey {
  constructor(private readonly exec: CommandRunner = runCommand) {}

  async exists(name: string): Promise<boolean> {
    return (await this.exec("reg", ["query", RUN_KEY, "/v", name])).success;
  }

  async set(name: string, command: string): Promise<void> {
    const result = await this.exec("reg", [
      "add",
      RUN_KEY,
      "/v",
      name,
      "/t",
      "REG_SZ",
      "/d",
      command,
      "/f",
    ]);
    if (!result.success) {
      throw new UserError(
        `Failed to add the sign-in entry ${name} to ${RUN_KEY}${
          result.stderr === "" ? "." : `: ${result.stderr}`
        }`,
      );
    }
  }

  async delete(name: string): Promise<void> {
    if (!(await this.exists(name))) return;
    const result = await this.exec("reg", [
      "delete",
      RUN_KEY,
      "/v",
      name,
      "/f",
    ]);
    if (!result.success) {
      throw new UserError(
        `The daemon is stopped, but its sign-in entry ${name} could not be removed from ${RUN_KEY}${
          result.stderr === "" ? "." : `: ${result.stderr}`
        }`,
      );
    }
  }
}

/** a hidden console, so starting the task at sign-in flashes no window */
export function runTaskAtSignIn(taskName: string): string {
  return `conhost.exe --headless schtasks.exe /Run /TN ${taskName}`;
}
