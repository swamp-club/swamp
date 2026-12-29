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
import { join, resolve } from "@std/path";
import {
  DARWIN_LSOF,
  describeProcesses,
  FreezeRefusedError,
  listProcessRows,
  maskSecrets,
  otherSwampProcesses,
  parseProcessTable,
  parseWindowsProcessList,
  processesInScope,
  type ProcessRow,
  scanForOtherSwampProcesses,
  withoutOtherDenoPrograms,
} from "./v2_freeze.ts";

const TABLE = `
    1     0     0 /sbin/init
  100     1  1000 -zsh
  200   100  1000 swamp datastore migrate-v3 cutover
  201   200  1000 /usr/bin/git status
  202   200  1000 /home/u/.swamp/bin/swamp telemetry_sender --flush
  300   100  1000 swamp serve --port 9090
  400     1   999 /usr/local/bin/swamp workflow run nightly
  500     1  1000 deno run -A main.ts behavior run x
  600     1  1000 /usr/bin/vim notes-about-swampy-things.md
  700     1  1000 /bin/zsh -c cd ~/q && swamp data list ops --json
  701   700  1000 swamp data list ops --json
  800     1  1000 /usr/bin/ssh -T host -- swamp data list x
  900     1 -1181384723 /usr/local/bin/swamp serve
`;

Deno.test("otherSwampProcesses: finds swamp processes of every user and dev builds, never this one, its ancestors, its children or a sibling's non-swamp process", () => {
  const found = otherSwampProcesses(parseProcessTable(TABLE), 200)
    .map((row) => row.pid);
  assertEquals(found, [300, 400, 500, 701, 900]);
});

Deno.test("scanForOtherSwampProcesses: refuses when ps fails, gives no table, or the table lacks this process", async () => {
  await assertRejects(
    () => scanForOtherSwampProcesses(() => Promise.reject(new Error("no ps"))),
    FreezeRefusedError,
  );
  await assertRejects(
    () =>
      scanForOtherSwampProcesses(() =>
        Promise.resolve({ code: 0, stdout: "" })
      ),
    FreezeRefusedError,
  );
  await assertRejects(
    () =>
      scanForOtherSwampProcesses(() =>
        Promise.resolve({ code: 0, stdout: "  1 0 0 /sbin/init\n" })
      ),
    FreezeRefusedError,
  );
});

Deno.test("scanForOtherSwampProcesses: the real listing (ps, or PowerShell on Windows) lists this process", async () => {
  const others = await scanForOtherSwampProcesses();
  assertEquals(others.some((row) => row.pid === Deno.pid), false);
  const self = (await listProcessRows()).find((row) => row.pid === Deno.pid);
  assertEquals(self !== undefined, true);
  // without a start time the pid-reuse guard would switch off unseen
  if (Deno.build.os === "windows") {
    assertEquals(typeof self?.startedAt, "number");
  }
});

// Win32_Process as Windows PowerShell 5.1 prints it (dates as \/Date(ms)\/)
const WINDOWS_LIST = JSON.stringify([
  {
    ProcessId: 4,
    ParentProcessId: 0,
    Name: "System",
    CommandLine: null,
    CreationDate: "/Date(1000)/",
  },
  {
    ProcessId: 1000,
    ParentProcessId: 4,
    Name: "explorer.exe",
    CommandLine: "C:\\Windows\\Explorer.EXE",
    CreationDate: "/Date(2000)/",
  },
  {
    ProcessId: 2000,
    ParentProcessId: 1000,
    Name: "pwsh.exe",
    CommandLine: '"C:\\Program Files\\PowerShell\\7\\pwsh.exe"',
    CreationDate: "/Date(3000)/",
  },
  {
    ProcessId: 3000,
    ParentProcessId: 2000,
    Name: "swamp.exe",
    CommandLine:
      '"C:\\Program Files\\swamp\\swamp.exe" datastore migrate-v3 cutover',
    CreationDate: "/Date(4000)/",
  },
  {
    ProcessId: 3001,
    ParentProcessId: 3000,
    Name: "powershell.exe",
    CommandLine: "powershell.exe -NoProfile -Command Get-CimInstance",
    CreationDate: "/Date(4100)/",
  },
  {
    ProcessId: 3100,
    ParentProcessId: 1000,
    Name: "SWAMP.EXE",
    CommandLine: '"C:\\Program Files\\swamp\\SWAMP.EXE" serve --port 9090',
    CreationDate: "/Date(3500)/",
  },
  {
    ProcessId: 3200,
    ParentProcessId: 1000,
    Name: "deno.exe",
    CommandLine:
      '"C:\\Users\\u\\.deno\\bin\\deno.exe" run -A C:\\src\\swamp\\main.ts data list',
    CreationDate: "/Date(3600)/",
  },
  {
    ProcessId: 3300,
    ParentProcessId: 1000,
    Name: "powershell.exe",
    CommandLine: "powershell.exe -File C:\\scripts\\swamp-backup.ps1",
    CreationDate: "/Date(3700)/",
  },
  {
    ProcessId: 3400,
    ParentProcessId: 4,
    Name: "swamp.exe",
    CommandLine: null,
    CreationDate: "/Date(3800)/",
  },
  {
    ProcessId: 3500,
    ParentProcessId: 3000,
    Name: "swamp.exe",
    CommandLine: "swamp.exe telemetry_sender --flush",
    CreationDate: "/Date(4200)/",
  },
]);

