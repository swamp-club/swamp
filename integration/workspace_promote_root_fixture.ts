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
import { provisionHostedWorkspace } from "../src/cli/hosted_workspace_provision.ts";
import type { Principal } from "../src/domain/access/principal.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { workspaceServe } from "../src/domain/serve/managed_serve.ts";
import { HostedWorkspaceFileRepository } from "../src/infrastructure/persistence/hosted_workspace_file_repository.ts";
import { scanWorkspaces } from "../src/infrastructure/persistence/hosted_workspace_folder_scan.ts";
import type { HostedWorkspaceRootAccess } from "../src/libswamp/hosted_workspace/deps.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  hostRootWorkspaces,
  hostWorkspacePlacement,
} from "../src/serve/host_root_workspaces.ts";
import { createdWorkspaceRemoval } from "../src/serve/host/serve_host.ts";
import type {
  ServeChild,
  ServeChildExit,
  ServeProcessPort,
} from "../src/serve/host/serve_process.ts";
import { createStatusWriter } from "../src/serve/host/status_writer.ts";
import { createServeSupervisor } from "../src/serve/host/supervisor.ts";
import {
  createWorkspaceReconciler,
  readWantedFiles,
} from "../src/serve/host/workspace_reconciler.ts";
import {
  hostConfiguredParent,
  hostWorkspaceStore,
  RegistryProblemLog,
} from "../src/serve/host/workspace_registration.ts";
import { createWorkspaceRoster } from "../src/serve/host/workspace_roster.ts";
import type { ListenedServe } from "../src/serve/listening_line.ts";
import {
  createServeCtx,
  grant,
  sendRequest,
  withServeRepo,
} from "./serve_request_harness.ts";
import type { PromoteRoot } from "./workspace_promote_fixture.ts";

export const ADMIN: Principal = { kind: "user", id: "sub-alice" };
/** read and write on every workspace whose name starts with edge, and no admin */
export const WRITER: Principal = { kind: "user", id: "sub-bob" };
export const OTHER: Principal = { kind: "user", id: "sub-carol" };
/** read on every workspace, and no write */
export const READER: Principal = { kind: "user", id: "sub-dave" };

const HOST_ADDRESS = "https://host.example";
const ROOT_ACCESS: HostedWorkspaceRootAccess = {
  mode: "oauth",
  oauthProvider: "https://club.example",
  allowedUsers: [],
  allowedCollectives: [],
  nameCache: {},
};
// the restart policy of a child that never becomes ready fails it at its first exit
const FAILING_POLICY = {
  restartDelayMs: 1,
  initialBackoffMs: 1,
  maxBackoffMs: 1,
  crashWindowMs: 60_000,
  maxCrashesInWindow: 1,
};

const workspaceGrant = (
  { id }: Principal,
  actions: Grant["actions"],
  pattern: string,
) =>
  grant({
    subject: { kind: "user", name: id },
    actions,
    resource: { kind: "workspace", pattern },
  });

const GRANTS: Grant[] = [
  workspaceGrant(ADMIN, ["read", "write", "admin"], "*"),
  workspaceGrant(WRITER, ["read", "write"], "edge*"),
  workspaceGrant(OTHER, ["read", "write"], "*"),
  workspaceGrant(READER, ["read"], "*"),
];

/** a spawned child is ready at once, or exits before it is */
class ChildPort implements ServeProcessPort {
  spawned: string[] = [];
  constructor(private readonly starts: "ready" | "crash") {}

  spawn(spec: Parameters<ServeProcessPort["spawn"]>[0]): ServeChild {
    this.spawned.push(spec.id.kind === "workspace" ? spec.id.name : "root");
    const exited = Promise.withResolvers<ServeChildExit>();
    const exit = () => exited.resolve({ code: 0, stderrTail: [] });
    // as the adapter does: a child that exits settles listening and ready
    const crashed = () => Promise.reject(new Error("exited"));
    if (this.starts === "crash") {
      exited.resolve({ code: 1, stderrTail: ["boom"] });
    }
    return {
      listening: this.starts === "ready"
        ? Promise.resolve<ListenedServe>({ port: 40_000, authMode: "oauth" })
        : crashed(),
      ready: this.starts === "ready" ? Promise.resolve() : crashed(),
      exited: exited.promise,
      terminate: exit,
      reload: () => {},
      kill: exit,
      release: () => Promise.resolve(),
    };
  }
}

