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

import { dirname, normalize, resolve } from "@std/path";
import {
  parseExtensionModule,
  type SyntaxNode,
} from "@swamp-club/extension-scoring/source";
import type {
  ListingSources,
  SourceFile,
} from "./extension_content_extractor.ts";

const MAX_IMPORT_HOPS = 8;

const RELATIVE = /^\.{1,2}\//;
const MIGHT_BIND = /\bfrom\s*["']\.{1,2}\/|\bexport\s*\{/;

/** a name another file declares, or, without a specifier, this one under another name */
interface Binding {
  name: string;
  specifier?: string;
}

interface Bindings {
  imports: Map<string, Binding>;
  exports: Map<string, Binding>;
}

/**
 * The archive's code files, for reading a listing across them. Only named
 * relative imports and re-exports of a file given here are followed.
 */
export class ListingModules implements ListingSources {
  readonly #texts = new Map<string, string>();
  readonly #files = new Map<string, SourceFile>();
  readonly #bindings = new Map<string, Bindings>();

  constructor(texts: ReadonlyMap<string, string>) {
    for (const [path, text] of texts) this.#texts.set(normalize(path), text);
  }

  file(path: string, content: string): SourceFile {
    const key = normalize(path);
    const known = this.#files.get(key);
    if (known?.content === content) return known;
    const file: SourceFile = {
      path: key,
      content,
      locate: (name) => this.#locate(file, name),
    };
    this.#files.set(key, file);
    return file;
  }

  #locate(
    from: SourceFile,
    name: string,
  ): { source: SourceFile; name: string } | null {
    let source = from;
    let binding = this.#bindingsOf(from).imports.get(name);
    if (binding === undefined) return null;
    for (let hop = 0; hop < MAX_IMPORT_HOPS; hop++) {
      if (binding.specifier !== undefined) {
        if (!RELATIVE.test(binding.specifier)) return null;
        const path = resolve(dirname(source.path), binding.specifier);
        const text = this.#texts.get(path);
        if (text === undefined) return null;
        source = this.file(path, text);
        const exported = this.#bindingsOf(source).exports.get(binding.name);
        if (exported !== undefined) {
          binding = exported;
          continue;
        }
      }
      const imported = this.#bindingsOf(source).imports.get(binding.name);
      if (imported === undefined) return { source, name: binding.name };
      binding = imported;
    }
    return null;
  }

  #bindingsOf(file: SourceFile): Bindings {
    const known = this.#bindings.get(file.path);
    if (known !== undefined) return known;
    const bindings = readBindings(file);
    this.#bindings.set(file.path, bindings);
    return bindings;
  }
}

function readBindings({ path, content }: SourceFile): Bindings {
  const bindings: Bindings = { imports: new Map(), exports: new Map() };
  if (!MIGHT_BIND.test(content)) return bindings;
  const parsed = parseExtensionModule(content, { path });
  if (!parsed.ok) return bindings;
  for (const node of parsed.program.body as SyntaxNode[]) {
    const isImport = node.type === "ImportDeclaration";
    if (!isImport && node.type !== "ExportNamedDeclaration") continue;
    if (node.importKind === "type" || node.exportKind === "type") continue;
    const specifier = (node.source as { value: string } | null | undefined)
      ?.value;
    for (const item of (node.specifiers ?? []) as SyntaxNode[]) {
      if (isImport && item.type === "ImportSpecifier") {
        bindings.imports.set(nameOf(item.local), {
          name: nameOf(item.imported),
          specifier,
        });
      } else if (item.type === "ExportSpecifier") {
        bindings.exports.set(nameOf(item.exported), {
          name: nameOf(item.local),
          ...(specifier === undefined ? {} : { specifier }),
        });
      }
    }
  }
  return bindings;
}

/** an identifier, or the string in import { "a b" as c } */
function nameOf(node: unknown): string {
  const { name, value } = node as { name?: string; value?: string };
  return name ?? value ?? "";
}