Deno.test("parseWindowsProcessList: reads Win32_Process JSON, quoted paths and unreadable command lines included (swamp-club#5459)", () => {
  const rows = parseWindowsProcessList(WINDOWS_LIST);
  assertEquals(rows.length, 10);
  assertEquals(rows[3], {
    pid: 3000,
    ppid: 2000,
    args: '"C:\\Program Files\\swamp\\swamp.exe" datastore migrate-v3 cutover',
    exe: "swamp.exe",
    startedAt: 4000,
  });
  assertEquals(rows[8].args, "");
  assertEquals(
    parseWindowsProcessList(
      '{"ProcessId":7,"ParentProcessId":1,"Name":"swamp.exe","CommandLine":"swamp serve","CreationDate":"2026-12-06T10:00:00Z"}',
    ),
    [{
      pid: 7,
      ppid: 1,
      args: "swamp serve",
      exe: "swamp.exe",
      startedAt: Date.parse("2026-12-06T10:00:00Z"),
    }],
  );
  assertEquals(parseWindowsProcessList("not json"), []);
  assertEquals(parseWindowsProcessList('[{"Name":"x"}]'), []);
});

Deno.test("otherSwampProcesses: on Windows finds swamp.exe in any case, a deno dev build and an unreadable swamp.exe, never this one, its ancestors, its children or a script that mentions swamp (swamp-club#5459)", () => {
  const found = otherSwampProcesses(parseWindowsProcessList(WINDOWS_LIST), 3000)
    .map((row) => row.pid);
  assertEquals(found, [3100, 3200, 3400]);
});

Deno.test("otherSwampProcesses: a dead parent's pid reused by a later swamp is not taken for an ancestor (swamp-club#5459)", () => {
  const rows = parseWindowsProcessList(JSON.stringify([
    {
      ProcessId: 3000,
      ParentProcessId: 2000,
      Name: "swamp.exe",
      CommandLine: "swamp.exe datastore migrate-v3 cutover",
      CreationDate: "/Date(4000)/",
    },
    {
      ProcessId: 2000,
      ParentProcessId: 1000,
      Name: "swamp.exe",
      CommandLine: "swamp.exe serve",
      CreationDate: "/Date(5000)/",
    },
  ]));
  assertEquals(otherSwampProcesses(rows, 3000).map((row) => row.pid), [2000]);
});

Deno.test("describeProcesses: names a uid only when the listing has one (swamp-club#5459)", () => {
  assertEquals(
    describeProcesses([{ pid: 1, ppid: 0, uid: 501, args: "swamp serve" }]),
    "pid 1 (uid 501): swamp serve",
  );
  assertEquals(
    describeProcesses([{ pid: 2, ppid: 0, args: "", exe: "swamp.exe" }]),
    "pid 2: swamp.exe",
  );
});

