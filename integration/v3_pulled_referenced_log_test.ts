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

import { assert, assertEquals } from "@std/assert";
import { copy, ensureDir, exists, walk } from "@std/fs";
import { dirname, join, relative, resolve } from "@std/path";
import { Data } from "../src/domain/data/data.ts";
import { SOLO_NAMESPACE } from "../src/domain/data/namespace.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { outputLogStream } from "../src/domain/models/command/shell/shell_model.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  type ContentRef,
  contentRefTags,
  digestStream,
  formatStoredLog,
  resolveLogSync,
} from "../src/domain/data/log_content_ref.ts";
import { ensureReferencedResultLocal } from "../src/domain/data/readable_path.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { FileSystemResolvedCopyStore } from "../src/infrastructure/persistence/resolved_copy_store.ts";
import { v3OwedFileHook } from "../src/infrastructure/datastore_v3/lazy_hydration.ts";
import { fakeLazyHydration } from "../src/infrastructure/datastore_v3/lazy_hydration_test_helpers.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";

await initializeLogging({});

const type = ModelType.create("repro/pulled-shell");
const encoder = new TextEncoder();

// past the file stream's 8 KiB reads, with escapes and astral characters
const STDOUT = Array.from(
  { length: 800 },
  (_, i) => `row ${i} "q" \\ é 😀\n`,
).join("");
const STDERR = "warn: slow\n";

function owned(
  name: string,
  contentType: string,
  tags: Record<string, string>,
) {
  return Data.create({
    name,
    contentType,
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { modelName: "sh", specName: name, ...tags },
    ownerDefinition: { ownerType: "model-method", ownerRef: "run" },
  });
}

interface Written {
  readonly modelId: string;
  readonly ref: ContentRef;
  readonly stored: Uint8Array;
  readonly expected: Uint8Array;
  readonly logVersion: number;
  readonly resultVersion: number;
}

/** a shell result and a log referencing its stdout, as member A's writer stores them */
async function writeOnA(
  repo: FileSystemUnifiedDataRepository,
): Promise<Written> {
  const modelId = crypto.randomUUID();
  const { version: resultVersion } = await repo.save(
    type,
    modelId,
    owned("result", "application/json", { type: "resource" }),
    encoder.encode(JSON.stringify({
      exitCode: 0,
      command: `printf '"stdout": "decoy"'`,
      stdout: STDOUT,
      stderr: STDERR,
    })),
  );
  const result = (await repo.findByName(type, modelId, "result"))!;
  const logical = await digestStream(outputLogStream(STDOUT, STDERR));
  const ref: ContentRef = {
    kind: CONTENT_REF_KIND_SHELL_STDOUT,
    modelType: type.normalized,
    modelId,
    dataId: result.id,
    name: "result",
    version: resultVersion,
    sha256: result.checksum!,
    logicalSize: logical.size,
    logicalSha256: logical.sha256,
  };
  const stored = formatStoredLog(ref, STDERR, "sh");
  const { version: logVersion } = await repo.save(
    type,
    modelId,
    owned("log", "text/plain", { type: "file", ...contentRefTags(ref) }),
    stored,
  );
  return {
    modelId,
    ref,
    stored,
    expected: await new Response(outputLogStream(STDOUT, STDERR)).bytes(),
    logVersion,
    resultVersion,
  };
}

interface Members {
  readonly root: string;
  readonly a: FileSystemUnifiedDataRepository;
  /** member B after a lazy pull: metadata local, every raw file owed */
  readonly pullToB: () => Promise<{
    b: FileSystemUnifiedDataRepository;
    bRepoDir: string;
    hydrated: string[];
  }>;
}

