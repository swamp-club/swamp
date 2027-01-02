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

import { getConfig, getLogger } from "@logtape/logtape";
import { parse as parseYaml } from "@std/yaml";
import { stringify as stringifyYaml } from "@std/yaml/unstable-stringify";
import { atomicWriteTextFile } from "./atomic_write.ts";
import { processRuntimeSlot } from "../runtime/process_runtime.ts";
import type { SwampVersion } from "../../domain/repo/swamp_version.ts";
import type { RepoPath } from "../../domain/repo/repo_path.ts";
import { swampMarkerPath } from "./paths.ts";
import type { DatastoreConfigData } from "../../domain/datastore/datastore_config.ts";
import {
  checkRetentionConfig,
  type RetentionConfig,
} from "../../domain/retention/retention_policy.ts";
import type { AiTool } from "../../domain/repo/ai_tool.ts";
import {
  checkResourceSizeConfig,
  type ResourceSizeLimits,
  type ResourceSizePolicy,
} from "../../domain/data/resource_size_policy.ts";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { removedDriverFieldMessage } from "../../domain/removed_driver_fields.ts";
import {
  checkRepoMarkerKeys,
  type ExtensionInstallPolicyMode,
  formatRepoMarkerKeyFinding,
} from "../../domain/repo/repo_marker_schema.ts";

export type { AiTool };

const logger = getLogger(["swamp", "persistence", "repo-marker"]);

/**
 * shown: warnings already logged, so a marker read many times warns once;
 * pending: those raised before logging was configured, keyed as shown
 */
const markerWarnings = processRuntimeSlot(() => ({
  shown: new Set<string>(),
  pending: new Map<string, { path: string; message: string }>(),
}));
const MAX_PENDING_WARNINGS = 50;

export type GarbageCollectionConfig = RetentionConfig;

/**
 * tools is canonical; tool is the legacy field kept only so the read normalizer
 * can recognise it, never populated on returned markers or written
 */
export interface RepoMarkerData {
  swampVersion: string;
  initializedAt: string;
  upgradedAt?: string;
  modelsDir?: string;
  workflowsDir?: string;
  vaultsDir?: string;
  datastoresDir?: string;
  reportsDir?: string;
  webhooksDir?: string;
  auditSinksDir?: string;
  eventSourcesDir?: string;
  repoId?: string;
  telemetryEndpoint?: string;
  telemetryDisabled?: boolean;
  telemetryKeepFlushed?: boolean;
  tools?: string[];
  tool?: AiTool;
  logLevel?: string;
  gitignoreManaged?: boolean;
  datastore?: DatastoreConfigData;
  trustedCollectives?: string[];
  trustMemberCollectives?: boolean;
  extensionInstallPolicy?: ExtensionInstallPolicyMode;
  skillMigrationDismissed?: boolean;
  autoGc?: boolean;
  garbageCollection?: GarbageCollectionConfig;
  resourceSize?: ResourceSizeLimits;
  defaultVault?: string;
  serverAddress?: string;
}

/**
 * legacy tool: none maps to tools: [], matching a fresh --tool none init and
 * keeping the round-trip idempotent
 */
function normalizeMarker(data: RepoMarkerData): RepoMarkerData {
  if (data.tools === undefined && data.tool !== undefined) {
    data.tools = data.tool === "none" ? [] : [data.tool];
  }
  delete data.tool;
  return data;
}

function rejectRemovedDriverFields(data: RepoMarkerData, path: string): void {
  for (const field of ["defaultDriver", "defaultDriverConfig"]) {
    if (field in data) {
      throw markErrorPaths(
        new UserError(
          `${path}: ${removedDriverFieldMessage(field)}`,
        ),
        [path],
      );
    }
  }
}

function validateGarbageCollection(
  data: RepoMarkerData,
  path: string,
): void {
  const { errors, ignored, unknownKeys } = checkRetentionConfig(
    data.garbageCollection,
  );
  if (errors.length > 0) {
    throw markErrorPaths(
      new UserError(`${path}: ${errors[0].message}`),
      [path],
    );
  }
  // a bad value in these keys is warned about rather than refused; the block is
  // left as written so a rewrite of .swamp.yaml saves it unchanged
  for (const entry of ignored) {
    warnOnce(
      path,
      entry.replacement === undefined
        ? `${entry.message}; ignoring it`
        : entry.message,
    );
  }
  for (const key of unknownKeys) {
    warnOnce(path, `ignoring unknown key garbageCollection.${key}`);
  }
}

function warnAboutKeys(data: unknown, path: string): void {
  for (const finding of checkRepoMarkerKeys(data)) {
    warnOnce(path, formatRepoMarkerKeyFinding(finding));
  }
}

function validateResourceSize(data: RepoMarkerData, path: string): void {
  const { ignored, unknownKeys } = checkResourceSizeConfig(data.resourceSize);
  for (const message of ignored) warnOnce(path, `${message}; ignoring it`);
  for (const key of unknownKeys) {
    warnOnce(path, `ignoring unknown key resourceSize.${key}`);
  }
}