Deno.test("scanForOtherSwampProcesses: on Windows runs PowerShell under SystemRoot and reads its JSON (swamp-club#5459)", async () => {
  let ran: { cmd: string; args: string[] } | undefined;
  const others = await scanForOtherSwampProcesses(
    (cmd, args) => {
      ran = { cmd, args };
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify([
          {
            ProcessId: Deno.pid,
            ParentProcessId: 1,
            Name: "deno.exe",
            CommandLine: "deno test",
            CreationDate: "/Date(2)/",
          },
          {
            ProcessId: 1,
            ParentProcessId: 0,
            Name: "explorer.exe",
            CommandLine: "explorer",
            CreationDate: "/Date(1)/",
          },
          {
            ProcessId: 9,
            ParentProcessId: 1,
            Name: "swamp.exe",
            CommandLine: "swamp serve",
            CreationDate: "/Date(3)/",
          },
        ]),
      });
    },
    {
      os: "windows",
      env: () => "D:\\Win",
      isFile: () => Promise.resolve(true),
    },
  );
  assertEquals(
    ran?.cmd,
    "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  );
  assertEquals(ran?.args.slice(0, 3), [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
  ]);
  assertEquals(others.map((row) => row.pid), [9]);
});

Deno.test("scanForOtherSwampProcesses: on Windows falls back to C:\\Windows, and refuses when PowerShell is missing (swamp-club#5459)", async () => {
  const checked: string[] = [];
  await assertRejects(
    () =>
      scanForOtherSwampProcesses(
        () => Promise.reject(new Error("must not run")),
        {
          os: "windows",
          env: () => undefined,
          isFile: (path) => {
            checked.push(path);
            return Promise.resolve(false);
          },
        },
      ),
    FreezeRefusedError,
    "is missing",
  );
  assertEquals(checked, [
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  ]);
});

