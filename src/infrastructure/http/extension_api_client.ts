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

import { UserError } from "../../domain/errors.ts";
import type { ExtensionContentMetadata } from "../../domain/extensions/extension_content.ts";
import { parseRegistryAcceptances } from "../../domain/extensions/registry_acceptances.ts";
import { isValidMinimumSwampVersion } from "../../domain/extensions/minimum_swamp_version.ts";
import {
  RegistryServerError,
  RegistryUnavailableError,
} from "../../domain/extensions/registry_unavailable_error.ts";
import {
  formatArchiveBytes,
  MAX_EXTENSION_ARCHIVE_BYTES,
} from "../../domain/extensions/extension_archive_limits.ts";
import {
  type ClientIdentity,
  mergeIdentityHeaders,
} from "./client_identity.ts";
import type { Fetcher } from "./recording_fetcher.ts";
import { refusedRedirectError } from "./refused_redirect.ts";
import { isRedirectStatus } from "../../domain/auth/server_url.ts";
import {
  hasCredential,
  rateLimitError,
  readRateLimit,
  type Sleep,
} from "./rate_limit.ts";
import {
  causeMessage,
  describeRequestTarget,
  fetchWithTransientRetry,
  formatElapsed,
  retriedSuffix,
  type RetryOutcome,
  TransientRequestError,
} from "./transient_retry.ts";

export type { ClientIdentity };

/**
 * a 403 carries token_scope when the token lacks a scope, else forbidden, so
 * callers need not match the server's prose
 */
export const REGISTRY_FORBIDDEN_CODE = "forbidden";
export const REGISTRY_TOKEN_SCOPE_CODE = "token_scope";
export const DOWNLOAD_ATTEMPT_TIMEOUT_MS = 120_000;
export const DOWNLOAD_BUDGET_MS = 300_000;

export const REGISTRY_NOT_AUTHENTICATED_MESSAGE =
  "Not authenticated. Run 'swamp auth login' first.";

export interface PushMetadata {
  name: string;
  version: string;
  description: string;
  dependencies: string[];
  platforms: string[];
  labels: string[];
  repository?: string;
  releaseNotes?: string;
  binaries?: string[];
  channel?: string;
  license?: string;
  minSwampVersion?: string;
  /** The registry only accepts explicit private intent; public is omitted. */
  visibility?: "private";
  /** the registry can sign Content-Length into the upload URL from it */
  archiveSize?: number;
}

export type ExtensionVisibility = "public" | "private";

export interface ConfirmPushMetadata extends PushMetadata {
  contentMetadata?: ExtensionContentMetadata;
}

export interface InitiatePushResult {
  uploadUrl: string;
  s3Key: string;
  extensionId: string;
}

export interface ConfirmPushResult {
  extensionId: string;
  name: string;
  version: string;
  visibility?: "public" | "private";
  warnings?: RegistryWarnings;
}

export interface RegistryWarnings {
  messages: string[];
  omitted: number;
}

export const MAX_REGISTRY_WARNINGS = 20;
export const MAX_REGISTRY_WARNING_LENGTH = 1000;

// control, format (bidi, zero-width, BOM) and line/paragraph separators hide or
// reorder terminal text; the joiner is included so joined emoji print as parts
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

function registryWarnings(value: unknown): RegistryWarnings {
  if (!Array.isArray(value)) return { messages: [], omitted: 0 };
  const cleaned: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const text = entry.replace(UNPRINTABLE, " ").trim();
    if (text === "") continue;
    const points = Array.from(text);
    cleaned.push(
      points.length > MAX_REGISTRY_WARNING_LENGTH
        ? `${points.slice(0, MAX_REGISTRY_WARNING_LENGTH).join("")}…`
        : text,
    );
  }
  return {
    messages: cleaned.slice(0, MAX_REGISTRY_WARNINGS),
    omitted: Math.max(0, cleaned.length - MAX_REGISTRY_WARNINGS),
  };
}

