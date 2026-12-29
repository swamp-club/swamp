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

import { DATASTORE_FORMAT_MARKER_KEY } from "./datastore_format.ts";

/**
 * a serve's control plane moves whole to a new home: a copy reads as a crashed
 * serve's state, which recovery already handles. active-runs/ is the exception:
 * records of a serve with no heartbeat are never cleaned and misroute an attach
 */
export const CONTROL_PLANE_NOT_CARRIED_PREFIXES: readonly string[] = [
  "active-runs/",
  // a v3 datastore's own records, beside a checkout's plane when the datastore
  // is .swamp; no v2 serve writes them
  "writer/",
  "writer-queue/",
  "writer.checkout.json",
  "lineage/",
  "ns/",
  "leases/",
  "command-lease-ttls/",
  "leader/",
  "quarantine/",
  "quarantine-accepted/",
  "quarantine-discarded/",
  "quarantine-content/",
  // a bridged v3 replica's identity and file records: the replica stays with
  // the datastore whose storage() holds its bytes
  "replica/",
  // whose turn it was to restart, which means nothing to another home
  "restart-turns/",
];

/** written by serve's import into the checkout it moved; the checkout's own */
export const CHECKOUT_IMPORT_SENTINEL = "migration/imported-to-datastore";

export const TOKEN_SECRETS_PREFIX = "token-secrets/";
/** moves before its values, which are unreadable beside another key */
export const TOKEN_SECRETS_KEY = "token-secrets/encryption-key";

/** the target keeps its own format marker; a .tmp is a write in progress */
export function isCarriedControlKey(key: string): boolean {
  return !key.endsWith(".tmp") && key !== DATASTORE_FORMAT_MARKER_KEY &&
    key !== CHECKOUT_IMPORT_SENTINEL &&
    !CONTROL_PLANE_NOT_CARRIED_PREFIXES.some((p) => key.startsWith(p));
}
