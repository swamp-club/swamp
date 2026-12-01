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

import { join } from "@std/path";
import { handleConnection } from "../src/serve/connection.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import {
  CALLER,
  createServeCtx,
  type ServeRepo,
} from "./serve_request_harness.ts";

/** every request a promote may send before it can send */
export const READ_REQUESTS: ReadonlySet<string> = new Set([
  "workspace.get",
  "extension.list",
  "vault.search",
  "model.search",
  "workflow.search",
  "model.get",
  "workflow.get",
]);

export interface PromoteHostOptions {
  readonly name: string;
  readonly repo: ServeRepo;
  /** undefined answers not_found */
  readonly hosted?: { readonly state: string; readonly wanted: string };
  /** what the caller is granted in the workspace; everything without it */
  readonly grants?: Grant[];
  readonly changeCtx?: (ctx: ConnectionContext) => void;
  /** runs before the workspace's serve handles a request */
  readonly before?: (request: { type: string; payload?: unknown }) => void;
}

export interface PromoteHost extends AsyncDisposable {
  readonly address: string;
  /** every request of either socket, in order */
  readonly requests: readonly string[];
  readonly upgrades: readonly string[];
  /** the authorization header of each upgrade, "" for none */
  readonly credentials: readonly string[];
}

/** a host's root, played, in front of a workspace's real dispatch */
export function startPromoteHost(options: PromoteHostOptions): PromoteHost {
  const requests: string[] = [];
  const upgrades: string[] = [];
  const credentials: string[] = [];
  const ctx = createServeCtx(options.repo, options.grants);
  ctx.controlPlaneStore = new FileSystemControlPlaneStore(
    join(options.repo.repoDir, ".swamp"),
  );
  options.changeCtx?.(ctx);
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      const { pathname } = new URL(req.url);
      if (req.headers.get("upgrade") !== "websocket") {
        return new Response("not found", { status: 404 });
      }
      upgrades.push(pathname);
      credentials.push(req.headers.get("authorization") ?? "");
      const { socket, response } = Deno.upgradeWebSocket(req);
      const note = (data: unknown) => {
        const request = JSON.parse(String(data));
        requests.push(request.type);
        return request;
      };
      if (pathname.startsWith("/w/")) {
        socket.addEventListener("message", (event) => {
          options.before?.(note(event.data));
        });
        handleConnection(socket, ctx, options.grants ? CALLER : null);
        return response;
      }
      socket.onmessage = (event) => {
        const { type, id, payload } = note(event.data);
        const { hosted } = options;
        const found = hosted !== undefined && payload.name === options.name;
        socket.send(JSON.stringify(
          found
            ? {
              type,
              id,
              payload: {
                data: {
                  name: options.name,
                  address: `https://elsewhere.example/w/${options.name}`,
                  restarts: 0,
                  reason: null,
                  ...hosted,
                },
              },
            }
            : {
              type: "error",
              id,
              error: { code: "not_found", message: "No hosted workspace." },
            },
        ));
      };
      return response;
    },
  );
  return {
    address: `http://127.0.0.1:${server.addr.port}`,
    requests,
    upgrades,
    credentials,
    [Symbol.asyncDispose]: () => server.shutdown(),
  };
}

export async function removeTree(dir: string): Promise<void> {
  if (Deno.build.os === "windows") {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  } else {
    await Deno.remove(dir, { recursive: true });
  }
}
