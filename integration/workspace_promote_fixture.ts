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

import { AsyncLocalStorage } from "node:async_hooks";
import { assert, assertEquals } from "@std/assert";
import { walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { z } from "zod";
import "../src/domain/models/models.ts";
import { createContext, explicitRepoDir } from "../src/cli/context.ts";
import { setStartupRepo } from "../src/cli/startup_repo.ts";
import {
  runWorkspacePromote,
  type WorkspacePromoteOptions,
} from "../src/cli/workspace_promote_run.ts";
import { UserError } from "../src/domain/errors.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { ItemDigest } from "../src/domain/promotion/item_digest.ts";
import { PromotionItem } from "../src/domain/promotion/promotion_item.ts";
import {
  type PendingPause,
  PromotionRecord,
} from "../src/domain/promotion/promotion_record.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { PromotionRecordFileRepository } from "../src/infrastructure/persistence/promotion_record_file_repository.ts";
import type { WorkspacePromoteData } from "../src/libswamp/workspace/promote.ts";
import { withServeRepo } from "./serve_request_harness.ts";
import { UNSET_ENV } from "./usecase_sync_fixtures.ts";
import { handleConnection } from "../src/serve/connection.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import type { Principal } from "../src/domain/access/principal.ts";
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
  readonly before?: (request: PromoteRequest) => void;
  /** drops the connection before the serve handles the request, or in place of its reply */
  readonly drop?: (request: PromoteRequest) => "before" | "after" | undefined;
  /** a host's real root in place of the played one */
  readonly root?: PromoteRoot;
}

export interface PromoteRoot {
  readonly ctx: ConnectionContext;
  readonly principal: () => Principal;
  /** runs before the root handles each request, as a host's rescan would have */
  readonly before: () => Promise<void>;
}

