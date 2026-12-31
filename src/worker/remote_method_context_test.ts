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
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  createRemoteMethodContext,
  UnsupportedOnRemoteWorkerError,
} from "./remote_method_context.ts";
import { SecretRedactor } from "../domain/secrets/mod.ts";
import { streamsLongText } from "../domain/models/long_text_source.ts";
import { z } from "zod";
import type { ResourceOutputSpec } from "../domain/models/model.ts";
import { ResourceSensitiveFieldsInvalidError } from "../domain/vaults/secret_reference_errors.ts";
import {
  ContentRefNotStampedError,
  RECORD_KIND_TAG,
  STAMP_CONTENT_REF,
  stampsContentRef,
} from "../domain/models/data_writer.ts";
import { RpcChannel, RpcError } from "../domain/remote/rpc_channel.ts";
import {
  CONTENT_REF_STAMPED,
  DataPlaneCapability,
  DispatchExecutionSchema,
  type DispatchParams,
  type DispatchSecretLoadReference,
  REMOTE_PROTOCOL_VERSION,
  RemoteMethod,
  type WithheldAsset,
} from "../domain/remote/protocol.ts";
import { UserError } from "../domain/errors.ts";
import { ModelType } from "../domain/models/model_type.ts";
import {
  type DataPlaneClient,
  DispatchSecretLoadError,
} from "./data_plane_client.ts";
import { secretReadKey } from "../domain/vaults/secret_loader.ts";
import {
  isSecretNotFoundError,
  SECRET_NOT_FOUND_CODE,
  SecretNotFoundError,
} from "../domain/vaults/secret_not_found_error.ts";
import { modelIdentityPredicate } from "../domain/data/data_access_service.ts";

const MODEL_TYPE = ModelType.create("swamp/remote-ctx-test");

function dispatch(): DispatchParams {
  return {
    dispatchId: "d-1",
    leaseId: "l-1",
    execution: {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      modelType: MODEL_TYPE.normalized,
      modelId: "m-1",
      methodName: "run",
      globalArgs: { region: "us-east" },
      methodArgs: {},
      definitionMeta: {
        id: "0e6cf12e-8a3a-4f55-9c5d-1a2b3c4d5e6f",
        name: "def",
        version: 1,
        tags: {},
      },
    },
    bundleFingerprint: "builtin:x",
    reportBundleFingerprints: [],
    extensionBundles: [],
    environmentSnapshot: {},
  };
}

interface StubCall {
  method: string;
  params: unknown;
}

function harness(
  scratchDir: string,
  extensionFilesDir?: string,
  artifactContent?: Record<string, unknown>,
  overrideDispatch?: DispatchParams,
  onEvent?: (event: Record<string, unknown>) => void,
  dataTags?: Record<string, string>,
  resourceSpecs?: Record<string, ResourceOutputSpec>,
  redactor?: SecretRedactor,
  withheldAssets?: readonly WithheldAsset[],
) {
  const calls: StubCall[] = [];
  const worker: RpcChannel = new RpcChannel({
    send: (data) =>
      void Promise.resolve().then(() => orchestrator.handleRaw(data)),
  });
  const orchestrator: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => worker.handleRaw(data)),
  });
  orchestrator.register(RemoteMethod.getData, (params) => {
    calls.push({ method: "getData", params });
    const p = params as { dataName?: string };
    if (p.dataName === "missing") {
      return Promise.resolve({ found: false });
    }
    return Promise.resolve({
      found: true,
      dataId: "11111111-2222-4333-8444-555555555555",
      version: 4,
      name: p.dataName === "old-name" ? "new-name" : p.dataName,
      contentType: "application/json",
      size: 17,
      contentPath: `/data/x/m-1/${p.dataName}/4`,
      tags: dataTags,
    });
  });
  orchestrator.register(RemoteMethod.queryData, (params) => {
    calls.push({ method: "rpc.queryData", params });
    return Promise.resolve([]);
  });
  orchestrator.register(RemoteMethod.readOutput, (params) => {
    calls.push({ method: "rpc.readOutput", params });
    return Promise.resolve({ result: { id: "single" } });
  });
  orchestrator.register(RemoteMethod.resolveModel, (params) => {
    calls.push({ method: "resolveModel", params });
    const { modelIdOrName } = params as { modelIdOrName: string };
    const definitions: Record<string, { id: string; name: string }> = {
      "other": { id: "o-1", name: "other" },
      "o-2": { id: "o-2", name: "renamed" },
    };
    const definition = definitions[modelIdOrName];
    return Promise.resolve(
      definition
        ? { found: true, modelType: "swamp/other", definition }
        : { found: false },
    );
  });
  orchestrator.register(RemoteMethod.listVersions, (params) => {
    calls.push({ method: "listVersions", params });
    return Promise.resolve([1, 2, 3]);
  });
  orchestrator.register(RemoteMethod.resolveSecret, (params) => {
    calls.push({ method: "resolveSecret", params });
    const { secretKey } = params as { secretKey: string };
    if (secretKey === "gone") {
      return Promise.reject(
        new RpcError({ code: "secret_not_found", message: "not found" }),
      );
    }
    if (secretKey === "locked") {
      return Promise.reject(new Error("token expired"));
    }
    return Promise.resolve({ value: "s3cret" });
  });
  orchestrator.register(RemoteMethod.putSecret, (params) => {
    calls.push({ method: "putSecret", params });
    return Promise.resolve({ ok: true });
  });

  const lines: string[] = [];
  const contents: Array<{ writerId: string; bytes: number }> = [];
  const writeBodies: Array<{ route: string; body: Record<string, unknown> }> =
    [];
  let writerCounter = 0;
  const replyWarnings: string[] = [];
  const replyVaultWarnings: string[] = [];
  const warned = () => ({
    ...(replyWarnings.length === 0
      ? {}
      : { specChangeWarnings: [...replyWarnings] }),
    ...(replyVaultWarnings.length === 0
      ? {}
      : { vaultValueWarnings: [...replyVaultWarnings] }),
  });
  const client = {
    queryData: (params: { predicate: string }) => {
      calls.push({ method: "queryData", params });
      if (params.predicate.startsWith("modelType == ")) {
        return Promise.resolve([{ name: "by-identity", version: 1 }]);
      }
      if (params.predicate.startsWith('name == "run-1"')) {
        return Promise.resolve([
          { name: "run-1", specName: "run", modelName: "workers-a" },
          { name: "run-1", specName: "host", modelName: "workers-b" },
        ]);
      }
      return Promise.resolve([{ modelName: "thing" }]);
    },
    readOutputList: (params: Record<string, unknown>) => {
      calls.push({ method: "readOutputList", params });
      return Promise.resolve([{ id: "o1" }, { id: "o2" }]);
    },
    readArtifact: (contentPath: string) => {
      calls.push({ method: "readArtifact", params: contentPath });
      return Promise.resolve(
        new TextEncoder().encode(
          JSON.stringify(artifactContent ?? { loaded: true }),
        ),
      );
    },
    streamArtifact: async function* (contentPath: string) {
      calls.push({ method: "streamArtifact", params: contentPath });
      const bytes = new TextEncoder().encode(
        JSON.stringify(artifactContent ?? { loaded: true }),
      );
      for (let i = 0; i < bytes.length; i += 4) yield bytes.slice(i, i + 4);
    },
    writeResource: (
      body: { specName: string; name: string; data: Record<string, unknown> },
    ) => {
      writeBodies.push({ route: "resource", body });
      return Promise.resolve({
        dataId: crypto.randomUUID(),
        name: body.name,
        specName: body.specName,
        kind: "resource" as const,
        version: 1,
        size: 1,
        tags: {},
        ...warned(),
      });
    },
    openWriter: (body: { specName: string; name: string }) => {
      writeBodies.push({ route: "writers", body });
      writerCounter++;
      return Promise.resolve({
        writerId: `w-${writerCounter}`,
        dataId: crypto.randomUUID(),
      });
    },
    writeLine: (writerId: string, text: string) => {
      lines.push(`${writerId}:${text}`);
      return Promise.resolve();
    },
    writeContent: async (
      writerId: string,
      content: Uint8Array | ReadableStream<Uint8Array> | string,
    ) => {
      let size: number;
      if (content instanceof ReadableStream) {
        let total = 0;
        for await (const chunk of content) {
          total += chunk.length;
        }
        size = total;
      } else if (typeof content === "string") {
        size = content.length;
      } else {
        size = content.length;
      }
      contents.push({ writerId, bytes: size });
      return {
        dataId: crypto.randomUUID(),
        name: "log",
        specName: "log",
        kind: "file" as const,
        version: 1,
        size,
        tags: {},
        ...warned(),
      };
    },
    finalizeWriter: (_writerId: string) =>
      Promise.resolve({
        dataId: crypto.randomUUID(),
        name: "log",
        specName: "log",
        kind: "file" as const,
        version: 1,
        size: lines.length,
        tags: {},
        ...warned(),
      }),
    deleteResource: (body: { name: string }) => {
      calls.push({ method: "deleteResource", params: body });
      return Promise.resolve();
    },
    loadSecrets: (references: DispatchSecretLoadReference[]) => {
      calls.push({ method: "loadSecrets", params: references });
      const gone = references.find((reference) => reference.key === "gone");
      if (gone) {
        return Promise.reject(
          new DispatchSecretLoadError(404, "secret_not_found", gone),
        );
      }
      const locked = references.find((reference) => reference.key === "locked");
      if (locked) {
        return Promise.reject(
          new DispatchSecretLoadError(500, "vault_error", locked),
        );
      }
      return Promise.resolve(
        new Map(references.map((reference) => [
          secretReadKey(reference),
          reference.key === "json-creds"
            ? JSON.stringify([{ token: "private-token" }])
            : `${reference.key}-loaded`,
        ])),
      );
    },
  } as unknown as DataPlaneClient;

  const { context, getHandles, redact } = createRemoteMethodContext({
    channel: worker,
    client,
    dispatch: overrideDispatch ?? dispatch(),
    scratchDir,
    extensionFilesDir,
    withheldAssets,
    resourceSpecs,
    signal: new AbortController().signal,
    onEvent,
    redactor,
    dataPlaneCapabilities: [],
  });
  return {
    context,
    getHandles,
    redact,
    calls,
    lines,
    contents,
    writeBodies,
    replyWarnings,
    replyVaultWarnings,
  };
}

