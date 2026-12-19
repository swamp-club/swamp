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

import { z } from "zod";
import {
  formatUntrustedIssues,
  parseUntrusted,
} from "../../domain/untrusted_parse.ts";
import {
  Fingerprint,
  FingerprintWireSchema,
} from "../../domain/serve/fingerprint.ts";
import { InstanceId } from "../../domain/serve/instance_id.ts";
import { joinIdOf, joinTokenNameOf } from "../../domain/serve/join_token.ts";
import {
  MemberCredential,
  MemberCredentialError,
} from "../../domain/serve/member_credential.ts";
import { CHECK_IN_INTERVAL_SECONDS } from "../../domain/serve/serve_member.ts";
import {
  MAX_SHARES_PER_CHECK_IN,
  ShareDigest,
  ShareName,
} from "../../domain/serve/share_name.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import { processRuntimeSlot } from "../../infrastructure/runtime/process_runtime.ts";
import {
  checkIpBurst,
  failedAttemptKey,
  limitFailedAttempts,
} from "../rate_limiter.ts";
import { readBodyWithLimit } from "../webhook.ts";
import type { ForwardOptions } from "../leader_link.ts";
import type { FederationAudit } from "./federation_audit.ts";
import type { FederationHub, ShareRefusal } from "./federation_hub.ts";

const logger = getSwampLogger(["serve", "federation"]);

export const FEDERATION_JOIN_PATH = "/federation/v1/join";
export const FEDERATION_CHECK_IN_PATH = "/federation/v1/check-in";
/** followed by the share name, whose '@' and '/' may arrive percent-encoded */
export const FEDERATION_SHARES_PATH_PREFIX = "/federation/v1/shares/";
export const SHARE_INSTANCE_HEADER = "x-swamp-instance-id";
export const SHARE_DIGEST_HEADER = "x-swamp-share-digest";

/** span routes, passed to traceHttpRequests only on a serve that built a hub */
export const FEDERATION_HUB_ROUTES: ReadonlySet<string> = new Set([
  FEDERATION_JOIN_PATH,
  FEDERATION_CHECK_IN_PATH,
]);

export const FEDERATION_PROTOCOL_VERSION = 1;
export const MAX_FEDERATION_BODY_BYTES = 64 * 1024;
export const MAX_CAPABILITIES = 64;
const MAX_ISSUES_SHOWN = 3;

/** carried only by successful join and check-in replies */
export interface HubIdentity {
  readonly name: string;
  readonly swampVersion: string;
  readonly protocolVersion: typeof FEDERATION_PROTOCOL_VERSION;
}

export function hubIdentity(hub: Pick<FederationHub, "hubName">): HubIdentity {
  return {
    name: hub.hubName,
    swampVersion: VERSION,
    protocolVersion: FEDERATION_PROTOCOL_VERSION,
  };
}

export function isFederationHubPath(pathname: string): boolean {
  return FEDERATION_HUB_ROUTES.has(pathname);
}

export function isFederationSharePath(pathname: string): boolean {
  return pathname.startsWith(FEDERATION_SHARES_PATH_PREFIX);
}

export function shareNameFromPath(pathname: string): ShareName | undefined {
  let text: string;
  try {
    text = decodeURIComponent(
      pathname.slice(FEDERATION_SHARES_PATH_PREFIX.length),
    );
  } catch {
    return undefined;
  }
  return ShareName.problem(text) === undefined
    ? ShareName.parse(text)
    : undefined;
}

// one body for each kind, whatever the reason, so a reply never tells the reasons apart
const INVALID_JOIN_TOKEN = {
  error: "invalid_join_token",
  message: "The join token is not valid",
} as const;
const INVALID_CREDENTIAL = {
  error: "unauthorized",
  message: "The member credential is not valid",
} as const;

function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

function badRequest(message: string): Response {
  return json(400, { error: "invalid_request", message });
}

function tooLarge(maxBytes: number = MAX_FEDERATION_BODY_BYTES): Response {
  return json(413, {
    error: "payload_too_large",
    message: `The request body exceeds ${maxBytes} bytes`,
  });
}

