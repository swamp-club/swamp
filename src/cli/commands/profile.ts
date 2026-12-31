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

import { resolve } from "@std/path";
import { markerSaysV3 } from "../repo_context.ts";
import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { groupCommandAction } from "../group_action.ts";
import { UserError } from "../../domain/errors.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { PROFILE_KEYS, type ProfileKey } from "../../domain/profile/profile.ts";
import type { ProfileChanges } from "../../domain/profile/profile_repository.ts";
import { ProfileFileRepository } from "../../infrastructure/persistence/profile_file_repository.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { FileServerCredentialRepository } from "../../infrastructure/persistence/server_credential_repository.ts";
import { getActiveProfile } from "../../infrastructure/profile/active_profile_state.ts";
import {
  listProfiles,
  removeProfile,
  setProfile,
  showProfile,
} from "../../libswamp/profile/profiles.ts";
import {
  renderEffectiveSettings,
  renderProfile,
  renderProfileRemoved,
  renderProfiles,
  renderProfileSaved,
} from "../../presentation/renderers/profile.ts";
import {
  loadSelectedProfile,
  selectedProfile,
  startupLogLevel,
} from "../active_profile.ts";
import {
  getActiveTelemetryContext,
  isTelemetryDisabled,
} from "../telemetry_integration.ts";
import { TelemetryPreferencesFileRepository } from "../../infrastructure/persistence/telemetry_preferences_file_repository.ts";
import { telemetryOptOutEnvVarsSet } from "../../infrastructure/telemetry/telemetry_opt_out_env.ts";
import {
  effectiveSettings,
  logLevelFlagOf,
  telemetryOptOutOrigin,
} from "../effective_settings.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

const activeName = () => getActiveProfile()?.profile.name;

/** startup lets these commands answer with a bad profile selected; they say so */
async function warnUnusableSelection(
  logger: { warn(message: string, values: Record<string, unknown>): void },
): Promise<void> {
  const selected = selectedProfile(Deno.args);
  if (selected === undefined || getActiveProfile() !== undefined) return;
  try {
    await loadSelectedProfile(selected);
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    logger.warn("The selected profile is not in use: {reason}", {
      reason: error.message,
    });
  }
}

/** set's flags beside the keys they write, so --unset takes either spelling */
const KEY_OF_FLAG: Readonly<Record<string, ProfileKey>> = {
  "token-file": "tokenFile",
  "ca-cert": "caCert",
  "extra-headers-file": "extraHeadersFile",
  "timeout-ms": "timeoutMs",
  "default-log-level": "logLevel",
  "usage-telemetry": "telemetry",
  "telemetry-endpoint": "telemetryEndpoint",
  "explicit-only": "explicitOnly",
};

const profileListCommand = new Command()
  .description("List the profiles in profiles.yaml")
  .action(async function (options: AnyOptions) {
    const ctx = createContext(options as GlobalOptions, ["profile", "list"]);
    await warnUnusableSelection(ctx.logger);
    renderProfiles(
      ctx.outputMode,
      await listProfiles(new ProfileFileRepository(), activeName()),
    );
  });

const profileShowCommand = new Command()
  .description("Show one profile's settings as written in profiles.yaml")
  .arguments("<name:string>")
  .action(async function (options: AnyOptions, name: string) {
    const ctx = createContext(options as GlobalOptions, ["profile", "show"]);
    await warnUnusableSelection(ctx.logger);
    renderProfile(
      ctx.outputMode,
      await showProfile(new ProfileFileRepository(), name, activeName()),
    );
  });

const profileSetCommand = new Command()
  .description(
    "Create a profile or change its settings. Settings not named are kept, " +
      "and so are comments in profiles.yaml.\n\n" +
      "A relative path starts at the current folder and is stored in full. " +
      "Quote a path that starts with ~ ('~/token') to store it as typed, " +
      "which stays right on another machine.",
  )
  .example(
    "Describe a server",
    "swamp profile set staging --server wss://staging.example.com:9090",
  )
  .example(
    "Turn telemetry off for a profile",
    "swamp profile set prod --usage-telemetry disabled",
  )
  .example(
    "Keep a forgotten SWAMP_PROFILE off production",
    "swamp profile set prod --explicit-only",
  )
  .example("Remove one setting", "swamp profile set prod --unset caCert")
  .arguments("<name:string>")
  .option("--description <text:string>", "What the profile is for")
  .option("--server <url:string>", "The swamp serve address commands run on")
  .option(
    "--token-file <path:string>",
    "File holding the server token, used for this profile's server alone",
  )
  .option(
    "--ca-cert <path:string>",
    "PEM-encoded CA certificate to trust for this profile's server",
  )
  .option(
    "--extra-headers-file <path:string>",
    "File of \"Name: value\" lines sent to this profile's server, such as a tunnel's credentials",
  )
  .option("--timeout-ms <ms:integer>", "How long to wait for the server")
  .option("--default-log-level <level:string>", "Log level for this profile")
  .option(
    "--usage-telemetry <state:string>",
    "enabled or disabled; disabled can not be overridden, and enabled does not undo another opt-out",
  )
  .option(
    "--telemetry-endpoint <url:string>",
    "Where usage telemetry is sent",
  )
  .option(
    "--explicit-only",
    "Refuse this profile when SWAMP_PROFILE chooses it, so only --profile runs commands on its server; undo with --unset explicitOnly",
  )
  .option(
    "--unset <key:string>",
    "Remove a setting, by its flag's name or its name in profiles.yaml",
    {
      collect: true,
    },
  )
  .action(async function (options: AnyOptions, name: string) {
    const ctx = createContext(options as GlobalOptions, ["profile", "set"]);
    const repository = new ProfileFileRepository();
    const view = await setProfile(
      repository,
      name,
      changesFrom(options),
      activeName(),
    );
    renderProfileSaved(ctx.outputMode, view, repository.path);
  });