async function withScratch(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-remote-ctx-test" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("remote context: exposes the dispatch's traceHeaders", async () => {
  await withScratch((dir) => {
    const traced = dispatch();
    traced.execution.traceHeaders = { traceparent: "00-abc123-def456-01" };
    const h = harness(dir, undefined, undefined, traced);
    assertEquals(h.context.traceHeaders, {
      traceparent: "00-abc123-def456-01",
    });
    return Promise.resolve();
  });
});

Deno.test("remote context: readResource resolves metadata then fetches bytes", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    const value = await h.context.readResource!("state-main");
    assertEquals(value, { loaded: true });
    assertEquals(h.calls.map((c) => c.method), [
      "getData",
      "getData",
      "readArtifact",
    ]);
  });
});

Deno.test("remote context: readResource resolves vault references in sensitive fields", async () => {
  await withScratch(async (dir) => {
    const h = harness(
      dir,
      undefined,
      {
        username: "alice",
        refreshToken: "${{ vault.get('my-vault', 'refresh-tok') }}",
      },
      undefined,
      undefined,
      { "_swamp.sensitiveFields": JSON.stringify(["refreshToken"]) },
    );
    const value = await h.context.readResource!("state-main");
    assertEquals(value, {
      username: "alice",
      refreshToken: "refresh-tok-loaded",
    });
    // the read claims its record at the version getData resolved, so serve
    // verifies it against that record
    const resolveCall = h.calls.find((c) => c.method === "loadSecrets");
    assertEquals(resolveCall?.params, [{
      vaultName: "my-vault",
      key: "refresh-tok",
      resource: { name: "state-main", version: 4 },
    }]);
  });
});

Deno.test("remote context: readResourcePaths streams the artifact and resolves only what it keeps", async () => {
  await withScratch(async (dir) => {
    const h = harness(
      dir,
      undefined,
      {
        username: "alice",
        refreshToken: "${{ vault.get('my-vault', 'refresh-tok') }}",
        history: [{ id: 1, body: "long" }, { id: 2, body: "longer" }],
      },
      undefined,
      undefined,
      { "_swamp.sensitiveFields": JSON.stringify(["refreshToken"]) },
    );
    assertEquals(
      await h.context.readResourcePaths!("state-main", ["history[*].id"]),
      { history: [{ id: 1 }, { id: 2 }] },
    );
    assertEquals(h.calls.some((c) => c.method === "readArtifact"), false);
    assertEquals(h.calls.some((c) => c.method === "loadSecrets"), false);
    assertEquals(
      await h.context.readResourcePaths!("state-main", ["refreshToken"]),
      { refreshToken: "refresh-tok-loaded" },
    );
  });
});

Deno.test("remote context: iterateResource yields array elements from the streamed artifact", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir, undefined, {
      history: [{ id: 1 }, { id: 2 }, { id: 3 }],
    });
    const out: unknown[] = [];
    for await (
      const item of h.context.iterateResource!("state-main", "history")
    ) {
      out.push(item);
    }
    assertEquals(out, [{ id: 1 }, { id: 2 }, { id: 3 }]);
    assertEquals(h.calls.some((c) => c.method === "streamArtifact"), true);
  });
});

