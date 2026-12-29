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
import { markErrorPaths, UserError } from "../../../domain/errors.ts";
import { parse as parseYaml } from "@std/yaml";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { DataMetadataSchema } from "../../../domain/data/data_metadata.ts";
import { DEFAULT_DATASTORE_SUBDIRS } from "../../../domain/datastore/datastore_config.ts";
import { sha256Hex } from "../../persistence/config_staging.ts";
import { ModelType } from "../../../domain/models/model_type.ts";
import { partitionOf } from "../../../domain/datastore_v3/partition_key.ts";
import {
  MigrationMappingError,
  partitionOfTarget,
  v2RecordTarget,
} from "../../../domain/datastore_v3/migration/migration_mapping.ts";
import {
  classifyV2Path,
  classifyV2RootName,
  excludeOrphanRunSnapshots,
  type V2DataCoordinates,
  type V2ExclusionReason,
  V2Manifest,
  type V2ManifestEntry,
  type V2MovedKind,
} from "../../../domain/datastore_v3/migration/v2_manifest.ts";

/** coarse-timestamp filesystems (FAT, SMB) can hide a same-size rewrite this long */
const MTIME_GRANULARITY_MS = 2_000;
const HASH_CONCURRENCY = 16;

export interface WalkV2Options {
  /** the last walk of the same store, whose hashes are reused when unchanged */
  readonly previous?: {
    readonly manifest: V2Manifest;
    readonly takenAtMs: number;
  };
  /** the v2 catalog, read for versions a deferred write has not promoted */
  readonly catalogPath?: string;
  /** data names an operator chose not to move, as type/modelId/name */
  readonly excludeNames?: ReadonlySet<string>;
  /**
   * the datastore's subdirectories; a default-layout datastore is the
   * checkout's own .swamp, whose other directories are no records
   */
  readonly directories?: readonly string[];
  readonly signal?: AbortSignal;
  /** the filesystem type at a path; stands in for the mount table in tests */
  readonly filesystemTypeOf?: (path: string) => Promise<string | undefined>;
  /** stands in for the spot-check's random choice in tests */
  readonly spotCheckPick?: (trusted: number, size: number) => number[];
}

/** whether a previous walk's hashes were reused, and how that was checked */
export interface V2FingerprintTrust {
  /** why no hash was reused, when none was */
  readonly off?: string;
  readonly trusted: number;
  readonly spotChecked: number;
  /** a spot-checked file whose bytes differed: every file was then re-read */
  readonly mismatch?: string;
}

export interface V2Walk {
  readonly manifest: V2Manifest;
  readonly takenAtMs: number;
  readonly filesRead: number;
  readonly bytesRead: number;
  /** each symbolic link the walk followed, as v2's own reads would */
  readonly followedLinks: readonly FollowedLink[];
  /** present when the walk had a previous one to reuse hashes from */
  readonly trust?: V2FingerprintTrust;
}

export interface FollowedLink {
  /** datastore-relative, where the link sits */
  readonly path: string;
  /** the real path it resolved to */
  readonly target: string;
}

/** a symbolic link migrate-v3 cannot follow the way v2 reads would */
export class V2SymlinkRefusedError extends UserError {
  override readonly name = "V2SymlinkRefusedError";
}

interface Listed {
  readonly path: string;
  readonly info: Deno.FileInfo;
  /** a root name left in place: no rule covers it when reason is unrecognised */
  readonly root?: { reason: V2ExclusionReason; detail: string };
}

/** a data name's latest marker may be a symlink; it is not followed */
function isV2LatestLink(path: string): boolean {
  return path.startsWith("data/") && path.endsWith("/latest");
}

/**
 * follows a symbolic link as v2's reads do: a directory is walked, a file is
 * read; a loop, or a link to anything else, refuses naming it
 */
