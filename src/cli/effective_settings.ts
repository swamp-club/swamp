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

import type { ActiveProfile } from "../domain/profile/active_profile.ts";
import type { ServerCredentialRepository } from "../domain/auth/server_credential.ts";
import {
  envServerTokenBinding,
  normalizeServerUrl,
  redactServerUrl,
} from "../domain/auth/server_url.ts";
import type {
  EffectiveSetting,
  SettingSource,
} from "../libswamp/profile/profiles.ts";
import {
  caCertPathFor,
  credentialVariablesApplyTo,
  namedServeAddresses,
  profileNameRoutedTo,
  profileTokenFileFor,
  requestTimeoutMsFor,
  variableTimeoutMs,
} from "../infrastructure/profile/serve_settings.ts";
import {
  implicitServeUrl,
  tokenFileBoundTo,
  upstreamServeUrl,
} from "./remote_run.ts";
import { splitWorkspaceAddress } from "../domain/workspace/workspace_address.ts";

export interface EffectiveSettingsInput {
  readonly active: ActiveProfile | undefined;
  readonly markerServerAddress: string | undefined;
  readonly markerLogLevel: string | undefined;
  readonly logLevel: string;
  /** --log-level, --quiet or --verbose, when one decided the level */
  readonly logLevelFlag: string | undefined;
  /** undefined when this run sends no telemetry */
  readonly telemetryEndpoint: string | undefined;
  /** what turned telemetry off, when something did */
  readonly telemetryOptOut: Origin | undefined;
  readonly markerTelemetryEndpoint: string | undefined;
  /** whether the checkout's datastore is format 3, which writes through a server or here */
  readonly format3: boolean;
  readonly credentials: Pick<ServerCredentialRepository, "get">;
  /** what is stored alone, as signing in through a host uses no variable */
  readonly storedCredentials: Pick<ServerCredentialRepository, "get">;
}

export type Origin = Pick<EffectiveSetting, "source" | "variable">;

export function logLevelFlagOf(
  options: { quiet?: boolean; logLevel?: string },
  raisedByVerbose: boolean,
): string | undefined {
  if (options.quiet) return "--quiet";
  if (options.logLevel !== undefined) return "--log-level";
  return raisedByVerbose ? "--verbose" : undefined;
}

/** any one opt-out is enough, so the first found is told; undefined when there is none */
export function telemetryOptOutOrigin(input: {
  readonly active: ActiveProfile | undefined;
  readonly flag: boolean;
  readonly variables: readonly string[];
  readonly userDisabled: boolean;
  readonly markerDisabled: boolean;
}): Origin | undefined {
  if (input.flag) return { source: "--no-telemetry" };
  if (input.active?.profile.optsOutOfTelemetry) {
    return {
      source: input.active.selectedBy === "flag"
        ? "--profile"
        : "SWAMP_PROFILE",
    };
  }
  if (input.variables.length > 0) {
    return { source: "variable", variable: input.variables[0] };
  }
  if (input.userDisabled) return { source: "telemetry.collection" };
  return input.markerDisabled ? { source: ".swamp.yaml" } : undefined;
}

/**
 * reads each value through the function commands use, and only works out where
 * it came from, so this cannot show an order commands do not follow
 */