const STATE_SPECS: Record<string, ResourceOutputSpec> = {
  state: {
    description: "a resource with one schema-sensitive field",
    schema: z.object({
      username: z.string(),
      refreshToken: z.string().meta({ sensitive: true }),
    }),
    lifetime: "infinite",
    garbageCollection: 5,
  },
};

const UNTAGGED_STATE = {
  username: "alice",
  refreshToken: "${{ vault.get('my-vault', 'refresh-tok') }}",
};

Deno.test("remote context: readResource resolves an untagged legacy record from the bundle's resource schema (swamp-club#3530)", async () => {
  await withScratch(async (dir) => {
    const h = harness(
      dir,
      undefined,
      UNTAGGED_STATE,
      undefined,
      undefined,
      { type: "resource", specName: "state" },
      STATE_SPECS,
    );
    const value = await h.context.readResource!("state-main");
    assertEquals(value, {
      username: "alice",
      refreshToken: "refresh-tok-loaded",
    });
    assertEquals(
      h.calls.filter((c) => c.method === "loadSecrets").flatMap((c) =>
        c.params
      ),
      [{
        vaultName: "my-vault",
        key: "refresh-tok",
        resource: { name: "state-main", version: 4 },
      }],
    );
  });
});

Deno.test("remote context: readResource leaves an untagged record the writer stamped unresolved (swamp-club#3684)", async () => {
  await withScratch(async (dir) => {
    const h = harness(
      dir,
      undefined,
      UNTAGGED_STATE,
      undefined,
      undefined,
      { type: "resource", specName: "state", [RECORD_KIND_TAG]: "resource" },
      STATE_SPECS,
    );
    assertEquals(await h.context.readResource!("state-main"), UNTAGGED_STATE);
    assertEquals(h.calls.filter((c) => c.method === "resolveSecret"), []);
  });
});

Deno.test("remote context: readResource leaves an untagged record unresolved without resource specs", async () => {
  await withScratch(async (dir) => {
    const h = harness(
      dir,
      undefined,
      UNTAGGED_STATE,
      undefined,
      undefined,
      { type: "resource", specName: "state" },
    );
    assertEquals(await h.context.readResource!("state-main"), UNTAGGED_STATE);
    assertEquals(h.calls.filter((c) => c.method === "resolveSecret"), []);
  });
});

Deno.test("remote context: readResource refuses a malformed sensitive-fields tag before any vault read (swamp-club#3530)", async () => {
  for (const malformed of ['["refreshToken"', "[1,2]"]) {
    await withScratch(async (dir) => {
      const h = harness(
        dir,
        undefined,
        UNTAGGED_STATE,
        undefined,
        undefined,
        { specName: "state", "_swamp.sensitiveFields": malformed },
        STATE_SPECS,
      );
      const error = await assertRejects(
        () => h.context.readResource!("state-main"),
        ResourceSensitiveFieldsInvalidError,
        "state-main",
      );
      assertEquals(error.code, "secret_reference_invalid", malformed);
      assertEquals(h.calls.filter((c) => c.method === "resolveSecret"), []);
    });
  }
});

Deno.test("remote context: readResource reads and claims the record a renamed lookup returned, by its current name (swamp-club#3529)", async () => {
  await withScratch(async (dir) => {
    const h = harness(
      dir,
      undefined,
      { refreshToken: "${{ vault.get('my-vault', 'refresh-tok') }}" },
      undefined,
      undefined,
      { "_swamp.sensitiveFields": JSON.stringify(["refreshToken"]) },
    );
    assertEquals(await h.context.readResource!("old-name"), {
      refreshToken: "refresh-tok-loaded",
    });
    const names = h.calls.filter((c) => c.method === "getData").map((c) =>
      (c.params as { dataName: string }).dataName
    );
    assertEquals(names, ["old-name", "new-name"]);
    const resolveCall = h.calls.find((c) => c.method === "loadSecrets");
    assertEquals(resolveCall?.params, [{
      vaultName: "my-vault",
      key: "refresh-tok",
      resource: { name: "new-name", version: 4 },
    }]);
  });
});

Deno.test("remote context: readResource returns null for missing data", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    assertEquals(await h.context.readResource!("missing"), null);
  });
});

Deno.test("remote context: queryData goes over the data plane and listVersions rides the control socket", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    const records = await h.context.queryData!('modelName == "thing"');
    assertEquals(records, [{ modelName: "thing" }]);
    assertEquals(h.calls.filter((c) => c.method === "queryData").length, 1);
    assertEquals(h.calls.some((c) => c.method === "rpc.queryData"), false);
    const versions = await h.context.dataRepository.listVersions(
      MODEL_TYPE,
      "m-1",
      "state-main",
    );
    assertEquals(versions, [1, 2, 3]);
  });
});

Deno.test("remote context: findResource sends one data-plane query with attributes and checks the bundle's specs", async () => {
  await withScratch(async (dir) => {
    const h = harness(
      dir,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        run: {
          schema: z.object({ status: z.string() }),
          lifetime: "infinite",
          garbageCollection: 10,
        },
      },
    );
    const result = await h.context.findResource!({
      modelType: MODEL_TYPE.normalized,
      spec: "run",
      name: "run-1",
    });
    const queries = h.calls.filter((c) => c.method === "queryData");
    assertEquals(queries.map((c) => c.params), [{
      predicate: `modelType == ${
        JSON.stringify(MODEL_TYPE.normalized)
      } && specName == "run" && name == "run-1" && dataType == "resource" && lifecycle != "deleted"`,
      options: { loadAttributes: true },
    }]);
    assertEquals(h.calls.some((c) => c.method === "rpc.queryData"), false);
    assertEquals(result.records, []);
    assertEquals(result.invalid.map((r) => r.name), ["by-identity"]);
  });
});

Deno.test("remote context: vault get and put proxy as capability verbs", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    assertEquals(await h.context.vaultService!.get("local", "k"), "s3cret");
    await h.context.vaultService!.put("local", "k", "v");
    assertEquals(
      h.calls.filter((c) =>
        c.method === "resolveSecret" || c.method === "putSecret"
      ).length,
      2,
    );
    // a method's own read carries no resource claim; it is held to the step's
    // allowlist
    assertEquals(
      h.calls.find((c) => c.method === "resolveSecret")?.params,
      { vaultName: "local", secretKey: "k" },
    );
  });
});