export interface PromoteRequest {
  readonly type: string;
  readonly id: string;
  readonly payload?: unknown;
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
  const inTestEnv = AsyncLocalStorage.snapshot();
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
      const dispatch = (
        to: ConnectionContext,
        principal: Principal | null,
        prepare: () => Promise<void> = () => Promise.resolve(),
      ) => {
        const dropped = new Set<string>();
        const send = socket.send.bind(socket);
        socket.send = (data) => {
          const { id } = JSON.parse(String(data)) as { id?: string };
          if (id !== undefined && dropped.has(id)) socket.close();
          else send(data);
        };
        socket.addEventListener("message", (event) => {
          const request: PromoteRequest = note(event.data);
          options.before?.(request);
          const drop = options.drop?.(request);
          if (drop === "after") dropped.add(request.id);
          if (drop !== "before") return;
          event.stopImmediatePropagation();
          socket.close();
        });
        handleConnection(socket, to, principal);
        const handle = socket.onmessage;
        // a socket's events run outside the test's env, which the serve must see
        // one at a time and in order, as each waits on its own prepare
        let queue = Promise.resolve();
        socket.onmessage = (event) => {
          queue = queue
            .then(() =>
              inTestEnv(async () => {
                await prepare();
                handle?.call(socket, event);
              })
            )
            .catch(() => socket.close());
        };
        return response;
      };
      if (pathname.startsWith("/w/")) {
        return dispatch(ctx, options.grants ? CALLER : null);
      }
      if (options.root !== undefined) {
        const { root } = options;
        return dispatch(root.ctx, root.principal(), root.before);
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

export const SECRET = "hunter2canary";
export const REFERENCE = "${{ vault.get('prod', 'token') }}";
export const REPO_ID = "repo-of-edge";
const sensitive = () => z.string().meta({ sensitive: true });

const CREDENTIALS = {
  record: z.record(z.string(), sensitive()),
  array: z.array(sensitive()),
  scalar: sensitive(),
} as const;

export const LITERALS: Readonly<Record<keyof typeof CREDENTIALS, unknown>> = {
  record: { a: SECRET },
  array: [SECRET],
  scalar: SECRET,
};

export interface Outcome {
  readonly data?: WorkspacePromoteData;
  readonly failed?: boolean;
  readonly error?: UserError;
}

export interface Promote {
  readonly type: string;
  readonly repo: ServeRepo;
  readonly dir: string;
  readonly config: string;
  behavior(
    side: "here" | "there",
    name: string,
    data?: Record<string, unknown>,
    file?: string,
  ): Promise<void>;
  workflow(
    side: "here" | "there",
    name: string,
    data?: Record<string, unknown>,
  ): Promise<void>;
  run(
    options?:
      & Partial<PromoteHostOptions>
      & {
        existing?: boolean;
        requestedName?: string;
        record?: Recorded;
        /** added to the host's address */
        path?: string;
        send?: readonly string[];
      },
  ): Promise<Outcome & { host: PromoteHost }>;
  /** a host that lives across sends, as a record is of one address */
  host(options?: Partial<PromoteHostOptions>): PromoteHost;
  /** sends, with --yes unless asked about */
  promote(
    host: PromoteHost,
    options?: {
      existing?: boolean;
      requestedName?: string;
      send?: readonly string[];
      dropPauses?: readonly string[];
      confirm?: () => Promise<boolean>;
      record?: Recorded;
    },
  ): Promise<Outcome>;
  vault(side: "here" | "there", name: string): Promise<void>;
}

export interface Recorded {
  readonly repoId?: string;
  readonly serverName?: string;
  readonly sent?: readonly PromotionItem[];
  readonly pendingPauses?: readonly PendingPause[];
}

async function contents(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for await (const entry of walk(dir, { includeDirs: false })) {
    const path = relative(dir, entry.path);
    if (path.split(/[\\/]/)[0] === ".swamp") continue;
    files.set(path, await Deno.readTextFile(entry.path));
  }
  return files;
}

export async function withPromote(
  fn: (p: Promote) => Promise<void>,
): Promise<void> {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-promote-" }),
  );
  const dir = explicitRepoDir(join(root, "edge"));
  const config = join(root, "config");
  const type = ModelType.create(
    `test/promote-${crypto.randomUUID().slice(0, 8)}`,
  );
  const globals = z.object({
    zone: z.string().optional(),
    ...Object.fromEntries(
      Object.entries(CREDENTIALS).map(([name, s]) => [name, s.optional()]),
    ),
  });
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    globalArguments: globals,
    methods: {
      run: {
        description: "runs",
        kind: "read",
        arguments: z.object({
          secret: z.object(
            Object.fromEntries(
              Object.entries(CREDENTIALS).map((
                [name, s],
              ) => [name, s.optional()]),
            ),
          ).optional(),
        }),
        execute: () => Promise.resolve({}),
      },
    },
  });
  try {
    await Deno.mkdir(dir, { recursive: true });
    await Deno.mkdir(config);
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      `swampVersion: 0.0.0\ninitializedAt: 2026-01-01T00:00:00.000Z\nrepoId: ${REPO_ID}\n`,
    );
    await Deno.writeTextFile(
      join(config, "workspaces.json"),
      JSON.stringify({
        schemaVersion: 1,
        workspaces: [{
          name: "edge",
          path: dir,
          createdAt: "2026-01-01T00:00:00.000Z",
        }],
      }),
    );
    await withMockedEnv(
      {
        ...UNSET_ENV,
        SWAMP_HOME: join(root, "home"),
        SWAMP_CONFIG_DIR: config,
      },
      () =>
        withServeRepo(async (repo) => {
          const write = async (path: string, data: unknown) => {
            await Deno.mkdir(dirname(path), { recursive: true });
            await Deno.writeTextFile(path, stringifyYaml(data));
          };
          const at = (side: "here" | "there") =>
            side === "here" ? dir : repo.repoDir;
          await fn({
            type: type.normalized,
            repo,
            dir,
            config,
            behavior: (side, name, data = {}, file = name) =>
              write(
                join(at(side), "models", type.normalized, `${file}.yaml`),
                {
                  id: crypto.randomUUID(),
                  name,
                  version: 1,
                  type: type.normalized,
                  tags: {},
                  globalArguments: {},
                  methods: {},
                  ...data,
                },
              ),
            workflow: (side, name, data = {}) => {
              const id = crypto.randomUUID();
              return write(
                join(at(side), "workflows", `workflow-${id}.yaml`),
                {
                  id,
                  name,
                  version: 1,
                  jobs: [{
                    name: "main",
                    steps: [{
                      name: "run",
                      task: {
                        type: "model_method",
                        modelIdOrName: "dns",
                        methodName: "run",
                      },
                    }],
                  }],
                  ...data,
                },
              );
            },
            run: async ({
              existing = true,
              requestedName,
              record,
              path = "",
              send = [],
              ...hostOptions
            } = {}) => {
              const host = startPromoteHost({
                name: "edge",
                repo,
                hosted: { state: "ready", wanted: "active" },
                ...hostOptions,
              });
              await using _host = host;
              if (record !== undefined) {
                await startRecord(host.address, record);
              }
              const before = [await contents(dir), await contents(config)];
              const outcome = await promote(dir, {
                server: `${host.address}${path}`,
                existing,
                dryRun: true,
                yes: false,
                send,
                dropPauses: [],
                confirm: () => Promise.reject(new Error("a dry run asks")),
                ...(requestedName === undefined ? {} : { requestedName }),
              });
              assertEquals(
                [await contents(dir), await contents(config)],
                before,
                "a dry run writes nothing here",
              );
              assertEquals(
                host.requests.filter((type) => !READ_REQUESTS.has(type)),
                [],
                "a dry run sends only reads",
              );
              assertEquals(
                JSON.stringify(outcome.data ?? outcome.error?.message)
                  .includes(SECRET),
                false,
              );
              return { ...outcome, host };
            },
            host: (hostOptions = {}) =>
              startPromoteHost({
                name: "edge",
                repo,
                hosted: { state: "ready", wanted: "active" },
                ...hostOptions,
              }),
            promote: async (host, {
              existing = true,
              requestedName,
              send = [],
              dropPauses = [],
              confirm,
              record,
            } = {}) => {
              if (record !== undefined) {
                await startRecord(host.address, record);
              }
              const outcome = await promote(dir, {
                server: host.address,
                existing,
                dryRun: false,
                yes: confirm === undefined,
                send,
                dropPauses,
                confirm: confirm ??
                  (() => Promise.reject(new Error("--yes asks nobody"))),
                ...(requestedName === undefined ? {} : { requestedName }),
              });
              assertEquals(
                JSON.stringify(outcome.data ?? outcome.error?.message)
                  .includes(SECRET),
                false,
              );
              return outcome;
            },
            vault: (side, name) => {
              const id = crypto.randomUUID();
              return write(
                join(at(side), "vaults", "local_encryption", `${id}.yaml`),
                {
                  id,
                  name,
                  type: "local_encryption",
                  config: {},
                  createdAt: "2026-01-01T00:00:00.000Z",
                },
              );
            },
          });
        }),
    );
  } finally {
    modelRegistry.invalidateType(type);
    await removeTree(root);
  }
}

