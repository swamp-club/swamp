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

export interface CommandResult {
  readonly success: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<CommandResult>;

export const runCommand: CommandRunner = async (command, args) => {
  const result = await new Deno.Command(command, {
    args: [...args],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    success: result.success,
    stdout: new TextDecoder().decode(result.stdout).trim(),
    stderr: new TextDecoder().decode(result.stderr).trim(),
  };
};

// schtasks prints localized text, so only exit codes decide anything here
export class Schtasks {
  constructor(private readonly exec: CommandRunner = runCommand) {}

  async exists(name: string): Promise<boolean> {
    return (await this.exec("schtasks", ["/Query", "/TN", name])).success;
  }

  async create(name: string, xmlPath: string): Promise<void> {
    await this.require(
      ["/Create", "/TN", name, "/XML", xmlPath, "/F"],
      `Failed to register the scheduled task ${name}`,
    );
  }

  async start(name: string): Promise<void> {
    await this.require(
      ["/Run", "/TN", name],
      `The scheduled task ${name} is registered but could not be started`,
    );
  }

  async end(name: string): Promise<CommandResult> {
    return await this.exec("schtasks", ["/End", "/TN", name]);
  }

  async delete(name: string): Promise<void> {
    await this.require(
      ["/Delete", "/TN", name, "/F"],
      `The daemon is stopped, but the scheduled task ${name} could not be deleted`,
    );
  }

  private async require(args: string[], failure: string): Promise<void> {
    const result = await this.exec("schtasks", args);
    if (result.success) return;
    const detail = result.stderr || result.stdout;
    throw new UserError(
      detail === "" ? `${failure}.` : `${failure}: ${detail}`,
    );
  }
}

/** the SID, never the name: a task name built from it is valid and cannot collide with another user's */
export async function currentUserSid(
  run: CommandRunner = runCommand,
): Promise<string> {
  const result = await run("whoami", ["/user", "/fo", "csv", "/nh"]);
  const sid = result.stdout.match(/"(S-1-[0-9-]+)"/)?.[1];
  if (!result.success || sid === undefined) {
    throw new UserError(
      `Could not read the current user's SID from whoami${
        result.stderr === "" ? "." : `: ${result.stderr}`
      }`,
    );
  }
  return sid;
}