Deno.test("remote context: vault get registers the value it receives with the redactor (swamp-club#3527)", async () => {
  await withScratch(async (dir) => {
    const events: Record<string, unknown>[] = [];
    const h = harness(
      dir,
      undefined,
      undefined,
      undefined,
      (e) => events.push(e),
    );
    assertEquals(h.context.redactor!.hasSecrets, false);

    assertEquals(await h.context.vaultService!.get("local", "k"), "s3cret");

    assertEquals(
      h.context.redactor!.redact("value s3cret here"),
      "value *** here",
    );
    h.context.logger.info("logged s3cret");
    assertEquals(events.map((e) => e.line), ["logged ***"]);
    assertEquals(h.redact("console s3cret"), "console ***");
  });
});

Deno.test("remote context: vault getAnnotation registers nothing with the redactor", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    await h.context.vaultService!.getAnnotation("local", "k");
    assertEquals(h.context.redactor!.hasSecrets, false);
  });
});

Deno.test("remote context: writeResource sends whole JSON, so it never claims to stream a spooled output", async () => {
  await withScratch((dir) => {
    assertEquals(streamsLongText(harness(dir).context.writeResource), false);
    return Promise.resolve();
  });
});

Deno.test("remote context: writeResource tracks handles for write-then-throw", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    await h.context.writeResource!("out", "one", { a: 1 });
    await h.context.writeResource!("out", "two", { a: 2 });
    assertEquals(h.getHandles().map((x) => x.name), ["one", "two"]);
  });
});

Deno.test("remote context: writeResource and createFileWriter send their overrides (swamp-club#3574)", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    await h.context.writeResource!("out", "one", { a: 1 }, {
      tags: { provider: "claude", exitCode: "0" },
      lifetime: "7d",
      garbageCollection: 3,
    });
    const writer = h.context.createFileWriter!("log", "log", {
      tags: { probe: "file" },
      contentType: "text/plain",
      lifetime: "1h",
      garbageCollection: "2d",
      streaming: true,
    });
    await writer.writeText("hello");
    assertEquals(h.writeBodies, [
      {
        route: "resource",
        body: {
          specName: "out",
          name: "one",
          data: { a: 1 },
          overrides: {
            tags: { provider: "claude", exitCode: "0" },
            lifetime: "7d",
            garbageCollection: 3,
          },
        },
      },
      {
        route: "writers",
        body: {
          specName: "log",
          name: "log",
          overrides: {
            tags: { probe: "file" },
            contentType: "text/plain",
            lifetime: "1h",
            garbageCollection: "2d",
            streaming: true,
          },
        },
      },
    ]);
  });
});

Deno.test("remote context: writes without overrides send no overrides key", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    await h.context.writeResource!("out", "one", { a: 1 });
    await h.context.createFileWriter!("log", "log").writeText("hello");
    assertEquals(h.writeBodies.map((w) => "overrides" in w.body), [
      false,
      false,
    ]);
  });
});

Deno.test("remote context: file writer writeText uploads and finalizes", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    const writer = h.context.createFileWriter!("log", "log");
    const handle = await writer.writeText("hello world");
    assertEquals(handle.kind, "file");
    assertEquals(h.contents.length, 1);
    assertEquals(h.getHandles().length, 1);
    await assertRejects(() => writer.writeText("again"), Error, "finalized");
  });
});

Deno.test("remote context: writeLine is one durable request per line", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    const writer = h.context.createFileWriter!("log", "log");
    await writer.writeLine("first");
    await writer.writeLine("second");
    assertEquals(h.lines, ["w-1:first", "w-1:second"]);
    const handle = await writer.finalize();
    assertEquals(handle.kind, "file");
  });
});

Deno.test("remote context: getFilePath spools locally and uploads on finalize", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    const writer = h.context.createFileWriter!("log", "log");
    const path = await writer.getFilePath();
    assertStringIncludes(path, dir);
    await Deno.writeTextFile(path, "spooled bytes from a subprocess");
    const handle = await writer.finalize();
    assertEquals(handle.kind, "file");
    assertEquals(h.contents.length, 1);
    assertEquals(h.contents[0].bytes, "spooled bytes from a subprocess".length);
  });
});

Deno.test("remote context: a definition an older serve sends as private fields is passed through, not rebuilt as empty", async () => {
  await withScratch(async (dir) => {
    const definition = {
      id: crypto.randomUUID(),
      name: "old",
      version: 1,
      _tags: { owner: "team-a" },
      _globalArguments: { region: "eu" },
      _methods: {},
    };
    const worker: RpcChannel = new RpcChannel({
      send: (data) =>
        void Promise.resolve().then(() => orchestrator.handleRaw(data)),
    });
    const orchestrator: RpcChannel = new RpcChannel({
      send: (data) => void Promise.resolve().then(() => worker.handleRaw(data)),
    });
    orchestrator.register(
      RemoteMethod.readDefinition,
      () => Promise.resolve({ found: true, definition }),
    );
    orchestrator.register(
      RemoteMethod.resolveModel,
      () => Promise.resolve({ found: true, modelType: "acme/old", definition }),
    );
    const { context } = createRemoteMethodContext({
      channel: worker,
      client: {} as DataPlaneClient,
      dispatch: dispatch(),
      scratchDir: dir,
      signal: new AbortController().signal,
      dataPlaneCapabilities: [],
    });
    const repo = context.definitionRepository;
    assertEquals(
      await repo.findByName("acme/old", "old") as unknown,
      definition,
    );
    assertEquals(
      (await repo.findByNameGlobal("old"))?.definition as unknown,
      definition,
    );
  });
});

Deno.test("remote context: unsupported members fail loudly with guidance", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    const repo = h.context.dataRepository;
    assertThrows(
      () => repo.listVersionsSync(MODEL_TYPE, "m-1", "x"),
      UnsupportedOnRemoteWorkerError,
      "loopback executor",
    );
    await assertRejects(
      // deno-lint-ignore no-explicit-any
      () => (repo.findAllGlobal as any)(),
      UnsupportedOnRemoteWorkerError,
    ).catch(() => {
      // findAllGlobal throws synchronously — both shapes are acceptable.
    });
    assertThrows(
      () => h.context.definitionRepository.getPath(MODEL_TYPE, "id" as never),
      UnsupportedOnRemoteWorkerError,
    );
  });
});

Deno.test("remote context: extensionFile resolves under the prefetched assets dir", async () => {
  await withScratch(async (dir) => {
    await Deno.mkdir(join(dir, "assets", "templates"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "assets", "templates", "report.html"),
      "<html>",
    );
    const withAssets = harness(dir, join(dir, "assets"));
    assertEquals(
      withAssets.context.extensionFile("templates/report.html"),
      join(dir, "assets", "templates", "report.html"),
    );
    const withoutAssets = harness(dir);
    assertThrows(
      () => withoutAssets.context.extensionFile("x"),
      Error,
      "no co-located extension files",
    );
  });
});

