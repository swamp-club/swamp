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

import { assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import type {
  ActiveProfile,
  ProfileSelection,
} from "../../domain/profile/active_profile.ts";
import { Profile } from "../../domain/profile/profile.ts";
import { withMockedEnv } from "../persistence/path_test_helpers.ts";
import { setActiveProfile } from "./active_profile_state.ts";
import {
  caCertPathFor,
  credentialVariablesApplyTo,
  extraHeadersFor,
  profileNameRoutedTo,
  profileTokenFileFor,
  requestTimeoutMsFor,
  routedServeAddress,
  variableServeAddress,
} from "./serve_settings.ts";

const PROD = "wss://prod.example:9090";
const STAGING = "wss://staging.example:9090";
const LEGACY = "wss://legacy.example:9090";

function active(
  selectedBy: ProfileSelection,
  settings: Record<string, unknown>,
  paths: ActiveProfile["paths"] = {},
): ActiveProfile {
  return { profile: Profile.create("prod", settings), selectedBy, paths };
}

async function run(
  profile: ActiveProfile | undefined,
  env: Record<string, string | undefined>,
  body: () => void,
): Promise<void> {
  setActiveProfile(profile);
  try {
    await withMockedEnv({
      SWAMP_SERVE_URL: undefined,
      SWAMP_SERVER_URL: undefined,
      SWAMP_SERVE_EXTRA_HEADERS: undefined,
      SWAMP_SERVE_TIMEOUT_MS: undefined,
      SWAMP_CA_CERT: undefined,
      ...env,
    }, () => {
      body();
      return Promise.resolve();
    });
  } finally {
    setActiveProfile(undefined);
  }
}

Deno.test("routedServeAddress: every combination follows --profile, SWAMP_SERVE_URL, SWAMP_SERVER_URL, SWAMP_PROFILE", async () => {
  const selections = [undefined, "flag", "environment"] as const;
  for (const selectedBy of selections) {
    for (const profileServer of [undefined, PROD]) {
      for (const serve of [undefined, "", STAGING]) {
        for (const server of [undefined, LEGACY]) {
          const own = selectedBy === undefined ? undefined : profileServer;
          // with no profile an empty SWAMP_SERVE_URL still hides SWAMP_SERVER_URL
          const variable = own === undefined
            ? serve ?? server
            : serve || server;
          const ranked = selectedBy === "flag"
            ? [own, variable]
            : [variable, own];
          const expected = ranked.find((value) => value) || undefined;
          await run(
            selectedBy === undefined
              ? undefined
              : active(selectedBy, { server: profileServer }),
            { SWAMP_SERVE_URL: serve, SWAMP_SERVER_URL: server },
            () =>
              assertEquals(
                routedServeAddress() || undefined,
                expected,
                JSON.stringify({ selectedBy, profileServer, serve, server }),
              ),
          );
        }
      }
    }
  }
});

Deno.test("variableServeAddress: never answers with a profile's server", async () => {
  for (const selectedBy of ["flag", "environment"] as const) {
    await run(active(selectedBy, { server: PROD }), {}, () => {
      assertEquals(variableServeAddress(), undefined);
    });
  }
});

Deno.test("credentialVariablesApplyTo: only --profile, and only for its own server, sets the variables aside", async () => {
  await run(active("flag", { server: PROD }), {}, () => {
    assertEquals(credentialVariablesApplyTo(PROD), false);
    assertEquals(credentialVariablesApplyTo(`${PROD}/w/team`), false);
    assertEquals(credentialVariablesApplyTo(STAGING), true);
  });
  await run(active("environment", { server: PROD }), {}, () => {
    assertEquals(credentialVariablesApplyTo(PROD), true);
  });
  await run(undefined, {}, () => {
    assertEquals(credentialVariablesApplyTo(PROD), true);
  });
});

Deno.test("profileTokenFileFor: answers for the exact address alone", async () => {
  const profile = active("flag", { server: PROD }, { tokenFile: "/t" });
  await run(profile, {}, () => {
    assertEquals(profileTokenFileFor(PROD), "/t");
    assertEquals(profileTokenFileFor("https://prod.example:9090/"), "/t");
    assertEquals(profileTokenFileFor(`${PROD}/w/team`), undefined);
    assertEquals(profileTokenFileFor(STAGING), undefined);
  });
});

Deno.test("extraHeadersFor: a profile's headers go to its origin alone, and --profile sets the variable aside", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = join(dir, "headers");
    await Deno.writeTextFile(file, "Tunnel: from-profile\n");
    const env = { SWAMP_SERVE_EXTRA_HEADERS: "Tunnel: from-variable" };
    const variable = { Tunnel: "from-variable" };
    const own = { Tunnel: "from-profile" };
    const paths = { extraHeadersFile: file };

    await run(active("flag", { server: PROD }, paths), env, () => {
      assertEquals(extraHeadersFor(PROD), own);
      assertEquals(extraHeadersFor(`${PROD}/w/team`), own);
      assertEquals(extraHeadersFor(STAGING), variable);
    });
    await run(active("environment", { server: PROD }, paths), env, () => {
      assertEquals(extraHeadersFor(PROD), variable);
    });
    await run(active("environment", { server: PROD }, paths), {}, () => {
      assertEquals(extraHeadersFor(PROD), own);
      assertEquals(extraHeadersFor(STAGING), {});
    });
    await run(active("flag", { server: PROD }), env, () => {
      assertEquals(extraHeadersFor(PROD), {});
    });
  } finally {
    const cleanup = Deno.remove(dir, { recursive: true });
    await (Deno.build.os === "windows" ? cleanup.catch(() => {}) : cleanup);
  }
});

