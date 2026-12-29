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

// Reading an item a run recorded through data.query, pinned by its data id
// and version, so the read never resolves the behavior that wrote it.

import type { DetailView } from "../routes.ts";
import { extractProjectedRows, queriedContent } from "../client/extract.ts";
import type { DataItem, VersionInfo } from "./data_item.ts";

export type RunDataDetail = Extract<
  NonNullable<DetailView>,
  { kind: "runData" }
>;

// a type alias, not an interface, so it passes as a request payload record
export type DataQueryRequest = {
  predicate: string;
  select: string;
  limit: number;
};

// JSON string literals are valid CEL string literals
const literal = (value: string) => JSON.stringify(value);

const ITEM_SELECT = "{" + [
  "id",
  "name",
  "version",
  "modelId",
  "modelName",
  "modelType",
  "contentType",
  "lifetime",
  "garbageCollection",
  "tags",
  "createdAt",
  "size",
  "content",
  "contentEncoding",
].map((field) => `"${field}": ${field}`).join(", ") + "}";

const VERSION_SELECT =
  '{"version": version, "createdAt": createdAt, "isLatest": isLatest}';

// a report's versions are bounded by its retention, well under serve's default
const VERSIONS_LIMIT = 1000;

/** The query that reads exactly the item a runData link names. */
export function runDataQuery(detail: RunDataDetail): DataQueryRequest {
  return {
    predicate: [
      `id == ${literal(detail.dataId)}`,
      `name == ${literal(detail.dataName)}`,
      `version == ${detail.version}`,
    ].join(" && "),
    select: ITEM_SELECT,
    limit: 1,
  };
}

/** The versions of a report's JSON half, for pairing with its markdown. */
export function reportJsonVersionsQuery(
  modelId: string,
  jsonName: string,
): DataQueryRequest {
  return {
    // naming version is what makes data.query answer more than the latest
    predicate: [
      `modelId == ${literal(modelId)}`,
      `name == ${literal(jsonName)}`,
      "version > 0",
    ].join(" && "),
    select: VERSION_SELECT,
    limit: VERSIONS_LIMIT,
  };
}

/** One version of a report's JSON half, with its content. */
export function reportJsonContentQuery(
  modelId: string,
  jsonName: string,
  version: number,
): DataQueryRequest {
  return {
    predicate: [
      `modelId == ${literal(modelId)}`,
      `name == ${literal(jsonName)}`,
      `version == ${version}`,
    ].join(" && "),
    select: ITEM_SELECT,
    limit: 1,
  };
}

export interface QueriedItem {
  item: DataItem;
  /** the owner's id, which a report's JSON half is looked up by */
  modelId: string;
  /** false when the item is stored but its content is not on this host */
  contentAvailable: boolean;
}

const text = (value: unknown): string => typeof value === "string" ? value : "";

/** The first row of a {@link runDataQuery} reply, or null for none. */
export function itemFromQueryReply(payload: unknown): QueriedItem | null {
  const row = extractProjectedRows(payload)[0];
  if (!row || typeof row.version !== "number") return null;
  const content = queriedContent(row.content);
  const tags = row.tags && typeof row.tags === "object" &&
      !Array.isArray(row.tags)
    ? Object.fromEntries(
      Object.entries(row.tags).filter(([, v]) => typeof v === "string"),
    ) as Record<string, string>
    : {};
  const gc = row.garbageCollection;
  const item: DataItem = {
    id: text(row.id),
    name: text(row.name),
    modelName: text(row.modelName),
    modelType: text(row.modelType),
    version: row.version,
    contentType: text(row.contentType),
    tags,
    createdAt: text(row.createdAt),
    ...(text(row.lifetime) && { lifetime: text(row.lifetime) }),
    // empty when a catalog row predates the field
    ...((typeof gc === "number" || (typeof gc === "string" && gc)) &&
      { garbageCollection: gc }),
    ...(typeof row.size === "number" && { size: row.size }),
    ...(content !== null && { content }),
    ...((row.contentEncoding === "utf-8" ||
      row.contentEncoding === "base64") &&
      { contentEncoding: row.contentEncoding }),
  };
  return {
    item,
    modelId: text(row.modelId),
    contentAvailable: content !== null,
  };
}

/** The rows of a {@link reportJsonVersionsQuery} reply. */
export function versionsFromQueryReply(payload: unknown): VersionInfo[] {
  return extractProjectedRows(payload).flatMap((row) =>
    typeof row.version === "number" && typeof row.createdAt === "string"
      ? [{
        version: row.version,
        createdAt: row.createdAt,
        isLatest: row.isLatest === true,
      }]
      : []
  );
}
