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

import { createHash } from "node:crypto";
import { dirname, join } from "@std/path";
import { z } from "zod";
import { getLogger } from "@logtape/logtape";
import {
  Data,
  dataNamePortability,
  findReservedTagKey,
  isReservedDataName,
  RESERVED_TAG_PREFIX,
} from "../data/mod.ts";
import type { DataId, OwnerDefinition } from "../data/mod.ts";
import {
  CONTENT_REF_TAG,
  findWriterStampedTagKeys,
  RECORD_KIND_TAG,
  SUMMARY_DISPLAY_HIDDEN,
  SUMMARY_DISPLAY_TAG,
} from "../data/data.ts";
import type {
  DeferredWriteReceipt,
  UnifiedDataRepository,
} from "../data/repositories.ts";
import type { ReplacedSpec } from "../data/data_kind.ts";
import type { ModelType } from "./model_type.ts";
import type { ResourceAttributeBudget } from "./resource_attribute_budget.ts";
import type {
  MethodExecutionEvent,
  VaultValueStoredEvent,
} from "./method_events.ts";
import type {
  DataHandle,
  DataWriter,
  DataWriterCallbacks,
  FileOutputSpec,
  FileWriterOverrides,
  IterateResourceOptions,
  ModelDefinition,
  ReadResourcePathsOptions,
  ResolvedDataWriterOptions,
  ResourceOutputSpec,
  ResourceWriteOverrides,
} from "./model.ts";
import { modelRegistry } from "./model.ts";
import { lifecycleReservesName } from "./lifecycle.ts";
import type { GarbageCollectionPolicy, Lifetime } from "../data/mod.ts";
import type { VaultService } from "../vaults/vault_service.ts";
import type { SecretReference } from "../vaults/secret_bag_registry.ts";
import { isReservedVaultName } from "../vaults/vault_name.ts";
import { markErrorPaths, UserError } from "../errors.ts";
import { ContentProjection } from "../data/json_stream/content_projection.ts";
import {
  type BuildWatch,
  projectJson,
} from "../data/json_stream/json_projector.ts";
import { iterateJsonArray } from "../data/json_stream/json_array_iterator.ts";
import { JsonSyntaxError } from "../data/json_stream/json_tokenizer.ts";
import { ResourcePath } from "../data/json_stream/resource_path.ts";
import type {
  ExecutionOutputNames,
  SettleClaim,
} from "./execution_output_names.ts";
import {
  type BehaviorWords,
  wordedError,
  type WordedText,
  wordedText,
} from "../behavior_wording.ts";
import {
  currentVaultAccess,
  VaultAccessDeniedError,
} from "../vaults/run_vault_access.ts";
import { ResourceSensitiveFieldsInvalidError } from "../vaults/secret_reference_errors.ts";
import {
  overriddenSpecVaultName,
  resolveSensitiveOutputVault,
} from "./sensitive_output_vault.ts";
import type { SecretRedactor, SecretSink } from "../secrets/mod.ts";
import {
  extractSensitiveFields,
  findSensitiveResourceValues,
  getNestedValue,
  schemaHoldsSensitiveFields,
  setNestedValue,
} from "./sensitive_field_extractor.ts";
import { schemaDeclaredKeys } from "./zod_type_coercion.ts";
import {
  describeByteCount,
  describeWrittenResource,
  ResourceSizePolicy,
  ResourceTooLargeError,
} from "../data/resource_size_policy.ts";
import {
  type LoadedItemRef,
  resourceLoadGuardOf,
} from "../data/resource_load_guard.ts";
import { logicalSizeOf } from "../data/log_content_ref.ts";
import {
  contentSource,
  type FileMasking,
  FileMaskingError,
  fileMaskingOutcome,
  fileMaskingWarning,
  fileSource,
  maskedContent,
  maskedCopyOf,
  type MaskedFile,
  replaceWithCopy,
} from "./stored_file_masking.ts";
import type { FileMaskingOutcome } from "./file_masking.ts";
import { StreamingJson } from "./streaming_json.ts";
import { readLastKnownState } from "./last_known_state.ts";
import { Utf8StreamDecoder } from "../utf8_stream_decoder.ts";
import {
  isLongTextSource,
  markStreamsLongText,
  readLongText,
  replaceLongTextSources,
} from "./long_text_source.ts";
import { escapeLogTemplate } from "../../infrastructure/logging/logger.ts";

const logger = getLogger(["swamp", "data-writer"]);

/**
 * swamp's own stamp of a log's content reference, reached only through the
 * writer object, so no tag override can set or clear it
 */
export const STAMP_CONTENT_REF: unique symbol = Symbol(
  "swamp.stampContentRef",
);

export interface ContentRefStamping {
  /** the serialized reference; before the writer's first write */
  [STAMP_CONTENT_REF](serializedRef: string): void;
}

/**
 * the writer's store took the content without its reference, so the caller
 * writes the whole content through another writer instead
 */
export class ContentRefNotStampedError extends Error {
  constructor(name: string) {
    super(
      `DataWriter "${name}" was opened without its content reference: the orchestrator does not stamp one`,
    );
    this.name = "ContentRefNotStampedError";
  }
}

export function stampsContentRef(
  writer: DataWriter,
): writer is DataWriter & ContentRefStamping {
  return typeof (writer as Partial<ContentRefStamping>)[STAMP_CONTENT_REF] ===
    "function";
}

/**
 * the checksum a content reference to handle's data records: the save's own,
 * else the catalog's, which a save outside a typed unit does not report
 */
export async function referencedChecksum(
  repo: Pick<UnifiedDataRepository, "findByName">,
  modelType: ModelType,
  modelId: string,
  handle: DataHandle,
): Promise<string | undefined> {
  if (handle.sha256 !== undefined) return handle.sha256;
  const data = await repo.findByName(
    modelType,
    modelId,
    handle.name,
    handle.version,
  );
  return data?.id === handle.dataId ? data.checksum : undefined;
}

/** wrapper carries from's stamp, so wrapping a writer never drops it */
export function carryContentRefStamp(
  from: DataWriter,
  wrapper: DataWriter,
): DataWriter {
  if (!stampsContentRef(from)) return wrapper;
  return Object.assign(wrapper, {
    [STAMP_CONTENT_REF]: (serializedRef: string) =>
      from[STAMP_CONTENT_REF](serializedRef),
  });
}
const resourceSizeLogger = getLogger(["swamp", "data", "resource-size"]);

export function specChangeWarning(
  name: string,
  replaced: ReplacedSpec,
  specName: string,
): string {
  return `Data name '${name}' was version ${replaced.version} of spec '${replaced.specName}'; ` +
    `this write of spec '${specName}' is now its latest. ` +
    `Reads by spec still find '${replaced.specName}', ` +
    `but reads by name (data.latest, data get, data list) now return '${specName}'. ` +
    `Use a distinct data name per spec to keep them apart.`;
}

type AllocatedVersion = Awaited<
  ReturnType<UnifiedDataRepository["allocateVersion"]>
>;

interface WriterMasking extends FileMasking {
  readonly keepsSecrets: boolean;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

export class DefaultDataWriter implements DataWriter, ContentRefStamping {
  readonly dataId: DataId;
  readonly name: string;

  private readonly repo: UnifiedDataRepository;
  private readonly modelType: ModelType;
  private readonly modelId: string;
  private readonly options: ResolvedDataWriterOptions;
  private readonly callbacks: DataWriterCallbacks;

  private allocated: AllocatedVersion | null = null;
  /**
   * every version that writeLine or getFilePath began: a save of whole content
   * takes another, and leaves the content of these on disk with no record
   */
  private readonly begun: AllocatedVersion[] = [];
  private saved: AllocatedVersion | null = null;
  private savingWhole = false;
  /**
   * whether writeStream synced the content on its own handle, so finalize need
   * not have the repository sync it
   */
  private contentSynced = false;
  private data: Data | null = null;
  private lineBuffer: string[] | null = null;
  private finalized = false;
  /** settles once a finalize that the method may not have waited for has */
  private finalizing: Promise<unknown> = Promise.resolve();
  /** its method ended and the content is masked, so nothing is added to it */
  private unfinished = false;
  private pathHandedOut = false;
  private readonly deferred: boolean;
  private deferredReceipt: DeferredWriteReceipt | null = null;
  private stampedTags: Record<string, string> = {};
  private readonly masking?: WriterMasking;
  /**
   * the calls that add to the file, each run after the one before it: together
   * they would each begin a version, and split a secret of several lines
   */
  private added: Promise<unknown> = Promise.resolve();
  private warnedDropped = false;

  constructor(
    repo: UnifiedDataRepository,
    modelType: ModelType,
    modelId: string,
    options: ResolvedDataWriterOptions,
    callbacks: DataWriterCallbacks = {},
    deferred = false,
    masking?: WriterMasking,
  ) {
    this.masking = masking;
    this.repo = repo;
    this.modelType = modelType;
    this.modelId = modelId;
    this.options = options;
    this.callbacks = callbacks;
    this.deferred = deferred;
    this.dataId = repo.nextId();
    this.name = options.name;
  }

  getDeferredReceipt(): DeferredWriteReceipt | null {
    return this.deferredReceipt;
  }

  private warnSpecReplaced(replaced: ReplacedSpec | undefined): void {
    if (!replaced) return;
    this.callbacks.onEvent?.({
      type: "data_spec_change_warning",
      message: specChangeWarning(this.name, replaced, this.options.specName),
    });
  }

  [STAMP_CONTENT_REF](serializedRef: string): void {
    this.ensureNotFinalized();
    // retention reads pins only for command/shell, so no other type may hold one
    if (this.modelType.normalized !== "command/shell") {
      throw new Error(
        `DataWriter "${this.name}" belongs to behavior type '${this.modelType.normalized}'; only command/shell stamps a content reference`,
      );
    }
    if (this.allocated) {
      throw new Error(
        `DataWriter "${this.name}" has started writing; its content reference is stamped before the first write`,
      );
    }
    this.stampedTags = { [CONTENT_REF_TAG]: serializedRef };
  }

  private get tags(): Record<string, string> {
    return { ...this.options.tags, ...this.stampedTags };
  }

  getPendingDeferredReceipt(): DeferredWriteReceipt | null {
    if (!this.deferred || this.finalized || !this.allocated) return null;
    return {
      type: this.modelType,
      modelId: this.modelId,
      dataName: this.name,
      version: this.allocated.version,
    };
  }

  /**
   * a non-deferred writer's version allocated through getFilePath but never
   * finalised is content with no metadata that nothing commits or claims, so a
   * failed method rolls it back
   */
  getUnfinalizedReceipt(): DeferredWriteReceipt | null {
    if (
      this.deferred || this.finalized || !this.allocated || !this.pathHandedOut
    ) {
      return null;
    }
    return {
      type: this.modelType,
      modelId: this.modelId,
      dataName: this.name,
      version: this.allocated.version,
    };
  }

  /**
   * the secrets to keep out of what is stored now. A content reference's own
   * text is left whole, as a short secret can match inside its checksum
   */
  private secretsToMask(): SecretRedactor | undefined {
    if (CONTENT_REF_TAG in this.stampedTags) return undefined;
    const redactor = this.masking?.redactor();
    return redactor?.hasStoredSecrets ? redactor : undefined;
  }

  private warnMasked(outcome: FileMaskingOutcome): void {
    const message = fileMaskingWarning(
      this.name,
      outcome,
      this.masking?.keepsSecrets === true,
    );
    if (message === undefined) return;
    this.callbacks.onEvent?.({ type: "vault_value_stored_warning", message });
  }

  private async maskContent(content: Uint8Array): Promise<Uint8Array> {
    const redactor = this.secretsToMask();
    if (!redactor) return content;
    if (this.masking?.keepsSecrets) {
      this.warnMasked(
        await fileMaskingOutcome(contentSource(content), redactor),
      );
      return content;
    }
    const masked = await maskedContent(content, redactor);
    this.warnMasked(masked.outcome);
    return masked.content;
  }

  /** a masked copy of the file at path, when it must not be stored as it is */
  private async maskFileAt(
    path: string,
    allocated: AllocatedVersion,
  ): Promise<MaskedFile | undefined> {
    const redactor = this.secretsToMask();
    if (!redactor) return undefined;
    try {
      if (this.masking?.keepsSecrets) {
        this.warnMasked(
          await fileMaskingOutcome(await fileSource(path), redactor),
        );
        return undefined;
      }
      const { outcome, copy } = await maskedCopyOf(
        path,
        redactor,
        allocated.durable
          ? allocated.syncContent ?? ((file) => file.sync())
          : undefined,
      );
      this.warnMasked(outcome);
      return copy;
    } catch (error) {
      throw new FileMaskingError(this.name, path, error);
    }
  }

  /** masks what a method wrote itself, or line by line, where it lies */
  private async maskAllocated(
    allocated: AllocatedVersion,
  ): Promise<MaskedFile | undefined> {
    const { contentPath } = allocated;
    // nothing written yet: finalizing says so itself
    if (!await isFile(contentPath)) return undefined;
    const copy = await this.maskFileAt(contentPath, allocated);
    if (copy) {
      try {
        await replaceWithCopy(copy, contentPath);
      } catch (error) {
        throw new FileMaskingError(this.name, contentPath, error);
      }
    }
    return copy;
  }

  /**
   * masks a version that its method leaves unfinished: nothing records it, yet
   * its content stays on disk, and a deferred one still becomes the latest
   */
  async maskUnfinished(): Promise<void> {
    if (!this.secretsToMask()) return;
    await this.settleAtEnd();
    for (const version of this.begun) {
      if (version === this.saved) continue;
      try {
        await this.maskAllocated(version);
      } catch (error) {
        // the current one is on its way to be the latest: the method must fail
        if (this.deferred && version === this.allocated) throw error;
        await this.remove(version, error);
      }
    }
  }

  private async settleAtEnd(): Promise<void> {
    if (this.secretsToMask()) this.unfinished = !this.masking?.keepsSecrets;
    // not a stream, which may never end: it masks its own temporary file
    await Promise.all([this.added, this.finalizing]);
  }

  /** for a rollback, which must also remove what nothing records */
  async begunReceipts(): Promise<DeferredWriteReceipt[]> {
    await this.settleAtEnd();
    return this.begun.map((version) => this.receiptOf(version));
  }

  private receiptOf({ version }: AllocatedVersion): DeferredWriteReceipt {
    return {
      type: this.modelType,
      modelId: this.modelId,
      dataName: this.name,
      version,
    };
  }