function rateLimited(retryAfterSeconds: number): Response {
  return json(429, {
    error: "rate_limited",
    message: "Too many requests; retry later",
  }, { "retry-after": String(retryAfterSeconds) });
}

function methodNotAllowed(): Response {
  return json(405, {
    error: "method_not_allowed",
    message: "Only POST is accepted",
  }, { allow: "POST" });
}

function failed(error: unknown): Response {
  logger.warn("A federation request failed: {error}", {
    error: error instanceof Error ? error.message : String(error),
  });
  return json(500, {
    error: "internal_error",
    message: "The hub could not complete the request",
  });
}

// names the field path and the rule broken; an unknown key's name is caller text, so it is left out
function describeIssues(
  field: string,
  issues: readonly z.core.$ZodIssue[],
): string {
  return formatUntrustedIssues(
    issues.map((issue) => ({
      ...issue,
      path: [field, ...issue.path],
      message: issue.code === "unrecognized_keys"
        ? "unknown field"
        : issue.message,
    })),
    MAX_ISSUES_SHOWN,
  );
}

const CapabilitiesSchema = z.array(z.string()).max(MAX_CAPABILITIES);

type ParsedBody =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly response: Response };

async function readFederationBody(req: Request): Promise<ParsedBody> {
  const bytes = await readBodyWithLimit(req, MAX_FEDERATION_BODY_BYTES);
  if (bytes === null) {
    return { ok: false, response: tooLarge() };
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return {
      ok: false,
      response: badRequest("The request body is not valid JSON"),
    };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return {
      ok: false,
      response: badRequest("The request body must be a JSON object"),
    };
  }
  const record = body as Record<string, unknown>;
  if (record.protocolVersion !== FEDERATION_PROTOCOL_VERSION) {
    return {
      ok: false,
      response: badRequest(
        `protocolVersion is not supported; this hub supports protocolVersion ${FEDERATION_PROTOCOL_VERSION}`,
      ),
    };
  }
  // unknown capability strings are ignored, so a later slice adds verbs without a protocol bump
  if (record.capabilities !== undefined) {
    const capabilities = parseUntrusted(
      CapabilitiesSchema,
      record.capabilities,
    );
    if (!capabilities.success) {
      return {
        ok: false,
        response: badRequest(
          describeIssues("capabilities", capabilities.error.issues),
        ),
      };
    }
  }
  return { ok: true, body: record };
}

function fingerprintOf(
  body: Record<string, unknown>,
): { ok: true; fingerprint: Fingerprint } | { ok: false; response: Response } {
  const parsed = parseUntrusted(FingerprintWireSchema, body.fingerprint);
  if (!parsed.success) {
    return {
      ok: false,
      response: badRequest(describeIssues("fingerprint", parsed.error.issues)),
    };
  }
  return { ok: true, fingerprint: Fingerprint.fromWire(parsed.data) };
}

// share refusals, by the reason the audit trail names
const SHARE_REFUSALS = {
  unauthorized: [401, INVALID_CREDENTIAL],
  unknown_instance: [403, {
    error: "unknown_instance",
    message:
      "This instance has not checked in under this member's credential; check in first",
  }],
  share_not_accepted: [404, {
    error: "share_not_accepted",
    message:
      "This hub accepts no share by that name; an extension installed on the hub must declare it",
  }],
  digest_mismatch: [400, {
    error: "digest_mismatch",
    message: "The body's SHA-256 does not match the digest header",
  }],
  invalid_document: [400, {
    error: "invalid_document",
    message: "The share document is not valid JSON",
  }],
} as const;

type ShareRefusalCode = keyof typeof SHARE_REFUSALS;

const REFUSAL_OF: Record<ShareRefusal, ShareRefusalCode> = {
  "unauthorized": "unauthorized",
  "unknown-instance": "unknown_instance",
  "not-accepted": "share_not_accepted",
};

export interface FederationRouteDeps {
  readonly hub: FederationHub;
  readonly clientAddress: string;
  readonly audit?: FederationAudit;
}

