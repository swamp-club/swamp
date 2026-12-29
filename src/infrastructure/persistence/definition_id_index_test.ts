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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { ensureDir } from "@std/fs";
import { dirname, join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import type { DefinitionId } from "../../domain/definitions/definition.ts";
import {
  type DefinitionFileSource,
  DefinitionIdIndex,
  type DefinitionIdIndexOptions,
} from "./definition_id_index.ts";
import { YamlDefinitionRepository } from "./yaml_definition_repository.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import {
  fingerprintOf,
  type RecordFingerprint,
  statRecord,
} from "./workflow_run_index.ts";
import {
  diagnosticPhases,
  findSpan,
  isChildOf,
  withCapturedSpans,
  withObservedSpans,
} from "../tracing/span_test_helpers.ts";
import { withDiagnosticArea } from "../../domain/diagnostics/diagnostic_phase.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

// the clock runs a minute ahead, so every stat a test sets is settled
function fixture(dir: string, options: DefinitionIdIndexOptions = {}) {
  const primary = join(dir, "models");
  const auto = join(dir, ".swamp", "auto-definitions");
  const repo = new YamlDefinitionRepository(dir, undefined, primary, auto);
  const counter = {
    reads: 0,
    paths: [] as string[],
    failOn: undefined as string | undefined,
    hold: undefined as Promise<void> | undefined,
  };
  const source: DefinitionFileSource = {
    definitionRoots: () => repo.definitionRoots(),
    readDefinitionFile: (path, segments, isSymlink) => {
      counter.reads++;
      counter.paths.push(path);
      if (path === counter.failOn) {
        return Promise.reject(new Error(`failed to read ${path}`));
      }
      if (counter.hold) {
        return counter.hold.then(() =>
          repo.readDefinitionFile(path, segments, isSymlink)
        );
      }
      return repo.readDefinitionFile(path, segments, isSymlink);
    },
  };
  const index = new DefinitionIdIndex(source, {
    now: () => Date.now() + 60_000,
    ...options,
  });
  return { primary, auto, repo, counter, index };
}

let clock = Date.UTC(2020, 0, 1);

async function bump(path: string): Promise<void> {
  clock += 1_000;
  await Deno.utime(path, new Date(clock), new Date(clock));
}

function yamlOf(id: string, name: string, tags: Record<string, string> = {}) {
  const tagLines = Object.entries(tags).map(([k, v]) => `  ${k}: ${v}\n`);
  return `id: ${id}\nname: ${name}\nversion: 1\n` +
    (tagLines.length > 0 ? `tags:\n${tagLines.join("")}` : "");
}

async function writeDefinition(
  path: string,
  id: string,
  name: string,
  tags: Record<string, string> = {},
): Promise<void> {
  await ensureDir(dirname(path));
  await Deno.writeTextFile(path, yamlOf(id, name, tags));
  await bump(path);
  await bump(dirname(path));
}

async function owners(index: DefinitionIdIndex, id: string) {
  const view = await index.begin();
  return (await view.findAllById(id as DefinitionId)).map((found) => ({
    name: found.definition.name,
    type: found.type.normalized,
    tags: found.definition.tags,
  }));
}

Deno.test("DefinitionIdIndex: finds every definition declaring an id, definitions first, as a scan does", async () => {
  await withTempDir(async (dir) => {
    const { primary, auto, repo, index } = fixture(dir);
    const id = crypto.randomUUID();
    await writeDefinition(join(auto, "test", "a", "copy.yaml"), id, "copy");
    await writeDefinition(
      join(primary, "test", "b", "original.yaml"),
      id,
      "original",
    );
    await writeDefinition(join(primary, "test", "a", "copy.yaml"), id, "copy");
    await writeDefinition(
      join(primary, "test", "a", "other.yaml"),
      crypto.randomUUID(),
      "other",
    );

    const scanned = (await repo.findAllIncludingAutoGlobal())
      .filter((found) => found.definition.id === id)
      .map((found) => ({
        name: found.definition.name,
        type: found.type.normalized,
        tags: found.definition.tags,
      }));
    assertEquals(await owners(index, id), scanned);
    assertEquals(scanned.map((o) => o.type), ["test/a", "test/b", "test/a"]);
    assertEquals(await owners(index, crypto.randomUUID()), []);
  });
});

Deno.test("DefinitionIdIndex: reads each file once while nothing changes, however many requests check it", async () => {
  await withTempDir(async (dir) => {
    const { primary, counter, index } = fixture(dir);
    for (let i = 0; i < 5; i++) {
      await writeDefinition(
        join(primary, "test", "a", `d${i}.yaml`),
        crypto.randomUUID(),
        `d${i}`,
      );
    }
    await index.begin();
    assertEquals(counter.reads, 5);
    for (let i = 0; i < 10; i++) await index.begin();
    assertEquals(counter.reads, 5);
  });
});

Deno.test("DefinitionIdIndex: concurrent requests share one listing", async () => {
  await withTempDir(async (dir) => {
    const { primary, counter, index } = fixture(dir);
    const id = crypto.randomUUID();
    for (let i = 0; i < 5; i++) {
      await writeDefinition(
        join(primary, "test", "a", `d${i}.yaml`),
        i === 0 ? id : crypto.randomUUID(),
        `d${i}`,
      );
    }
    const views = await Promise.all(
      Array.from({ length: 10 }, () => index.begin()),
    );
    assertEquals(counter.reads, 5);
    for (const view of views) {
      assertEquals(
        (await view.findAllById(id as DefinitionId)).map((found) =>
          found.definition.name
        ),
        ["d0"],
      );
    }
  });
});

Deno.test("DefinitionIdIndex: sees definitions another writer adds, removes and renames, reading only the new files", async () => {
  await withTempDir(async (dir) => {
    const { primary, auto, counter, index } = fixture(dir);
    const id = crypto.randomUUID();
    const typeDir = join(primary, "test", "a");
    await writeDefinition(
      join(typeDir, "kept.yaml"),
      crypto.randomUUID(),
      "kept",
    );
    assertEquals(await owners(index, id), []);
    const before = counter.reads;

    await writeDefinition(join(typeDir, "added.yaml"), id, "added");
    assertEquals(await owners(index, id), [
      { name: "added", type: "test/a", tags: {} },
    ]);
    assertEquals(counter.reads - before, 1);

    await Deno.rename(join(typeDir, "added.yaml"), join(typeDir, "moved.yaml"));
    await bump(typeDir);
    assertEquals((await owners(index, id)).map((o) => o.name), ["added"]);

    await writeDefinition(join(auto, "test", "c", "auto.yaml"), id, "auto");
    assertEquals((await owners(index, id)).map((o) => o.type), [
      "test/a",
      "test/c",
    ]);

    await Deno.remove(join(typeDir, "moved.yaml"));
    await bump(typeDir);
    await Deno.remove(join(auto, "test"), { recursive: true });
    await bump(auto);
    assertEquals(await owners(index, id), []);
  });
});

Deno.test("DefinitionIdIndex: a definition recreated under the same file name with a new id is found by its new id", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    const path = join(primary, "test", "a", "same.yaml");
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await writeDefinition(path, first, "same");
    assertEquals((await owners(index, first)).length, 1);

    await Deno.remove(path);
    await writeDefinition(path, second, "same");
    assertEquals(await owners(index, first), []);
    assertEquals((await owners(index, second)).length, 1);
  });
});

Deno.test("DefinitionIdIndex: an owner's tags rewritten in place are read at lookup", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    const path = join(primary, "test", "a", "tagged.yaml");
    const id = crypto.randomUUID();
    await writeDefinition(path, id, "tagged", { env: "dev" });
    assertEquals((await owners(index, id))[0].tags, { env: "dev" });

    await Deno.writeTextFile(path, yamlOf(id, "tagged", { env: "prod" }));
    assertEquals((await owners(index, id))[0].tags, { env: "prod" });
  });
});

Deno.test("DefinitionIdIndex: a repeat lookup of an owner whose stat has not moved reads no file, and a cold listing is not read twice (swamp-club#4231)", async () => {
  await withTempDir(async (dir) => {
    const { primary, counter, index } = fixture(dir);
    const id = crypto.randomUUID();
    await writeDefinition(join(primary, "test", "a", "o.yaml"), id, "o", {
      env: "dev",
    });
    const expected = [{ name: "o", type: "test/a", tags: { env: "dev" } }];
    assertEquals(await owners(index, id), expected);
    assertEquals(counter.reads, 1);
    assertEquals(await owners(index, id), expected);
    assertEquals(counter.reads, 1);
  });
});

Deno.test("DefinitionIdIndex: an owner whose name or tags changed is read once, then answered without a read, and its name is found by the new one (swamp-club#4231)", async () => {
  await withTempDir(async (dir) => {
    const { primary, counter, index } = fixture(dir);
    const path = join(primary, "test", "a", "o.yaml");
    const id = crypto.randomUUID();
    await writeDefinition(path, id, "before", { env: "dev" });
    await owners(index, id);
    const reads = counter.reads;

    // In place: the directory's stat does not move.
    await Deno.writeTextFile(path, yamlOf(id, "after", { env: "prod" }));
    const expected = [{ name: "after", type: "test/a", tags: { env: "prod" } }];
    assertEquals(await owners(index, id), expected);
    assertEquals(counter.reads, reads + 1);
    assertEquals(await owners(index, id), expected);
    assertEquals(counter.reads, reads + 1);

    assertEquals((await index.findByName("after"))?.definition.name, "after");
    assertEquals(await index.findByName("before"), null);

    // Renamed over: a new inode, and the directory's stat moves.
    await Deno.writeTextFile(`${path}.tmp`, yamlOf(id, "after", { env: "qa" }));
    await Deno.rename(`${path}.tmp`, path);
    await bump(dirname(path));
    assertEquals((await owners(index, id))[0].tags, { env: "qa" });
  });
});

Deno.test("DefinitionIdIndex: a rewrite of the same size that sets the mtime back is seen by its ctime (swamp-club#4231)", async () => {
  await withTempDir(async (dir) => {
    let ctimeMoved = 0;
    const { primary, index } = fixture(dir, {
      // The rewrite's real ctime may land in the tick of the last stat.
      lstat: async (path) => {
        const info = await Deno.lstat(path);
        const fingerprint = fingerprintOf(info);
        return {
          isSymlink: info.isSymlink,
          fingerprint: fingerprint && {
            ...fingerprint,
            ctimeMs: (fingerprint.ctimeMs ?? 0) + ctimeMoved,
          },
        };
      },
    });
    const path = join(primary, "test", "a", "o.yaml");
    const id = crypto.randomUUID();
    await writeDefinition(path, id, "o", { env: "dev" });
    await owners(index, id);
    const { mtime } = await Deno.stat(path);

    await Deno.writeTextFile(path, yamlOf(id, "o", { env: "tst" }));
    await Deno.utime(path, mtime!, mtime!);
    ctimeMoved = 1;
    assertEquals((await owners(index, id))[0].tags, { env: "tst" });
  });
});

Deno.test("DefinitionIdIndex: where a stat reports neither a ctime nor an inode, an owner is read at every lookup, so a rewrite of the same size that sets the mtime back is seen (swamp-club#4231)", async () => {
  await withTempDir(async (dir) => {
    const bare = (fingerprint: RecordFingerprint | undefined) =>
      fingerprint && { mtimeMs: fingerprint.mtimeMs, size: fingerprint.size };
    const { primary, counter, index } = fixture(dir, {
      stat: async (path) => {
        const stat = await statRecord(path);
        return stat === null ? null : bare(stat);
      },
      lstat: async (path) => {
        const info = await Deno.lstat(path);
        return {
          isSymlink: info.isSymlink,
          fingerprint: bare(fingerprintOf(info)),
        };
      },
    });
    const path = join(primary, "test", "a", "o.yaml");
    const id = crypto.randomUUID();
    await writeDefinition(path, id, "o", { env: "dev" });
    await owners(index, id);
    const reads = counter.reads;
    assertEquals((await owners(index, id))[0].tags, { env: "dev" });
    assertEquals(counter.reads, reads + 1);

    const { mtime } = await Deno.stat(path);
    await Deno.writeTextFile(path, yamlOf(id, "o", { env: "tst" }));
    await Deno.utime(path, mtime!, mtime!);
    assertEquals((await owners(index, id))[0].tags, { env: "tst" });
  });
});

