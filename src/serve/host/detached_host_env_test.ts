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
import { resolve } from "@std/path";
import { HOST_STARTED_BY_VARIABLE } from "../../domain/serve/host_record.ts";
import {
  isServeViaHostEnabled,
} from "../../domain/serve/serve_via_host_gate.ts";
import { detachedHostEnv, hostApiKeySource } from "./detached_host_env.ts";

const OWNER_CWD = resolve("owner-cwd");
const dirs = {
  swampHome: "/home/ada/.swamp",
  configDir: "/home/ada/.config/swamp",
  cwd: OWNER_CWD,
};

Deno.test("detachedHostEnv: passes the path, home, locale and temp folders and drops everything else", () => {
  const env = detachedHostEnv({
    PATH: "/usr/bin",
    HOME: "/home/ada",
    LANG: "en_GB.UTF-8",
    LC_ALL: "en_GB.UTF-8",
    TMPDIR: "/tmp/ada",
    TZ: "Europe/London",
    AWS_ACCESS_KEY_ID: "AKIA",
    AWS_SECRET_ACCESS_KEY: "secret",
    GITHUB_TOKEN: "ghp",
    SWAMP_REPO_DIR: "/srv/repo",
    SystemRoot: "C:\\Windows",
  }, { os: "linux", ...dirs });
  assertEquals(env.PATH, "/usr/bin");
  assertEquals(env.HOME, "/home/ada");
  assertEquals(env.LANG, "en_GB.UTF-8");
  assertEquals(env.LC_ALL, "en_GB.UTF-8");
  assertEquals(env.TMPDIR, "/tmp/ada");
  assertEquals(env.TZ, "Europe/London");
  for (
    const name of [
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "GITHUB_TOKEN",
      "SWAMP_REPO_DIR",
      "SystemRoot",
    ]
  ) {
    assertEquals(env[name], undefined, name);
  }
});

Deno.test("detachedHostEnv: pins the launcher's folders over the shell's, and marks the host gated and detached", () => {
  const env = detachedHostEnv({
    SWAMP_HOME: "/elsewhere",
    SWAMP_CONFIG_DIR: "/elsewhere/config",
    [HOST_STARTED_BY_VARIABLE]: "daemon",
  }, { os: "linux", ...dirs });
  assertEquals(env.SWAMP_HOME, dirs.swampHome);
  assertEquals(env.SWAMP_CONFIG_DIR, dirs.configDir);
  assertEquals(env[HOST_STARTED_BY_VARIABLE], "detached");
  assertEquals(isServeViaHostEnabled((name) => env[name]), true);
});

Deno.test("detachedHostEnv: on Windows passes what a process needs to start, matching names without case", () => {
  const env = detachedHostEnv({
    Path: "C:\\Windows\\system32",
    SystemRoot: "C:\\Windows",
    windir: "C:\\Windows",
    SystemDrive: "C:",
    ComSpec: "C:\\Windows\\system32\\cmd.exe",
    PATHEXT: ".COM;.EXE",
    USERPROFILE: "C:\\Users\\ada",
    APPDATA: "C:\\Users\\ada\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\Users\\ada\\AppData\\Local",
    ProgramData: "C:\\ProgramData",
    TEMP: "C:\\Users\\ada\\AppData\\Local\\Temp",
    Tmp: "C:\\Users\\ada\\AppData\\Local\\Temp",
    AZURE_CLIENT_SECRET: "secret",
  }, { os: "windows", ...dirs });
  for (
    const name of [
      "Path",
      "SystemRoot",
      "windir",
      "SystemDrive",
      "ComSpec",
      "PATHEXT",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "ProgramData",
      "TEMP",
      "Tmp",
    ]
  ) {
    assertEquals(typeof env[name], "string", name);
  }
  assertEquals(env.AZURE_CLIENT_SECRET, undefined);
});

Deno.test("detachedHostEnv: passes proxy and CA settings, which the host needs to reach swamp-club and which hold no cloud credentials", () => {
  const env = detachedHostEnv({
    HTTPS_PROXY: "http://proxy:3128",
    https_proxy: "http://proxy:3128",
    NO_PROXY: "localhost",
    SSL_CERT_FILE: "/etc/corp-ca.pem",
    DENO_CERT: "/etc/corp-ca.pem",
    SWAMP_CA_CERT: "/etc/corp-ca.pem",
  }, { os: "linux", ...dirs });
  for (
    const name of [
      "HTTPS_PROXY",
      "https_proxy",
      "NO_PROXY",
      "SSL_CERT_FILE",
      "DENO_CERT",
      "SWAMP_CA_CERT",
    ]
  ) {
    assertEquals(typeof env[name], "string", name);
  }
});

Deno.test("detachedHostEnv: keeps the user's telemetry opt-out, telemetry endpoint and swamp-club address", () => {
  const env = detachedHostEnv({
    DO_NOT_TRACK: "1",
    SWAMP_NO_TELEMETRY: "1",
    SWAMP_TELEMETRY_ENDPOINT: "https://collector.example",
    SWAMP_CLUB_URL: "https://staging.swamp-club.com",
  }, { os: "linux", ...dirs });
  assertEquals(env.DO_NOT_TRACK, "1");
  assertEquals(env.SWAMP_NO_TELEMETRY, "1");
  assertEquals(env.SWAMP_TELEMETRY_ENDPOINT, "https://collector.example");
  assertEquals(env.SWAMP_CLUB_URL, "https://staging.swamp-club.com");
});