/** null for any other path; the hub answers only POST */
export async function handleFederationRequest(
  req: Request,
  deps: FederationRouteDeps,
): Promise<Response | null> {
  const pathname = new URL(req.url).pathname;
  const shareUpload = isFederationSharePath(pathname);
  if (shareUpload ? !deps.hub.sharesEnabled : !isFederationHubPath(pathname)) {
    return null;
  }
  if (shareUpload) return await handleShareUpload(req, deps, pathname);
  if (req.method !== "POST") return methodNotAllowed();
  return pathname === FEDERATION_JOIN_PATH
    ? await handleJoin(req, deps)
    : await handleCheckIn(req, deps);
}

async function handleJoin(
  req: Request,
  deps: FederationRouteDeps,
): Promise<Response> {
  const address = deps.clientAddress;
  // join only: many instances behind one NAT check in from one address
  const burst = checkIpBurst(address);
  if (!burst.allowed) {
    deps.audit?.joinRefused(address, "rate_limited");
    return rateLimited(burst.retryAfterSeconds);
  }
  const read = await readFederationBody(req);
  if (!read.ok) return read.response;
  const fingerprint = fingerprintOf(read.body);
  if (!fingerprint.ok) return fingerprint.response;
  if (typeof read.body.joinToken !== "string") {
    return badRequest("joinToken: expected a string");
  }
  const joinId = joinIdOf(read.body.joinId);
  if (joinId === undefined) {
    return badRequest("joinId: expected a lower-case UUID");
  }
  const presented = read.body.joinToken;
  const claimedName = joinTokenNameOf(presented)?.value;
  let guarded;
  try {
    guarded = await limitFailedAttempts(
      failedAttemptKey(null, address, "federation-join"),
      async () => {
        const outcome = await deps.hub.join(
          presented,
          joinId,
          fingerprint.fingerprint,
        );
        return { ok: outcome.kind !== "invalid-token", outcome };
      },
    );
  } catch (error) {
    return failed(error);
  }
  if (guarded.limited) {
    deps.audit?.joinRefused(address, "rate_limited", claimedName);
    return rateLimited(guarded.retryAfterSeconds);
  }
  const outcome = guarded.result.outcome;
  switch (outcome.kind) {
    case "invalid-token":
      deps.audit?.joinRefused(address, "invalid_token", claimedName);
      return json(401, INVALID_JOIN_TOKEN);
    case "name-taken":
      deps.audit?.joinRefused(address, "name_taken", outcome.memberName);
      return json(409, {
        error: "name_taken",
        message:
          `A live member is already named '${outcome.memberName}'; remove it before another joins under this name`,
      });
    case "joined":
      if (outcome.replayed) {
        deps.audit?.joinReplayed(address, outcome.memberName);
      } else {
        deps.audit?.joined(address, outcome.memberName);
      }
      return json(200, {
        memberId: outcome.memberId,
        memberName: outcome.memberName,
        credential: outcome.credential,
        hub: hubIdentity(deps.hub),
        checkInIntervalSeconds: CHECK_IN_INTERVAL_SECONDS,
      });
  }
}

// a share name is caller text, so a refusal names the rule and never the entry
function sharesOf(
  value: unknown,
):
  | { ok: true; shares: ReadonlyMap<string, ShareDigest> }
  | { ok: false; response: Response } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {
      ok: false,
      response: badRequest(
        "shares: expected an object of share names to digests",
      ),
    };
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_SHARES_PER_CHECK_IN) {
    return {
      ok: false,
      response: badRequest(`shares: at most ${MAX_SHARES_PER_CHECK_IN} shares`),
    };
  }
  const shares = new Map<string, ShareDigest>();
  for (const [name, digest] of entries) {
    if (ShareName.problem(name) !== undefined || !ShareDigest.isValid(digest)) {
      return {
        ok: false,
        response: badRequest(
          "shares: each key must be a share name, <extension>/<share>, and each value a 64-character lower-case hex digest",
        ),
      };
    }
    shares.set(name, ShareDigest.parse(digest));
  }
  return { ok: true, shares };
}