Deno.test("DefinitionIdIndex: an owner too recent to trust is read at each lookup until its stat is settled (swamp-club#4231)", async () => {
  await withTempDir(async (dir) => {
    let now = Date.now();
    const { primary, counter, index } = fixture(dir, { now: () => now });
    const path = join(primary, "test", "a", "o.yaml");
    const id = crypto.randomUUID();
    await ensureDir(dirname(path));
    await Deno.writeTextFile(path, yamlOf(id, "o"));

    await owners(index, id);
    let reads = counter.reads;
    await owners(index, id);
    assertEquals(counter.reads > reads, true);

    now = Date.now() + 60_000;
    await owners(index, id);
    reads = counter.reads;
    await owners(index, id);
    assertEquals(counter.reads, reads);
  });
});

Deno.test("DefinitionIdIndex: a symlinked owner is read at every lookup (swamp-club#4231)", async () => {
  await withTempDir(async (dir) => {
    const { primary, counter, index } = fixture(dir);
    const typeDir = join(primary, "test", "a");
    const target = join(dir, "extra", "target.yaml");
    const id = crypto.randomUUID();
    await writeDefinition(target, id, "linked");
    await ensureDir(typeDir);
    await Deno.symlink(target, join(typeDir, "link.yaml"), { type: "file" });
    await bump(typeDir);
    assertEquals((await owners(index, id)).map((o) => o.name), ["linked"]);

    const reads = counter.reads;
    assertEquals((await owners(index, id)).map((o) => o.name), ["linked"]);
    assertEquals(counter.reads, reads + 1);
  });
});

Deno.test("DefinitionIdIndex: a read that fails at lookup changes nothing, so the next lookup reads again (swamp-club#4231)", async () => {
  await withTempDir(async (dir) => {
    const { primary, counter, index } = fixture(dir);
    const path = join(primary, "test", "a", "o.yaml");
    const id = crypto.randomUUID();
    await writeDefinition(path, id, "o", { env: "dev" });
    await owners(index, id);

    await Deno.writeTextFile(path, yamlOf(id, "o", { env: "prod" }));
    counter.failOn = path;
    await assertRejects(() => owners(index, id), Error, "failed to read");
    counter.failOn = undefined;
    assertEquals((await owners(index, id))[0].tags, { env: "prod" });
  });
});

Deno.test("DefinitionIdIndex: tags a request changes do not reach the next request (swamp-club#4231)", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    const id = crypto.randomUUID();
    await writeDefinition(join(primary, "test", "a", "o.yaml"), id, "o", {
      env: "dev",
    });
    const view = await index.begin();
    const [first] = await view.findAllById(id as DefinitionId);
    first.definition.tags.env = "changed";
    assertEquals((await owners(index, id))[0].tags, { env: "dev" });
  });
});

Deno.test("DefinitionIdIndex: tags a request changes on an owner the lookup read do not reach the next request, whatever the source shares (swamp-club#4231)", async () => {
  await withTempDir(async (dir) => {
    const primary = join(dir, "models");
    const auto = join(dir, ".swamp", "auto-definitions");
    const repo = new YamlDefinitionRepository(dir, undefined, primary, auto);
    // A source whose definitions hand out one tags object, not a copy.
    const source: DefinitionFileSource = {
      definitionRoots: () => repo.definitionRoots(),
      readDefinitionFile: async (path, segments, isSymlink) => {
        const found = await repo.readDefinitionFile(path, segments, isSymlink);
        if (!found) return found;
        const tags = found.definition.tags;
        const definition = new Proxy(found.definition, {
          get: (target, key) =>
            key === "tags" ? tags : Reflect.get(target, key, target),
        });
        return { ...found, definition };
      },
    };
    const index = new DefinitionIdIndex(source, {
      now: () => Date.now() + 60_000,
    });
    const path = join(primary, "test", "a", "o.yaml");
    const id = crypto.randomUUID();
    await writeDefinition(path, id, "o", { env: "dev" });
    await owners(index, id);

    // In place, so the lookup reads it rather than answering from the index.
    await Deno.writeTextFile(path, yamlOf(id, "o", { env: "prod" }));
    await bump(path);
    const view = await index.begin();
    const [first] = await view.findAllById(id as DefinitionId);
    assertEquals(first.definition.tags, { env: "prod" });
    first.definition.tags.env = "changed";
    assertEquals((await owners(index, id))[0].tags, { env: "prod" });
  });
});

Deno.test("DefinitionIdIndex: an owner removed since the view began owns nothing (swamp-club#4231)", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    const path = join(primary, "test", "a", "o.yaml");
    const id = crypto.randomUUID();
    await writeDefinition(path, id, "o");
    const view = await index.begin();
    await Deno.remove(path);
    assertEquals(await view.findAllById(id as DefinitionId), []);
  });
});

Deno.test("DefinitionIdIndex.findByName: reads the file at every lookup, since its caller runs the definition (swamp-club#4231)", async () => {
  await withTempDir(async (dir) => {
    const { primary, counter, index } = fixture(dir);
    const id = crypto.randomUUID();
    await writeDefinition(join(primary, "test", "a", "o.yaml"), id, "o");
    await owners(index, id);

    const reads = counter.reads;
    const found = await index.findByName("o");
    assertEquals(found?.definition.toData().id, id);
    assertEquals(counter.reads, reads + 1);
  });
});

Deno.test("DefinitionIdIndex: an owner rewritten in place to declare another id moves to that id", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    const path = join(primary, "test", "a", "moving.yaml");
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await writeDefinition(path, first, "moving");
    assertEquals((await owners(index, first)).length, 1);

    await Deno.writeTextFile(path, yamlOf(second, "moving"));
    assertEquals(await owners(index, first), []);
    assertEquals((await owners(index, second)).length, 1);
  });
});

Deno.test("DefinitionIdIndex: an owner a lookup found rewritten in place is checked again, so a change back is seen", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    const path = join(primary, "test", "a", "flip.yaml");
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await writeDefinition(path, first, "flip");
    assertEquals((await owners(index, first)).length, 1);

    // In place, so the directory's stat does not move: the lookup of
    // `first` finds the file declaring `second` and moves it there.
    await Deno.writeTextFile(path, yamlOf(second, "flip"));
    await bump(path);
    assertEquals(await owners(index, first), []);

    await Deno.writeTextFile(path, yamlOf(first, "flip", { env: "prod" }));
    await bump(path);
    assertEquals(await owners(index, first), [
      { name: "flip", type: "test/a", tags: { env: "prod" } },
    ]);
    assertEquals(await owners(index, second), []);
  });
});

Deno.test("DefinitionIdIndex: a symlinked definition whose target in another directory changes id is seen without its own directory changing", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    const typeDir = join(primary, "test", "a");
    const targetDir = join(dir, "extra");
    const target = join(targetDir, "target.yaml");
    const link = join(typeDir, "link.yaml");
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await writeDefinition(target, first, "linked", { team: "b" });
    await ensureDir(typeDir);
    await Deno.symlink(target, link, { type: "file" });
    await bump(typeDir);
    assertEquals((await owners(index, first)).map((o) => o.name), ["linked"]);

    const replaceTarget = async (id: string) => {
      await Deno.writeTextFile(
        `${target}.tmp`,
        yamlOf(id, "linked", { team: "b" }),
      );
      await Deno.rename(`${target}.tmp`, target);
      await bump(target);
      await bump(targetDir);
    };

    await replaceTarget(second);
    assertEquals((await owners(index, second)).map((o) => o.name), ["linked"]);
    assertEquals(await owners(index, first), []);

    await replaceTarget(first);
    assertEquals((await owners(index, first)).map((o) => o.name), ["linked"]);
    assertEquals(await owners(index, second), []);
  });
});

Deno.test("DefinitionIdIndex: a symlinked definition listed before its target exists is read once the target appears", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    const typeDir = join(primary, "test", "a");
    const target = join(dir, "shared", "prod.yaml");
    const id = crypto.randomUUID();
    await ensureDir(typeDir);
    await Deno.symlink(target, join(typeDir, "prod.yaml"), { type: "file" });
    await bump(typeDir);
    assertEquals(await owners(index, id), []);

    await writeDefinition(target, id, "prod", { env: "prod" });
    assertEquals(await owners(index, id), [
      { name: "prod", type: "test/a", tags: { env: "prod" } },
    ]);
  });
});

Deno.test("DefinitionIdIndex: a file that did not parse is read again once fixed in place", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    const path = join(primary, "test", "a", "broken.yaml");
    const id = crypto.randomUUID();
    await ensureDir(dirname(path));
    await Deno.writeTextFile(path, "id: [not, a, definition\n");
    await bump(path);
    await bump(dirname(path));
    assertEquals(await owners(index, id), []);

    await Deno.writeTextFile(path, yamlOf(id, "fixed"));
    await bump(path);
    assertEquals((await owners(index, id)).map((o) => o.name), ["fixed"]);
  });
});

Deno.test("DefinitionIdIndex: a root created after the first request is seen", async () => {
  await withTempDir(async (dir) => {
    const { auto, index } = fixture(dir);
    const id = crypto.randomUUID();
    assertEquals(await owners(index, id), []);
    await writeDefinition(join(auto, "test", "a", "late.yaml"), id, "late");
    assertEquals((await owners(index, id)).map((o) => o.name), ["late"]);
  });
});

Deno.test("DefinitionIdIndex: a directory whose stat is too recent to trust is listed again on every check", async () => {
  await withTempDir(async (dir) => {
    const { primary, repo, counter } = fixture(dir);
    let now = Date.UTC(2030, 0, 1);
    const index = new DefinitionIdIndex({
      definitionRoots: () => repo.definitionRoots(),
      readDefinitionFile: (path, segments, isSymlink) => {
        counter.reads++;
        return repo.readDefinitionFile(path, segments, isSymlink);
      },
    }, { now: () => now });
    const typeDir = join(primary, "test", "a");
    await ensureDir(typeDir);
    await Deno.writeTextFile(
      join(typeDir, "d.yaml"),
      yamlOf(crypto.randomUUID(), "d"),
    );
    const recent = new Date(now - 500);
    await Deno.utime(join(typeDir, "d.yaml"), recent, recent);
    await Deno.utime(typeDir, recent, recent);
    await Deno.utime(primary, recent, recent);

    await index.begin();
    await index.begin();
    assertEquals(counter.reads, 2);

    now += 60_000;
    await index.begin();
    const settled = counter.reads;
    await index.begin();
    assertEquals(counter.reads, settled);
  });
});

Deno.test("DefinitionIdIndex: a directory listed while its stat was too recent is listed again once that stat looks old, so a file added in the same tick is found", async () => {
  await withTempDir(async (dir) => {
    const { primary, repo } = fixture(dir);
    let now = Date.now() + 60_000;
    const typeDir = join(primary, "test", "a");
    // The directory's stat as a coarse clock reports it: taken within the
    // window, and not moved by the second file, which lands in the same tick.
    const frozen = {
      mtimeMs: now - 500,
      size: 4096,
      ctimeMs: now - 500,
      ino: 1,
    };
    const index = new DefinitionIdIndex(repo, {
      now: () => now,
      stat: (path) =>
        path === typeDir ? Promise.resolve(frozen) : statRecord(path),
    });
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await writeDefinition(join(typeDir, "a.yaml"), first, "a");
    assertEquals((await owners(index, first)).map((o) => o.name), ["a"]);

    await writeDefinition(join(typeDir, "b.yaml"), second, "b");
    now += 60_000;
    assertEquals((await owners(index, second)).map((o) => o.name), ["b"]);
  });
});

Deno.test("DefinitionIdIndex: a symlink that loops is skipped as a scan skips it, and every other definition is still found", async () => {
  await withTempDir(async (dir) => {
    const { primary, repo, index } = fixture(dir);
    const typeDir = join(primary, "test", "a");
    const id = crypto.randomUUID();
    await writeDefinition(join(typeDir, "good.yaml"), id, "good");
    const loop = join(typeDir, "loop.yaml");
    await Deno.symlink(loop, loop, { type: "file" });
    await bump(typeDir);

    assertEquals((await owners(index, id)).map((o) => o.name), ["good"]);
    assertEquals(
      (await repo.findAllIncludingAutoGlobal()).map((f) => f.definition.name),
      ["good"],
    );
    assertEquals((await owners(index, id)).map((o) => o.name), ["good"]);
  });
});

Deno.test("DefinitionIdIndex: an owner swapped for a symlink out of the repository since its listing is not read through it", async () => {
  await withTempDir(async (dir) => {
    await withTempDir(async (outside) => {
      const { primary, index } = fixture(dir);
      const path = join(primary, "test", "a", "owner.yaml");
      const id = crypto.randomUUID();
      await writeDefinition(path, id, "owner");
      const view = await index.begin();

      const elsewhere = join(outside, "owner.yaml");
      await Deno.writeTextFile(elsewhere, yamlOf(id, "elsewhere"));
      await Deno.remove(path);
      await Deno.symlink(elsewhere, path, { type: "file" });

      assertEquals(await view.findAllById(id as DefinitionId), []);
    });
  });
});

