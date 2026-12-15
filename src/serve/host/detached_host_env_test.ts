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
import { HOST_STARTED_BY_VARIABLE } from "../../domain/serve/host_record.ts";
import {
  isServeViaHostEnabled,
} from "../../domain/serve/serve_via_host_gate.ts";
import { detachedHostEnv } from "./detached_host_env.ts";

const dirs = {
  swampHome: "/home/ada/.swamp",
  configDir: "/home/ada/.config/swamp",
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
