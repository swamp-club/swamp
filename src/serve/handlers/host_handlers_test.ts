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
import type { HostRootWorkspaces } from "../host_root_workspaces.ts";
import { type HostGetData, NOT_A_HOST_ROOT_CODE } from "../protocol.ts";
import { handleHostGet } from "./host_handlers.ts";
import type { ConnectionContext } from "./shared.ts";

function createMockSocket(): WebSocket & { sent: string[] } {
  const sent: string[] = [];
  return {
    readyState: WebSocket.OPEN,
    send(data: string) {
      sent.push(data);
    },
    sent,
  } as unknown as WebSocket & { sent: string[] };
}

interface Frame {
  type: string;
  id: string;
  payload?: { data: HostGetData };
  error?: { code: string; message: string };
}

const frames = (socket: { sent: string[] }): Frame[] =>
  socket.sent.map((s) => JSON.parse(s) as Frame);

function ctxWith(
  hostedWorkspaces: Partial<HostRootWorkspaces> | undefined,
): ConnectionContext {
  return { hostedWorkspaces } as unknown as ConnectionContext;
}

const FOUND: HostGetData = {
  kind: "found",
  address: "https://host.example",
  version: "20261217.0.0",
  startedBy: "detached",
  state: "listening",
  live: true,
  uptimeMs: 1234,
  capabilities: ["attached-start"],
};

Deno.test("handleHostGet: a console root answers with the host record", async () => {
  const socket = createMockSocket();
  await handleHostGet(
    socket,
    ctxWith({ console: true, hostRecord: () => Promise.resolve(FOUND) }),
    "r1",
  );
  assertEquals(frames(socket), [
    { type: "host.get", id: "r1", payload: { data: FOUND } },
  ]);
});

Deno.test("handleHostGet: a missing record is answered, not refused", async () => {
  const socket = createMockSocket();
  await handleHostGet(
    socket,
    ctxWith({
      console: true,
      hostRecord: () => Promise.resolve({ kind: "absent" }),
    }),
    "r1",
  );
  assertEquals(frames(socket)[0].payload, { data: { kind: "absent" } });
});

Deno.test("handleHostGet: a lone serve and an ungated root refuse as no host root", async () => {
  for (const hosted of [undefined, { console: false }]) {
    const socket = createMockSocket();
    await handleHostGet(socket, ctxWith(hosted), "r1");
    const [frame] = frames(socket);
    assertEquals(frame.type, "error");
    assertEquals(frame.error?.code, NOT_A_HOST_ROOT_CODE);
  }
});

Deno.test("handleHostGet: a read that throws is a host error naming no path", async () => {
  const socket = createMockSocket();
  await handleHostGet(
    socket,
    ctxWith({
      console: true,
      hostRecord: () =>
        Promise.reject(
          new Error("EACCES: permission denied, open '/home/op/state'"),
        ),
    }),
    "r1",
  );
  const [frame] = frames(socket);
  assertEquals(frame.error?.code, "host_error");
  assertEquals(frame.error?.message.includes("/home/op"), false);
});
