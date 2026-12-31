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

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import type {
  ActiveProfile,
  ProfileSelection,
} from "../domain/profile/active_profile.ts";
import { Profile } from "../domain/profile/profile.ts";
import type { ServerCredential } from "../domain/auth/server_credential.ts";
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";
import { setActiveProfile } from "../infrastructure/profile/active_profile_state.ts";
import {
  effectiveSettings,
  logLevelFlagOf,
  telemetryOptOutOrigin,
} from "./effective_settings.ts";
import {
  implicitServeUrl,
  resolveServerToken,
  upstreamServeUrl,
} from "./remote_run.ts";
import { extraHeadersFor } from "../infrastructure/profile/serve_settings.ts";

const PROD = "wss://prod.example:9090";
const TEAM = "wss://team.example:9090";

function profile(
  selectedBy: ProfileSelection,
  tokenFile?: string,
): ActiveProfile {
  return {
    profile: Profile.create("prod", { server: PROD, logLevel: "debug" }),
    selectedBy,
    paths: tokenFile === undefined ? {} : { tokenFile },
  };
}

function stored(token: string | undefined) {
  return {
    get: () =>
      Promise.resolve(
        token === undefined ? null : { token } as ServerCredential,
      ),
    save: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    list: () => Promise.resolve([]),
  };
}

async function sources(
  active: ActiveProfile | undefined,
  marker: string | undefined,
  token: string | undefined,
): Promise<Record<string, string>> {
  const settings = await effectiveSettings({
    active,
    markerServerAddress: marker,
    markerLogLevel: undefined,
    markerTelemetryEndpoint: undefined,
    logLevel: "info",
    logLevelFlag: undefined,
    telemetryEndpoint: "https://telemetry.example",
    telemetryOptOut: undefined,
    format3: false,
    credentials: stored(token),
    storedCredentials: stored(undefined),
  });
  return Object.fromEntries(
    settings.map(({ key, source, variable }) => [key, variable ?? source]),
  );
}

Deno.test("effectiveSettings: the sources it names are the ones commands use", async () => {
  const dir = await Deno.makeTempDir();
  const file = join(dir, "token");
  await Deno.writeTextFile(file, "me.profile");
  const tokens: Record<string, string> = {
    "SWAMP_SERVER_TOKEN": "me.variable",
    "--profile": "me.profile",
    "SWAMP_PROFILE": "me.profile",
    "sign-in": "me.stored",
  };
  try {
    for (const selectedBy of [undefined, "flag", "environment"] as const) {
      for (const tokenFile of [undefined, file]) {
        for (const serveUrl of [undefined, TEAM]) {
          for (const variable of [undefined, "me.variable"]) {
            const active = selectedBy && profile(selectedBy, tokenFile);
            setActiveProfile(active);
            await withMockedEnv({
              SWAMP_SERVE_URL: serveUrl,
              SWAMP_SERVER_URL: undefined,
              SWAMP_SERVER_TOKEN: variable,
              SWAMP_SERVER_TOKEN_FILE: undefined,
              SWAMP_SERVE_EXTRA_HEADERS: "X-Tunnel: v",
              SWAMP_LOG_LEVEL: undefined,
              SWAMP_CA_CERT: undefined,
            }, async () => {
              const label = JSON.stringify({
                selectedBy,
                tokenFile,
                serveUrl,
                variable,
              });
              const named = await sources(
                active,
                "wss://repo.example",
                "me.stored",
              );
              const server = implicitServeUrl("wss://repo.example")!;
              const expected = server === TEAM
                ? "SWAMP_SERVE_URL"
                : server === PROD
                ? selectedBy === "flag" ? "--profile" : "SWAMP_PROFILE"
                : ".swamp.yaml";
              assertEquals(named.server, expected, label);
              assertEquals(
                await resolveServerToken(
                  server,
                  undefined,
                  stored("me.stored"),
                ),
                tokens[named.token],
                label,
              );
              assertEquals(
                Object.keys(extraHeadersFor(server)).length > 0,
                named.extraHeaders === "SWAMP_SERVE_EXTRA_HEADERS",
                label,
              );
            });
          }
        }
      }
    }
  } finally {
    setActiveProfile(undefined);
    const cleanup = Deno.remove(dir, { recursive: true });
    await (Deno.build.os === "windows" ? cleanup.catch(() => {}) : cleanup);
  }
});

Deno.test("effectiveSettings: a token's value is never in the result", async () => {
  await withMockedEnv({
    SWAMP_SERVE_URL: PROD,
    SWAMP_SERVER_URL: undefined,
    SWAMP_SERVER_TOKEN: "me.topsecret",
    SWAMP_SERVE_EXTRA_HEADERS: "X-Tunnel: topsecret",
  }, async () => {
    const settings = await effectiveSettings({
      active: undefined,
      markerServerAddress: undefined,
      markerLogLevel: undefined,
      markerTelemetryEndpoint: undefined,
      logLevel: "info",
      logLevelFlag: undefined,
      telemetryEndpoint: undefined,
      telemetryOptOut: undefined,
      format3: false,
      credentials: stored("me.topsecret"),
      storedCredentials: stored(undefined),
    });
    assertEquals(JSON.stringify(settings).includes("topsecret"), false);
  });
});

