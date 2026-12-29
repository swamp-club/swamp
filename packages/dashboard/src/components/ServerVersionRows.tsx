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

/** @jsxRuntime automatic */
/** @jsxImportSource react */
import {
  instanceStartedAt,
  type ServerVersion,
} from "../client/server_version.ts";
import { formatShortDateTime } from "../lib/format.ts";

/** Started, Version and Git SHA rows; each is left out when unknown. */
export function ServerVersionRows(
  { serverVersion, uptimeMs, now = Date.now() }: {
    serverVersion: ServerVersion | null;
    uptimeMs: number | null;
    now?: number;
  },
) {
  return (
    <>
      {uptimeMs !== null && (
        <div className="sys-row system-kv-row">
          <span className="sys-key">Started</span>
          <span className="sys-val">
            {formatShortDateTime(instanceStartedAt(uptimeMs, now))}
          </span>
        </div>
      )}
      {serverVersion && (
        <div className="sys-row system-kv-row">
          <span className="sys-key">Version</span>
          <span className="sys-val" title={serverVersion.version}>
            {serverVersion.shortVersion}
          </span>
        </div>
      )}
      {serverVersion && serverVersion.gitSha !== "" && (
        <div className="sys-row system-kv-row">
          <span className="sys-key">Git SHA</span>
          <span className="sys-val">{serverVersion.gitSha}</span>
        </div>
      )}
    </>
  );
}
