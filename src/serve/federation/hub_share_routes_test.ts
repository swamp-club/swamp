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
import { waitFor } from "@swamp-club/swamp-testing";
import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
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
  type TestShareHub,
} from "./federation_hub_test_helpers.ts";
import {
  FEDERATION_CHECK_IN_PATH,
  FEDERATION_JOIN_PATH,
  FEDERATION_SHARES_PATH_PREFIX,
  handleFederationRequest,
  MAX_FEDERATION_BODY_BYTES,
  MAX_SHARE_UPLOADS_PER_MEMBER,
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

// a follower node: its own hub over the shared control-plane store, holding no member record
function followerOf(
  t: TestShareHub,
  reply: (req: Request, options: ForwardOptions) => Response = () =>
    new Response("from leader", { status: 200 }),
) {
  const reads: string[] = [];
  const store: ControlPlaneStore = {
    get: (key) => {
      reads.push(key);
      return t.store.get(key);
    },
    put: (key, data) => t.store.put(key, data),
    delete: (key) => t.store.delete(key),
    list: (prefix) => t.store.list(prefix),
  };
  const node = createTestShareHub({ store });
  for (const [name, cap] of t.accepted) node.accepted.set(name, cap);
  const forwards: Array<{ options: ForwardOptions; readsBefore: string[] }> =
    [];
  const leader = {
    isFollowing: () => true,
    forward: (req: Request, options: ForwardOptions) => {
      forwards.push({ options, readsBefore: [...reads] });
      return Promise.resolve(reply(req, options));
    },
  };
  return { node, reads, forwards, leader, store };
}

// a body that records each read, so an unread one shows as none
function watchedBody(bytes: Uint8Array) {
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      controller.enqueue(bytes);
      controller.close();
    },
  }, { highWaterMark: 0 });
  return { stream, pulls: () => pulls };
}

function streamed(req: Request, stream: ReadableStream<Uint8Array>): Request {
  return new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body: stream,
  });
}

async function viaFollower(
  f: ReturnType<typeof followerOf>,
  req: Request,
  ip: string,
  audit?: FederationAudit,
): Promise<Response> {
  const response = await routeFederationRequest(req, {
    hub: f.node.hub,
    clientAddress: () => ip,
    leader: f.leader,
    ...(audit !== undefined ? { audit } : {}),
  });
  assert(response !== null);
  return response;
}

function auditTrail(events: AuditEvent[]) {
  return events.map((e) => [e.action, e.outcome, e.resourceName, e.detail]);
}

async function lockOut(
  send: (req: Request) => Promise<Response>,
  memberId: string,
  instanceId: string,
): Promise<void> {
  const wrong = `swfm1.${memberId}.${"A".repeat(43)}`;
  for (let i = 0; i < 5; i++) {
    const response = await send(
      await upload({ credential: wrong, instanceId }),
    );
    assertEquals(response.status, 401);
    await response.body?.cancel();
  }
}

Deno.test("routeFederationRequest: a follower refuses before the body as the leader does, reading none of it and forwarding nothing", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  const removed = await joinedInstance(t, ip, "edge-gone");
  await t.hub.removeMember("edge-gone");
  const memberId = credential.split(".")[1];
  const good = await upload({ credential, instanceId });
  const withHeader = (name: string, value: string) => {
    const headers = new Headers(good.headers);
    headers.set(name, value);
    return new Request(good.url, { method: "POST", headers });
  };
  const cases: Array<[string, () => Promise<Request>, boolean]> = [
    [
      "bad instance header",
      () => Promise.resolve(withHeader(SHARE_INSTANCE_HEADER, "x")),
      false,
    ],
    [
      "bad digest header",
      () => Promise.resolve(withHeader(SHARE_DIGEST_HEADER, "ABC")),
      false,
    ],
    ["bad share path", () =>
      Promise.resolve(
        new Request(`http://hub.test${FEDERATION_SHARES_PATH_PREFIX}nope`, {
          method: "POST",
          headers: good.headers,
        }),
      ), false],
    ["wrong method", () =>
      Promise.resolve(
        new Request(good.url, { method: "PUT", headers: good.headers }),
      ), false],
    [
      "unparseable credential",
      () => upload({ credential: "swfm1.x.y", instanceId }),
      false,
    ],
    ["unknown credential", () =>
      upload({
        credential: `swfm1.${crypto.randomUUID()}.${"A".repeat(43)}`,
        instanceId,
      }), false],
    [
      "a wrong secret for a real member",
      () =>
        upload({
          credential: `swfm1.${memberId}.${"B".repeat(43)}`,
          instanceId,
        }),
      false,
    ],
    ["a removed member's credential", () =>
      upload({
        credential: removed.credential,
        instanceId: removed.instanceId,
      }), false],
    ["rate limited", () => upload({ credential, instanceId }), true],
  ];
  for (const [label, build, locked] of cases) {
    const expected = capture();
    resetRateLimitState();
    if (locked) {
      await lockOut((req) => call(t, req, ip), memberId, instanceId);
    }
    const leaderReply = await call(t, await build(), ip, expected.audit);
    const leaderBody = await leaderReply.text();

    const f = followerOf(t);
    const got = capture();
    resetRateLimitState();
    if (locked) {
      await lockOut((req) => viaFollower(f, req, ip), memberId, instanceId);
      f.forwards.length = 0;
    }
    const watched = watchedBody(encoder.encode('{"components":[]}'));
    const req = streamed(await build(), watched.stream);
    const response = await viaFollower(f, req, ip, got.audit);
    assertEquals(response.status, leaderReply.status, label);
    assertEquals(await response.text(), leaderBody, label);
    assertEquals(auditTrail(got.events), auditTrail(expected.events), label);
    assertEquals(watched.pulls(), 0, label);
    assertEquals(req.bodyUsed, false, label);
    assertEquals(f.forwards.length, 0, label);
  }
});