async function withMembers(fn: (m: Members) => Promise<void>): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "swamp-v3-pulled-log-" });
  const catalogs: CatalogStore[] = [];
  const catalog = (name: string) => {
    const store = new CatalogStore(join(root, `${name}-catalog.db`));
    catalogs.push(store);
    return store;
  };
  try {
    const aRepoDir = join(root, "a");
    await ensureDir(join(aRepoDir, ".swamp", "data"));
    const a = new FileSystemUnifiedDataRepository(
      aRepoDir,
      undefined,
      catalog("a"),
    );
    const aData = join(aRepoDir, ".swamp", "data");
    let pulls = 0;
    await fn({
      root,
      a,
      pullToB: async () => {
        const bRepoDir = join(root, `b${++pulls}`);
        const bData = join(bRepoDir, ".swamp", "data");
        await ensureDir(bData);
        const owedPaths = new Set<string>();
        for await (const entry of walk(aData, { includeDirs: false })) {
          const rel = relative(aData, entry.path);
          if (entry.name.startsWith("_catalog.db")) continue;
          if (entry.name === "raw") {
            owedPaths.add(join(bData, rel));
            continue;
          }
          await ensureDir(dirname(join(bData, rel)));
          await copy(entry.path, join(bData, rel));
        }
        const hydrated: string[] = [];
        const lazy = fakeLazyHydration({
          owedPaths,
          onHydrate: async (absPath) => {
            await ensureDir(dirname(absPath));
            await copy(join(aData, relative(bData, absPath)), absPath);
            hydrated.push(relative(bData, absPath));
          },
        });
        const b = new FileSystemUnifiedDataRepository(
          bRepoDir,
          undefined,
          catalog(`b${pulls}`),
          undefined,
          v3OwedFileHook(lazy),
          SOLO_NAMESPACE,
        );
        b.useResolvedCopyStore(
          new FileSystemResolvedCopyStore(join(root, `copies-b${pulls}`)),
        );
        return { b, bRepoDir, hydrated };
      },
    });
  } finally {
    for (const store of catalogs) store.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(root, { recursive: true });
    }
  }
}

function under(path: string, dir: string): boolean {
  const rel = relative(resolve(dir), resolve(path));
  return !rel.startsWith("..") && rel !== resolve(path);
}

Deno.test("v3 pulled referenced log: the first path access on another member materialises the full log outside the repository", async () => {
  await withMembers(async ({ a, pullToB }) => {
    const written = await writeOnA(a);
    const { b, bRepoDir, hydrated } = await pullToB();
    const storedPath = b.getContentPath(
      type,
      written.modelId,
      "log",
      written.logVersion,
    );
    const resultPath = b.getContentPath(
      type,
      written.modelId,
      "result",
      written.resultVersion,
    );
    assertEquals(await exists(storedPath), false);
    assertEquals(await exists(resultPath), false);

    const readable = await b.readablePath(
      type,
      written.modelId,
      "log",
      written.logVersion,
    );

    assertEquals(await Deno.readFile(readable), written.expected);
    assert(!under(readable, join(bRepoDir, ".swamp")), readable);
    assertEquals(
      b.getContentPath(type, written.modelId, "log", written.logVersion),
      storedPath,
    );
    assertEquals(await Deno.readFile(storedPath), written.stored);
    assertEquals(hydrated.length, 2);

    // a second access reuses the copy rather than resolving again
    assertEquals(
      await b.readablePath(type, written.modelId, "log", written.logVersion),
      readable,
    );
    assertEquals(hydrated.length, 2);
  });
});

Deno.test("v3 pulled referenced log: making the referenced result local lets a synchronous read resolve it", async () => {
  await withMembers(async ({ a, pullToB }) => {
    const written = await writeOnA(a);
    const { b } = await pullToB();
    const log = (await b.findByName(
      type,
      written.modelId,
      "log",
      written.logVersion,
    ))!;

    await ensureReferencedResultLocal(b, type, written.modelId, {
      name: "log",
      version: written.logVersion,
      tags: log.tags,
    });

    assertEquals(
      await exists(
        b.getContentPath(
          type,
          written.modelId,
          "result",
          written.resultVersion,
        ),
      ),
      true,
    );
    const stored = b.getStoredContentSync(
      type,
      written.modelId,
      "log",
      written.logVersion,
    )!;
    assertEquals(stored, written.stored);
    assertEquals(
      resolveLogSync(
        { type, modelId: written.modelId, tags: log.tags, stored },
        b,
      ),
      written.expected,
    );
  });
});
