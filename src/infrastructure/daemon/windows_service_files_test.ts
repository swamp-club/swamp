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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { UserError } from "../../domain/errors.ts";
import {
  parseSddl,
  SID_ADMINISTRATORS,
  SID_SYSTEM,
} from "./windows_binary_trust.ts";
import {
  LOCKED_FOLDER_SDDL,
  type ServiceFolderDeps,
  ServiceFolders,
  windowsSystemDaemonBaseDir,
  windowsSystemDaemonRoot,
  windowsWorkerServiceCacheDir,
} from "./windows_service_files.ts";
import { USER_SID } from "./windows_sddl_fixtures_test_helpers.ts";

const ROOT = "C:\\ProgramData\\swamp";
const DAEMONS = "C:\\ProgramData\\swamp\\daemons";
const SERVE = "C:\\ProgramData\\swamp\\daemons\\serve";

const LOCKED = "O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
/** a folder freshly made in ProgramData, before it is locked */
const FRESH = "O:BAD:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)" +
  "(A;OICIID;0x1200a9;;;BU)(A;CIID;DCLCRPCR;;;BU)";
const USER_MADE = `O:${USER_SID}D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)` +
  `(A;OICIID;FA;;;${USER_SID})`;

interface FakeEntry {
  sddl: string;
  reparse: boolean;
}

class FakeFolders {
  readonly entries = new Map<string, FakeEntry>();
  readonly log: string[] = [];
  /** icacls leaves this ACE behind, as it would for an explicit grant it does not replace */
  strayAfterLock: string | undefined;

  add(path: string, sddl: string, reparse = false): void {
    this.entries.set(path, { sddl, reparse });
  }

  deps(): ServiceFolderDeps {
    return {
      readSddl: (path) => {
        const entry = this.entries.get(path);
        if (entry === undefined) throw new Error(`missing ${path}`);
        return entry.sddl;
      },
      isReparsePoint: (path) => this.entries.get(path)?.reparse ?? false,
      exists: (path) => Promise.resolve(this.entries.has(path)),
      mkdir: (path) => {
        this.log.push(`mkdir ${path}`);
        this.add(path, FRESH);
        return Promise.resolve();
      },
      entries: (path) =>
        Promise.resolve(
          [...this.entries.keys()].filter((p) => p.startsWith(`${path}\\`)),
        ),
      removeTree: (path) => {
        this.log.push(`remove ${path}`);
        for (const p of [...this.entries.keys()]) {
          if (p === path || p.startsWith(`${path}\\`)) this.entries.delete(p);
        }
        return Promise.resolve();
      },
      icacls: (_command, args) => {
        const path = args[0];
        this.log.push(`lock ${path}`);
        const entry = this.entries.get(path);
        if (entry !== undefined) {
          const owner = /O:([A-Z]{2}|S-[0-9-]+)/.exec(entry.sddl)?.[1];
          entry.sddl = LOCKED.replace("O:BA", `O:${owner}`) +
            (this.strayAfterLock ?? "");
        }
        return Promise.resolve({ success: true, stdout: "", stderr: "" });
      },
    };
  }
}

Deno.test("windowsSystemDaemonRoot: lives under ProgramData", () => {
  const root = windowsSystemDaemonRoot((name) =>
    name === "ProgramData" ? "C:\\ProgramData" : undefined
  );
  assertEquals(root, ROOT);
  assertEquals(windowsSystemDaemonBaseDir(root), DAEMONS);
  assertEquals(
    windowsWorkerServiceCacheDir(root),
    "C:\\ProgramData\\swamp\\worker-cache",
  );
});

Deno.test("ServiceFolders.recreate: creates and locks each missing level before the next", async () => {
  const fake = new FakeFolders();
  await new ServiceFolders(ROOT, fake.deps()).recreate(SERVE);
  assertEquals(fake.log, [
    `mkdir ${ROOT}`,
    `lock ${ROOT}`,
    `mkdir ${DAEMONS}`,
    `lock ${DAEMONS}`,
    `mkdir ${SERVE}`,
    `lock ${SERVE}`,
  ]);
});

Deno.test("ServiceFolders.recreate: refuses a swamp folder a user made first", async () => {
  const fake = new FakeFolders();
  fake.add(ROOT, USER_MADE);
  const error = await assertRejects(
    () => new ServiceFolders(ROOT, fake.deps()).recreate(SERVE),
    UserError,
  );
  assertStringIncludes(error.message, ROOT);
  assertStringIncludes(error.message, USER_SID);
  assertEquals(fake.log, []);
});

Deno.test("ServiceFolders.recreate: refuses a daemons folder that is a junction", async () => {
  const fake = new FakeFolders();
  fake.add(ROOT, LOCKED);
  fake.add(DAEMONS, LOCKED, true);
  const error = await assertRejects(
    () => new ServiceFolders(ROOT, fake.deps()).recreate(SERVE),
    UserError,
  );
  assertStringIncludes(error.message, "is a link");
});

Deno.test("ServiceFolders.recreate: removes an earlier daemon folder so nothing planted survives", async () => {
  const fake = new FakeFolders();
  fake.add(ROOT, LOCKED);
  fake.add(DAEMONS, LOCKED);
  fake.add(SERVE, LOCKED);
  fake.add(`${SERVE}\\planted.dll`, LOCKED);
  await new ServiceFolders(ROOT, fake.deps()).recreate(SERVE);
  assertEquals(fake.entries.has(`${SERVE}\\planted.dll`), false);
  assertEquals(fake.log.includes(`remove ${SERVE}`), true);
});

