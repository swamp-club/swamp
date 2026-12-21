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

import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";

export const WEBHOOK_DELIVERY_CLAIMS_PREFIX = "webhook-deliveries/";

/** how long a route with reject-repeats remembers a delivery it accepted */
export const WEBHOOK_DELIVERY_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

interface WebhookDeliveryClaim {
  runId: string;
  acceptedAt: string;
}

export type WebhookDeliveryClaimResult =
  | { readonly kind: "claimed"; readonly key: string }
  | { readonly kind: "duplicate"; readonly runId?: string };

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes as Uint8Array<ArrayBuffer>,
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** the signed body is the delivery: a replay must repeat it byte for byte */
export async function webhookDeliveryClaimKey(
  route: string,
  body: Uint8Array,
): Promise<string> {
  const routeHash = await sha256Hex(new TextEncoder().encode(route));
  return `${WEBHOOK_DELIVERY_CLAIMS_PREFIX}${routeHash}/${await sha256Hex(
    body,
  )}`;
}

interface LiveClaim {
  readonly runId?: string;
}

/**
 * a claim past the window, or one that cannot be read, is no claim: refusing
 * on it would depend on the reaper having run
 */
async function readLiveClaim(
  store: Pick<ControlPlaneStore, "get">,
  key: string,
  now: Date,
): Promise<LiveClaim | undefined> {
  const data = await store.get(key);
  if (data === null) return undefined;
  let parsed: Partial<WebhookDeliveryClaim>;
  try {
    parsed = JSON.parse(new TextDecoder().decode(data));
  } catch {
    return undefined;
  }
  const acceptedAt = Date.parse(parsed?.acceptedAt ?? "");
  if (
    Number.isNaN(acceptedAt) ||
    acceptedAt < now.getTime() - WEBHOOK_DELIVERY_CLAIM_TTL_MS
  ) {
    return undefined;
  }
  return typeof parsed.runId === "string" ? { runId: parsed.runId } : {};
}

export async function findWebhookDelivery(
  store: Pick<ControlPlaneStore, "get">,
  route: string,
  body: Uint8Array,
  now: Date = new Date(),
): Promise<LiveClaim | undefined> {
  return await readLiveClaim(
    store,
    await webhookDeliveryClaimKey(route, body),
    now,
  );
}

/**
 * a store without putIfAbsent reads then writes, so two identical deliveries
 * racing there can both be claimed
 */
export async function claimWebhookDelivery(
  store: Pick<ControlPlaneStore, "putIfAbsent" | "get" | "put" | "delete">,
  route: string,
  body: Uint8Array,
  runId: string,
  now: Date = new Date(),
): Promise<WebhookDeliveryClaimResult> {
  const key = await webhookDeliveryClaimKey(route, body);
  const claim: WebhookDeliveryClaim = {
    runId,
    acceptedAt: now.toISOString(),
  };
  const data = new TextEncoder().encode(JSON.stringify(claim));
  if (store.putIfAbsent) {
    if (await store.putIfAbsent(key, data)) return { kind: "claimed", key };
    const live = await readLiveClaim(store, key, now);
    if (live !== undefined) return { kind: "duplicate", runId: live.runId };
    // an expired claim the reaper has not removed yet gives way once
    await store.delete(key);
    if (await store.putIfAbsent(key, data)) return { kind: "claimed", key };
    return {
      kind: "duplicate",
      runId: (await readLiveClaim(store, key, now))?.runId,
    };
  }
  const existing = await readLiveClaim(store, key, now);
  if (existing !== undefined) {
    return { kind: "duplicate", runId: existing.runId };
  }
  await store.put(key, data);
  return { kind: "claimed", key };
}

export async function releaseWebhookDelivery(
  store: Pick<ControlPlaneStore, "delete">,
  key: string,
): Promise<void> {
  await store.delete(key);
}

export async function reapWebhookDeliveryClaims(
  store: Pick<ControlPlaneStore, "list" | "get" | "delete">,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = now.getTime() - WEBHOOK_DELIVERY_CLAIM_TTL_MS;
  let reaped = 0;
  for (const key of await store.list(WEBHOOK_DELIVERY_CLAIMS_PREFIX)) {
    const data = await store.get(key).catch(() => null);
    if (data === null) continue;
    let acceptedAt = Number.NaN;
    try {
      acceptedAt = Date.parse(
        JSON.parse(new TextDecoder().decode(data))?.acceptedAt,
      );
    } catch {
      // unreadable: reaped below
    }
    if (Number.isNaN(acceptedAt) || acceptedAt < cutoff) {
      // one failed delete leaves its claim for the next pass, not the rest
      if (await store.delete(key).then(() => true, () => false)) reaped++;
    }
  }
  return reaped;
}
