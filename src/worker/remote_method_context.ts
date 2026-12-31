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
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import type {
  DataHandle,
  DataWriter,
  MethodContext,
  ResourceOutputSpec,
  RunModelOptions,
  RunModelResult,
} from "../domain/models/model.ts";
import {
  coerceModelType,
  ModelType,
  type ModelTypeInput,
} from "../domain/models/model_type.ts";
import {
  markModelWording,
  wordedError,
  wordedText,
} from "../domain/behavior_wording.ts";
import type { UnifiedDataRepository } from "../domain/data/repositories.ts";
import type { Data } from "../domain/data/data.ts";
import { createDataId, generateDataId } from "../domain/data/data_id.ts";
import {
  parseNamespacedModelName,
  SOLO_NAMESPACE,
} from "../domain/data/namespace.ts";
import {
  mergeModelData,
  modelIdentityPredicate,
} from "../domain/data/data_access_service.ts";
import type { DataRecord } from "../domain/data/data_record.ts";
import {
  type FindResourceQuery,
  findResources,
} from "../domain/data/resource_lookup.ts";
import {
  Definition,
  type DefinitionData,
} from "../domain/definitions/definition.ts";
import type { DefinitionRepository } from "../domain/definitions/repositories.ts";
import type { OutputRepository } from "../domain/models/repositories.ts";
import type { DataQueryService } from "../domain/data/data_query_service.ts";
import type { VaultService } from "../domain/vaults/vault_service.ts";
import {
  ContentRefNotStampedError,
  type ContentRefStamping,
  createResourceIterator,
  createResourcePathReader,
  createResourceReader,
  STAMP_CONTENT_REF,
} from "../domain/models/data_writer.ts";
import { wrapLoggerWithOutput } from "../domain/models/in_process_executor.ts";
import {
  logSpecCollisionWarning,
  specCollisionsForPredicate,
} from "../domain/data/spec_collision.ts";
import { SecretRedactor } from "../domain/secrets/mod.ts";
import { VaultSecretBag } from "../domain/vaults/vault_secret_bag.ts";
import { createExtensionCelEnvironment } from "../infrastructure/cel/cel_evaluator.ts";
import type { RpcChannel } from "../domain/remote/rpc_channel.ts";
import { markErrorPaths, UserError } from "../domain/errors.ts";
import { resolveExtensionFile } from "../domain/extensions/extension_file_resolver.ts";
import {
  CONTENT_REF_STAMPED,
  DataPlaneCapability,
  type DispatchParams,
  type GetDataResult,
  RemoteMethod,
  type WithheldAsset,
} from "../domain/remote/protocol.ts";
import { SecretLoader, secretReadKey } from "../domain/vaults/secret_loader.ts";
import {
  isSecretNotFoundError,
  SecretNotFoundError,
} from "../domain/vaults/secret_not_found_error.ts";
import type { DataPlaneClient, RemoteDataHandle } from "./data_plane_client.ts";

const logger = getSwampLogger(["worker", "method-context"]);

export class UnsupportedOnRemoteWorkerError extends Error {
  constructor(member: string) {
    super(
      `${member} is not supported on a remote worker — it has no proxied ` +
        "capability verb (see design/enablers/remote-execution.md). Run this method " +
        "on the loopback executor instead.",
    );
    this.name = "UnsupportedOnRemoteWorkerError";
  }
}

function unsupported(member: string): never {
  throw new UnsupportedOnRemoteWorkerError(member);
}

function remoteRefusal(call: string, what: string): { message: string } {
  const worded = wordedText((w) =>
    `${call} is not available in remote execution — ` +
    `move ${what} to a local orchestrator ${w.noun} or workflow.`
  );
  return markModelWording({ message: worded.text }, worded.modelText);
}

function toDataHandle(remote: RemoteDataHandle): DataHandle {
  return {
    dataId: createDataId(remote.dataId),
    name: remote.name,
    specName: remote.specName,
    kind: remote.kind,
    version: remote.version,
    size: remote.size,
    ...(typeof remote.sha256 === "string" ? { sha256: remote.sha256 } : {}),
    tags: remote.tags ?? {},
    metadata: {} as DataHandle["metadata"],
  };
}

