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

import { type HostGetData, NOT_A_HOST_ROOT_CODE } from "../protocol.ts";
import {
  type ConnectionContext,
  sanitizeErrorForClient,
  send,
  sendError,
} from "./shared.ts";

/** any caller the connection admitted may ask: the reply names no workspace */
export async function handleHostGet(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
): Promise<void> {
  const read = ctx.hostedWorkspaces?.hostRecord;
  if (read === undefined) {
    sendError(
      socket,
      requestId,
      NOT_A_HOST_ROOT_CODE,
      "This serve answers no host request: only the root of a swamp serve host whose page is the host console does.",
    );
    return;
  }
  let data: HostGetData;
  try {
    data = await read();
  } catch (error) {
    sendError(socket, requestId, "host_error", sanitizeErrorForClient(error));
    return;
  }
  send(socket, { type: "host.get", id: requestId, payload: { data } });
}