Deno.test("DefinitionIdIndex: traces how many files a check read", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    for (let i = 0; i < 40; i++) {
      await writeDefinition(
        join(primary, "test", "a", `d${i}.yaml`),
        crypto.randomUUID(),
        `d${i}`,
      );
    }
    await withCapturedSpans(async (spans) => {
      await index.begin();
      const validate = findSpan(spans, "swamp.serve.definition_index.validate");
      assertEquals(validate.attributes["definition_index.files_parsed"], 40);
      assertEquals(validate.attributes["definition_index.definitions"], 40);
    });
  });
});

Deno.test("DefinitionIdIndex: a listing that fails leaves the index as it was, and the next request lists again", async () => {
  await withTempDir(async (dir) => {
    const { primary, counter, index } = fixture(dir);
    const typeDir = join(primary, "test", "a");
    const kept = crypto.randomUUID();
    const added = crypto.randomUUID();
    await writeDefinition(join(typeDir, "kept.yaml"), kept, "kept");
    const view = await index.begin();

    await writeDefinition(join(typeDir, "added.yaml"), added, "added");
    counter.failOn = join(typeDir, "added.yaml");
    await assertRejects(() => index.begin(), Error, "failed to read");
    assertEquals(
      (await view.findAllById(kept as DefinitionId)).map((found) =>
        found.definition.name
      ),
      ["kept"],
    );

    counter.failOn = undefined;
    assertEquals((await owners(index, added)).map((o) => o.name), ["added"]);
    assertEquals((await owners(index, kept)).map((o) => o.name), ["kept"]);
  });
});

Deno.test("DefinitionIdIndex: a cancelled request stops at once without stopping another request's check", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    const id = crypto.randomUUID();
    await writeDefinition(join(primary, "test", "a", "d.yaml"), id, "d");

    const cancelled = new AbortController();
    const leaving = index.begin(cancelled.signal);
    const staying = index.begin();
    cancelled.abort(new Error("request cancelled"));
    await assertRejects(() => leaving, Error, "request cancelled");
    const view = await staying;
    assertEquals(
      (await view.findAllById(id as DefinitionId)).map((found) =>
        found.definition.name
      ),
      ["d"],
    );
  });
});

Deno.test("DefinitionIdIndex: an already cancelled request reads nothing", async () => {
  await withTempDir(async (dir) => {
    const { primary, counter, index } = fixture(dir);
    await writeDefinition(
      join(primary, "test", "a", "d.yaml"),
      crypto.randomUUID(),
      "d",
    );
    const cancelled = new AbortController();
    cancelled.abort(new Error("request cancelled"));
    await assertRejects(
      () => index.begin(cancelled.signal),
      Error,
      "request cancelled",
    );
    assertEquals(counter.reads, 0);
  });
});

Deno.test("DefinitionIdIndex: inside the step_outputs area a check is an owner_index phase over its validate span, cold, then warm, then refreshed", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    for (let i = 0; i < 3; i++) {
      await writeDefinition(
        join(primary, "test", "a", `d${i}.yaml`),
        crypto.randomUUID(),
        `d${i}`,
      );
    }
    await withObservedSpans(async (spans) => {
      const check = () =>
        withDiagnosticArea("step_outputs", () => index.begin());
      await check();
      await check();
      await writeDefinition(
        join(primary, "test", "a", "d3.yaml"),
        crypto.randomUUID(),
        "d3",
      );
      await check();

      const phases = diagnosticPhases(spans, "owner_index");
      const validates = spans.filter((s) =>
        s.name === "swamp.serve.definition_index.validate"
      );
      assertEquals(phases.length, 3);
      assertEquals(validates.length, 3);
      for (const [i, phase] of phases.entries()) {
        assert(isChildOf(validates[i], phase));
        assertEquals(phase.attributes["swamp.diagnostic.area"], "step_outputs");
        assertEquals(phase.attributes["swamp.outcome"], "ok");
      }
      assertEquals(
        phases.map((p) => [
          p.attributes["swamp.diagnostic.cache"],
          p.attributes["swamp.diagnostic.files_parsed"],
          p.attributes["swamp.diagnostic.definitions"],
          p.attributes["swamp.diagnostic.dirs_joined"],
        ]),
        [["cold", 3, 3, 0], ["warm", 0, 3, 0], ["refreshed", 1, 4, 0]],
      );
      assertEquals(validates[0].attributes["definition_index.files_parsed"], 3);
      assertEquals(validates[0].attributes["definition_index.files_joined"], 0);
    });
  });
});

Deno.test("DefinitionIdIndex: outside a diagnostic area a check exports its validate span alone", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    await writeDefinition(
      join(primary, "test", "a", "d.yaml"),
      crypto.randomUUID(),
      "d",
    );
    await withObservedSpans(async (spans) => {
      await index.begin();
      assertEquals(spans.map((s) => s.name), [
        "swamp.serve.definition_index.validate",
      ]);
    });
  });
});

Deno.test("DefinitionIdIndex: a check that joins another's listing counts it as joined once and links to the check that ran it", async () => {
  await withTempDir(async (dir) => {
    const listed = join(dir, "models", "test", "a");
    let listedStats = 0;
    const { primary, counter, index } = fixture(dir, {
      stat: async (path) => {
        const stat = await statRecord(path);
        if (path === listed) listedStats++;
        return stat;
      },
    });
    for (let i = 0; i < 5; i++) {
      await writeDefinition(
        join(primary, "test", "a", `d${i}.yaml`),
        crypto.randomUUID(),
        `d${i}`,
      );
    }
    await withObservedSpans(async (spans) => {
      // The first check's reads wait until the second has reached the
      // directory they list. From its stat to joining is one synchronous run,
      // so it has joined by the time waitFor next polls.
      const reads = Promise.withResolvers<void>();
      counter.hold = reads.promise;
      const check = () =>
        withDiagnosticArea("step_outputs", () => index.begin());
      const checks = [check()];
      try {
        await waitFor(
          () => counter.reads === 5,
          "the first check to start its reads",
        );
        checks.push(check());
        await waitFor(
          () => listedStats === 2,
          "the second check to stat the directory being listed",
        );
      } finally {
        reads.resolve();
        await Promise.all(checks);
      }
      assertEquals(counter.reads, 5);
      const validates = spans.filter((s) =>
        s.name === "swamp.serve.definition_index.validate"
      );
      assertEquals(validates.length, 2);
      const num = (s: (typeof validates)[number], key: string) =>
        s.attributes[`definition_index.${key}`] as number;
      assertEquals(
        validates.reduce(
          (sum, s) => sum + num(s, "files_parsed") - num(s, "files_joined"),
          0,
        ),
        5,
      );
      const joiners = validates.filter((s) => num(s, "dirs_joined") > 0);
      assertEquals(joiners.length, 1);
      for (const joiner of joiners) {
        const other = validates.find((s) => s !== joiner)!;
        assertEquals(
          joiner.links.map((l) => l.context.spanId),
          [other.spanContext().spanId],
        );
      }
      const phases = diagnosticPhases(spans, "owner_index");
      assertEquals(
        phases.map((p) => p.attributes["swamp.diagnostic.files_joined"])
          .sort(),
        validates.map((s) => s.attributes["definition_index.files_joined"])
          .sort(),
      );
    });
  });
});

Deno.test("DefinitionIdIndex: a cancelled check ends its owner_index phase cancelled with the counts it reached", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    await writeDefinition(
      join(primary, "test", "a", "d.yaml"),
      crypto.randomUUID(),
      "d",
    );
    await withObservedSpans(async (spans) => {
      const cancelled = new AbortController();
      const leaving = withDiagnosticArea(
        "step_outputs",
        () => index.begin(cancelled.signal),
      );
      cancelled.abort();
      await assertRejects(() => leaving);
      const [phase] = diagnosticPhases(spans, "owner_index");
      assertEquals(phase.attributes["swamp.outcome"], "cancelled");
      assertEquals(phase.attributes["swamp.diagnostic.cache"], "cold");
      assertEquals(
        typeof phase.attributes["swamp.diagnostic.dirs_checked"],
        "number",
      );
    });
  });
});

async function named(index: DefinitionIdIndex, name: string) {
  const found = await index.findByName(name);
  return found && {
    name: found.definition.name,
    id: found.definition.id,
    type: found.type.normalized,
  };
}

Deno.test("DefinitionIdIndex.findByName: finds what a scan by name finds, a definition shadowing an auto-definition and the first file in scan order winning", async () => {
  await withTempDir(async (dir) => {
    const { primary, auto, repo, index } = fixture(dir);
    await writeDefinition(
      join(auto, "test", "a", "shared.yaml"),
      crypto.randomUUID(),
      "shared",
    );
    await writeDefinition(
      join(primary, "test", "z", "shared.yaml"),
      crypto.randomUUID(),
      "shared",
    );
    await writeDefinition(
      join(primary, "test", "b", "x.yaml"),
      crypto.randomUUID(),
      "twice",
    );
    await writeDefinition(
      join(primary, "test", "b", "nested", "y.yaml"),
      crypto.randomUUID(),
      "twice",
    );
    await writeDefinition(
      join(primary, "test", "a.yaml"),
      crypto.randomUUID(),
      "file-before-dir",
    );
    await writeDefinition(
      join(primary, "test", "a", "z.yaml"),
      crypto.randomUUID(),
      "file-before-dir",
    );
    await writeDefinition(
      join(auto, "other", "only-auto.yaml"),
      crypto.randomUUID(),
      "only-auto",
    );
    await Deno.writeTextFile(
      join(primary, "test", "b", "broken.yaml"),
      "id: [unclosed\n",
    );

    for (
      const name of [
        "shared",
        "twice",
        "file-before-dir",
        "only-auto",
        "missing",
      ]
    ) {
      const scanned = await repo.findByNameGlobal(name);
      assertEquals(
        await named(index, name),
        scanned && {
          name: scanned.definition.name,
          id: scanned.definition.id,
          type: scanned.type.normalized,
        },
        name,
      );
    }
    assertEquals((await named(index, "shared"))?.type, "test/z");
  });
});

Deno.test("DefinitionIdIndex.findByName: a miss once the index is warm reads no file, and a name another writer adds is found reading only its file", async () => {
  await withTempDir(async (dir) => {
    const { primary, auto, counter, index } = fixture(dir);
    for (let i = 0; i < 5; i++) {
      await writeDefinition(
        join(auto, "test", "a", `d${i}.yaml`),
        crypto.randomUUID(),
        `d${i}`,
      );
    }
    assertEquals(await index.findByName("new"), null);
    assertEquals(counter.reads, 5);
    for (let i = 0; i < 10; i++) {
      assertEquals(await index.findByName(`new-${i}`), null);
    }
    assertEquals(counter.reads, 5);

    await writeDefinition(
      join(auto, "test", "a", "new.yaml"),
      crypto.randomUUID(),
      "new",
    );
    assertEquals((await named(index, "new"))?.type, "test/a");
    assertEquals(counter.reads, 7);

    await writeDefinition(
      join(primary, "test", "a", "new.yaml"),
      crypto.randomUUID(),
      "new",
    );
    const found = await index.findByName("new");
    assertEquals(found?.primary, true);
    assertEquals(found?.path, join(primary, "test", "a", "new.yaml"));
  });
});

Deno.test("DefinitionIdIndex.findByName: sees a definition another writer removes, moves, and replaces with one declaring another name", async () => {
  await withTempDir(async (dir) => {
    const { auto, index } = fixture(dir);
    const typeDir = join(auto, "test", "a");
    await writeDefinition(
      join(typeDir, "one.yaml"),
      crypto.randomUUID(),
      "one",
    );
    assertEquals((await named(index, "one"))?.name, "one");

    await Deno.rename(join(typeDir, "one.yaml"), join(typeDir, "moved.yaml"));
    await bump(typeDir);
    assertEquals(
      (await index.findByName("one"))?.path,
      join(typeDir, "moved.yaml"),
    );

    const staged = join(auto, "staged.yaml");
    await Deno.writeTextFile(staged, yamlOf(crypto.randomUUID(), "two"));
    await Deno.rename(staged, join(typeDir, "moved.yaml"));
    await bump(join(typeDir, "moved.yaml"));
    await bump(typeDir);
    assertEquals(await index.findByName("one"), null);
    assertEquals((await named(index, "two"))?.name, "two");

    await Deno.remove(join(typeDir, "moved.yaml"));
    await bump(typeDir);
    assertEquals(await index.findByName("two"), null);
  });
});

