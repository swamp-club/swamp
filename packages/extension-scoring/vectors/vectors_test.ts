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

import { assertEquals } from "@std/assert";
import archive from "./archive_layout.json" with { type: "json" };
import secretDocs from "./secret_docs.json" with { type: "json" };
import dataQueries from "./data_queries.json" with { type: "json" };
import spdx from "./spdx.json" with { type: "json" };
import documentation from "./documentation.json" with { type: "json" };
import { measureDocumentation } from "../documentation/mod.ts";
import * as posix from "@std/path/posix";
import {
  DOC_FILE_DIRS,
  docFileLookup,
  EntrypointEscapesRootError,
  entrypointPaths,
  findManifestRoot,
  LICENSE_FILENAMES,
  presentInOrder,
  README_FILENAMES,
} from "../archive/layout.ts";
import {
  type ArchiveFile,
  detectSecretDocs,
  markdownImports,
  type SecretDocsAcceptance,
  secretDocsAcceptanceMatcher,
  type SecretDocsForm,
  secretDocsTargets,
} from "../secret_docs/mod.ts";
import {
  type DataQueryAcceptance,
  dataQueryAcceptanceMatcher,
  dataQueryTargets,
  detectUnscopedDataQueries,
} from "../data_queries/mod.ts";
import { isValidManifestLicense } from "../licensing/mod.ts";
import { licenseAllowed } from "../dependency_audit/mod.ts";

for (const v of archive.entrypoints) {
  Deno.test(`archive vectors: entrypoints, ${v.name}`, () => {
    let actual: unknown;
    try {
      actual = entrypointPaths(v.manifest as Record<string, unknown>);
    } catch (error) {
      if (!(error instanceof EntrypointEscapesRootError)) throw error;
      actual = { escapes: error.entry };
    }
    assertEquals(actual, v.expect);
  });
}

for (const v of archive.docFiles) {
  Deno.test(`archive vectors: doc files, ${v.name}`, () => {
    assertEquals(
      presentInOrder(
        v.kind === "readme" ? README_FILENAMES : LICENSE_FILENAMES,
        v.listing,
      ),
      v.expect,
    );
  });
}

for (const v of archive.docFileLookup) {
  Deno.test(`archive vectors: doc file lookup, ${v.name}`, () => {
    const accepted = v.kind === "readme" ? README_FILENAMES : LICENSE_FILENAMES;
    const lookup = docFileLookup(v.manifest, accepted);
    assertEquals(
      lookup.slice(0, DOC_FILE_DIRS.length),
      DOC_FILE_DIRS.map((dir) => ({ dir, names: accepted })),
    );
    assertEquals(lookup.slice(DOC_FILE_DIRS.length), v.expectNested);
  });
}

for (const v of archive.docFileArchives) {
  Deno.test(`archive vectors: doc file archive, ${v.name}`, () => {
    const listing = (dir: string) =>
      v.files
        .filter((f) => posix.dirname(f) === (dir === "" ? "." : dir))
        .map((f) => posix.basename(f));
    const found = (accepted: readonly string[]) =>
      docFileLookup({ additionalFiles: v.additionalFiles }, accepted)
        .flatMap(({ dir, names }) =>
          presentInOrder(names, listing(dir)).map((name) =>
            dir === "" ? name : `${dir}/${name}`
          )
        );
    assertEquals(found(README_FILENAMES)[0] ?? null, v.expect.readme);
    assertEquals(
      found(LICENSE_FILENAMES).some((path) =>
        !(v.empty as string[]).includes(path)
      ),
      v.expect.licenseFile,
    );
  });
}