export interface RemoteContextOptions {
  channel: RpcChannel;
  client: DataPlaneClient;
  dispatch: DispatchParams;
  /** Per-dispatch scratch directory; doubles as the spool location. */
  scratchDir: string;
  extensionFilesDir?: string;
  withheldAssets?: readonly WithheldAsset[];
  /**
   * the verified bundle's resource specs; the dispatch's own resourceSpecs
   * carry descriptions only, so they cannot resolve sensitive fields
   */
  resourceSpecs?: Record<string, ResourceOutputSpec>;
  signal: AbortSignal;
  onEvent?: MethodContext["onEvent"];
  /**
   * set when the caller owns the redactor and has registered it process-wide
   * before anything runs; without one the context makes its own
   */
  redactor?: SecretRedactor;
  /** DataPlaneCapability values the orchestrator offered at enrollment */
  dataPlaneCapabilities: readonly string[];
}

function createRemoteDataRepository(
  options: RemoteContextOptions,
): UnifiedDataRepository {
  const { channel, client, signal } = options;

  const getData = (
    params: Record<string, unknown>,
  ): Promise<GetDataResult> =>
    channel.call<GetDataResult>(RemoteMethod.getData, params, { signal });

  const toData = (result: GetDataResult): Data =>
    ({
      id: createDataId(result.dataId!),
      name: result.name!,
      version: result.version!,
      contentType: result.contentType ?? "application/octet-stream",
      size: result.size,
      checksum: result.checksum,
      tags: result.tags ?? {},
      lifecycle: "active",
      isDeleted: false,
    }) as unknown as Data;

  const getContent: UnifiedDataRepository["getContent"] = async (
    type,
    modelId,
    dataName,
    version,
  ) => {
    const result = await getData({
      modelType: (typeof type === "string" ? ModelType.create(type) : type)
        .normalized,
      modelId,
      dataName,
      version,
    });
    if (!result.found || result.contentPath === undefined) {
      return null;
    }
    return await client.readArtifact(result.contentPath, signal);
  };

  const stream: UnifiedDataRepository["stream"] = async function* (
    type,
    modelId,
    dataName,
    version,
  ) {
    const result = await getData({
      modelType: (typeof type === "string" ? ModelType.create(type) : type)
        .normalized,
      modelId,
      dataName,
      version,
    });
    if (result.found && result.contentPath !== undefined) {
      yield* client.streamArtifact(result.contentPath, signal);
    }
  };

  return {
    namespace: SOLO_NAMESPACE,
    findByName: async (type, modelId, dataName, version) => {
      const result = await getData({
        modelType: (typeof type === "string" ? ModelType.create(type) : type)
          .normalized,
        modelId,
        dataName,
        version,
      });
      return result.found ? toData(result) : null;
    },
    findById: async (type, modelId, dataId, version) => {
      const result = await getData({
        modelType: type.normalized,
        modelId,
        dataId,
        version,
      });
      return result.found ? toData(result) : null;
    },
    getContent,
    stream,
    // serve's data plane sends the stored bytes for now, so both reads agree
    getStoredContent: getContent,
    streamStored: stream,
    listVersions: (type, modelId, dataName) =>
      channel.call<number[]>(RemoteMethod.listVersions, {
        modelType: type.normalized,
        modelId,
        dataName,
      }, { signal }),
    delete: async (type, modelId, dataName, version) => {
      await channel.call(RemoteMethod.deleteData, {
        modelType: type.normalized,
        modelId,
        dataName,
        version,
      }, { signal });
    },
    removeLatestMarker: async (type, modelId, dataName) => {
      await channel.call(RemoteMethod.deleteData, {
        modelType: type.normalized,
        modelId,
        dataName,
        removeLatestMarkerOnly: true,
      }, { signal });
    },
    nextId: () => generateDataId(),
    // Whole-store enumeration and the write/maintenance path have no verbs;
    // writes flow through the remote writers, never raw repository saves.
    findAllGlobal: () => unsupported("dataRepository.findAllGlobal"),
    findAllForModel: () => unsupported("dataRepository.findAllForModel"),
    iterateForModel: () => unsupported("dataRepository.iterateForModel"),
    findAllForType: () => unsupported("dataRepository.findAllForType"),
    save: () => unsupported("dataRepository.save"),
    append: () => unsupported("dataRepository.append"),
    allocateVersion: () => unsupported("dataRepository.allocateVersion"),
    finalizeVersion: () => unsupported("dataRepository.finalizeVersion"),
    rename: () => unsupported("dataRepository.rename"),
    collectGarbage: () => unsupported("dataRepository.collectGarbage"),
    getPath: () => unsupported("dataRepository.getPath"),
    getContentPath: () => unsupported("dataRepository.getContentPath"),
    readablePath: () => unsupported("dataRepository.readablePath"),
    // Serve makes content current before it streams an artifact to a
    // worker, so the worker has no cache of its own to ensure.
    ensureContentLocal: () => unsupported("dataRepository.ensureContentLocal"),
    // Synchronous members cannot make a network round-trip at all.
    getLatestVersionSync: () =>
      unsupported("dataRepository.getLatestVersionSync"),
    findByNameSync: () => unsupported("dataRepository.findByNameSync"),
    listVersionsSync: () => unsupported("dataRepository.listVersionsSync"),
    getContentSync: () => unsupported("dataRepository.getContentSync"),
    getStoredContentSync: () =>
      unsupported("dataRepository.getStoredContentSync"),
    isContentAcceptedSync: () =>
      unsupported("dataRepository.isContentAcceptedSync"),
    findAllForModelSync: () =>
      unsupported("dataRepository.findAllForModelSync"),
    findSpecLatestForModelSync: () =>
      unsupported("dataRepository.findSpecLatestForModelSync"),
    findAllGlobalSync: () => unsupported("dataRepository.findAllGlobalSync"),
    findByTaggedName: () => unsupported("dataRepository.findByTaggedName"),
    saveDeferred: () => unsupported("dataRepository.saveDeferred"),
    finalizeVersionDeferred: () =>
      unsupported("dataRepository.finalizeVersionDeferred"),
    advanceLatestMarkers: () =>
      unsupported("dataRepository.advanceLatestMarkers"),
    rollbackVersions: () => unsupported("dataRepository.rollbackVersions"),
  } as UnifiedDataRepository;
}