Deno.test("DefinitionIdIndex.findByName: a file found rewritten in place at lookup is indexed under its new name", async () => {
  await withTempDir(async (dir) => {
    const { auto, index } = fixture(dir);
    const path = join(auto, "test", "a", "file.yaml");
    await writeDefinition(path, crypto.randomUUID(), "before");
    assertEquals((await named(index, "before"))?.name, "before");

    await Deno.writeTextFile(path, yamlOf(crypto.randomUUID(), "after"));
    await bump(path);
    assertEquals(await index.findByName("before"), null);
    assertEquals((await named(index, "after"))?.name, "after");
  });
});

Deno.test("DefinitionIdIndex.findByName: a file that did not parse is found once fixed in place, and a read error is raised rather than taken for a miss", async () => {
  await withTempDir(async (dir) => {
    const { auto, counter, index } = fixture(dir);
    const path = join(auto, "test", "a", "fixed.yaml");
    await ensureDir(dirname(path));
    await Deno.writeTextFile(path, "id: [unclosed\n");
    await bump(path);
    assertEquals(await index.findByName("fixed"), null);

    await Deno.writeTextFile(path, yamlOf(crypto.randomUUID(), "fixed"));
    await bump(path);
    assertEquals((await named(index, "fixed"))?.name, "fixed");

    counter.failOn = path;
    await assertRejects(() => index.findByName("fixed"));
  });
});

Deno.test("DefinitionIdIndex.findByName: concurrent lookups of new names share one listing", async () => {
  await withTempDir(async (dir) => {
    const { auto, counter, index } = fixture(dir);
    for (let i = 0; i < 5; i++) {
      await writeDefinition(
        join(auto, "test", "a", `d${i}.yaml`),
        crypto.randomUUID(),
        `d${i}`,
      );
    }
    const found = await Promise.all(
      Array.from({ length: 36 }, (_, i) => index.findByName(`new-${i}`)),
    );
    assertEquals(found.filter((f) => f !== null), []);
    assertEquals(counter.reads, 5);
  });
});

Deno.test("DefinitionIdIndex.findByName: inside a diagnostic area a lookup's check is a definition_scan phase with the global_index strategy", async () => {
  await withTempDir(async (dir) => {
    const { auto, index } = fixture(dir);
    await writeDefinition(
      join(auto, "test", "a", "d.yaml"),
      crypto.randomUUID(),
      "d",
    );
    await withObservedSpans(async (spans) => {
      await withDiagnosticArea("enrollment", () => index.findByName("d"));
      const [phase] = diagnosticPhases(spans, "definition_scan");
      assertEquals(phase.attributes["swamp.diagnostic.scan_root"], "all");
      assertEquals(
        phase.attributes["swamp.diagnostic.scan_strategy"],
        "global_index",
      );
      assertEquals(phase.attributes["swamp.diagnostic.cache"], "cold");
      assertEquals(diagnosticPhases(spans, "owner_index"), []);
    });
  });
});

Deno.test("DefinitionIdIndex.findAllById: finds every file declaring an id with where it is, definitions first, as a scan does", async () => {
  await withTempDir(async (dir) => {
    const { primary, auto, repo, index } = fixture(dir);
    const id = crypto.randomUUID();
    await writeDefinition(join(auto, "test", "a", "copy.yaml"), id, "copy");
    await writeDefinition(
      join(primary, "test", "b", "original.yaml"),
      id,
      "original",
    );
    await writeDefinition(
      join(auto, "test", "a", "other.yaml"),
      crypto.randomUUID(),
      "other",
    );

    const found = await index.findAllById(id);
    assertEquals(
      found.map((match) => ({
        name: match.definition.name,
        type: match.type.normalized,
        path: match.path,
        segments: match.segments,
        primary: match.primary,
      })),
      [
        {
          name: "original",
          type: "test/b",
          path: join(primary, "test", "b", "original.yaml"),
          segments: ["test", "b"],
          primary: true,
        },
        {
          name: "copy",
          type: "test/a",
          path: join(auto, "test", "a", "copy.yaml"),
          segments: ["test", "a"],
          primary: false,
        },
      ],
    );
    const scanned = (await repo.findAllIncludingAutoGlobal())
      .filter((entry) => entry.definition.id === id)
      .map((entry) => entry.definition.name);
    assertEquals(found.map((match) => match.definition.name), scanned);
  });
});

Deno.test("DefinitionIdIndex.findAllById: once warm a lookup reads only the files declaring the id, and an auto-definition another writer adds is found reading only its file", async () => {
  await withTempDir(async (dir) => {
    const { auto, counter, index } = fixture(dir);
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const id = crypto.randomUUID();
      ids.push(id);
      await writeDefinition(
        join(auto, "test", "a", `run-${i}.yaml`),
        id,
        `run-${i}`,
      );
    }
    assertEquals(await index.findAllById(crypto.randomUUID()), []);
    assertEquals(counter.reads, 20);

    const [hit] = await index.findAllById(ids[7]);
    assertEquals(hit.definition.name, "run-7");
    assertEquals(counter.reads, 21);

    const added = crypto.randomUUID();
    await writeDefinition(
      join(auto, "test", "a", "run-new.yaml"),
      added,
      "run-new",
    );
    const [found] = await index.findAllById(added);
    assertEquals(found.path, join(auto, "test", "a", "run-new.yaml"));
    // The new file when listed, then again when found.
    assertEquals(counter.reads, 23);
  });
});

Deno.test("DefinitionIdIndex.findAllById: a file rewritten in place to declare another id is not returned for its old id", async () => {
  await withTempDir(async (dir) => {
    const { auto, index } = fixture(dir);
    const path = join(auto, "test", "a", "d.yaml");
    const before = crypto.randomUUID();
    await writeDefinition(path, before, "d");
    assertEquals((await index.findAllById(before)).length, 1);

    const after = crypto.randomUUID();
    await Deno.writeTextFile(path, yamlOf(after, "d"));
    await bump(path);
    assertEquals(await index.findAllById(before), []);
    assertEquals((await index.findAllById(after))[0]?.path, path);
  });
});

Deno.test("DefinitionIdIndex.findAllById: inside a diagnostic area a lookup's check is a definition_scan phase with the global_index strategy", async () => {
  await withTempDir(async (dir) => {
    const { auto, index } = fixture(dir);
    const id = crypto.randomUUID();
    await writeDefinition(join(auto, "test", "a", "d.yaml"), id, "d");
    await withObservedSpans(async (spans) => {
      await withDiagnosticArea("step_outputs", () => index.findAllById(id));
      const [phase] = diagnosticPhases(spans, "definition_scan");
      assertEquals(phase.attributes["swamp.diagnostic.scan_root"], "all");
      assertEquals(
        phase.attributes["swamp.diagnostic.scan_strategy"],
        "global_index",
      );
    });
  });
});

function countingStats() {
  const counts = new Map<string, number>();
  const count = (path: string) => counts.set(path, (counts.get(path) ?? 0) + 1);
  let held: { path: string; gate: Promise<void> } | undefined;
  const options: DefinitionIdIndexOptions = {
    stat: (path) => {
      count(path);
      return statRecord(path);
    },
    lstat: async (path) => {
      count(path);
      if (held?.path === path) await held.gate;
      try {
        const info = await Deno.lstat(path);
        return { isSymlink: info.isSymlink, fingerprint: fingerprintOf(info) };
      } catch (error) {
        if (
          error instanceof Deno.errors.NotFound ||
          error instanceof Deno.errors.NotADirectory
        ) {
          return null;
        }
        throw error;
      }
    },
  };
  return {
    options,
    of: (path: string) => counts.get(path) ?? 0,
    hold: (path: string, gate: Promise<void>) => {
      held = { path, gate };
    },
  };
}

async function replaceDefinition(
  path: string,
  id: string,
  name: string,
): Promise<void> {
  const staged = `${path}.staged`;
  await Deno.writeTextFile(staged, yamlOf(id, name));
  await Deno.rename(staged, path);
  await bump(path);
  await bump(dirname(path));
}

function verifySpans<T extends { name: string }>(spans: readonly T[]): T[] {
  return spans.filter((s) => s.name === "swamp.serve.definition_index.verify");
}

Deno.test("DefinitionIdIndex: a relist after a new file stats only that file, keeping every name-derived file it knew without a stat or a read", async () => {
  await withTempDir(async (dir) => {
    const stats = countingStats();
    const { auto, counter, index } = fixture(dir, stats.options);
    const typeDir = join(auto, "test", "a");
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      ids.push(crypto.randomUUID());
      await writeDefinition(join(typeDir, `d${i}.yaml`), ids[i], `d${i}`);
    }
    await index.begin();
    const reads = counter.reads;

    await writeDefinition(
      join(typeDir, "new.yaml"),
      crypto.randomUUID(),
      "new",
    );
    await index.begin();
    await index.begin();

    for (let i = 0; i < 20; i++) {
      assertEquals(stats.of(join(typeDir, `d${i}.yaml`)), 1);
    }
    assertEquals(stats.of(join(typeDir, "new.yaml")), 1);
    assertEquals(counter.reads - reads, 1);
    assertEquals((await owners(index, ids[3])).map((o) => o.name), ["d3"]);
    assertEquals<string | undefined>(
      (await index.findByName("d5"))?.definition.id,
      ids[5],
    );
  });
});

Deno.test("DefinitionIdIndex: checks while a directory's stat is too recent list it each time but stat only the new file", async () => {
  await withTempDir(async (dir) => {
    const stats = countingStats();
    const now = Date.UTC(2030, 0, 1);
    const { primary, index } = fixture(dir, {
      ...stats.options,
      now: () => now,
    });
    const typeDir = join(primary, "test", "a");
    for (let i = 0; i < 5; i++) {
      await writeDefinition(
        join(typeDir, `d${i}.yaml`),
        crypto.randomUUID(),
        `d${i}`,
      );
    }
    await index.begin();

    const added = join(typeDir, "added.yaml");
    await Deno.writeTextFile(added, yamlOf(crypto.randomUUID(), "added"));
    const recent = new Date(now - 500);
    await Deno.utime(added, recent, recent);
    await Deno.utime(typeDir, recent, recent);
    const dirStats = stats.of(typeDir);
    for (let i = 0; i < 3; i++) await index.begin();

    assertEquals(stats.of(typeDir) - dirStats, 3);
    assertEquals(stats.of(added), 3);
    for (let i = 0; i < 5; i++) {
      assertEquals(stats.of(join(typeDir, `d${i}.yaml`)), 1);
    }
  });
});

Deno.test("DefinitionIdIndex: a file removed beside kept ones is unindexed and no longer counted, and the kept ones still answer", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    const typeDir = join(primary, "test", "a");
    const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    for (const [i, id] of ids.entries()) {
      await writeDefinition(join(typeDir, `d${i}.yaml`), id, `d${i}`);
    }
    await index.begin();

    await Deno.remove(join(typeDir, "d1.yaml"));
    await bump(typeDir);
    await withCapturedSpans(async (spans) => {
      await index.begin();
      const validate = findSpan(spans, "swamp.serve.definition_index.validate");
      assertEquals(validate.attributes["definition_index.definitions"], 2);
      assertEquals(validate.attributes["definition_index.files_parsed"], 0);
    });
    assertEquals(await owners(index, ids[1]), []);
    assertEquals(await index.findByName("d1"), null);
    assertEquals((await owners(index, ids[0])).map((o) => o.name), ["d0"]);
    assertEquals<string | undefined>(
      (await index.findByName("d2"))?.definition.id,
      ids[2],
    );
  });
});

Deno.test("DefinitionIdIndex: a kept file a save replaced with a new id is found by that id after one pass over the kept files, and its old id answers nothing", async () => {
  await withTempDir(async (dir) => {
    const stats = countingStats();
    const { auto, index } = fixture(dir, stats.options);
    const path = join(auto, "test", "a", "same.yaml");
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await writeDefinition(path, first, "same");
    await index.begin();

    await replaceDefinition(path, second, "same");
    await withCapturedSpans(async (spans) => {
      assertEquals((await owners(index, second)).map((o) => o.name), ["same"]);
      const [verify] = verifySpans(spans);
      assertEquals(verifySpans(spans).length, 1);
      assertEquals(
        verify.attributes,
        {
          "definition_index.verify_trigger": "miss",
          "definition_index.files_verified": 1,
          "definition_index.files_reread": 1,
        },
      );
    });
    assertEquals(
      (await index.findAllById(second)).map((f) => f.definition.name),
      ["same"],
    );
    assertEquals(await owners(index, first), []);
    assertEquals(await index.findAllById(first), []);
  });
});