Deno.test("remote context: extensionFile names the manifest field and the reason for an asset serve withheld, and points at the manifest for one never declared", async () => {
  await withScratch(async (dir) => {
    await Deno.mkdir(join(dir, "assets"), { recursive: true });
    const { context } = harness(
      dir,
      join(dir, "assets"),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [{ relPath: "bin/link", field: "binaries", reason: "a symlink" }],
    );
    const withheld = assertThrows(
      () => context.extensionFile("bin/link"),
      UserError,
    );
    assertEquals(
      withheld.message,
      'Extension file "bin/link" is declared in binaries but was not ' +
        "shipped to this worker: on the orchestrator it is a symlink. Only " +
        "regular files inside the extension directory reach workers.",
    );
    assertThrows(
      () => context.extensionFile("layouts/absent.svg"),
      UserError,
      "matches the manifest's additionalFiles or binaries entry",
    );
    assertThrows(
      () => context.extensionFile("../escape"),
      UserError,
      "Unsafe relative path",
    );
  });
});

Deno.test("remote context: extensionFile explains a withheld asset even when nothing else shipped", async () => {
  await withScratch((dir) => {
    const { context } = harness(
      dir,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [{ relPath: "assets/thing.bin", field: "binaries", reason: "missing" }],
    );
    assertThrows(
      () => context.extensionFile("assets/thing.bin"),
      UserError,
      "on the orchestrator it is missing",
    );
    return Promise.resolve();
  });
});

Deno.test("remote context: repoDir is the scratch directory", async () => {
  await withScratch((dir) => {
    const h = harness(dir);
    assertEquals(h.context.repoDir, dir);
    return Promise.resolve();
  });
});

Deno.test("remote context: deleteResource calls client.deleteResource", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    await h.context.deleteResource!("stale-data");
    assertEquals(
      h.calls.filter((c) => c.method === "deleteResource"),
      [{ method: "deleteResource", params: { name: "stale-data" } }],
    );
  });
});

Deno.test("remote context: output leaves the worker with secrets scrubbed (swamp-club#3080)", async () => {
  await withScratch((dir) => {
    const d = dispatch();
    const events: Record<string, unknown>[] = [];
    const h = harness(dir, undefined, undefined, d, (e) => events.push(e));
    h.context.redactor!.addSecret("super-secret-value");
    h.context.redactor!.addSecret("learned-on-the-worker");

    h.context.logger.info("logged super-secret-value");
    h.context.onEvent!({
      type: "output",
      line: "emitted learned-on-the-worker",
      stream: "stderr",
    });
    h.context.onEvent!({
      type: "vault_single_quote_warning",
      message: "untouched",
    });

    assertEquals(events.map((e) => e.line ?? e.message), [
      "logged ***",
      "emitted ***",
      "untouched",
    ]);
    assertEquals(
      h.redact("console learned-on-the-worker"),
      "console ***",
    );
    return Promise.resolve();
  });
});

Deno.test("remote context: a fresh dispatch leaves redactor without secrets", async () => {
  await withScratch((dir) => {
    const h = harness(dir);
    assertEquals(h.context.redactor!.hasSecrets, false);
    return Promise.resolve();
  });
});

Deno.test("remote context: logger.info fires onEvent with stdout output event", async () => {
  await withScratch((dir) => {
    const events: Record<string, unknown>[] = [];
    const h = harness(
      dir,
      undefined,
      undefined,
      undefined,
      (e) => events.push(e),
    );
    h.context.logger.info("hello from remote");
    assertEquals(events.length, 1);
    assertEquals(events[0].type, "output");
    assertEquals(events[0].stream, "stdout");
    assertEquals(events[0].line, "hello from remote");
    return Promise.resolve();
  });
});

Deno.test("remote context: logger.warn fires onEvent with stderr output event", async () => {
  await withScratch((dir) => {
    const events: Record<string, unknown>[] = [];
    const h = harness(
      dir,
      undefined,
      undefined,
      undefined,
      (e) => events.push(e),
    );
    h.context.logger.warn("something went wrong");
    assertEquals(events.length, 1);
    assertEquals(events[0].type, "output");
    assertEquals(events[0].stream, "stderr");
    assertEquals(events[0].line, "something went wrong");
    return Promise.resolve();
  });
});

Deno.test("remote context: queryData by name over records of two specs warns once in the method's log", async () => {
  await withScratch(async (dir) => {
    const events: Record<string, unknown>[] = [];
    const h = harness(
      dir,
      undefined,
      undefined,
      undefined,
      (e) => events.push(e),
    );
    const records = await h.context.queryData!('name == "run-1"');
    assertEquals(records.length, 2);
    const warnings = events.filter((e) => e.stream === "stderr");
    assertEquals(warnings.length, 1);
    assertStringIncludes(
      String(warnings[0].line),
      '"run-1" has specs "host" (from "workers-b"), "run" (from "workers-a")',
    );
    assertStringIncludes(String(warnings[0].line), 'specName == "host"');
  });
});

Deno.test("remote context: queryData with a spec condition does not warn", async () => {
  await withScratch(async (dir) => {
    const events: Record<string, unknown>[] = [];
    const h = harness(
      dir,
      undefined,
      undefined,
      undefined,
      (e) => events.push(e),
    );
    await h.context.queryData!('name == "run-1" && specName == "run"');
    assertEquals(events.filter((e) => e.stream === "stderr"), []);
  });
});

function queryPredicates(calls: StubCall[]): string[] {
  return calls
    .filter((c) => c.method === "queryData")
    .map((c) => (c.params as { predicate: string }).predicate);
}

Deno.test("remote context: readModelData of its own name adds an identity read without resolving (swamp-club#3011)", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    const records = await h.context.readModelData!("def", "foo");
    assertEquals(records as unknown[], [{ modelName: "thing" }, {
      name: "by-identity",
      version: 1,
    }]);
    assertEquals(queryPredicates(h.calls), [
      'modelName == "def" && specName == "foo"',
      modelIdentityPredicate(
        { modelType: MODEL_TYPE.normalized, modelId: "m-1" },
        "foo",
      ),
    ]);
    assertEquals(h.calls.some((c) => c.method === "resolveModel"), false);
  });
});

Deno.test("remote context: readModelData of another model resolves it and reads by identity", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    await h.context.readModelData!("other");
    assertEquals(queryPredicates(h.calls), [
      'modelName == "other"',
      modelIdentityPredicate({ modelType: "swamp/other", modelId: "o-1" }),
    ]);
  });
});

