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

import type { AccessResource } from "../../domain/access/access_decision_service.ts";
import type { Principal } from "../../domain/access/principal.ts";
import {
  listRepoFiles,
  readRepoFile,
  RepoFileError,
} from "../../domain/apps/repo_file_reader.ts";
import { FILE_READS_IN_FLIGHT } from "@swamp-club/app-sdk/repo_files";
import type { FileListPayload, FileReadPayload } from "../protocol.ts";
import {
  authorizeOrReject,
  type ConnectionContext,
  sanitizeErrorForClient,
  send,
  sendError,
} from "./shared.ts";

/** read lists and reads the repository's files, apart from the fixed exclusions */
export const REPO_FILES_RESOURCE: AccessResource = {
  kind: "access",
  name: "swamp/repo-files",
  fields: {},
};

interface ReadSlots {
  held: number;
  readonly waiting: (() => void)[];
}

// a read may hold the cap in memory, so one connection runs a few at once and
// queues the rest; serve's per-connection request limit bounds the queue
const readSlots = new WeakMap<WebSocket, ReadSlots>();

async function withReadSlot(
  socket: WebSocket,
  work: () => Promise<void>,
): Promise<void> {
  let slots = readSlots.get(socket);
  if (slots === undefined) {
    slots = { held: 0, waiting: [] };
    readSlots.set(socket, slots);
  }
  if (slots.held >= FILE_READS_IN_FLIGHT) {
    await new Promise<void>((resolve) => slots.waiting.push(resolve));
  } else {
    slots.held++;
  }
  try {
    await work();
  } finally {
    // the slot passes straight to the next waiter, so held never dips
    const next = slots.waiting.shift();
    if (next !== undefined) next();
    else slots.held--;
  }
}

function sendFailure(
  socket: WebSocket,
  requestId: string,
  fallback: string,
  error: unknown,
): void {
  if (error instanceof RepoFileError) {
    sendError(socket, requestId, error.code, error.message);
  } else {
    sendError(socket, requestId, fallback, sanitizeErrorForClient(error));
  }
}

export async function handleFileRead(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload: FileReadPayload,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "read",
      REPO_FILES_RESOURCE,
      ctx,
    ).allowed
  ) return;
  await withReadSlot(socket, async () => {
    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }
    try {
      const data = await readRepoFile(ctx.repoDir, payload);
      if (controller.signal.aborted) {
        sendError(socket, requestId, "cancelled", "Operation was cancelled");
        return;
      }
      send(socket, { type: "file.read", id: requestId, payload: { data } });
    } catch (error) {
      sendFailure(socket, requestId, "file_read_failed", error);
    }
  });
}

export async function handleFileList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload: FileListPayload | undefined,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "read",
      REPO_FILES_RESOURCE,
      ctx,
    ).allowed
  ) return;
  await withReadSlot(socket, async () => {
    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }
    try {
      const data = await listRepoFiles(ctx.repoDir, {
        patterns: payload?.patterns,
      });
      if (controller.signal.aborted) {
        sendError(socket, requestId, "cancelled", "Operation was cancelled");
        return;
      }
      send(socket, { type: "file.list", id: requestId, payload: { data } });
    } catch (error) {
      sendFailure(socket, requestId, "file_list_failed", error);
    }
  });
}
