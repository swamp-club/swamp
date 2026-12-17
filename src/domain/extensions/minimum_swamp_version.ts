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
import { SwampVersion } from "../repo/swamp_version.ts";
import { isDevBuild } from "../update/update_service.ts";
import { THIS_RELEASE } from "../models/lifecycle_field_releases.ts";

export const SWAMP_TOO_OLD_CODE = "swamp_too_old";

const MINIMUM_SWAMP_VERSION_PATTERN = /^\d{8}\.\d{6}\.\d{1,9}$/;

export const MINIMUM_SWAMP_VERSION_FORMAT_MESSAGE =
  'minSwampVersion must be a swamp release version YYYYMMDD.HHMMSS.PATCH without the -sha suffix, e.g. "20261211.120000.0"';

export function isValidMinimumSwampVersion(value: string): boolean {
  return MINIMUM_SWAMP_VERSION_PATTERN.test(value);
}

/**
 * a dev build carries the source tree's fixed past stamp, so comparing it would
 * refuse every extension that declares a minimum; it is never refused
 */
export function checkSwampSupports(args: {
  extensionName: string;
  extensionVersion: string;
  minSwampVersion: string | undefined;
  runningSwampVersion: string;
}): void {
  const { minSwampVersion, runningSwampVersion } = args;
  if (minSwampVersion === undefined) return;
  if (isDevBuild(runningSwampVersion)) return;
  const running = SwampVersion.create(runningSwampVersion);
  if (!running.isOlderThan(SwampVersion.create(minSwampVersion))) return;
  throw new UserError(
    `Extension ${args.extensionName}@${args.extensionVersion} requires swamp ${minSwampVersion} or newer; this swamp is ${runningSwampVersion}. Run 'swamp update' to upgrade.`,
    SWAMP_TOO_OLD_CODE,
  );
}

export interface RequiredSwampVersion {
  readonly version: string;
  /** the field, as level.key, whose release is the newest */
  readonly field: string;
}

/** undefined when no field used is in the table */
export function requiredSwampVersion(
  fields: Iterable<string>,
  releases: Readonly<Record<string, string>>,
): RequiredSwampVersion | undefined {
  let required: RequiredSwampVersion | undefined;
  for (const field of [...fields].sort()) {
    if (!Object.hasOwn(releases, field)) continue;
    const version = releases[field];
    if (
      required === undefined ||
      SwampVersion.create(required.version).isOlderThan(
        SwampVersion.create(version),
      )
    ) {
      required = { version, field };
    }
  }
  return required;
}

export type MinSwampVersionDecision =
  | { readonly kind: "unchanged" }
  | { readonly kind: "filled"; readonly required: RequiredSwampVersion }
  | {
    readonly kind: "too_low";
    readonly declared: string;
    readonly required: RequiredSwampVersion;
  };

/** an author's minimum is never raised quietly: too low is refused */
export function decideMinSwampVersion(
  declared: string | undefined,
  required: RequiredSwampVersion | undefined,
): MinSwampVersionDecision {
  if (required === undefined) return { kind: "unchanged" };
  if (declared === undefined) return { kind: "filled", required };
  return SwampVersion.create(declared).isOlderThan(
      SwampVersion.create(required.version),
    )
    ? { kind: "too_low", declared, required }
    : { kind: "unchanged" };
}

/**
 * THIS_RELEASE becomes the running binary's release; a dev build has none, so
 * its fields are left out and listed as unstamped
 */
export function stampFieldReleases(
  releases: Readonly<Record<string, string>>,
  runningSwampVersion: string,
): { releases: Record<string, string>; unstamped: string[] } {
  const stamped: Record<string, string> = {};
  const unstamped: string[] = [];
  const dev = isDevBuild(runningSwampVersion);
  const release = runningSwampVersion.split("-sha.")[0];
  for (const [field, version] of Object.entries(releases)) {
    if (version !== THIS_RELEASE) {
      stamped[field] = version;
    } else if (dev) {
      unstamped.push(field);
    } else {
      stamped[field] = release;
    }
  }
  return { releases: stamped, unstamped };
}
