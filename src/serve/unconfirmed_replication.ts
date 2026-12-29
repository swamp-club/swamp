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

import { V3ReplicationError } from "../domain/datastore_v3/litestream_replication.ts";

export function isUnconfirmedReplication(error: unknown): boolean {
  return error instanceof V3ReplicationError;
}

/**
 * why serve's own committed write is not confirmed yet, without the CLI's
 * advice: serve's next sync ships it, and no other checkout writes before it
 */
export function unconfirmedReplicationDetail(error: unknown): string {
  if (error instanceof V3ReplicationError) return error.detail;
  return error instanceof Error ? error.message : String(error);
}
