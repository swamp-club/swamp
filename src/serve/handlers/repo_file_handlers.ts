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

// a read may hold the cap in memory, so one connection gets a few at once
const readsInFlight = new WeakMap<WebSocket, number>();

async function withReadSlot(
  socket: WebSocket,
  requestId: string,
  work: () => Promise<void>,
): Promise<void> {
  const held = readsInFlight.get(socket) ?? 0;
  if (held >= FILE_READS_IN_FLIGHT) {
    sendError(
      socket,
      requestId,
      "too_many_requests",
      `At most ${FILE_READS_IN_FLIGHT} file requests may be in flight on one connection.`,
    );
    return;
  }
  readsInFlight.set(socket, held + 1);
  try {
    await work();
  } finally {
    readsInFlight.set(socket, (readsInFlight.get(socket) ?? 1) - 1);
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
  await withReadSlot(socket, requestId, async () => {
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
  await withReadSlot(socket, requestId, async () => {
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
