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

import { errorPaths, markErrorPaths, UserError } from "../../domain/errors.ts";
import {
  type ActiveProfile,
  rankProfileValue,
} from "../../domain/profile/active_profile.ts";
import {
  parseExtraHeaders,
  resolveExtraHeaders,
} from "../../domain/auth/extra_headers.ts";
import { redactServerUrl } from "../../domain/auth/server_url.ts";
import { getSwampLogger } from "../logging/logger.ts";
import { processRuntimeSlot } from "../runtime/process_runtime.ts";
import { getActiveProfile } from "./active_profile_state.ts";

const DEFAULT_TIMEOUT_MS = 30_000;

function variable(name: string): string | undefined {
  return Deno.env.get(name) || undefined;
}

/** the profile, when its headers, certificate and timeout are for this address */
function profileForOrigin(address: string): ActiveProfile | undefined {
  const active = getActiveProfile();
  return active?.profile.sharesOriginWith(address) ? active : undefined;
}

/**
 * the address commands run on when --server is not given; a profile chosen with
 * --profile outranks the variables, one chosen with SWAMP_PROFILE does not
 */
export function routedServeAddress(): string | undefined {
  const own = getActiveProfile()?.profile.settings.server;
  if (own === undefined) return variableServeAddress();
  return profileChoseServer() ? own : setServeVariable();
}

/** an empty variable counts as unset beside a profile, or it would send commands to local */
function setServeVariable(): string | undefined {
  return variable("SWAMP_SERVE_URL") ?? variable("SWAMP_SERVER_URL");
}

/** false when a variable outranks the profile, even one naming the same server */
function profileChoseServer(): boolean {
  const active = getActiveProfile();
  if (active?.profile.settings.server === undefined) return false;
  return active.selectedBy === "flag" || setServeVariable() === undefined;
}

/**
 * --profile asks for that profile's sign-in, so a token or header left in the
 * shell for another server is not sent to its server; SWAMP_PROFILE does not,
 * which lets CI pair it with a token variable
 */
export function credentialVariablesApplyTo(address: string): boolean {
  return profileForOrigin(address)?.selectedBy !== "flag";
}

/** never a profile's: this is also where a format 3 checkout's datastore writes */
export function variableServeAddress(): string | undefined {
  return Deno.env.get("SWAMP_SERVE_URL") ?? Deno.env.get("SWAMP_SERVER_URL");
}

/** the active profile's name when it, and nothing ranked above it, gave the address */
export function profileNameRoutedTo(address: string): string | undefined {
  const active = getActiveProfile();
  return active?.profile.names(address) && profileChoseServer()
    ? active.profile.name
    : undefined;
}

/**
 * addresses the user named outside the repository, which a token variable may
 * bind to; an outranked profile names none, or its server would be sent a token
 * meant for the one that outranked it
 */
export function namedServeAddresses(): (string | undefined)[] {
  return [
    profileChoseServer()
      ? getActiveProfile()?.profile.settings.server
      : undefined,
    Deno.env.get("SWAMP_SERVE_URL"),
  ];
}

/** exact address only, so a host's token never reaches a workspace under it */
export function profileTokenFileFor(
  address: string,
): string | undefined {
  const active = getActiveProfile();
  return active?.profile.names(address) ? active.paths.tokenFile : undefined;
}

export function profileTokenFileLabel(): string {
  return `tokenFile of profile "${getActiveProfile()?.profile.name ?? ""}"`;
}

export function caCertPathFor(
  address: string,
): { readonly path: string; readonly source: string } | undefined {
  const active = profileForOrigin(address);
  const path = active?.paths.caCert;
  return rankProfileValue(
    active,
    path === undefined || active === undefined
      ? undefined
      : { path, source: `caCert of profile "${active.profile.name}"` },
    envCaCert(),
  );
}

function envCaCert(): { path: string; source: string } | undefined {
  const path = variable("SWAMP_CA_CERT");
  return path === undefined ? undefined : { path, source: "SWAMP_CA_CERT" };
}

export function extraHeadersFor(address: string): Record<string, string> {
  const active = profileForOrigin(address);
  if (variable("SWAMP_SERVE_EXTRA_HEADERS")) {
    if (credentialVariablesApplyTo(address)) return resolveExtraHeaders();
    if (active?.paths.extraHeadersFile === undefined) {
      warnWithheldHeaders(address);
    }
  }
  return active?.paths.extraHeadersFile === undefined
    ? {}
    : readHeadersFile(active, active.paths.extraHeadersFile);
}

const withheldHeaders = processRuntimeSlot<{ warned: boolean }>(() => ({
  warned: false,
}));

/** a tunnel that needs them refuses the connection without saying why */
function warnWithheldHeaders(address: string): void {
  if (withheldHeaders().warned) return;
  withheldHeaders().warned = true;
  getSwampLogger(["profile"])
    .warn`SWAMP_SERVE_EXTRA_HEADERS was not sent to ${
    redactServerUrl(address)
  } because --profile chose it; set extraHeadersFile in the profile, or choose it with SWAMP_PROFILE to send the variable`;
}

function readHeadersFile(
  active: ActiveProfile,
  path: string,
): Record<string, string> {
  const label = `extraHeadersFile of profile "${active.profile.name}"`;
  let raw: string;
  try {
    raw = Deno.readTextFileSync(path);
  } catch (error) {
    throw markErrorPaths(
      new UserError(
        `Could not read ${path}, the ${label}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
      [path, ...errorPaths(error)],
    );
  }
  return parseExtraHeaders(raw, label);
}

export function requestTimeoutMsFor(address: string): number {
  const active = profileForOrigin(address);
  return rankProfileValue(
    active,
    active?.profile.settings.timeoutMs,
    variableTimeoutMs(),
  ) ?? DEFAULT_TIMEOUT_MS;
}

/** undefined for a value that is not a usable timeout, which is ignored */
export function variableTimeoutMs(): number | undefined {
  const parsed = parseInt(Deno.env.get("SWAMP_SERVE_TIMEOUT_MS") ?? "", 10);
  return !Number.isNaN(parsed) && parsed > 0 ? parsed : undefined;
}