Deno.test("extraHeadersFor: a bad headers file names the profile, never the line", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = join(dir, "headers");
    await Deno.writeTextFile(file, "topsecret\n");
    const profile = active("flag", { server: PROD }, {
      extraHeadersFile: file,
    });
    await run(profile, {}, () => {
      const error = assertThrows(() => extraHeadersFor(PROD), Error, "prod");
      assertEquals(error.message.includes("topsecret"), false);
    });
  } finally {
    const cleanup = Deno.remove(dir, { recursive: true });
    await (Deno.build.os === "windows" ? cleanup.catch(() => {}) : cleanup);
  }
});

Deno.test("caCertPathFor and requestTimeoutMsFor: follow the order, for the profile's origin alone", async () => {
  const settings = { server: PROD, timeoutMs: 5 };
  const paths = { caCert: "/profile.pem" };
  const env = { SWAMP_CA_CERT: "/env.pem", SWAMP_SERVE_TIMEOUT_MS: "7" };
  await run(active("flag", settings, paths), env, () => {
    assertEquals(caCertPathFor(PROD)?.path, "/profile.pem");
    assertEquals(requestTimeoutMsFor(PROD), 5);
    assertEquals(caCertPathFor(STAGING)?.path, "/env.pem");
    assertEquals(requestTimeoutMsFor(STAGING), 7);
  });
  await run(active("environment", settings, paths), env, () => {
    assertEquals(caCertPathFor(PROD)?.path, "/env.pem");
    assertEquals(requestTimeoutMsFor(PROD), 7);
  });
  await run(active("environment", settings, paths), {}, () => {
    assertEquals(caCertPathFor(PROD)?.path, "/profile.pem");
    assertEquals(requestTimeoutMsFor(PROD), 5);
    assertEquals(caCertPathFor(STAGING), undefined);
    assertEquals(requestTimeoutMsFor(STAGING), 30_000);
  });
});

Deno.test("profileNameRoutedTo: names the profile only when it chose the address", async () => {
  const env = { SWAMP_SERVE_URL: STAGING };
  await run(active("environment", { server: PROD }), {}, () => {
    assertEquals(profileNameRoutedTo(PROD), "prod");
    assertEquals(profileNameRoutedTo(STAGING), undefined);
  });
  await run(active("environment", { server: PROD }), env, () => {
    assertEquals(profileNameRoutedTo(PROD), undefined);
  });
  const same = { SWAMP_SERVE_URL: PROD };
  await run(active("environment", { server: PROD }), same, () => {
    assertEquals(profileNameRoutedTo(PROD), undefined);
  });
});

Deno.test("requestTimeoutMsFor: a variable that is not a positive number falls back to 30s", async () => {
  for (const value of [undefined, "", "-4", "soon"]) {
    await run(undefined, { SWAMP_SERVE_TIMEOUT_MS: value }, () => {
      assertEquals(requestTimeoutMsFor(PROD), 30_000);
    });
  }
});