Deno.test("DefinitionIdIndex: a miss with no relist since the last pass stats no kept file", async () => {
  await withTempDir(async (dir) => {
    const stats = countingStats();
    const { auto, index } = fixture(dir, stats.options);
    const typeDir = join(auto, "test", "a");
    await writeDefinition(join(typeDir, "a.yaml"), crypto.randomUUID(), "a");
    await index.begin();
    await writeDefinition(join(typeDir, "b.yaml"), crypto.randomUUID(), "b");
    assertEquals(await owners(index, crypto.randomUUID()), []);
    const kept = stats.of(join(typeDir, "a.yaml"));

    await withCapturedSpans(async (spans) => {
      assertEquals(await owners(index, crypto.randomUUID()), []);
      assertEquals(await index.findAllById(crypto.randomUUID()), []);
      assertEquals(verifySpans(spans).length, 0);
    });
    assertEquals(stats.of(join(typeDir, "a.yaml")), kept);
  });
});

Deno.test("DefinitionIdIndex: concurrent misses share one pass over the kept files", async () => {
  await withTempDir(async (dir) => {
    const stats = countingStats();
    const { auto, index } = fixture(dir, stats.options);
    const typeDir = join(auto, "test", "a");
    for (let i = 0; i < 5; i++) {
      await writeDefinition(
        join(typeDir, `d${i}.yaml`),
        crypto.randomUUID(),
        `d${i}`,
      );
    }
    await index.begin();
    await writeDefinition(
      join(typeDir, "new.yaml"),
      crypto.randomUUID(),
      "new",
    );

    await withCapturedSpans(async (spans) => {
      const views = await Promise.all(
        Array.from({ length: 5 }, () => index.begin()),
      );
      await Promise.all(
        views.map((view) =>
          view.findAllById(crypto.randomUUID() as DefinitionId)
        ),
      );
      assertEquals(verifySpans(spans).length, 1);
    });
    for (let i = 0; i < 5; i++) {
      assertEquals(stats.of(join(typeDir, `d${i}.yaml`)), 2);
    }
  });
});

Deno.test("DefinitionIdIndex: a kept file replaced to declare an id another file declares is found once the sweep the first check after the reverify interval starts has run", async () => {
  await withTempDir(async (dir) => {
    let skew = 0;
    const { auto, index } = fixture(dir, {
      now: () => Date.now() + 60_000 + skew,
    });
    const typeDir = join(auto, "test", "a");
    const shared = crypto.randomUUID();
    await writeDefinition(join(typeDir, "a.yaml"), shared, "a");
    await writeDefinition(join(typeDir, "b.yaml"), crypto.randomUUID(), "b");
    await index.begin();

    await replaceDefinition(join(typeDir, "b.yaml"), shared, "b");
    assertEquals((await owners(index, shared)).map((o) => o.name), ["a"]);

    skew += 30_000;
    await index.begin();
    await index.settled();
    assertEquals((await owners(index, shared)).map((o) => o.name), ["a", "b"]);
  });
});

Deno.test("DefinitionIdIndex: no sweep runs before the reverify interval, and a sweep stats only the files kept since the last pass", async () => {
  await withTempDir(async (dir) => {
    const stats = countingStats();
    let skew = 0;
    const { auto, index } = fixture(dir, {
      ...stats.options,
      now: () => Date.now() + 60_000 + skew,
    });
    const typeDir = join(auto, "test", "a");
    for (let i = 0; i < 3; i++) {
      await writeDefinition(
        join(typeDir, `d${i}.yaml`),
        crypto.randomUUID(),
        `d${i}`,
      );
    }
    const check = () => withDiagnosticArea("step_outputs", () => index.begin());
    await withObservedSpans(async (spans) => {
      await check();
      await writeDefinition(
        join(typeDir, "new.yaml"),
        crypto.randomUUID(),
        "new",
      );
      skew += 29_000;
      await check();
      assertEquals(verifySpans(spans).length, 0);

      skew += 1_000;
      await check();
      await index.settled();
      const verifies = verifySpans(spans);
      assertEquals(verifies.length, 1);
      const verify = verifies[0];
      assertEquals(verify.attributes, {
        "definition_index.verify_trigger": "sweep",
        "definition_index.files_verified": 3,
        "definition_index.files_reread": 0,
      });
      const validates = spans.filter((s) =>
        s.name === "swamp.serve.definition_index.validate"
      );
      assertEquals(verify.parentSpanId, undefined);
      assertEquals(
        verify.links.map((l) => l.context.spanId),
        [validates[2].spanContext().spanId],
      );

      skew += 30_000;
      await check();
      await index.settled();
      assertEquals(verifySpans(spans).length, 1);
      assertEquals(
        diagnosticPhases(spans, "owner_index").map((p) =>
          p.attributes["swamp.diagnostic.cache"]
        ),
        ["cold", "refreshed", "warm", "warm"],
      );
    });
    for (let i = 0; i < 3; i++) {
      assertEquals(stats.of(join(typeDir, `d${i}.yaml`)), 2);
    }
    assertEquals(stats.of(join(typeDir, "new.yaml")), 1);
  });
});

Deno.test("DefinitionIdIndex: a pass that began before a relist kept a file again leaves it unverified, so the next miss stats it again", async () => {
  await withTempDir(async (dir) => {
    const stats = countingStats();
    const { auto, index } = fixture(dir, stats.options);
    const typeDir = join(auto, "test", "a");
    const a = join(typeDir, "a.yaml");
    const b = join(typeDir, "b.yaml");
    await writeDefinition(a, crypto.randomUUID(), "a");
    await writeDefinition(b, crypto.randomUUID(), "b");
    await index.begin();
    await writeDefinition(join(typeDir, "c.yaml"), crypto.randomUUID(), "c");
    const view = await index.begin();

    const gate = Promise.withResolvers<void>();
    stats.hold(a, gate.promise);
    try {
      const before = stats.of(a);
      const missing = view.findAllById(crypto.randomUUID() as DefinitionId);
      await waitFor(() => stats.of(a) > before, "the pass stats a.yaml");
      await writeDefinition(join(typeDir, "d.yaml"), crypto.randomUUID(), "d");
      await index.begin();
      gate.resolve();
      assertEquals(await missing, []);
    } finally {
      gate.resolve();
    }

    const kept = stats.of(b);
    await withCapturedSpans(async (spans) => {
      assertEquals(await owners(index, crypto.randomUUID()), []);
      assertEquals(verifySpans(spans).length, 1);
    });
    assertEquals(stats.of(b), kept + 1);
  });
});

Deno.test("DefinitionIdIndex: a legacy file named by its id that a save replaced to declare a new name is stat'ed on each relist and found by that name", async () => {
  await withTempDir(async (dir) => {
    const stats = countingStats();
    const { auto, index } = fixture(dir, stats.options);
    const typeDir = join(auto, "test", "a");
    const id = crypto.randomUUID();
    const legacy = join(typeDir, `${id}.yaml`);
    await writeDefinition(legacy, id, "Has Space");
    await writeDefinition(
      join(typeDir, "kept.yaml"),
      crypto.randomUUID(),
      "kept",
    );
    await index.begin();

    await replaceDefinition(legacy, id, "Other Space");
    await index.begin();
    assertEquals(stats.of(legacy), 2);
    assertEquals(stats.of(join(typeDir, "kept.yaml")), 1);
    assertEquals<string | undefined>(
      (await index.findByName("Other Space"))?.definition.id,
      id,
    );
    assertEquals(await index.findByName("Has Space"), null);
  });
});

Deno.test("DefinitionIdIndex: symlinked, broken and unparsed definitions are stat'ed on every relist, unlike kept files", async () => {
  await withTempDir(async (dir) => {
    await withTempDir(async (outside) => {
      const stats = countingStats();
      const { primary, index } = fixture(dir, stats.options);
      const typeDir = join(primary, "test", "a");
      await writeDefinition(
        join(typeDir, "kept.yaml"),
        crypto.randomUUID(),
        "kept",
      );
      const target = join(typeDir, "target.yml");
      await Deno.writeTextFile(target, yamlOf(crypto.randomUUID(), "linked"));
      const linked = join(typeDir, "linked.yaml");
      await Deno.symlink(target, linked, { type: "file" });
      const unparsed = join(typeDir, "unparsed.yaml");
      await Deno.writeTextFile(unparsed, "id: [unclosed\n");
      await bump(unparsed);
      const broken = join(typeDir, "broken.yaml");
      await Deno.symlink(join(outside, "missing.yaml"), broken, {
        type: "file",
      });
      await bump(typeDir);
      await index.begin();
      const before = [linked, unparsed, broken].map((p) => stats.of(p));

      await writeDefinition(
        join(typeDir, "new.yaml"),
        crypto.randomUUID(),
        "new",
      );
      await index.begin();
      for (const [i, path] of [linked, unparsed, broken].entries()) {
        assert(stats.of(path) > before[i], path);
      }
      assertEquals(stats.of(join(typeDir, "kept.yaml")), 1);
    });
  });
});

Deno.test("DefinitionIdIndex.findByName: a kept file read at lookup that declares a new id is indexed under it, so a lookup of that id needs no pass", async () => {
  await withTempDir(async (dir) => {
    const { auto, index } = fixture(dir);
    const path = join(auto, "test", "a", "same.yaml");
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await writeDefinition(path, first, "same");
    await index.begin();

    await replaceDefinition(path, second, "same");
    assertEquals<string | undefined>(
      (await index.findByName("same"))?.definition.id,
      second,
    );
    await withCapturedSpans(async (spans) => {
      assertEquals((await owners(index, second)).map((o) => o.name), ["same"]);
      assertEquals(verifySpans(spans).length, 0);
    });
    assertEquals(await owners(index, first), []);
  });
});

Deno.test("DefinitionIdIndex: a clock stepped back runs the sweep at once rather than waiting out the step", async () => {
  await withTempDir(async (dir) => {
    let skew = 0;
    const { auto, index } = fixture(dir, {
      now: () => Date.now() + 60_000 + skew,
    });
    const typeDir = join(auto, "test", "a");
    await writeDefinition(join(typeDir, "a.yaml"), crypto.randomUUID(), "a");
    await index.begin();
    await writeDefinition(join(typeDir, "b.yaml"), crypto.randomUUID(), "b");

    skew -= 10_000;
    await withCapturedSpans(async (spans) => {
      await index.begin();
      await index.settled();
      assertEquals(
        verifySpans(spans).map((s) =>
          s.attributes["definition_index.verify_trigger"]
        ),
        ["sweep"],
      );
    });
  });
});

Deno.test("DefinitionIdIndex: a pass whose read another pass overtook leaves the newer keys, so the file is found by the id it declares now", async () => {
  await withTempDir(async (dir) => {
    const primary = join(dir, "models");
    const auto = join(dir, ".swamp", "auto-definitions");
    const repo = new YamlDefinitionRepository(dir, undefined, primary, auto);
    const path = join(auto, "test", "a", "x.yaml");
    let held: Promise<void> | undefined;
    const reading = Promise.withResolvers<void>();
    const index = new DefinitionIdIndex({
      definitionRoots: () => repo.definitionRoots(),
      readDefinitionFile: async (file, segments, isSymlink) => {
        const found = await repo.readDefinitionFile(file, segments, isSymlink);
        const gate = file === path ? held : undefined;
        if (gate) {
          held = undefined;
          reading.resolve();
          await gate;
        }
        return found;
      },
    }, { now: () => Date.now() + 60_000 });
    await writeDefinition(path, crypto.randomUUID(), "x");
    await writeDefinition(
      join(auto, "test", "a", "y.yaml"),
      crypto.randomUUID(),
      "y",
    );
    await index.begin();

    const older = crypto.randomUUID();
    await replaceDefinition(path, older, "x");
    const view = await index.begin();
    const gate = Promise.withResolvers<void>();
    held = gate.promise;
    const newer = crypto.randomUUID();
    try {
      const overtaken = view.findAllById(crypto.randomUUID() as DefinitionId);
      await reading.promise;
      await replaceDefinition(path, newer, "x");
      assertEquals(await owners(index, crypto.randomUUID()), []);
      gate.resolve();
      assertEquals(await overtaken, []);
    } finally {
      gate.resolve();
    }

    await withCapturedSpans(async (spans) => {
      assertEquals((await owners(index, newer)).map((o) => o.name), ["x"]);
      assertEquals(verifySpans(spans).length, 0);
    });
  });
});

// holds the reads of one path, in order, each after it read and until released
function heldReads(dir: string, path: string) {
  const primary = join(dir, "models");
  const auto = join(dir, ".swamp", "auto-definitions");
  const repo = new YamlDefinitionRepository(dir, undefined, primary, auto);
  const holds: { reached: PromiseWithResolvers<void>; gate: Promise<void> }[] =
    [];
  const reads: boolean[] = [];
  const source: DefinitionFileSource = {
    definitionRoots: () => repo.definitionRoots(),
    readDefinitionFile: async (file, segments, isSymlink) => {
      const found = await repo.readDefinitionFile(file, segments, isSymlink);
      if (file === path) {
        reads.push(isSymlink);
        const hold = holds.shift();
        if (hold) {
          hold.reached.resolve();
          await hold.gate;
        }
      }
      return found;
    },
  };
  return {
    auto,
    source,
    reads,
    hold: () => {
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      holds.push({ reached, gate: gate.promise });
      return { reached: reached.promise, release: () => gate.resolve() };
    },
  };
}