export async function effectiveSettings(
  input: EffectiveSettingsInput,
): Promise<EffectiveSetting[]> {
  const { active } = input;
  const own: SettingSource = active?.selectedBy === "flag"
    ? "--profile"
    : "SWAMP_PROFILE";
  const originOf = (
    profileValue: unknown,
    variable: string,
    marker?: unknown,
    set = Boolean(Deno.env.get(variable)),
  ): Origin => {
    const has = profileValue !== undefined;
    if (has && (active?.selectedBy === "flag" || !set)) return { source: own };
    if (set) return { source: "variable", variable };
    return { source: marker === undefined ? "default" : ".swamp.yaml" };
  };

  const server = implicitServeUrl(input.markerServerAddress) || undefined;
  const settings: EffectiveSetting[] = [{
    key: "server",
    value: server === undefined
      ? "none, so commands run here"
      : redactServerUrl(server) ?? "(invalid URL)",
    ...serverOrigin(server, own),
  }];
  if (input.format3) {
    settings.push(datastoreServer(input.markerServerAddress));
  }
  if (server !== undefined) {
    const forServer = active?.profile.sharesOriginWith(server)
      ? active
      : undefined;
    settings.push(await tokenOrigin(server, own, input));
    const caCert = caCertPathFor(server);
    settings.push({
      key: "caCert",
      value: caCert?.path ?? "none",
      ...originOf(forServer?.paths.caCert, "SWAMP_CA_CERT"),
    });
    const headersFile = forServer?.paths.extraHeadersFile;
    settings.push({
      key: "extraHeaders",
      ...(credentialVariablesApplyTo(server)
        ? originOf(headersFile, "SWAMP_SERVE_EXTRA_HEADERS")
        : { source: headersFile === undefined ? "default" : own }),
    });
    settings.push({
      key: "timeoutMs",
      value: String(requestTimeoutMsFor(server)),
      ...originOf(
        forServer?.profile.settings.timeoutMs,
        "SWAMP_SERVE_TIMEOUT_MS",
        undefined,
        variableTimeoutMs() !== undefined,
      ),
    });
  }
  settings.push({
    key: "logLevel",
    value: input.logLevel,
    ...input.logLevelFlag !== undefined
      ? { source: "flag" as const, variable: input.logLevelFlag }
      : originOf(
        active?.profile.settings.logLevel,
        "SWAMP_LOG_LEVEL",
        input.markerLogLevel,
      ),
  }, {
    key: "telemetry",
    value: input.telemetryEndpoint === undefined ? "disabled" : "enabled",
    ...input.telemetryOptOut ?? { source: "default" },
  }, {
    key: "telemetryEndpoint",
    value: input.telemetryEndpoint === undefined
      ? "none"
      : redactServerUrl(input.telemetryEndpoint) ?? "(invalid URL)",
    ...originOf(
      active?.profile.settings.telemetryEndpoint,
      "SWAMP_TELEMETRY_ENDPOINT",
      input.markerTelemetryEndpoint,
    ),
  });
  return settings.map((setting) =>
    setting.key === "extraHeaders" && setting.source === "default"
      ? { ...setting, value: "none" }
      : setting
  );
}

function serverOrigin(server: string | undefined, own: SettingSource): Origin {
  if (server === undefined) return { source: "default" };
  if (profileNameRoutedTo(server) !== undefined) return { source: own };
  return variableOrMarker();
}

function datastoreServer(marker: string | undefined): EffectiveSetting {
  const key = "datastoreServer";
  const upstream = upstreamServeUrl(marker) || undefined;
  return upstream === undefined
    ? { key, value: "none, so it is written here", source: "default" }
    : {
      key,
      value: redactServerUrl(upstream) ?? "(invalid URL)",
      ...variableOrMarker(),
    };
}

function variableOrMarker(): Origin {
  for (const variable of ["SWAMP_SERVE_URL", "SWAMP_SERVER_URL"]) {
    if (Deno.env.get(variable)) return { source: "variable", variable };
  }
  return { source: ".swamp.yaml" };
}

async function tokenOrigin(
  server: string,
  own: SettingSource,
  { credentials, storedCredentials }: Pick<
    EffectiveSettingsInput,
    "credentials" | "storedCredentials"
  >,
): Promise<EffectiveSetting> {
  const key = "token";
  let address: string;
  try {
    address = normalizeServerUrl(server);
  } catch {
    return { key, value: "none", source: "default" };
  }
  if (credentialVariablesApplyTo(address)) {
    const serverUrl = Deno.env.get("SWAMP_SERVER_URL");
    const named = namedServeAddresses();
    if (
      Deno.env.get("SWAMP_SERVER_TOKEN_FILE") &&
      tokenFileBoundTo(address, [...named, serverUrl])
    ) {
      return { key, source: "variable", variable: "SWAMP_SERVER_TOKEN_FILE" };
    }
    if (
      Deno.env.get("SWAMP_SERVER_TOKEN") &&
      envServerTokenBinding(address, serverUrl, named).kind === "bound"
    ) return { key, source: "variable", variable: "SWAMP_SERVER_TOKEN" };
  }
  if (profileTokenFileFor(address) !== undefined) return { key, source: own };
  if ((await credentials.get(address))?.token) {
    return { key, source: "sign-in" };
  }
  const host = splitWorkspaceAddress(address)?.hostAddress;
  return host !== undefined && (await storedCredentials.get(host))?.token
    ? { key, source: "host sign-in" }
    : { key, value: "none", source: "default" };
}