Deno.test("routeFederationRequest: a follower verifies the credential, and only it, before forwarding a member's upload", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  const memberId = credential.split(".")[1];
  const f = followerOf(t);
  const { events, audit } = capture();
  const document = '{"components":[]}';
  const response = await viaFollower(
    f,
    await upload({ credential, instanceId, document }),
    ip,
    audit,
  );
  assertEquals(response.status, 200);
  assertEquals(await response.text(), "from leader");
  assertEquals(f.forwards.length, 1);
  assertEquals(f.forwards[0].readsBefore, [
    `federation/credentials/${memberId}`,
  ]);
  assertEquals(f.forwards[0].options.nameLeader, true);
  assertEquals(f.forwards[0].options.clientIp, ip);
  assertEquals(
    new TextDecoder().decode(f.forwards[0].options.body),
    document,
  );
  assertEquals(events, []);
  assertEquals(await f.node.members.list(), []);
  assertEquals(t.shares.calls, []);
});

Deno.test("routeFederationRequest: a follower reads a verified upload under the share's declared cap, or the check-in cap for a share it does not accept", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  t.accepted.set(TEST_SHARE, MAX_FEDERATION_BODY_BYTES * 2);
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  const f = followerOf(t);
  const document = JSON.stringify({
    pad: "x".repeat(MAX_FEDERATION_BODY_BYTES),
  });
  const forwarded = await viaFollower(
    f,
    await upload({ credential, instanceId, document }),
    ip,
  );
  assertEquals(forwarded.status, 200);
  await forwarded.body?.cancel();
  assertEquals(f.forwards.length, 1);
  assertEquals(
    f.forwards[0].options.body?.byteLength,
    encoder.encode(document).byteLength,
  );

  const { events, audit } = capture();
  const over = await viaFollower(
    f,
    await upload({
      credential,
      instanceId,
      document: JSON.stringify({
        pad: "x".repeat(MAX_FEDERATION_BODY_BYTES * 2),
      }),
    }),
    ip,
    audit,
  );
  assertEquals(over.status, 413);
  await over.body?.cancel();
  assertEquals(events.map((e) => e.detail), [
    `reason=too_large share=${TEST_SHARE}`,
  ]);

  const unknown = await viaFollower(
    f,
    await upload({
      credential,
      instanceId,
      share: "@acme/other/thing",
      document,
    }),
    ip,
  );
  assertEquals(unknown.status, 413);
  await unknown.body?.cancel();
  const small = await viaFollower(
    f,
    await upload({ credential, instanceId, share: "@acme/other/thing" }),
    ip,
  );
  assertEquals(small.status, 200);
  await small.body?.cancel();
  assertEquals(f.forwards.length, 2);
});

Deno.test("routeFederationRequest: a follower counts a leader's 401 against the member, never its 404, and a 429 or 5xx neither counts nor clears", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  const statuses: number[] = [];
  const f = followerOf(
    t,
    () => new Response(null, { status: statuses.shift() ?? 200 }),
  );
  const send = async () => {
    const response = await viaFollower(
      f,
      await upload({ credential, instanceId }),
      ip,
    );
    await response.body?.cancel();
    return response.status;
  };
  statuses.push(...Array(10).fill(404));
  for (let i = 0; i < 10; i++) assertEquals(await send(), 404);
  assertEquals(f.forwards.length, 10);

  resetRateLimitState();
  f.forwards.length = 0;
  statuses.push(401, 401, 401, 401, 429, 503, 401);
  for (const status of [401, 401, 401, 401, 429, 503, 401]) {
    assertEquals(await send(), status);
  }
  assertEquals(f.forwards.length, 7);
  assertEquals(await send(), 429);
  assertEquals(f.forwards.length, 7);
});