Deno.test("DefinitionIdIndex: a pass overtaken by an owner lookup's older read leaves the file to be read again, so its new id is found", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, ".swamp", "auto-definitions", "test", "a", "a.yaml");
    const { auto, source, hold } = heldReads(dir, path);
    const index = new DefinitionIdIndex(source, {
      now: () => Date.now() + 60_000,
    });
    const first = crypto.randomUUID();
    await writeDefinition(path, first, "a");
    await writeDefinition(
      join(auto, "test", "a", "b.yaml"),
      crypto.randomUUID(),
      "b",
    );
    await index.begin();
    await replaceDefinition(path, first, "a");
    const view = await index.begin();

    const lookup = hold();
    const pass = hold();
    const second = crypto.randomUUID();
    try {
      const owner = view.findAllById(first as DefinitionId);
      await lookup.reached;
      await replaceDefinition(path, second, "a");
      await index.begin();
      const missing = owners(index, crypto.randomUUID());
      await pass.reached;
      lookup.release();
      assertEquals((await owner).map((o) => o.definition.name), ["a"]);
      pass.release();
      assertEquals(await missing, []);
    } finally {
      lookup.release();
      pass.release();
    }

    assertEquals((await owners(index, second)).map((o) => o.name), ["a"]);
  });
});

Deno.test("DefinitionIdIndex: a kept file a pass finds swapped for a symlink is read as a symlink on every later check", async () => {
  await withTempDir(async (dir) => {
    await withTempDir(async (outside) => {
      const typeDir = join(dir, ".swamp", "auto-definitions", "test", "a");
      const path = join(typeDir, "a.yaml");
      const { source, reads } = heldReads(dir, path);
      // a directory whose stat a swap does not move
      let frozen: RecordFingerprint = {
        mtimeMs: Date.UTC(2020, 0, 1),
        size: 4096,
        ctimeMs: Date.UTC(2020, 0, 1),
        ino: 1,
      };
      const index = new DefinitionIdIndex(source, {
        now: () => Date.now() + 60_000,
        stat: (p) => p === typeDir ? Promise.resolve(frozen) : statRecord(p),
      });
      await writeDefinition(path, crypto.randomUUID(), "a");
      await index.begin();
      frozen = { ...frozen, mtimeMs: frozen.mtimeMs + 1_000 };
      await index.begin();

      const elsewhere = join(outside, "a.yaml");
      const outsideId = crypto.randomUUID();
      await Deno.writeTextFile(elsewhere, yamlOf(outsideId, "a"));
      await Deno.remove(path);
      await Deno.symlink(elsewhere, path, { type: "file" });
      const before = reads.length;
      assertEquals(await owners(index, outsideId), []);
      await index.begin();
      await index.begin();

      const after = reads.slice(before);
      assert(after.length >= 2);
      assertEquals(after.filter((isSymlink) => !isSymlink), []);
    });
  });
});

Deno.test("DefinitionIdIndex: a sweep that fails does not fail the check that started it, and is run again by the next check", async () => {
  await withTempDir(async (dir) => {
    let skew = 0;
    let failing: string | undefined;
    const stats = countingStats();
    const { auto, index } = fixture(dir, {
      ...stats.options,
      lstat: (path) =>
        path === failing
          ? Promise.reject(new Deno.errors.PermissionDenied("denied"))
          : stats.options.lstat!(path),
      now: () => Date.now() + 60_000 + skew,
    });
    const typeDir = join(auto, "test", "a");
    await writeDefinition(join(typeDir, "a.yaml"), crypto.randomUUID(), "a");
    await index.begin();
    await writeDefinition(join(typeDir, "b.yaml"), crypto.randomUUID(), "b");

    skew += 30_000;
    failing = join(typeDir, "a.yaml");
    await index.begin();
    await index.settled();
    failing = undefined;
    await withCapturedSpans(async (spans) => {
      await index.begin();
      await index.settled();
      assertEquals(
        verifySpans(spans).map((s) =>
          s.attributes["definition_index.verify_trigger"]
        ),
        ["sweep"],
      );
    });
  });
});

Deno.test("DefinitionIdIndex: the check that starts a sweep returns before the sweep ends, and settled waits for it", async () => {
  await withTempDir(async (dir) => {
    let skew = 0;
    const stats = countingStats();
    const { auto, index } = fixture(dir, {
      ...stats.options,
      now: () => Date.now() + 60_000 + skew,
    });
    const typeDir = join(auto, "test", "a");
    const a = join(typeDir, "a.yaml");
    await writeDefinition(a, crypto.randomUUID(), "a");
    await index.begin();
    await writeDefinition(join(typeDir, "b.yaml"), crypto.randomUUID(), "b");
    await index.begin();

    const gate = Promise.withResolvers<void>();
    stats.hold(a, gate.promise);
    const before = stats.of(a);
    skew += 30_000;
    await index.begin();
    let settled = false;
    const waiting = index.settled().then(() => {
      settled = true;
    });
    await waitFor(() => stats.of(a) === before + 1, "the sweep to stat a.yaml");
    assertEquals(settled, false);
    gate.resolve();
    await waiting;
    assertEquals(settled, true);
  });
});

Deno.test("DefinitionIdIndex: a miss while a sweep runs stats the kept files in a pass of its own rather than waiting on the sweep", async () => {
  await withTempDir(async (dir) => {
    let skew = 0;
    const stats = countingStats();
    const { auto, index } = fixture(dir, {
      ...stats.options,
      now: () => Date.now() + 60_000 + skew,
    });
    const typeDir = join(auto, "test", "a");
    const a = join(typeDir, "a.yaml");
    await writeDefinition(a, crypto.randomUUID(), "a");
    await index.begin();
    await writeDefinition(join(typeDir, "b.yaml"), crypto.randomUUID(), "b");
    await index.begin();

    const gate = Promise.withResolvers<void>();
    try {
      stats.hold(a, gate.promise);
      const before = stats.of(a);
      skew += 30_000;
      const view = await index.begin();
      await waitFor(
        () => stats.of(a) === before + 1,
        "the sweep to stat a.yaml",
      );
      stats.hold(join(typeDir, "none.yaml"), gate.promise);

      const miss = view.findAllById(crypto.randomUUID() as DefinitionId);
      await waitFor(
        () => stats.of(a) === before + 2,
        "the miss pass to stat a.yaml itself",
      );
      assertEquals(await miss, []);
    } finally {
      gate.resolve();
      await index.close();
    }
  });
});

Deno.test("DefinitionIdIndex: a sweep that comes due while one runs waits for it, so two never run at once", async () => {
  await withTempDir(async (dir) => {
    let skew = 0;
    const stats = countingStats();
    const { auto, index } = fixture(dir, {
      ...stats.options,
      now: () => Date.now() + 60_000 + skew,
    });
    const typeDir = join(auto, "test", "a");
    const a = join(typeDir, "a.yaml");
    await writeDefinition(a, crypto.randomUUID(), "a");
    await index.begin();
    await writeDefinition(join(typeDir, "b.yaml"), crypto.randomUUID(), "b");
    await index.begin();

    await withCapturedSpans(async (spans) => {
      const gate = Promise.withResolvers<void>();
      stats.hold(a, gate.promise);
      const before = stats.of(a);
      skew += 30_000;
      await index.begin();
      await waitFor(
        () => stats.of(a) === before + 1,
        "the sweep to stat a.yaml",
      );

      // a relist keeps a.yaml again, so another pass is owed
      await writeDefinition(join(typeDir, "c.yaml"), crypto.randomUUID(), "c");
      skew += 30_000;
      await index.begin();
      assertEquals(stats.of(a), before + 1);

      gate.resolve();
      await index.settled();
      assertEquals(
        verifySpans(spans).map((s) =>
          s.attributes["definition_index.verify_trigger"]
        ),
        ["sweep", "sweep"],
      );
      assertEquals(stats.of(a), before + 2);
    });
  });
});

Deno.test("DefinitionIdIndex: close stops a running sweep and no check starts another", async () => {
  await withTempDir(async (dir) => {
    let skew = 0;
    const stats = countingStats();
    const { auto, index } = fixture(dir, {
      ...stats.options,
      now: () => Date.now() + 60_000 + skew,
    });
    const typeDir = join(auto, "test", "a");
    const a = join(typeDir, "a.yaml");
    await writeDefinition(a, crypto.randomUUID(), "a");
    await index.begin();
    await writeDefinition(join(typeDir, "b.yaml"), crypto.randomUUID(), "b");
    await index.begin();

    const gate = Promise.withResolvers<void>();
    stats.hold(a, gate.promise);
    const before = stats.of(a);
    skew += 30_000;
    await index.begin();
    await waitFor(() => stats.of(a) === before + 1, "the sweep to stat a.yaml");
    const closing = index.close();
    gate.resolve();
    await closing;

    await writeDefinition(join(typeDir, "c.yaml"), crypto.randomUUID(), "c");
    skew += 30_000;
    await withCapturedSpans(async (spans) => {
      await index.begin();
      await index.settled();
      assertEquals(verifySpans(spans).length, 0);
    });
  });
});

Deno.test("DefinitionIdIndex: a file a lookup found gone and that is then created again under its name is found by name at the next check", async () => {
  await withTempDir(async (dir) => {
    const { auto, index } = fixture(dir);
    const typeDir = join(auto, "test", "a");
    const path = join(typeDir, "foo.yaml");
    const first = crypto.randomUUID();
    await writeDefinition(path, first, "foo");
    await writeDefinition(
      join(typeDir, "bar.yaml"),
      crypto.randomUUID(),
      "bar",
    );
    await index.begin();
    await writeDefinition(
      join(typeDir, "baz.yaml"),
      crypto.randomUUID(),
      "baz",
    );
    const view = await index.begin();

    await Deno.remove(path);
    await bump(typeDir);
    assertEquals(await view.findAllById(first as DefinitionId), []);
    const second = crypto.randomUUID();
    await writeDefinition(path, second, "foo");

    assertEquals<string | undefined>(
      (await index.findByName("foo"))?.definition.id,
      second,
    );
    assertEquals((await owners(index, second)).map((o) => o.name), ["foo"]);
    await withCapturedSpans(async (spans) => {
      await index.begin();
      const validate = findSpan(spans, "swamp.serve.definition_index.validate");
      assertEquals(validate.attributes["definition_index.definitions"], 3);
    });
  });
});

Deno.test("DefinitionIdIndex: an owner lookup whose read a pass overtook leaves the pass's keys, so the file is found by the id it declares now", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, ".swamp", "auto-definitions", "test", "a", "a.yaml");
    const { auto, source, hold } = heldReads(dir, path);
    const index = new DefinitionIdIndex(source, {
      now: () => Date.now() + 60_000,
    });
    const first = crypto.randomUUID();
    await writeDefinition(path, first, "a");
    await writeDefinition(
      join(auto, "test", "a", "b.yaml"),
      crypto.randomUUID(),
      "b",
    );
    await index.begin();
    await replaceDefinition(path, first, "a");
    const view = await index.begin();

    const lookup = hold();
    const second = crypto.randomUUID();
    try {
      const owner = view.findAllById(first as DefinitionId);
      await lookup.reached;
      await replaceDefinition(path, second, "a");
      await index.begin();
      assertEquals(await owners(index, crypto.randomUUID()), []);
      lookup.release();
      assertEquals((await owner).map((o) => o.definition.name), ["a"]);
    } finally {
      lookup.release();
    }

    assertEquals((await owners(index, second)).map((o) => o.name), ["a"]);
  });
});

Deno.test("DefinitionIdIndex.findByName: a kept file a lookup finds swapped for a symlink is read as a symlink on every later check", async () => {
  await withTempDir(async (dir) => {
    await withTempDir(async (outside) => {
      const typeDir = join(dir, ".swamp", "auto-definitions", "test", "a");
      const path = join(typeDir, "a.yaml");
      const { source, reads } = heldReads(dir, path);
      // a directory whose stat a swap does not move
      let frozen: RecordFingerprint = {
        mtimeMs: Date.UTC(2020, 0, 1),
        size: 4096,
        ctimeMs: Date.UTC(2020, 0, 1),
        ino: 1,
      };
      const index = new DefinitionIdIndex(source, {
        now: () => Date.now() + 60_000,
        stat: (p) => p === typeDir ? Promise.resolve(frozen) : statRecord(p),
      });
      await writeDefinition(path, crypto.randomUUID(), "a");
      await index.begin();
      frozen = { ...frozen, mtimeMs: frozen.mtimeMs + 1_000 };
      await index.begin();

      const elsewhere = join(outside, "a.yaml");
      await Deno.writeTextFile(elsewhere, yamlOf(crypto.randomUUID(), "a"));
      await Deno.remove(path);
      await Deno.symlink(elsewhere, path, { type: "file" });
      const before = reads.length;
      assertEquals(await index.findByName("a"), null);
      await index.begin();
      await index.begin();

      const after = reads.slice(before);
      assert(after.length >= 2);
      assertEquals(after.filter((isSymlink) => !isSymlink), []);
    });
  });
});

