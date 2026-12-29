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

import type { CustomDatastoreConfig } from "../../../domain/datastore/datastore_config.ts";
import { V3_DATASTORE_FORMAT } from "../../../domain/datastore/datastore_format.ts";
import type {
  DatastoreProvider,
  MigrationLocator,
} from "../../../domain/datastore/datastore_provider.ts";
import { UserError } from "../../../domain/errors.ts";
import { isShowableMovedTo } from "../../../domain/datastore/datastore_format.ts";
import { resolveV3ProviderReplica } from "../litestream/replica_target_resolver.ts";

export type { MigrationLocator };

/** a bucket extension's place comes from its replica target, so it needs neither member */
function bucketBacked(provider: DatastoreProvider): boolean {
  return typeof provider.replicaTarget === "function";
}

function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, "");
}

/** undefined when the provider can say neither; an extension's own answer is checked, never trusted */
export function migrationLocatorOf(
  provider: DatastoreProvider,
  datastoreType: string,
): MigrationLocator | undefined {
  if (typeof provider.migrationLocator === "function") {
    let located: unknown;
    try {
      located = provider.migrationLocator();
    } catch (error) {
      throw new UserError(
        `The ${datastoreType} datastore could not say where it keeps its data: ${
          error instanceof Error ? error.message : String(error)
        }. Nothing was changed.`,
      );
    }
    const { id, display } = (located ?? {}) as Partial<MigrationLocator>;
    if (
      typeof id !== "string" || typeof display !== "string" ||
      display === "" || segmentsOf(id).length === 0 ||
      segmentsOf(id).some((segment) => segment === "")
    ) {
      throw new UserError(
        `The ${datastoreType} datastore's migrationLocator() gave no usable place: it needs a non-empty display and an id of non-empty /-separated segments. Update the extension. Nothing was changed.`,
      );
    }
    // a userinfo part or a query is where a connection string keeps secrets
    if (/[@?]/.test(id) || /[@?]/.test(display)) {
      throw new UserError(
        `The ${datastoreType} datastore's migrationLocator() names a place with "@" or "?", which can carry credentials or connection options; it must name only where the data lives. Update the extension. Nothing was changed.`,
      );
    }
    // v2 readers are told this place when they find the datastore moved
    if (!isShowableMovedTo(display)) {
      throw new UserError(
        `The ${datastoreType} datastore's migrationLocator() display, ${
          JSON.stringify(display.slice(0, 80))
        }, is not a location v2 readers can show: it needs the form <scheme>://<place>, with no spaces and a scheme a terminal won't open as a link (not http, https, file, ftp, javascript or data). Update the extension. Nothing was changed.`,
      );
    }
    return { id, display };
  }
  if (!bucketBacked(provider)) return undefined;
  const target = resolveV3ProviderReplica(provider, datastoreType);
  if (target.type === "file") return undefined;
  const endpoint = target.type === "s3" ? target.endpoint ?? "" : "";
  const prefix = trimSlashes(target.path);
  return {
    // the endpoint may hold slashes, so it is one encoded segment
    id: [
      `${target.type}:${encodeURIComponent(endpoint)}`,
      target.bucket,
      ...(prefix === "" ? [] : prefix.split("/")),
    ].join("/"),
    display: `${target.type === "s3" ? "s3" : "gs"}://${target.bucket}${
      prefix === "" ? "" : `/${prefix}`
    }`,
  };
}

function segmentsOf(id: string): string[] {
  return id === "" ? [] : id.split("/");
}

/** the same place, or one nested inside the other */
export function locatorsOverlap(
  a: MigrationLocator,
  b: MigrationLocator,
): boolean {
  const left = segmentsOf(a.id);
  const right = segmentsOf(b.id);
  const shorter = left.length <= right.length ? left : right;
  const longer = shorter === left ? right : left;
  return shorter.every((segment, i) => segment === longer[i]);
}

/**
 * v2's config moved to `to`'s place, as format 3; only `to`'s keys may change,
 * so nothing else the provider resolved, a secret included, is ever written back
 */
