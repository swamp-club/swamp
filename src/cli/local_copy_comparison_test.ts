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

import { assertEquals, assertRejects } from "@std/assert";
import { dirname, join } from "@std/path";
import { UserError } from "../domain/errors.ts";
import { compareLocalCopy, type LocalCopy } from "./local_copy_comparison.ts";

const encode = (text: string) => new TextEncoder().encode(text);

type Fetch = NonNullable<NonNullable<LocalCopy["service"]>["fetchContent"]>;

async function withCopy(
  files: Record<string, string>,
  fn: (
    copy: (fetchContent?: Fetch, over?: Partial<LocalCopy>) => LocalCopy,
    cache: string,
  ) => Promise<void>,
  namespace?: string,
): Promise<void> {
  const cache = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-local-copy-" }),
  );
  try {
    const configDir = join(cache, namespace ?? "", "config");
    for (const [path, text] of Object.entries(files)) {
      const at = join(configDir, path);
      await Deno.mkdir(dirname(at), { recursive: true });
      await Deno.writeTextFile(at, text);
    }
    await fn((fetchContent, over = {}) => ({
      service: { ...(fetchContent === undefined ? {} : { fetchContent }) },
      repoDir: cache,
      cachePath: cache,
      namespace,
      configDir,
      lockfilePath: join(configDir, "upstream_extensions.json"),
      timeoutMs: 30_000,
      ...over,
    }), cache);
  } finally {
    await Deno.remove(cache, { recursive: true });
  }
}

const COLLECTED = {
  "upstream_extensions.json": "{}",
  "models/a.yaml": "a",
  "models/x/y/b.yaml": "b",
  "vaults/local/v.yaml": "v",
  "workflows/workflow-1.yaml": "w",
};

const LEFT_OUT = {
  "models/c.yml": "c",
  "vaults/local/v.yml": "v",
  "workflows/other.yaml": "o",
  "workflows/nested/workflow-2.yaml": "n",
  "pulled-extensions/@a/b/models/m.yaml": "m",
};

Deno.test("compareLocalCopy: asks for the files the collection reads and no others", async () => {
  await withCopy({ ...COLLECTED, ...LEFT_OUT }, async (copy, cache) => {
    await Deno.symlink(
      join(cache, "config", "models", "a.yaml"),
      join(cache, "config", "models", "link.yaml"),
      { type: "file" },
    );
    const outside = await Deno.makeTempDir({ prefix: "swamp-outside-" });
    try {
      await Deno.writeTextFile(join(outside, "o.yaml"), "o");
      await Deno.symlink(
        join(outside, "o.yaml"),
        join(cache, "config", "models", "escapes.yaml"),
        { type: "file" },
      );
      const asked: string[] = [];
      const report = await compareLocalCopy(copy((path) => {
        asked.push(path);
        return Promise.resolve(null);
      }));
      const expected = [...Object.keys(COLLECTED), "models/link.yaml"].sort();
      assertEquals(report.missing.toSorted(), expected);
      assertEquals(asked.sort(), expected.map((path) => `config/${path}`));
    } finally {
      await Deno.remove(outside, { recursive: true });
    }
  });
});

Deno.test("compareLocalCopy: tells the same, a differing and a missing file apart, byte for byte", async () => {
  await withCopy(COLLECTED, async (copy, cache) => {
    const remote: Record<string, string> = {
      "config/upstream_extensions.json": "{}",
      "config/models/a.yaml": "A",
      "config/models/x/y/b.yaml": "b\n",
      "config/vaults/local/v.yaml": "v",
    };
    assertEquals(
      await compareLocalCopy(
        copy((path) =>
          Promise.resolve(path in remote ? encode(remote[path]) : null)
        ),
      ),
      {
        status: "compared",
        directory: join(cache, "config"),
        differing: ["models/a.yaml", "models/x/y/b.yaml"],
        missing: ["workflows/workflow-1.yaml"],
      },
    );
  });
});

Deno.test("compareLocalCopy: asks under the namespace", async () => {
  await withCopy({ "models/a.yaml": "a" }, async (copy) => {
    const asked: unknown[] = [];
    await compareLocalCopy(copy((path, options) => {
      asked.push([path, options?.namespace]);
      return Promise.resolve(encode("a"));
    }));
    assertEquals(asked, [["team/config/models/a.yaml", "team"]]);
  }, "team");
});

Deno.test("compareLocalCopy: asks for a bounded number of files at once", async () => {
  const files = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [`models/${i}.yaml`, "a"]),
  );
  await withCopy(files, async (copy) => {
    let now = 0;
    let most = 0;
    let total = 0;
    const second = Promise.withResolvers<void>();
    await compareLocalCopy(copy(async () => {
      if (++total === 2) second.resolve();
      most = Math.max(most, ++now);
      await second.promise;
      now--;
      return encode("a");
    }));
    assertEquals(total, 40);
    assertEquals(most > 1 && most <= 8, true, `${most} at once`);
  });
});

