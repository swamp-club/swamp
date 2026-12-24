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
  constants,
  type Module,
  SourceTextModule,
  SyntheticModule,
} from "node:vm";
import { dirname, fromFileUrl } from "@std/path";
import { processRuntimeSlot } from "../../infrastructure/runtime/process_runtime.ts";
import { recordLoadedBundle } from "./loaded_bundles.ts";

export type BundleModule = Record<string, unknown>;

interface CurrentVersion {
  readonly url: string;
  readonly module: Promise<BundleModule>;
}

const state = processRuntimeSlot(() => ({
  releasing: false,
  /** by bundle file: the version last loaded, the only one held here */
  current: new Map<string, CurrentVersion>(),
  /** by URL: every version something may still hold */
  alive: new Map<string, WeakRef<BundleModule>>(),
  /** by URL: loads not finished, whichever version is current by now */
  pending: new Map<string, Promise<BundleModule>>(),
}));

/**
 * for a process that outlives its extensions' versions: from here on a bundle
 * version is freed once nothing uses it, where import() keeps every one
 */
export function releaseReplacedBundles(): void {
  state().releasing = true;
}

/** takes a bundleImportUrl result; one URL is one module, as with import() */
export async function loadBundleModule(url: string): Promise<BundleModule> {
  if (!state().releasing || !url.startsWith("file:")) {
    const module = await import(url);
    recordLoadedBundle(url, module);
    return module;
  }
  const { current, alive, pending } = state();
  const [file] = url.split("?", 1);
  const held = current.get(file);
  if (held?.url === url) return await held.module;

  const kept = alive.get(url)?.deref();
  const module = kept
    ? Promise.resolve(kept)
    : pending.get(url) ?? evaluateBundle(file, url);
  const version = { url, module };
  current.set(file, version);
  pending.set(url, module);
  try {
    const loaded = await module;
    recordLoadedBundle(url, loaded);
    for (const [old, ref] of alive) {
      if (ref.deref() === undefined) alive.delete(old);
    }
    alive.set(url, new WeakRef(loaded));
    return loaded;
  } catch (error) {
    if (current.get(file) === version) current.delete(file);
    throw error;
  } finally {
    if (pending.get(url) === module) pending.delete(url);
  }
}

async function evaluateBundle(
  file: string,
  url: string,
): Promise<BundleModule> {
  const path = fromFileUrl(file);
  const module = new SourceTextModule(await Deno.readTextFile(path), {
    identifier: url,
    initializeImportMeta: (meta) => {
      Object.assign(meta, {
        url,
        filename: path,
        dirname: dirname(path),
        main: false,
        resolve: (specifier: string) => resolveFrom(url, specifier),
      });
    },
    // a function here would keep every module that has it in memory for good
    importModuleDynamically: constants
      .USE_MAIN_CONTEXT_DEFAULT_LOADER as unknown as undefined,
  });
  await module.link((specifier) => importExternal(url, specifier));
  await module.evaluate();
  return module.namespace as BundleModule;
}

function isRelative(specifier: string): boolean {
  return /^\.{0,2}\//.test(specifier);
}

function resolveFrom(url: string, specifier: string): string {
  if (isRelative(specifier)) return new URL(specifier, url).href;
  if (URL.canParse(specifier)) return new URL(specifier).href;
  throw new TypeError(
    `Import "${specifier}" is neither a URL nor a path starting with /, ./ or ../`,
  );
}

/** bundles inline what they import, so this is node: and what they left external */
async function importExternal(url: string, specifier: string): Promise<Module> {
  const external: BundleModule = await import(
    isRelative(specifier) ? resolveFrom(url, specifier) : specifier
  );
  const names = Object.keys(external);
  return new SyntheticModule(names, function () {
    for (const name of names) this.setExport(name, external[name]);
  });
}
