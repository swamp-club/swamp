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

/**
 * moves the checkout's control plane into the shared one, once, by the shared
 * carry rule; created only where absent; token secrets move as a set only if
 * the store keeps their key, else they'd be unreadable
 */

import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import {
  isCarriedControlKey,
  TOKEN_SECRETS_KEY,
  TOKEN_SECRETS_PREFIX,
} from "../../domain/datastore/control_plane_carry.ts";
import { getSwampLogger } from "../logging/logger.ts";
import type { AtomicControlPlaneStore } from "./control_plane_signal_wait_store.ts";

const logger = getSwampLogger(["serve", "control-plane"]);

export const CHECKOUT_IMPORT_SENTINEL = "migration/imported-to-datastore";

export async function importCheckoutControlPlane(
  checkout: ControlPlaneStore,
  shared: AtomicControlPlaneStore,
): Promise<number> {
  if (await checkout.get(CHECKOUT_IMPORT_SENTINEL) !== null) return 0;
  let created = 0;
  const keys = await checkout.list("");
  created += await copyAbsent(
    checkout,
    shared,
    keys.filter((key) =>
      key !== CHECKOUT_IMPORT_SENTINEL && isCarriedControlKey(key) &&
      !key.startsWith(TOKEN_SECRETS_PREFIX)
    ),
  );
  const secrets = await checkout.list(TOKEN_SECRETS_PREFIX);
  const key = secrets.includes(TOKEN_SECRETS_KEY)
    ? await checkout.get(TOKEN_SECRETS_KEY)
    : null;
  if (key !== null) {
    // claim the key slot first, atomically: of two checkouts moving secrets at
    // once, only the one whose key the store holds moves its values; an equal
    // stored key moves them too
    const claimed = await shared.putIfAbsent(TOKEN_SECRETS_KEY, key);
    if (claimed) created++;
    const stored = claimed ? key : await shared.get(TOKEN_SECRETS_KEY);
    if (stored !== null && sameBytes(stored, key)) {
      created += await copyAbsent(
        checkout,
        shared,
        secrets.filter((name) => name !== TOKEN_SECRETS_KEY),
      );
    } else {
      logger
        .warn`The datastore's serve control plane already has another token secrets key, so this checkout's ${
        secrets.length - 1
      } token secret(s) were not moved: tokens minted by this checkout's serve before team mode must be minted again`;
    }
  }
  await checkout.put(
    CHECKOUT_IMPORT_SENTINEL,
    new TextEncoder().encode(new Date().toISOString()),
  );
  if (created > 0) {
    logger
      .info`Moved ${created} control-plane record(s) from this checkout into the datastore's serve control plane`;
  }
  return created;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

async function copyAbsent(
  from: ControlPlaneStore,
  to: AtomicControlPlaneStore,
  keys: readonly string[],
): Promise<number> {
  let created = 0;
  for (const key of keys) {
    const data = await from.get(key);
    if (data === null) continue;
    if (await to.putIfAbsent(key, data)) created++;
  }
  return created;
}