Deno.test("compareLocalCopy: a read that fails is an unreachable datastore", async () => {
  await withCopy(COLLECTED, async (copy) => {
    for (
      const fetchContent of [
        () => Promise.reject(new Error("no route")),
        () => {
          throw new Error("no route");
        },
      ]
    ) {
      const error = await assertRejects(
        () => compareLocalCopy(copy(fetchContent)),
        UserError,
        "no route",
      );
      assertEquals(error.code, "datastore_unreachable");
    }
  });
});

Deno.test("compareLocalCopy: a read that fails is told at once, while another never answers", async () => {
  await withCopy(COLLECTED, async (copy) => {
    let aborted = false;
    let first = true;
    await assertRejects(
      () =>
        compareLocalCopy(copy((_path, options) => {
          if (first) {
            first = false;
            options?.signal?.addEventListener("abort", () => {
              aborted = true;
            });
            return new Promise(() => {});
          }
          return Promise.reject(new Error("access denied"));
        })),
      UserError,
      "access denied",
    );
    assertEquals(aborted, true);
  });
});

Deno.test("compareLocalCopy: a link to a directory is left out, and an undefined answer is a missing file", async () => {
  await withCopy({ "models/a.yaml": "a" }, async (copy, cache) => {
    await Deno.mkdir(join(cache, "config", "models", "dir"));
    await Deno.symlink(
      join(cache, "config", "models", "dir"),
      join(cache, "config", "models", "dir.yaml"),
      { type: "dir" },
    );
    const report = await compareLocalCopy(
      copy(() => Promise.resolve(undefined as unknown as null)),
    );
    assertEquals(report.missing, ["models/a.yaml"]);
  });
});

Deno.test("compareLocalCopy: a deadline too long for a timer is not one that has passed", async () => {
  await withCopy({ "models/a.yaml": "a" }, async (copy) => {
    const answer = Promise.withResolvers<Uint8Array>();
    const asked = Promise.withResolvers<void>();
    const report = compareLocalCopy(copy(() => {
      asked.resolve();
      return answer.promise;
    }, { timeoutMs: 9_999_999_999 }));
    await asked.promise;
    // an overflowing timer would have fired within this many turns
    for (let i = 0; i < 20; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    answer.resolve(encode("a"));
    assertEquals((await report).status, "compared");
  });
});

Deno.test("compareLocalCopy: one deadline holds for a provider that never answers and ignores its signal", async () => {
  await withCopy(COLLECTED, async (copy) => {
    // the deadline can pass before the provider is asked, so the signal is
    // read once it is, never awaited as an abort event
    const asked = Promise.withResolvers<AbortSignal | undefined>();
    const error = await assertRejects(
      () =>
        compareLocalCopy(copy((_path, options) => {
          asked.resolve(options?.signal);
          return new Promise(() => {});
        }, { timeoutMs: 1 })),
      UserError,
    );
    assertEquals(error.code, "datastore_unreachable");
    assertEquals((await asked.promise)?.aborted, true);
  });
});

Deno.test("compareLocalCopy: nothing is compared without fetchContent, a cache, or config in the cache", async () => {
  await withCopy(COLLECTED, async (copy, cache) => {
    const fetchContent: Fetch = () => Promise.reject(new Error("asked"));
    const none = { directory: null, differing: [], missing: [] };
    assertEquals(await compareLocalCopy(copy()), {
      status: "unchecked",
      ...none,
    });
    assertEquals(
      await compareLocalCopy(copy(fetchContent, { service: undefined })),
      { status: "unchecked", ...none },
    );
    assertEquals(
      await compareLocalCopy(copy(fetchContent, { cachePath: undefined })),
      { status: "unchecked", ...none },
    );
    assertEquals(
      await compareLocalCopy(
        copy(fetchContent, { cachePath: join(cache, "elsewhere") }),
      ),
      { status: "not_applicable", ...none },
    );
  });
});

Deno.test("compareLocalCopy: a link to itself is a plain error that names it", async () => {
  for (const dir of ["models", "vaults"]) {
    await withCopy({ [`${dir}/x/a.yaml`]: "a" }, async (copy, cache) => {
      const path = join(cache, "config", dir, "x", "loop.yaml");
      await Deno.symlink(path, path, { type: "file" });
      const error = await assertRejects(
        () => compareLocalCopy(copy(() => Promise.resolve(encode("a")))),
        UserError,
        "loop.yaml",
      );
      assertEquals(error.code, "local_copy_unreadable");
    });
  }
});