Deno.test("ServiceFolders.recreate: refuses rather than delete through a link inside the daemon folder", async () => {
  const fake = new FakeFolders();
  fake.add(ROOT, LOCKED);
  fake.add(DAEMONS, LOCKED);
  fake.add(SERVE, LOCKED);
  fake.add(`${SERVE}\\serve.log`, LOCKED, true);
  const error = await assertRejects(
    () => new ServiceFolders(ROOT, fake.deps()).recreate(SERVE),
    UserError,
  );
  assertStringIncludes(error.message, `${SERVE}\\serve.log`);
  assertEquals(fake.log.some((line) => line.startsWith("remove")), false);
});

Deno.test("ServiceFolders.recreate: refuses a folder still open to others after it is locked", async () => {
  const fake = new FakeFolders();
  fake.strayAfterLock = "(A;OICI;FA;;;AU)";
  const error = await assertRejects(
    () => new ServiceFolders(ROOT, fake.deps()).recreate(SERVE),
    UserError,
  );
  assertStringIncludes(error.message, "S-1-5-11");
});

Deno.test("ServiceFolders.keep: keeps a trusted folder's contents and re-locks it", async () => {
  const cache = `${ROOT}\\worker-cache`;
  const fake = new FakeFolders();
  fake.add(ROOT, LOCKED);
  fake.add(cache, LOCKED);
  fake.add(`${cache}\\machine-id`, LOCKED);
  await new ServiceFolders(ROOT, fake.deps()).keep(cache);
  assertEquals(fake.entries.has(`${cache}\\machine-id`), true);
  assertEquals(fake.log, [`lock ${ROOT}`, `lock ${cache}`]);
});

Deno.test("ServiceFolders.keep: refuses a cache folder a user made", async () => {
  const cache = `${ROOT}\\worker-cache`;
  const fake = new FakeFolders();
  fake.add(ROOT, LOCKED);
  fake.add(cache, USER_MADE);
  await assertRejects(
    () => new ServiceFolders(ROOT, fake.deps()).keep(cache),
    UserError,
  );
});

Deno.test("ServiceFolders.assertSafe: checks existing levels without creating or locking", async () => {
  const fake = new FakeFolders();
  fake.add(ROOT, LOCKED);
  await new ServiceFolders(ROOT, fake.deps()).assertSafe(SERVE);
  assertEquals(fake.log, []);
  fake.add(DAEMONS, LOCKED, true);
  await assertRejects(
    () => new ServiceFolders(ROOT, fake.deps()).assertSafe(SERVE),
    UserError,
  );
});

Deno.test("ServiceFolders.assertRecreatable: refuses a link inside the daemon folder without changing anything", async () => {
  const fake = new FakeFolders();
  fake.add(ROOT, LOCKED);
  fake.add(DAEMONS, LOCKED);
  fake.add(SERVE, LOCKED);
  fake.add(`${SERVE}\\evil`, LOCKED, true);
  await assertRejects(
    () => new ServiceFolders(ROOT, fake.deps()).assertRecreatable(SERVE),
    UserError,
    "is a link",
  );
  assertEquals(fake.log, []);
  await new ServiceFolders(ROOT, fake.deps()).assertRecreatable(
    `${DAEMONS}\\worker`,
  );
});

Deno.test("ServiceFolders.recreate: a callback allow left after the lock also counts", async () => {
  const fake = new FakeFolders();
  fake.strayAfterLock = "(XA;OICI;FA;;;AU;(WIN://x == 1))";
  const error = await assertRejects(
    () => new ServiceFolders(ROOT, fake.deps()).recreate(SERVE),
    UserError,
  );
  assertStringIncludes(error.message, "still grants access to S-1-5-11");
});

Deno.test("ServiceFolders.recreate: a folder whose name only starts like the root is not under it", async () => {
  const fake = new FakeFolders();
  await assertRejects(() =>
    new ServiceFolders(ROOT, fake.deps()).recreate(
      "C:\\ProgramData\\swampX\\daemons\\serve",
    )
  );
  assertEquals(fake.log, []);
});

Deno.test("ServiceFolders.keep: refuses a cache holding a file another account owns, before locking", async () => {
  const cache = `${ROOT}\\worker-cache`;
  const fake = new FakeFolders();
  fake.add(ROOT, LOCKED);
  fake.add(cache, LOCKED);
  fake.add(`${cache}\\bundles`, LOCKED);
  fake.add(`${cache}\\bundles\\planted.js`, USER_MADE);
  const error = await assertRejects(
    () => new ServiceFolders(ROOT, fake.deps()).keep(cache),
    UserError,
  );
  assertStringIncludes(error.message, `${cache}\\bundles\\planted.js`);
  assertStringIncludes(error.message, USER_SID);
  assertEquals(fake.log, [`lock ${ROOT}`]);
});

Deno.test("LOCKED_FOLDER_SDDL: a folder created with it is what the lock check accepts", () => {
  const sd = parseSddl(`O:BA${LOCKED_FOLDER_SDDL}`);
  assertEquals(sd.aces.map((ace) => ace.sid), [SID_SYSTEM, SID_ADMINISTRATORS]);
  assertEquals(sd.aces.every((ace) => ace.flags.includes("OI")), true);
});