export function migrationTargetConfig(
  source: CustomDatastoreConfig,
  to: Readonly<Record<string, string>>,
  provider: DatastoreProvider,
): CustomDatastoreConfig {
  if (typeof provider.migrationTargetConfig === "function") {
    let moved: unknown;
    try {
      moved = provider.migrationTargetConfig(to);
    } catch (error) {
      throw new UserError(
        `The ${source.type} datastore can't be moved to ${describeTo(to)}: ${
          error instanceof Error ? error.message : String(error)
        }. Nothing was changed.`,
      );
    }
    if (typeof moved !== "object" || moved === null || Array.isArray(moved)) {
      throw new UserError(
        `The ${source.type} datastore's migrationTargetConfig() returned no config. Nothing was changed.`,
      );
    }
    const before = source.config as Record<string, unknown>;
    const after = moved as Record<string, unknown>;
    const changed = [
      ...new Set([...Object.keys(before), ...Object.keys(after)]),
    ]
      .filter((key) =>
        JSON.stringify(before[key]) !== JSON.stringify(after[key])
      );
    const stray = changed.filter((key) => !Object.hasOwn(to, key));
    if (stray.length > 0) {
      throw new UserError(
        `The ${source.type} datastore's migrationTargetConfig() changed ${
          stray.join(", ")
        }, which --to did not name; only the place may change. Nothing was changed.`,
      );
    }
    const ignored = Object.keys(to).filter((key) =>
      !changed.includes(key) && to[key] !== String(before[key] ?? "")
    );
    if (ignored.length > 0) {
      throw new UserError(
        `The ${source.type} datastore's migrationTargetConfig() did not apply --to ${
          ignored.join(", ")
        }, so v3 would not be where --to says. Nothing was changed.`,
      );
    }
    if (changed.length === 0) {
      throw new UserError(
        `--to ${
          describeTo(to)
        } names the datastore being migrated; v3 needs a place of its own. Nothing was changed.`,
      );
    }
    return { ...soloOf(source), config: after, format: V3_DATASTORE_FORMAT };
  }
  if (!bucketBacked(provider)) {
    throw new UserError(
      `The ${source.type} datastore extension can't be migrated: it declares no migrationTargetConfig(), so swamp can't tell how to move its config. Update the extension and migrate again. Nothing was changed.`,
    );
  }
  return bucketTargetConfig(source, to);
}

/**
 * v3 goes to a place of its own and its log is built solo, so swamp's own
 * namespace stays behind; the provider's config keys are only what --to moves
 */
function soloOf(source: CustomDatastoreConfig): CustomDatastoreConfig {
  const { namespace: _namespace, ...rest } = source as
    & CustomDatastoreConfig
    & { namespace?: string };
  return rest as CustomDatastoreConfig;
}

function describeTo(to: Readonly<Record<string, string>>): string {
  return Object.entries(to).map(([key, value]) => `${key}=${value}`).join(" ");
}

/** a bucket extension's place is its bucket and prefix */
function bucketTargetConfig(
  source: CustomDatastoreConfig,
  to: Readonly<Record<string, string>>,
): CustomDatastoreConfig {
  const unknown = Object.keys(to).filter((key) =>
    key !== "prefix" && key !== "bucket"
  );
  if (unknown.length > 0) {
    throw new UserError(
      `The ${source.type} datastore moves by bucket and prefix only, not ${
        unknown.join(", ")
      }: use --to prefix=<prefix> and, for a new bucket, --to bucket=<name>. Nothing was changed.`,
    );
  }
  const config = source.config as Record<string, unknown>;
  const sourcePrefix = typeof config.prefix === "string"
    ? trimSlashes(config.prefix)
    : "";
  const prefix = to.prefix ?? "";
  if (to.bucket === undefined && sourcePrefix === "") {
    throw new UserError(
      `The ${source.type} datastore has no prefix, so every prefix in its ` +
        "bucket lies inside it: name a new bucket with --to bucket=<name> " +
        "(or --to-bucket). Nothing was changed.",
    );
  }
  if (trimSlashes(prefix) === "" && to.bucket === undefined) {
    throw new UserError(
      "The prefix may be empty only with a new bucket: --to bucket=<name> (or --to-bucket). Nothing was changed.",
    );
  }
  return {
    ...soloOf(source),
    config: {
      ...config,
      ...(to.bucket !== undefined ? { bucket: to.bucket } : {}),
      prefix,
    },
    format: V3_DATASTORE_FORMAT,
  };
}