  private async remove(
    version: AllocatedVersion,
    error: unknown,
  ): Promise<void> {
    logger
      .warn`Removing file ${this.name}, which was never finished: ${error}`;
    this.callbacks.onEvent?.({
      type: "vault_value_stored_warning",
      message:
        `File '${this.name}' was never finished and could not be checked for values marked sensitive, so it was removed.`,
    });
    await this.repo.rollbackVersions([this.receiptOf(version)]);
  }

  private async beginVersion(data: Data): Promise<AllocatedVersion> {
    const allocated = await this.repo.allocateVersion(
      this.modelType,
      this.modelId,
      data,
      { deferred: this.deferred },
    );
    this.begun.push(allocated);
    return allocated;
  }

  writeAll(content: Uint8Array): Promise<DataHandle> {
    return this.saveWhole(() => this.saveContent(content));
  }

  /** what was added before goes first; what is added meanwhile is not saved */
  private async saveWhole(
    save: () => Promise<DataHandle>,
  ): Promise<DataHandle> {
    this.ensureNotFinalized();
    this.savingWhole = true;
    try {
      await this.added;
      return await save();
    } finally {
      this.savingWhole = false;
    }
  }

  private async saveContent(content: Uint8Array): Promise<DataHandle> {
    content = await this.maskContent(content);
    const data = this.createDataEntity();

    if (this.deferred) {
      const receipt = await this.repo.saveDeferred(
        this.modelType,
        this.modelId,
        data,
        content,
      );
      this.deferredReceipt = receipt;
      this.finalized = true;
      this.allocated = null;
      this.warnSpecReplaced(receipt.replacedSpec);
      return this.buildHandle(receipt.version, content.length);
    }

    const saveResult = await this.repo.save(
      this.modelType,
      this.modelId,
      data,
      content,
    );
    this.warnSpecReplaced(saveResult.replacedSpec);

    this.finalized = true;
    this.allocated = null;
    return this.buildHandle(
      saveResult.version,
      content.length,
      saveResult.checksum,
    );
  }

  writeText(text: string): Promise<DataHandle> {
    return this.writeAll(new TextEncoder().encode(text));
  }

  /** runs `add` after the calls before it, and after a finalize under way */
  private addInTurn<T>(add: () => Promise<T>): Promise<T> {
    const before = Promise.all([this.added, this.finalizing]);
    const adding = before.then(add);
    this.added = adding.then(() => {}, () => {});
    return adding;
  }

  private async currentVersion(): Promise<AllocatedVersion> {
    if (!this.allocated) {
      const data = this.createDataEntity();
      this.allocated = await this.beginVersion(data);
      this.data = data;
    }
    return this.allocated;
  }

  /** not an error: an extension that does not wait for the call would crash */
  private warnDropped(): void {
    if (this.warnedDropped) return;
    this.warnedDropped = true;
    logger
      .warn`File ${this.name}: what the method added while the file was being saved, or after the method ended, is not in it`;
  }

  async writeLine(line: string): Promise<void> {
    this.ensureNotFinalized();
    if (this.savingWhole || this.unfinished) return this.warnDropped();
    await this.addInTurn(() => this.appendLine(line));
  }

  private async appendLine(line: string): Promise<void> {
    if (this.finalized) return this.warnDropped();

    if (!this.allocated) {
      const { contentPath } = await this.currentVersion();
      await Deno.writeFile(contentPath, new Uint8Array());
      this.lineBuffer = [];
    }

    const lineContent = line + "\n";
    const file = await Deno.open((await this.currentVersion()).contentPath, {
      append: true,
    });
    try {
      await file.write(new TextEncoder().encode(lineContent));
    } finally {
      file.close();
    }

    this.lineBuffer!.push(line);

    if (this.callbacks.onLine) {
      this.callbacks.onLine(this.name, line);
    }
  }

  writeStream(
    stream: ReadableStream<Uint8Array>,
    options?: { onLine?: (line: string) => void },
  ): Promise<DataHandle> {
    return this.saveWhole(() => this.saveStream(stream, options));
  }

  private async saveStream(
    stream: ReadableStream<Uint8Array>,
    options?: { onLine?: (line: string) => void },
  ): Promise<DataHandle> {
    const data = this.createDataEntity();
    const allocated = await this.repo.allocateVersion(
      this.modelType,
      this.modelId,
      data,
      { deferred: this.deferred },
    );
    this.data = data;
    this.allocated = allocated;

    try {
      const written = await this.streamContent(
        allocated,
        stream,
        options?.onLine,
      );
      return await this.finalizeAllocated(written);
    } catch (error) {
      await this.rollBackAllocated(allocated.version);
      throw error;
    }
  }

  /**
   * written to a temp file renamed over contentPath once whole, as readers take
   * a short content file for one still to hydrate; hashed and counted as it goes
   */
  private async streamContent(
    allocated: AllocatedVersion,
    stream: ReadableStream<Uint8Array>,
    onLine: ((line: string) => void) | undefined,
  ): Promise<{ size: number; checksum: string }> {
    const { contentPath } = allocated;
    const tempPath = join(dirname(contentPath), `.${crypto.randomUUID()}.tmp`);
    const hash = createHash("sha256");
    let size = 0;
    let masked: MaskedFile | undefined;
    try {
      const file = await Deno.open(tempPath, { write: true, createNew: true });
      try {
        const reader = stream.getReader();
        const decoder = new Utf8StreamDecoder();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          hash.update(value);
          size += value.byteLength;
          let flushed = 0;
          while (flushed < value.byteLength) {
            flushed += await file.write(value.subarray(flushed));
          }

          if (onLine || this.callbacks.onLine) {
            buffer += decoder.decode(value);
            const lines = buffer.split("\n");

            for (let i = 0; i < lines.length - 1; i++) {
              const line = lines[i];
              onLine?.(line);
              this.callbacks.onLine?.(this.name, line);
            }

            buffer = lines[lines.length - 1];
          }
        }

        if (buffer && (onLine || this.callbacks.onLine)) {
          onLine?.(buffer);
          this.callbacks.onLine?.(this.name, buffer);
        }

        masked = await this.maskFileAt(tempPath, allocated);

        // sync on the writing handle through the repository policy, as Linux
        // reports a write-back error only to handles open at the time; outside
        // finally so a sync error never hides a stream error
        if (allocated.durable && !masked) {
          try {
            await (allocated.syncContent ?? ((f) => f.sync()))(file, tempPath);
          } catch (error) {
            const reason = error instanceof Error
              ? error.message
              : String(error);
            throw markErrorPaths(
              new Error(
                `Could not sync ${contentPath} to disk: ${reason}.`,
                { cause: error },
              ),
              [contentPath],
            );
          }
        }
        this.contentSynced = allocated.durable === true;
      } finally {
        file.close();
      }
      await Deno.rename(masked?.path ?? tempPath, contentPath);
      if (masked) await Deno.remove(tempPath);
    } catch (error) {
      await Deno.remove(tempPath).catch(() => {});
      if (masked) await Deno.remove(masked.path).catch(() => {});
      throw error;
    }
    return masked ?? { size, checksum: hash.digest("hex") };
  }

  /**
   * a failed streamed save leaves no version; a rollback error is logged so
   * the save's own error reaches the caller
   */
  private async rollBackAllocated(version: number): Promise<void> {
    try {
      await this.repo.rollbackVersions([{
        type: this.modelType,
        modelId: this.modelId,
        dataName: this.name,
        version,
      }]);
    } catch (rollbackError) {
      logger
        .warn`Rolling back ${this.name} v${version} after its write failed failed: ${rollbackError}`;
      return;
    }
    this.allocated = null;
    this.data = null;
    this.contentSynced = false;
  }

  async getFilePath(): Promise<string> {
    this.ensureNotFinalized();
    if (this.unfinished) {
      this.warnDropped();
      // nothing would mask the file, and an error could end the process
      return await new Promise<string>(() => {});
    }
    const saving = this.savingWhole;
    const { contentPath } = await this.addInTurn(() => {
      if (!saving && !this.finalized) return this.currentVersion();
      this.warnDropped();
      // of its own, so that it cannot touch the saved file
      return this.beginVersion(this.createDataEntity());
    });
    this.pathHandedOut = true;
    return contentPath;
  }

  finalize(): Promise<DataHandle> {
    const finalized = this.finalizeAfter(this.added);
    this.finalizing = Promise.allSettled([this.finalizing, finalized]);
    return finalized;
  }

  private async finalizeAfter(added: Promise<unknown>): Promise<DataHandle> {
    await added;
    return await this.finalizeAllocated(undefined);
  }

  private async finalizeAllocated(
    written: { size: number; checksum: string } | undefined,
  ): Promise<DataHandle> {
    this.ensureNotFinalized();

    if (!this.allocated || !this.data) {
      throw new Error(
        `DataWriter "${this.name}" has not been used — nothing to finalize`,
      );
    }
    if (!written) {
      const masked = await this.maskAllocated(this.allocated);
      if (masked) {
        written = { size: masked.size, checksum: masked.checksum };
        this.contentSynced = this.allocated.durable === true;
      }
    }

    if (this.deferred) {
      const { receipt, size } = await this.repo.finalizeVersionDeferred(
        this.modelType,
        this.modelId,
        this.data,
        this.allocated.version,
        this.allocated.priorVersions,
        { contentSynced: this.contentSynced, ...(written ? { written } : {}) },
      );
      this.deferredReceipt = receipt;
      this.finalized = true;
      this.saved = this.allocated;
      this.warnSpecReplaced(this.allocated.replacedSpec);
      return this.buildHandle(this.allocated.version, size);
    }

    const { size, sha256 } = await this.repo.finalizeVersion(
      this.modelType,
      this.modelId,
      this.data,
      this.allocated.version,
      this.allocated.priorVersions,
      { contentSynced: this.contentSynced, ...(written ? { written } : {}) },
    );

    this.finalized = true;
    this.saved = this.allocated;
    this.warnSpecReplaced(this.allocated.replacedSpec);
    // as writeAll reports it: only what was hashed as it was written
    return this.buildHandle(
      this.allocated.version,
      size,
      written ? sha256 : undefined,
    );
  }

  private get ownerDefinition(): OwnerDefinition {
    return this.options.ownerDefinition ?? {
      ownerType: "model-method",
      ownerRef: this.modelId,
    };
  }

  private createDataEntity(): Data {
    return Data.create({
      id: this.dataId,
      name: this.options.name,
      version: 1,
      contentType: this.options.contentType,
      lifetime: this.options.lifetime,
      garbageCollection: this.options.garbageCollection,
      streaming: this.options.streaming ?? false,
      tags: this.tags,
      ownerDefinition: this.ownerDefinition,
      lifecycle: this.options.lifecycle,
    });
  }

  private buildHandle(
    version: number,
    size: number,
    sha256?: string,
  ): DataHandle {
    return {
      name: this.options.name,
      specName: this.options.specName,
      kind: this.options.kind,
      dataId: this.dataId,
      version,
      size,
      ...(sha256 !== undefined ? { sha256 } : {}),
      tags: this.tags,
      metadata: {
        contentType: this.options.contentType,
        lifetime: this.options.lifetime,
        garbageCollection: this.options.garbageCollection,
        streaming: this.options.streaming ?? false,
        tags: this.tags,
        ownerDefinition: { ...this.ownerDefinition },
        ...(this.options.lifecycle
          ? { lifecycle: this.options.lifecycle }
          : {}),
      },
    };
  }

  private ensureNotFinalized(): void {
    if (this.finalized) {
      throw new Error(
        `DataWriter "${this.name}" has already been finalized`,
      );
    }
  }
}

/**
 * vault providers like local_encryption map keys to filenames, so path
 * separators, .. and null bytes are rejected; @ is dropped and / or backslash
 * become -
 */
export function sanitizeVaultKey(key: string): string {
  return key
    .replace(/@/g, "")
    .replace(/[/\\]/g, "-")
    .replace(/\.\./g, ".")
    .replace(/\0/g, "");
}

const VAULT_KEY_SEGMENT_DIGEST_BYTES = 16;

/**
 * Longest vary suffix a generated vault key carries as written: shorter than
 * the hashed form (`h-` and 32 hex digits), so keeping a suffix never makes a
 * key longer than hashing it would.
 */
const MAX_VERBATIM_VAULT_KEY_SEGMENT_LENGTH = 32;

/**
 * lowercase letter/digit/dash suffixes of at most 32 chars stay as written;
 * others become h- plus 32 hex of SHA-256, since @, capitals and long values
 * break or collide in vault keys
 */
async function vaultKeySegment(suffix: string): Promise<string> {
  if (
    suffix.length <= MAX_VERBATIM_VAULT_KEY_SEGMENT_LENGTH &&
    /^[a-z0-9-]+$/.test(suffix)
  ) {
    return suffix;
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(suffix),
  );
  const hex = Array.from(
    new Uint8Array(digest).slice(0, VAULT_KEY_SEGMENT_DIGEST_BYTES),
  )
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `h-${hex}`;
}

export function modelRequiresVault(
  resources: Record<string, ResourceOutputSpec> | undefined,
): boolean {
  if (!resources) return false;
  for (const spec of Object.values(resources)) {
    if (spec.sensitiveOutput) return true;
    if (schemaHoldsSensitiveFields(spec.schema)) return true;
  }
  return false;
}

/**
 * a string is a dot path, the form every release reads from
 * SENSITIVE_FIELDS_TAG; an array lists the keys and indexes, for a place a dot
 * path cannot name
 */
export type SensitiveFieldPath =
  | string
  | (string | number)[]
  | JsonSensitiveField;

/**
 * a vaulted place whose vault value is JSON text for a non-string value, parsed
 * back once resolved
 */
export interface JsonSensitiveField {
  keys: (string | number)[];
  json: true;
}

export interface VaultedFields {
  /**
   * where each stored value and each sensitive field inside one sits, which
   * readers register as a secret once the outer value is restored: a dot path
   * where one names it for every release, else its keys
   */
  paths: (string | (string | number)[])[];
  /**
   * keys of non-string values stored as JSON text that older writers did not
   * vault: inside an array element or record value, a union member's field, or
   * a field under a lazy schema
   */
  jsonKeys: (string | number)[][];
}

