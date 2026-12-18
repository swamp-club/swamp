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

import { assert, assertEquals } from "@std/assert";
import type { AuditEmitter } from "../../domain/serve_audit/audit_emitter.ts";
import type { AuditEvent } from "../../domain/serve_audit/audit_event.ts";
import { sampleFingerprintProps } from "../../domain/serve/federation_test_helpers.ts";
import { ShareDigest } from "../../domain/serve/share_name.ts";
import type { ForwardOptions } from "../leader_link.ts";
import { resetRateLimitState } from "../rate_limiter.ts";
import { FederationAudit } from "./federation_audit.ts";
import {
  createTestHub,
  createTestShareHub,
  TEST_SHARE,
  TEST_SHARE_MAX_BYTES,
  type TestHub,
} from "./federation_hub_test_helpers.ts";
import {
  FEDERATION_CHECK_IN_PATH,
  FEDERATION_JOIN_PATH,
  FEDERATION_SHARES_PATH_PREFIX,
  handleFederationRequest,
  MAX_FEDERATION_BODY_BYTES,
  routeFederationRequest,
  SHARE_DIGEST_HEADER,
  SHARE_INSTANCE_HEADER,
  shareNameFromPath,
} from "./hub_routes.ts";

const encoder = new TextEncoder();

function address(): string {
  const n = () => Math.floor(Math.random() * 250) + 1;
  return `10.${n()}.${n()}.${n()}`;
}

function capture(): { events: AuditEvent[]; audit: FederationAudit } {
  const events: AuditEvent[] = [];
  const emitter = {
    emit: (event: AuditEvent) => events.push(event),
  } as unknown as AuditEmitter;
  return {
    events,
    audit: new FederationAudit({ auditEmitter: () => emitter }),
  };
}

async function call(
  t: TestHub,
  req: Request,
  clientAddress: string,
  audit?: FederationAudit,
): Promise<Response> {
  const response = await handleFederationRequest(req, {
    hub: t.hub,
    clientAddress,
    ...(audit !== undefined ? { audit } : {}),
  });
  assert(response !== null);
  return response;
}

function post(
  path: string,
  body: BodyInit,
  headers: Record<string, string> = {},
): Request {
  return new Request(`http://hub.test${path}`, {
    method: "POST",
    headers,
    body,
  });
}

/** a member joined, with one instance checked in */
async function joinedInstance(t: TestHub, ip: string, name = "edge-1") {
  const { plaintext } = await t.hub.createToken(name);
  const joined = await call(
    t,
    post(
      FEDERATION_JOIN_PATH,
      JSON.stringify({
        protocolVersion: 1,
        fingerprint: sampleFingerprintProps(),
        joinToken: plaintext,
        joinId: crypto.randomUUID(),
      }),
    ),
    ip,
  );
  assertEquals(joined.status, 200);
  const { credential } = await joined.json() as { credential: string };
  const instanceId = crypto.randomUUID();
  const checked = await call(
    t,
    post(
      FEDERATION_CHECK_IN_PATH,
      JSON.stringify({
        protocolVersion: 1,
        fingerprint: sampleFingerprintProps(),
        instanceId,
      }),
      { authorization: `Bearer ${credential}` },
    ),
    ip,
  );
  assertEquals(checked.status, 200);
  await checked.body?.cancel();
  return { credential, instanceId };
}

async function upload(
  options: {
    credential: string;
    instanceId: string;
    document?: string;
    digest?: string;
    share?: string;
  },
): Promise<Request> {
  const bytes = encoder.encode(options.document ?? '{"components":[]}');
  const digest = options.digest ?? (await ShareDigest.of(bytes)).value;
  return post(
    `${FEDERATION_SHARES_PATH_PREFIX}${
      encodeURIComponent(options.share ?? TEST_SHARE)
    }`,
    bytes,
    {
      authorization: `Bearer ${options.credential}`,
      [SHARE_INSTANCE_HEADER]: options.instanceId,
      [SHARE_DIGEST_HEADER]: digest,
      "content-type": "application/json",
    },
  );
}

Deno.test("shareNameFromPath: reads the share name raw or percent-encoded, and refuses anything else", () => {
  for (
    const path of [
      `${FEDERATION_SHARES_PATH_PREFIX}@swamp/instance-sbom/sbom`,
      `${FEDERATION_SHARES_PATH_PREFIX}%40swamp%2Finstance-sbom%2Fsbom`,
    ]
  ) {
    assertEquals(shareNameFromPath(path)?.value, TEST_SHARE);
  }
  for (
    const rest of ["", "sbom", "%E0%A4%A", "@swamp/x/SBOM", "@swamp/x/a%0A"]
  ) {
    assertEquals(
      shareNameFromPath(`${FEDERATION_SHARES_PATH_PREFIX}${rest}`),
      undefined,
    );
  }
});

