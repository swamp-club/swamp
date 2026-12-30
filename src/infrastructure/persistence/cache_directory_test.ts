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

import { assertEquals, assertNotEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import { z } from "zod";
import {
  cacheDirectoriesOf,
  cacheLocationOf,
  claimCacheDirectory,
  defaultCacheDirectory,
  handOverCacheDirectory,
  isNamedForDatastore,
  pickCacheDirectory,
} from "./cache_directory.ts";
import { withMockedEnv } from "./path_test_helpers.ts";

const REPO = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ONE = "1".repeat(16);
const TWO = "2".repeat(16);

async function withHome(fn: () => Promise<void>): Promise<void> {
  const home = await Deno.makeTempDir({ prefix: "swamp-cache-directory-" });
  try {
    await withMockedEnv({ SWAMP_HOME: home }, fn);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

const record = () => `${defaultCacheDirectory(REPO)}.datastore.json`;
const claim = async (location: string) =>
  (await claimCacheDirectory(REPO, location)).path;

Deno.test("claimCacheDirectory: a cache with no record keeps its path and becomes this datastore's", async () => {
  await withHome(async () => {
    const shared = defaultCacheDirectory(REPO);
    await Deno.mkdir(shared, { recursive: true });
    await Deno.writeTextFile(join(shared, "kept"), "1");
    assertEquals(await claimCacheDirectory(REPO, ONE), { path: shared });
    assertEquals(await Deno.readTextFile(join(shared, "kept")), "1");
    assertEquals(await claim(ONE), shared);
  });
});

Deno.test("claimCacheDirectory: another datastore gets its own directory, and going back returns to the first", async () => {
  await withHome(async () => {
    const shared = await claim(ONE);
    await Deno.writeTextFile(join(shared, "kept"), "1");
    const moved = await claimCacheDirectory(REPO, TWO);
    assertEquals(moved, {
      path: `${shared}-${TWO}`,
      isNew: true,
      heldByAnother: shared,
    });
    assertEquals(await claimCacheDirectory(REPO, TWO), { path: moved.path });
    assertEquals(await claim(ONE), shared);
    assertEquals(await cacheDirectoriesOf(REPO), [shared]);
    await Deno.writeTextFile(join(moved.path, "kept"), "1");
    assertEquals(await cacheDirectoriesOf(REPO), [shared, moved.path]);
    assertEquals([shared, moved.path].map(isNamedForDatastore), [false, true]);
  });
});

Deno.test("claimCacheDirectory: an owned directory is no one else's while it is missing", async () => {
  await withHome(async () => {
    const shared = await claim(ONE);
    await Deno.remove(shared);
    assertEquals(await claimCacheDirectory(REPO, TWO), {
      path: `${shared}-${TWO}`,
      isNew: true,
    });
    assertEquals(await claim(ONE), shared);
  });
});

Deno.test("claimCacheDirectory: a process that loses the claim after picking the directory leaves it to the winner", async () => {
  await withHome(async () => {
    const shared = defaultCacheDirectory(REPO);
    const link = Deno.link;
    // the other process records itself between this one's look and its claim
    Deno.link = async (from, to) => {
      Deno.link = link;
      await Deno.writeTextFile(
        record(),
        JSON.stringify({ version: 1, location: ONE }),
      );
      await Deno.remove(shared);
      return await link(from, to);
    };
    try {
      assertEquals(await claim(TWO), `${shared}-${TWO}`);
    } finally {
      Deno.link = link;
    }
    assertEquals(await claim(ONE), shared);
  });
});

Deno.test("claimCacheDirectory: without hard links the first claim still wins", async () => {
  await withHome(async () => {
    const link = Deno.link;
    Deno.link = () => Promise.reject(new Error("not supported"));
    try {
      const shared = await claim(ONE);
      assertEquals(shared, defaultCacheDirectory(REPO));
      assertEquals(await claim(TWO), `${shared}-${TWO}`);
      assertEquals(await claim(ONE), shared);
    } finally {
      Deno.link = link;
    }
  });
});

Deno.test("claimCacheDirectory: datastores claiming at once never share a directory", async () => {
  await withHome(async () => {
    const locations = Array.from(
      { length: 12 },
      (_, i) => i.toString(16).repeat(16),
    );
    const claimed = await Promise.all(locations.map(claim));
    const settled = await Promise.all(locations.map(claim));
    assertEquals(claimed, settled);
    assertEquals(new Set(settled).size, locations.length);
  });
});

Deno.test("claimCacheDirectory: a directory whose record is damaged is trusted by no datastore", async () => {
  await withHome(async () => {
    const shared = await claim(ONE);
    for (const damaged of ["{", "{}"]) {
      await Deno.writeTextFile(record(), damaged);
      for (const location of [ONE, TWO]) {
        assertEquals(await claim(location), `${shared}-${location}`);
      }
    }
  });
});

Deno.test("pickCacheDirectory: a data directory that cannot be read is no error", async () => {
  await withHome(async () => {
    await Deno.writeTextFile(dirname(defaultCacheDirectory(REPO)), "a file");
    await pickCacheDirectory(REPO, ONE);
    await claimCacheDirectory(REPO, ONE);
  });
});

Deno.test("cacheLocationOf: a rotated credential is the same location", () => {
  const configSchema = z.object({
    host: z.string(),
    token: z.string().meta({ sensitive: true }),
  });
  const at = (host: string, token: string) =>
    cacheLocationOf("@acme/store", { host, token }, { configSchema });
  assertEquals(at("a", "one"), at("a", "two"));
  assertNotEquals(at("a", "one"), at("b", "one"));
});

Deno.test("pickCacheDirectory: writes nothing", async () => {
  await withHome(async () => {
    const { path } = await pickCacheDirectory(REPO, ONE);
    assertEquals(path, defaultCacheDirectory(REPO));
    assertEquals(await cacheDirectoriesOf(REPO), []);
  });
});

Deno.test("handOverCacheDirectory: no datastore trusts the directory until the move settles", async () => {
  await withHome(async () => {
    const shared = await claim(ONE);
    const move = await handOverCacheDirectory(REPO, shared, TWO);
    for (const location of [ONE, TWO]) {
      assertNotEquals((await pickCacheDirectory(REPO, location)).path, shared);
    }
    await move.settle();
    assertEquals((await pickCacheDirectory(REPO, TWO)).path, shared);
    assertNotEquals((await pickCacheDirectory(REPO, ONE)).path, shared);

    const undone = await handOverCacheDirectory(REPO, shared, ONE);
    await undone.restore();
    assertEquals((await pickCacheDirectory(REPO, TWO)).path, shared);
  });
});