export function dispatchSecretLoader(
  client: DataPlaneClient,
  redactor: SecretRedactor,
  signal?: AbortSignal,
): SecretLoader {
  return SecretLoader.fromSource({
    read: (reads) =>
      client.loadSecrets(reads.map(({ reference }) => reference), signal),
  }, redactor);
}

function createRemoteVaultService(
  options: RemoteContextOptions,
  redactor: SecretRedactor,
  resource?: { name: string; version: number },
): VaultService {
  const { channel, signal } = options;
  const resolveSecret = (params: Record<string, unknown>) =>
    channel.call<{ value: unknown }>(RemoteMethod.resolveSecret, params, {
      signal,
    });
  const putSecret = (params: Record<string, unknown>) =>
    channel.call<{ ok: boolean }>(RemoteMethod.putSecret, params, { signal });
  const loadSecret = async (vaultName: string, key: string) => {
    const values = await options.client.loadSecrets(
      [{ vaultName, key, ...(resource ? { resource } : {}) }],
      signal,
    );
    return values.get(secretReadKey({ vaultName, key }));
  };

  const proxy = {
    get: async (vaultName: string, secretKey: string) => {
      let value: string | undefined;
      try {
        value = resource
          ? await loadSecret(vaultName, secretKey)
          : (await resolveSecret({ vaultName, secretKey })).value as string;
      } catch (error) {
        if (isSecretNotFoundError(error)) {
          throw new SecretNotFoundError(vaultName, secretKey, { cause: error });
        }
        throw error;
      }
      // the redactor learns the value before the method does, so output and
      // console lines are scrubbed before they leave the worker
      if (typeof value === "string") {
        if (resource) redactor.addSecret(value);
        else redactor.addShownSecret(value);
      }
      return value;
    },
    getAnnotation: async (vaultName: string, secretKey: string) => {
      const result = await resolveSecret({
        vaultName,
        secretKey,
        annotation: true,
      });
      return result.value;
    },
    put: async (vaultName: string, secretKey: string, secretValue: string) => {
      await putSecret({ vaultName, secretKey, secretValue });
    },
    putAnnotation: async (
      vaultName: string,
      secretKey: string,
      annotation: unknown,
    ) => {
      await putSecret({ vaultName, secretKey, annotation });
    },
    deleteAnnotation: async (vaultName: string, secretKey: string) => {
      await putSecret({ vaultName, secretKey, deleteAnnotation: true });
    },
    list: () => unsupported("vaultService.list"),
    supportsRefreshHooks: () => false,
    supportsAnnotations: () => true,
    getRefreshHook: () => Promise.resolve(null),
  };
  // VaultService is a concrete class; the proxy implements the surface
  // methods reach through MethodContext. Structural mismatch is deliberate.
  return proxy as unknown as VaultService;
}