interface SensitiveTarget {
  keys: (string | number)[];
  path: string;
  vaultName?: string;
  vaultKey?: string;
  /**
   * Whether the value sits inside an array element or record value, and so
   * needs a vault key of its own per element.
   */
  perElement: boolean;
  originalValue: unknown;
  /**
   * still stored under its own key so a reader of that key keeps getting the
   * current value, while the data keeps the outer reference in its place
   */
  insideStored?: boolean;
  /**
   * outside a sensitiveOutput spec the data then holds an object of those
   * values' references here, not one reference
   */
  holdsStored?: boolean;
  /**
   * a top-level value of a sensitiveOutput spec, read and written by its own
   * key, never as a dot path
   */
  ownKey?: boolean;
}

/**
 * a value inside another being stored is carried by the outer value: one
 * outside any array element or record value is still stored under its own key,
 * one inside an element is not stored again
 */
function findSensitiveTargets(
  data: Record<string, unknown>,
  spec: ResourceOutputSpec,
): { stored: SensitiveTarget[]; found: (string | number)[][] } {
  // Values are read from a snapshot, so that replacing one value with its
  // reference never changes another one stored after it.
  const snapshot = structuredClone(data);
  const targets: SensitiveTarget[] = findSensitiveResourceValues(
    spec.schema,
    snapshot,
  ).map((found) => ({
    keys: found.keys,
    path: found.perElement ? found.path : found.keys.join("."),
    vaultName: found.vaultName,
    vaultKey: found.vaultKey,
    perElement: found.perElement,
    originalValue: found.value,
  }));

  if (spec.sensitiveOutput) {
    const topLevel = new Set<string | number>();
    for (const target of targets) {
      if (target.keys.length === 1) {
        target.ownKey = true;
        topLevel.add(target.keys[0]);
      }
    }
    for (const [key, value] of Object.entries(snapshot)) {
      if (value === undefined || value === null) continue;
      if (!topLevel.has(key)) {
        targets.push({
          keys: [key],
          path: key,
          perElement: false,
          originalValue: value,
          ownKey: true,
        });
      }
    }
  }

  // Looked up by each target's ancestors, so a resource with many elements
  // is checked in time proportional to its targets, not their square.
  const stored = new Set(targets.map((target) => JSON.stringify(target.keys)));
  const kept: SensitiveTarget[] = [];
  const holders = new Set<string>();
  for (const target of targets) {
    const ancestor = outermostStoredAncestor(target.keys, stored);
    if (ancestor === undefined) {
      kept.push(target);
    } else if (!target.perElement) {
      kept.push({ ...target, insideStored: true });
      holders.add(ancestor);
    }
  }
  for (const target of kept) {
    if (!target.insideStored && holders.has(JSON.stringify(target.keys))) {
      target.holdsStored = true;
    }
  }
  return { stored: kept, found: targets.map((target) => target.keys) };
}

/**
 * values reached by walking nested objects alone were vaulted by the earlier
 * writer and read back as JSON text when not a string; any other is newly
 * vaulted and reads back as written
 */
function vaultedBefore3038(
  spec: ResourceOutputSpec,
): (keys: (string | number)[]) => boolean {
  const paths = new Set(extractSensitiveFields(spec.schema).map((f) => f.path));
  return (keys) =>
    keys.every((key) => typeof key === "string" && !key.includes(".")) &&
    paths.has(keys.join("."));
}

function outermostStoredAncestor(
  keys: (string | number)[],
  stored: Set<string>,
): string | undefined {
  for (let length = 1; length < keys.length; length++) {
    const prefix = JSON.stringify(keys.slice(0, length));
    if (stored.has(prefix)) {
      return prefix;
    }
  }
  return undefined;
}

function sensitiveFieldList(
  spec: ResourceOutputSpec,
  data: Record<string, unknown>,
): string {
  let paths = extractSensitiveFields(spec.schema).map((f) => f.path);
  if (paths.length === 0) {
    paths = findSensitiveResourceValues(spec.schema, data).map((f) => f.path);
  }
  return paths.length > 0
    ? `fields ${paths.map((p) => `'${p}'`).join(", ")}`
    : "some fields";
}

/**
 * a record key kept as written in an element vault key: lowercase only, since
 * capitals fold onto lowercase in a case-insensitive vault
 */
const PLAIN_KEY = /^[a-z0-9_-]+$/;

async function shortHash(text: string, hexDigits: number): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("").slice(0, hexDigits);
}

/**
 * vault providers map keys to file and secret names, which have length limits
 * of their own
 */
const MAX_ELEMENT_VAULT_KEY_LENGTH = 200;

/**
 * record keys come from resource data, so other characters become -; a
 * non-plain key also gets 12 hex digits of SHA-256 of the exact keys, keeping
 * case-only differences distinct and each key stable across writes
 */
async function encodeElementKeys(keys: (string | number)[]): Promise<string> {
  let changed = false;
  const encoded = keys.map((key) => {
    if (typeof key === "number" || PLAIN_KEY.test(key)) {
      return String(key);
    }
    changed = true;
    return key.replace(/[^A-Za-z0-9_-]+/g, "-") || "-";
  }).join(".");
  if (!changed) {
    return encoded;
  }
  return `${encoded}-${await shortHash(JSON.stringify(keys), 12)}`;
}

/**
 * outside an element the key is the field vaultKey or derived from model,
 * method, spec, instance and path; inside an element its encoded place is
 * appended so elements never share a key; long keys end in a hash
 */
async function vaultKeyFor(
  target: SensitiveTarget,
  prefix: string,
): Promise<string> {
  if (!target.perElement) {
    if (target.vaultKey !== undefined) return target.vaultKey;
    // A literal dotted key is a different identity from a schema dot-path.
    // Hash its exact name so sanitizing a.b and a..b cannot merge them.
    const field = target.ownKey && String(target.keys[0]).includes(".")
      ? `own-${await vaultKeySegment(String(target.keys[0]))}`
      : target.keys.join(".");
    return sanitizeVaultKey(`${prefix}/${field}`);
  }
  const element = await encodeElementKeys(target.keys);
  const key = target.vaultKey !== undefined
    ? `${target.vaultKey}.${element}`
    : sanitizeVaultKey(`${prefix}/${element}`);
  if (key.length <= MAX_ELEMENT_VAULT_KEY_LENGTH) {
    return key;
  }
  // Cut, and told apart from every other cut key by the hash of the whole.
  const hash = await shortHash(key, 16);
  return `${
    key.slice(0, MAX_ELEMENT_VAULT_KEY_LENGTH - hash.length - 1)
  }-${hash}`;
}

/**
 * no key may hold a dot, which older readers split on, or be empty or one of
 * UNSAFE_PATH_SEGMENTS, which readSensitiveFieldsTag refuses
 */
function writableAsDotPath(keys: (string | number)[]): boolean {
  return keys.every((key) =>
    typeof key === "number" ||
    (key !== "" && !key.includes(".") && !UNSAFE_PATH_SEGMENTS.has(key))
  );
}

