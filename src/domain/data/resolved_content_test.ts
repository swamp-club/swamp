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

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { InMemoryUnifiedDataRepository } from "../../infrastructure/persistence/in_memory_data_repository.ts";
import { ModelType } from "../models/model_type.ts";
import { ContentRefError, STORED_LOG_MARKER } from "./log_content_ref.ts";
import type { UnifiedDataRepository } from "./repositories.ts";
import { readableOrStored, readableOrStoredSync } from "./resolved_content.ts";
import {
  writePlainLog,
  writeReferencedRun,
} from "./referenced_log_test_helpers.ts";

const SHELL = ModelType.create("command/shell");
const encoder = new TextEncoder();

// past the file stream's 8 KiB reads, with escapes, quotes and astral characters
const STDOUT = Array.from(
  { length: 3000 },
  (_, i) => `line ${i} "q" \\ tab\t é 😀 "stdout": x\n`,
).join("");

interface Host {
  readonly repo: UnifiedDataRepository;
  readonly prefix?: FileSystemUnifiedDataRepository;
}

async function withRepos(
  fn: (name: string, host: Host) => Promise<void>,
): Promise<void> {
  const memory = new InMemoryUnifiedDataRepository(
    new CatalogStore(":memory:"),
  );
  await fn("memory", { repo: memory });
  const dir = await Deno.makeTempDir({ prefix: "swamp-resolved-content-" });
  const catalog = new CatalogStore(join(dir, "_catalog.db"));
  try {
    const fs = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
    await fn("filesystem", { repo: fs, prefix: fs });
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function streamed(
  repo: UnifiedDataRepository,
  modelId: string,
  name: string,
  version?: number,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const chunk of repo.stream(SHELL, modelId, name, version)) {
    parts.push(chunk);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

Deno.test("byte reads: a referenced log reads as the log written before references", async () => {
  await withRepos(async (name, { repo, prefix }) => {
    for (const stderr of ["", "warn: x\n"]) {
      const modelId = crypto.randomUUID();
      const run = await writeReferencedRun(
        repo,
        SHELL,
        modelId,
        STDOUT,
        stderr,
      );
      const label = `${name} stderr=${JSON.stringify(stderr)}`;
      for (const version of [undefined, run.logVersion]) {
        assertEquals(
          await repo.getContent(SHELL, modelId, "log", version),
          run.expected,
          label,
        );
        assertEquals(
          repo.getContentSync(SHELL, modelId, "log", version),
          run.expected,
          label,
        );
        assertEquals(
          await streamed(repo, modelId, "log", version),
          run.expected,
          label,
        );
      }
      assertEquals(
        await repo.getStoredContent(SHELL, modelId, "log"),
        run.stored,
        label,
      );
      assertEquals(
        repo.getStoredContentSync(SHELL, modelId, "log"),
        run.stored,
        label,
      );
      if (prefix) {
        for (const max of [1, 9, 4096, run.expected.length + 10]) {
          assertEquals(
            await prefix.getContentPrefix(
              SHELL,
              modelId,
              "log",
              run.logVersion,
              max,
            ),
            run.expected.subarray(0, max),
            `${label} prefix ${max}`,
          );
        }
      }
    }
  });
});

Deno.test("byte reads: the tag decides, so an untagged log that starts with the marker is served as stored", async () => {
  await withRepos(async (name, { repo, prefix }) => {
    const modelId = crypto.randomUUID();
    const content = encoder.encode(
      `${STORED_LOG_MARKER} printed by a command\n[stderr]\nx`,
    );
    const version = await writePlainLog(repo, SHELL, modelId, content);
    assertEquals(await repo.getContent(SHELL, modelId, "log"), content, name);
    assertEquals(repo.getContentSync(SHELL, modelId, "log"), content, name);
    assertEquals(await streamed(repo, modelId, "log"), content, name);
    if (prefix) {
      assertEquals(
        await prefix.getContentPrefix(SHELL, modelId, "log", version, 5),
        content.subarray(0, 5),
      );
    }
  });
});

Deno.test("byte reads: plain content of any length is unchanged", async () => {
  await withRepos(async (name, { repo, prefix }) => {
    for (const text of ["", "[", "short", STDOUT]) {
      const modelId = crypto.randomUUID();
      const content = encoder.encode(text);
      const version = await writePlainLog(repo, SHELL, modelId, content);
      const label = `${name} ${text.length}`;
      assertEquals(
        await repo.getContent(SHELL, modelId, "log"),
        content,
        label,
      );
      assertEquals(repo.getContentSync(SHELL, modelId, "log"), content, label);
      assertEquals(await streamed(repo, modelId, "log"), content, label);
      if (prefix) {
        assertEquals(
          await prefix.getContentPrefix(SHELL, modelId, "log", version, 3),
          content.subarray(0, 3),
          label,
        );
      }
    }
  });
});

Deno.test("byte reads: a log whose result is gone or names another behavior is refused, never served short", async () => {
  await withRepos(async (name, { repo }) => {
    const cases: Array<
      [string, (ref: import("./log_content_ref.ts").ContentRef) => object]
    > = [
      ["mismatched", () => ({ sha256: "0".repeat(64) })],
      ["missing", () => ({ dataId: crypto.randomUUID() })],
      ["cross-model", () => ({ modelId: crypto.randomUUID() })],
    ];
    for (const [reason, edit] of cases) {
      const modelId = crypto.randomUUID();
      await writeReferencedRun(repo, SHELL, modelId, STDOUT, "", {
        editRef: (ref) => ({ ...ref, ...edit(ref) }),
      });
      const label = `${name} ${reason}`;
      const error = await assertRejects(
        () => repo.getContent(SHELL, modelId, "log"),
        ContentRefError,
      );
      assertEquals(error.reason, reason, label);
      const syncError = assertThrows(
        () => repo.getContentSync(SHELL, modelId, "log"),
        ContentRefError,
      );
      assertEquals(syncError.reason, reason, label);
      await assertRejects(
        () => streamed(repo, modelId, "log"),
        ContentRefError,
      );
    }
  });
});

Deno.test("readableOrStored: a bulk read shows the stored pointer of an orphaned log", async () => {
  await withRepos(async (name, { repo }) => {
    const modelId = crypto.randomUUID();
    const run = await writeReferencedRun(repo, SHELL, modelId, STDOUT, "e", {
      editRef: (ref) => ({ ...ref, sha256: "0".repeat(64) }),
    });
    const at = { type: SHELL, modelId, dataName: "log", version: 1 };
    assertEquals(
      await readableOrStored(
        at,
        () => repo.getContent(SHELL, modelId, "log"),
        () => repo.getStoredContent(SHELL, modelId, "log"),
      ),
      run.stored,
      name,
    );
    assertEquals(
      readableOrStoredSync(
        at,
        () => repo.getContentSync(SHELL, modelId, "log"),
        () => repo.getStoredContentSync(SHELL, modelId, "log"),
      ),
      run.stored,
      name,
    );
  });
});

Deno.test("readableOrStored: errors other than a content reference still fail the read", async () => {
  const at = { type: SHELL, modelId: "m", dataName: "log", version: 1 };
  await assertRejects(
    () =>
      readableOrStored(
        at,
        () => Promise.reject(new Error("disk")),
        () => Promise.resolve(new Uint8Array()),
      ),
    Error,
    "disk",
  );
});
