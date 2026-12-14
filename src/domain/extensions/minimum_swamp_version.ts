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