async function followLink(
  root: string,
  path: string,
  ancestors: ReadonlySet<string>,
  links: FollowedLink[],
): Promise<{ dir: string } | { info: Deno.FileInfo }> {
  const full = join(root, path);
  let real: string;
  let info: Deno.FileInfo;
  try {
    real = await Deno.realPath(full);
    info = await Deno.stat(full);
  } catch {
    throw markErrorPaths(
      new V2SymlinkRefusedError(
        `${path} is a symbolic link to nothing swamp can read; replace it with what it should point to, then migrate again. Nothing was changed.`,
      ),
      [full],
    );
  }
  if (info.isDirectory && ancestors.has(real)) {
    throw markErrorPaths(
      new V2SymlinkRefusedError(
        `${path} is a symbolic link that loops back to ${real}, so walking it would never end; remove the loop, then migrate again. Nothing was changed.`,
      ),
      [full],
    );
  }
  if (!info.isDirectory && !info.isFile) {
    throw markErrorPaths(
      new V2SymlinkRefusedError(
        `${path} is a symbolic link to ${real}, which is neither a file nor a directory. Nothing was changed.`,
      ),
      [full],
    );
  }
  links.push({ path, target: real });
  return info.isDirectory ? { dir: real } : { info };
}

async function* list(
  root: string,
  dir: string,
  signal: AbortSignal | undefined,
  links: FollowedLink[],
  ancestors: ReadonlySet<string>,
  linkedDirs: FollowedLink[],
): AsyncGenerator<Listed> {
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(join(root, dir)));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  for (const entry of entries) {
    signal?.throwIfAborted();
    const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isSymlink && !isV2LatestLink(path)) {
      const followed = await followLink(root, path, ancestors, links);
      // a root itself may be a link, but v2's listings skip a linked entry;
      // every one is gathered, so the refusal names them all at once
      if ("dir" in followed) {
        linkedDirs.push({ path, target: followed.dir });
        continue;
      }
      yield { path, info: followed.info };
      continue;
    }
    if (entry.isDirectory) {
      const real = await Deno.realPath(join(root, path));
      yield* list(
        root,
        path,
        signal,
        links,
        new Set([...ancestors, real]),
        linkedDirs,
      );
      continue;
    }
    yield { path, info: await Deno.lstat(join(root, path)) };
  }
}

function fingerprintOf(info: Deno.FileInfo) {
  return {
    size: info.size,
    mtimeMs: info.mtime?.getTime() ?? 0,
    ...(info.ctime ? { ctimeMs: info.ctime.getTime() } : {}),
    ...(info.ino !== null ? { ino: info.ino } : {}),
  };
}

function nameKey(data: V2DataCoordinates): string {
  return `${data.type}/${data.modelId}/${data.name}`;
}

function versionKey(data: V2DataCoordinates): string {
  return `${nameKey(data)}/${data.version}`;
}

function pendingVersions(catalogPath: string | undefined): Set<string> {
  const pending = new Set<string>();
  if (catalogPath === undefined) return pending;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(catalogPath, { readOnly: true });
  } catch {
    return pending;
  }
  try {
    const rows = db.prepare(
      "SELECT type_normalized, model_id, data_name, version FROM catalog WHERE is_pending = 1",
    ).all() as {
      type_normalized: string;
      model_id: string;
      data_name: string;
      version: number;
    }[];
    for (const row of rows) {
      pending.add(
        `${row.type_normalized}/${row.model_id.toLowerCase()}/${row.data_name}/${row.version}`,
      );
    }
  } catch {
    // a catalog that predates is_pending holds no pending versions
  } finally {
    db.close();
  }
  return pending;
}

function partitionFor(
  kind: V2MovedKind,
  path: string,
  data: V2DataCoordinates | undefined,
): string | undefined {
  try {
    if (data !== undefined) {
      return partitionOf({
        kind: "model",
        type: ModelType.create(data.type),
        id: data.modelId,
      }).toString();
    }
    const segments = path.split("/");
    if (kind === "output") {
      const file = segments[segments.length - 1];
      const modelId = file.slice(0, 36);
      const type = segments.slice(1, -2).join("/");
      return partitionOf({
        kind: "model",
        type: ModelType.create(type),
        id: modelId,
      }).toString();
    }
    if (kind === "run_record" || kind === "run_start") {
      const workflowId = segments[1];
      const runId = kind === "run_record"
        ? segments[2].slice("workflow-run-".length, -".yaml".length)
        : segments[3];
      return partitionOf({ kind: "run", workflowId, runId }).toString();
    }
  } catch {
    // a path whose ids do not parse is left for the mapping to refuse
  }
  return undefined;
}