function bearerOf(req: Request): string | undefined {
  const header = req.headers.get("authorization");
  if (header === null) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

async function handleCheckIn(
  req: Request,
  deps: FederationRouteDeps,
): Promise<Response> {
  const address = deps.clientAddress;
  const read = await readFederationBody(req);
  if (!read.ok) return read.response;
  const fingerprint = fingerprintOf(read.body);
  if (!fingerprint.ok) return fingerprint.response;
  if (!InstanceId.isValid(read.body.instanceId)) {
    return badRequest("instanceId: expected a UUID");
  }
  const instanceId = InstanceId.create(read.body.instanceId);
  let shares: ReadonlyMap<string, ShareDigest> | undefined;
  if (deps.hub.sharesEnabled && read.body.shares !== undefined) {
    const parsed = sharesOf(read.body.shares);
    if (!parsed.ok) return parsed.response;
    shares = parsed.shares;
  }

  let credential: MemberCredential;
  try {
    credential = MemberCredential.parse(bearerOf(req));
  } catch (error) {
    if (!(error instanceof MemberCredentialError)) return failed(error);
    // an unparseable credential names no member, so only the address is counted
    const guarded = await limitFailedAttempts(
      failedAttemptKey(null, address, "federation-check-in"),
      () => Promise.resolve({ ok: false }),
    );
    if (guarded.limited) {
      deps.audit?.checkInRefused(address, "rate_limited");
      return rateLimited(guarded.retryAfterSeconds);
    }
    deps.audit?.checkInRefused(address, "unauthorized");
    return json(401, INVALID_CREDENTIAL);
  }

  let guarded;
  try {
    guarded = await limitFailedAttempts(
      failedAttemptKey(
        null,
        address,
        `federation-check-in:${credential.memberId}`,
      ),
      async () => {
        const outcome = await deps.hub.checkIn(
          credential,
          instanceId,
          fingerprint.fingerprint,
          shares,
        );
        return { ok: outcome.kind !== "unauthorized", outcome };
      },
    );
  } catch (error) {
    return failed(error);
  }
  if (guarded.limited) {
    deps.audit?.checkInRefused(address, "rate_limited");
    return rateLimited(guarded.retryAfterSeconds);
  }
  const outcome = guarded.result.outcome;
  switch (outcome.kind) {
    case "unauthorized":
      deps.audit?.checkInRefused(address, "unauthorized");
      return json(401, INVALID_CREDENTIAL);
    case "instance-limit":
      deps.audit?.checkInRefused(address, "instance_limit");
      return json(409, {
        error: "instance_limit",
        message:
          "This member already has the most live instances a hub records; an instance is dropped once it stops checking in",
      });
    case "checked-in":
      return json(200, {
        hub: hubIdentity(deps.hub),
        checkInIntervalSeconds: CHECK_IN_INTERVAL_SECONDS,
        jobs: [],
        ...(outcome.wantShares.length > 0
          ? { wantShares: outcome.wantShares }
          : {}),
      });
  }
}

/** how many bodies one member can have buffering at once on one node */
export const MAX_SHARE_UPLOADS_PER_MEMBER = 4;
const SHARE_SLOT_RETRY_SECONDS = 1;

const shareUploadSlots = processRuntimeSlot(() => new Map<string, number>());

interface ShareUpload {
  readonly credential: MemberCredential;
  readonly instanceId: InstanceId;
  readonly share: ShareName;
  readonly digest: ShareDigest;
}

/** a neutral reply neither counts against the member nor clears its failures */
interface ShareReply {
  readonly ok: boolean;
  readonly neutral?: boolean;
  readonly response: Response;
}

interface ShareCaller {
  readonly address: string;
  readonly audit?: FederationAudit;
}

function shareRefusal(
  caller: ShareCaller,
  share: ShareName,
  reason: ShareRefusalCode,
): ShareReply {
  caller.audit?.shareRefused(caller.address, reason, share.value);
  const [status, body] = SHARE_REFUSALS[reason];
  return { ok: false, response: json(status, body) };
}

function shareTooLarge(
  caller: ShareCaller,
  share: ShareName,
  maxBytes: number,
): ShareReply {
  caller.audit?.shareRefused(caller.address, "too_large", share.value);
  return { ok: false, response: tooLarge(maxBytes) };
}

// taken before any read and released however the read ends, so memory is bounded per member
async function withShareUploadSlot(
  caller: ShareCaller,
  upload: ShareUpload,
  read: () => Promise<ShareReply>,
): Promise<ShareReply> {
  const slots = shareUploadSlots();
  const memberId = upload.credential.memberId;
  const held = slots.get(memberId) ?? 0;
  if (held >= MAX_SHARE_UPLOADS_PER_MEMBER) {
    caller.audit?.shareRefused(
      caller.address,
      "rate_limited",
      upload.share.value,
    );
    return {
      ok: false,
      neutral: true,
      response: rateLimited(SHARE_SLOT_RETRY_SECONDS),
    };
  }
  slots.set(memberId, held + 1);
  try {
    return await read();
  } finally {
    const left = (slots.get(memberId) ?? 1) - 1;
    if (left > 0) slots.set(memberId, left);
    else slots.delete(memberId);
  }
}

// shared by leader and follower, so each refusal before the body is the same on every node
async function shareUploadPrelude(
  req: Request,
  caller: ShareCaller,
  pathname: string,
  proceed: (upload: ShareUpload) => Promise<ShareReply>,
): Promise<Response> {
  if (req.method !== "POST") return methodNotAllowed();
  const address = caller.address;
  const share = shareNameFromPath(pathname);
  if (share === undefined) {
    return badRequest("The path does not name a share, <extension>/<share>");
  }
  const instanceText = req.headers.get(SHARE_INSTANCE_HEADER);
  if (!InstanceId.isValid(instanceText)) {
    return badRequest(`${SHARE_INSTANCE_HEADER}: expected a UUID`);
  }
  const instanceId = InstanceId.create(instanceText);
  const digestText = req.headers.get(SHARE_DIGEST_HEADER);
  if (!ShareDigest.isValid(digestText)) {
    return badRequest(
      `${SHARE_DIGEST_HEADER}: expected 64 lower-case hex characters`,
    );
  }
  const digest = ShareDigest.parse(digestText);

  let credential: MemberCredential;
  try {
    credential = MemberCredential.parse(bearerOf(req));
  } catch (error) {
    if (!(error instanceof MemberCredentialError)) return failed(error);
    const guarded = await limitFailedAttempts(
      failedAttemptKey(null, address, "federation-share"),
      () => Promise.resolve({ ok: false }),
    );
    if (guarded.limited) {
      caller.audit?.shareRefused(address, "rate_limited", share.value);
      return rateLimited(guarded.retryAfterSeconds);
    }
    caller.audit?.shareRefused(address, "unauthorized", share.value);
    return json(401, INVALID_CREDENTIAL);
  }

  let guarded;
  try {
    guarded = await limitFailedAttempts(
      failedAttemptKey(
        null,
        address,
        `federation-share:${credential.memberId}`,
      ),
      () => proceed({ credential, instanceId, share, digest }),
    );
  } catch (error) {
    return failed(error);
  }
  if (guarded.limited) {
    caller.audit?.shareRefused(address, "rate_limited", share.value);
    return rateLimited(guarded.retryAfterSeconds);
  }
  return guarded.result.response;
}

async function handleShareUpload(
  req: Request,
  deps: FederationRouteDeps,
  pathname: string,
): Promise<Response> {
  const caller: ShareCaller = {
    address: deps.clientAddress,
    ...(deps.audit !== undefined ? { audit: deps.audit } : {}),
  };
  return await shareUploadPrelude(req, caller, pathname, async (upload) => {
    const { credential, instanceId, share, digest } = upload;
    const authorized = await deps.hub.authorizeShare(
      credential,
      instanceId,
      share,
    );
    if (authorized.kind !== "authorized") {
      return shareRefusal(caller, share, REFUSAL_OF[authorized.kind]);
    }
    return await withShareUploadSlot(caller, upload, async () => {
      const bytes = await readBodyWithLimit(req, authorized.maxBytes);
      if (bytes === null) {
        return shareTooLarge(caller, share, authorized.maxBytes);
      }
      if (!(await ShareDigest.of(bytes)).equals(digest)) {
        return shareRefusal(caller, share, "digest_mismatch");
      }
      let document: unknown;
      try {
        document = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
      } catch {
        return shareRefusal(caller, share, "invalid_document");
      }
      const outcome = await deps.hub.storeShare(
        credential,
        instanceId,
        share,
        digest,
        document,
      );
      if (outcome.kind !== "stored") {
        return shareRefusal(caller, share, REFUSAL_OF[outcome.kind]);
      }
      caller.audit?.shareStored(
        caller.address,
        outcome.memberName,
        share.value,
        instanceId.value,
        outcome.changed,
      );
      return {
        ok: true,
        response: json(200, { stored: true, changed: outcome.changed }),
      };
    });
  });
}

export interface FederationLeaderForward {
  isFollowing(): boolean;
  forward(req: Request, options: ForwardOptions): Promise<Response>;
}

// the leader's refusals that say the caller is wrong; a neutral reply leaves the count as it is, any other clears it
const COUNTED_LEADER_REFUSALS: ReadonlySet<number> = new Set([
  400,
  401,
  403,
  413,
]);

// the leader re-checks everything; a share this node does not accept keeps the check-in cap
async function forwardShareUpload(
  req: Request,
  hub: FederationHub,
  leader: FederationLeaderForward,
  caller: ShareCaller,
  pathname: string,
): Promise<Response> {
  return await shareUploadPrelude(req, caller, pathname, async (upload) => {
    if (!await hub.verifyCredential(upload.credential)) {
      return shareRefusal(caller, upload.share, "unauthorized");
    }
    return await withShareUploadSlot(caller, upload, async () => {
      const cap = await hub.acceptedShareCap(upload.share) ??
        MAX_FEDERATION_BODY_BYTES;
      const body = await readBodyWithLimit(req, cap);
      if (body === null) return shareTooLarge(caller, upload.share, cap);
      const response = await leader.forward(req, {
        body,
        clientIp: caller.address,
        nameLeader: true,
      });
      return {
        ok: !COUNTED_LEADER_REFUSALS.has(response.status),
        // a 404 is share_not_accepted or an older leader's unknown path, neither the member's fault
        neutral: response.status === 404 || response.status === 429 ||
          response.status >= 500,
        response,
      };
    });
  });
}

export interface FederationServeDeps {
  /** undefined unless this serve is a hub */
  readonly hub: FederationHub | undefined;
  readonly clientAddress: () => string;
  readonly audit?: FederationAudit;
  /** a team follower's route to its leader, which applies every federation write */
  readonly leader?: FederationLeaderForward;
}

/**
 * serve's entry: null without a hub or off the federation paths, so serve's
 * other routes answer
 */
export async function routeFederationRequest(
  req: Request,
  deps: FederationServeDeps,
): Promise<Response | null> {
  const hub = deps.hub;
  if (hub === undefined) return null;
  const pathname = new URL(req.url).pathname;
  const shareUpload = isFederationSharePath(pathname);
  if (shareUpload ? !hub.sharesEnabled : !isFederationHubPath(pathname)) {
    return null;
  }
  if (deps.leader !== undefined && deps.leader.isFollowing()) {
    if (shareUpload) {
      return await forwardShareUpload(req, hub, deps.leader, {
        address: deps.clientAddress(),
        ...(deps.audit !== undefined ? { audit: deps.audit } : {}),
      }, pathname);
    }
    const body = await readBodyWithLimit(req, MAX_FEDERATION_BODY_BYTES);
    if (body === null) {
      return tooLarge();
    }
    // the caller is not authenticated here, so a refusal names no leader
    return await deps.leader.forward(req, {
      body,
      clientIp: deps.clientAddress(),
      nameLeader: false,
    });
  }
  return await handleFederationRequest(req, {
    hub,
    clientAddress: deps.clientAddress(),
    ...(deps.audit !== undefined ? { audit: deps.audit } : {}),
  });
}