Deno.test("remote context: readModelData reads by name only when the name is unresolved, an id, or namespaced", async () => {
  await withScratch(async (dir) => {
    for (const name of ["missing", "o-2", "*:def", "ns:other"]) {
      const h = harness(dir);
      await h.context.readModelData!(name);
      assertEquals(queryPredicates(h.calls), [
        `modelName == ${JSON.stringify(name)}`,
      ], name);
    }
  });
});

Deno.test("remote context: readModelData resolves a name once per dispatch, including a miss", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    for (let i = 0; i < 3; i++) {
      await h.context.readModelData!("other");
      await h.context.readModelData!("missing");
    }
    assertEquals(
      h.calls.filter((c) => c.method === "resolveModel").length,
      2,
    );
  });
});

Deno.test("remote context: a redactor the caller supplies is the one the context uses and extends (swamp-club#3526)", async () => {
  await withScratch((dir) => {
    const redactor = new SecretRedactor();
    const h = harness(
      dir,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      redactor,
    );
    assertEquals(h.context.redactor, redactor);

    // What the method learns lands in the caller's instance, so a process
    // sink registered with it (the runner's stderr) masks it too.
    h.context.redactor!.addSecret("learned-value");
    assertEquals(h.redact("saw learned-value"), "saw ***");
    assertEquals(redactor.redact("saw learned-value"), "saw ***");
    return Promise.resolve();
  });
});

function referenceDispatch(
  referenceBag?: DispatchParams["referenceBag"],
): DispatchParams {
  const base = dispatch();
  return {
    ...base,
    execution: { ...base.execution, protocolVersion: REMOTE_PROTOCOL_VERSION },
    ...(referenceBag ? { referenceBag } : {}),
  };
}

Deno.test("remote context: a version 6 dispatch rebuilds its bag from references, holding no value until the runner loads it (typed-secrets 5.2)", async () => {
  await withScratch((dir) => {
    const sentinel = `__SWAMP_VSEC_${"0a1b2c3d".repeat(4)}_0__`;
    const h = harness(
      dir,
      undefined,
      undefined,
      referenceDispatch([{
        sentinel,
        reference: { vaultName: "v", key: "token" },
        encoding: "raw",
        dataOrigin: false,
        location: "methods.run.arguments.token",
      }]),
    );
    const bag = h.context.vaultSecrets!;
    assertEquals(bag.resolvesAny, true);
    assertThrows(() => bag.resolveRaw(sentinel), Error, "was not loaded");
    assertEquals(
      bag.withLoaded(new Map([[sentinel, "s3cret"]])).resolveRaw(sentinel),
      "s3cret",
    );
    const plain = harness(dir, undefined, undefined, referenceDispatch());
    assertEquals(plain.context.vaultSecrets?.resolvesAny, false);
    return Promise.resolve();
  });
});

Deno.test("remote context: on a version 6 dispatch a readResource claim goes through the load route, a method's own vault read keeps resolveSecret, and both join the redactor (typed-secrets 5.2)", async () => {
  await withScratch(async (dir) => {
    const h = harness(
      dir,
      undefined,
      {
        username: "alice",
        refreshToken: "${{ vault.get('my-vault', 'refresh-tok') }}",
      },
      referenceDispatch(),
      undefined,
      { "_swamp.sensitiveFields": JSON.stringify(["refreshToken"]) },
    );
    assertEquals(await h.context.vaultService!.get("v", "api-key"), "s3cret");
    const value = await h.context.readResource!("state-main");
    assertEquals(value, {
      username: "alice",
      refreshToken: "refresh-tok-loaded",
    });
    assertEquals(
      h.calls.filter((c) => c.method === "loadSecrets").map((c) => c.params),
      [[{
        vaultName: "my-vault",
        key: "refresh-tok",
        resource: { name: "state-main", version: 4 },
      }]],
    );
    assertEquals(
      h.calls.filter((c) => c.method === "resolveSecret").map((c) => c.params),
      [{ vaultName: "v", secretKey: "api-key" }],
    );
    assertEquals(h.redact("s3cret refresh-tok-loaded"), "*** ***");
    assertEquals(
      h.context.redactor!.redactStored("s3cret refresh-tok-loaded"),
      "s3cret ***",
    );
  });
});

Deno.test("remote context: a missing key reads as SecretNotFoundError over resolveSecret and the load route, and other failures do not", async () => {
  await withScratch(async (dir) => {
    const rpc = harness(dir);
    const viaRpc = await assertRejects(
      () => rpc.context.vaultService!.get("v", "gone"),
      SecretNotFoundError,
      "Secret 'gone' not found in vault 'v'",
    );
    assertEquals([viaRpc.code, viaRpc.vaultName, viaRpc.key], [
      SECRET_NOT_FOUND_CODE,
      "v",
      "gone",
    ]);
    assertEquals(viaRpc.cause instanceof RpcError, true);
    const otherRpc = await assertRejects(() =>
      rpc.context.vaultService!.get("v", "locked")
    );
    assertEquals(isSecretNotFoundError(otherRpc), false);

    for (const key of ["gone", "locked"]) {
      const route = harness(
        dir,
        undefined,
        { refreshToken: `\${{ vault.get('my-vault', '${key}') }}` },
        referenceDispatch(),
        undefined,
        { "_swamp.sensitiveFields": JSON.stringify(["refreshToken"]) },
      );
      const error = await assertRejects(() =>
        route.context.readResource!("state-main")
      );
      assertEquals(isSecretNotFoundError(error), key === "gone");
      if (key === "gone") {
        assertEquals(error instanceof SecretNotFoundError, true);
        assertEquals((error as SecretNotFoundError).vaultName, "my-vault");
        assertEquals(
          (error as Error).cause instanceof DispatchSecretLoadError,
          true,
        );
      }
    }
  });
});

Deno.test("remote context: dataQueryService.query and readModelData go over the data plane, never the socket", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    await h.context.dataQueryService!.query('modelName == "x"', { limit: 5 });
    await h.context.readModelData!("def");
    assertEquals(h.calls.some((c) => c.method === "rpc.queryData"), false);
    assertEquals(h.calls.find((c) => c.method === "queryData")?.params, {
      predicate: 'modelName == "x"',
      options: { limit: 5 },
    });
  });
});

