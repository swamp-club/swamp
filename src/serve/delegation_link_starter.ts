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

import type { Ceiling } from "../domain/access/ceiling.ts";
import {
  canonicalExternalKey,
  startDelegation,
} from "../domain/access/delegation.ts";
import { issueDelegatedSecret } from "../domain/access/delegated_token.ts";
import type {
  DelegationOAuth,
  DelegationRecord,
  ExternalIdentity,
} from "../domain/models/access/delegation_model.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import { DELEGATION_RELINK_CAPABILITY } from "./delegation_capability_check.ts";
import { endLocally } from "./delegation_link_service.ts";
import type {
  DelegationRouteCode,
  DelegationRouteDeps,
} from "./delegation_routes.ts";
import { RETURN_TO_FEATURE, ServeLinkError } from "./serve_link_client.ts";

const logger = getSwampLogger(["serve", "delegation-routes"]);

export const COLLECTIVE_CLIENT_MESSAGE =
  "This serve's swamp-club client isn't owned by a collective, so it can't link people. Set serve up with a collective API key, as in Deploy with Headless OAuth.";

export interface LinkStartFailure {
  readonly status: number;
  // the return-to refusal reaches only MCP sign-in, never the credential routes
  readonly code: DelegationRouteCode | "links_require_return_to";
  readonly message: string;
}

export interface LinkStartInput {
  readonly integration: { id: string; requireEmailMatch: boolean };
  readonly external: ExternalIdentity;
  readonly ceiling: Ceiling;
  readonly sourceIp: string;
  /** links waiting for consent this kind of link may have per integration */
  readonly pendingCap: number;
  /** set for an MCP client's sign-in, whose pending links are counted apart */
  readonly oauth?: DelegationOAuth;
  /** chosen by a caller that binds a secret to the delegation before it exists */
  readonly id?: string;
  /** an MCP sign-in's callback, needing swamp-club's return-to feature */
  readonly returnTo?: string;
}

export type LinkStartResult =
  | {
    readonly ok: true;
    readonly record: DelegationRecord;
    readonly redeemSecret: string;
    readonly consentUrl: string;
    readonly expiresIn: number;
  }
  | { readonly ok: false; readonly failure: LinkStartFailure };

type StarterDeps = Pick<
  DelegationRouteDeps,
  | "integrations"
  | "directory"
  | "store"
  | "client"
  | "capability"
  | "audit"
  | "now"
>;

function refuse(
  status: number,
  code: LinkStartFailure["code"],
  message: string,
): LinkStartResult {
  return { ok: false, failure: { status, code, message } };
}

/**
 * the one path from an app's request to a pending link, for the credential
 * route and an MCP client's authorize alike, so both refuse the same way
 */