function reviveDefinition(payload: unknown): Definition {
  // an older serve sends the private fields, which fromData would read as empty
  return "tags" in (payload as object)
    ? Definition.fromData(payload as DefinitionData)
    : payload as Definition;
}

// readDefinition and resolveModel answer for an id or a name, so each lookup
// keeps only a hit on the one it was given
function createRemoteDefinitionRepository(
  options: RemoteContextOptions,
): DefinitionRepository {
  const { channel, signal } = options;
  const readDefinition = async (
    type: ModelTypeInput,
    idOrName: string,
  ): Promise<Definition | null> => {
    const definitionType = coerceModelType(type).normalized;
    const result = await channel.call<
      { found: boolean; definition: unknown }
    >(RemoteMethod.readDefinition, { definitionType, idOrName }, { signal });
    return result.found ? reviveDefinition(result.definition) : null;
  };

  return {
    findByName: async (type, name) => {
      const definition = await readDefinition(type, name);
      return definition?.name === name ? definition : null;
    },
    findById: async (type, id) => {
      const definition = await readDefinition(type, id);
      return definition?.id === id ? definition : null;
    },
    findByNameGlobal: async (name) => {
      const result = await channel.call<
        { found: boolean; modelType?: string; definition?: unknown }
      >(RemoteMethod.resolveModel, { modelIdOrName: name }, { signal });
      if (!result.found) {
        return null;
      }
      const definition = reviveDefinition(result.definition);
      if (definition.name !== name) return null;
      return { definition, type: ModelType.create(result.modelType!) };
    },
    findAll: () => unsupported("definitionRepository.findAll"),
    findAllGlobal: () => unsupported("definitionRepository.findAllGlobal"),
    save: () => unsupported("definitionRepository.save"),
    delete: () => unsupported("definitionRepository.delete"),
    nextId: () => unsupported("definitionRepository.nextId"),
    getPath: () => unsupported("definitionRepository.getPath"),
  } as DefinitionRepository;
}