function changesFrom(options: AnyOptions): ProfileChanges {
  const removed: Partial<Record<ProfileKey, null>> = {};
  for (const key of (options.unset ?? []) as string[]) {
    const spelled = Object.hasOwn(KEY_OF_FLAG, key) ? KEY_OF_FLAG[key] : key;
    const known = PROFILE_KEYS.find((candidate) => candidate === spelled);
    if (known === undefined) {
      throw new UserError(
        `Unknown setting ${JSON.stringify(key)}. Settings: ${
          PROFILE_KEYS.join(", ")
        }, or the name of the flag that sets one`,
        "unknown_setting",
      );
    }
    removed[known] = null;
  }
  return {
    ...removed,
    ...definedOnly({
      description: options.description,
      server: options.server,
      tokenFile: pathFromHere(options.tokenFile),
      caCert: pathFromHere(options.caCert),
      extraHeadersFile: pathFromHere(options.extraHeadersFile),
      timeoutMs: options.timeoutMs,
      logLevel: options.defaultLogLevel,
      telemetry: options.usageTelemetry,
      telemetryEndpoint: options.telemetryEndpoint,
      explicitOnly: options.explicitOnly,
    }),
  };
}

/** as a shell command's path is meant; ~ is kept, which stays right on another machine */
function pathFromHere(path: string | undefined): string | undefined {
  return path === undefined || path === "" || /^~(?=[\\/]|$)/.test(path)
    ? path
    : resolve(Deno.cwd(), path);
}

function definedOnly(values: Record<string, unknown>): ProfileChanges {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  );
}

const profileRmCommand = new Command()
  .description("Remove a profile. Its stored sign-in is kept.")
  .arguments("<name:string>")
  .action(async function (options: AnyOptions, name: string) {
    const ctx = createContext(options as GlobalOptions, ["profile", "rm"]);
    await removeProfile(new ProfileFileRepository(), name);
    renderProfileRemoved(ctx.outputMode, name);
  });

const profileCurrentCommand = new Command()
  .description(
    "Show the settings a command run here would use, and where each one " +
      "comes from.\n\n" +
      "From highest to lowest: the command's own flag, --profile, the " +
      "SWAMP_* variable, SWAMP_PROFILE, .swamp.yaml, the default. With " +
      "--profile, token and header variables are not used for that " +
      "profile's server. Any telemetry opt-out wins.\n\n" +
      "In a format 3 checkout, datastoreServer is the server its datastore " +
      "writes through. Data commands run here and write there, unless a " +
      "profile names another server.",
  )
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .action(async function (options: AnyOptions) {
    const ctx = createContext(options as GlobalOptions, ["profile", "current"]);
    // startup lets this command run with a bad name; what is in effect needs a good one
    const selected = selectedProfile(Deno.args);
    if (selected !== undefined && getActiveProfile() === undefined) {
      await loadSelectedProfile(selected);
    }
    const marker = await new RepoMarkerRepository()
      .read(RepoPath.create(resolveRepoDir(options.repoDir)))
      .catch(() => null);
    const telemetry = getActiveTelemetryContext();
    renderEffectiveSettings(
      ctx.outputMode,
      activeName(),
      await effectiveSettings({
        active: getActiveProfile(),
        markerServerAddress: marker?.serverAddress,
        markerLogLevel: marker?.logLevel,
        markerTelemetryEndpoint: marker?.telemetryEndpoint,
        format3: markerSaysV3(marker),
        credentials: new FileServerCredentialRepository(),
        storedCredentials: new FileServerCredentialRepository({
          fileOnly: true,
        }),
        logLevel: startupLogLevel().level,
        logLevelFlag: logLevelFlagOf(
          options,
          startupLogLevel().raisedByVerbose,
        ),
        telemetryEndpoint: telemetry?.telemetryEndpoint,
        telemetryOptOut: telemetryOptOutOrigin({
          active: getActiveProfile(),
          flag: isTelemetryDisabled(Deno.args),
          variables: telemetryOptOutEnvVarsSet(),
          userDisabled:
            (await new TelemetryPreferencesFileRepository().read()).disabled,
          markerDisabled: marker?.telemetryDisabled === true,
        }),
      }),
    );
  });

export const profileCommand = new Command()
  .name("profile")
  .description(
    "Manage named profiles: a server and its settings, chosen with " +
      "SWAMP_PROFILE or --profile",
  )
  .action(groupCommandAction)
  .command("list", profileListCommand)
  .command("show", profileShowCommand)
  .command("current", profileCurrentCommand)
  .command("set", profileSetCommand)
  .command("rm", profileRmCommand);
