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

import { isAbsolute, join, relative, SEPARATOR } from "@std/path";
import type { DeclaredExtensionAssets } from "../domain/models/model.ts";
import type { WithheldAsset } from "../domain/remote/protocol.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import { type BundleRegistry, hashAssetBytes } from "./bundle_registry.ts";

const logger = getSwampLogger(["serve", "dispatch"]);

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

type AssetRefusal = WithheldAsset["reason"];

/**
 * the containment check runs on real paths, so a declared file reached through
 * a symlinked directory is refused like a symlinked file
 */
async function readShippableAsset(
  filesRoot: string,
  realRoot: string | undefined,
  relPath: string,
): Promise<Uint8Array | AssetRefusal> {
  const path = join(filesRoot, relPath);
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(path);
  } catch {
    return "missing";
  }
  if (info.isSymlink) return "a symlink";
  if (!info.isFile) return "not a regular file";
  let real: string;
  try {
    real = await Deno.realPath(path);
  } catch {
    return "missing";
  }
  if (realRoot === undefined || !isWithin(realRoot, real)) {
    return "outside the extension directory";
  }
  try {
    return await Deno.readFile(real);
  } catch {
    return "missing";
  }
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel.length > 0 && !isAbsolute(rel) && rel !== ".." &&
    !rel.startsWith(`..${SEPARATOR}`);
}

/** an extension type's code and files, as its registration can produce them */
export interface PublishableBundle {
  /** how a log line names it */
  readonly type: string;
  readonly bundleSource: () => Promise<string>;
  readonly filesRoot?: string;
  readonly readDeclaredAssets?: () => Promise<DeclaredExtensionAssets>;
}

/**
 * the declared list and assets are read at each call so a change ships under a
 * new fingerprint; recorded hashes let the data plane refuse bytes changed since
 */
export async function publishBundle(
  registry: BundleRegistry,
  source: PublishableBundle,
): Promise<string> {
  const js = await source.bundleSource();
  const filesRoot = source.filesRoot;
  const declared = await source.readDeclaredAssets?.();
  const additionalFiles = declared?.additionalFiles;
  const binaries = declared?.binaries;
  if (
    !filesRoot || (!additionalFiles?.length && !binaries?.length)
  ) {
    const fingerprint = await sha256Hex(js);
    registry.register(fingerprint, {
      js,
      filesRoot,
      additionalFiles,
      binaries,
    });
    return fingerprint;
  }
  const binarySet = new Set(binaries);
  const realRoot = await Deno.realPath(filesRoot).catch(() => undefined);
  const assetHashes = new Map<string, string>();
  const refused: WithheldAsset[] = [];
  // additionalFiles keep the relPath:hash part so a bundle without binaries
  // keeps its fingerprint; bin: makes moving a file between fields a new one
  const parts: string[] = [js];
  const declaredPaths = new Set([...additionalFiles ?? [], ...binarySet]);
  for (const relPath of [...declaredPaths].sort()) {
    const isBinary = binarySet.has(relPath);
    const part = isBinary ? `bin:${relPath}` : relPath;
    const asset = await readShippableAsset(filesRoot, realRoot, relPath);
    if (typeof asset === "string") {
      parts.push(`${part}:missing`);
      refused.push({
        relPath,
        field: isBinary ? "binaries" : "additionalFiles",
        reason: asset,
      });
      continue;
    }
    const hash = await hashAssetBytes(asset);
    assetHashes.set(relPath, hash);
    parts.push(`${part}:${hash}`);
  }
  const fingerprint = await sha256Hex(parts.join("\0"));
  if (registry.get(fingerprint) === null) {
    for (const { relPath, field, reason } of refused) {
      logger.warn(
        "Asset {relPath} declared in {field} of {type} is {reason}; " +
          "it is not shipped to workers",
        { relPath, field, reason, type: source.type },
      );
    }
  }
  registry.register(fingerprint, {
    js,
    filesRoot,
    additionalFiles,
    binaries,
    assetHashes,
    withheld: refused,
  });
  return fingerprint;
}