Deno.test("detachedHostEnv: passes the shell's sign-in token, so a host with no network passes the account gate on it", () => {
  const env = detachedHostEnv(
    { SWAMP_API_KEY_FILE: "/run/secrets/key", SWAMP_SIGNIN_TOKEN: "proof.sig" },
    { os: "linux", ...dirs },
  );
  assertEquals(env.SWAMP_SIGNIN_TOKEN, "proof.sig");
  assertEquals(
    detachedHostEnv({ swamp_signin_token: "proof.sig" }, {
      os: "windows",
      ...dirs,
    }).swamp_signin_token,
    "proof.sig",
  );
});

Deno.test("detachedHostEnv: a launch with --no-telemetry turns telemetry off for the host it starts", () => {
  assertEquals(
    detachedHostEnv({}, { os: "linux", ...dirs, telemetryOff: true })
      .SWAMP_NO_TELEMETRY,
    "1",
  );
  assertEquals(
    detachedHostEnv({}, { os: "linux", ...dirs }).SWAMP_NO_TELEMETRY,
    undefined,
  );
});

Deno.test("detachedHostEnv: keeps the user name, so a lock the host takes names who holds it", () => {
  assertEquals(
    detachedHostEnv({ USER: "ada" }, { os: "linux", ...dirs }).USER,
    "ada",
  );
  assertEquals(
    detachedHostEnv({ USERNAME: "ada" }, { os: "windows", ...dirs }).USERNAME,
    "ada",
  );
});

Deno.test("detachedHostEnv: matches names with case on POSIX, where Path is not PATH", () => {
  const env = detachedHostEnv({ Path: "/usr/bin" }, { os: "linux", ...dirs });
  assertEquals(env.Path, undefined);
});

Deno.test("hostApiKeySource: a key file is the owner's, a relative one resolved against the owner's folder", () => {
  const absolute = resolve("/run/secrets/swamp-key");
  assertEquals(
    hostApiKeySource({ SWAMP_API_KEY_FILE: "secrets/key" }, {
      os: "linux",
      cwd: OWNER_CWD,
    }),
    { kind: "key-file", path: resolve(OWNER_CWD, "secrets/key") },
  );
  assertEquals(
    hostApiKeySource({ SWAMP_API_KEY_FILE: absolute }, {
      os: "linux",
      cwd: OWNER_CWD,
    }),
    { kind: "key-file", path: absolute },
  );
});

Deno.test("hostApiKeySource: a bare key is reported as such, with or without a key file beside it", () => {
  const options = { os: "linux" as const, cwd: OWNER_CWD };
  assertEquals(hostApiKeySource({ SWAMP_API_KEY: "swamp_k" }, options), {
    kind: "bare-key",
  });
  assertEquals(
    hostApiKeySource(
      { SWAMP_API_KEY: "swamp_k", SWAMP_API_KEY_FILE: "key" },
      options,
    ),
    { kind: "bare-key" },
  );
});

Deno.test("hostApiKeySource: an empty value is unset, as the account gate reads it", () => {
  const options = { os: "linux" as const, cwd: OWNER_CWD };
  assertEquals(hostApiKeySource({}, options), { kind: "none" });
  assertEquals(
    hostApiKeySource({ SWAMP_API_KEY: "", SWAMP_API_KEY_FILE: "" }, options),
    { kind: "none" },
  );
  assertEquals(
    hostApiKeySource({ SWAMP_API_KEY: "", SWAMP_API_KEY_FILE: "key" }, options),
    { kind: "key-file", path: resolve(OWNER_CWD, "key") },
  );
});

Deno.test("hostApiKeySource: names match without case on Windows and with case on POSIX", () => {
  assertEquals(
    hostApiKeySource({ swamp_api_key: "swamp_k" }, {
      os: "windows",
      cwd: OWNER_CWD,
    }),
    { kind: "bare-key" },
  );
  assertEquals(
    hostApiKeySource({ swamp_api_key: "swamp_k" }, {
      os: "linux",
      cwd: OWNER_CWD,
    }),
    { kind: "none" },
  );
});

Deno.test("detachedHostEnv: gives the host the owner's key file as an absolute path, never the key", () => {
  const env = detachedHostEnv(
    { SWAMP_API_KEY_FILE: "secrets/key" },
    { os: "linux", ...dirs },
  );
  assertEquals(env.SWAMP_API_KEY_FILE, resolve(OWNER_CWD, "secrets/key"));
  assertEquals(env.SWAMP_API_KEY, undefined);
});

Deno.test("detachedHostEnv: passes neither key variable when the shell holds a bare key", () => {
  const shellEnvs: Record<string, string>[] = [
    { SWAMP_API_KEY: "swamp_k" },
    { SWAMP_API_KEY: "swamp_k", SWAMP_API_KEY_FILE: "key" },
  ];
  for (const shellEnv of shellEnvs) {
    const env = detachedHostEnv(shellEnv, { os: "linux", ...dirs });
    assertEquals(env.SWAMP_API_KEY, undefined);
    assertEquals(env.SWAMP_API_KEY_FILE, undefined);
  }
});

Deno.test("detachedHostEnv: on Windows emits the key file under its canonical name, not the shell's spelling", () => {
  const env = detachedHostEnv(
    { swamp_api_key_file: "key" },
    { os: "windows", ...dirs },
  );
  assertEquals(env.SWAMP_API_KEY_FILE, resolve(OWNER_CWD, "key"));
  assertEquals(env.swamp_api_key_file, undefined);
});