for (
  const [label, notFound] of [
    [
      "share_not_accepted",
      () =>
        Response.json({ error: "share_not_accepted", message: "no" }, {
          status: 404,
        }),
    ],
    [
      "an older leader's plain Not found",
      () => new Response("Not found", { status: 404 }),
    ],
  ] as const
) {
  Deno.test(`routeFederationRequest: a follower treats a leader's 404 (${label}) as neutral, so earlier failures stay counted`, async () => {
    resetRateLimitState();
    const t = createTestShareHub();
    const ip = address();
    const { credential, instanceId } = await joinedInstance(t, ip);
    const replies: Array<() => Response> = [];
    const f = followerOf(
      t,
      () => (replies.shift() ?? (() => new Response(null, { status: 200 })))(),
    );
    const send = async () => {
      const response = await viaFollower(
        f,
        await upload({ credential, instanceId }),
        ip,
      );
      await response.body?.cancel();
      return response.status;
    };
    const status = (code: number) => () => new Response(null, { status: code });
    replies.push(status(401), status(401), status(401), status(401), notFound);
    for (const expected of [401, 401, 401, 401, 404]) {
      assertEquals(await send(), expected);
    }
    replies.push(status(403));
    assertEquals(await send(), 403);
    assertEquals(f.forwards.length, 6);
    assertEquals(await send(), 429);
    assertEquals(f.forwards.length, 6);
  });
}

Deno.test("routeFederationRequest: a follower whose credential read throws answers 500 and forwards nothing", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  const f = followerOf(t);
  const node = createTestShareHub({
    store: {
      ...f.store,
      get: () => Promise.reject(new Error("store down")),
    },
  });
  const response = await routeFederationRequest(
    await upload({ credential, instanceId }),
    { hub: node.hub, clientAddress: () => ip, leader: f.leader },
  );
  assertEquals(response?.status, 500);
  await response?.body?.cancel();
  assertEquals(f.forwards.length, 0);
});

// bodies that stall on their first read until released
function heldBodies() {
  let reading = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => release = resolve);
  const body = () =>
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        reading++;
        await released;
        controller.enqueue(encoder.encode('{"components":[]}'));
        controller.close();
      },
    }, { highWaterMark: 0 });
  return { body, reading: () => reading, release };
}

async function slotsHold(
  send: (req: Request) => Promise<Response>,
  credential: string,
  instanceId: string,
): Promise<void> {
  const held = heldBodies();
  const holding = Array.from(
    { length: MAX_SHARE_UPLOADS_PER_MEMBER },
    async () =>
      send(streamed(await upload({ credential, instanceId }), held.body())),
  );
  await waitFor(
    () => held.reading() === MAX_SHARE_UPLOADS_PER_MEMBER,
    "four uploads reading their bodies",
  );
  const watched = watchedBody(encoder.encode('{"components":[]}'));
  const fifth = streamed(
    await upload({ credential, instanceId }),
    watched.stream,
  );
  const refused = await send(fifth);
  assertEquals(refused.status, 429);
  assertEquals((await refused.json()).error, "rate_limited");
  assert(refused.headers.get("retry-after") !== null);
  assertEquals(watched.pulls(), 0);
  assertEquals(fifth.bodyUsed, false);
  held.release();
  for (const response of await Promise.all(holding)) {
    assertEquals(response.status, 200);
    await response.body?.cancel();
  }
  const after = await send(await upload({ credential, instanceId }));
  assertEquals(after.status, 200);
  await after.body?.cancel();
}

Deno.test("share upload: a member holds at most four uploads at once on the leader, and a fifth is refused unread", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  await slotsHold((req) => call(t, req, ip), credential, instanceId);
});

Deno.test("routeFederationRequest: a member holds at most four uploads at once on a follower, and a fifth is refused unread", async () => {
  resetRateLimitState();
  const t = createTestShareHub();
  const ip = address();
  const { credential, instanceId } = await joinedInstance(t, ip);
  const f = followerOf(t);
  await slotsHold((req) => viaFollower(f, req, ip), credential, instanceId);
  assertEquals(f.forwards.length, MAX_SHARE_UPLOADS_PER_MEMBER + 1);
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