function createRemoteOutputRepository(
  options: RemoteContextOptions,
): OutputRepository {
  const { channel, signal } = options;
  const readOutput = (params: Record<string, unknown>) =>
    channel.call<{ result: unknown }>(RemoteMethod.readOutput, params, {
      signal,
    });

  return {
    findById: async (type: ModelType, methodName: string, outputId: string) =>
      (await readOutput({
        modelType: type.normalized,
        methodName,
        outputId,
      })).result as Awaited<ReturnType<OutputRepository["findById"]>>,
    // list reads can outgrow a control frame, so they come over the data plane
    findByDefinition: async (type: ModelType, definitionId: string) =>
      await options.client.readOutputList({
        modelType: type.normalized,
        definitionId,
      }, signal) as Awaited<ReturnType<OutputRepository["findByDefinition"]>>,
    findLatestByDefinition: async (type: ModelType, definitionId: string) =>
      (await readOutput({
        modelType: type.normalized,
        definitionId,
        latestOnly: true,
      })).result as Awaited<
        ReturnType<OutputRepository["findLatestByDefinition"]>
      >,
    findAll: async (type: ModelType) =>
      await options.client.readOutputList(
        { modelType: type.normalized },
        signal,
      ) as Awaited<ReturnType<OutputRepository["findAll"]>>,
    findByIds: () => unsupported("outputRepository.findByIds"),
    findAllGlobal: () => unsupported("outputRepository.findAllGlobal"),
    findAllGlobalSummaries: () =>
      unsupported("outputRepository.findAllGlobalSummaries"),
    findAllGlobalSince: () =>
      unsupported("outputRepository.findAllGlobalSince"),
    findGlobalNewestFirst: () =>
      unsupported("outputRepository.findGlobalNewestFirst"),
    findHistoryNewestFirst: () =>
      unsupported("outputRepository.findHistoryNewestFirst"),
    save: () => unsupported("outputRepository.save"),
    delete: () => unsupported("outputRepository.delete"),
    getPath: () => unsupported("outputRepository.getPath"),
  } as unknown as OutputRepository;
}

interface RemoteWriters {
  writeResource: NonNullable<MethodContext["writeResource"]>;
  createFileWriter: NonNullable<MethodContext["createFileWriter"]>;
  /** Handles for everything persisted, surviving write-then-throw. */
  getHandles: () => DataHandle[];
}

