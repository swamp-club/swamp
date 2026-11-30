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

import {
  DatastoreServeSectionReplySchema,
  DatastoreStatusReplySchema,
} from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createDatastoreStatusDeps,
  datastoreStatus,
  type DatastoreStatusData,
  outboxEntryStatusesOf,
} from "../../libswamp/datastores/status.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { createDatastoreStatusRenderer } from "../../presentation/renderers/datastore_status.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  requireInitializedRepoReadOnly,
  resolveDatastoreForRepo,
  v3LocationOf,
} from "../repo_context.ts";
import {
  MalformedServerReplyError,
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  ServerResponseError,
  withRemoteOptions,
} from "../remote_run.ts";
import type { DatastoreStatusResponse } from "../../serve/protocol.ts";
import { resolverEngine } from "../../domain/datastore/datastore_path_resolver.ts";
import { v3DatastoreFor } from "../../infrastructure/datastore_v3/v3_repo_context.ts";
import { readExplicitLeases } from "../../infrastructure/datastore_v3/explicit_model_leases.ts";
import type { DatastoreServeSection } from "../../libswamp/datastores/status.ts";
import { serveUpstreamAt } from "../../infrastructure/datastore_v3/serve_upstream_registry.ts";
import {
  ServeUnreachableError,
  ServeUpstreamError,
} from "../../infrastructure/datastore_v3/serve_upstream_errors.ts";
import {
  ServeFollowerBehindError,
  ServeNotLeaderError,
} from "../../domain/datastore_v3/serve_leader.ts";
import { redactServerUrl } from "../../domain/auth/server_url.ts";

const SERVE_SECTION_TIMEOUT_MS = 5_000;

/**
 * serve not answering, or refusing the caller, leaves the section out with the
 * reason; the checkout's own status never fails because of it.
 */
export async function serveSectionOf(
  request: () => Promise<DatastoreStatusResponse>,
): Promise<DatastoreServeSection> {
  try {
    const response = await request();
    const data = response.data as unknown as DatastoreStatusData;
    return {
      kind: "shown",
      explicitLeases: data.explicitLeases ?? [],
      ...(data.quarantine !== undefined ? { quarantine: data.quarantine } : {}),
      ...(data.quarantineTruncated === true
        ? { quarantineTruncated: true }
        : {}),
    };
  } catch (error) {
    if (error instanceof ServerResponseError && error.code === "unauthorized") {
      return { kind: "absent", reason: "needs admin on serve" };
    }
    if (error instanceof ServerResponseError) {
      return { kind: "absent", reason: `serve refused (${error.code})` };
    }
    if (error instanceof MalformedServerReplyError) {
      return {
        kind: "absent",
        reason: "serve sent a reply this client cannot read",
      };
    }
    return { kind: "absent", reason: "serve is unreachable" };
  }
}

/**
 * any answer serve gives an authenticated caller is reachable, including a
 * retryable refusal while a leader adopts kept leases; an unknown error is
 * thrown, never reported as health
 */
export async function serveUpstreamHealth(
  serverUrl: string,
  probe: () => Promise<unknown>,
  now: () => number = () => performance.now(),
): Promise<{ healthy: boolean; message: string; latencyMs: number }> {
  const shown = redactServerUrl(serverUrl) ?? "serve";
  const started = now();
  const latency = () => Math.round(now() - started);
  try {
    await probe();
    return {
      healthy: true,
      message: `Serve at ${shown} is reachable`,
      latencyMs: latency(),
    };
  } catch (error) {
    if (
      error instanceof ServeNotLeaderError ||
      error instanceof ServeFollowerBehindError
    ) {
      return {
        healthy: true,
        message: `Serve at ${shown} is reachable (${error.code})`,
        latencyMs: latency(),
      };
    }
    if (error instanceof ServeUnreachableError) {
      return {
        healthy: false,
        message: `Serve at ${shown} is unreachable`,
        latencyMs: latency(),
      };
    }
    if (error instanceof ServeUpstreamError) {
      return {
        healthy: false,
        message: `Serve at ${shown} refused (${error.code})`,
        latencyMs: latency(),
      };
    }
    throw error;
  }
}

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const datastoreStatusCommand = withRemoteOptions(
  new Command()
    .description("Show datastore configuration and health")
    .example("Show datastore health", "swamp datastore status")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    ),
).action(async function (options: AnyOptions) {
  const cliCtx = createContext(options as GlobalOptions, [
    "datastore",
    "status",
  ]);
  cliCtx.logger.debug("Executing datastore status command");

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<DatastoreStatusResponse>(
      { server, token },
      {
        type: "datastore.status",
        payload: {},
      },
      DatastoreStatusReplySchema,
    );
    const renderer = createDatastoreStatusRenderer(cliCtx.outputMode);
    await consumeStream(
      (async function* () {
        yield {
          kind: "completed" as const,
          data: response.data as unknown as DatastoreStatusData,
        };
      })(),
      renderer.handlers(),
    );
    return;
  }

  const { repoDir, datastoreResolver } = await requireInitializedRepoReadOnly({
    repoDir: resolveRepoDir(options.repoDir),
    outputMode: cliCtx.outputMode,
  });

  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  // a checkout written through serve reads its own copy; otherwise the
  // datastore itself.
  const resolution = resolverEngine(datastoreResolver) === "v3"
    ? await resolveDatastoreForRepo(repoDir)
    : undefined;
  const v3Location = resolution !== undefined
    ? await v3LocationOf(resolution)
    : undefined;
  // a checkout written through serve runs this here, not on serve, so it can
  // show what it saved offline.
  const serveUpstream = resolution?.serveUpstream;
  const deps = await createDatastoreStatusDeps(datastoreResolver, {
    ...(v3Location !== undefined
      ? {
        describeCommitLog: () => v3DatastoreFor(repoDir, v3Location).describe(),
        listOutboxEntries: async () =>
          outboxEntryStatusesOf(
            (await v3DatastoreFor(repoDir, v3Location).outbox.entries())
              .entries,
          ),
      }
      : {}),
    ...(serveUpstream !== undefined && v3Location !== undefined &&
        resolution !== undefined
      ? {
        // This checkout's copy, not the storage its config names.
        config: resolution.datastoreConfig,
        verifyHealth: () =>
          serveUpstreamHealth(serveUpstream.serverUrl, async () => {
            const binding = serveUpstreamAt(v3Location.path);
            if (binding === undefined) {
              throw new Error(
                "Internal error: the serve upstream is not bound",
              );
            }
            const client = binding.client();
            try {
              // bounded by the client's per-request timeout, and answered at
              // once while serve fails over
              return await client.listLocks(
                "",
                new AbortController().signal,
                { retryRefusals: false },
              );
            } finally {
              client.close();
            }
          }),
        listHeldLeases: async () =>
          (await readExplicitLeases(v3Location.path)).map((lease) => ({
            lockKey: lease.lockKey,
            fence: lease.fence,
            expiresAt: lease.expiresAt,
          })),
        serveSection: () =>
          serveSectionOf(async () => {
            const server = serveUpstream.serverUrl;
            const token = await resolveServerTokenFromOptions(server, options);
            return await requestServerResponse<DatastoreStatusResponse>(
              { server, token, timeoutMs: SERVE_SECTION_TIMEOUT_MS },
              { type: "datastore.status", payload: {} },
              DatastoreServeSectionReplySchema,
            );
          }),
      }
      : {}),
  });
  const renderer = createDatastoreStatusRenderer(cliCtx.outputMode);
  await consumeStream(datastoreStatus(ctx, deps), renderer.handlers());

  cliCtx.logger.debug("Datastore status command completed");
});