for (const v of archive.manifestRoots) {
  Deno.test(`archive vectors: manifest root, ${v.name}`, async () => {
    const dirs = new Set<string>();
    for (const file of v.files) {
      const parts = file.split("/");
      for (let i = 1; i < parts.length; i++) {
        dirs.add(parts.slice(0, i).join("/"));
      }
    }
    const root = await findManifestRoot({
      hasManifest: (dir) =>
        Promise.resolve(
          v.files.includes(
            dir === "" ? "manifest.yaml" : `${dir}/manifest.yaml`,
          ),
        ),
      subdirectories: (dir) =>
        Promise.resolve(
          [...dirs]
            .filter((d) => {
              const rest = dir === "" ? d : d.slice(dir.length + 1);
              return (dir === "" || d.startsWith(`${dir}/`)) &&
                !rest.includes("/");
            })
            .map((d) => d.split("/").pop()!),
        ),
    });
    assertEquals(root, v.expect);
  });
}

for (const v of documentation.cases) {
  Deno.test(`documentation vectors: ${v.name}`, async () => {
    const files = v.files as Record<string, string>;
    const actual = await measureDocumentation(
      v.entrypoints,
      (path) =>
        Promise.resolve(Object.hasOwn(files, path) ? files[path] : null),
    );
    assertEquals(
      actual.failure === null
        ? actual
        : { failure: actual.failure.split(":")[0] },
      v.expect,
    );
  });
}

for (const v of secretDocs.detection) {
  Deno.test(`secret-docs vectors: detects ${v.name}`, () => {
    const schemas = "schemas" in v && v.schemas
      ? {
        declared: new Set(v.schemas.declared),
        sensitive: new Set(v.schemas.sensitive),
      }
      : undefined;
    assertEquals(
      detectSecretDocs(v.text, v.form as SecretDocsForm, schemas).map((f) =>
        f.line
      ),
      v.expectLines,
    );
  });
}

for (const v of secretDocs.selection) {
  Deno.test(`secret-docs vectors: selects ${v.name}`, () => {
    assertEquals(
      secretDocsTargets(
        v.files as ArchiveFile[],
        v.manifest,
        new Set(v.importedMarkdown),
      ),
      v.expect,
    );
  });
}

for (const v of secretDocs.markdownImports) {
  Deno.test(`secret-docs vectors: markdown imports, ${v.name}`, () => {
    assertEquals(markdownImports(v.path, v.source), v.expect);
  });
}

for (const v of secretDocs.acceptance) {
  Deno.test(`secret-docs vectors: acceptance, ${v.name}`, () => {
    const accepted = secretDocsAcceptanceMatcher(
      v.acceptances as SecretDocsAcceptance[],
    );
    assertEquals(
      (v.findings as { file?: string; line: number }[]).map((f) =>
        accepted({ ...f, message: "" })
      ),
      v.expectAccepted,
    );
  });
}

for (const v of dataQueries.detection) {
  Deno.test(`data-queries vectors: detects ${v.name}`, () => {
    assertEquals(
      detectUnscopedDataQueries(v.path, v.source).map((f) => f.line),
      v.expectLines,
    );
  });
}

for (const v of dataQueries.selection) {
  Deno.test(`data-queries vectors: selects ${v.name}`, () => {
    assertEquals(dataQueryTargets(v.files as ArchiveFile[]), v.expect);
  });
}

for (const v of dataQueries.acceptance) {
  Deno.test(`data-queries vectors: acceptance, ${v.name}`, () => {
    const accepted = dataQueryAcceptanceMatcher(
      v.acceptances as DataQueryAcceptance[],
    );
    assertEquals(
      v.findings.map((f) => accepted({ ...f, message: "" })),
      v.expectAccepted,
    );
  });
}

for (const v of spdx.manifest) {
  Deno.test(`spdx vectors: manifest license ${JSON.stringify(v.license)}`, () => {
    assertEquals(isValidManifestLicense(v.license), v.valid);
  });
}

for (const v of spdx.dependency) {
  Deno.test(`spdx vectors: dependency license ${JSON.stringify(v.license)}`, () => {
    assertEquals(licenseAllowed(v.license), v.allowed);
  });
}
