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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { ClubHeartbeatService } from "../src/serve/club_heartbeat_service.ts";
import {
  type ClubRegistration,
  setUpClubRegistration,
} from "../src/serve/club_registration.ts";
import {
  lookupKeyCollective,
  registerInstance,
  sendInstanceHeartbeat,
} from "../src/serve/oauth_client.ts";

const KEY = "swamp_org_key";
const KEY_COLLECTIVE = "personal-collective";

// mirrors swamp-club: a collective token registers only under its own collective
function startClub(options: { whoamiFailures?: number } = {}) {
  let whoamiFailures = options.whoamiFailures ?? 0;
  const registrations: Array<Record<string, unknown>> = [];
  let registered = false;
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/whoami") {
        if (req.headers.get("x-api-key") !== KEY) {
          return Response.json({ authenticated: false }, { status: 401 });
        }
        if (whoamiFailures > 0) {
          whoamiFailures--;
          return new Response("unavailable", { status: 503 });
        }
        return Response.json({
          authenticated: true,
          collectiveToken: true,
          collectiveSlug: KEY_COLLECTIVE,
        });
      }
      if (req.headers.get("authorization") !== `Bearer ${KEY}`) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const body = await req.json() as Record<string, unknown>;
      if (path === "/api/v1/serve/instances") {
        const slugs = body.collectiveSlugs as string[];
        if (slugs.some((s) => s !== KEY_COLLECTIVE)) {
          return Response.json({
            error: "Collective token cannot register for: foreign",
          }, { status: 403 });
        }
        registrations.push(body);
        registered = true;
        return Response.json({
          oauthClientId: body.oauthClientId,
          instanceId: body.instanceId,
          registeredAt: new Date().toISOString(),
          startedAt: new Date().toISOString(),
        });
      }
      if (path.endsWith("/heartbeat")) {
        if (!registered) {
          return Response.json({
            error: "No registration found for this oauthClientId",
          }, { status: 404 });
        }
        return Response.json({
          oauthClientId: "clt-1",
          lastHeartbeatAt: new Date().toISOString(),
          heartbeatCount: 1,
        });
      }
      return new Response("not found", { status: 404 });
    },
  );
  return {
    provider: `http://127.0.0.1:${server.addr.port}`,
    registrations,
    shutdown: () => server.shutdown(),
  };
}

function registrationFor(
  provider: string,
  allowedCollectives: string[],
): ClubRegistration {
  const setup = setUpClubRegistration({
    providerUrl: provider,
    oauthClientId: "clt-1",
    apiKey: KEY,
    allowedCollectives: () => allowedCollectives,
    lookupKeyCollective,
    build: (oauthClientId, collectiveSlugs) => ({
      oauthClientId,
      instanceId: crypto.randomUUID(),
      collectiveSlugs,
      hostname: "h",
      version: "v",
      deploymentMode: "local",
    }),
  });
  assert("registration" in setup);
  return setup.registration;
}

async function register(
  provider: string,
  registration: ClubRegistration,
  signal: AbortSignal,
): Promise<void> {
  await registerInstance(
    provider,
    registration.apiKey,
    await registration.request(signal),
    signal,
  );
}

Deno.test("club registration: a collective key with no allowed collectives registers under its own collective", async () => {
  const club = startClub();
  try {
    const registration = registrationFor(club.provider, []);
    assertEquals(registration.skipReason(), undefined);
    await register(club.provider, registration, AbortSignal.timeout(5_000));
    assertEquals(club.registrations.length, 1);
    assertEquals(club.registrations[0].collectiveSlugs, [KEY_COLLECTIVE]);
  } finally {
    await club.shutdown();
  }
});

Deno.test("club registration: a foreign allowed collective still registers under the key's collective", async () => {
  const club = startClub();
  try {
    const registration = registrationFor(club.provider, ["foreign"]);
    await register(club.provider, registration, AbortSignal.timeout(5_000));
    assertEquals(club.registrations[0].collectiveSlugs, [KEY_COLLECTIVE]);
  } finally {
    await club.shutdown();
  }
});

Deno.test("club registration: a whoami failure at boot is recovered by the heartbeat's re-registration", async () => {
  const club = startClub({ whoamiFailures: 1 });
  try {
    const registration = registrationFor(club.provider, []);
    await assertRejects(
      () => register(club.provider, registration, AbortSignal.timeout(5_000)),
      Error,
      "503",
    );
    assertEquals(club.registrations.length, 0);

    const heartbeat = new ClubHeartbeatService({
      providerUrl: club.provider,
      oauthClientId: registration.oauthClientId,
      instanceId: crypto.randomUUID(),
      intervalMs: 60 * 60 * 1000,
      getAccessToken: () => Promise.resolve(registration.apiKey),
      sendHeartbeat: sendInstanceHeartbeat,
      reregister: (accessToken, signal) =>
        registration.request(signal).then((request) =>
          registerInstance(club.provider, accessToken, request, signal)
        ),
    });
    try {
      heartbeat.beatNow();
      await heartbeat.settled();
    } finally {
      heartbeat.stop();
    }
    assertEquals(club.registrations.length, 1);
    assertEquals(club.registrations[0].collectiveSlugs, [KEY_COLLECTIVE]);
  } finally {
    await club.shutdown();
  }
});