function getValueAtKeys(
  data: Record<string, unknown>,
  keys: (string | number)[],
): unknown {
  let current: unknown = data;
  for (const key of keys) {
    if (
      current === null || typeof current !== "object" ||
      !Object.hasOwn(current, key)
    ) {
      return undefined;
    }
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
}

/**
 * nothing is written when the place does not exist: no container is created,
 * and a key is only written as an own property, never through __proto__
 */
function setValueAtKeys(
  data: Record<string, unknown>,
  keys: (string | number)[],
  value: unknown,
): void {
  const parent = getValueAtKeys(data, keys.slice(0, -1));
  const last = keys.at(-1);
  if (
    last === undefined || parent === null || typeof parent !== "object" ||
    !Object.hasOwn(parent, last)
  ) {
    return;
  }
  Object.defineProperty(parent, last, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function setValueCreatingAtKeys(
  data: Record<string, unknown>,
  keys: (string | number)[],
  value: unknown,
): void {
  let current: Record<string | number, unknown> = data;
  for (const key of keys.slice(0, -1)) {
    const next = Object.hasOwn(current, key) ? current[key] : undefined;
    if (next === null || typeof next !== "object") {
      Object.defineProperty(current, key, {
        value: {},
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    current = current[key] as Record<string | number, unknown>;
  }
  const last = keys.at(-1);
  if (last === undefined) return;
  Object.defineProperty(current, last, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * snapshots original values before any mutation, prepares vault references and
 * validates all write targets, then stores the snapshots in the vault; data is
 * mutated in place
 */
export async function processSensitiveResourceData(
  data: Record<string, unknown>,
  spec: ResourceOutputSpec,
  vaultService: VaultService,
  modelType: ModelType,
  modelId: string,
  methodName: string,
  specName: string,
  instanceName: string,
  callbacks?: DataWriterCallbacks,
): Promise<VaultedFields> {
  const prepared = await prepareSensitiveResourceData(
    data,
    spec,
    vaultService,
    modelType,
    modelId,
    methodName,
    specName,
    instanceName,
    callbacks,
  );
  await prepared.store();
  return { paths: prepared.paths, jsonKeys: prepared.jsonKeys };
}

interface PreparedSensitiveResourceData extends VaultedFields {
  store(): Promise<void>;
}

/**
 * the resource writer validates the final serialized bytes before committing
 * these snapshotted values, so a rejected update cannot change the secrets an
 * existing resource still references
 */
async function prepareSensitiveResourceData(
  data: Record<string, unknown>,
  spec: ResourceOutputSpec,
  vaultService: VaultService,
  modelType: ModelType,
  modelId: string,
  methodName: string,
  specName: string,
  instanceName: string,
  callbacks?: DataWriterCallbacks,
): Promise<PreparedSensitiveResourceData> {
  const { stored: fieldsWithValues, found } = findSensitiveTargets(data, spec);

  if (fieldsWithValues.length === 0) {
    return { paths: [], jsonKeys: [], store: () => Promise.resolve() };
  }

  // Validate vault availability. Reserved vaults (such as the _token-secrets
  // control-plane vault serve registers) never hold user data, so only user
  // vaults count.
  const userVaultNames = vaultService.getUserVaultNames();
  const implicitRefusal = vaultService.implicitVaultRefusal();
  if (userVaultNames.length === 0 && !implicitRefusal) {
    const fieldList = fieldsWithValues.map((f) => `'${f.path}'`).join(", ");
    throw new Error(
      `Cannot persist data: fields ${fieldList} are marked as sensitive ` +
        `but no vault is configured. Create a vault using: swamp vault create <type> <name>`,
    );
  }

  // every target and key is resolved and decided under the run's vault access
  // before the first value is stored, so a refusal (even a mid-run grant revoke
  // or key-conditioned grant) leaves no field orphaned
  const keyPrefix =
    `${modelType.normalized}/${modelId}/${methodName}/${specName}/${instanceName}`;
  const targets = [];
  for (const field of fieldsWithValues) {
    if (implicitRefusal && (field.vaultName ?? spec.vaultName) === undefined) {
      throw implicitRefusal;
    }
    const targetVault = resolveSensitiveOutputVault(
      { fieldVaultName: field.vaultName, specVaultName: spec.vaultName },
      vaultService,
    ) ?? userVaultNames[0];
    if (isReservedVaultName(targetVault)) {
      throw new Error(
        `Cannot store sensitive field '${field.path}': vault '${targetVault}' is reserved for internal use`,
      );
    }
    const vaultKey = await vaultKeyFor(field, keyPrefix);
    targets.push({ field, targetVault, vaultKey });
  }
  const targetFields = new Map<string, string>();
  for (const { field, targetVault, vaultKey } of targets) {
    const fieldName = field.path;
    const target = `${targetVault}\0${vaultKey}`;
    const previous = targetFields.get(target);
    if (previous !== undefined) {
      throw new Error(
        `Sensitive fields '${previous}' and '${fieldName}' target the same vault key in '${targetVault}'. Configure distinct vaultKey values.`,
      );
    }
    targetFields.set(target, fieldName);
  }
  const access = currentVaultAccess();
  if (access) {
    const checked = new Set<string>();
    for (const { targetVault, vaultKey } of targets) {
      const pair = `${targetVault}\0${vaultKey}`;
      if (checked.has(pair)) continue;
      checked.add(pair);
      await access.check(targetVault, "write", "put", vaultKey);
    }
  }

  const writes = targets.map(({ field, targetVault, vaultKey }) => ({
    field,
    targetVault,
    vaultKey,
    value: typeof field.originalValue === "string"
      ? field.originalValue
      : JSON.stringify(field.originalValue),
  }));
  const refOf = (targetVault: string, vaultKey: string) =>
    `\${{ vault.get('${targetVault}', '${vaultKey}') }}`;
  // a container holding another stored field is an object of those fields'
  // references, the whole container also stored under its own key; a
  // sensitiveOutput spec keeps one reference per top-level value
  const asObject = (field: SensitiveTarget) =>
    field.holdsStored === true && !spec.sensitiveOutput;
  for (const { field, targetVault, vaultKey } of writes) {
    if (!field.insideStored) {
      setValueAtKeys(
        data,
        field.keys,
        asObject(field) ? {} : refOf(targetVault, vaultKey),
      );
    }
  }
  if (!spec.sensitiveOutput) {
    // Outer fields first, so a deeper field's reference replaces an outer
    // one's, as setting dot paths in order always has.
    const inside = writes
      .filter(({ field }) => field.insideStored)
      .sort((a, b) => a.field.keys.length - b.field.keys.length);
    for (const { field, targetVault, vaultKey } of inside) {
      setValueCreatingAtKeys(data, field.keys, refOf(targetVault, vaultKey));
    }
  }

  const referenced = fieldsWithValues.filter((f) => !f.insideStored);
  const vaultedBefore = vaultedBefore3038(spec);
  return {
    // A field inside a stored value holds no reference, so every reader
    // finds nothing to resolve there; a reader that restores the outer value
    // registers the field's value as a secret.
    paths: found.map((keys) => writableAsDotPath(keys) ? keys.join(".") : keys),
    // listed as JSON-text values: those inside an element, a union member's
    // field, a field under a lazy schema, or otherwise not vaulted by older
    // writers; a container holding a stored field is never listed
    jsonKeys: referenced
      .filter((f) =>
        typeof f.originalValue !== "string" && !f.holdsStored &&
        (f.perElement || !vaultedBefore(f.keys))
      )
      .map((f) => f.keys),
    store: async () => {
      for (const { field, targetVault, vaultKey, value } of writes) {
        await vaultService.put(targetVault, vaultKey, value);
        logger.debug(
          "Stored sensitive field '{fieldPath}' in vault '{vaultName}' with key '{vaultKey}'",
          { fieldPath: field.path, vaultName: targetVault, vaultKey },
        );
        callbacks?.onEvent?.({
          type: "vault_secret_stored",
          fieldPath: field.path,
          vaultName: targetVault,
          vaultKey,
        });
      }
    },
  };
}

function writtenReferences(
  data: Record<string, unknown>,
  vaultedPaths: VaultedFields["paths"],
  sensitiveOutput: boolean,
): Set<string> {
  // A sensitive object with a sensitive field inside holds that field's
  // reference rather than its own, so only string values are references.
  const references = new Set<string>();
  const candidates = sensitiveOutput && vaultedPaths.length > 0
    ? Object.values(data)
    : vaultedPaths.map((path) =>
      typeof path === "string"
        ? getNestedValue(data, path)
        : getValueAtKeys(data, path)
    );
  for (const reference of candidates) {
    if (typeof reference === "string") references.add(reference);
  }
  return references;
}

const NAMED_PLAIN_FIELDS = 3;

/** each field once, whatever the element, and named masked: a name can hold a secret */
function plainFieldsHoldingReadValues(
  data: Record<string, unknown>,
  references: ReadonlySet<string>,
  declaredKeys: ReadonlySet<string>,
  redactor: SecretRedactor,
): string[] {
  const fields = new Set<string>();
  const seen = new Set<object>();
  const pending: { node: unknown; path: string }[] = [{ node: data, path: "" }];
  while (pending.length > 0) {
    const { node, path } = pending.pop()!;
    if (typeof node === "string" || typeof node === "number") {
      if (
        !fields.has(path) && !references.has(String(node)) &&
        redactor.leavesShownSecretIn(node)
      ) fields.add(path);
    } else if (Array.isArray(node)) {
      if (seen.has(node)) continue;
      seen.add(node);
      for (const child of node) {
        pending.push({ node: child, path: `${path}[]` });
      }
    } else if (isPlainObject(node)) {
      if (seen.has(node)) continue;
      seen.add(node);
      for (const [key, child] of Object.entries(node)) {
        const childPath = path === "" ? key : `${path}.${key}`;
        if (!declaredKeys.has(key) && redactor.leavesShownSecretIn(key)) {
          fields.add(childPath);
        }
        pending.push({ node: child, path: childPath });
      }
    }
  }
  return [...fields].map((field) => redactor.redact(field)).sort();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * redacts registered secrets except inside vault references: a generated key
 * embeds the instance name, which may hold a secret, and redacting it would
 * point the reference at a key the vault lacks
 */
function redactOutsideVaultReferences(
  data: Record<string, unknown>,
  vaultedPaths: VaultedFields["paths"],
  redactor: SecretRedactor,
  sensitiveOutput: boolean,
): string {
  // The JSON shape, so dates and toJSON behave as they do in the bytes
  // that will be persisted.
  const shape: unknown = JSON.parse(JSON.stringify(data));
  const references = writtenReferences(data, vaultedPaths, sensitiveOutput);
  const redactText = (text: string): string =>
    references.has(text) ? text : redactor.redactStoredField(text);
  // never hidden whole: names that became the same would lose a value
  const redactName = (name: string): string =>
    references.has(name) ? name : redactor.redactStored(name);
  // Text redaction also changes property names. Refuse sibling names that
  // would collide, rather than let a later name choose an unvaulted value
  // for a tagged field.
  if (vaultedPaths.length > 0) {
    const checkKeys = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const child of value) checkKeys(child);
      } else if (value !== null && typeof value === "object") {
        const names = new Set<string>();
        for (const [key, child] of Object.entries(value)) {
          const name = redactName(key);
          if (names.has(name)) {
            throw new Error(
              "Cannot persist sensitive data: redaction would merge object property names. Use distinct names that contain no secrets.",
            );
          }
          names.add(name);
          checkKeys(child);
        }
      }
    };
    checkKeys(shape);
  }
  const redactNode = (node: unknown): unknown => {
    if (typeof node === "string") return redactText(node);
    if (redactor.isStoredSecret(JSON.stringify(node))) return "***";
    if (Array.isArray(node)) return node.map(redactNode);
    if (node !== null && typeof node === "object") {
      return Object.fromEntries(
        Object.entries(node).map((
          [key, child],
        ) => [redactName(key), redactNode(child)]),
      );
    }
    return node;
  };
  return JSON.stringify(redactNode(shape));
}

/**
 * throws when this host cannot store the name; warns once per name that will
 * not store correctly on Windows so a Linux or macOS author sees it; the name
 * is never changed
 */
function checkDataNamePortability(
  name: string,
  modelType: ModelType,
  os: typeof Deno.build.os,
  warned: Set<string>,
  onEvent?: (event: MethodExecutionEvent) => void,
): void {
  const portability = dataNamePortability(name, os);
  if (portability.kind === "refuse") {
    throw wordedError(
      wordedText((w) =>
        `Data name '${name}' in ${w.noun} '${modelType.normalized}' ${portability.problem}, ` +
        `so this Windows host cannot store it. Use a different name.`
      ),
    );
  }
  if (portability.kind === "warn" && !warned.has(name)) {
    warned.add(name);
    onEvent?.({
      type: "data_name_portability_warning",
      message: `Data name '${name}' ${portability.problem}, ` +
        `so it will not store correctly on Windows. ` +
        `Use a different name to keep this data portable.`,
    });
  }
}

async function settledBy(
  settle: () => SettleClaim | undefined,
  write: Promise<DataHandle>,
): Promise<DataHandle> {
  try {
    const handle = await write;
    settle()?.(true);
    return handle;
  } catch (error) {
    settle()?.(false);
    throw error;
  }
}

export type ResourceSizePolicySource =
  | ResourceSizePolicy
  | (() => Promise<ResourceSizePolicy>);

export function repoResourceSizePolicy(
  repo: UnifiedDataRepository,
): () => Promise<ResourceSizePolicy> {
  return () =>
    repo.resolveResourceSizePolicy?.() ??
      Promise.resolve(ResourceSizePolicy.DEFAULT);
}

/** swamp writes these itself for a behavior whose type has a lifecycle */
function lifecycleReservedRefusal(
  modelType: ModelType,
  name: string,
): Error | undefined {
  const own = modelRegistry.get(modelType)?.lifecycle;
  if (!lifecycleReservesName({ type: modelType, lifecycle: own }, name)) {
    return undefined;
  }
  return wordedError(
    wordedText((w) =>
      `Data name '${name}' is reserved for the lifecycle of ${w.noun} '${modelType.normalized}': ` +
      `swamp records transitions there itself. Use a different name.`
    ),
  );
}

export function createResourceWriter(
  repo: UnifiedDataRepository,
  modelType: ModelType,
  modelId: string,
  resources: Record<string, ResourceOutputSpec>,
  tagOverrides?: Record<string, string>,
  dataOutputOverrides?: Array<{
    specName: string;
    lifetime?: Lifetime;
    garbageCollection?: GarbageCollectionPolicy;
    tags?: Record<string, string>;
    resolvedVarySuffix?: string;
    vaultName?: string;
  }>,
  definitionTags?: Record<string, string>,
  runtimeTags?: Record<string, string>,
  definitionName?: string,
  vaultService?: VaultService,
  methodName?: string,
  onEvent?: (event: MethodExecutionEvent) => void,
  redactor?: SecretRedactor,
  deferred = false,
  os: typeof Deno.build.os = Deno.build.os,
  outputNames?: ExecutionOutputNames,
  attributeBudget?: ResourceAttributeBudget,
  // a behavior's own writes pass the repo's policy; internal writers keep the
  // default, so a repo's maxBytes never refuses swamp's own records
  sizePolicy: ResourceSizePolicySource = ResourceSizePolicy.DEFAULT,
  // a caller that builds a writer per write passes its own, to warn once
  readValueWarned: Set<string> = new Set(),
  onVaultValueStored: ((event: VaultValueStoredEvent) => void) | undefined =
    onEvent,
): {
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
    overrides?: ResourceWriteOverrides,
  ) => Promise<DataHandle>;
  getHandles: () => DataHandle[];
  getDeferredReceipts: () => DeferredWriteReceipt[];
} {
  const handles: DataHandle[] = [];
  const deferredReceipts: DeferredWriteReceipt[] = [];
  const portabilityWarned = new Set<string>();
  const sizeWarned = new Set<string>();
  let resolvedSizePolicy: Promise<ResourceSizePolicy> | undefined;
  const effectiveSizePolicy = () =>
    resolvedSizePolicy ??= typeof sizePolicy === "function"
      ? sizePolicy()
      : Promise.resolve(sizePolicy);
  let attributesOmittedLogged = false;
  const assertWriteTagsUnreserved = writeTagsGuard(
    modelType,
    definitionTags,
    tagOverrides,
    runtimeTags,
    dataOutputOverrides,
  );
  const warnStampedTags = stampedTagWarner(
    modelType,
    definitionTags,
    tagOverrides,
    runtimeTags,
    dataOutputOverrides,
    definitionName ? onEvent : undefined,
  );
  const writerLogger = getLogger([
    "swamp",
    "data-writer",
    ...(definitionName ? [definitionName] : []),
  ]);

  const writeResource = markStreamsLongText((
    specName: string,
    name: string,
    data: Record<string, unknown>,
    overrides?: ResourceWriteOverrides,
  ): Promise<DataHandle> => {
    const claimed: { settle?: SettleClaim } = {};
    return settledBy(
      () => claimed.settle,
      writeClaimedResource(specName, name, data, overrides, claimed),
    );
  });

  // leaves out every field that holds a secret: its stored form is a vault
  // reference, which this write would vault again as if it were the value
  const lastPlainState = async (
    instanceName: string,
    specName: string,
    hasSensitiveFields: boolean,
  ): Promise<Record<string, unknown>> => {
    const last = await repo.findByName(modelType, modelId, instanceName);
    if (
      !last || last.name !== instanceName || last.tags["specName"] !== specName
    ) return {};
    const places = parseSensitiveFieldsTag(last.tags);
    if (
      places === SENSITIVE_FIELDS_ALL || (places === null && hasSensitiveFields)
    ) return {};
    const secret = new Set(
      (places ?? []).map((place) => String(placeKeysOf(place)[0])),
    );
    const state = await readLastKnownState(
      repo,
      modelType,
      modelId,
      last,
      definitionName,
    );
    return Object.fromEntries(
      Object.entries(state ?? {}).filter(([key]) => !secret.has(key)),
    );
  };

  const writeClaimedResource = async (
    specName: string,
    name: string,
    written: Record<string, unknown>,
    overrides: ResourceWriteOverrides | undefined,
    claimed: { settle?: SettleClaim },
  ): Promise<DataHandle> => {
    // only a top-level source streams, as only there an empty string stands
    // in for it exactly in validation; a deeper one is read into a string
    let data = replaceLongTextSources(
      written,
      (source, atTopLevel) => atTopLevel ? source : readLongText(source),
    ) as Record<string, unknown>;
    const streamsLongText = Object.values(data).some(isLongTextSource);
    const spec = resources[specName];
    if (!spec) {
      const declared = Object.keys(resources).join(", ");
      throw wordedError(
        wordedText((w) =>
          `Undeclared resource spec '${specName}' in ${w.noun} '${modelType.normalized}'. ` +
          `Declared resource specs: ${declared || "(none)"}`
        ),
      );
    }

    // Validate data against schema (warn on failure, don't throw)
    const validationResult = spec.schema.safeParse(
      streamsLongText
        ? replaceLongTextSources(data, () => "") as Record<string, unknown>
        : data,
    );
    if (!validationResult.success) {
      const formattedError = validationResult.error instanceof z.ZodError
        ? validationResult.error.issues.map((i: z.ZodIssue) =>
          `${i.message} at "${i.path.join(".")}"`
        ).join("; ")
        : String(validationResult.error);
      writerLogger.debug(
        "Resource '{specName}' (instance '{name}') data does not match schema: {error}",
        { specName, name, error: formattedError },
      );
      onEvent?.({
        type: "schema_validation_warning",
        specName,
        instanceName: name,
        error: formattedError,
      });
    }

    if (typeof name !== "string" || name.trim() === "") {
      throw wordedError(
        wordedText((w) =>
          `writeResource: instance name must be a non-empty string for spec '${specName}' ` +
          `in ${w.noun} '${modelType.normalized}', got ${typeof name}`
        ),
      );
    }

    if (isReservedDataName(name)) {
      throw wordedError(
        wordedText((w) =>
          `Data name '${name}' is reserved for internal use in ${w.noun} '${modelType.normalized}'. ` +
          `Use a different name.`
        ),
      );
    }
    const lifecycleRefusal = lifecycleReservedRefusal(modelType, name);
    if (lifecycleRefusal) throw lifecycleRefusal;

    let instanceName = name;
    let varySuffix: string | undefined;

    assertWriteTagsUnreserved("resource", specName, spec.tags, overrides?.tags);
    warnStampedTags("resource", specName, spec.tags, overrides?.tags);

    // tag precedence, lowest to highest: type, definition, spec defaults,
    // method overrides, specName, workflow, runtime, data output overrides,
    // then the writer's own stamps
    const resolvedTags: Record<string, string> = {
      type: "resource",
      ...(definitionTags ?? {}),
      ...(spec.tags ?? {}),
      ...(overrides?.tags ?? {}),
    };

    resolvedTags["specName"] = specName;

    if (tagOverrides) {
      Object.assign(resolvedTags, tagOverrides);
    }

    if (runtimeTags) {
      Object.assign(resolvedTags, runtimeTags);
    }

    let lifetime = overrides?.lifetime ?? spec.lifetime;
    let garbageCollection = overrides?.garbageCollection ??
      spec.garbageCollection;

    let effectiveSpec = spec;
    if (dataOutputOverrides) {
      const override = dataOutputOverrides.find(
        (o) => o.specName === specName,
      );
      if (override) {
        lifetime = override.lifetime ?? lifetime;
        garbageCollection = override.garbageCollection ?? garbageCollection;
        if (override.tags) {
          Object.assign(resolvedTags, override.tags);
        }
        if (override.resolvedVarySuffix) {
          varySuffix = override.resolvedVarySuffix;
          instanceName = `${instanceName}-${override.resolvedVarySuffix}`;
        }
        const vaultName = overriddenSpecVaultName(
          spec.vaultName,
          override.vaultName,
        );
        if (vaultName !== spec.vaultName) {
          effectiveSpec = { ...spec, vaultName };
        }
      }
    }

    // Stamped after every override, so only the writer sets it.
    resolvedTags[RECORD_KIND_TAG] = "resource";
    // serve authorizes data whose definition is gone under this name
    if (definitionName) {
      resolvedTags["modelName"] = definitionName;
    }
    if (spec.display === false) {
      resolvedTags[SUMMARY_DISPLAY_TAG] = SUMMARY_DISPLAY_HIDDEN;
    }

    claimed.settle = outputNames?.claim(instanceName, "resource", specName);

    checkDataNamePortability(
      instanceName,
      modelType,
      os,
      portabilityWarned,
      onEvent,
    );

    const hasSensitiveFields = effectiveSpec.sensitiveOutput ||
      schemaHoldsSensitiveFields(effectiveSpec.schema);
    let streamsSource = streamsLongText;
    // redaction and vaulting work on the whole text, so they get it whole
    const readSources = () => {
      if (!streamsSource) return;
      streamsSource = false;
      data = replaceLongTextSources(data, readLongText) as Record<
        string,
        unknown
      >;
    };
    if (redactor?.hasStoredSecrets || hasSensitiveFields) readSources();
    if (hasSensitiveFields && !vaultService) {
      const detail = effectiveSpec.sensitiveOutput
        ? `resource '${specName}' is marked sensitiveOutput`
        : `${
          sensitiveFieldList(effectiveSpec, data)
        } in resource '${specName}' are marked as sensitive`;
      throw new Error(
        `Cannot persist data: ${detail} but no vault is configured. ` +
          `Create a vault using: swamp vault create <type> <name>`,
      );
    }
    if (overrides?.lifecycle === "deleted") {
      data = {
        ...await lastPlainState(instanceName, specName, hasSensitiveFields),
        deletedAt: new Date().toISOString(),
        ...data,
        ...(methodName ? { deletedByMethod: methodName } : {}),
      };
    }
    let vaultedPaths: VaultedFields["paths"] = [];
    let sensitiveWrite: PreparedSensitiveResourceData | undefined;
    if (vaultService && methodName && hasSensitiveFields) {
      sensitiveWrite = await prepareSensitiveResourceData(
        data,
        effectiveSpec,
        vaultService,
        modelType,
        modelId,
        methodName,
        specName,
        // the vary suffix is part of the key, so each vary instance keeps its
        // own secret
        varySuffix === undefined
          ? name
          : `${name}-${await vaultKeySegment(varySuffix)}`,
        { onEvent },
      );
      vaultedPaths = sensitiveWrite.paths;
      if (vaultedPaths.length > 0) {
        if (effectiveSpec.sensitiveOutput) {
          resolvedTags[SENSITIVE_FIELDS_TAG] = SENSITIVE_FIELDS_ALL;
        } else {
          // Dot paths go where every swamp release reads them; the rest only
          // in the tag that names keys exactly.
          resolvedTags[SENSITIVE_FIELDS_TAG] = JSON.stringify(
            vaultedPaths.filter((p) => typeof p === "string"),
          );
          const keyPaths = vaultedPaths.filter((p) => Array.isArray(p));
          if (keyPaths.length > 0) {
            resolvedTags[SENSITIVE_FIELD_KEYS_TAG] = JSON.stringify(keyPaths);
          }
          if (sensitiveWrite.jsonKeys.length > 0) {
            resolvedTags[SENSITIVE_FIELD_JSON_TAG] = JSON.stringify(
              sensitiveWrite.jsonKeys,
            );
          }
        }
      }
    }

    const sensitiveFields = parseSensitiveFieldsTag(resolvedTags);
    const referenceIds = (value: Record<string, unknown>) =>
      sensitiveVaultReferences(value, sensitiveFields)
        .map((ref) => JSON.stringify([ref.vaultName, ref.key])).sort();
    const generatedReferences = referenceIds(data);
    // the whole path redacts and checks references on the whole text; anything
    // else streams, so a large resource is never held as JSON text and bytes
    let encoded: Uint8Array | undefined;
    let json: StreamingJson | undefined;
    if (redactor?.hasStoredSecrets || vaultedPaths.length > 0) {
      readSources();
      const serialized = redactor?.hasStoredSecrets
        ? redactOutsideVaultReferences(
          data,
          vaultedPaths,
          redactor,
          effectiveSpec.sensitiveOutput === true,
        )
        : JSON.stringify(data);
      if (vaultedPaths.length > 0) {
        // redaction keeps the payload valid JSON
        const persisted: unknown = JSON.parse(serialized);
        if (
          persisted === null || typeof persisted !== "object" ||
          Array.isArray(persisted) ||
          JSON.stringify(
              referenceIds(persisted as Record<string, unknown>),
            ) !==
            JSON.stringify(generatedReferences)
        ) {
          throw new Error(
            "Cannot persist sensitive data: serialization or redaction changed the generated vault references.",
          );
        }
        resolvedTags[SENSITIVE_FIELDS_VERSION_TAG] = SENSITIVE_FIELDS_VERSION;
      }
      encoded = new TextEncoder().encode(serialized);
    } else {
      json = StreamingJson.resolve(data);
      if (!json.streams) encoded = json.bytes();
    }
    const byteLength = encoded?.length ?? json!.byteLength();

    const policy = await effectiveSizePolicy();
    const verdict = policy.classify(byteLength);
    if (verdict !== "ok") {
      const written = {
        modelType: modelType.normalized,
        definitionName,
        methodName,
        specName,
        name: instanceName,
      };
      if (verdict === "refuse") {
        throw new ResourceTooLargeError(
          written,
          byteLength,
          policy.maxBytes!,
        );
      }
      const warnKey = `${specName}\0${instanceName}`;
      if (!sizeWarned.has(warnKey)) {
        sizeWarned.add(warnKey);
        resourceSizeLogger.warn(escapeLogTemplate(
          `${describeWrittenResource(written)} is ${
            describeByteCount(byteLength)
          }, past the ${
            describeByteCount(policy.warnBytes)
          } warning threshold; runs that load many resources this large together can run out of memory. ` +
            `Change the threshold with resourceSize.warnBytes in .swamp.yaml.`,
        ));
      }
    }

    // Commit only after the final reference and redaction checks have passed.
    await sensitiveWrite?.store();

    const resolvedOptions: ResolvedDataWriterOptions = {
      name: instanceName,
      specName,
      kind: "resource",
      lifecycle: overrides?.lifecycle,
      contentType: "application/json",
      lifetime,
      garbageCollection,
      tags: resolvedTags,
      ownerDefinition: {
        ownerType: "model-method",
        ownerRef: modelId,
        ...(tagOverrides?.["workflowId"]
          ? { workflowId: tagOverrides["workflowId"] }
          : {}),
        ...(tagOverrides?.["workflowRunId"]
          ? { workflowRunId: tagOverrides["workflowRunId"] }
          : {}),
        ...(tagOverrides?.["workflow"]
          ? { workflowName: tagOverrides["workflow"] }
          : {}),
        ...(tagOverrides?.["job"] ? { jobName: tagOverrides["job"] } : {}),
        ...(tagOverrides?.["step"] ? { stepName: tagOverrides["step"] } : {}),
        ...(tagOverrides?.["source"] ? { source: tagOverrides["source"] } : {}),
      },
    };

    const writer = new DefaultDataWriter(
      repo,
      modelType,
      modelId,
      resolvedOptions,
      onEvent ? { onEvent } : {},
      deferred,
    );

    const handle = encoded
      ? await writer.writeAll(encoded)
      : await writer.writeStream(ReadableStream.from(json!.chunks()));
    if (redactor?.hasShownSecrets && !readValueWarned.has(specName)) {
      const fields = plainFieldsHoldingReadValues(
        data,
        writtenReferences(
          data,
          vaultedPaths,
          effectiveSpec.sensitiveOutput === true,
        ),
        schemaDeclaredKeys(effectiveSpec.schema),
        redactor,
      );
      if (fields.length > 0) {
        readValueWarned.add(specName);
        const more = fields.length - NAMED_PLAIN_FIELDS;
        const message = `Resource '${specName}' stores a value that came ` +
          `from a vault, unmasked, in ${
            fields.slice(0, NAMED_PLAIN_FIELDS).join(", ")
          }${more > 0 ? ` and ${more} more` : ""}. If it is a secret, mark ` +
          `its field sensitive in the resource schema, or the argument that ` +
          `takes it sensitive in the arguments schema.`;
        if (onVaultValueStored) {
          onVaultValueStored({ type: "vault_value_stored_warning", message });
        } else writerLogger.warn(escapeLogTemplate(message));
      }
    }
    if (streamsSource) {
      // a source is read from disk that its owner removes, and is never
      // stringified; it is charged to the budget like any resource its size
      attributeBudget?.admit(handle.size);
      writerLogger.debug(
        "Resource attributes holding a spooled output are left off their handle: {specName} {name}",
        { specName, name: instanceName },
      );
    } else if (!attributeBudget || attributeBudget.admit(handle.size)) {
      handle.attributes = { ...data };
    } else if (!attributesOmittedLogged) {
      attributesOmittedLogged = true;
      writerLogger.debug(
        "Resource attributes past {cap} bytes in this run are left off their handles, starting at {specName} {name}",
        { cap: attributeBudget.capBytes, specName, name: instanceName },
      );
    }
    handles.push(handle);
    const receipt = writer.getDeferredReceipt();
    if (receipt) {
      deferredReceipts.push(receipt);
    }
    return handle;
  };

  return {
    writeResource,
    getHandles: () => [...handles],
    getDeferredReceipts: () => [...deferredReceipts],
  };
}

/**
 * read sites use this tag to limit vault reference resolution to these paths,
 * so untrusted data in non-sensitive fields is never resolved as a vault
 * reference
 */
export const SENSITIVE_FIELDS_TAG = "_swamp.sensitiveFields";

/**
 * marks records written under the current write-path invariants; older records
 * can carry forged tags or unvaulted reference text, so their field tag alone
 * cannot authorize a remote resource claim
 */
export const SENSITIVE_FIELDS_VERSION_TAG = "_swamp.sensitiveFieldsVersion";
export const SENSITIVE_FIELDS_VERSION = "1";

export { RECORD_KIND_TAG };

export const SENSITIVE_FIELDS_ALL = "*";

const typeAuthorRemedy = (w: BehaviorWords) =>
  `The ${w.noun} type's author must remove it.`;

/**
 * readers trust reserved tags and SENSITIVE_FIELDS_TAG picks which fields
 * resolve vault references, so only vaulting may set one; the message names the
 * key and source, never the possibly sensitive value
 */
export function reservedTagRefusal(
  tags: Record<string, string> | undefined,
  source: (w: BehaviorWords) => string,
  remedy: (w: BehaviorWords) => string = () => "Remove it.",
): WordedText | undefined {
  if (!tags) return undefined;
  const key = findReservedTagKey(tags);
  if (key === undefined) return undefined;
  const reason = key.startsWith(RESERVED_TAG_PREFIX)
    ? `tag keys starting with '${RESERVED_TAG_PREFIX}' are written by swamp alone`
    : `swamp writes the '${key}' tag itself to record which spec wrote the data`;
  return wordedText((w) =>
    `Tag '${key}' from ${source(w)} is reserved: ${reason}. ${remedy(w)}`
  );
}

/**
 * the source keeps its own tag, a workflow's or definition's tags still
 * apply to it for grants and search, so this never says the tag is ignored
 */
export function stampedTagNotice(
  tags: Record<string, string> | undefined,
  source: (w: BehaviorWords) => string,
  remedy: (w: BehaviorWords) => string = () =>
    "Use another key for your own value.",
): WordedText | undefined {
  if (!tags) return undefined;
  const [key] = findWriterStampedTagKeys(tags);
  if (key === undefined) return undefined;
  return wordedText((w) =>
    `Tag '${key}' from ${
      source(w)
    } is not written to the data: swamp records the ${w.noun} that wrote the data under that key. ${
      remedy(w)
    }`
  );
}

export function assertNoReservedTags(
  tags: Record<string, string> | undefined,
  source: (w: BehaviorWords) => string,
  remedy?: (w: BehaviorWords) => string,
): void {
  const refusal = reservedTagRefusal(tags, source, remedy);
  if (refusal) throw wordedError(refusal);
}

/**
 * tag sources that exist before the method runs; a caller checking only
 * workflow-authored sources leaves out modelType
 */
export interface RunTagSources {
  modelType?: ModelType;
  definitionTags?: Record<string, string>;
  specs?: ReadonlyArray<{
    kind: "resource" | "file";
    specName: string;
    tags?: Record<string, string>;
  }>;
  tagOverrides?: Record<string, string>;
  runtimeTags?: Record<string, string>;
  dataOutputOverrides?: ReadonlyArray<{
    specName: string;
    tags?: Record<string, string>;
  }>;
}

type TagNotice = (
  tags: Record<string, string> | undefined,
  source: (w: BehaviorWords) => string,
  remedy?: (w: BehaviorWords) => string,
) => WordedText | undefined;

/** one notice per source that has one, in tag precedence order */
function runTagNotices(
  sources: RunTagSources,
  notice: TagNotice,
): WordedText[] {
  const inType = (w: BehaviorWords) =>
    sources.modelType
      ? ` in ${w.noun} type '${sources.modelType.normalized}'`
      : "";
  return [
    notice(sources.definitionTags, (w) => `the ${w.noun} definition's tags`),
    ...(sources.specs ?? []).map((spec) =>
      notice(
        spec.tags,
        (w) =>
          `the default tags of ${spec.kind} spec '${spec.specName}'${
            inType(w)
          }`,
        typeAuthorRemedy,
      )
    ),
    notice(sources.tagOverrides, () => "the workflow's tags"),
    notice(sources.runtimeTags, () => "--tag"),
    ...(sources.dataOutputOverrides ?? []).map((override) =>
      notice(
        override.tags,
        () => `the data output override for spec '${override.specName}'`,
      )
    ),
  ].filter((found): found is WordedText => found !== undefined);
}

export function reservedRunTagRefusal(
  sources: RunTagSources,
): WordedText | undefined {
  return runTagNotices(sources, reservedTagRefusal)[0];
}

export function stampedRunTagNotices(sources: RunTagSources): WordedText[] {
  return runTagNotices(sources, stampedTagNotice);
}

export function outputSpecTags(
  modelDef: Pick<ModelDefinition, "resources" | "files">,
): NonNullable<RunTagSources["specs"]> {
  return [
    ...Object.entries(modelDef.resources ?? {}).map(([specName, spec]) => ({
      kind: "resource" as const,
      specName,
      tags: spec.tags,
    })),
    ...Object.entries(modelDef.files ?? {}).map(([specName, spec]) => ({
      kind: "file" as const,
      specName,
      tags: spec.tags,
    })),
  ];
}

/**
 * the method execution service calls it before anything executes; the writers
 * call it again on every write, with the method's own write overrides, as the
 * backstop
 */
export function assertNoReservedRunTags(sources: RunTagSources): void {
  const refusal = reservedRunTagRefusal(sources);
  if (refusal) throw wordedError(refusal);
}

function writeTagsGuard(
  modelType: ModelType,
  definitionTags: Record<string, string> | undefined,
  tagOverrides: Record<string, string> | undefined,
  runtimeTags: Record<string, string> | undefined,
  dataOutputOverrides:
    | Array<{ specName: string; tags?: Record<string, string> }>
    | undefined,
): (
  kind: "resource" | "file",
  specName: string,
  specTags: Record<string, string> | undefined,
  overrideTags: Record<string, string> | undefined,
) => void {
  return (kind, specName, specTags, overrideTags) => {
    assertNoReservedRunTags({
      modelType,
      definitionTags,
      specs: [{ kind, specName, tags: specTags }],
      tagOverrides,
      runtimeTags,
      dataOutputOverrides: dataOutputOverrides?.filter((o) =>
        o.specName === specName
      ),
    });
    assertNoReservedTags(
      overrideTags,
      (w) =>
        `the write overrides of ${kind} spec '${specName}' in ${w.noun} type '${modelType.normalized}'`,
      typeAuthorRemedy,
    );
  };
}

/**
 * a method's resource and file writers warn independently, so they share this
 * to report each stamped-tag source once per method run
 */
export function stampedTagWarningsOnce(
  onEvent: ((event: MethodExecutionEvent) => void) | undefined,
): ((event: MethodExecutionEvent) => void) | undefined {
  if (!onEvent) return undefined;
  const reported = new Set<string>();
  return (event) => {
    if (event.type === "stamped_tag_ignored") {
      if (reported.has(event.message)) return;
      reported.add(event.message);
    }
    onEvent(event);
  };
}

/**
 * warns once per source, as the run reports each problem source once; each
 * step builds its own writers, so a workflow-level source warns per step
 */
function stampedTagWarner(
  modelType: ModelType,
  definitionTags: Record<string, string> | undefined,
  tagOverrides: Record<string, string> | undefined,
  runtimeTags: Record<string, string> | undefined,
  dataOutputOverrides:
    | Array<{ specName: string; tags?: Record<string, string> }>
    | undefined,
  onEvent: ((event: MethodExecutionEvent) => void) | undefined,
): (
  kind: "resource" | "file",
  specName: string,
  specTags: Record<string, string> | undefined,
  overrideTags: Record<string, string> | undefined,
) => void {
  const warned = new Set<string>();
  return (kind, specName, specTags, overrideTags) => {
    if (!onEvent) return;
    const notices = [
      ...stampedRunTagNotices({
        modelType,
        definitionTags,
        specs: [{ kind, specName, tags: specTags }],
        tagOverrides,
        runtimeTags,
        dataOutputOverrides: dataOutputOverrides?.filter((o) =>
          o.specName === specName
        ),
      }),
      stampedTagNotice(
        overrideTags,
        (w) =>
          `the write overrides of ${kind} spec '${specName}' in ${w.noun} type '${modelType.normalized}'`,
        typeAuthorRemedy,
      ),
    ];
    for (const notice of notices) {
      if (!notice || warned.has(notice.text)) continue;
      warned.add(notice.text);
      onEvent({ type: "stamped_tag_ignored", message: notice.text });
    }
  };
}

/**
 * vaulted places a dot path cannot name (a key holding a dot, or __proto__) as
 * a JSON array of key lists; older releases ignore it and leave those
 * unresolved; read only alongside SENSITIVE_FIELDS_TAG
 */
export const SENSITIVE_FIELD_KEYS_TAG = "_swamp.sensitiveFieldKeys";

/**
 * vaulted places holding a non-string value stored as JSON text, as a JSON
 * array of key lists; readers parse the text back; older releases read the
 * text; used only for places SENSITIVE_FIELDS_TAG lists
 */
export const SENSITIVE_FIELD_JSON_TAG = "_swamp.sensitiveFieldJson";

function isKeyPath(value: unknown): value is (string | number)[] {
  return Array.isArray(value) && value.length > 0 &&
    value.every((key) =>
      typeof key === "string" ||
      (typeof key === "number" && Number.isSafeInteger(key) && key >= 0)
    );
}

/**
 * a tag that is not a list of key lists is ignored whole, so nothing is read
 * from it
 */
function parseKeyListTag(
  tags: Record<string, string>,
  tag: string,
): (string | number)[][] {
  const raw = tags[tag];
  if (raw === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every(isKeyPath) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * returns the vaulted places (dot paths, then key lists), * when all fields are
 * sensitive, or null when the tag is absent (legacy data); a place only the
 * JSON tag lists is ignored
 */
export function parseSensitiveFieldsTag(
  tags: Record<string, string>,
): SensitiveFieldPath[] | "*" | null {
  const raw = tags[SENSITIVE_FIELDS_TAG];
  if (raw === undefined) return null;
  if (raw === SENSITIVE_FIELDS_ALL) return SENSITIVE_FIELDS_ALL;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.every((v) => typeof v === "string")
    ) {
      return markJsonPlaces(
        [
          ...(parsed as string[]),
          ...parseKeyListTag(tags, SENSITIVE_FIELD_KEYS_TAG),
        ],
        parseKeyListTag(tags, SENSITIVE_FIELD_JSON_TAG),
      );
    }
    return null;
  } catch {
    return null;
  }
}

function markJsonPlaces(
  places: (string | (string | number)[])[],
  jsonKeys: (string | number)[][],
): SensitiveFieldPath[] {
  if (jsonKeys.length === 0) return places;
  const json = new Map<string, (string | number)[]>();
  for (const keys of jsonKeys) {
    json.set(JSON.stringify(keys), keys);
    if (writableAsDotPath(keys)) {
      json.set(keys.join("."), keys);
    }
  }
  return places.map((place) => {
    const keys = json.get(
      typeof place === "string" ? place : JSON.stringify(place),
    );
    return keys ? { keys, json: true } : place;
  });
}

const VAULT_REF_REGEX =
  /^\$\{\{\s*vault\.get\(\s*'([^']+)'\s*,\s*'([^']+)'\s*\)\s*\}\}$/;

/**
 * matches only the anchored text the writer puts at a vaulted path; any other
 * text, reference-looking or not, gives undefined
 */
export function parseStoredVaultReference(
  text: string,
): SecretReference | undefined {
  const match = VAULT_REF_REGEX.exec(text);
  return match ? { vaultName: match[1], key: match[2] } : undefined;
}

export const UNSAFE_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export type SensitiveFieldsTag =
  | { readonly kind: "none" }
  | { readonly kind: "all" }
  | {
    readonly kind: "paths";
    readonly paths: readonly (readonly string[])[];
  };

/**
 * the message names the reason only, never the tag's text, which can be data
 * from outside this repository
 */
export class SensitiveFieldsTagInvalidError extends Error {
  constructor(readonly reason: string) {
    super(`The ${SENSITIVE_FIELDS_TAG} tag is invalid: ${reason}`);
    this.name = "SensitiveFieldsTagInvalidError";
  }
}

/**
 * strict read: an absent tag means no sensitive fields, * means every top-level
 * field, anything else must be the writer's JSON list of dot paths; a malformed
 * tag throws and is never read as absent
 */
export function readSensitiveFieldsTag(
  tags: Record<string, string>,
): SensitiveFieldsTag {
  const raw: unknown = tags[SENSITIVE_FIELDS_TAG];
  if (raw === undefined) return { kind: "none" };
  if (typeof raw !== "string") {
    throw new SensitiveFieldsTagInvalidError("not text");
  }
  if (raw === SENSITIVE_FIELDS_ALL) return { kind: "all" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SensitiveFieldsTagInvalidError("not JSON");
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((path) => typeof path === "string")
  ) {
    throw new SensitiveFieldsTagInvalidError("not a list of path strings");
  }
  const paths = (parsed as string[]).map((path) => {
    if (path === "") throw new SensitiveFieldsTagInvalidError("an empty path");
    const segments = path.split(".");
    for (const segment of segments) {
      if (segment === "") {
        throw new SensitiveFieldsTagInvalidError("an empty path segment");
      }
      if (UNSAFE_PATH_SEGMENTS.has(segment)) {
        throw new SensitiveFieldsTagInvalidError(
          `the unsafe path segment '${segment}'`,
        );
      }
    }
    return segments;
  });
  return { kind: "paths", paths };
}

/**
 * key-list segments may be empty or name a prototype property: they are object
 * keys, never a dot path, and must be read and written as own properties; a
 * malformed key-list tag is ignored whole
 */
export function readSensitiveFieldPlaces(
  tags: Record<string, string>,
): SensitiveFieldsTag {
  const tag = readSensitiveFieldsTag(tags);
  if (tag.kind !== "paths") return tag;
  const keyLists = parseKeyListTag(tags, SENSITIVE_FIELD_KEYS_TAG);
  if (keyLists.length === 0) return tag;
  return {
    kind: "paths",
    paths: [
      ...tag.paths,
      ...keyLists.map((keys) => keys.map((key) => String(key))),
    ],
  };
}

/**
 * a malformed tag is ignored whole, and a place it lists that
 * readSensitiveFieldPlaces does not is ignored
 */
export function readSensitiveFieldJsonPlaces(
  tags: Record<string, string>,
): (readonly string[])[] {
  const places = readSensitiveFieldPlaces(tags);
  if (places.kind !== "paths") return [];
  const listed = new Set(places.paths.map((path) => JSON.stringify(path)));
  return parseKeyListTag(tags, SENSITIVE_FIELD_JSON_TAG)
    .map((keys) => keys.map((key) => String(key)))
    .filter((path) => listed.has(JSON.stringify(path)));
}

/**
 * resolved values are registered with the redactor to prevent log leakage; data
 * is mutated in place
 */
export async function resolveVaultRefsInData(
  data: Record<string, unknown>,
  vaultService: VaultService,
  redactor?: SecretSink,
): Promise<void> {
  await walkAndResolve(data, vaultService, redactor);
}

async function walkAndResolve(
  obj: unknown,
  vaultService: VaultService,
  redactor?: SecretSink,
): Promise<unknown> {
  if (typeof obj === "string") {
    const match = VAULT_REF_REGEX.exec(obj);
    if (match) {
      const [, vaultName, key] = match;
      const value = await vaultService.get(
        vaultName,
        key,
        "data-writer:vault-ref-resolve",
      );
      redactor?.addSecret(value, { vaultName, key });
      return value;
    }
    return obj;
  }

  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      obj[i] = await walkAndResolve(obj[i], vaultService, redactor);
    }
    return obj;
  }

  if (obj !== null && typeof obj === "object") {
    const record = obj as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      record[key] = await walkAndResolve(record[key], vaultService, redactor);
    }
    return record;
  }

  return obj;
}

/**
 * targets only the paths the writer vaulted, so untrusted data in non-sensitive
 * fields is never resolved as a vault reference; a failed read throws
 */
export async function resolveSensitiveVaultRefs(
  data: Record<string, unknown>,
  sensitiveFields: SensitiveFieldPath[] | "*",
  vaultService: VaultService,
  redactor?: SecretSink,
): Promise<void> {
  await resolveSensitiveLocations(
    data,
    sensitiveFields,
    vaultReadOf(vaultService),
    redactor,
    false,
  );
}

/**
 * for an expression read, a reference whose vault cannot be read stays as
 * stored text and is recorded unread with the provider error; the rest are
 * still read; a refusal by the run's vault access is rethrown
 */
export async function resolveSensitiveVaultRefsLeavingUnread(
  data: Record<string, unknown>,
  sensitiveFields: SensitiveFieldPath[] | "*",
  vaultService: VaultService,
  redactor?: SecretSink,
): Promise<void> {
  await resolveSensitiveLocations(
    data,
    sensitiveFields,
    vaultReadOf(vaultService),
    redactor,
    true,
  );
}

/**
 * for a read whose vault service could not be built at all; the references stay
 * as stored
 */
export async function recordSensitiveVaultRefsUnread(
  data: Record<string, unknown>,
  sensitiveFields: SensitiveFieldPath[] | "*",
  error: unknown,
  redactor?: SecretSink,
): Promise<void> {
  await resolveSensitiveLocations(
    data,
    sensitiveFields,
    () => {
      throw error;
    },
    redactor,
    true,
  );
}

type VaultRead = (vaultName: string, key: string) => Promise<string>;

function vaultReadOf(vaultService: VaultService): VaultRead {
  return (vaultName, key) =>
    vaultService.get(vaultName, key, "data-writer:vault-ref-resolve");
}

async function resolveSensitiveLocations(
  data: Record<string, unknown>,
  sensitiveFields: SensitiveFieldPath[] | "*",
  read: VaultRead,
  redactor: SecretSink | undefined,
  leaveUnread: boolean,
): Promise<void> {
  if (sensitiveFields === SENSITIVE_FIELDS_ALL) {
    // Every own key is a location by its own name, a dotted one included.
    for (const key of Object.keys(data)) {
      data[key] = await resolveValueAtPath(
        data[key],
        key,
        read,
        redactor,
        leaveUnread,
      );
    }
    return;
  }
  const restored = new Map<string, SecretReference>();
  // a place is resolved once: under an already-resolved place the content is a
  // vault-read value, never a reference to read again; outer places come first
  // so each is resolved before its fields
  const done = new Set<string>();
  const outerFirst = [...sensitiveFields].sort((a, b) =>
    placeKeysOf(a).length - placeKeysOf(b).length
  );
  for (const fieldPath of outerFirst) {
    const keys = placeKeysOf(fieldPath);
    let underResolved = false;
    for (let length = 1; length < keys.length && !underResolved; length++) {
      underResolved = done.has(placeId(keys.slice(0, length)));
    }
    done.add(placeId(keys));
    if (underResolved) continue;
    if (typeof fieldPath !== "string") {
      const reference = await resolveAtKeys(
        data,
        fieldPath,
        read,
        redactor,
        leaveUnread,
      );
      if (reference !== undefined) {
        restored.set(placeId(placeKeys(fieldPath)), reference);
      }
      continue;
    }
    const value = getNestedValue(data, fieldPath);
    const resolved = await resolveValueAtPath(
      value,
      fieldPath,
      read,
      redactor,
      leaveUnread,
    );
    if (resolved !== value) {
      if (fieldPath.includes(".")) {
        setNestedValue(data, fieldPath, resolved);
      } else {
        data[fieldPath] = resolved;
      }
    }
  }
  if (restored.size > 0 && redactor) {
    registerFieldsInsideRestored(data, sensitiveFields, restored, redactor);
  }
}

function placeId(keys: readonly (string | number)[]): string {
  return JSON.stringify(keys.map(String));
}

export function placeKeysOf(place: SensitiveFieldPath): (string | number)[] {
  return typeof place === "string" ? place.split(".") : placeKeys(place);
}

function restoredAncestor(
  keys: readonly (string | number)[],
  restored: ReadonlyMap<string, SecretReference>,
): SecretReference | undefined {
  for (let length = 1; length < keys.length; length++) {
    const reference = restored.get(placeId(keys.slice(0, length)));
    if (reference !== undefined) return reference;
  }
  return undefined;
}

/**
 * registers only tagged fields inside a restored JSON place; the rest registers
 * as the whole stored text, since registering every inner string would mask
 * ordinary text (a region, a user name) all run
 */
function registerFieldsInsideRestored(
  data: Record<string, unknown>,
  sensitiveFields: SensitiveFieldPath[],
  restored: ReadonlyMap<string, SecretReference>,
  redactor: SecretSink,
): void {
  for (const fieldPath of sensitiveFields) {
    const keys = placeKeysOf(fieldPath);
    const reference = restoredAncestor(keys, restored);
    if (reference === undefined) continue;
    const value = getValueAtKeys(data, keys);
    if (value === undefined || value === null) continue;
    redactor.addSecret(
      typeof value === "string" ? value : JSON.stringify(value),
      reference,
    );
  }
}

function placeKeys(
  place: Exclude<SensitiveFieldPath, string>,
): (string | number)[] {
  return Array.isArray(place) ? place : place.keys;
}

/**
 * at a JsonSensitiveField only a reference is resolved and the secret is parsed
 * back from its JSON text, kept as text if it does not parse; it is registered
 * as the text it was stored as
 */
async function resolveAtKeys(
  data: Record<string, unknown>,
  place: Exclude<SensitiveFieldPath, string>,
  read: VaultRead,
  redactor: SecretSink | undefined,
  leaveUnread: boolean,
): Promise<SecretReference | undefined> {
  const keys = placeKeys(place);
  const json = !Array.isArray(place);
  const value = getValueAtKeys(data, keys);
  if (json && typeof value !== "string") return undefined;
  const resolved = await resolveValueAtPath(
    value,
    keys.join("."),
    read,
    redactor,
    leaveUnread,
  );
  if (resolved === value) return undefined;
  if (!json || typeof resolved !== "string") {
    setValueAtKeys(data, keys, resolved);
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(resolved);
  } catch {
    setValueAtKeys(data, keys, resolved);
    return undefined;
  }
  if (parsed !== null && typeof parsed === "object") {
    redactor?.registerSensitiveJson?.(parsed);
  }
  setValueAtKeys(data, keys, parsed);
  return parseStoredVaultReference(value as string);
}

/**
 * one whole-string reference at each tagged location, so serve can authorize a
 * worker's read against the record; nothing nested below one is named, since
 * the writer vaults the whole value there
 */
export function sensitiveVaultReferences(
  data: Record<string, unknown>,
  sensitiveFields: SensitiveFieldPath[] | "*" | null,
): SecretReference[] {
  const references: SecretReference[] = [];
  const seen = new Set<string>();
  const collect = (value: unknown): void => {
    if (typeof value !== "string") return;
    const reference = parseStoredVaultReference(value);
    if (!reference) return;
    const { vaultName, key } = reference;
    const id = `${vaultName}\u0000${key}`;
    if (seen.has(id)) return;
    seen.add(id);
    references.push({ vaultName, key });
  };
  if (sensitiveFields === null) return references;
  if (sensitiveFields === SENSITIVE_FIELDS_ALL) {
    for (const key of Object.keys(data)) collect(data[key]);
  } else {
    for (const fieldPath of sensitiveFields) {
      collect(
        typeof fieldPath === "string"
          ? getNestedValue(data, fieldPath)
          : getValueAtKeys(data, placeKeys(fieldPath)),
      );
    }
  }
  return references;
}

async function resolveValueAtPath(
  value: unknown,
  fieldPath: string,
  read: VaultRead,
  redactor: SecretSink | undefined,
  leaveUnread: boolean,
): Promise<unknown> {
  if (typeof value === "string") {
    const match = VAULT_REF_REGEX.exec(value);
    if (match) {
      const [, vaultName, key] = match;
      let resolved: string;
      try {
        resolved = await read(vaultName, key);
      } catch (error) {
        if (!leaveUnread || error instanceof VaultAccessDeniedError) {
          throw error;
        }
        const reason = error instanceof Error ? error.message : String(error);
        logger
          .debug`Could not read sensitive field ${fieldPath} from vault ${vaultName} (key ${key}): ${reason}`;
        redactor?.recordUnread?.({
          text: value,
          vaultName,
          key,
          fieldPath,
          reason,
        });
        return value;
      }
      redactor?.addSecret(resolved, { vaultName, key });
      return resolved;
    }
    return value;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      // a projected read leaves holes, which stay holes
      if (!(i in value)) continue;
      value[i] = await resolveValueAtPath(
        value[i],
        `${fieldPath}.${i}`,
        read,
        redactor,
        leaveUnread,
      );
    }
    return value;
  }

  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      record[key] = await resolveValueAtPath(
        record[key],
        `${fieldPath}.${key}`,
        read,
        redactor,
        leaveUnread,
      );
    }
    return record;
  }

  return value;
}

