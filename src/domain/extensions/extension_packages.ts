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
  type DependencyAuditRecordV2,
  type DependencyRegistry,
  isPlainSemver,
  jsrNameValid,
  npmNameValid,
} from "@swamp-club/extension-scoring/dependency-audit";
import { BundleModuleMap, dependencyLabel } from "./bundle_module_map.ts";

export interface ExtensionPackage {
  readonly registry: DependencyRegistry;
  readonly name: string;
  readonly version: string;
}

export interface InventoryPackage extends ExtensionPackage {
  /** the extension's own source imports it */
  readonly direct: boolean;
  /** a lockfile fixed it; known only from a kept dependency-audit record */
  readonly locked?: boolean;
}

export type InventoryCompleteness =
  | "complete"
  | "bundle-missing"
  | "bundle-unreadable"
  | "no-module-comments";

export interface InventoryApp {
  readonly name: string;
  readonly packages: readonly ExtensionPackage[];
  readonly problems: readonly string[];
}

export interface ExtensionPackageInventory {
  readonly packages: readonly InventoryPackage[];
  /** code from URLs or git, by origin */
  readonly otherCode: readonly string[];
  readonly apps: readonly InventoryApp[];
  readonly completeness: InventoryCompleteness;
  /** module comments that named a dependency this could not read as one */
  readonly unrecognised: number;
}

export interface BundlePackages {
  readonly packages: readonly ExtensionPackage[];
  readonly otherCode: readonly string[];
  readonly moduleComments: number;
  readonly unrecognised: number;
}

const URL_LABEL = /^https?:\/\//i;
const JSR_LABEL = /^https:\/\/jsr\.io\/(@[^/]+\/[^/]+)\/([^/]+)\//i;

function validPackage(
  registry: DependencyRegistry,
  name: string,
  version: string,
): ExtensionPackage | null {
  const nameOk = registry === "npm" ? npmNameValid(name) : jsrNameValid(name);
  return nameOk && isPlainSemver(version) ? { registry, name, version } : null;
}

/** `name/version/...` or `@scope/name/version/...`, as the npm cache lays it out */
function npmRegistryPath(rest: string): ExtensionPackage | null {
  const parts = rest.split("/");
  const scoped = parts[0].startsWith("@");
  const name = scoped ? `${parts[0]}/${parts[1] ?? ""}` : parts[0];
  const version = parts[scoped ? 2 : 1];
  return version === undefined ? null : validPackage("npm", name, version);
}

/** `.deno/<name>@<version>/node_modules/...`, Deno's node_modules layout, `+` for the scope's slash */
function npmDenoNodeModulesPath(rest: string): ExtensionPackage | null {
  const dir = rest.slice(".deno/".length).split("/")[0];
  const at = dir.lastIndexOf("@");
  if (at <= 0) return null;
  return validPackage(
    "npm",
    dir.slice(0, at).replace("+", "/"),
    dir.slice(at + 1),
  );
}

type ModuleLabel =
  | { kind: "package"; pkg: ExtensionPackage }
  | { kind: "other"; origin: string }
  | { kind: "unrecognised" };

export function readModuleLabel(label: string): ModuleLabel {
  if (label.startsWith("npm:")) {
    const rest = label.slice("npm:".length);
    const pkg = rest.startsWith(".deno/")
      ? npmDenoNodeModulesPath(rest)
      : npmRegistryPath(rest);
    return pkg ? { kind: "package", pkg } : { kind: "unrecognised" };
  }
  const jsr = JSR_LABEL.exec(label);
  if (jsr) {
    const pkg = validPackage("jsr", jsr[1], jsr[2]);
    return pkg ? { kind: "package", pkg } : { kind: "unrecognised" };
  }
  if (URL_LABEL.test(label)) {
    try {
      const url = new URL(label);
      const dir = url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
      return { kind: "other", origin: `${url.origin}${dir}` };
    } catch {
      return { kind: "unrecognised" };
    }
  }
  return { kind: "unrecognised" };
}