export async function startDelegationLink(
  input: LinkStartInput,
  deps: StarterDeps,
): Promise<LinkStartResult> {
  const { integration, external, ceiling } = input;
  const live = deps.integrations.standingOf(integration.id);
  if (live.kind !== "active" || !ceiling.isWithin(live.ceiling)) {
    return refuse(
      400,
      "ceiling_too_wide",
      "The requested ceiling must be within the integration's ceiling",
    );
  }
  const team = await deps.capability(DELEGATION_RELINK_CAPABILITY).catch(() =>
    null
  );
  if (team === null) {
    return refuse(
      503,
      "team_unknown",
      "This serve could not read which nodes are live; retry shortly",
    );
  }
  if (!team.ok) {
    return refuse(
      409,
      "team_not_ready",
      `Every serve node must be upgraded before links are made; not yet: ${
        team.instances.join(", ")
      }`,
    );
  }
  const isOAuth = input.oauth !== undefined;
  const all = deps.directory.all();
  const pending = all.filter((r) =>
    r.integrationId === integration.id &&
    (r.oauth !== undefined) === isOAuth &&
    (r.phase === "awaiting_consent" || r.phase === "reporting")
  );
  if (pending.length >= input.pendingCap) {
    return refuse(
      429,
      "too_many_pending",
      "Too many links are waiting for consent for this integration",
    );
  }
  const client = deps.client();
  if (client === undefined) {
    return refuse(
      503,
      "links_unavailable",
      "This serve links people only in oauth mode with its swamp-club client",
    );
  }
  const name = deps.integrations.credentialOf(integration.id)?.name ??
    integration.id;
  const ceilingDigest = await ceiling.digest();
  let started;
  try {
    const offered = await client.capabilities();
    if (
      input.returnTo !== undefined &&
      !(offered.features ?? []).includes(RETURN_TO_FEATURE)
    ) {
      return refuse(
        409,
        "links_require_return_to",
        "swamp-club doesn't support MCP sign-in yet: it can't send the approver back to this serve",
      );
    }
    started = await client.start({
      integration: { id: integration.id, name },
      external: {
        platform: external.platform,
        team_id: external.teamId,
        user_id: external.userId,
        display: external.display,
        workspace: external.workspace,
        ...(external.email !== undefined ? { email: external.email } : {}),
      },
      requireEmailMatch: integration.requireEmailMatch,
      ceiling: ceiling.toDocument(),
      ceilingDigest,
      ...(input.returnTo !== undefined ? { returnTo: input.returnTo } : {}),
    });
  } catch (error) {
    if (error instanceof ServeLinkError) {
      return { ok: false, failure: clubFailure(error) };
    }
    throw error;
  }
  const now = deps.now?.() ?? Date.now();
  const id = input.id ?? crypto.randomUUID();
  const redeem = await issueDelegatedSecret("redeem", id);
  const startedRecord = startDelegation({
    id,
    integrationId: integration.id,
    external,
    ceiling,
    ceilingDigest,
    redeemHash: redeem.hash,
    requestId: started.requestId,
    digest: started.digest,
    consentExpiresAt: new Date(now + started.expiresIn * 1000).toISOString(),
    pollIntervalSeconds: Math.max(
      1,
      Math.min(3600, Math.round(started.interval)),
    ),
  }, now);
  const record: DelegationRecord = input.oauth !== undefined
    ? { ...startedRecord, oauth: input.oauth }
    : startedRecord;
  await deps.store.create(record);
  // a second start for the same person replaces the first, whose consent URL
  // may be lost; if swamp-club approves the old one anyway, nothing issues
  const key = canonicalExternalKey(integration.id, record.external);
  for (const old of pending) {
    if (canonicalExternalKey(old.integrationId, old.external) !== key) continue;
    await endLocally(deps.store, old.id, "replaced", now, deps.audit);
  }
  deps.audit?.({
    action: "link_started",
    record,
    outcome: "started",
    detail: `from=${input.sourceIp}`,
  });
  return {
    ok: true,
    record,
    redeemSecret: redeem.value,
    consentUrl: started.consentUrl,
    expiresIn: started.expiresIn,
  };
}

export function clubFailure(error: ServeLinkError): LinkStartFailure {
  if (error.kind === "unauthorized" && error.code === "client_not_collective") {
    logger.warn(
      "Link start refused: swamp-club says this serve's OAuth client isn't owned by a collective; linking people needs a serve set up with a collective API key",
    );
    return {
      status: 409,
      code: "links_require_collective_client",
      message: COLLECTIVE_CLIENT_MESSAGE,
    };
  }
  switch (error.kind) {
    case "not_enabled":
      return {
        status: 409,
        code: "links_not_enabled",
        message: "swamp-club does not offer links to this serve's collective",
      };
    case "requires_plan":
      return {
        status: 409,
        code: "links_require_plan",
        message: error.message,
      };
    case "no_instance":
      return {
        status: 409,
        code: "no_instance",
        message: "swamp-club has no registered instance for this serve",
      };
    case "refused":
      return {
        status: 400,
        code: "club_refused",
        message: `swamp-club refused the link (${error.code ?? "invalid"})`,
      };
    case "rate_limited":
      return {
        status: 503,
        code: "club_busy",
        message: "swamp-club is rate limiting this serve; retry shortly",
      };
    default:
      return {
        status: 502,
        code: "club_unavailable",
        message: "swamp-club could not be reached or refused this serve",
      };
  }
}
