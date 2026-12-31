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

import { UserError } from "../errors.ts";
import { credentialPartsOf, hasServeScheme } from "../repo/server_address.ts";
import { normalizeServerUrl } from "../auth/server_url.ts";

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function parseProfileName(value: string): string {
  if (PROFILE_NAME.test(value)) return value;
  throw new UserError(
    `Invalid profile name ${JSON.stringify(value)}: use up to 64 letters, ` +
      `digits, ".", "_" and "-", starting with a letter or digit`,
    "invalid_profile_name",
  );
}

export const PROFILE_LOG_LEVELS = [
  "trace",
  "debug",
  "info",
  "warning",
  "error",
  "fatal",
] as const;

export type ProfileLogLevel = typeof PROFILE_LOG_LEVELS[number];

export const PROFILE_TELEMETRY = ["enabled", "disabled"] as const;

export type ProfileTelemetry = typeof PROFILE_TELEMETRY[number];

/** paths are kept as written, so what a person reads back is what they typed */
export interface ProfileSettings {
  readonly description?: string;
  readonly server?: string;
  readonly tokenFile?: string;
  readonly caCert?: string;
  readonly extraHeadersFile?: string;
  readonly timeoutMs?: number;
  readonly logLevel?: ProfileLogLevel;
  readonly telemetry?: ProfileTelemetry;
  readonly telemetryEndpoint?: string;
  /** only --profile may choose it, so a forgotten SWAMP_PROFILE never does */
  readonly explicitOnly?: boolean;
}

export const PROFILE_KEYS = [
  "description",
  "server",
  "tokenFile",
  "caCert",
  "extraHeadersFile",
  "timeoutMs",
  "logLevel",
  "telemetry",
  "telemetryEndpoint",
  "explicitOnly",
] as const satisfies readonly (keyof ProfileSettings)[];

export type ProfileKey = typeof PROFILE_KEYS[number];

/** a named set of the settings a user picks between when they use several servers */
export class Profile {
  private constructor(
    readonly name: string,
    readonly settings: ProfileSettings,
    /** keys this version does not know, which a newer swamp may have written */
    readonly unknownKeys: readonly string[],
  ) {}

  static create(name: string, data: unknown): Profile {
    parseProfileName(name);
    if (data === null || data === undefined) return new Profile(name, {}, []);
    if (typeof data !== "object" || Array.isArray(data)) {
      throw refused(
        name,
        "it must be a block of settings, such as server: ...",
      );
    }
    const raw = data as Record<string, unknown>;
    const settings: Record<string, unknown> = {};
    for (const key of PROFILE_KEYS) {
      const value = raw[key];
      if (value === undefined || value === null) continue;
      settings[key] = parseSetting(name, key, value);
    }
    const known: ReadonlySet<string> = new Set(PROFILE_KEYS);
    return new Profile(
      name,
      settings as ProfileSettings,
      Object.keys(raw).filter((key) => !known.has(key)),
    );
  }

  /** a profile can only turn telemetry off, never back on over another opt-out */
  get optsOutOfTelemetry(): boolean {
    return this.settings.telemetry === "disabled";
  }

  /** the exact address, which is what a token is for */
  names(address: string): boolean {
    const own = normalized(this.settings.server);
    return own !== undefined && own === normalized(address);
  }

  /** the same scheme, host and port, so a workspace under a host shares its proxy settings */
  sharesOriginWith(address: string): boolean {
    const own = normalized(this.settings.server);
    const other = normalized(address);
    return own !== undefined && other !== undefined &&
      new URL(own).origin === new URL(other).origin;
  }
}

function normalized(address: string | undefined): string | undefined {
  if (!address) return undefined;
  try {
    return normalizeServerUrl(address);
  } catch {
    return undefined;
  }
}

function refused(name: string, why: string): UserError {
  return new UserError(`Profile "${name}" is invalid: ${why}`, "bad_profile");
}

function parseSetting(name: string, key: ProfileKey, value: unknown): unknown {
  if (key === "timeoutMs") {
    if (
      typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ) return value;
    throw refused(
      name,
      "timeoutMs must be a whole number of milliseconds above 0",
    );
  }
  if (key === "explicitOnly") {
    if (typeof value === "boolean") return value;
    throw refused(name, "explicitOnly must be true or false");
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw refused(name, `${key} must be text`);
  }
  switch (key) {
    case "server":
      assertAddress(name, key, value, hasServeScheme, "ws, wss, http or https");
      return value;
    case "telemetryEndpoint":
      assertAddress(name, key, value, hasHttpScheme, "http or https");
      return value;
    case "logLevel":
      return oneOf(name, key, value, PROFILE_LOG_LEVELS);
    case "telemetry":
      return oneOf(name, key, value, PROFILE_TELEMETRY);
    default:
      return value;
  }
}

function oneOf<T extends string>(
  name: string,
  key: ProfileKey,
  value: string,
  allowed: readonly T[],
): T {
  const found = allowed.find((candidate) => candidate === value);
  if (found !== undefined) return found;
  throw refused(name, `${key} must be one of ${allowed.join(", ")}`);
}

function hasHttpScheme(value: string): boolean {
  try {
    return /^https?:$/.test(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** the value is never echoed: a refused address may be the one holding a credential */
function assertAddress(
  name: string,
  key: ProfileKey,
  value: string,
  hasScheme: (value: string) => boolean,
  schemes: string,
): void {
  if (!hasScheme(value)) {
    throw refused(name, `${key} must be a URL starting with ${schemes}`);
  }
  const parts = credentialPartsOf(value);
  if (parts.length > 0) {
    throw refused(
      name,
      `${key} must not hold ${parts.join(" or ")}, which can carry a ` +
        `credential. Use tokenFile, or sign in with swamp auth server-login`,
    );
  }
}
