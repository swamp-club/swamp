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

import { processRuntimeSlot } from "../infrastructure/runtime/process_runtime.ts";
import { isAbsolute, resolve } from "@std/path";
import { markErrorPaths, UserError } from "../domain/errors.ts";
import type {
  ActiveProfile,
  ProfileSelection,
} from "../domain/profile/active_profile.ts";
import type { Profile } from "../domain/profile/profile.ts";
import {
  getSwampConfigDir,
  homeDirectory,
} from "../infrastructure/persistence/paths.ts";
import { ProfileFileRepository } from "../infrastructure/persistence/profile_file_repository.ts";
import {
  PROFILE_ENV,
  setActiveProfile,
} from "../infrastructure/profile/active_profile_state.ts";

export const PROFILE_FLAG = "--profile";

interface StartupLogLevel {
  readonly level: string;
  /** --verbose only lifts info to debug, so a level set otherwise is not its doing */
  readonly raisedByVerbose: boolean;
}

const startup = processRuntimeSlot<{ logLevel: StartupLogLevel }>(() => ({
  logLevel: { level: "info", raisedByVerbose: false },
}));

export function noteStartupLogLevel(level: StartupLogLevel): void {
  startup().logLevel = level;
}

export function startupLogLevel(): StartupLogLevel {
  return startup().logLevel;
}

/** read before Cliffy parses, since telemetry starts first; empty when no name follows the flag */
export function profileFlagFromArgs(
  args: readonly string[],
): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") return undefined;
    if (args[i] === PROFILE_FLAG) {
      const next = args[i + 1] ?? "";
      return next.startsWith("-") ? "" : next;
    }
    if (args[i].startsWith(`${PROFILE_FLAG}=`)) {
      return args[i].slice(PROFILE_FLAG.length + 1);
    }
  }
  return undefined;
}

export interface SelectedProfile {
  readonly name: string;
  readonly selectedBy: ProfileSelection;
}

export function selectedProfile(
  args: readonly string[],
): SelectedProfile | undefined {
  const flag = profileFlagFromArgs(args);
  if (flag !== undefined) return { name: flag, selectedBy: "flag" };
  const variable = Deno.env.get(PROFILE_ENV);
  return variable ? { name: variable, selectedBy: "environment" } : undefined;
}

/** an unknown profile is an error: falling back would run the command locally */
export async function loadSelectedProfile(
  selected: SelectedProfile,
  repository: ProfileFileRepository = new ProfileFileRepository(),
): Promise<ActiveProfile> {
  if (selected.name === "") {
    throw new UserError(
      `${PROFILE_FLAG} needs the name of a profile after it. See: swamp profile list`,
      "profile_name_missing",
    );
  }
  const profile = await repository.find(selected.name);
  if (profile === undefined) {
    const names = await repository.names();
    const from = selected.selectedBy === "flag" ? PROFILE_FLAG : PROFILE_ENV;
    throw markErrorPaths(
      new UserError(
        `${from} names the profile ${
          JSON.stringify(selected.name)
        }, which does ` +
          (names.length === 0
            ? `not exist: ${repository.path} has no profiles. Add one with: swamp profile set <name> --server <url>`
            : `not exist. Profiles: ${names.join(", ")}`),
        "unknown_profile",
      ),
      [repository.path],
    );
  }
  if (
    profile.settings.explicitOnly === true &&
    selected.selectedBy === "environment"
  ) {
    throw new UserError(
      `SWAMP_PROFILE names the profile "${profile.name}", which only --profile may choose (explicitOnly in profiles.yaml). Add --profile ${profile.name} to this command, or unset SWAMP_PROFILE`,
      "profile_needs_flag",
    );
  }
  return activate(profile, selected.selectedBy);
}

function activate(
  profile: Profile,
  selectedBy: ProfileSelection,
): ActiveProfile {
  const { tokenFile, caCert, extraHeadersFile } = profile.settings;
  return {
    profile,
    selectedBy,
    paths: {
      ...(tokenFile !== undefined && { tokenFile: absolute(tokenFile) }),
      ...(caCert !== undefined && { caCert: absolute(caCert) }),
      ...(extraHeadersFile !== undefined &&
        { extraHeadersFile: absolute(extraHeadersFile) }),
    },
  };
}

/** relative to the folder holding profiles.yaml, never to where a command runs */
function absolute(path: string): string {
  const expanded = /^~(?=[\\/]|$)/.test(path)
    ? path.replace("~", () => homeDirectory())
    : path;
  return isAbsolute(expanded)
    ? expanded
    : resolve(getSwampConfigDir(), expanded);
}

/** these need no server, and swamp profile or swamp update is how an unusable one is fixed */
const PROFILE_TOLERANT_COMMANDS: ReadonlySet<string> = new Set([
  "",
  "help",
  "version",
  "completions",
  "profile",
  "update",
]);

const HELP_OR_VERSION: ReadonlySet<string> = new Set([
  "-h",
  "--help",
  "-V",
  "--version",
]);

function asksHelpOrVersion(args: readonly string[]): boolean {
  const end = args.indexOf("--");
  return (end < 0 ? args : args.slice(0, end))
    .some((arg) => HELP_OR_VERSION.has(arg));
}

/** false when a profile is selected and could not be used, by a command that runs anyway */
export async function activateProfile(
  args: readonly string[],
  command: string,
  hook: boolean,
): Promise<boolean> {
  setActiveProfile(undefined);
  const selected = selectedProfile(args);
  if (selected === undefined) return true;
  try {
    setActiveProfile(await loadSelectedProfile(selected));
    return true;
  } catch (error) {
    if (
      hook ||
      PROFILE_TOLERANT_COMMANDS.has(command) ||
      asksHelpOrVersion(args)
    ) return false;
    throw error;
  }
}
