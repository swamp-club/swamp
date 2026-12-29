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
import { type AppMessage, DOWNLOAD_MAX_BYTES } from "./bridge.ts";
import {
  decideDownload,
  type DownloadChannel,
  safeDownloadName,
  saveFile,
  SaveFileError,
} from "./download.ts";
import { connectApp } from "./connect.ts";
import { createMockHost, type MockDownloads } from "./mock_host.ts";

const GRANTED = { capabilities: ["downloads:write"] };
const file = (name: string, size = 1) => ({
  name,
  bytes: new ArrayBuffer(size),
});

async function channelFor(
  capabilities: string[],
  downloads: MockDownloads | undefined,
) {
  const listeners = new Set<Parameters<DownloadChannel["listen"]>[0]>();
  const host = createMockHost({ app: { capabilities }, downloads });
  const { session, transport } = await connectApp({
    onDownload: (message) => {
      for (const listener of [...listeners]) listener(message);
    },
  }, host.port);
  const channel: DownloadChannel = {
    supported: session.features.includes("download"),
    post: (message) => transport.post(message),
    listen: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { channel, host, listeners };
}

Deno.test("safeDownloadName: keeps an ordinary name and gives its type", () => {
  assertEquals(safeDownloadName("fleet.cdx.json"), {
    name: "fleet.cdx.json",
    type: "application/json",
  });
  assertEquals(safeDownloadName("Q4 report – été.CSV"), {
    name: "Q4 report – été.csv",
    type: "text/csv",
  });
});

Deno.test("safeDownloadName: never keeps a folder", () => {
  for (
    const name of ["../../a.json", "/etc/a.json", "C:\\x\\a.json", "..\\a.json"]
  ) {
    assertEquals(safeDownloadName(name)?.name, "a.json", name);
  }
});

Deno.test("safeDownloadName: strips control, bidi and zero-width characters before reading the extension", () => {
  assertEquals(safeDownloadName("a\u0000\n.json")?.name, "a.json");
  assertEquals(safeDownloadName("a\u202Enosj.csv")?.name, "anosj.csv");
  assertEquals(safeDownloadName("a.csv\u200B.exe"), null);
  assertEquals(safeDownloadName("a.json. . ")?.name, "a.json");
});

Deno.test("safeDownloadName: refuses a name with no extension or one that runs when opened", () => {
  for (
    const name of [
      "",
      "a",
      ".json",
      "a.",
      "a.html",
      "a.svg",
      "a.js",
      "a.exe",
      "a.json.exe",
      "a.command",
      "a.xlsm",
      "a.constructor",
      "a.json/",
    ]
  ) {
    assertEquals(safeDownloadName(name), null, name);
  }
});

Deno.test("safeDownloadName: a Windows device name gets a prefix", () => {
  assertEquals(safeDownloadName("con.json")?.name, "_con.json");
  assertEquals(safeDownloadName("LPT1.x.json")?.name, "_LPT1.x.json");
  assertEquals(safeDownloadName("console.json")?.name, "console.json");
});

Deno.test("safeDownloadName: a long name is cut in the middle and keeps its extension", () => {
  const name = safeDownloadName("é".repeat(5000) + ".json")?.name ?? "";
  assertEquals(name, "é".repeat(100) + ".json");
});

Deno.test("decideDownload: allows a granted app after a person's action, under the safe name", () => {
  assertEquals(decideDownload(GRANTED, file("../a.json"), true), {
    allowed: true,
    file: { name: "a.json", type: "application/json" },
  });
});

Deno.test("decideDownload: refuses in a fixed order and says why", () => {
  const over = DOWNLOAD_MAX_BYTES + 1;
  const outcome = (...args: Parameters<typeof decideDownload>) => {
    const decision = decideDownload(...args);
    return decision.allowed ? "allowed" : decision.outcome;
  };
  assertEquals(
    outcome({ capabilities: [] }, file("a.exe", over), false),
    "denied",
  );
  assertEquals(outcome(GRANTED, file("a.exe", over), false), "too_large");
  assertEquals(outcome(GRANTED, file("a.exe"), false), "refused_name");
  assertEquals(outcome(GRANTED, file("a.json"), false), "no_action");
  assertEquals(
    outcome(GRANTED, file("a.json", DOWNLOAD_MAX_BYTES), true),
    "allowed",
  );
});

Deno.test("saveFile: text, a byte view and a buffer arrive as exactly their bytes", async () => {
  const { channel, host, listeners } = await channelFor(
    ["downloads:write"],
    {},
  );
  const whole = new Uint8Array([9, 1, 2, 9]);
  await saveFile(channel, { name: "a.txt", data: "é" });
  await saveFile(channel, { name: "b.zip", data: whole.subarray(1, 3) });
  await saveFile(channel, { name: "c.zip", data: whole.buffer });
  assertEquals(
    host.downloads.map(({ name, bytes }) => [name, [...new Uint8Array(bytes)]]),
    [["a.txt", [0xc3, 0xa9]], ["b.zip", [1, 2]], ["c.zip", [9, 1, 2, 9]]],
  );
  assertEquals(listeners.size, 0);
});

Deno.test("saveFile: rejects with the host's outcome", async () => {
  for (
    const [capabilities, downloads, name, code] of [
      [[], {}, "a.json", "denied"],
      [["downloads:write"], { personAction: false }, "a.json", "no_action"],
      [["downloads:write"], {}, "a.html", "refused_name"],
      [["downloads:write"], { outcome: "failed" }, "a.json", "failed"],
      [["downloads:write"], undefined, "a.json", "unsupported"],
    ] as const
  ) {
    const { channel, host } = await channelFor([...capabilities], downloads);
    const error = await assertRejects(
      () => saveFile(channel, { name, data: "x" }),
      SaveFileError,
    );
    assertEquals(error.code, code);
    assertEquals(host.downloads, []);
  }
});

Deno.test("saveFile: posts before it returns, inside the person's action", () => {
  const posted: AppMessage[] = [];
  void saveFile({
    supported: true,
    post: (message) => posted.push(message),
    listen: () => () => {},
  }, { name: "a.json", data: "{}" });
  assertEquals(posted.map((message) => message.kind), ["download"]);
});

Deno.test("saveFile: an oversized file is refused without being posted", async () => {
  const posted: AppMessage[] = [];
  const error = await assertRejects(
    () =>
      saveFile({
        supported: true,
        post: (message) => posted.push(message),
        listen: () => () => {},
      }, { name: "a.zip", data: new Uint8Array(DOWNLOAD_MAX_BYTES + 1) }),
    SaveFileError,
  );
  assertEquals(error.code, "too_large");
  assert(posted.length === 0);
});