export async function startRecord(
  address: string,
  { repoId = REPO_ID, serverName = "edge", sent = [], pendingPauses = [] }:
    Recorded,
): Promise<void> {
  const record = PromotionRecord.start({
    workspace: "edge",
    serverAddress: address,
    repoId,
    serverName,
  });
  for (const item of sent) record.setSent(item, ItemDigest.of(item));
  for (const pause of pendingPauses) record.addPendingPause(pause);
  await new PromotionRecordFileRepository().start(record);
}

async function promote(
  dir: string,
  options: Omit<WorkspacePromoteOptions, "workspace">,
): Promise<Outcome> {
  const logs: string[] = [];
  const original = console.log;
  console.log = (line: string) => logs.push(line);
  setStartupRepo({ kind: "workspace", name: "edge", repoDir: dir });
  try {
    const { failed } = await runWorkspacePromote(
      createContext({ json: true, quiet: true }),
      { workspace: "edge", ...options },
    );
    return { data: JSON.parse(logs.join("\n")), failed };
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    return { error };
  } finally {
    setStartupRepo(undefined);
    console.log = original;
  }
}

export function item(outcome: Outcome, key: string) {
  assert(outcome.data, outcome.error?.message);
  const found = outcome.data.items.find((i) => i.key === key);
  assert(found, `${key} is in the plan`);
  return found;
}

export function sentBehavior(type: string, name: string, zone: string) {
  return PromotionItem.behavior(type, {
    id: crypto.randomUUID(),
    name,
    version: 1,
    tags: {},
    globalArguments: { zone },
    methods: {},
  });
}

export const zone = (zone: string) => ({ globalArguments: { zone } });
