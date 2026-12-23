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

import { UserError } from "../domain/errors.ts";
import {
  DEVICE_GRANT_EXPIRED_CODE,
  parsePendingGrant,
} from "../domain/serve/pending_grant.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import type { DeviceGrantOptions } from "./device_grant.ts";
import { formatGrantLine } from "./grant_line.ts";

const logger = getSwampLogger(["serve", "oauth-registration"]);

/** asks through the serve host: neither the URL nor the code reaches this serve's own log, which others may read */
export function hostedGrantPrompt(
  writeLine: (line: string) => void,
): Pick<DeviceGrantOptions, "onPending" | "onEnded" | "expiredCode"> {
  return {
    onPending({ url, userCode, expiresAt }) {
      const grant = parsePendingGrant({
        url,
        userCode,
        expiresAt: expiresAt.toISOString(),
      });
      if (grant === null) {
        throw new UserError(
          "The OAuth provider answered a device grant with an approval URL or code that cannot be shown.",
        );
      }
      writeLine(formatGrantLine(grant));
      logger.info(
        "Waiting for an OAuth approval: its URL and code are in the serve host's own log, and for a root admin in the host console if it has one",
      );
    },
    onEnded: () => writeLine(formatGrantLine(null)),
    expiredCode: DEVICE_GRANT_EXPIRED_CODE,
  };
}