export function packageKey(p: ExtensionPackage): string {
  return `${p.registry}:${p.name}@${p.version}`;
}

function comparePackages(a: ExtensionPackage, b: ExtensionPackage): number {
  const ka = packageKey(a);
  const kb = packageKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/** the packages a built bundle holds, from its module comments; bundle text is the builder's */
export function packagesFromBundle(text: string): BundlePackages {
  const map = BundleModuleMap.fromText(text);
  const packages = new Map<string, ExtensionPackage>();
  const otherCode = new Set<string>();
  let unrecognised = 0;
  for (const path of map.dependencyModulePaths()) {
    const label = readModuleLabel(dependencyLabel(path));
    if (label.kind === "package") {
      packages.set(packageKey(label.pkg), label.pkg);
    } else if (label.kind === "other") otherCode.add(label.origin);
    else unrecognised++;
  }
  return {
    packages: [...packages.values()].sort(comparePackages),
    otherCode: [...otherCode].sort(),
    moduleComments: map.moduleCount,
    unrecognised,
  };
}

export type BundleRead =
  | { readonly state: "read"; readonly text: string }
  | { readonly state: "unreadable" };

/** swamp's own zod, the one package bundles leave out, is never among them */
export interface DirectImport {
  readonly registry: DependencyRegistry;
  readonly name: string;
  readonly version: string | null;
}

export interface InventoryInput {
  readonly bundles: readonly BundleRead[];
  /** the extension has code that should have been bundled */
  readonly expectsBundles: boolean;
  readonly directImports: readonly DirectImport[];
  readonly record: DependencyAuditRecordV2 | null;
  readonly apps: readonly InventoryApp[];
}

const SEVERITY: Record<InventoryCompleteness, number> = {
  "complete": 0,
  "no-module-comments": 1,
  "bundle-unreadable": 2,
  "bundle-missing": 3,
};

function worse(
  a: InventoryCompleteness,
  b: InventoryCompleteness,
): InventoryCompleteness {
  return SEVERITY[b] > SEVERITY[a] ? b : a;
}

/** the result depends only on what is read, never on the order it was read in */
export function buildInventory(
  input: InventoryInput,
): ExtensionPackageInventory {
  let completeness: InventoryCompleteness = input.expectsBundles &&
      input.bundles.length === 0
    ? "bundle-missing"
    : "complete";
  const bundled = new Map<string, ExtensionPackage>();
  const otherCode = new Set<string>();
  let unrecognised = 0;
  for (const bundle of input.bundles) {
    if (bundle.state === "unreadable") {
      completeness = worse(completeness, "bundle-unreadable");
      continue;
    }
    const found = packagesFromBundle(bundle.text);
    if (found.moduleComments === 0) {
      completeness = worse(completeness, "no-module-comments");
    }
    for (const p of found.packages) bundled.set(packageKey(p), p);
    for (const o of found.otherCode) otherCode.add(o);
    unrecognised += found.unrecognised;
  }

  // by name: an import map can name a package with no version in the source
  const directNames = new Set(
    input.directImports.map((imp) => `${imp.registry}:${imp.name}`),
  );

  const locked = new Map<string, boolean>();
  for (const entry of input.record?.dependencies ?? []) {
    const pkg = validPackage(entry.registry, entry.name, entry.version);
    if (pkg) locked.set(packageKey(pkg), entry.locked);
  }
  for (const u of input.record?.unaudited ?? []) {
    if (URL_LABEL.test(u.origin)) otherCode.add(u.origin);
  }

  const packages = [...bundled.values()].map((p): InventoryPackage => {
    const isLocked = locked.get(packageKey(p));
    return {
      registry: p.registry,
      name: p.name,
      version: p.version,
      direct: directNames.has(`${p.registry}:${p.name}`),
      ...(isLocked === undefined ? {} : { locked: isLocked }),
    };
  }).sort(comparePackages);

  return {
    packages,
    otherCode: [...otherCode].sort(),
    apps: [...input.apps].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    ),
    completeness,
    unrecognised,
  };
}