Deno.test("telemetryOptOutOrigin: names what turned telemetry off", () => {
  const none = {
    active: undefined,
    flag: false,
    variables: [],
    userDisabled: false,
    markerDisabled: false,
  };
  const quiet: ActiveProfile = {
    profile: Profile.create("q", { telemetry: "disabled" }),
    selectedBy: "environment",
    paths: {},
  };
  assertEquals(telemetryOptOutOrigin(none), undefined);
  assertEquals(
    telemetryOptOutOrigin({ ...none, flag: true })?.source,
    "--no-telemetry",
  );
  assertEquals(
    telemetryOptOutOrigin({ ...none, active: quiet })?.source,
    "SWAMP_PROFILE",
  );
  assertEquals(
    telemetryOptOutOrigin({ ...none, variables: ["DO_NOT_TRACK"] })?.variable,
    "DO_NOT_TRACK",
  );
  assertEquals(
    telemetryOptOutOrigin({ ...none, userDisabled: true })?.source,
    "telemetry.collection",
  );
  assertEquals(
    telemetryOptOutOrigin({ ...none, markerDisabled: true })?.source,
    ".swamp.yaml",
  );
});

Deno.test("effectiveSettings: a flag and an unusable timeout variable are told as commands treat them", async () => {
  const active: ActiveProfile = {
    profile: Profile.create("p", {
      server: PROD,
      timeoutMs: 5000,
      logLevel: "error",
    }),
    selectedBy: "environment",
    paths: {},
  };
  setActiveProfile(active);
  try {
    await withMockedEnv({
      SWAMP_SERVE_URL: undefined,
      SWAMP_SERVER_URL: undefined,
      SWAMP_LOG_LEVEL: undefined,
      SWAMP_SERVE_TIMEOUT_MS: "soon",
    }, async () => {
      const settings = await effectiveSettings({
        active,
        markerServerAddress: undefined,
        markerLogLevel: undefined,
        markerTelemetryEndpoint: undefined,
        logLevel: "debug",
        logLevelFlag: "--log-level",
        telemetryEndpoint: undefined,
        telemetryOptOut: undefined,
        format3: false,
        credentials: stored(undefined),
        storedCredentials: stored(undefined),
      });
      const row = (key: string) => settings.find((one) => one.key === key);
      assertEquals(row("logLevel"), {
        key: "logLevel",
        value: "debug",
        source: "flag",
        variable: "--log-level",
      });
      assertEquals(row("timeoutMs"), {
        key: "timeoutMs",
        value: "5000",
        source: "SWAMP_PROFILE",
      });
    });
  } finally {
    setActiveProfile(undefined);
  }
});

Deno.test("logLevelFlagOf: names the flag that decided the level", () => {
  assertEquals(logLevelFlagOf({}, false), undefined);
  assertEquals(logLevelFlagOf({}, true), "--verbose");
  assertEquals(logLevelFlagOf({ logLevel: "info" }, true), "--log-level");
  assertEquals(
    logLevelFlagOf({ quiet: true, logLevel: "info" }, false),
    "--quiet",
  );
});

Deno.test("effectiveSettings: a format 3 checkout tells where its datastore writes, whatever a profile chose", async () => {
  const read = async (
    active: ActiveProfile | undefined,
    marker: string | undefined,
    serveUrl: string | undefined,
    format3 = true,
  ) => {
    setActiveProfile(active);
    try {
      return await withMockedEnv(
        { SWAMP_SERVE_URL: serveUrl, SWAMP_SERVER_URL: undefined },
        async () => {
          const rows = await effectiveSettings({
            active,
            markerServerAddress: marker,
            markerLogLevel: undefined,
            markerTelemetryEndpoint: undefined,
            logLevel: "info",
            logLevelFlag: undefined,
            telemetryEndpoint: undefined,
            telemetryOptOut: undefined,
            format3,
            credentials: stored(undefined),
            storedCredentials: stored(undefined),
          });
          const row = rows.find(({ key }) => key === "datastoreServer");
          const upstream = upstreamServeUrl(marker);
          if (format3 && upstream) assertEquals(row?.value, upstream);
          return row && [row.value, row.variable ?? row.source];
        },
      );
    } finally {
      setActiveProfile(undefined);
    }
  };
  const here = ["none, so it is written here", "default"];
  assertEquals(await read(undefined, undefined, undefined), here);
  assertEquals(await read(profile("flag"), undefined, undefined), here);
  assertEquals(await read(profile("flag"), TEAM, undefined), [
    TEAM,
    ".swamp.yaml",
  ]);
  assertEquals(await read(profile("environment"), PROD, TEAM), [
    TEAM,
    "SWAMP_SERVE_URL",
  ]);
  assertEquals(await read(undefined, TEAM, undefined, false), undefined);
});

Deno.test("effectiveSettings: a hosted workspace without a token names its host's stored sign-in", async () => {
  const only = (address: string) => ({
    get: (asked: string) =>
      Promise.resolve(
        asked === address ? { token: "me.x" } as ServerCredential : null,
      ),
  });
  const host = "https://host.example";
  const source = (storedFor: string, workspaceHas: boolean) =>
    withMockedEnv({
      SWAMP_SERVE_URL: `${host}/w/team`,
      SWAMP_SERVER_URL: undefined,
      SWAMP_SERVER_TOKEN: undefined,
      SWAMP_SERVER_TOKEN_FILE: undefined,
    }, async () => {
      const rows = await effectiveSettings({
        active: undefined,
        markerServerAddress: undefined,
        markerLogLevel: undefined,
        markerTelemetryEndpoint: undefined,
        logLevel: "info",
        logLevelFlag: undefined,
        telemetryEndpoint: undefined,
        telemetryOptOut: undefined,
        format3: false,
        credentials: only(workspaceHas ? `${host}/w/team` : "none"),
        storedCredentials: only(storedFor),
      });
      return rows.find(({ key }) => key === "token")?.source;
    });
  assertEquals(await source(host, true), "sign-in");
  assertEquals(await source(host, false), "host sign-in");
  assertEquals(await source("https://other.example", false), "default");
});