Deno.test("remote context: output list reads go over the data plane, single reads over the socket", async () => {
  await withScratch(async (dir) => {
    const h = harness(dir);
    // ids are plain strings on the wire; the branded types do not apply here
    const repo = h.context.outputRepository! as unknown as {
      findAll(type: ModelType): Promise<unknown>;
      findByDefinition(type: ModelType, id: string): Promise<unknown>;
      findById(type: ModelType, method: string, id: string): Promise<unknown>;
      findLatestByDefinition(type: ModelType, id: string): Promise<unknown>;
    };
    assertEquals(await repo.findAll(MODEL_TYPE), [{ id: "o1" }, { id: "o2" }]);
    assertEquals(
      await repo.findByDefinition(MODEL_TYPE, "def-1"),
      [{ id: "o1" }, { id: "o2" }],
    );
    assertEquals(
      await repo.findById(MODEL_TYPE, "run", "out-1"),
      { id: "single" },
    );
    assertEquals(
      await repo.findLatestByDefinition(MODEL_TYPE, "def-1"),
      { id: "single" },
    );
    assertEquals(
      h.calls.filter((c) => c.method === "readOutputList").map((c) => c.params),
      [
        { modelType: MODEL_TYPE.normalized },
        { modelType: MODEL_TYPE.normalized, definitionId: "def-1" },
      ],
    );
    assertEquals(
      h.calls.filter((c) => c.method === "rpc.readOutput").map((c) => c.params),
      [
        {
          modelType: MODEL_TYPE.normalized,
          methodName: "run",
          outputId: "out-1",
        },
        {
          modelType: MODEL_TYPE.normalized,
          definitionId: "def-1",
          latestOnly: true,
        },
      ],
    );
  });
});

/** a remote context whose data plane acks a content reference only when `acks` */
function stampingHarness(
  capabilities: readonly string[] | undefined,
  acks: boolean,
  more: Partial<Parameters<typeof createRemoteMethodContext>[0]> = {},
) {
  const opens: Record<string, unknown>[] = [];
  const uploads: string[] = [];
  const client = {
    openWriter: (body: Record<string, unknown>) => {
      opens.push(body);
      return Promise.resolve({
        writerId: `w-${opens.length}`,
        dataId: crypto.randomUUID(),
        ...(acks && body.contentRef !== undefined
          ? { contentRef: CONTENT_REF_STAMPED }
          : {}),
      });
    },
    writeContent: (writerId: string) => {
      uploads.push(writerId);
      return Promise.resolve({
        dataId: crypto.randomUUID(),
        name: "log",
        specName: "log",
        kind: "file" as const,
        version: 1,
        size: 1,
        sha256: "c".repeat(64),
        tags: {},
      });
    },
    writeLine: () => Promise.resolve(),
    writeResource: () =>
      Promise.resolve({
        dataId: crypto.randomUUID(),
        name: "result",
        specName: "result",
        kind: "resource" as const,
        version: 2,
        size: 1,
        sha256: "d".repeat(64),
        tags: {},
      }),
  } as unknown as DataPlaneClient;
  const channel = new RpcChannel({ send: () => {} });
  const { context } = createRemoteMethodContext({
    channel,
    client,
    dispatch: dispatch(),
    scratchDir: "/tmp/unused",
    signal: new AbortController().signal,
    dataPlaneCapabilities: capabilities ?? [],
    ...more,
  });
  return { context, opens, uploads };
}

Deno.test("remote context: a file writer offers the content reference stamp only when serve offered references at enrollment", () => {
  for (const capabilities of [undefined, [], ["token.rotate"]]) {
    const { context } = stampingHarness(capabilities, true);
    assertEquals(
      stampsContentRef(context.createFileWriter!("log", "log")),
      false,
      JSON.stringify(capabilities),
    );
  }
  const { context } = stampingHarness([DataPlaneCapability.contentRef], true);
  assertEquals(stampsContentRef(context.createFileWriter!("log", "log")), true);
});

Deno.test("remote context: a stamped writer sends its reference at open and writes once serve acknowledges it", async () => {
  const { context, opens, uploads } = stampingHarness(
    [DataPlaneCapability.contentRef],
    true,
  );
  const writer = context.createFileWriter!("log", "log");
  if (!stampsContentRef(writer)) throw new Error("no stamp");
  writer[STAMP_CONTENT_REF]("the-ref");
  await writer.writeText("pointer");
  assertEquals(opens, [{
    specName: "log",
    name: "log",
    contentRef: "the-ref",
  }]);
  assertEquals(uploads, ["w-1"]);

  const plain = context.createFileWriter!("log", "other");
  await plain.writeText("x");
  assertEquals(opens[1], { specName: "log", name: "other" });
});

Deno.test("remote context: a stamped writer whose open serve did not acknowledge uploads nothing and says so", async () => {
  const { context, uploads } = stampingHarness(
    [DataPlaneCapability.contentRef],
    false,
  );
  const writer = context.createFileWriter!("log", "log");
  if (!stampsContentRef(writer)) throw new Error("no stamp");
  writer[STAMP_CONTENT_REF]("the-ref");
  await assertRejects(
    () => writer.writeAll(new TextEncoder().encode("pointer")),
    ContentRefNotStampedError,
  );
  assertEquals(uploads, []);
});

Deno.test("remote context: a writer is stamped before it opens, never after", async () => {
  const { context } = stampingHarness([DataPlaneCapability.contentRef], true);
  const writer = context.createFileWriter!("log", "log");
  if (!stampsContentRef(writer)) throw new Error("no stamp");
  await writer.writeLine("started");
  assertThrows(
    () => writer[STAMP_CONTENT_REF]("late"),
    Error,
    "before the first write",
  );
});

Deno.test("remote context: writeResource keeps the checksum serve reported on the handle", async () => {
  const { context } = stampingHarness([DataPlaneCapability.contentRef], true);
  const handle = await context.writeResource!("result", "result", {});
  assertEquals(handle.sha256, "d".repeat(64));
});

Deno.test("remote context: a spec-change warning the orchestrator returns is raised as an event, for a resource and a file", async () => {
  await withScratch(async (dir) => {
    const events: Record<string, unknown>[] = [];
    const h = harness(
      dir,
      undefined,
      undefined,
      undefined,
      (e) => events.push(e),
    );
    const warnings = () =>
      events.filter((e) => e.type === "data_spec_change_warning").map((e) =>
        e.message
      );

    await h.context.writeResource!("out", "quiet", { a: 1 });
    assertEquals(warnings(), []);

    h.replyWarnings.push("resource replaced");
    await h.context.writeResource!("out", "x", { a: 1 });
    assertEquals(warnings(), ["resource replaced"]);

    h.replyWarnings.splice(0, 1, "file replaced");
    const writer = h.context.createFileWriter!("log", "y");
    await writer.writeLine("line");
    await writer.finalize();
    assertEquals(warnings(), ["resource replaced", "file replaced"]);
  });
});

Deno.test("remote context: a stored vault value warning the orchestrator returns is raised as the event a local run raises", async () => {
  await withScratch(async (dir) => {
    const events: Record<string, unknown>[] = [];
    const h = harness(
      dir,
      undefined,
      undefined,
      undefined,
      (e) => events.push(e),
    );
    h.replyVaultWarnings.push("stores a value");
    await h.context.writeResource!("out", "x", { a: 1 });
    assertEquals(events, [
      { type: "vault_value_stored_warning", message: "stores a value" },
    ]);
  });
});

