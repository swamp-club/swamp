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

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  outputLogStream,
  SHELL_MODEL_TYPE,
  shellModel,
  STORED_LOG_PAST_BYTES,
} from "../src/domain/models/command/shell/shell_model.ts";
import {
  CONTENT_REF_TAG,
  formatStoredLog,
  readRef,
  resolveLog,
} from "../src/domain/data/log_content_ref.ts";
import { DataPlane } from "../src/serve/data_plane.ts";
import { DispatchRegistry } from "../src/serve/dispatch_registry.ts";
import { BundleRegistry } from "../src/serve/bundle_registry.ts";
import { CapabilityService } from "../src/serve/capability_service.ts";
import type { VaultService } from "../src/domain/vaults/vault_service.ts";
import { DataPlaneClient } from "../src/worker/data_plane_client.ts";
import { createRemoteMethodContext } from "../src/worker/remote_method_context.ts";
import { RpcChannel } from "../src/domain/remote/rpc_channel.ts";
import {
  DataPlaneCapability,
  type DispatchParams,
  REMOTE_PROTOCOL_VERSION,
} from "../src/domain/remote/protocol.ts";
import { type ServeRepo, withServeRepo } from "./serve_request_harness.ts";

await initializeLogging({});

const WORKER = "w-shell";
const BEHAVIOR = "remote-shell";

interface RemoteRun {
  error?: unknown;
  storedLog: Uint8Array;
  logTags: Record<string, string>;
  logVersions: number[];
  resultId: string;
  resultName: string;
  resultVersion: number;
  resultChecksum?: string;
  resultStderr: string;
  todaysLog: Uint8Array;
  resolvedLog(): Promise<Uint8Array>;
}

/** what a serve that predates references does with an open: drops the field, acks nothing */
async function asReleasedLeaderOpen(request: Request): Promise<Request> {
  if (
    request.method !== "POST" || !new URL(request.url).pathname.endsWith(
      "/data/writers",
    )
  ) return request;
  const body = await request.json();
  delete body.contentRef;
  return new Request(request.url, {
    method: "POST",
    headers: request.headers,
    body: JSON.stringify(body),
  });
}

/** a shell run on a worker context whose writes go through serve's data plane */
async function runRemoteShell(
  repo: ServeRepo,
  stdout: string,
  options: {
    capabilities: readonly string[];
    releasedLeader?: boolean;
    stderr?: string;
  },
): Promise<RemoteRun> {
  const modelId = crypto.randomUUID();
  const dispatchId = `d-${crypto.randomUUID()}`;
  const dispatches = new DispatchRegistry();
  dispatches.register({
    workerName: WORKER,
    dispatchId,
    leaseId: `l-${dispatchId}`,
    modelDef: shellModel,
    modelType: SHELL_MODEL_TYPE,
    modelId,
    methodName: "execute",
    definitionName: BEHAVIOR,
    definitionTags: {},
  });
  // the shell result declares no sensitive field, so the vault is never used
  const noVault = () => Promise.resolve({} as VaultService);
  const plane = new DataPlane({
    repoDir: repo.repoDir,
    repoContext: repo.repoContext,
    sessions: {
      verify: (credential) =>
        credential === WORKER ? { workerId: WORKER, dispatchId } : null,
    },
    dispatches,
    bundles: new BundleRegistry(),
    workerReads: new CapabilityService({
      repoDir: repo.repoDir,
      repoContext: repo.repoContext,
      dispatches,
      createVaultService: noVault,
    }),
    createVaultService: noVault,
  });
  const client = new DataPlaneClient({
    baseUrl: "http://dataplane/",
    credential: () => WORKER,
    fetchImpl: async (input, init) => {
      let request = new Request(input, init);
      if (options.releasedLeader) request = await asReleasedLeaderOpen(request);
      const response = await plane.handle(request);
      if (!response || !options.releasedLeader) {
        return response ?? new Response("Not found", { status: 404 });
      }
      if (!new URL(request.url).pathname.endsWith("/data/writers")) {
        return response;
      }
      const reply = await response.json();
      delete reply.contentRef;
      return Response.json(reply, { status: response.status });
    },
  });
  const worker: RpcChannel = new RpcChannel({
    send: (data) =>
      void Promise.resolve().then(() => orchestrator.handleRaw(data)),
  });
  const orchestrator: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => worker.handleRaw(data)),
  });
  const scratchDir = await Deno.makeTempDir({ prefix: "swamp-remote-shell-" });
  try {
    const outFile = join(scratchDir, "stdout.bin");
    const errFile = join(scratchDir, "stderr.bin");
    await Deno.writeTextFile(outFile, stdout);
    await Deno.writeTextFile(errFile, options.stderr ?? "");
    const params: DispatchParams = {
      dispatchId,
      leaseId: `l-${dispatchId}`,
      execution: {
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        modelType: SHELL_MODEL_TYPE.normalized,
        modelId,
        methodName: "execute",
        globalArgs: {},
        methodArgs: {},
        definitionMeta: {
          id: crypto.randomUUID(),
          name: BEHAVIOR,
          version: 1,
          tags: {},
        },
      },
      bundleFingerprint: "builtin:command/shell",
      reportBundleFingerprints: [],
      extensionBundles: [],
      environmentSnapshot: {},
    };
    const { context } = createRemoteMethodContext({
      channel: worker,
      client,
      dispatch: params,
      scratchDir,
      resourceSpecs: shellModel.resources,
      signal: new AbortController().signal,
      dataPlaneCapabilities: options.capabilities,
    });
    let error: unknown;
    try {
      await shellModel.methods.execute.execute(
        { run: `cat '${outFile}'; cat '${errFile}' >&2` },
        context,
      );
    } catch (e) {
      error = e;
    }
    plane.releaseDispatch(dispatchId);

    const data = repo.repoContext.unifiedDataRepo;
    const found = await data.findByName(SHELL_MODEL_TYPE, modelId, "result");
    if (found === null) throw error ?? new Error("the run wrote no result");
    const result = found;
    const log = (await data.findByName(SHELL_MODEL_TYPE, modelId, "log"))!;
    const parsed = JSON.parse(
      new TextDecoder().decode(
        (await data.getStoredContent(
          SHELL_MODEL_TYPE,
          modelId,
          "result",
          result.version,
        ))!,
      ),
    );
    const storedLog = (await data.getStoredContent(
      SHELL_MODEL_TYPE,
      modelId,
      "log",
      log.version,
    ))!;
    return {
      error,
      storedLog,
      logTags: log.tags,
      logVersions: await data.listVersions(SHELL_MODEL_TYPE, modelId, "log"),
      resultId: result.id,
      resultName: result.name,
      resultVersion: result.version,
      resultChecksum: result.checksum,
      resultStderr: parsed.stderr,
      todaysLog: await new Response(
        outputLogStream(parsed.stdout, parsed.stderr),
      ).bytes(),
      resolvedLog: async () =>
        await new Response(
          (await resolveLog(
            {
              type: SHELL_MODEL_TYPE,
              modelId,
              tags: log.tags,
              stored: storedLog,
            },
            data,
          )).stream(),
        ).bytes(),
    };
  } finally {
    await Deno.remove(scratchDir, { recursive: true }).catch(() => {});
  }
}