Deno.test("DefinitionIdIndex: overlapping passes that read the same keys leave the file settled, so the next check reads nothing", async () => {
  await withTempDir(async (dir) => {
    const typeDir = join(dir, ".swamp", "auto-definitions", "test", "a");
    const path = join(typeDir, "x.yaml");
    const { source, reads, hold } = heldReads(dir, path);
    const index = new DefinitionIdIndex(source, {
      now: () => Date.now() + 60_000,
    });
    const id = crypto.randomUUID();
    await writeDefinition(path, id, "x");
    await writeDefinition(join(typeDir, "y.yaml"), crypto.randomUUID(), "y");
    await index.begin();
    await replaceDefinition(path, id, "x");
    await index.begin();

    const slow = hold();
    try {
      const first = owners(index, crypto.randomUUID());
      await slow.reached;
      await writeDefinition(join(typeDir, "z.yaml"), crypto.randomUUID(), "z");
      assertEquals(await owners(index, crypto.randomUUID()), []);
      slow.release();
      assertEquals(await first, []);
    } finally {
      slow.release();
    }

    const settled = reads.length;
    await index.begin();
    assertEquals(reads.length, settled);
    assertEquals((await owners(index, id)).map((o) => o.name), ["x"]);
  });
});

// a type directory large enough to defer, already listed once
async function deferredFixture(
  dir: string,
  options: DefinitionIdIndexOptions = {},
) {
  let skew = 0;
  const fx = fixture(dir, {
    deferMinFiles: 3,
    now: () => Date.now() + 60_000 + skew,
    ...options,
  });
  const typeDir = join(fx.auto, "test", "big");
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    ids.push(crypto.randomUUID());
    await writeDefinition(join(typeDir, `d${i}.yaml`), ids[i], `d${i}`);
  }
  await fx.index.findByName("warm-up");
  const readsSince = () => {
    const start = fx.counter.paths.length;
    return () => fx.counter.paths.slice(start);
  };
  return {
    ...fx,
    typeDir,
    ids,
    readsSince,
    advance: (ms: number) => {
      skew += ms;
    },
    // a lookup past the window can start a sweep, which must end first
    [Symbol.asyncDispose]: () => fx.index.close(),
  };
}

Deno.test("DefinitionIdIndex.findByName: a hit after a write to a large, recently listed auto-definition directory relists nothing and reads only the hit", async () => {
  await withTempDir(async (dir) => {
    await using fx1 = await deferredFixture(dir);
    const { typeDir, index, readsSince } = fx1;
    await writeDefinition(
      join(typeDir, "added.yaml"),
      crypto.randomUUID(),
      "added",
    );
    const reads = readsSince();
    assertEquals((await index.findByName("d0"))?.definition.name, "d0");
    assertEquals(reads(), [join(typeDir, "d0.yaml")]);
  });
});

Deno.test("DefinitionIdIndex.findByName: a miss in a deferred directory reads only <name>.yaml there, and finds a new definition saved under its name", async () => {
  await withTempDir(async (dir) => {
    await using fx2 = await deferredFixture(dir);
    const { typeDir, index, readsSince } = fx2;
    const added = join(typeDir, "added.yaml");
    await writeDefinition(added, crypto.randomUUID(), "added");
    await writeDefinition(
      join(typeDir, "other.yaml"),
      crypto.randomUUID(),
      "other",
    );
    const reads = readsSince();
    assertEquals((await index.findByName("added"))?.definition.name, "added");
    assertEquals(reads(), [added, added]);

    const missed = readsSince();
    assertEquals(await index.findByName("absent"), null);
    assertEquals(missed(), []);
  });
});

Deno.test("DefinitionIdIndex.findByName: a symlinked <name>.yaml in a deferred directory is read as a symlink, so a target outside the repository is refused", async () => {
  await withTempDir(async (dir) => {
    await using fx3 = await deferredFixture(dir);
    const { typeDir, index } = fx3;
    const outside = await Deno.makeTempDir();
    try {
      const target = join(outside, "escaped.yaml");
      await Deno.writeTextFile(target, yamlOf(crypto.randomUUID(), "escaped"));
      await Deno.symlink(target, join(typeDir, "escaped.yaml"), {
        type: "file",
      });
      await bump(typeDir);
      assertEquals(await index.findByName("escaped"), null);
    } finally {
      await Deno.remove(outside, { recursive: true });
    }
  });
});

Deno.test("DefinitionIdIndex.findByName: a name that is not filename-safe is never probed, and its miss relists the deferred directory", async () => {
  await withTempDir(async (dir) => {
    await using fx4 = await deferredFixture(dir);
    const { typeDir, index, readsSince } = fx4;
    const id = crypto.randomUUID();
    const path = join(typeDir, `${id}.yaml`);
    await Deno.writeTextFile(
      path,
      `id: ${id}\nname: "@acme/scoped"\nversion: 1\n`,
    );
    await bump(path);
    await bump(typeDir);
    const reads = readsSince();
    assertEquals(
      (await index.findByName("@acme/scoped"))?.definition.id as string,
      id,
    );
    assertEquals(reads(), [path, path]);
  });
});

Deno.test("DefinitionIdIndex.findByName: a filename-safe name added in a file not named after it is not found until the deferral window passes", async () => {
  await withTempDir(async (dir) => {
    await using fx5 = await deferredFixture(dir);
    const { typeDir, index, advance } = fx5;
    const id = crypto.randomUUID();
    await writeDefinition(join(typeDir, `${id}.yaml`), id, "hidden");
    assertEquals(await index.findByName("hidden"), null);
    advance(30_000);
    assertEquals(
      (await index.findByName("hidden"))?.definition.id as string,
      id,
    );
  });
});

Deno.test("DefinitionIdIndex.findAllById: a miss after a write to a deferred directory relists it and finds the new definition", async () => {
  await withTempDir(async (dir) => {
    await using fx6 = await deferredFixture(dir);
    const { typeDir, index, readsSince } = fx6;
    const id = crypto.randomUUID();
    await writeDefinition(join(typeDir, "added.yaml"), id, "added");
    assertEquals(
      (await index.findAllById(id)).map((f) => f.definition.name),
      ["added"],
    );
    const reads = readsSince();
    const known = await index.findAllById(crypto.randomUUID());
    assertEquals(known, []);
    assertEquals(reads(), []);
  });
});

Deno.test("DefinitionIdIndex: an owner lookup always relists a moved directory, however large", async () => {
  await withTempDir(async (dir) => {
    await using fx7 = await deferredFixture(dir);
    const { typeDir, index } = fx7;
    const id = crypto.randomUUID();
    await writeDefinition(join(typeDir, "added.yaml"), id, "added");
    await writeDefinition(
      join(typeDir, "copy.yaml"),
      crypto.randomUUID(),
      "copy",
    );
    const view = await index.begin();
    assertEquals(
      (await view.findAllById(id as DefinitionId)).map((o) =>
        o.definition.name
      ),
      ["added"],
    );
  });
});

Deno.test("DefinitionIdIndex: a lookup relists a moved directory that is small, holds subdirectories, sits under the primary root, or was listed longer ago than the window", async () => {
  const cases: {
    label: string;
    options?: DefinitionIdIndexOptions;
    prepare?: (
      fx: Awaited<ReturnType<typeof deferredFixture>>,
    ) => Promise<string>;
  }[] = [
    { label: "small", options: { deferMinFiles: 100 } },
    {
      label: "subdirectory",
      prepare: async ({ typeDir, index }) => {
        await writeDefinition(
          join(typeDir, "nested", "n.yaml"),
          crypto.randomUUID(),
          "n",
        );
        await index.begin();
        return typeDir;
      },
    },
    {
      label: "primary",
      prepare: async ({ primary, index }) => {
        const primaryDir = join(primary, "test", "big");
        for (let i = 0; i < 3; i++) {
          await writeDefinition(
            join(primaryDir, `p${i}.yaml`),
            crypto.randomUUID(),
            `p${i}`,
          );
        }
        await index.begin();
        return primaryDir;
      },
    },
    {
      label: "expired",
      prepare: ({ typeDir, advance }) => {
        advance(30_000);
        return Promise.resolve(typeDir);
      },
    },
  ];
  for (const { label, options, prepare } of cases) {
    await withTempDir(async (dir) => {
      await using fx = await deferredFixture(dir, options);
      const target = prepare ? await prepare(fx) : fx.typeDir;
      const added = join(target, "unnamed.yaml");
      await writeDefinition(added, crypto.randomUUID(), "named-otherwise");
      const reads = fx.readsSince();
      await fx.index.findByName("d0");
      assert(reads().includes(added), label);
    });
  }
});

Deno.test("DefinitionIdIndex: a symlinked definition in a deferred directory is still stat'ed on every check, so a target change is seen at once", async () => {
  await withTempDir(async (dir) => {
    await using fx8 = await deferredFixture(dir);
    const { typeDir, index } = fx8;
    const targetDir = join(dir, "extra");
    const target = join(targetDir, "target.yaml");
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await writeDefinition(target, first, "linked");
    await Deno.symlink(target, join(typeDir, "linked.yaml"), { type: "file" });
    await bump(typeDir);
    await index.begin();
    assertEquals(
      (await index.findAllById(first)).map((f) => f.definition.name),
      ["linked"],
    );

    await writeDefinition(
      join(typeDir, "added.yaml"),
      crypto.randomUUID(),
      "added",
    );
    await Deno.writeTextFile(`${target}.tmp`, yamlOf(second, "linked"));
    await Deno.rename(`${target}.tmp`, target);
    await bump(target);
    await bump(targetDir);
    assertEquals(
      (await index.findAllById(second)).map((f) => f.definition.name),
      ["linked"],
    );
    assertEquals(await index.findAllById(first), []);
  });
});

Deno.test("YamlDefinitionRepository.findById: an auto-definition new in a deferred type directory is found although a copy of its id elsewhere answers the index", async () => {
  await withTempDir(async (dir) => {
    await using fx9 = await deferredFixture(dir);
    const { auto, repo, typeDir, index } = fx9;
    repo.useIdIndex(index);
    const id = crypto.randomUUID();
    await writeDefinition(join(auto, "test", "other", "copy.yaml"), id, "copy");
    await index.begin();
    await writeDefinition(join(typeDir, "added.yaml"), id, "added");
    const found = await repo.findById(
      ModelType.create("test/big"),
      id as DefinitionId,
    );
    assertEquals(found?.name, "added");
  });
});

Deno.test("DefinitionIdIndex: a subdirectory created under a deferred directory is found by an owner lookup at once, and by other lookups once the window passes", async () => {
  await withTempDir(async (dir) => {
    await using fx10 = await deferredFixture(dir);
    const { typeDir, index } = fx10;
    const id = crypto.randomUUID();
    await writeDefinition(join(typeDir, "nested", "inner.yaml"), id, "inner");
    const view = await index.begin();
    assertEquals(
      (await view.findAllById(id as DefinitionId)).map((o) =>
        o.definition.name
      ),
      ["inner"],
    );
  });
  await withTempDir(async (dir) => {
    await using fx11 = await deferredFixture(dir);
    const { typeDir, index, advance } = fx11;
    await writeDefinition(
      join(typeDir, "nested", "inner.yaml"),
      crypto.randomUUID(),
      "inner",
    );
    assertEquals(await index.findByName("inner"), null);
    advance(30_000);
    assertEquals((await index.findByName("inner"))?.definition.name, "inner");
  });
});

Deno.test("DefinitionIdIndex.noteWritten: a definition this process saved is found by id without a relist of its deferred directory", async () => {
  await withTempDir(async (dir) => {
    await using fx12 = await deferredFixture(dir);
    const { typeDir, index, readsSince } = fx12;
    const id = crypto.randomUUID();
    const saved = join(typeDir, "saved.yaml");
    await writeDefinition(saved, id, "saved");
    await writeDefinition(
      join(typeDir, "other.yaml"),
      crypto.randomUUID(),
      "other",
    );
    await index.noteWritten(saved);
    const reads = readsSince();
    assertEquals(
      (await index.findAllById(id)).map((f) => f.definition.name),
      ["saved"],
    );
    assertEquals(reads(), [saved]);
  });
});