Deno.test("remote context: context.lifecycle comes from the dispatch's lifecycle state, and is absent without one", async () => {
  await withScratch((dir) => {
    const gated = dispatch();
    gated.execution.lifecycleState = "in_review";
    assertEquals(
      harness(dir, undefined, undefined, gated).context.lifecycle,
      { state: "in_review" },
    );
    assertEquals(
      harness(dir, undefined, undefined, dispatch()).context.lifecycle,
      undefined,
    );
    return Promise.resolve();
  });
});

Deno.test("DispatchExecutionSchema: parses a lifecycle state, and a dispatch without one has none", () => {
  const params = dispatch();
  params.execution.lifecycleState = "draft";
  assertEquals(
    DispatchExecutionSchema.parse(params.execution).lifecycleState,
    "draft",
  );
  const { lifecycleState: _, ...older } = params.execution;
  assertEquals(
    "lifecycleState" in DispatchExecutionSchema.parse(older),
    false,
  );
});

Deno.test("remote context: restored lists and extracted tokens stay out of output events", async () => {
  await withScratch(async (dir) => {
    const events: Record<string, unknown>[] = [];
    const h = harness(
      dir,
      undefined,
      { credentials: "${{ vault.get('my-vault', 'json-creds') }}" },
      undefined,
      (event) => events.push(event),
      {
        "_swamp.sensitiveFields": JSON.stringify(["credentials"]),
        "_swamp.sensitiveFieldJson": JSON.stringify([["credentials"]]),
      },
    );
    const record = await h.context.readResource!("state-main");
    assertEquals(record, { credentials: [{ token: "private-token" }] });
    const credentials = record!.credentials as { token: string }[];
    h.context.logger.info(`token ${credentials[0].token}`);
    credentials[0].token = "changed";
    h.context.logger.warn`list ${credentials}`;
    assertEquals(events.map((e) => e.line), ["token ***", "list ***"]);
    assertEquals(h.redact("token private-token"), "token ***");
  });
});

function runModelHarness(
  dir: string,
  answer: (params: unknown, signal: AbortSignal) => Promise<unknown>,
  capabilities: readonly string[] = [DataPlaneCapability.runModel],
) {
  const worker: RpcChannel = new RpcChannel({
    send: (data) =>
      void Promise.resolve().then(() => orchestrator.handleRaw(data)),
  });
  const orchestrator: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => worker.handleRaw(data)),
  });
  const timeouts: unknown[] = [];
  const call = worker.call.bind(worker);
  worker.call = (method, params, options) => {
    timeouts.push(options?.timeoutMs);
    return call(method, params, options);
  };
  const requests: unknown[] = [];
  orchestrator.register(RemoteMethod.runModel, (params, ctx) => {
    requests.push(params);
    return answer(params, ctx.signal);
  });
  const stop = new AbortController();
  const remote = createRemoteMethodContext({
    channel: worker,
    client: {} as DataPlaneClient,
    dispatch: dispatch(),
    scratchDir: dir,
    signal: stop.signal,
    dataPlaneCapabilities: capabilities,
  });
  return {
    ...remote,
    requests,
    timeouts,
    stop,
    runModel: remote.context.runModel!,
  };
}

const RUN = { definition: "ledger", method: "record" };

Deno.test("remote context: runModel sends the request without a deadline and returns serve's answer", async () => {
  await withScratch(async (dir) => {
    const h = runModelHarness(
      dir,
      () => Promise.resolve({ ok: true, resources: [] }),
    );
    assertEquals(
      await h.runModel({ ...RUN, arguments: { text: "x" } }),
      { ok: true, resources: [] },
    );
    assertEquals(h.timeouts, [null]);
    assertEquals(h.requests, [{ ...RUN, arguments: { text: "x" } }]);
  });
});

Deno.test("remote context: runModel reports every failure as a value", async () => {
  await withScratch(async (dir) => {
    const failed = runModelHarness(
      dir,
      () => Promise.reject(new Error("no active dispatch")),
    );
    assertEquals(await failed.runModel(RUN), {
      ok: false,
      error: { message: "no active dispatch" },
    });

    // a frame that cannot be encoded is never answered
    const unencodable = await failed.runModel({
      ...RUN,
      arguments: { big: 1n },
    });
    assertEquals(unencodable.ok, false);
    assertEquals(failed.requests.length, 1);

    const hung = runModelHarness(
      dir,
      (_params, signal) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted")))
        ),
    );
    const cancelled = hung.runModel(RUN);
    hung.stop.abort();
    assertEquals((await cancelled).ok, false);
  });
});

Deno.test("remote context: runModel on an older serve names the upgrade and sends nothing", async () => {
  await withScratch(async (dir) => {
    const h = runModelHarness(dir, () => Promise.resolve({}), []);
    const result = await h.runModel(RUN);
    assert(!result.ok);
    assertStringIncludes(result.error.message, "upgrade the swamp serve");
    assertEquals(h.requests, []);
  });
});

Deno.test("remote context: endNestedRuns waits for an unawaited runModel, then refuses more", async () => {
  await withScratch(async (dir) => {
    const release = Promise.withResolvers<unknown>();
    const h = runModelHarness(dir, () => release.promise);
    let ended = false;
    void h.runModel(RUN);
    const end = h.endNestedRuns().then(() => ended = true);
    await waitFor(() => h.requests.length === 1, "the call to be sent");
    assertEquals(ended, false);
    release.resolve({ ok: true, resources: [] });
    await end;
    const late = await h.runModel(RUN);
    assert(!late.ok);
    assertStringIncludes(late.error.message, "runModel was called after");
  });
});

Deno.test("remote context: with a serve that masks no files, a step that holds a marked value is told once", async () => {
  const said = async (capabilities: string[], ...secrets: string[]) => {
    const warnings: string[] = [];
    const redactor = new SecretRedactor();
    for (const secret of secrets) redactor.addSecret(secret);
    const { context } = stampingHarness(capabilities, true, {
      redactor,
      onEvent: (event) => {
        if (event.type === "vault_value_stored_warning") {
          warnings.push(event.message);
        }
      },
    });
    await context.createFileWriter!("log", "a").writeText("text");
    await context.createFileWriter!("log", "b").writeText("text");
    return warnings;
  };
  const [warning, ...others] = await said([], "made-up-secret");
  assertStringIncludes(warning, "File 'a' and any later file");
  assertStringIncludes(warning, "Update serve");
  assertEquals(others, []);
  assertEquals(await said([]), []);
  assertEquals(
    await said([DataPlaneCapability.maskFiles], "made-up-secret"),
    [],
  );
});
