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
import {
  frameDownload,
  type FrameDownloadDeps,
  MIN_DOWNLOAD_GAP_MS,
} from "./host_download.ts";

const FILE = { name: "a.json", type: "application/json" };
const BYTES = new ArrayBuffer(1);

function fake(overrides: Partial<FrameDownloadDeps> = {}) {
  const frame = { focus: () => {} };
  const started: string[] = [];
  let now = 0;
  const host = frameDownload({
    frame: () => frame,
    activeElement: () => frame,
    userActivation: () => ({ isActive: true }),
    now: () => now,
    download: ({ name }) => started.push(name),
    ...overrides,
  });
  return { host, started, wait: (ms: number) => (now += ms) };
}

Deno.test("frameDownload: a download needs focus in the frame and a recent action", () => {
  assertEquals(fake().host.mayStart(), true);
  assertEquals(fake({ activeElement: () => ({}) }).host.mayStart(), false);
  assertEquals(fake({ frame: () => null }).host.mayStart(), false);
  assertEquals(
    fake({ userActivation: () => ({ isActive: false }) }).host.mayStart(),
    false,
  );
});

Deno.test("frameDownload: a browser without the activation API gets no download", () => {
  assertEquals(
    fake({ userActivation: () => undefined }).host.mayStart(),
    false,
  );
});

Deno.test("frameDownload: one click starts at most one download a second", () => {
  const { host, started, wait } = fake();
  host.start(FILE, BYTES);
  assertEquals(host.mayStart(), false);
  wait(MIN_DOWNLOAD_GAP_MS - 1);
  assertEquals(host.mayStart(), false);
  wait(1);
  assertEquals(host.mayStart(), true);
  assertEquals(started, ["a.json"]);
});

Deno.test("frameDownload: a download the browser refused leaves the next one free", () => {
  const { host } = fake({
    download: () => {
      throw new Error("refused");
    },
  });
  assertThrows(() => host.start(FILE, BYTES), Error, "refused");
  assertEquals(host.mayStart(), true);
});