Deno.test("share upload: an instance that checked in stores its document, audited; the same digest again writes nothing", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  const { events, audit } = capture();
  const first = await call(
    t,
    await upload({ credential, instanceId }),
    ip,
    audit,
  );
  assertEquals(first.status, 200);
  assertEquals(await first.json(), { stored: true, changed: true });
  const again = await call(
    t,
    await upload({ credential, instanceId }),
    ip,
    audit,
  );
  assertEquals(await again.json(), { stored: true, changed: false });
  const versions = t.shares.versions("edge-1", TEST_SHARE, instanceId);
  assertEquals(versions.length, 1);
  assertEquals(versions[0].document, { components: [] });
  assertEquals(versions[0].withdrawn, false);
  assertEquals(
    events.map((e) => [e.action, e.outcome, e.resourceName, e.detail]),
    [
      [
        "federation.member.share",
        "success",
        "edge-1",
        `share=${TEST_SHARE} instance=${instanceId} stored`,
      ],
      [
        "federation.member.share",
        "success",
        "edge-1",
        `share=${TEST_SHARE} instance=${instanceId} unchanged`,
      ],
    ],
  );
});

Deno.test("share upload: each refusal has its own code and status, is audited, and stores nothing", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  const other = await joinedInstance(t, ip, "edge-2");
  const big = JSON.stringify({ pad: "x".repeat(TEST_SHARE_MAX_BYTES) });
  const cases: Array<[string, Request, number, string]> = [
    [
      "unknown credential",
      await upload({ credential: "swfm1.nope.nope", instanceId }),
      401,
      "unauthorized",
    ],
    [
      "another member's instance",
      await upload({ credential, instanceId: other.instanceId }),
      403,
      "unknown_instance",
    ],
    [
      "an instance never checked in",
      await upload({ credential, instanceId: crypto.randomUUID() }),
      403,
      "unknown_instance",
    ],
    [
      "a share no installed extension declares",
      await upload({ credential, instanceId, share: "@acme/other/thing" }),
      404,
      "share_not_accepted",
    ],
    [
      "over the declared cap",
      await upload({ credential, instanceId, document: big }),
      413,
      "payload_too_large",
    ],
    [
      "a digest that is not the body's",
      await upload({ credential, instanceId, digest: "0".repeat(64) }),
      400,
      "digest_mismatch",
    ],
    [
      "a body that is not JSON",
      await upload({ credential, instanceId, document: "{not json" }),
      400,
      "invalid_document",
    ],
  ];
  for (const [label, req, status, error] of cases) {
    resetRateLimitState();
    const { events, audit } = capture();
    const response = await call(t, req, ip, audit);
    assertEquals(response.status, status, label);
    assertEquals((await response.json()).error, error, label);
    assertEquals(events.length, 1, label);
    assertEquals(events[0].action, "federation.member.share", label);
    assertEquals(events[0].outcome, "failure", label);
  }
  assertEquals(t.shares.calls, []);
});

Deno.test("share upload: bad headers or a bad share path are invalid requests", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  const good = await upload({ credential, instanceId });
  const variants: Request[] = [
    new Request(good.url, {
      method: "POST",
      headers: {
        ...Object.fromEntries(good.headers),
        [SHARE_INSTANCE_HEADER]: "x",
      },
      body: "{}",
    }),
    new Request(good.url, {
      method: "POST",
      headers: {
        ...Object.fromEntries(good.headers),
        [SHARE_DIGEST_HEADER]: "ABC",
      },
      body: "{}",
    }),
    new Request(`http://hub.test${FEDERATION_SHARES_PATH_PREFIX}nope`, {
      method: "POST",
      headers: Object.fromEntries(good.headers),
      body: "{}",
    }),
  ];
  for (const req of variants) {
    const response = await call(t, req, ip);
    assertEquals(response.status, 400);
    assertEquals((await response.json()).error, "invalid_request");
  }
  const get = await call(
    t,
    new Request(good.url, { method: "GET" }),
    ip,
  );
  assertEquals(get.status, 405);
  await get.body?.cancel();
});

Deno.test("share upload: a removed member's credential is refused", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  await t.hub.removeMember("edge-1");
  const response = await call(t, await upload({ credential, instanceId }), ip);
  assertEquals(response.status, 401);
  await response.body?.cancel();
});

Deno.test("share upload: repeated refusals for one member are rate limited", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  const ip = address();
  const { credential } = await joinedInstance(t, ip);
  let limited: Response | undefined;
  for (let i = 0; i < 50 && limited === undefined; i++) {
    const response = await call(
      t,
      await upload({ credential, instanceId: crypto.randomUUID() }),
      ip,
    );
    if (response.status === 429) limited = response;
    else await response.body?.cancel();
  }
  assert(limited !== undefined);
  assertEquals((await limited.json()).error, "rate_limited");
  assert(limited.headers.get("retry-after") !== null);
});