/**
 * yank reasons come from publishers and print to other people's terminals, some
 * via raw prompt writes, so reduce to one bounded printable line
 */
function registryReason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(UNPRINTABLE, " ").trim();
  if (text === "") return null;
  const points = Array.from(text);
  return points.length > MAX_REGISTRY_WARNING_LENGTH
    ? `${points.slice(0, MAX_REGISTRY_WARNING_LENGTH).join("")}…`
    : text;
}

export interface LatestVersionInfo {
  version: string;
  publishedAt: string;
  channel?: string;
}

export interface LatestVersionDetail {
  version: string;
  publishedAt: string;
  channel?: string;
  license?: string | null;
  /** the version's declared minimum swamp; absent when none or not well formed */
  minSwampVersion?: string;
  contentMetadata: ExtensionContentMetadata | null;
}

export interface ExtensionAuthor {
  username: string;
  displayName: string;
}

export interface ExtensionScoreSummary {
  percentage: number;
  grade: string;
}

export interface ExtensionInfo {
  id: string;
  name: string;
  namespace: string | null;
  description: string;
  repository: string | null;
  homepageUrl: string | null;
  license: string | null;
  platforms: string[];
  labels: string[];
  contentTypes: string[];
  contentNames: string[];
  latestVersion: string | null;
  author: ExtensionAuthor | null;
  createdAt: string;
  updatedAt: string;
  yankedAt: string | null;
  yankReason: string | null;
  deprecatedAt: string | null;
  deprecatedByUserId: string | null;
  deprecationReason: string | null;
  supersededBy: string | null;
  repositoryVerified: boolean | null;
  repositoryVerifiedAt: string | null;
  repositoryVerifiedUrl: string | null;
  pullCount: number;
  score: ExtensionScoreSummary | null;
  latestRc: string | null;
  latestBeta: string | null;
  dependencies?: string[];
  isPrivate?: boolean;
}

export interface ExtensionSearchParams {
  q?: string;
  collective?: string;
  platform?: string[];
  label?: string[];
  contentType?: string[];
  channel?: string[];
  sort?: "relevance" | "new" | "updated" | "name";
  perPage?: number;
  page?: number;
  licensed?: boolean;
}

export interface ExtensionSearchEntry {
  id: string;
  name: string;
  description: string;
  repository?: string | null;
  repositoryVerified?: boolean | null;
  repositoryVerifiedUrl?: string | null;
  platforms: string[];
  labels: string[];
  contentTypes?: string[];
  latestVersion: string | null;
  latestRc?: string | null;
  latestBeta?: string | null;
  createdAt: string;
  updatedAt: string;
  deprecatedAt?: string | null;
  deprecationReason?: string | null;
  supersededBy?: string | null;
}

export interface ExtensionSearchResponse {
  extensions: ExtensionSearchEntry[];
  meta: {
    total: number;
    page: number;
    perPage: number;
  };
}

export interface YankResult {
  message: string;
}

/**
 * unyank's reason is optional; a null reason sends an empty POST body and the
 * server logs the unyank without one
 */
export interface UnyankResult {
  message: string;
}

export interface DeprecateResult {
  message: string;
}

export interface UndeprecateResult {
  message: string;
}

export interface PromoteResult {
  name: string;
  version: string;
  previousChannel: string;
  channel: string;
  message: string;
}

export interface VersionEntry {
  version: string;
  channel: string;
  publishedAt: string;
  /** Set when the version is yanked; an older registry omits it. */
  yankedAt?: string | null;
  yankReason?: string | null;
  /** undefined when the answer did not carry a readable list */
  dependencies?: string[];
}

export interface ListVersionsResponse {
  versions: VersionEntry[];
  meta: {
    total: number;
    page: number;
    perPage: number;
  };
}

export class ExtensionApiClient {
  constructor(
    private readonly serverUrl: string,
    private readonly identity: ClientIdentity = {},
    private readonly options: { sleep?: Sleep; fetch?: Fetcher } = {},
  ) {}