/** streamed, so a large raw never sits whole in memory */
async function sha256Of(
  path: string,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const file = await Deno.open(path, { read: true });
  for await (const chunk of file.readable) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest("hex"), bytes };
}

async function linkOrText(
  path: string,
  info: Deno.FileInfo,
): Promise<Uint8Array> {
  if (info.isSymlink) {
    return new TextEncoder().encode(await Deno.readLink(path));
  }
  return await Deno.readFile(path);
}

interface VersionRefusal {
  readonly reason: "legacy_metadata" | "metadata_name_mismatch";
  readonly detail: string;
  /** the name and number the metadata gives, when either is not the path's */
  readonly embedded?: { readonly name: string; readonly version: number };
}

/**
 * v3 records a version under the name and number its metadata gives, so one
 * that disagrees with its path would land on another path's record
 */
function metadataRefusal(
  bytes: Uint8Array,
  data: V2DataCoordinates,
): VersionRefusal | undefined {
  let parsed: unknown;
  try {
    parsed = parseYaml(new TextDecoder().decode(bytes));
  } catch (error) {
    return {
      reason: "legacy_metadata",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const result = DataMetadataSchema.safeParse(parsed);
  if (!result.success) {
    return {
      reason: "legacy_metadata",
      detail: result.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; "),
    };
  }
  const { name, version } = result.data;
  if (name !== data.name) {
    return {
      reason: "metadata_name_mismatch",
      detail: `metadata names ${JSON.stringify(name)}, its path names ${
        JSON.stringify(data.name)
      }`,
      embedded: { name, version },
    };
  }
  if (version !== data.version) {
    return {
      reason: "metadata_name_mismatch",
      detail:
        `metadata names version ${version}, its path names version ${data.version}`,
      embedded: { name, version },
    };
  }
  return undefined;
}

/**
 * lists the v2 datastore by lstat, classifies every file, and reads only what
 * is new, changed, small or too recent to trust a stat for
 */
export async function walkV2Datastore(
  root: string,
  options: WalkV2Options = {},
): Promise<V2Walk> {
  const takenAtMs = Date.now();
  const trustOff = options.previous === undefined
    ? undefined
    : await untrustedFilesystem(
      root,
      options.filesystemTypeOf ?? filesystemTypeOf,
    );
  const previous = trustOff === undefined ? options.previous : undefined;
  const pending = pendingVersions(options.catalogPath);
  const listed: Listed[] = [];
  const walked = options.directories ?? DEFAULT_DATASTORE_SUBDIRS;
  let rootNames: string[];
  try {
    rootNames = (await Array.fromAsync(Deno.readDir(root))).map((e) => e.name)
      .sort();
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    rootNames = [];
  }
  // every name at the root is accounted for: walked, left in place with its
  // reason, or refused
  const links: FollowedLink[] = [];
  const linkedDirs: FollowedLink[] = [];
  const top = new Set([await Deno.realPath(root).catch(() => root)]);
  for (const name of rootNames) {
    const entry = classifyV2RootName(name, walked);
    let info = await Deno.lstat(join(root, name));
    if (entry?.kind === "walked" && info.isSymlink) {
      const followed = await followLink(root, name, top, links);
      if ("dir" in followed) {
        for await (
          const item of list(
            root,
            name,
            options.signal,
            links,
            new Set([...top, followed.dir]),
            linkedDirs,
          )
        ) {
          listed.push(item);
        }
        continue;
      }
      info = followed.info;
    }
    if (entry?.kind === "walked" && info.isDirectory) {
      const real = await Deno.realPath(join(root, name));
      for await (
        const item of list(
          root,
          name,
          options.signal,
          links,
          new Set([...top, real]),
          linkedDirs,
        )
      ) {
        listed.push(item);
      }
      continue;
    }
    listed.push({
      path: name,
      info,
      root: entry?.kind === "excluded"
        ? { reason: entry.reason, detail: entry.detail }
        : {
          reason: "unrecognised",
          detail: "a name at the datastore root that no rule covers",
        },
    });
  }
  if (linkedDirs.length > 0) {
    const sorted = linkedDirs.sort((a, b) => a.path < b.path ? -1 : 1);
    throw markErrorPaths(
      new V2SymlinkRefusedError(
        `v2 lists nothing through a linked directory, so what these hold can't be verified; replace each link with the directory itself, then migrate again. Nothing was changed. ${sorted.length} linked ${
          sorted.length === 1 ? "directory" : "directories"
        }: ${sorted.map((l) => `${l.path} -> ${l.target}`).join("; ")}`,
      ),
      sorted.map((l) => join(root, l.path)),
    );
  }

  const versions = new Map<string, Set<"raw" | "metadata.yaml">>();
  const classified = listed.map(({ path, info, root: rootName }) => {
    const c: ReturnType<typeof classifyV2Path> = rootName !== undefined
      ? { excluded: rootName }
      : classifyV2Path(path);
    if ("moved" in c && c.data?.version !== undefined) {
      const files = versions.get(versionKey(c.data)) ?? new Set();
      files.add(c.moved.kind === "data_raw" ? "raw" : "metadata.yaml");
      versions.set(versionKey(c.data), files);
    }
    return { path, info, c };
  });

  let filesRead = 0;
  let bytesRead = 0;
  const trustedAt: number[] = [];
  const entries: V2ManifestEntry[] = new Array(classified.length);
  const refusedVersions = new Map<string, VersionRefusal>();
  let next = 0;
  const work = async () => {
    while (next < classified.length) {
      const at = next++;
      const { path, info, c } = classified[at];
      options.signal?.throwIfAborted();
      const fingerprint = fingerprintOf(info);
      const data = c.data;
      const exclude = (reason: V2ExclusionReason, detail?: string) => {
        entries[at] = {
          path,
          excluded: detail === undefined ? { reason } : { reason, detail },
          fingerprint,
          ...(data !== undefined ? { data } : {}),
        };
      };
      if ("excluded" in c) {
        exclude(c.excluded.reason, c.excluded.detail);
        continue;
      }
      if (data !== undefined && options.excludeNames?.has(nameKey(data))) {
        exclude("excluded_by_operator");
        continue;
      }
      if (data?.version !== undefined) {
        if (pending.has(versionKey(data))) {
          exclude("pending_version");
          continue;
        }
        if ((versions.get(versionKey(data))?.size ?? 0) < 2) {
          exclude("incomplete_version");
          continue;
        }
      }
      const before = previous?.manifest.get(path);
      // a stat proves nothing without the inode and the change time
      const trusted = before?.sha256 !== undefined &&
        before.moved !== undefined &&
        fingerprint.ino !== undefined && fingerprint.ctimeMs !== undefined &&
        JSON.stringify(before.fingerprint) === JSON.stringify(fingerprint) &&
        previous !== undefined &&
        Math.abs(fingerprint.mtimeMs - previous.takenAtMs) >
          MTIME_GRANULARITY_MS;
      let sha256: string;
      let contentPartition: string | undefined;
      if (trusted) {
        contentPartition = before!.moved!.partition;
        sha256 = before!.sha256!;
        trustedAt.push(at);
      } else {
        const full = join(root, path);
        if (
          c.moved.kind === "data_latest" || c.moved.kind === "data_metadata"
        ) {
          const bytes = await linkOrText(full, info);
          sha256 = await sha256Hex(bytes);
          bytesRead += bytes.length;
          if (c.moved.kind === "data_metadata" && data !== undefined) {
            const refusal = metadataRefusal(bytes, data);
            if (refusal !== undefined) {
              refusedVersions.set(versionKey(data), refusal);
            }
          }
        } else if (
          c.moved.kind === "data_raw" || c.moved.kind === "control_plane"
        ) {
          const read = await sha256Of(full);
          sha256 = read.sha256;
          bytesRead += read.bytes;
        } else {
          const bytes = await Deno.readFile(full);
          sha256 = await sha256Hex(bytes);
          bytesRead += bytes.length;
          try {
            contentPartition = partitionOfTarget(
              v2RecordTarget(c.moved.kind, path, bytes),
            ).toString();
          } catch (error) {
            if (!(error instanceof MigrationMappingError)) throw error;
            exclude("unrecognised", error.message);
            continue;
          }
        }
        filesRead++;
      }
      const partition = contentPartition ??
        partitionFor(c.moved.kind, path, data);
      entries[at] = {
        path,
        moved: {
          kind: c.moved.kind,
          key: path,
          ...(partition !== undefined ? { partition } : {}),
        },
        fingerprint,
        sha256,
        ...(data !== undefined ? { data } : {}),
      };
    }
  };
  await Promise.all(Array.from({ length: HASH_CONCURRENCY }, work));

  let trust: V2FingerprintTrust | undefined;
  if (options.previous !== undefined) {
    if (trustOff !== undefined) {
      trust = { off: trustOff, trusted: 0, spotChecked: 0 };
    } else {
      const size = Math.min(
        trustedAt.length,
        Math.max(
          Math.ceil(trustedAt.length * SPOT_CHECK_SHARE),
          SPOT_CHECK_MIN,
        ),
      );
      const picked = (options.spotCheckPick ?? pickAtRandom)(
        trustedAt.length,
        size,
      );
      let mismatch: V2ManifestEntry | undefined;
      let nextPick = 0;
      let checked = 0;
      const check = async () => {
        while (mismatch === undefined && nextPick < picked.length) {
          options.signal?.throwIfAborted();
          const at = trustedAt[picked[nextPick++]];
          const entry = entries[at];
          const full = join(root, entry.path);
          const kind = entry.moved!.kind;
          const sha = kind === "data_latest" || kind === "data_metadata"
            ? await sha256Hex(await linkOrText(full, classified[at].info))
            : (await sha256Of(full)).sha256;
          checked++;
          if (sha !== entry.sha256) mismatch ??= entry;
        }
      };
      await Promise.all(Array.from({ length: HASH_CONCURRENCY }, check));
      // set by the workers above, which narrowing does not follow
      const found = mismatch as V2ManifestEntry | undefined;
      if (found !== undefined) {
        // a stat that hid a change: none of them can be trusted here
        const reread = await walkV2Datastore(root, {
          ...options,
          previous: undefined,
        });
        return {
          ...reread,
          trust: {
            trusted: 0,
            spotChecked: checked,
            mismatch: found.path,
          },
        };
      }
      trust = { trusted: trustedAt.length, spotChecked: picked.length };
    }
  }

  // a version whose metadata cannot move is excluded whole, raw too
  const result = entries.map((entry) => {
    const refusal = entry.data?.version !== undefined &&
        entry.moved !== undefined
      ? refusedVersions.get(versionKey(entry.data))
      : undefined;
    if (refusal === undefined) return entry;
    const other = refusal.embedded === undefined
      ? undefined
      : { ...entry.data!, ...refusal.embedded };
    const collides = other !== undefined && versions.has(versionKey(other));
    return {
      path: entry.path,
      excluded: {
        reason: refusal.reason,
        detail: collides
          ? `${refusal.detail}; collides with data/${versionKey(other)}`
          : refusal.detail,
      },
      fingerprint: entry.fingerprint,
      data: entry.data,
    };
  });
  // a name holding a version that cannot move cannot say which is latest
  // either: v2 may name or fall back on the very version that is left
  const namesWithLegacy = new Map<string, VersionRefusal["reason"]>();
  for (const e of result) {
    const reason = e.excluded?.reason;
    if (
      (reason === "legacy_metadata" || reason === "metadata_name_mismatch") &&
      e.data !== undefined
    ) {
      namesWithLegacy.set(nameKey(e.data), reason);
    }
  }
  // a latest whose name keeps no version has nothing to name in v3
  const namesWithVersions = new Set(
    result.filter((e) => e.moved?.kind === "data_raw" && e.data !== undefined)
      .map((e) => nameKey(e.data!)),
  );
  for (let at = 0; at < result.length; at++) {
    const entry = result[at];
    if (
      entry.moved?.kind === "data_latest" && entry.data !== undefined &&
      namesWithLegacy.has(nameKey(entry.data))
    ) {
      result[at] = {
        path: entry.path,
        excluded: {
          reason: namesWithLegacy.get(nameKey(entry.data))!,
          detail: "its name holds a version that cannot be moved",
        },
        fingerprint: entry.fingerprint,
        data: entry.data,
      };
      continue;
    }
    if (
      entry.moved?.kind === "data_latest" && entry.data !== undefined &&
      !namesWithVersions.has(nameKey(entry.data))
    ) {
      result[at] = {
        path: entry.path,
        excluded: {
          reason: "incomplete_version",
          detail: "its name keeps no version the migration moves",
        },
        fingerprint: entry.fingerprint,
        data: entry.data,
      };
    }
  }
  return {
    manifest: V2Manifest.fromEntries(excludeOrphanRunSnapshots(result)),
    takenAtMs,
    filesRead,
    bytesRead,
    followedLinks: links.sort((a, b) => a.path < b.path ? -1 : 1),
    ...(trust !== undefined ? { trust } : {}),
  };
}

/** a share of the trusted files, re-read to check their stats told the truth */
const SPOT_CHECK_SHARE = 0.01;
const SPOT_CHECK_MIN = 1_000;

function pickAtRandom(count: number, size: number): number[] {
  const order = Array.from({ length: count }, (_, i) => i);
  for (let i = count - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order.slice(0, size);
}

/** network and FUSE filesystems cache attributes, so a stat there proves nothing */
const UNTRUSTED_FILESYSTEMS =
  /fuse|^(nfs|cifs|smb|afpfs|webdav|davfs|9p|ceph|glusterfs|lustre|sshfs|virtiofs|vboxsf|prl_fs|vmhgfs|fakeowner)/i;

async function untrustedFilesystem(
  root: string,
  typeOf: (path: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  let type: string | undefined;
  try {
    type = await typeOf(root);
  } catch {
    type = undefined;
  }
  if (type === undefined) {
    return "the datastore's filesystem type could not be read, so every file is re-read";
  }
  return UNTRUSTED_FILESYSTEMS.test(type)
    ? `the datastore is on a ${type} filesystem, whose file times can be cached, so every file is re-read`
    : undefined;
}

// the compiled binary's granular flags refuse any /proc read; a spawned
// process may still read it
export async function filesystemTypeOf(
  path: string,
): Promise<string | undefined> {
  const real = await Deno.realPath(path);
  const linux = Deno.build.os === "linux";
  if (!linux && Deno.build.os !== "darwin") return undefined;
  const { success, stdout } = await new Deno.Command(
    linux ? "/bin/cat" : "/sbin/mount",
    {
      args: linux ? ["/proc/self/mountinfo"] : [],
      stdout: "piped",
      stderr: "null",
      signal: AbortSignal.timeout(10_000),
    },
  ).output();
  if (!success) return undefined;
  const text = new TextDecoder().decode(stdout);
  return mountTypeAt(
    real,
    linux ? mountsFromMountinfo(text) : mountsFromMountTable(text),
  );
}

export interface MountEntry {
  readonly point: string;
  readonly type: string;
}

/** Linux's mountinfo: the fifth field is the mount point, the type follows " - " */
export function mountsFromMountinfo(text: string): MountEntry[] {
  return text.split("\n").flatMap((line) => {
    const [left, right] = line.split(" - ");
    const point = left?.split(" ")[4];
    const type = right?.split(" ")[0];
    return point && type
      ? [{
        point: point.replace(
          /\\([0-7]{3})/g,
          (_, octal) => String.fromCharCode(parseInt(octal, 8)),
        ),
        type,
      }]
      : [];
  });
}

/** macOS's mount output: "<device> on <point> (<type>, <options>)" */
export function mountsFromMountTable(text: string): MountEntry[] {
  return text.split("\n").flatMap((line) => {
    const match = / on (.+) \(([^,)]+)/.exec(line);
    return match ? [{ point: match[1], type: match[2] }] : [];
  });
}

/** the type of the deepest mount holding a path */
export function mountTypeAt(
  real: string,
  mounts: readonly MountEntry[],
): string | undefined {
  let best: MountEntry | undefined;
  for (const mount of mounts) {
    const prefix = mount.point.endsWith("/") ? mount.point : mount.point + "/";
    if (
      (real === mount.point || real.startsWith(prefix)) &&
      (best === undefined || mount.point.length > best.point.length)
    ) {
      best = mount;
    }
  }
  return best?.type;
}