type ReaderVaultService = VaultService | ((record: Data) => VaultService);

interface LocatedResource {
  record: Data | null;
  name: string;
  version: number | undefined;
}

/** follows a rename: the record is read and authorized by its current name and pinned version */
async function locateResource(
  repo: UnifiedDataRepository,
  modelType: ModelType,
  modelId: string,
  instanceName: string,
  version: number | undefined,
): Promise<LocatedResource> {
  const record = await repo.findByName(
    modelType,
    modelId,
    instanceName,
    version,
  );
  return {
    record,
    name: record?.name ?? instanceName,
    version: record?.version ?? version,
  };
}

function readerVaultService(
  vaultService: ReaderVaultService | undefined,
  record: Data,
): VaultService | undefined {
  return typeof vaultService === "function"
    ? vaultService(record)
    : vaultService;
}

function notValidJson(instanceName: string, cause?: unknown): Error {
  return new Error(
    `Failed to parse stored data for instance '${instanceName}': content is not valid JSON`,
    cause === undefined ? undefined : { cause },
  );
}

function notAnObject(instanceName: string): Error {
  return new Error(
    `Stored data for instance '${instanceName}' is not a JSON object`,
  );
}

function asResourceObject(
  instanceName: string,
  parsed: unknown,
): Record<string, unknown> {
  if (
    parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
  ) {
    throw notAnObject(instanceName);
  }
  return parsed as Record<string, unknown>;
}