export interface HostRoot {
  /** the root as a promote host serves it, for the caller named */
  root(caller: () => Principal): PromoteRoot;
  /** a request sent to the root as the principal, outside any promote */
  ask(
    type: "workspace.create" | "workspace.resume",
    name: string,
    principal?: Principal,
  ): Promise<unknown>;
  /** a repo the host's user registered under the name */
  register(name: string): Promise<void>;
  readonly spawned: readonly string[];
}

export async function withHostRoot(
  fn: (root: HostRoot) => Promise<void>,
  options: { starts?: "ready" | "crash" } = {},
): Promise<void> {
  await withServeRepo(async (repo) => {
    const hostDir = await Deno.makeTempDir({ prefix: "swamp-promote-host-" });
    // set once the host is built, so setup that throws still removes the dir
    let shutdown = () => Promise.resolve();
    try {
      const workspacesDir = join(hostDir, "state");
      await Deno.mkdir(workspacesDir);
      const dataDir = join(hostDir, "data");
      const configDir = join(hostDir, "config");
      const store = hostWorkspaceStore({ dataDir, configDir });
      const port = new ChildPort(options.starts ?? "ready");
      const statusWriter = createStatusWriter({ workspacesDir, retryMs: 10 });
      const supervisor = createServeSupervisor({
        processPort: port,
        onStatus: (status) => statusWriter.report(status),
        ...(options.starts === "crash" ? { policy: FAILING_POLICY } : {}),
      });
      const wanted = new HostedWorkspaceFileRepository(workspacesDir);
      const reconciler = createWorkspaceReconciler({
        address: "http://127.0.0.1:8080",
        workspacesDir,
        supervisor,
        specOf: (name, folder) => ({
          id: workspaceServe(name),
          repoDir: folder,
          address: `${HOST_ADDRESS}/w/${name}`,
          trustedHost: "host.example",
          env: {},
        }),
        repository: wanted,
        statusWriter,
        created: createdWorkspaceRemoval({
          workspaceStore: store,
          configuredParent: hostConfiguredParent(configDir),
          stateDir: workspacesDir,
        }),
      });
      shutdown = async () => {
        await supervisor.shutdown();
        await reconciler.drain();
        await statusWriter.drain();
      };
      const roster = createWorkspaceRoster({
        rootRepo: null,
        store,
        problems: new RegistryProblemLog(),
      });
      const root = hostRootWorkspaces(
        { dir: workspacesDir, address: HOST_ADDRESS },
        {},
        () => ROOT_ACCESS,
        () => store,
        () => hostWorkspacePlacement({ dataDir, configDir }),
      )!;
      const hostedWorkspaces = {
        ...root,
        services: {
          ...root.services,
          provisioner: {
            provision: (dir, spec) => provisionHostedWorkspace(dir, spec),
          },
        },
      } satisfies ConnectionContext["hostedWorkspaces"];
      const ctx = createServeCtx(repo, GRANTS, {
        authMode: "oauth",
        resolvedUserNames: {
          [ADMIN.id]: "alice",
          [WRITER.id]: "bob",
          [OTHER.id]: "carol",
          [READER.id]: "dave",
        },
        hostedWorkspaces,
      });
      const rescan = async () => {
        const scan = await scanWorkspaces(workspacesDir);
        const reads = await readWantedFiles(wanted, scan);
        reconciler.reconcile(scan, reads, await roster.read(reads), new Map());
        await reconciler.drain();
        await statusWriter.drain();
      };
      await fn({
        root: (caller) => ({ ctx, principal: caller, before: rescan }),
        ask: async (type, name, principal = ADMIN) => {
          await rescan();
          const frames = await sendRequest(
            ctx,
            { type, id: crypto.randomUUID(), payload: { name } },
            principal,
          );
          assertEquals(
            frames.some((frame) => frame.type === "error"),
            false,
            JSON.stringify(frames),
          );
          return frames;
        },
        register: async (name) => {
          const made = join(hostDir, "projects", name);
          await Deno.mkdir(made, { recursive: true });
          await Deno.writeTextFile(join(made, ".swamp.yaml"), "");
          const folder = await Deno.realPath(made);
          await store.registry.update((registry) => {
            registry.register({ name, path: folder, createdAt: "t" });
          });
        },
        spawned: port.spawned,
      });
    } finally {
      await shutdown();
      if (Deno.build.os === "windows") {
        await Deno.remove(hostDir, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(hostDir, { recursive: true });
      }
    }
  });
}