function createRemoteWriters(
  options: RemoteContextOptions,
  redactor: SecretRedactor,
): RemoteWriters {
  const { client, scratchDir, signal } = options;
  const handles: DataHandle[] = [];
  const raiseWarnings = (remote: RemoteDataHandle) => {
    for (
      const [type, messages] of [
        ["data_spec_change_warning", remote.specChangeWarnings],
        ["vault_value_stored_warning", remote.vaultValueWarnings],
      ] as const
    ) {
      if (!Array.isArray(messages)) continue;
      for (const message of messages) {
        if (typeof message === "string") options.onEvent?.({ type, message });
      }
    }
  };
  let mayWarnUnmasked = !options.dataPlaneCapabilities.includes(
    DataPlaneCapability.maskFiles,
  );
  const warnUnmasked = (name: string) => {
    if (!mayWarnUnmasked || !redactor.hasStoredSecrets) return;
    mayWarnUnmasked = false;
    options.onEvent?.({
      type: "vault_value_stored_warning",
      message:
        `File '${name}' and any later file of this step were not checked for values marked sensitive: the swamp serve of this worker is too old to do that. Update serve.`,
    });
  };
  const stampsContentRefs = options.dataPlaneCapabilities.includes(
    DataPlaneCapability.contentRef,
  );

  const writeResource: RemoteWriters["writeResource"] = async (
    specName,
    name,
    data,
    overrides,
  ) => {
    const remote = await client.writeResource(
      { specName, name, data, ...(overrides ? { overrides } : {}) },
      signal,
    );
    raiseWarnings(remote);
    const handle = toDataHandle(remote);
    handles.push(handle);
    return handle;
  };

  const createFileWriter: RemoteWriters["createFileWriter"] = (
    specName,
    name,
    overrides,
  ) => {
    let opened: Promise<{ writerId: string; dataId: string }> | null = null;
    let spoolPath: string | null = null;
    let finalized = false;
    let contentRef: string | undefined;
    const placeholderDataId = generateDataId();

    const open = () => {
      opened ??= client.openWriter(
        {
          specName,
          name,
          ...(overrides ? { overrides } : {}),
          ...(contentRef !== undefined ? { contentRef } : {}),
        },
        signal,
      ).then((reply) => {
        // a leader that predates references drops the field and acks nothing
        if (
          contentRef !== undefined && reply.contentRef !== CONTENT_REF_STAMPED
        ) {
          throw new ContentRefNotStampedError(name);
        }
        return reply;
      });
      return opened;
    };
    const track = (remote: RemoteDataHandle): DataHandle => {
      raiseWarnings(remote);
      warnUnmasked(name);
      const handle = toDataHandle(remote);
      handles.push(handle);
      finalized = true;
      return handle;
    };
    const ensureNotFinalized = () => {
      if (finalized) {
        throw new Error(`DataWriter "${name}" has already been finalized`);
      }
    };

    const writer: DataWriter = {
      // The orchestrator assigns the durable data id at open; this local id
      // only identifies the writer object itself.
      dataId: placeholderDataId,
      name,
      writeAll: async (content) => {
        ensureNotFinalized();
        const { writerId } = await open();
        return track(await client.writeContent(writerId, content, signal));
      },
      writeText: async (text) => {
        ensureNotFinalized();
        const { writerId } = await open();
        return track(
          await client.writeContent(
            writerId,
            new TextEncoder().encode(text),
            signal,
          ),
        );
      },
      writeLine: async (line) => {
        ensureNotFinalized();
        const { writerId } = await open();
        // One request per line: durable at the orchestrator once resolved.
        await client.writeLine(writerId, line, signal);
      },
      writeStream: async (stream, _streamOptions) => {
        ensureNotFinalized();
        const { writerId } = await open();
        return track(await client.writeContent(writerId, stream, signal));
      },
      getFilePath: () => {
        ensureNotFinalized();
        // Worker-local spool file: bytes upload on finalize() — for this one
        // mode durability moves to finalize-time (see the design doc).
        if (spoolPath === null) {
          spoolPath = join(scratchDir, `spool-${crypto.randomUUID()}`);
          Deno.writeFileSync(spoolPath, new Uint8Array());
        }
        return Promise.resolve(spoolPath);
      },
      finalize: async () => {
        ensureNotFinalized();
        const { writerId } = await open();
        if (spoolPath !== null) {
          const file = await Deno.open(spoolPath, { read: true });
          return track(
            await client.writeContent(writerId, file.readable, signal),
          );
        }
        return track(await client.finalizeWriter(writerId, signal));
      },
    };
    if (!stampsContentRefs) return writer;
    const stamping: DataWriter & ContentRefStamping = Object.assign(writer, {
      [STAMP_CONTENT_REF]: (serializedRef: string) => {
        ensureNotFinalized();
        if (opened !== null) {
          throw new Error(
            `DataWriter "${name}" has started writing; its content reference is stamped before the first write`,
          );
        }
        contentRef = serializedRef;
      },
    });
    return stamping;
  };

  return { writeResource, createFileWriter, getHandles: () => [...handles] };
}

interface RemoteNestedRuns {
  runModel: NonNullable<MethodContext["runModel"]>;
  end: () => Promise<void>;
}