function loadedItemOf(
  modelType: ModelType,
  located: LocatedResource,
): LoadedItemRef {
  return {
    modelType: modelType.normalized,
    modelName: located.record?.tags["modelName"],
    dataName: located.name,
    version: located.version,
  };
}

function storedSizeOf(located: LocatedResource): number | undefined {
  return located.record ? logicalSizeOf(located.record) : undefined;
}

const BUILD_CHECK_STEP_BYTES = 8 * 1024 * 1024;

/** stops a build that would exhaust the heap, as the guard stops a whole read */
function buildWatch(
  repo: UnifiedDataRepository,
  modelType: ModelType,
  located: LocatedResource,
  remedy: string,
): BuildWatch {
  const loadGuard = resourceLoadGuardOf(repo);
  const item = loadedItemOf(modelType, located);
  const size = storedSizeOf(located);
  return {
    stepBytes: Math.min(BUILD_CHECK_STEP_BYTES, loadGuard.floorBytes),
    onGrowth: (built, growth) =>
      loadGuard.assertRoomToBuild(item, size ?? built, built, growth, remedy),
  };
}

async function projectStored(
  repo: UnifiedDataRepository,
  modelType: ModelType,
  modelId: string,
  instanceName: string,
  located: LocatedResource,
  projection: ContentProjection,
): Promise<unknown | undefined> {
  try {
    const { value, bytes } = await projectJson(
      repo.stream(modelType, modelId, located.name, located.version),
      projection,
      {
        watch: buildWatch(
          repo,
          modelType,
          located,
          "name fewer or narrower paths, or walk a large array with iterateResource",
        ),
      },
    );
    if (bytes === 0) return undefined;
    // a projection drops a scalar root, which a whole read refuses
    if (value === undefined) throw notAnObject(instanceName);
    return value;
  } catch (error) {
    if (error instanceof JsonSyntaxError) {
      throw notValidJson(instanceName, error);
    }
    throw error;
  }
}