const POSIX = Deno.build.os !== "windows";
const LARGE = `${'é€😀 \\ "q"\n'.repeat(8000)}tail`;

Deno.test({
  name:
    "remote shell: a worker run past 64 KiB through a serve offering references stores the reference log, resolving to today's bytes",
  ignore: !POSIX,
  fn: async () => {
    await withServeRepo(async (repo) => {
      assert(
        new TextEncoder().encode(LARGE).byteLength > STORED_LOG_PAST_BYTES,
      );
      const run = await runRemoteShell(repo, LARGE, {
        capabilities: [DataPlaneCapability.contentRef],
        stderr: "warned",
      });
      assertEquals(run.error, undefined);
      const ref = readRef(run.logTags);
      assert(ref !== undefined, "the log carries no content reference");
      assertEquals(ref.dataId, run.resultId);
      assertEquals(ref.name, run.resultName);
      assertEquals(ref.version, run.resultVersion);
      assertEquals(ref.sha256, run.resultChecksum);
      assertEquals(ref.modelType, SHELL_MODEL_TYPE.normalized);
      assertEquals(ref.logicalSize, run.todaysLog.byteLength);
      assertEquals(
        run.storedLog,
        formatStoredLog(ref, run.resultStderr, BEHAVIOR),
      );
      assertEquals(await run.resolvedLog(), run.todaysLog);
    });
  },
});

Deno.test({
  name:
    "remote shell: with a serve that offers no references the worker writes today's whole log",
  ignore: !POSIX,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const run = await runRemoteShell(repo, LARGE, { capabilities: [] });
      assertEquals(run.error, undefined);
      assertEquals(Object.hasOwn(run.logTags, CONTENT_REF_TAG), false);
      assertEquals(run.storedLog, run.todaysLog);
    });
  },
});

Deno.test({
  name:
    "remote shell: a leader that drops the reference at open leaves one log version holding today's whole log",
  ignore: !POSIX,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const run = await runRemoteShell(repo, LARGE, {
        capabilities: [DataPlaneCapability.contentRef],
        releasedLeader: true,
      });
      assertEquals(run.error, undefined);
      assertEquals(Object.hasOwn(run.logTags, CONTENT_REF_TAG), false);
      assertEquals(run.storedLog, run.todaysLog);
      assertEquals(run.logVersions, [1]);
    });
  },
});