function createRemoteNestedRuns(
  options: RemoteContextOptions,
): RemoteNestedRuns {
  const { channel, dispatch, signal } = options;
  const { definitionMeta, methodName } = dispatch.execution;
  const running = new Set<Promise<unknown>>();
  let callerEnded = false;
  const failure = (message: string): RunModelResult => ({
    ok: false,
    error: { message },
  });

  const call = async (request: RunModelOptions): Promise<RunModelResult> => {
    try {
      // the channel only logs a frame it cannot encode, which would leave a
      // call with no deadline waiting for ever
      const params = JSON.parse(JSON.stringify(request));
      return await channel.call<RunModelResult>(
        RemoteMethod.runModel,
        params,
        { signal, timeoutMs: null },
      );
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  };

  return {
    runModel: (request) => {
      if (callerEnded) {
        return Promise.resolve(failure(
          `runModel was called after ${definitionMeta.name} ${methodName} ended; start nested runs before the method returns`,
        ));
      }
      if (
        !options.dataPlaneCapabilities.includes(DataPlaneCapability.runModel)
      ) {
        return Promise.resolve(failure(
          "context.runModel() on a remote worker needs a newer orchestrator: upgrade the swamp serve this worker is connected to",
        ));
      }
      const nested = call(request);
      const settled = () => void running.delete(nested);
      running.add(nested);
      nested.then(settled, settled);
      return nested;
    },
    end: async () => {
      while (running.size > 0) await Promise.allSettled(running);
      callerEnded = true;
    },
  };
}

export interface RemoteMethodContextResult {
  context: MethodContext;
  getHandles: () => DataHandle[];
  redact: (text: string) => string;
  /** waits for runModel calls the method left unawaited, then refuses more */
  endNestedRuns: () => Promise<void>;
}

export function createRemoteMethodContext(
  options: RemoteContextOptions,
): RemoteMethodContextResult {
  const { dispatch, signal } = options;
  const execution = dispatch.execution;
  const modelType = ModelType.create(execution.modelType);
  const redactor = options.redactor ?? new SecretRedactor();
  const dataRepository = createRemoteDataRepository(options);
  const vaultService = createRemoteVaultService(options, redactor);
  const definitionRepository = createRemoteDefinitionRepository(options);
  const outputRepository = createRemoteOutputRepository(options);
  const writers = createRemoteWriters(options, redactor);
  const nestedRuns = createRemoteNestedRuns(options);

  const dataQueryService = {
    query: (
      predicate: string,
      queryOptions?: { limit?: number; select?: string },
    ) => options.client.queryData({ predicate, options: queryOptions }, signal),
  } as unknown as DataQueryService;

  const redact = (text: string) => redactor.redactLog(text);
  // the orchestrator's run-log redactor knows only pre-dispatch secrets; values
  // the method learns are known to this redactor alone, so lines are scrubbed
  // before they leave
  const onEvent: MethodContext["onEvent"] = options.onEvent
    ? (event) =>
      options.onEvent!(
        event.type === "output"
          ? { ...event, line: redact(event.line) }
          : event,
      )
    : undefined;
  const methodLogger = wrapLoggerWithOutput(logger, onEvent, redactor);

  // query replies can outgrow a control frame, so they come over the data
  // plane; serve refuses a worker's select, so the reply is whole records
  const queryData = async (predicate: string, select?: string) => {
    const records = await options.client.queryData({
      predicate,
      options: select !== undefined ? { select } : undefined,
    }, signal);
    logSpecCollisionWarning(
      methodLogger,
      specCollisionsForPredicate(predicate, records),
    );
    return records;
  };

  // each vault read claims the record that supplied its reference so serve can
  // authorize it independently
  const vaultServiceFor = (record: Data) =>
    createRemoteVaultService(options, redactor, {
      name: record.name,
      version: record.version,
    });

  const readResource = createResourceReader(
    dataRepository,
    modelType,
    execution.modelId,
    vaultServiceFor,
    redactor,
    options.resourceSpecs,
  );

  const readResourcePaths = createResourcePathReader(
    dataRepository,
    modelType,
    execution.modelId,
    vaultServiceFor,
    redactor,
    options.resourceSpecs,
  );

  const iterateResource = createResourceIterator(
    dataRepository,
    modelType,
    execution.modelId,
    vaultServiceFor,
    redactor,
    options.resourceSpecs,
  );

  const deleteResource = async (instanceName: string): Promise<void> => {
    await options.client.deleteResource({ name: instanceName }, signal);
  };

  // Definitions readModelData resolved by name, including misses: each
  // lookup is an RPC that may walk every definition on the orchestrator, so
  // a name read repeatedly in one dispatch is resolved once.
  const identities = new Map<
    string,
    { modelType: string; modelId: string } | undefined
  >();
  const readModelData = async (modelName: string, specName?: string) => {
    const predicate = specName === undefined
      ? `modelName == ${JSON.stringify(modelName)}`
      : `modelName == ${JSON.stringify(modelName)} && specName == ${
        JSON.stringify(specName)
      }`;
    const byName = await options.client.queryData({
      predicate,
      options: { loadAttributes: true },
    }, signal) as DataRecord[];
    if (parseNamespacedModelName(modelName).namespace !== undefined) {
      return byName;
    }

    // the name tag records the name at write time, so data written before a
    // rename is also read by the definition's identity; only an exact name
    // match counts since resolveModel also matches ids
    let identity: { modelType: string; modelId: string } | undefined;
    if (modelName === execution.definitionMeta.name) {
      identity = {
        modelType: modelType.normalized,
        modelId: execution.modelId,
      };
    } else if (identities.has(modelName)) {
      identity = identities.get(modelName);
    } else {
      const resolved = await definitionRepository.findByNameGlobal(modelName);
      if (resolved && resolved.definition.name === modelName) {
        identity = {
          modelType: resolved.type.normalized,
          modelId: resolved.definition.id,
        };
      }
      identities.set(modelName, identity);
    }
    if (!identity) {
      return byName;
    }
    const byIdentity = await options.client.queryData({
      predicate: modelIdentityPredicate(identity, specName),
      options: { loadAttributes: true },
    }, signal) as DataRecord[];
    return mergeModelData(byName, byIdentity);
  };

  const findResource = (query: FindResourceQuery) =>
    findResources(query, {
      query: async (predicate) =>
        await options.client.queryData({
          predicate,
          options: { loadAttributes: true },
        }, signal) as DataRecord[],
      callerModelType: modelType,
      callerResources: options.resourceSpecs,
    });

  const extensionFilesDir = options.extensionFilesDir;
  const context: MethodContext = {
    signal,
    // The scratch directory; workers carry no repository checkout, so repo
    // contents are not reachable through it (see the design doc).
    repoDir: options.scratchDir,
    modelType,
    modelId: execution.modelId,
    globalArgs: execution.globalArgs,
    definition: execution.definitionMeta,
    methodName: execution.methodName,
    ...(execution.lifecycleState === undefined
      ? {}
      : { lifecycle: { state: execution.lifecycleState } }),
    traceHeaders: execution.traceHeaders,
    logger: methodLogger,
    dataRepository,
    definitionRepository,
    outputRepository,
    vaultService,
    redactor,
    vaultSecrets: VaultSecretBag.fromReferenceEntries(
      dispatch.referenceBag ?? [],
    ),
    dataQueryService,
    writeResource: writers.writeResource,
    readResource,
    readResourcePaths,
    iterateResource,
    deleteResource,
    readModelData,
    queryData,
    findResource,
    createFileWriter: writers.createFileWriter,
    onEvent,
    extensionFile: (relPath: string) => {
      const withheld = options.withheldAssets?.find((a) =>
        a.relPath === relPath
      );
      if (withheld !== undefined) {
        throw markErrorPaths(
          new UserError(
            `Extension file "${relPath}" is declared in ${withheld.field} ` +
              `but was not shipped to this worker: on the orchestrator it is ` +
              `${withheld.reason}. Only regular files inside the extension ` +
              `directory reach workers.`,
          ),
          [relPath],
        );
      }
      if (extensionFilesDir === undefined) {
        throw wordedError(
          wordedText((w) =>
            `This ${w.noun} has no co-located extension files to resolve`
          ),
        );
      }
      return resolveExtensionFile(extensionFilesDir, relPath);
    },
    createCelEnvironment: createExtensionCelEnvironment,
    runModel: nestedRuns.runModel,
    approveWorkflowGate: () =>
      Promise.resolve({
        ok: false as const,
        error: remoteRefusal("context.approveWorkflowGate()", "the call"),
      }),
    rejectWorkflowGate: () =>
      Promise.resolve({
        ok: false as const,
        error: remoteRefusal("context.rejectWorkflowGate()", "the call"),
      }),
  };

  return {
    context,
    getHandles: writers.getHandles,
    redact,
    endNestedRuns: nestedRuns.end,
  };
}