Deno.test("share upload: a hub built without shares has no share route", async () => {
  const t = createTestHub();
  const req = await upload({
    credential: "swfm1.x.y",
    instanceId: crypto.randomUUID(),
  });
  assertEquals(
    await handleFederationRequest(req, {
      hub: t.hub,
      clientAddress: "1.2.3.4",
    }),
    null,
  );
  assertEquals(
    await routeFederationRequest(req, {
      hub: t.hub,
      clientAddress: () => "1.2.3.4",
    }),
    null,
  );
});

Deno.test("routeFederationRequest: a follower forwards an upload under the share's declared cap, not the check-in cap", async () => {
  const t = createTestShareHub();
  t.accepted.set(TEST_SHARE, MAX_FEDERATION_BODY_BYTES * 2);
  const calls: ForwardOptions[] = [];
  const leader = {
    isFollowing: () => true,
    forward: (_req: Request, options: ForwardOptions) => {
      calls.push(options);
      return Promise.resolve(new Response("from leader", { status: 200 }));
    },
  };
  const document = JSON.stringify({
    pad: "x".repeat(MAX_FEDERATION_BODY_BYTES),
  });
  const forwarded = await routeFederationRequest(
    await upload({
      credential: "swfm1.x.y",
      instanceId: crypto.randomUUID(),
      document,
    }),
    { hub: t.hub, clientAddress: () => "198.51.100.7", leader },
  );
  assertEquals(forwarded?.status, 200);
  await forwarded?.body?.cancel();
  assertEquals(calls.length, 1);
  assertEquals(calls[0].body?.byteLength, encoder.encode(document).byteLength);

  const over = await routeFederationRequest(
    await upload({
      credential: "swfm1.x.y",
      instanceId: crypto.randomUUID(),
      document: JSON.stringify({
        pad: "x".repeat(MAX_FEDERATION_BODY_BYTES * 2),
      }),
    }),
    { hub: t.hub, clientAddress: () => "198.51.100.7", leader },
  );
  assertEquals(over?.status, 413);
  await over?.body?.cancel();

  const unknown = await routeFederationRequest(
    await upload({
      credential: "swfm1.x.y",
      instanceId: crypto.randomUUID(),
      share: "@acme/other/thing",
      document,
    }),
    { hub: t.hub, clientAddress: () => "198.51.100.7", leader },
  );
  assertEquals(unknown?.status, 413);
  await unknown?.body?.cancel();
  assertEquals(calls.length, 1);
});

function shareCheckIn(credential: string, instanceId: string, shares: unknown) {
  return post(
    FEDERATION_CHECK_IN_PATH,
    JSON.stringify({
      protocolVersion: 1,
      fingerprint: sampleFingerprintProps(),
      instanceId,
      shares,
    }),
    { authorization: `Bearer ${credential}` },
  );
}

Deno.test("check-in: the reply wants an accepted share the hub lacks, and only then", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  const bytes = encoder.encode('{"components":[]}');
  const digest = (await ShareDigest.of(bytes)).value;
  const first = await call(
    t,
    shareCheckIn(credential, instanceId, { [TEST_SHARE]: digest }),
    ip,
  );
  assertEquals((await first.json()).wantShares, [TEST_SHARE]);
  const stored = await call(t, await upload({ credential, instanceId }), ip);
  assertEquals(stored.status, 200);
  await stored.body?.cancel();
  const second = await call(
    t,
    shareCheckIn(credential, instanceId, { [TEST_SHARE]: digest }),
    ip,
  );
  assertEquals("wantShares" in await second.json(), false);
});

Deno.test("check-in: a malformed shares map is an invalid request that echoes no entry", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  const tooMany = Object.fromEntries(
    Array.from({ length: 33 }, (_, i) => [`@swamp/x/s${i}`, "a".repeat(64)]),
  );
  for (
    const shares of [
      ["x"],
      "x",
      { "SECRET-name": "a".repeat(64) },
      { [TEST_SHARE]: "SECRET-digest" },
      tooMany,
    ]
  ) {
    const response = await call(
      t,
      shareCheckIn(credential, instanceId, shares),
      ip,
    );
    assertEquals(response.status, 400);
    const body = await response.json();
    assertEquals(body.error, "invalid_request");
    assertEquals(JSON.stringify(body).includes("SECRET"), false);
  }
});

Deno.test("check-in: a hub built without shares ignores the shares key and never wants one", async () => {
  resetRateLimitState();
  const t = createTestHub();
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  const response = await call(
    t,
    shareCheckIn(credential, instanceId, { "not a share": 1 }),
    ip,
  );
  assertEquals(response.status, 200);
  assertEquals("wantShares" in await response.json(), false);
});