Deno.test("DefinitionIdIndex.noteWritten: a file saved over a known one is read again at the next check, so its new id is found without a relist", async () => {
  await withTempDir(async (dir) => {
    await using fx13 = await deferredFixture(dir);
    const { typeDir, index, readsSince } = fx13;
    const id = crypto.randomUUID();
    const path = join(typeDir, "d0.yaml");
    await replaceDefinition(path, id, "d0");
    await writeDefinition(
      join(typeDir, "other.yaml"),
      crypto.randomUUID(),
      "other",
    );
    await index.noteWritten(path);
    const reads = readsSince();
    assertEquals(
      (await index.findAllById(id)).map((f) => f.definition.name),
      ["d0"],
    );
    assert(!reads().includes(join(typeDir, "other.yaml")));
  });
});

Deno.test("DefinitionIdIndex.noteWritten: a save noted while its directory is being listed is added once the listing commits, if the listing began before it", async () => {
  await withTempDir(async (dir) => {
    await using fx14 = await deferredFixture(dir);
    const { typeDir, index, counter, readsSince } = fx14;
    const first = join(typeDir, "first.yaml");
    await writeDefinition(first, crypto.randomUUID(), "first");
    const gate = Promise.withResolvers<void>();
    counter.hold = gate.promise;
    const listing = index.begin();
    await waitFor(
      () => counter.paths.includes(first),
      "the listing to read first.yaml",
    );

    const id = crypto.randomUUID();
    const late = join(typeDir, "late.yaml");
    await writeDefinition(late, id, "late");
    await writeDefinition(
      join(typeDir, "other.yaml"),
      crypto.randomUUID(),
      "other",
    );
    await index.noteWritten(late);
    counter.hold = undefined;
    gate.resolve();
    await listing;

    const reads = readsSince();
    assertEquals(
      (await index.findAllById(id)).map((f) => f.definition.name),
      ["late"],
    );
    assert(!reads().includes(join(typeDir, "other.yaml")));
  });
});

Deno.test("DefinitionIdIndex.noteWritten: a save noted during its directory's first listing is added once that listing commits", async () => {
  await withTempDir(async (dir) => {
    await using fx = await deferredFixture(dir);
    const { auto, index, counter, readsSince } = fx;
    const freshDir = join(auto, "test", "fresh");
    for (let i = 0; i < 3; i++) {
      await writeDefinition(
        join(freshDir, `f${i}.yaml`),
        crypto.randomUUID(),
        `f${i}`,
      );
    }
    // a coarse clock can stamp the new entry in the warm-up's tick, so the
    // parent would be trusted and the new directory never found
    await bump(dirname(freshDir));
    const gate = Promise.withResolvers<void>();
    counter.hold = gate.promise;
    const listing = index.begin();
    await waitFor(
      () => counter.paths.some((p) => dirname(p) === freshDir),
      "the first listing of the new directory to read a file",
    );

    const id = crypto.randomUUID();
    const late = join(freshDir, "late.yaml");
    await writeDefinition(late, id, "late");
    await writeDefinition(
      join(freshDir, "other.yaml"),
      crypto.randomUUID(),
      "other",
    );
    await index.noteWritten(late);
    counter.hold = undefined;
    gate.resolve();
    await listing;

    const reads = readsSince();
    assertEquals(
      (await index.findAllById(id)).map((f) => f.definition.name),
      ["late"],
    );
    assert(!reads().includes(join(freshDir, "other.yaml")));
  });
});

Deno.test("DefinitionIdIndex.noteWritten: a known file noted during a listing that fails is read again by the next lookup", async () => {
  await withTempDir(async (dir) => {
    const stats = countingStats();
    await using fx = await deferredFixture(dir, stats.options);
    const { typeDir, index, counter } = fx;
    const added = join(typeDir, "added.yaml");
    await writeDefinition(added, crypto.randomUUID(), "added");
    const gate = Promise.withResolvers<void>();
    counter.hold = gate.promise;
    const controller = new AbortController();
    const listing = index.begin(controller.signal);
    await waitFor(
      () => counter.paths.includes(added),
      "the listing to read added.yaml",
    );

    const id = crypto.randomUUID();
    const d0 = join(typeDir, "d0.yaml");
    await replaceDefinition(d0, id, "d0");
    await index.noteWritten(d0);
    controller.abort();
    counter.hold = undefined;
    // the aborted caller leaves before the listing ends, so a held read that
    // went on to the disk could finish after the lookup has begun
    gate.reject(new Error("held read failed"));
    await assertRejects(() => listing);

    const d1Stats = stats.of(join(typeDir, "d1.yaml"));
    assertEquals(
      (await index.findAllById(id)).map((f) => f.definition.name),
      ["d0"],
    );
    assertEquals(stats.of(join(typeDir, "d1.yaml")), d1Stats);
  });
});

Deno.test("DefinitionIdIndex.noteWritten: does nothing before its directory is listed, and a failure to read the file does not reach the save", async () => {
  await withTempDir(async (dir) => {
    const failing = { path: undefined as string | undefined };
    const stats = countingStats();
    const { auto, counter, index } = fixture(dir, {
      ...stats.options,
      lstat: (path) =>
        path === failing.path
          ? Promise.reject(new Deno.errors.PermissionDenied("denied"))
          : stats.options.lstat!(path),
    });
    const typeDir = join(auto, "test", "a");
    const early = join(typeDir, "early.yaml");
    await writeDefinition(early, crypto.randomUUID(), "early");
    await index.noteWritten(early);
    assertEquals(counter.reads, 0);

    await index.begin();
    const denied = join(typeDir, "denied.yaml");
    await writeDefinition(denied, crypto.randomUUID(), "denied");
    failing.path = denied;
    await index.noteWritten(denied);
  });
});

Deno.test("DefinitionIdIndex: traces each lookup by name or id with its outcome beside the check, while owner lookups trace no lookup", async () => {
  await withTempDir(async (dir) => {
    await using fx15 = await deferredFixture(dir);
    const { typeDir, index } = fx15;
    const id = crypto.randomUUID();
    await writeDefinition(join(typeDir, "added.yaml"), id, "added");
    await withCapturedSpans(async (spans) => {
      await index.findByName("d0");
      await index.findByName("added");
      await index.findAllById(id);
      await index.findAllById(crypto.randomUUID());
      await index.begin();

      const lookups = spans.filter((s) =>
        s.name === "swamp.serve.definition_index.lookup"
      );
      assertEquals(
        lookups.map((s) => [
          s.attributes["definition_index.lookup"],
          s.attributes["definition_index.outcome"],
          s.attributes["definition_index.dirs_probed"],
          s.attributes["definition_index.rechecked"],
        ]),
        [
          ["name", "hit", 0, false],
          ["name", "probed", 1, false],
          ["id", "hit", 0, false],
          ["id", "miss", 0, true],
        ],
      );
      const validates = spans.filter((s) =>
        s.name === "swamp.serve.definition_index.validate"
      );
      assertEquals(
        validates.map((s) => [
          s.attributes["definition_index.check_mode"],
          s.attributes["definition_index.dirs_deferred"],
        ]),
        [
          ["deferrable", 1],
          ["deferrable", 1],
          ["deferrable", 1],
          ["deferrable", 1],
          ["fresh", 0],
          ["fresh", 0],
        ],
      );
      for (const validate of validates.slice(0, 4)) {
        assert(!lookups.some((l) => isChildOf(validate, l)));
      }
      assert(isChildOf(validates[4], lookups[3]));
    });
  });
});

Deno.test("DefinitionIdIndex: a lookup by id that rechecks traces outcome forced, with the fresh check's validate nested under it", async () => {
  await withTempDir(async (dir) => {
    await using fx16 = await deferredFixture(dir);
    const { typeDir, index } = fx16;
    const id = crypto.randomUUID();
    await writeDefinition(join(typeDir, "added.yaml"), id, "added");
    await withCapturedSpans(async (spans) => {
      await index.findAllById(id);
      const lookup = findSpan(spans, "swamp.serve.definition_index.lookup");
      assertEquals(lookup.attributes["definition_index.outcome"], "forced");
      assertEquals(lookup.attributes["definition_index.rechecked"], true);
      const fresh = spans.filter((s) =>
        s.name === "swamp.serve.definition_index.validate" &&
        s.attributes["definition_index.check_mode"] === "fresh"
      );
      assertEquals(fresh.length, 1);
      assert(isChildOf(fresh[0], lookup));
    });
  });
});

Deno.test("DefinitionIdIndex: a lookup traces how many saves were noted since the previous lookup", async () => {
  await withTempDir(async (dir) => {
    await using fx17 = await deferredFixture(dir);
    const { typeDir, index } = fx17;
    const id = crypto.randomUUID();
    const saved = join(typeDir, "saved.yaml");
    await writeDefinition(saved, id, "saved");
    await index.noteWritten(saved);
    await withCapturedSpans(async (spans) => {
      await index.findAllById(id);
      await index.findAllById(id);
      assertEquals(
        spans.filter((s) => s.name === "swamp.serve.definition_index.lookup")
          .map((s) => s.attributes["definition_index.files_noted"]),
        [1, 0],
      );
    });
  });
});

async function ownersNamed(index: DefinitionIdIndex, name: string) {
  const view = await index.begin();
  return (await view.findAllByName(name)).map((found) => ({
    id: found.definition.id as string,
    type: found.type.normalized,
    primary: found.primary,
  }));
}

Deno.test("DefinitionIdIndex: findAllByName finds every definition declaring a name, definitions first and auto-definitions flagged, as findAllById orders them", async () => {
  await withTempDir(async (dir) => {
    const { primary, auto, index } = fixture(dir);
    const [a, b, c] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];
    await writeDefinition(join(auto, "test", "a", "db.yaml"), c, "db");
    await writeDefinition(join(primary, "test", "b", "db.yaml"), b, "db");
    await writeDefinition(join(primary, "test", "a", "db.yaml"), a, "db");
    await writeDefinition(
      join(primary, "test", "a", "other.yaml"),
      crypto.randomUUID(),
      "other",
    );

    assertEquals(await ownersNamed(index, "db"), [
      { id: a, type: "test/a", primary: true },
      { id: b, type: "test/b", primary: true },
      { id: c, type: "test/a", primary: false },
    ]);
    const view = await index.begin();
    assertEquals(
      (await view.findAllById(c as DefinitionId)).map((o) => o.primary),
      [false],
    );
    assertEquals(await ownersNamed(index, "missing"), []);
  });
});

Deno.test("DefinitionIdIndex: a repeat findAllByName over files whose stat has not moved reads no file", async () => {
  await withTempDir(async (dir) => {
    const { primary, counter, index } = fixture(dir);
    const id = crypto.randomUUID();
    await writeDefinition(join(primary, "test", "a", "db.yaml"), id, "db");
    const expected = [{ id, type: "test/a", primary: true }];
    assertEquals(await ownersNamed(index, "db"), expected);
    const reads = counter.reads;
    assertEquals(await ownersNamed(index, "db"), expected);
    assertEquals(counter.reads, reads);
  });
});

Deno.test("DefinitionIdIndex: a findAllByName miss stats no file a relist kept, where a findAllById miss does", async () => {
  await withTempDir(async (dir) => {
    const stats = countingStats();
    const { primary, index } = fixture(dir, stats.options);
    const typeDir = join(primary, "test", "a");
    const path = join(typeDir, "db.yaml");
    await writeDefinition(path, crypto.randomUUID(), "db");
    await index.begin();
    // the relist keeps db.yaml without a stat, so it is unverified
    await writeDefinition(join(typeDir, "new.yaml"), crypto.randomUUID(), "n");
    const view = await index.begin();
    const before = stats.of(path);

    assertEquals(await view.findAllByName("missing"), []);
    assertEquals(stats.of(path), before);

    assertEquals(
      await view.findAllById(crypto.randomUUID() as DefinitionId),
      [],
    );
    assert(stats.of(path) > before);
  });
});

Deno.test("DefinitionIdIndex: a definition edited in place to declare a new name is found by findAllByName once its directory changes", async () => {
  await withTempDir(async (dir) => {
    const { primary, index } = fixture(dir);
    const path = join(primary, "test", "a", "db.yaml");
    const id = crypto.randomUUID();
    await writeDefinition(path, id, "before");
    await ownersNamed(index, "before");

    // In place: the directory's stat does not move.
    await Deno.writeTextFile(path, yamlOf(id, "after"));
    await bump(path);
    assertEquals(await ownersNamed(index, "after"), []);

    await bump(dirname(path));
    assertEquals(await ownersNamed(index, "after"), [
      { id, type: "test/a", primary: true },
    ]);
  });
});