Deno.test("scanForOtherSwampProcesses: a listing that does not answer in time refuses (swamp-club#5459)", async () => {
  await assertRejects(
    () =>
      scanForOtherSwampProcesses(
        (_cmd, _args, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
        { os: "linux", timeoutMs: 20 },
      ),
    FreezeRefusedError,
    "longer than 20 ms",
  );
});

Deno.test("otherSwampProcesses: an orphan whose dead parent's pid this process now holds is not taken for a child (swamp-club#5459)", () => {
  const rows = parseWindowsProcessList(JSON.stringify([
    {
      ProcessId: 5000,
      ParentProcessId: 1000,
      Name: "swamp.exe",
      CommandLine: "swamp.exe datastore migrate-v3 cutover",
      CreationDate: "/Date(9000)/",
    },
    {
      ProcessId: 6000,
      ParentProcessId: 5000,
      Name: "swamp.exe",
      CommandLine: "swamp.exe serve",
      CreationDate: "/Date(1000)/",
    },
    {
      ProcessId: 7000,
      ParentProcessId: 5000,
      Name: "powershell.exe",
      CommandLine: "powershell.exe -Command Get-CimInstance",
      CreationDate: "/Date(9100)/",
    },
  ]));
  assertEquals(otherSwampProcesses(rows, 5000).map((row) => row.pid), [6000]);
});

Deno.test("otherSwampProcesses: a deno dev build whose main.ts path is quoted is swamp (swamp-club#5459)", () => {
  const rows = parseWindowsProcessList(JSON.stringify([
    {
      ProcessId: 1,
      ParentProcessId: 0,
      Name: "explorer.exe",
      CommandLine: "explorer",
      CreationDate: "/Date(1)/",
    },
    {
      ProcessId: 2,
      ParentProcessId: 1,
      Name: "deno.exe",
      CommandLine:
        '"C:\\Users\\u\\.deno\\bin\\deno.exe" run -A "C:\\My Src\\swamp\\main.ts" serve',
      CreationDate: "/Date(2)/",
    },
    {
      ProcessId: 3,
      ParentProcessId: 1,
      Name: "deno.exe",
      CommandLine: '"C:\\deno.exe" run -A "C:\\src\\notmain.ts"',
      CreationDate: "/Date(3)/",
    },
  ]));
  assertEquals(otherSwampProcesses(rows, 999).map((row) => row.pid), [2]);
});

Deno.test("scanForOtherSwampProcesses: a listing killed by the timeout refuses as too slow, not as an empty table (swamp-club#5459)", async () => {
  await assertRejects(
    () =>
      scanForOtherSwampProcesses(
        (_cmd, _args, signal) =>
          new Promise((resolve) => {
            signal.addEventListener(
              "abort",
              () => resolve({ code: 1, stdout: "" }),
              { once: true },
            );
          }),
        { os: "linux", timeoutMs: 20 },
      ),
    FreezeRefusedError,
    "longer than 20 ms",
  );
});

const at = (...parts: string[]) => join(resolve("/repos"), ...parts);
const DB = join(resolve("/tmp"), "swamp-501", "mine", "commits.db");
const OTHER_DB = join(resolve("/tmp"), "swamp-501", "other", "commits.db");

function scopeProbe(
  cwds: Record<number, string>,
  repos: string[],
  envs: Record<number, Record<string, string> | undefined> = {},
) {
  return {
    cwdOf: (pid: number) => Promise.resolve(cwds[pid]),
    envOf: (pid: number) => Promise.resolve(pid in envs ? envs[pid] : {}),
    realPath: (path: string) => Promise.resolve(path),
    isFile: (path: string) =>
      Promise.resolve(
        repos.some((repo) => path === join(repo, ".swamp.yaml")),
      ),
  };
}

function scopeFor(keysByRepo: Record<string, string[] | undefined>) {
  return {
    repoDir: at("mine"),
    datastoreKeys: new Set(["fs|/data/shared", "bucket|bucket|v2"]),
    ownCommitsDbs: new Set([DB]),
    datastoreKeysOf: (repo: string) => Promise.resolve(keysByRepo[repo]),
  };
}

const row = (pid: number, args: string): ProcessRow => ({
  pid,
  ppid: 1,
  args,
});

Deno.test("processesInScope: this repo's own replication supervisor is not counted, by its --db, on any listing (swamp-club#5595)", async () => {
  const kept = await processesInScope(
    [
      row(
        10,
        `/usr/local/bin/swamp __swamp_v3_replication_supervisor --db ${DB} --idle-ms 300000`,
      ),
      row(
        11,
        `C:\\swamp.exe __swamp_v3_replication_supervisor --db "${DB}" --tick-ms 1000`,
      ),
      // another repo's supervisor is placed like any other process
      row(
        12,
        `swamp __swamp_v3_replication_supervisor --db ${OTHER_DB}`,
      ),
    ],
    scopeFor({}),
    scopeProbe({ 12: at("mine") }, [at("mine")]),
  );
  assertEquals(kept.map((r) => r.pid), [12]);
});

Deno.test("processesInScope: a process in another repo on another datastore does not count; this repo, the same datastore, and anything unplaced do (swamp-club#5595)", async () => {
  const kept = await processesInScope(
    [
      row(1, "swamp workflow run x"), // another repo, another datastore
      row(2, "swamp model method run y"), // this repo
      row(3, "swamp data list"), // another checkout of the same datastore
      row(4, "swamp serve"), // a working directory it cannot read
      row(5, "swamp data get"), // a repo whose config it cannot read
      row(6, "swamp auth whoami"), // in no repo at all
      row(7, `swamp data list --repo-dir ${at("mine")}`), // named, not cwd
    ],
    scopeFor({
      [at("other")]: ["fs|/data/elsewhere"],
      [at("twin")]: ["bucket|bucket|v2"],
      [at("broken")]: undefined,
    }),
    scopeProbe(
      {
        1: at("other", "sub"),
        2: at("mine"),
        3: at("twin"),
        5: at("broken"),
        6: join(resolve("/home"), "me"),
        7: at("other"),
      },
      [at("mine"), at("other"), at("twin"), at("broken")],
    ),
  );
  assertEquals(kept.map((r) => r.pid), [2, 3, 4, 5, 6, 7]);
});

Deno.test("processesInScope: a process whose environment names this repo or a datastore, or cannot be read, counts wherever it runs (swamp-club#5595)", async () => {
  const kept = await processesInScope(
    [
      row(1, "swamp data put x"), // SWAMP_REPO_DIR names this repo
      row(2, "swamp data put y"), // SWAMP_DATASTORE overrides any repo's config
      row(3, "swamp data put z"), // environment unreadable
      row(4, "swamp data put w --datastore s3:bucket/v2"),
      row(5, "swamp data list --repo-dir ../mine"), // relative to its own cwd
      row(6, "swamp data list --repo-dir mine"), // relative, cwd unknown
      row(7, "swamp data list"), // plain process in the other repo: dropped
    ],
    scopeFor({ [at("other")]: ["fs|/data/elsewhere"] }),
    scopeProbe(
      {
        1: at("other"),
        2: at("other"),
        3: at("other"),
        4: at("other"),
        5: at("other"),
        7: at("other"),
      },
      [at("mine"), at("other")],
      {
        1: { SWAMP_REPO_DIR: at("mine") },
        2: { SWAMP_DATASTORE: "s3:bucket/v2" },
        3: undefined,
      },
    ),
  );
  assertEquals(kept.map((r) => r.pid), [1, 2, 3, 4, 5, 6]);
});

Deno.test("processesInScope: a relative --repo-dir is resolved from the process's own working directory, not this one's (swamp-club#5595)", async () => {
  // resolved from this test's cwd, "other" names an unrelated repo
  const decoy = resolve("other");
  const kept = await processesInScope(
    [row(8, "swamp data put x --repo-dir other")],
    scopeFor({ [decoy]: ["fs|/data/elsewhere"] }),
    scopeProbe({ 8: at("mine") }, [at("mine"), decoy]),
  );
  assertEquals(kept.map((r) => r.pid), [8]);
});

Deno.test("processesInScope: an argument value ps cut at a space is unplaced, and a datastore nested in this one's prefix or path overlaps (swamp-club#5595)", async () => {
  const kept = await processesInScope(
    [
      // "--repo-dir /x/My Repo" lists as two words; the cut value names another repo
      row(1, `swamp data put x --repo-dir ${at("other")} Repo`),
      row(2, "swamp data put y"), // a repo whose bucket prefix nests in this one
      row(3, "swamp data put z"), // a filesystem datastore inside this one's
      row(4, "swamp data put w"), // a sibling prefix: does not overlap
    ],
    {
      ...scopeFor({
        [at("other")]: ["fs|/data/elsewhere"],
        [at("nested")]: ["bucket|b|team/v2"],
        [at("inner")]: [`fs|${join(resolve("/data"), "shared", "sub")}`],
        [at("sibling")]: ["bucket|b|teams"],
      }),
      datastoreKeys: new Set([
        "bucket|b|team",
        `fs|${join(resolve("/data"), "shared")}`,
      ]),
    },
    scopeProbe(
      {
        1: at("other"),
        2: at("nested"),
        3: at("inner"),
        4: at("sibling"),
      },
      [at("other"), at("nested"), at("inner"), at("sibling")],
    ),
  );
  assertEquals(kept.map((r) => r.pid), [1, 2, 3]);
});

Deno.test("processesInScope: an extension datastore keyed by its place overlaps a place nested in it by /-segments on every OS, never a sibling", async () => {
  const kept = await processesInScope(
    [
      row(1, "swamp data put x"), // the same tenant's namespace a
      row(2, "swamp data put y"), // namespace b beside it
      row(3, "swamp data put z"), // the whole tenant, which holds a
    ],
    {
      ...scopeFor({
        [at("same")]: ["place|mongodb:h/db/t/a"],
        [at("beside")]: ["place|mongodb:h/db/t/b"],
        [at("tenant")]: ["place|mongodb:h/db/t"],
      }),
      datastoreKeys: new Set(["place|mongodb:h/db/t/a"]),
    },
    scopeProbe(
      { 1: at("same"), 2: at("beside"), 3: at("tenant") },
      [at("same"), at("beside"), at("tenant")],
    ),
  );
  assertEquals(kept.map((r) => r.pid), [1, 3]);
});

Deno.test("otherSwampProcesses: an agent's audit hook, a version check and help write no datastore and are not counted; a writer, and a command that only names audit record, still are (swamp-club#5705)", () => {
  const table = `
  200   100  1000 swamp datastore migrate-v3 revert
  210     1  1000 /Users/u/.local/bin/swamp audit record --from-hook --tool claude
  211     1  1000 deno run -A /src/swamp/main.ts audit record --from-hook
  212     1  1000 swamp --version
  213     1  1000 swamp version
  214     1  1000 swamp help workflow
  220     1  1000 swamp model method run alpha execute
  221     1  1000 swamp workflow run audit record --from-hook
  222     1  1000 swamp audit record
  223     1  1000 swamp --version data list
`;
  const found = otherSwampProcesses(parseProcessTable(table), 200)
    .map((row) => row.pid);
  assertEquals(found, [220, 221, 222, 223]);
});

Deno.test("processesInScope: another repo's replication sidecar on another datastore does not count, placed by its --db; this repo's seed, a seed elsewhere, a twin's sidecar, an unplaced one and a writer here do", async () => {
  const copy = (repo: string, ...rest: string[]) =>
    join(repo, ".swamp", ...rest, "commits.db");
  const sidecar = (pid: number, db: string) =>
    row(pid, `swamp __swamp_v3_replication_supervisor --db ${db}`);
  const kept = await processesInScope(
    [
      sidecar(20, copy(at("other"), "_datastore_v3_copies", "a1")),
      sidecar(
        21,
        copy(
          at("mine"),
          "migrate-v3",
          "main",
          "seed",
          "checkout",
          ".swamp",
          "_datastore_v3_copies",
          "b2",
        ),
      ),
      sidecar(
        22,
        copy(
          at("other"),
          "migrate-v3",
          "main",
          "seed",
          "checkout",
          ".swamp",
          "_datastore_v3_copies",
          "c3",
        ),
      ),
      sidecar(23, copy(at("twin"), "_datastore_v3_copies", "d4")),
      sidecar(24, join(resolve("/tmp"), "nowhere", "commits.db")),
      sidecar(25, copy(at("broken"), "_datastore_v3_copies", "e5")),
      row(26, "swamp model method run y"),
    ],
    scopeFor({
      [at("other")]: ["bucket|bucket|elsewhere"],
      [at("twin")]: ["bucket|bucket|v2"],
      [at("broken")]: undefined,
    }),
    scopeProbe({ 26: at("mine") }, [
      at("mine"),
      at("other"),
      at("twin"),
      at("broken"),
    ]),
  );
  assertEquals(kept.map((r) => r.pid), [21, 22, 23, 24, 25, 26]);
});

Deno.test("processesInScope: on an extension datastore, another repo's sidecar or serve on another place does not count, and one sharing this place does, by --db or by working directory", async () => {
  const sidecar = (pid: number, repo: string) =>
    row(
      pid,
      `swamp __swamp_v3_replication_supervisor --db ${
        join(repo, ".swamp", "_datastore_v3_copies", "k", "commits.db")
      }`,
    );
  const kept = await processesInScope(
    [
      sidecar(30, at("elsewhere")), // another tenant namespace's copy
      row(31, "swamp serve --no-schedule"), // a serve on another place
      sidecar(32, at("sharing")), // a copy of this very datastore
      row(33, "swamp serve --no-schedule"), // a serve on this very datastore
      row(34, "swamp serve --no-schedule"), // a serve on a type never loaded here
    ],
    {
      ...scopeFor({
        [at("elsewhere")]: ["place|mongodb:h/db/t/b"],
        [at("sharing")]: ["place|mongodb:h/db/t/a"],
        [at("othertype")]: ["type|@swamp/s3-datastore"],
      }),
      datastoreKeys: new Set(["place|mongodb:h/db/t/a"]),
    },
    scopeProbe(
      { 31: at("elsewhere"), 33: at("sharing"), 34: at("othertype") },
      [
        at("elsewhere"),
        at("sharing"),
        at("othertype"),
      ],
    ),
  );
  assertEquals(kept.map((r) => r.pid), [32, 33]);
});

const SECRETS = [
  "2d81e02c94eab73bb53cde60142f119ebba30784d1348db55d418494d1203402",
  "340a94af30738e41c35de2729f52ee9d7379ddf3d35918cff58e96255684f5db",
  "hunter2-pw",
  "s3cr3t-value",
  "key-material",
];

Deno.test("describeProcesses: a refusal naming other processes never shows a token, password, secret or key from their command lines", () => {
  const described = describeProcesses([
    {
      pid: 1,
      ppid: 0,
      args: `swamp worker connect ws://h:1 --token w1.${
        SECRETS[0]
      } --server-token wop.${SECRETS[1]} --label pool=w`,
    },
    {
      pid: 2,
      ppid: 0,
      args: `MONGO_PASSWORD=${SECRETS[2]} swamp serve --client-secret=${
        SECRETS[3]
      } --signing-key ${SECRETS[4]}`,
    },
    {
      pid: 3,
      ppid: 0,
      args: `swamp data list --server mongodb://alice:${SECRETS[2]}@h/db`,
    },
  ]);
  for (const secret of SECRETS) {
    assertEquals(described.includes(secret), false, secret);
  }
  assertEquals(described.includes("swamp worker connect"), true);
  assertEquals(described.includes("--label pool=w"), true);
  assertEquals(
    maskSecrets("swamp model method run e1 --input run=echo"),
    "swamp model method run e1 --input run=echo",
  );
});

Deno.test("processesInScope: the macOS working-directory probe names lsof by its full path, so a trimmed PATH still places processes", () => {
  assertEquals(DARWIN_LSOF, "/usr/sbin/lsof");
});

Deno.test("otherSwampProcesses: a connected worker, from the CLI, a source checkout or a daemon, writes no datastore and is not counted; a writer, and a command that only names worker connect, still are", () => {
  const table = `
  200   100  1000 swamp datastore migrate-v3 cutover
  230     1  1000 swamp worker connect wss://orch:4000 --token w1.abc --cache-dir /var/lib/swamp-worker
  231     1  1000 deno run -A /src/swamp/main.ts worker connect wss://orch:4000
  232     1     0 /usr/local/bin/swamp worker connect --token-file /etc/swamp/worker.token
  240     1  1000 swamp model method run alpha execute
  241     1  1000 swamp workflow run worker connect
  242     1  1000 swamp worker verify wss://orch:4000
  243     1  1000 swamp serve --repo-dir /srv/repo
`;
  const found = otherSwampProcesses(parseProcessTable(table), 200)
    .map((row) => row.pid);
  assertEquals(found, [240, 241, 242, 243]);
});

Deno.test("withoutOtherDenoPrograms: a deno main.ts counts as swamp only beside swamp's own deno.json; another project's, one with none and an unnamed one do not; an unplaced one does (swamp-club#5738)", async () => {
  const swamp = at("swamp");
  const other = at("other");
  const bare = at("bare");
  const unnamed = at("unnamed");
  const locked = at("locked");
  const files: Record<string, string | undefined> = {
    [join(swamp, "main.ts")]: "",
    [join(swamp, "deno.json")]: JSON.stringify({ name: "@swamp/cli" }),
    [join(other, "main.ts")]: "",
    [join(other, "deno.json")]: JSON.stringify({ name: "@acme/generator" }),
    [join(bare, "main.ts")]: "",
    [join(unnamed, "main.ts")]: "",
    [join(unnamed, "deno.json")]: JSON.stringify({ tasks: {} }),
    [join(locked, "main.ts")]: "",
    [join(locked, "deno.json")]: undefined,
  };
  const cwds: Record<number, string> = {
    31: other,
    32: bare,
    34: swamp,
    39: other,
    40: bare,
  };
  const probe = {
    cwdOf: (pid: number) => Promise.resolve(cwds[pid]),
    envOf: () => Promise.resolve({}),
    realPath: (path: string) => Promise.resolve(path),
    isFile: (path: string) => Promise.resolve(path in files),
    readText: (path: string) => Promise.resolve(files[path]),
  };
  const kept = await withoutOtherDenoPrograms([
    row(30, `deno run -A ${join(swamp, "main.ts")} data list`),
    row(31, "deno run --allow-read main.ts generate-models"),
    row(32, "deno run -A main.ts"),
    row(33, `deno run -A ${join(unnamed, "main.ts")}`),
    row(34, "deno run -A main.ts serve"),
    row(35, "deno run -A main.ts behavior run x"),
    row(36, `deno run -A ${join(at("gone"), "main.ts")}`),
    row(37, `deno run -A ${join(locked, "main.ts")}`),
    row(38, "/usr/local/bin/swamp workflow run nightly"),
    // a compiled swamp naming a main.ts beside another package's deno.json
    row(39, "/usr/local/bin/swamp model run gen --input entry=main.ts"),
    row(40, "swamp extension fmt main.ts"),
  ], probe);
  assertEquals(kept.map((r) => r.pid), [30, 34, 35, 36, 37, 38, 39, 40]);
});