async function readWholeStored(
  repo: UnifiedDataRepository,
  modelType: ModelType,
  modelId: string,
  instanceName: string,
  located: LocatedResource,
): Promise<unknown | undefined> {
  const loadGuard = resourceLoadGuardOf(repo);
  const loadedItem = loadedItemOf(modelType, located);
  loadGuard.assertLoadable(loadedItem, storedSizeOf(located) ?? 0);
  const content = await repo.getContent(
    modelType,
    modelId,
    located.name,
    located.version,
  );
  if (!content || content.length === 0) return undefined;
  loadGuard.assertParsable(loadedItem, content);
  try {
    return JSON.parse(new TextDecoder().decode(content));
  } catch {
    throw notValidJson(instanceName);
  }
}

interface ResourceReadDeps {
  repo: UnifiedDataRepository;
  modelType: ModelType;
  modelId: string;
  vaultService?: ReaderVaultService;
  redactor?: SecretRedactor;
  resourceSpecs?: Record<string, ResourceOutputSpec>;
}

async function readStoredResource(
  deps: ResourceReadDeps,
  instanceName: string,
  version: number | undefined,
  requested: ContentProjection | undefined,
): Promise<Record<string, unknown> | null> {
  const { repo, modelType, modelId } = deps;
  const located = await locateResource(
    repo,
    modelType,
    modelId,
    instanceName,
    version,
  );
  const sensitiveFieldsOf = () =>
    located.record
      ? getSensitiveFieldsForResolution(
        located.record.tags,
        deps.resourceSpecs,
        instanceName,
      )
      : null;

  let parsed: unknown;
  let sensitiveFields: SensitiveFieldPath[] | "*" | null;
  if (requested) {
    sensitiveFields = sensitiveFieldsOf();
    parsed = await projectStored(
      repo,
      modelType,
      modelId,
      instanceName,
      located,
      sensitiveFields ? requested.widenFor(sensitiveFields) : requested,
    );
    if (parsed === undefined) return null;
  } else {
    parsed = await readWholeStored(
      repo,
      modelType,
      modelId,
      instanceName,
      located,
    );
    if (parsed === undefined) return null;
    // decided before any vault read, so a malformed tag refuses the read
    // whether or not a vault service is wired
    sensitiveFields = sensitiveFieldsOf();
  }
  const data = asResourceObject(instanceName, parsed);
  const service = located.record
    ? readerVaultService(deps.vaultService, located.record)
    : undefined;
  if (service && sensitiveFields) {
    await resolveSensitiveVaultRefs(
      data,
      sensitiveFields,
      service,
      deps.redactor,
    );
  }
  return data;
}

/**
 * vault references resolve only in the fields getSensitiveFieldsForResolution
 * chooses, and a malformed tag fails the read; the worker's remote context
 * builds the same reader so both executors read alike
 */
export function createResourceReader(
  repo: UnifiedDataRepository,
  modelType: ModelType,
  modelId: string,
  vaultService?: ReaderVaultService,
  redactor?: SecretRedactor,
  resourceSpecs?: Record<string, ResourceOutputSpec>,
): (
  instanceName: string,
  version?: number,
) => Promise<Record<string, unknown> | null> {
  const deps = {
    repo,
    modelType,
    modelId,
    vaultService,
    redactor,
    resourceSpecs,
  };
  return async (instanceName: string, version?: number) => {
    // untyped code may pass the options readResourcePaths takes, which would
    // otherwise look up a version no record has and read as missing
    if (typeof version === "object" && version !== null) {
      throw new UserError(
        `readResource('${instanceName}', version?) takes a version number, not an object; to read only some places use readResourcePaths('${instanceName}', paths, { version })`,
      );
    }
    return await readStoredResource(deps, instanceName, version, undefined);
  };
}

/** a bare version would otherwise be ignored and the latest one read */
function assertReadOptions(call: string, options: unknown): void {
  if (options === undefined) return;
  if (typeof options === "object" && options !== null) return;
  throw new UserError(
    `${call} takes its version as an option: pass { version } as the last argument`,
  );
}

/**
 * a method of its own rather than an option of readResource, whose second
 * argument older releases take as a version unchecked and read as missing
 */
export function createResourcePathReader(
  repo: UnifiedDataRepository,
  modelType: ModelType,
  modelId: string,
  vaultService?: ReaderVaultService,
  redactor?: SecretRedactor,
  resourceSpecs?: Record<string, ResourceOutputSpec>,
): (
  instanceName: string,
  paths: readonly string[],
  options?: ReadResourcePathsOptions,
) => Promise<Record<string, unknown> | null> {
  const deps = {
    repo,
    modelType,
    modelId,
    vaultService,
    redactor,
    resourceSpecs,
  };
  return async (
    instanceName: string,
    paths: readonly string[],
    options?: ReadResourcePathsOptions,
  ): Promise<Record<string, unknown> | null> => {
    // parsed before any read, so a malformed path never touches storage
    const requested = ContentProjection.of(paths);
    assertReadOptions(`readResourcePaths('${instanceName}')`, options);
    return await readStoredResource(
      deps,
      instanceName,
      options?.version,
      requested,
    );
  };
}