/** the marker's limits, with any value its validation warned about ignored */
export function resourceSizePolicyFromMarker(
  marker: RepoMarkerData | null,
): ResourceSizePolicy {
  return checkResourceSizeConfig(marker?.resourceSize).policy;
}

/**
 * the CLI reads the marker before logging is configured and a warning then
 * reaches no sink, so it waits for replayPendingMarkerWarnings
 */
function warnOnce(path: string, message: string): void {
  const { shown, pending } = markerWarnings();
  const key = `${path}\0${message}`;
  if (shown.has(key)) return;
  if (getConfig() === null) {
    if (pending.size < MAX_PENDING_WARNINGS) {
      pending.set(key, { path, message });
    }
    return;
  }
  pending.delete(key);
  shown.add(key);
  logger.warn`${path}: ${message}`;
}

/**
 * logs the warnings marker reads raised before logging was configured; hidden
 * leaves them for the command's own read of the marker, which warns as before
 */
export function replayPendingMarkerWarnings(
  options: { hidden?: boolean } = {},
): void {
  if (options.hidden || getConfig() === null) return;
  const { pending } = markerWarnings();
  const queued = [...pending.values()];
  pending.clear();
  for (const { path, message } of queued) warnOnce(path, message);
}

export class EmptyRepoMarkerError extends UserError {
  constructor(path: string) {
    super(
      `${path} holds no settings, so swamp cannot tell which datastore this ` +
        "repository uses. Restore the file from version control. If you have " +
        "no copy, 'swamp repo init --force' writes a new one, but it does not " +
        "reconnect a shared datastore.",
    );
    markErrorPaths(this, [path]);
  }
}

function holdsSettings(parsed: unknown): parsed is RepoMarkerData {
  return typeof parsed === "object" && parsed !== null &&
    !Array.isArray(parsed) && Object.keys(parsed).length > 0;
}

/** as JSON, so an unquoted YAML timestamp equals its string form */
function settingsJson(marker: unknown): string {
  return JSON.stringify({ ...marker as RepoMarkerData, upgradedAt: undefined });
}

export class RepoMarkerRepository {
  getMarkerPath(repoPath: RepoPath): string {
    return swampMarkerPath(repoPath.value);
  }

  async exists(repoPath: RepoPath): Promise<boolean> {
    const path = this.getMarkerPath(repoPath);
    try {
      const stat = await Deno.stat(path);
      return stat.isFile;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return false;
      }
      throw error;
    }
  }

  /** null only when the file is missing: one without settings is refused */
  async read(repoPath: RepoPath): Promise<RepoMarkerData | null> {
    const path = this.getMarkerPath(repoPath);
    try {
      const content = await Deno.readTextFile(path);
      const data = parseYaml(content);
      if (!holdsSettings(data)) throw new EmptyRepoMarkerError(path);
      rejectRemovedDriverFields(data, path);
      warnAboutKeys(data, path);
      validateGarbageCollection(data, path);
      validateResourceSize(data, path);
      return normalizeMarker(data);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return null;
      }
      throw error;
    }
  }

  /** for init, which may replace a file without settings; others use read() */
  async readUnlessEmpty(repoPath: RepoPath): Promise<RepoMarkerData | null> {
    try {
      return await this.read(repoPath);
    } catch (error) {
      if (error instanceof EmptyRepoMarkerError) return null;
      throw error;
    }
  }

  async write(repoPath: RepoPath, data: RepoMarkerData): Promise<void> {
    const path = this.getMarkerPath(repoPath);
    const cleanData = JSON.parse(JSON.stringify(data));
    delete cleanData.tool;
    const content = stringifyYaml(cleanData as Record<string, unknown>, {
      quoteStyle: '"',
    });
    await atomicWriteTextFile(path, content);
  }

  /**
   * writes unless the file already holds these settings, upgradedAt aside;
   * resolves whether it wrote
   */
  async writeUpgrade(
    repoPath: RepoPath,
    data: RepoMarkerData,
  ): Promise<boolean> {
    // the raw file, not read(): dropping a legacy key is a change to write
    const stored = parseYaml(
      await Deno.readTextFile(this.getMarkerPath(repoPath)),
    );
    if (settingsJson(stored) === settingsJson(data)) return false;
    await this.write(repoPath, data);
    return true;
  }

  createInitMarker(version: SwampVersion): RepoMarkerData {
    return {
      swampVersion: version.toString(),
      initializedAt: new Date().toISOString(),
      repoId: crypto.randomUUID(),
    };
  }

  createUpgradeMarker(
    existing: RepoMarkerData,
    newVersion: SwampVersion,
  ): RepoMarkerData {
    return {
      ...existing,
      swampVersion: newVersion.toString(),
      upgradedAt: new Date().toISOString(),
    };
  }
}