  private readonly retryOutcomes = new WeakMap<Response, RetryOutcome>();
  // a buffered response is rebuilt and loses its url, which errors still name
  private readonly responseUrls = new WeakMap<Response, string>();

  async getLatestVersion(
    name: string,
    apiKey?: string,
    channel?: string,
  ): Promise<LatestVersionInfo | null> {
    const encodedName = encodeURIComponent(name);
    const headers = apiKey ? this.authHeaders(apiKey) : {};
    const qs = channel ? `?channel=${encodeURIComponent(channel)}` : "";
    const res = await this.fetch(
      `/api/v1/extensions/${encodedName}/latest${qs}`,
      {
        method: "GET",
        headers,
      },
    );

    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }

    await this.checkResponse(res);
    const data = await res.json();
    return {
      version: data.latestVersionDetail?.version ?? data.latestVersion,
      publishedAt: data.latestVersionDetail?.publishedAt ?? "",
    };
  }

  async getLatestVersionDetail(
    name: string,
    apiKey?: string,
    signal?: AbortSignal,
  ): Promise<LatestVersionDetail | null> {
    const encodedName = encodeURIComponent(name);
    const headers = apiKey ? this.authHeaders(apiKey) : {};
    const res = await this.fetch(
      `/api/v1/extensions/${encodedName}/latest`,
      {
        method: "GET",
        headers,
        ...(signal ? { signal } : {}),
      },
    );

    if (res.status === 404 || res.status === 410) {
      await res.body?.cancel();
      return null;
    }

    await this.checkResponse(res);
    const data = await res.json();
    const detail = data.latestVersionDetail;
    if (!detail) return null;

    const acceptances = parseRegistryAcceptances(detail.acceptances);
    return {
      version: detail.version,
      publishedAt: detail.publishedAt ?? "",
      channel: detail.channel,
      ...("license" in detail
        // Printed by `extension info`, so cleaned where it enters.
        ? { license: registryReason(detail.license) }
        : {}),
      // printed by `extension info`; the release-version form also keeps
      // registry text that is not one from reaching the terminal
      ...(typeof detail.minSwampVersion === "string" &&
          isValidMinimumSwampVersion(detail.minSwampVersion)
        ? { minSwampVersion: detail.minSwampVersion }
        : {}),
      contentMetadata: {
        models: detail.models ?? [],
        extensions: detail.extensions ?? [],
        workflows: detail.workflows ?? [],
        vaults: detail.vaults ?? [],
        datastores: detail.datastores ?? [],
        reports: detail.reports ?? [],
        webhooks: detail.webhooks ?? [],
        auditSinks: detail.auditSinks ?? [],
        ...(detail.eventSources ? { eventSources: detail.eventSources } : {}),
        skills: detail.skills ?? [],
        ...(acceptances ? { acceptances } : {}),
      },
    };
  }

  async initiatePush(
    metadata: PushMetadata,
    apiKey: string,
  ): Promise<InitiatePushResult> {
    const res = await this.fetch("/api/v1/extensions/push", {
      method: "POST",
      headers: {
        ...this.authHeaders(apiKey),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(metadata),
    });

    await this.checkResponse(res);
    const data = await res.json();
    return {
      uploadUrl: data.uploadUrl,
      s3Key: data.s3Key,
      extensionId: data.extensionId,
    };
  }

  async uploadArchive(
    uploadUrl: string,
    archiveBytes: Uint8Array,
  ): Promise<void> {
    try {
      const res = await fetch(uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": "application/gzip" },
        body: archiveBytes as unknown as BodyInit,
        signal: AbortSignal.timeout(120_000),
      });

      if (!res.ok) {
        const body = await res.text();
        throw new UserError(
          `Failed to upload archive (HTTP ${res.status}): ${body}`,
        );
      }
      await res.body?.cancel();
    } catch (error) {
      if (error instanceof UserError) throw error;
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new UserError("Archive upload timed out.");
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new UserError(`Archive upload failed: ${message}`);
    }
  }

  async confirmPush(
    metadata: ConfirmPushMetadata,
    apiKey: string,
  ): Promise<ConfirmPushResult> {
    const res = await this.fetch("/api/v1/extensions/confirm", {
      method: "POST",
      headers: {
        ...this.authHeaders(apiKey),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(metadata),
    });

    await this.checkResponse(res);
    const data = await res.json();
    if (
      data.visibility !== undefined && data.visibility !== "public" &&
      data.visibility !== "private"
    ) {
      throw new UserError(
        "Registry returned invalid publication visibility. Publication may have completed; check the registry before retrying.",
      );
    }
    const warnings = registryWarnings(data.warnings);
    return {
      extensionId: data.extensionId,
      name: data.name,
      version: data.version,
      ...(data.visibility !== undefined ? { visibility: data.visibility } : {}),
      ...(warnings.messages.length > 0 ? { warnings } : {}),
    };
  }

  async searchExtensions(
    params: ExtensionSearchParams,
    apiKey?: string,
    signal?: AbortSignal,
  ): Promise<ExtensionSearchResponse> {
    const qs = new URLSearchParams();
    if (params.q) qs.set("q", params.q);
    if (params.collective) qs.set("collective", params.collective);
    if (params.sort) qs.set("sort", params.sort);
    if (params.perPage !== undefined) {
      qs.set("perPage", String(params.perPage));
    }
    if (params.page !== undefined) qs.set("page", String(params.page));
    for (const p of params.platform ?? []) qs.append("platform", p);
    for (const l of params.label ?? []) qs.append("label", l);
    for (const ct of params.contentType ?? []) qs.append("contentType", ct);
    for (const ch of params.channel ?? []) qs.append("channel", ch);
    if (params.licensed) qs.set("licensed", "true");

    const query = qs.toString();
    const path = `/api/v1/extensions/search${query ? `?${query}` : ""}`;
    const headers = apiKey ? this.authHeaders(apiKey) : {};

    const res = await this.fetch(path, {
      method: "GET",
      headers,
      ...(signal ? { signal } : {}),
    });
    await this.checkResponse(res);
    return await res.json();
  }

  async getExtension(
    name: string,
    apiKey?: string,
    signal?: AbortSignal,
  ): Promise<ExtensionInfo | null> {
    const encodedName = encodeURIComponent(name);
    const headers = apiKey ? this.authHeaders(apiKey) : {};
    const res = await this.fetch(`/api/v1/extensions/${encodedName}`, {
      method: "GET",
      headers,
      ...(signal ? { signal } : {}),
    });

    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }

    await this.checkResponse(res);
    return await res.json();
  }

  async getDownloadUrl(
    name: string,
    version: string,
    apiKey?: string,
    channel?: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const encodedName = encodeURIComponent(name);
    const encodedVersion = encodeURIComponent(version);
    const headers = apiKey ? this.authHeaders(apiKey) : {};
    const qs = channel ? `?channel=${encodeURIComponent(channel)}` : "";
    const res = await this.fetch(
      `/api/v1/extensions/${encodedName}@${encodedVersion}/download${qs}`,
      {
        method: "GET",
        redirect: "manual",
        headers,
        ...(signal ? { signal } : {}),
      },
    );

    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }

    if (res.status === 302 || res.status === 301) {
      const location = res.headers.get("location");
      await res.body?.cancel();
      return location;
    }

    await this.checkResponse(res);
    return null;
  }

  async downloadArchive(
    name: string,
    version: string,
    apiKey?: string,
    channel?: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const downloadUrl = await this.getDownloadUrl(
      name,
      version,
      apiKey,
      channel,
      signal,
    );
    if (!downloadUrl) {
      throw new UserError(
        `Extension ${name}@${version} not found in the registry.`,
      );
    }
    const label = `${name}@${version}`;
    const doFetch = this.options.fetch ?? globalThis.fetch;
    let archive: Uint8Array | undefined;
    try {
      // The fetch and the body read share one attempt, so a connection
      // lost mid-body is retried from the start. Bytes stay in memory
      // until complete, so a failed attempt leaves nothing on disk.
      const { response: res, outcome } = await fetchWithTransientRetry(
        async (attemptSignal) => {
          // called directly, not via this.fetch: the signed URL carries its own
          // authorization, and identity headers or an API key must never reach
          // the storage host
          const res = await doFetch(downloadUrl, { signal: attemptSignal });
          if (!res.ok) return res;
          archive = await readArchiveBody(res, label);
          return new Response(null, { status: res.status });
        },
        {
          method: "GET",
          target: describeRequestTarget(downloadUrl),
          service: "extension download",
          signal,
          attemptTimeoutMs: DOWNLOAD_ATTEMPT_TIMEOUT_MS,
          budgetMs: DOWNLOAD_BUDGET_MS,
          sleep: this.options.sleep,
        },
      );
      if (!res.ok) {
        await res.body?.cancel();
        throw new UserError(
          `Failed to download extension archive (HTTP ${res.status})${
            retriedSuffix(outcome)
          }.`,
        );
      }
      return archive ?? new Uint8Array();
    } catch (error) {
      if (error instanceof UserError) throw error;
      if (error instanceof TransientRequestError) {
        const after = retriedSuffix(error.outcome);
        if (error.kind === "timeout") {
          throw new UserError(`Extension download timed out${after}.`);
        }
        if (error.kind === "deadline") {
          throw new UserError(
            `Extension download timed out: its deadline passed${after}.`,
          );
        }
        throw new UserError(
          `Extension download failed${after}: ${causeMessage(error.cause)}`,
        );
      }
      throw new UserError(`Extension download failed: ${causeMessage(error)}`);
    }
  }

  async getChecksum(
    name: string,
    version: string,
    apiKey?: string,
    channel?: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const encodedName = encodeURIComponent(name);
    const encodedVersion = encodeURIComponent(version);
    const headers = apiKey ? this.authHeaders(apiKey) : {};
    const qs = channel ? `?channel=${encodeURIComponent(channel)}` : "";
    const res = await this.fetch(
      `/api/v1/extensions/${encodedName}@${encodedVersion}/checksum${qs}`,
      {
        method: "GET",
        headers,
        ...(signal ? { signal } : {}),
      },
    );

    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }

    await this.checkResponse(res);
    const data = await res.json();
    return data.checksum ?? null;
  }

  async setExtensionVisibility(
    name: string,
    visibility: ExtensionVisibility,
    apiKey: string,
  ): Promise<{ isPrivate: boolean }> {
    const encodedName = encodeURIComponent(name);
    const res = await this.fetch(
      `/api/v1/extensions/${encodedName}/${visibility}`,
      { method: "POST", headers: this.authHeaders(apiKey) },
    );

    await this.checkResponse(res);
    const data = await res.json().catch(() => null);
    if (typeof data?.isPrivate !== "boolean") {
      throw new UserError(
        "Registry returned no visibility. The change may have been applied; read the extension's visibility before retrying.",
      );
    }
    return { isPrivate: data.isPrivate };
  }

  async yankExtension(
    name: string,
    version: string | null,
    channel: string | null,
    reason: string,
    apiKey: string,
  ): Promise<YankResult> {
    const encodedName = encodeURIComponent(name);
    const encodedVersion = version === null
      ? null
      : encodeURIComponent(version);
    const path = encodedVersion
      ? `/api/v1/extensions/${encodedName}@${encodedVersion}/yank`
      : `/api/v1/extensions/${encodedName}/yank`;
    const body: Record<string, string> = { reason };
    if (channel !== null) {
      body.channel = channel;
    }
    const res = await this.fetch(path, {
      method: "POST",
      headers: {
        ...this.authHeaders(apiKey),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    await this.checkResponse(res);
    return await res.json();
  }

  async unyankExtension(
    name: string,
    version: string | null,
    channel: string | null,
    reason: string | null,
    apiKey: string,
  ): Promise<UnyankResult> {
    const encodedName = encodeURIComponent(name);
    const encodedVersion = version === null
      ? null
      : encodeURIComponent(version);
    const path = encodedVersion
      ? `/api/v1/extensions/${encodedName}@${encodedVersion}/unyank`
      : `/api/v1/extensions/${encodedName}/unyank`;

    const body: Record<string, string> = {};
    if (channel !== null) {
      body.channel = channel;
    }
    if (reason !== null) {
      body.reason = reason;
    }
    const hasBody = Object.keys(body).length > 0;

    const init: RequestInit = hasBody
      ? {
        method: "POST",
        headers: {
          ...this.authHeaders(apiKey),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }
      : { method: "POST", headers: this.authHeaders(apiKey) };

    const res = await this.fetch(path, init);
    await this.checkResponse(res);
    return await res.json();
  }

  async deprecateExtension(
    name: string,
    reason: string,
    supersededBy: string | null,
    apiKey: string,
  ): Promise<DeprecateResult> {
    const encodedName = encodeURIComponent(name);
    const path = `/api/v1/extensions/${encodedName}/deprecate`;
    const body: Record<string, string> = { reason };
    if (supersededBy !== null) {
      body.supersededBy = supersededBy;
    }
    const res = await this.fetch(path, {
      method: "POST",
      headers: {
        ...this.authHeaders(apiKey),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    await this.checkResponse(res);
    return await res.json();
  }

  async undeprecateExtension(
    name: string,
    apiKey: string,
  ): Promise<UndeprecateResult> {
    const encodedName = encodeURIComponent(name);
    const path = `/api/v1/extensions/${encodedName}/undeprecate`;
    const res = await this.fetch(path, {
      method: "POST",
      headers: this.authHeaders(apiKey),
    });

    await this.checkResponse(res);
    return await res.json();
  }

  async promoteExtension(
    name: string,
    version: string,
    toChannel: string,
    apiKey: string,
  ): Promise<PromoteResult> {
    const encodedName = encodeURIComponent(name);
    const res = await this.fetch(
      `/api/v1/extensions/${encodedName}/promote`,
      {
        method: "POST",
        headers: {
          ...this.authHeaders(apiKey),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ version, toChannel }),
      },
    );

    await this.checkResponse(res);
    return await res.json();
  }

  async listVersions(
    name: string,
    options?: {
      channel?: string[];
      perPage?: number;
      page?: number;
    },
    apiKey?: string,
  ): Promise<ListVersionsResponse> {
    const encodedName = encodeURIComponent(name);
    const qs = new URLSearchParams();
    for (const ch of options?.channel ?? []) qs.append("channel", ch);
    if (options?.perPage !== undefined) {
      qs.set("perPage", String(options.perPage));
    }
    if (options?.page !== undefined) qs.set("page", String(options.page));

    const query = qs.toString();
    const path = `/api/v1/extensions/${encodedName}/versions${
      query ? `?${query}` : ""
    }`;
    const headers = apiKey ? this.authHeaders(apiKey) : {};
    const res = await this.fetch(path, { method: "GET", headers });

    if (res.status === 404) {
      await res.body?.cancel();
      return {
        versions: [],
        meta: {
          total: 0,
          page: options?.page ?? 1,
          perPage: options?.perPage ?? 20,
        },
      };
    }

    await this.checkResponse(res);
    const listed: ListVersionsResponse = await res.json();
    // The yank reason is printed, so it is cleaned where it enters.
    if (Array.isArray(listed?.versions)) {
      for (const entry of listed.versions) {
        if (entry?.yankReason !== undefined) {
          entry.yankReason = registryReason(entry.yankReason);
        }
      }
    }
    return listed;
  }

  async getVersion(
    name: string,
    version: string,
    apiKey?: string,
  ): Promise<VersionEntry | null> {
    const encodedName = encodeURIComponent(name);
    const encodedVersion = encodeURIComponent(version);
    const path = `/api/v1/extensions/${encodedName}@${encodedVersion}`;
    const headers = apiKey ? this.authHeaders(apiKey) : {};
    const res = await this.fetch(path, { method: "GET", headers });

    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }

    await this.checkResponse(res);
    const data = await res.json().catch(() => null);
    const entry = data?.version;
    // a missing answer must never read as not published
    if (
      typeof entry !== "object" || entry === null ||
      entry.version !== version || typeof entry.channel !== "string"
    ) {
      throw new RegistryUnavailableError(
        `The answer from ${this.serverUrl} (GET ${
          describeRequestTarget(path)
        }) did not describe version ${version} of ${name}. A proxy or an older registry may be answering; retry, or check the registry URL.`,
      );
    }
    return {
      version: entry.version,
      channel: entry.channel,
      publishedAt: typeof entry.publishedAt === "string"
        ? entry.publishedAt
        : "",
      yankedAt: entry.yankedAt ?? null,
      // printed by push and promote, so cleaned where it enters
      yankReason: registryReason(entry.yankReason),
      ...(isStringArray(entry.dependencies)
        ? { dependencies: [...entry.dependencies] }
        : {}),
    };
  }

  private authHeaders(apiKey: string): Record<string, string> {
    return { "x-api-key": apiKey };
  }

  private async checkResponse(res: Response): Promise<void> {
    if (res.ok || res.status === 201) return;

    const body = await res.text();

    if (res.status === 401) {
      throw new UserError(REGISTRY_NOT_AUTHENTICATED_MESSAGE);
    }

    let serverMessage = body;
    let serverCode: string | undefined;
    const contentType = res.headers.get("content-type") ?? "";
    if (
      contentType.includes("text/html") || body.trimStart().startsWith("<!")
    ) {
      serverMessage =
        "The server returned an unexpected HTML response. This usually means the API endpoint is unavailable or misconfigured. Try again later.";
    } else {
      try {
        const parsed = JSON.parse(body);
        if (parsed.message) serverMessage = parsed.message;
        if (parsed.error) serverMessage = parsed.error;
        // only a short snake_case code passes, so a registry cannot inject text
        if (
          typeof parsed.code === "string" &&
          /^[a-z][a-z0-9_]{0,63}$/.test(parsed.code)
        ) {
          serverCode = parsed.code;
        }
        // A refusal may carry why in `reason`, as a yank's does. Some
        // already repeat it inside `error`, so it is added only when missing.
        const reason = registryReason(parsed.reason);
        if (reason !== null && !serverMessage.includes(reason)) {
          serverMessage = `${serverMessage} (${reason})`;
        }
      } catch {
        // Use raw body
      }
    }

    if (res.status === 403) {
      const scopeMatch = serverMessage.match(
        /requires the (.+?) scope/,
      );
      if (scopeMatch) {
        throw new UserError(
          `Token lacks required scope '${
            scopeMatch[1]
          }'. Create a new token with this scope in your collective settings.`,
          REGISTRY_TOKEN_SCOPE_CODE,
        );
      }
      throw new UserError(serverMessage, REGISTRY_FORBIDDEN_CODE);
    }

    if (res.status === 409) {
      throw new UserError(serverMessage, serverCode);
    }

    if (res.status === 422) {
      throw new UserError(serverMessage, serverCode);
    }

    const retried = retriedSuffix(this.retryOutcomes.get(res));
    const responseUrl = this.responseUrls.get(res) ?? res.url;
    if (res.status >= 500) {
      throw new RegistryServerError({
        status: res.status,
        retried,
        serverMessage,
        url: responseUrl || undefined,
      });
    }
    const endpoint = responseUrl ? ` [${responseUrl}]` : "";
    throw new UserError(
      `Extension API error (HTTP ${res.status}${retried}): ${serverMessage}${endpoint}`,
    );
  }

  private async fetch(path: string, init: RequestInit): Promise<Response> {
    const url = `${this.serverUrl}${path}`;
    // identity headers merge first so caller-supplied init.headers win, letting
    // per-call x-api-key or Authorization override the constructor identity
    const headers = mergeIdentityHeaders(this.identity, init.headers);
    const doFetch = this.options.fetch ?? globalThis.fetch;
    const buffered = (init.method ?? "GET").toUpperCase() === "GET";
    // a followed redirect would carry the key to whatever host it names
    const refuseRedirect = init.redirect === undefined &&
      hasCredential(headers);
    const redirect = refuseRedirect ? "manual" : init.redirect;
    let responseUrl = "";
    try {
      // Each attempt gets its own timeout, combined with the caller's
      // signal, so a retry wait never eats into the next request's budget.
      const { response: res, outcome } = await fetchWithTransientRetry(
        async (signal) => {
          const res = await doFetch(url, {
            ...init,
            headers,
            signal,
            ...(redirect ? { redirect } : {}),
          });
          responseUrl = res.url;
          if (!buffered) return res;
          // read inside the attempt so a connection lost mid-body is retried
          return await bufferResponse(res);
        },
        {
          method: init.method,
          target: describeRequestTarget(path),
          signal: init.signal ?? undefined,
          sleep: this.options.sleep,
        },
      );
      if (refuseRedirect && isRedirectStatus(res.status)) {
        await res.body?.cancel();
        throw refusedRedirectError(
          this.serverUrl,
          init.method ?? "GET",
          path,
          res.status,
          res.headers.get("location"),
        );
      }
      if (res.status === 429) {
        throw new RegistryUnavailableError(
          rateLimitError({
            ...(await readRateLimit(res)),
            credentialed: hasCredential(headers),
          }).message + retriedSuffix(outcome),
        );
      }
      this.retryOutcomes.set(res, outcome);
      if (responseUrl) this.responseUrls.set(res, responseUrl);
      return res;
    } catch (error) {
      if (error instanceof UserError) throw error;
      if (error instanceof TransientRequestError) {
        throw this.requestError(error);
      }
      throw new RegistryUnavailableError(
        `Could not connect to ${this.serverUrl}: ${causeMessage(error)}`,
        { cause: error },
      );
    }
  }

  private requestError(error: TransientRequestError): RegistryUnavailableError {
    const { method, target } = error.outcome;
    const after = retriedSuffix(error.outcome);
    const request = `${this.serverUrl} ${method} ${target}`;
    switch (error.kind) {
      case "timeout":
        return new RegistryUnavailableError(
          `Request to ${request} timed out${
            after || ` after ${formatElapsed(error.attemptTimeoutMs)}`
          }. Is the server running?`,
          { cause: error.cause },
        );
      case "deadline":
        return new RegistryUnavailableError(
          `Request to ${request} timed out: its deadline passed${after}.`,
          { cause: error.cause },
        );
      default:
        return new RegistryUnavailableError(
          `Could not connect to ${this.serverUrl} (${method} ${target}${after}): ${
            causeMessage(error.cause)
          }`,
          { cause: error.cause },
        );
    }
  }
}

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

async function bufferResponse(res: Response): Promise<Response> {
  const init = {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  };
  if (NULL_BODY_STATUSES.has(res.status)) {
    await res.body?.cancel();
    return new Response(null, init);
  }
  return new Response(await res.arrayBuffer(), init);
}

async function readArchiveBody(
  res: Response,
  label: string,
): Promise<Uint8Array> {
  const tooLarge = () =>
    new UserError(
      `Extension archive ${label} exceeds the ${
        formatArchiveBytes(MAX_EXTENSION_ARCHIVE_BYTES)
      } archive size limit. This version cannot be installed; ask the extension author to publish a smaller archive.`,
    );

  const declared = Number(res.headers.get("content-length"));
  if (declared > MAX_EXTENSION_ARCHIVE_BYTES) {
    await res.body?.cancel();
    throw tooLarge();
  }
  if (!res.body) return new Uint8Array();

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_EXTENSION_ARCHIVE_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}