/**
 * a place under the array is resolved per element; a place enclosing it is
 * stored as reference text, so the elements cannot be read one at a time
 */
export function createResourceIterator(
  repo: UnifiedDataRepository,
  modelType: ModelType,
  modelId: string,
  vaultService?: ReaderVaultService,
  redactor?: SecretRedactor,
  resourceSpecs?: Record<string, ResourceOutputSpec>,
): (
  instanceName: string,
  path: string,
  options?: IterateResourceOptions,
) => AsyncIterable<unknown> {
  return async function* (
    instanceName: string,
    path: string,
    options?: IterateResourceOptions,
  ): AsyncGenerator<unknown> {
    const target = ResourcePath.parse(path);
    assertReadOptions(`iterateResource('${instanceName}')`, options);
    if (target.hasWildcard) {
      throw new UserError(
        `Cannot iterate ${target.toString()} in resource '${instanceName}': an iteration path names one array, without [*]`,
      );
    }
    const located = await locateResource(
      repo,
      modelType,
      modelId,
      instanceName,
      options?.version,
    );
    const sensitiveFields = located.record
      ? getSensitiveFieldsForResolution(
        located.record.tags,
        resourceSpecs,
        instanceName,
      )
      : null;
    const perElement = elementPlaces(
      instanceName,
      target,
      sensitiveFields,
    );
    const service = located.record && perElement.size > 0
      ? readerVaultService(vaultService, located.record)
      : undefined;
    let index = 0;
    try {
      for await (
        const element of iterateJsonArray(
          repo.stream(modelType, modelId, located.name, located.version),
          target,
          {
            onRoot: (kind) => {
              if (kind !== "object") throw notAnObject(instanceName);
            },
            watch: buildWatch(
              repo,
              modelType,
              located,
              "read only the parts of its elements you need with readResourcePaths",
            ),
          },
        )
      ) {
        const places = perElement.get(String(index++));
        if (!service || !places) {
          yield element;
          continue;
        }
        const holder: Record<string, unknown> = { [ELEMENT_KEY]: element };
        await resolveSensitiveVaultRefs(holder, places, service, redactor);
        yield holder[ELEMENT_KEY];
      }
    } catch (error) {
      if (error instanceof JsonSyntaxError) {
        throw notValidJson(instanceName, error);
      }
      throw error;
    }
  };
}

const ELEMENT_KEY = "element";

function elementPlaces(
  instanceName: string,
  target: ResourcePath,
  sensitiveFields: SensitiveFieldPath[] | "*" | null,
): Map<string, SensitiveFieldPath[]> {
  const byIndex = new Map<string, SensitiveFieldPath[]>();
  if (sensitiveFields === null) return byIndex;
  const arrayKeys = target.memberKeys() as string[];
  const refuse = () =>
    new UserError(
      `Cannot iterate ${target.toString()} in resource '${instanceName}': a sensitive field encloses it; read the resource whole instead`,
    );
  if (sensitiveFields === SENSITIVE_FIELDS_ALL) throw refuse();
  for (const place of sensitiveFields) {
    const keys = placeKeysOf(place);
    const shared = Math.min(keys.length, arrayKeys.length);
    let prefix = true;
    for (let i = 0; i < shared && prefix; i++) {
      prefix = String(keys[i]) === arrayKeys[i];
    }
    if (!prefix) continue;
    if (keys.length <= arrayKeys.length) throw refuse();
    const index = String(keys[arrayKeys.length]);
    const rebasedKeys = [ELEMENT_KEY, ...keys.slice(arrayKeys.length + 1)];
    const rebased: SensitiveFieldPath =
      typeof place === "object" && !Array.isArray(place)
        ? { keys: rebasedKeys, json: true }
        : rebasedKeys;
    const list = byIndex.get(index) ?? [];
    list.push(rebased);
    byIndex.set(index, list);
  }
  return byIndex;
}

/**
 * a present tag names the fields, an invalid one fails the read; a kind-tagged
 * record without it resolves nothing; only older untagged resources fall back
 * to the spec schema, and no spec resolves nothing
 */
export function getSensitiveFieldsForResolution(
  tags: Record<string, string>,
  resourceSpecs: Record<string, ResourceOutputSpec> | undefined,
  instanceName: string,
): SensitiveFieldPath[] | "*" | null {
  let tag: SensitiveFieldsTag;
  try {
    tag = readSensitiveFieldsTag(tags);
  } catch (error) {
    if (error instanceof SensitiveFieldsTagInvalidError) {
      throw new ResourceSensitiveFieldsInvalidError(instanceName, error);
    }
    throw error;
  }
  if (tag.kind === "all") return SENSITIVE_FIELDS_ALL;
  if (tag.kind === "paths") {
    // The strict reading passed, so the lenient one names the same dot paths,
    // with the places the key-list and JSON tags add.
    return parseSensitiveFieldsTag(tags) ?? [];
  }

  if (tags[RECORD_KIND_TAG] !== undefined) return null;
  if (tags["type"] !== "resource") return null;
  if (!resourceSpecs) return null;
  const specName = tags["specName"];
  if (!specName) return null;
  const spec = resourceSpecs[specName];
  if (!spec) return null;

  if (spec.sensitiveOutput) return SENSITIVE_FIELDS_ALL;
  const fields = extractSensitiveFields(spec.schema);
  return fields.length > 0 ? fields.map((f) => f.path) : null;
}

export function createResourceDeleter(
  repo: UnifiedDataRepository,
  modelType: ModelType,
  modelId: string,
): (instanceName: string) => Promise<void> {
  return async (instanceName: string): Promise<void> => {
    await repo.delete(modelType, modelId, instanceName);
  };
}

export function createFileWriterFactory(
  repo: UnifiedDataRepository,
  modelType: ModelType,
  modelId: string,
  files: Record<string, FileOutputSpec>,
  tagOverrides?: Record<string, string>,
  dataOutputOverrides?: Array<{
    specName: string;
    lifetime?: Lifetime;
    garbageCollection?: GarbageCollectionPolicy;
    tags?: Record<string, string>;
    resolvedVarySuffix?: string;
  }>,
  callbacks?: DataWriterCallbacks,
  definitionTags?: Record<string, string>,
  runtimeTags?: Record<string, string>,
  definitionName?: string,
  deferred = false,
  os: typeof Deno.build.os = Deno.build.os,
  outputNames?: ExecutionOutputNames,
  masking?: FileMasking,
): {
  /**
   * masks what the method leaves unfinished, for its end. A version that cannot
   * be masked is removed; with rollbackOnFailure the method fails instead
   */
  maskUnfinished: () => Promise<void>;
  createFileWriter: (
    specName: string,
    name: string,
    overrides?: FileWriterOverrides,
  ) => DataWriter;
  getHandles: () => DataHandle[];
  /** for a rollback: getDeferredReceipts and every version left behind */
  getAllDeferredReceipts: () => Promise<DeferredWriteReceipt[]>;
  getDeferredReceipts: () => DeferredWriteReceipt[];
  getUnfinalizedReceipts: () => DeferredWriteReceipt[];
} {
  const handles: DataHandle[] = [];
  const writers: DefaultDataWriter[] = [];
  const deferredReceipts: DeferredWriteReceipt[] = [];
  const portabilityWarned = new Set<string>();
  const assertWriteTagsUnreserved = writeTagsGuard(
    modelType,
    definitionTags,
    tagOverrides,
    runtimeTags,
    dataOutputOverrides,
  );
  const warnStampedTags = stampedTagWarner(
    modelType,
    definitionTags,
    tagOverrides,
    runtimeTags,
    dataOutputOverrides,
    definitionName ? callbacks?.onEvent : undefined,
  );

  const createFileWriter = (
    specName: string,
    name: string,
    overrides?: FileWriterOverrides,
  ): DataWriter => {
    const spec = files[specName];
    if (!spec) {
      const declared = Object.keys(files).join(", ");
      throw wordedError(
        wordedText((w) =>
          `Undeclared file spec '${specName}' in ${w.noun} '${modelType.normalized}'. ` +
          `Declared file specs: ${declared || "(none)"}`
        ),
      );
    }

    if (typeof name !== "string" || name.trim() === "") {
      throw wordedError(
        wordedText((w) =>
          `createFileWriter: instance name must be a non-empty string for spec '${specName}' ` +
          `in ${w.noun} '${modelType.normalized}', got ${typeof name}`
        ),
      );
    }

    if (isReservedDataName(name)) {
      throw wordedError(
        wordedText((w) =>
          `Data name '${name}' is reserved for internal use in ${w.noun} '${modelType.normalized}'. ` +
          `Use a different name.`
        ),
      );
    }
    const lifecycleRefusal = lifecycleReservedRefusal(modelType, name);
    if (lifecycleRefusal) throw lifecycleRefusal;

    let instanceName = name;

    assertWriteTagsUnreserved("file", specName, spec.tags, overrides?.tags);
    warnStampedTags("file", specName, spec.tags, overrides?.tags);

    // tag precedence, lowest to highest: type, definition, spec defaults,
    // method overrides, specName, workflow, runtime, data output overrides,
    // then the writer's own stamps
    const resolvedTags: Record<string, string> = {
      type: "file",
      ...(definitionTags ?? {}),
      ...(spec.tags ?? {}),
      ...(overrides?.tags ?? {}),
    };

    resolvedTags["specName"] = specName;

    if (tagOverrides) {
      Object.assign(resolvedTags, tagOverrides);
    }

    if (runtimeTags) {
      Object.assign(resolvedTags, runtimeTags);
    }

    const contentType = overrides?.contentType ?? spec.contentType;
    let lifetime = overrides?.lifetime ?? spec.lifetime;
    let garbageCollection = overrides?.garbageCollection ??
      spec.garbageCollection;
    const streaming = overrides?.streaming ?? spec.streaming;

    if (dataOutputOverrides) {
      const override = dataOutputOverrides.find(
        (o) => o.specName === specName,
      );
      if (override) {
        lifetime = override.lifetime ?? lifetime;
        garbageCollection = override.garbageCollection ?? garbageCollection;
        if (override.tags) {
          Object.assign(resolvedTags, override.tags);
        }
        if (override.resolvedVarySuffix) {
          instanceName = `${instanceName}-${override.resolvedVarySuffix}`;
        }
      }
    }

    resolvedTags[RECORD_KIND_TAG] = "file";
    // serve authorizes data whose definition is gone under this name
    if (definitionName) {
      resolvedTags["modelName"] = definitionName;
    }
    if (spec.display === false) {
      resolvedTags[SUMMARY_DISPLAY_TAG] = SUMMARY_DISPLAY_HIDDEN;
    }

    checkDataNamePortability(
      instanceName,
      modelType,
      os,
      portabilityWarned,
      callbacks?.onEvent,
    );

    const resolvedOptions: ResolvedDataWriterOptions = {
      name: instanceName,
      specName,
      kind: "file",
      contentType,
      lifetime,
      garbageCollection,
      streaming,
      tags: resolvedTags,
      ownerDefinition: {
        ownerType: "model-method",
        ownerRef: modelId,
        ...(tagOverrides?.["workflowId"]
          ? { workflowId: tagOverrides["workflowId"] }
          : {}),
        ...(tagOverrides?.["workflowRunId"]
          ? { workflowRunId: tagOverrides["workflowRunId"] }
          : {}),
        ...(tagOverrides?.["workflow"]
          ? { workflowName: tagOverrides["workflow"] }
          : {}),
        ...(tagOverrides?.["job"] ? { jobName: tagOverrides["job"] } : {}),
        ...(tagOverrides?.["step"] ? { stepName: tagOverrides["step"] } : {}),
        ...(tagOverrides?.["source"] ? { source: tagOverrides["source"] } : {}),
      },
    };

    // never settled: a file writer can be retried, or allocate a version
    // before finalize fails, so its name stays held for the run
    outputNames?.claim(instanceName, "file", specName);
    const writer = new DefaultDataWriter(
      repo,
      modelType,
      modelId,
      resolvedOptions,
      callbacks,
      deferred,
      masking && {
        redactor: () => masking.redactor(),
        keepsSecrets: spec.maskSecrets === false,
      },
    );
    writers.push(writer);

    const originalWriteAll = writer.writeAll.bind(writer);
    const originalWriteStream = writer.writeStream.bind(writer);
    const originalFinalize = writer.finalize.bind(writer);
    const recorded = (handle: DataHandle): DataHandle => {
      handles.push(handle);
      const receipt = writer.getDeferredReceipt();
      if (receipt) {
        deferredReceipts.push(receipt);
      }
      return handle;
    };

    // Only the terminal methods are wrapped: writeText delegates to writeAll,
    // so wrapping it too would record its handle twice.
    writer.writeAll = async (content: Uint8Array) =>
      recorded(await originalWriteAll(content));
    writer.writeStream = async (stream, options) =>
      recorded(await originalWriteStream(stream, options));
    writer.finalize = async () => recorded(await originalFinalize());

    return writer;
  };

  const getDeferredReceipts = () => {
    const receipts = [...deferredReceipts];
    for (const writer of writers) {
      const pending = writer.getPendingDeferredReceipt();
      if (pending) receipts.push(pending);
    }
    return receipts;
  };
  const versionKey = ({ dataName, version }: DeferredWriteReceipt) =>
    `${version} ${dataName}`;

  const maskUnfinished = async () => {
    const failures: unknown[] = [];
    for (const writer of writers) {
      try {
        await writer.maskUnfinished();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failures[0];
  };

  return {
    maskUnfinished,
    createFileWriter,
    getHandles: () => [...handles],
    getDeferredReceipts,
    getAllDeferredReceipts: async () => {
      const begun: DeferredWriteReceipt[] = [];
      for (const writer of writers) {
        for (const receipt of await writer.begunReceipts()) begun.push(receipt);
      }
      const receipts = getDeferredReceipts();
      const known = new Set(receipts.map(versionKey));
      return [...receipts, ...begun.filter((r) => !known.has(versionKey(r)))];
    },
    getUnfinalizedReceipts: () => {
      const receipts: DeferredWriteReceipt[] = [];
      for (const writer of writers) {
        const unfinalized = writer.getUnfinalizedReceipt();
        if (unfinalized) receipts.push(unfinalized);
      }
      return receipts;
    },
  };
}
