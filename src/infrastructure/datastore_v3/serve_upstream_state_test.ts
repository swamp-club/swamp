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

import { assert, assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { UserError } from "../../domain/errors.ts";
import {
  SERVE_COPY_REPLACED_CODE,
  SERVE_UPSTREAM_STATE_SCHEMA_NEWER_CODE,
  SERVE_UPSTREAM_STATE_SCHEMA_VERSION,
  ServeCopyReplacedError,
  ServeUpstreamState,
} from "./serve_upstream_state.ts";

async function withTempDir(
  fn: (dir: string) => Promise<void> | void,
): Promise<void> {
  const tempDir = await Deno.makeTempDir({ prefix: "swamp-serve-state-" });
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

/** takes a file back to the schema before acknowledgements were kept */
const UNDO_ACKNOWLEDGEMENTS = `DROP TABLE acknowledged; DROP TABLE repair;
  ALTER TABLE copy DROP COLUMN repairs;
  ALTER TABLE copy DROP COLUMN acks_from;
  ALTER TABLE copy DROP COLUMN first_read_done;`;

Deno.test("ServeUpstreamState: starts at cursor 0 with no serve heads", async () => {
  await withTempDir((dir) => {
    const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
    try {
      assertEquals(state.feedCursor(), 0);
      assertEquals(state.serveHead("", "model/a"), 0);
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState: the feed cursor and serve heads never move back", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    const state = ServeUpstreamState.open(path);
    try {
      state.advanceFeedCursor(7);
      state.advanceFeedCursor(3);
      state.recordServeHead("", "model/a", 5);
      state.recordServeHead("", "model/a", 2);
      state.recordServeHead("ns", "model/a", 9);
      assertEquals(state.feedCursor(), 7);
      assertEquals(state.serveHead("", "model/a"), 5);
      assertEquals(state.serveHead("ns", "model/a"), 9);
    } finally {
      state.close();
    }
    const reopened = ServeUpstreamState.open(path);
    try {
      assertEquals(reopened.feedCursor(), 7);
      assertEquals(reopened.serveHead("", "model/a"), 5);
    } finally {
      reopened.close();
    }
  });
});

Deno.test("ServeUpstreamState: refuses a negative or fractional value", async () => {
  await withTempDir((dir) => {
    const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
    try {
      assertThrows(() => state.advanceFeedCursor(-1));
      assertThrows(() => state.recordServeHead("", "model/a", 1.5));
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState: refuses a file from a newer schema", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version=${SERVE_UPSTREAM_STATE_SCHEMA_VERSION + 1}`);
    db.close();
    const error = assertThrows(
      () => ServeUpstreamState.open(path),
      UserError,
    );
    assertEquals(error.code, SERVE_UPSTREAM_STATE_SCHEMA_NEWER_CODE);
  });
});

Deno.test("ServeUpstreamState: the first caller stamp wins, and a reset forgets the old caller's view until it finishes", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    const state = ServeUpstreamState.open(path);
    try {
      assertEquals(state.caller(), undefined);
      assertEquals(state.stampCaller("aaa"), {
        fingerprint: "aaa",
        resetting: false,
      });
      assertEquals(state.stampCaller("bbb"), {
        fingerprint: "aaa",
        resetting: false,
      });
      state.advanceFeedCursor(7);
      state.recordServeHead("", "model/a", 5);

      state.beginCallerReset();
      assertEquals(state.caller(), { fingerprint: "aaa", resetting: true });
      assertEquals(state.feedCursor(), 0);
      assertEquals(state.serveHead("", "model/a"), 0);
    } finally {
      state.close();
    }
    const reopened = ServeUpstreamState.open(path);
    try {
      assertEquals(reopened.stampCaller("bbb"), {
        fingerprint: "aaa",
        resetting: true,
      });
      reopened.finishCallerReset("bbb");
      assertEquals(reopened.caller(), { fingerprint: "bbb", resetting: false });
    } finally {
      reopened.close();
    }
  });
});

Deno.test("ServeUpstreamState.firstReadDone: false until the feed's last page is applied, true from then on, and false again after a caller reset", async () => {
  await withTempDir((dir) => {
    const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
    try {
      assertEquals(state.firstReadDone(), false);
      state.recordBaseLoaded(2, []);
      state.advanceFeedCursor(3);
      assertEquals(state.firstReadDone(), false);
      state.advanceFeedCursor(4, undefined, undefined, undefined, true);
      assertEquals(state.firstReadDone(), true);
      state.advanceFeedCursor(5);
      assertEquals(state.firstReadDone(), true);
      state.beginCallerReset();
      assertEquals(state.firstReadDone(), false);
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState.firstReadDone: an empty datastore's one page finishes the first read, and a page a base load overtook does not", async () => {
  await withTempDir((dir) => {
    const empty = ServeUpstreamState.open(join(dir, "empty.db"));
    try {
      empty.advanceFeedCursor(0, undefined, undefined, undefined, true);
      assertEquals(empty.firstReadDone(), true);
    } finally {
      empty.close();
    }
    const overtaken = ServeUpstreamState.open(join(dir, "overtaken.db"));
    try {
      overtaken.recordBaseLoaded(7, []);
      assertEquals(
        overtaken.advanceFeedCursor(3, undefined, 0, undefined, true),
        false,
      );
      assertEquals(overtaken.firstReadDone(), false);
    } finally {
      overtaken.close();
    }
  });
});

Deno.test("ServeUpstreamState: a file at schema version 8 counts its first read as done only when it has read the feed", async () => {
  await withTempDir((dir) => {
    for (const read of [true, false]) {
      const path = join(dir, `read-${read}.db`);
      const made = ServeUpstreamState.open(path);
      if (read) made.advanceFeedCursor(3);
      made.close();
      const db = new DatabaseSync(path);
      db.exec(
        `ALTER TABLE copy DROP COLUMN first_read_done;
         PRAGMA user_version = 8;`,
      );
      db.close();
      const migrated = ServeUpstreamState.open(path);
      try {
        assertEquals(migrated.firstReadDone(), read);
      } finally {
        migrated.close();
      }
    }
  });
});

const ANCHOR_A = {
  namespace: "",
  partition: "model/a",
  seq: 3,
  txnId: "txn-a3",
};
const ANCHOR_B = {
  namespace: "",
  partition: "model/b",
  seq: 1,
  txnId: "txn-b1",
};

Deno.test("ServeUpstreamState.feedAnchor: recorded with the cursor, kept by a page without commits, never moved back", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    const state = ServeUpstreamState.open(path);
    try {
      assertEquals(state.feedAnchor(), undefined);
      state.advanceFeedCursor(4, ANCHOR_A);
      assertEquals(state.feedAnchor(), ANCHOR_A);
      state.advanceFeedCursor(6);
      assertEquals(state.feedCursor(), 6);
      assertEquals(state.feedAnchor(), ANCHOR_A);
      state.advanceFeedCursor(5, ANCHOR_B);
      assertEquals(state.feedCursor(), 6);
      assertEquals(state.feedAnchor(), ANCHOR_A);
      state.advanceFeedCursor(8, ANCHOR_B);
      assertEquals(state.feedAnchor(), ANCHOR_B);
    } finally {
      state.close();
    }
    const reopened = ServeUpstreamState.open(path);
    try {
      assertEquals(reopened.feedCursor(), 8);
      assertEquals(reopened.feedAnchor(), ANCHOR_B);
    } finally {
      reopened.close();
    }
  });
});

Deno.test("ServeUpstreamState.feedAnchor: a caller reset forgets it and the log id with the cursor", async () => {
  await withTempDir((dir) => {
    const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
    try {
      state.stampCaller("aaa");
      state.advanceFeedCursor(4, ANCHOR_A);
      state.recordServeLogId("log-a");
      state.beginCallerReset();
      assertEquals(state.feedAnchor(), undefined);
      assertEquals(
        state.serveLogId(),
        undefined,
        "the reset copy follows none",
      );
      assertEquals(state.feedCursor(), 0);
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState: a file at schema version 1 keeps its cursor and has no anchor", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE feed (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       cursor INTEGER NOT NULL
     );
     CREATE TABLE serve_heads (
       namespace TEXT NOT NULL,
       partition TEXT NOT NULL,
       seq INTEGER NOT NULL,
       PRIMARY KEY (namespace, partition)
     );
     CREATE TABLE caller (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       fingerprint TEXT NOT NULL,
       resetting INTEGER NOT NULL DEFAULT 0
     );
     INSERT INTO feed (id, cursor) VALUES (1, 7);
     PRAGMA user_version=1;`);
    db.close();
    const state = ServeUpstreamState.open(path);
    try {
      assertEquals(state.feedCursor(), 7);
      assertEquals(state.feedAnchor(), undefined);
      assertEquals(state.copyId().length, 32, "the upgrade gave it an id");
      state.advanceFeedCursor(9, ANCHOR_A);
      assertEquals(state.feedAnchor(), ANCHOR_A);
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState.copyId: random per file, kept across a reopen", async () => {
  await withTempDir((dir) => {
    const copyDir = join(dir, "serve-1");
    const path = join(copyDir, "serve_upstream.db");
    const state = ServeUpstreamState.open(path);
    let id: string;
    try {
      id = state.copyId();
      assertEquals(/^[0-9a-f]{32}$/.test(id), true, id);
    } finally {
      state.close();
    }
    const reopened = ServeUpstreamState.open(path);
    try {
      assertEquals(reopened.copyId(), id);
    } finally {
      reopened.close();
    }
    Deno.renameSync(copyDir, join(dir, "serve-1.moved"));
    const fresh = ServeUpstreamState.open(path);
    try {
      assert(fresh.copyId() !== id);
    } finally {
      fresh.close();
    }
  });
});

Deno.test("ServeUpstreamState.recordServeLogId: the first log recorded stays", async () => {
  await withTempDir((dir) => {
    const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
    try {
      assertEquals(state.serveLogId(), undefined);
      assertEquals(state.recordServeLogId("log-a"), "log-a");
      assertEquals(state.recordServeLogId("log-b"), "log-a");
      assertEquals(state.serveLogId(), "log-a");
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState.recordBaseLoaded: the feed reads on from exactly the point, the anchor is forgotten and the base's point recorded (swamp-club#4006)", async () => {
  await withTempDir((dir) => {
    const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
    try {
      assertEquals(state.basePoint(), 0);
      state.advanceFeedCursor(12, {
        namespace: "",
        partition: "model/a",
        seq: 3,
        txnId: "t",
      });
      state.recordBaseLoaded(9, [
        { namespace: "", partition: "model/a", seq: 2 },
      ]);
      assertEquals(state.feedCursor(), 9);
      assertEquals(state.feedAnchor(), undefined);
      assertEquals(state.basePoint(), 9);
      assertEquals(state.serveHead("", "model/a"), 2);

      assertEquals(state.advanceFeedCursor(15, undefined, 0), false);
      assertEquals(state.feedCursor(), 9);
      assertEquals(state.advanceFeedCursor(15, undefined, 9), true);
      assertEquals(state.feedCursor(), 15);

      state.beginCallerReset();
      assertEquals(state.basePoint(), 0);
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState.recordAccessSeen: the first access seen is the one the copy was built under (swamp-club#4089)", async () => {
  await withTempDir((dir) => {
    const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
    try {
      assertEquals(state.access(), {});
      assertEquals(state.recordAccessSeen("a1"), { built: "a1", seen: "a1" });
      assertEquals(state.recordAccessSeen("b2"), { built: "a1", seen: "b2" });
      assertEquals(state.access(), { built: "a1", seen: "b2" });
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState: a reset forgets the access, takes a new copy id, and an access reset records its time (swamp-club#4089)", async () => {
  await withTempDir((dir) => {
    const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
    try {
      state.stampCaller("token-a");
      state.recordAccessSeen("a1");
      state.recordAccessSeen("b2");
      const id = state.copyId();
      state.beginCallerReset();
      assertEquals(state.access(), {});
      assert(state.copyId() !== id, "a reset copy is another view");
      state.finishCallerReset("token-a", 1_000);
      assertEquals(state.caller(), {
        fingerprint: "token-a",
        resetting: false,
      });
      assertEquals(state.access(), { resetAt: 1_000 });
      assertEquals(state.recordAccessSeen("b2"), {
        built: "b2",
        seen: "b2",
        resetAt: 1_000,
      });
      state.beginCallerReset();
      state.finishCallerReset("token-b");
      assertEquals(state.access(), { resetAt: 1_000 });
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState: a file at schema version 3 upgrades with no access recorded (swamp-club#4089)", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    const made = ServeUpstreamState.open(path);
    const id = made.copyId();
    made.close();
    const db = new DatabaseSync(path);
    db.exec(`${UNDO_ACKNOWLEDGEMENTS} DROP TABLE contact;
       ALTER TABLE copy DROP COLUMN access_built;
       ALTER TABLE copy DROP COLUMN access_seen;
       ALTER TABLE copy DROP COLUMN access_reset_at;
       PRAGMA user_version=3;`);
    db.close();
    const state = ServeUpstreamState.open(path);
    try {
      assertEquals(state.copyId(), id);
      assertEquals(state.access(), {});
      assertEquals(state.recordAccessSeen("a1"), { built: "a1", seen: "a1" });
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState.recordAccessSeen: a mismatch sticks until a reset, so replies that alternate never hide it (swamp-club#4089)", async () => {
  await withTempDir((dir) => {
    const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
    try {
      state.stampCaller("token-a");
      state.recordAccessSeen("a1");
      assertEquals(state.recordAccessSeen("b2").seen, "b2");
      assertEquals(state.recordAccessSeen("a1"), { built: "a1", seen: "b2" });
      assertEquals(state.recordAccessSeen("c3").seen, "b2");
      state.beginCallerReset();
      state.finishCallerReset("token-a", 1_000);
      assertEquals(state.recordAccessSeen("a1"), {
        built: "a1",
        seen: "a1",
        resetAt: 1_000,
      });
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState: a handle refuses to record its catch-up into a copy another handle reset since it opened (swamp-club#4089)", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    const stale = ServeUpstreamState.open(path);
    const resetter = ServeUpstreamState.open(path);
    try {
      stale.stampCaller("token-a");
      stale.advanceFeedCursor(3, ANCHOR_A);
      resetter.beginCallerReset();
      resetter.finishCallerReset("token-a", 1_000);
      const refused = [
        () => stale.advanceFeedCursor(9, ANCHOR_A),
        () => stale.recordServeHead("", "p", 9),
        () => stale.recordBaseLoaded(9, []),
        () => stale.recordServeLogId("log-a"),
        () => stale.recordAccessSeen("a1"),
      ];
      for (const write of refused) {
        const error = assertThrows(write, ServeCopyReplacedError);
        assertEquals(error.code, SERVE_COPY_REPLACED_CODE);
      }
      assertEquals(resetter.feedCursor(), 0);
      assertEquals(resetter.serveHead("", "p"), 0);
      assertEquals(resetter.serveLogId(), undefined);
      assertEquals(resetter.access(), { resetAt: 1_000 });
      assert(resetter.advanceFeedCursor(2, ANCHOR_A));
      assertEquals(resetter.feedCursor(), 2);
    } finally {
      stale.close();
      resetter.close();
    }
    const reopened = ServeUpstreamState.open(path);
    try {
      assert(reopened.advanceFeedCursor(4, ANCHOR_A));
    } finally {
      reopened.close();
    }
  });
});

Deno.test("ServeUpstreamState.recordAccessSeen: a copy that read the feed before any access was recorded is rebuilt once (swamp-club#4089)", async () => {
  await withTempDir((dir) => {
    const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
    try {
      state.advanceFeedCursor(5, ANCHOR_A);
      assertEquals(state.recordAccessSeen("a1"), { built: "", seen: "a1" });
      state.beginCallerReset();
      state.finishCallerReset("token-a", 1_000);
      assertEquals(state.recordAccessSeen("a1"), {
        built: "a1",
        seen: "a1",
        resetAt: 1_000,
      });
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState: a handle opened while another resets the copy records nothing, and one opened after records again (swamp-club#4089)", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    const resetter = ServeUpstreamState.open(path);
    try {
      resetter.stampCaller("token-a");
      resetter.beginCallerReset();
      // Opened between the reset's start and its end: the copy's files may
      // be the ones the reset removes.
      const during = ServeUpstreamState.open(path);
      try {
        assertThrows(
          () => during.advanceFeedCursor(4, ANCHOR_A),
          ServeCopyReplacedError,
        );
        assertThrows(
          () => during.recordAccessSeen("a1"),
          ServeCopyReplacedError,
        );
      } finally {
        during.close();
      }
      resetter.finishCallerReset("token-a", 1_000);
      assertEquals(resetter.feedCursor(), 0);
      const after = ServeUpstreamState.open(path);
      try {
        assert(after.advanceFeedCursor(4, ANCHOR_A));
      } finally {
        after.close();
      }
    } finally {
      resetter.close();
    }
  });
});

Deno.test("ServeUpstreamState.recordContact: the last contact and serve's clock offset persist, and a contact with no measurement keeps the offset (swamp-club#4195)", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    const state = ServeUpstreamState.open(path);
    try {
      assertEquals(state.lastContact(), undefined);
      state.recordContact(new Date("2026-10-30T10:00:00.000Z"), 1500.4);
      state.recordContact(new Date("2026-10-30T11:00:00.000Z"), undefined);
    } finally {
      state.close();
    }
    const reopened = ServeUpstreamState.open(path);
    try {
      assertEquals(reopened.lastContact(), {
        at: "2026-10-30T11:00:00.000Z",
        clockOffsetMs: 1500,
      });
    } finally {
      reopened.close();
    }
  });
});

Deno.test("ServeUpstreamState: a file at schema version 4 upgrades with no contact recorded (swamp-club#4195)", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    ServeUpstreamState.open(path).close();
    const db = new DatabaseSync(path);
    db.exec(
      `${UNDO_ACKNOWLEDGEMENTS} DROP TABLE contact; PRAGMA user_version=4;`,
    );
    db.close();
    const state = ServeUpstreamState.open(path);
    try {
      assertEquals(state.lastContact(), undefined);
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState.initiator: unseen until recorded, kept across a reopen and an access reset, forgotten when the token changes", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    const state = ServeUpstreamState.open(path);
    try {
      state.stampCaller("token-a");
      assertEquals(state.initiator(), undefined);
      state.recordInitiator({ kind: "checked", principal: "user:alice" });
      assertEquals(state.initiator(), {
        kind: "checked",
        principal: "user:alice",
      });
      // an access reset keeps the caller's token, so keeps what serve said
      state.beginCallerReset();
      state.finishCallerReset("token-a", 1_000);
      assertEquals(state.initiator(), {
        kind: "checked",
        principal: "user:alice",
      });
    } finally {
      state.close();
    }
    const reopened = ServeUpstreamState.open(path);
    try {
      assertEquals(reopened.initiator(), {
        kind: "checked",
        principal: "user:alice",
      });
      reopened.recordInitiator({ kind: "not-checked" });
      assertEquals(reopened.initiator(), { kind: "not-checked" });
      // a reset cut short and run again still forgets it for the new token
      reopened.beginCallerReset();
      reopened.beginCallerReset();
      reopened.finishCallerReset("token-b");
      assertEquals(reopened.initiator(), undefined);
    } finally {
      reopened.close();
    }
  });
});

Deno.test("ServeUpstreamState: a file from before run initiators upgrades with no initiator recorded", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    ServeUpstreamState.open(path).close();
    const db = new DatabaseSync(path);
    db.exec(`${UNDO_ACKNOWLEDGEMENTS} DROP TABLE initiator`);
    db.exec(
      `PRAGMA user_version = 5`,
    );
    db.close();
    const state = ServeUpstreamState.open(path);
    try {
      assertEquals(state.initiator(), undefined);
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState: a repair resets the feed to the loaded base with no anchor, sets serve's head, and fences a catch-up that read before it (swamp-club#4581)", async () => {
  await withTempDir((dir) => {
    const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
    try {
      state.recordBaseLoaded(4, []);
      state.advanceFeedCursor(9, {
        namespace: "",
        partition: "model/a",
        seq: 6,
        txnId: "orphan",
      });
      state.recordServeHead("", "model/a", 8);
      const before = state.repairs();
      const repair = {
        namespace: "",
        partition: "model/a",
        fromSeq: 5,
        serveHead: 7,
        since: 1000,
      };

      state.beginRepair(repair);
      assertEquals(state.pendingRepair(), repair);
      assertEquals(state.feedCursor(), 9, "noting moves nothing");
      // a catch-up that read before the repair began
      assertEquals(state.advanceFeedCursor(12, undefined, 4, before), false);
      state.resetFeedForRepair();
      assertEquals(state.pendingRepair(), { ...repair, dropped: true });
      assertEquals(state.feedCursor(), 4);
      assertEquals(state.feedAnchor(), undefined);
      assertEquals(state.serveHead("", "model/a"), 7);
      // a reset is applied once, even when asked again
      state.advanceFeedCursor(5, undefined, 4, state.repairs());
      state.resetFeedForRepair();
      assertEquals(state.feedCursor(), 5);
      state.finishRepair();
      assertEquals(state.pendingRepair(), undefined);
    } finally {
      state.close();
    }
  });
});

Deno.test("ServeUpstreamState: acknowledged commits are kept per partition, and a copy that read the feed before they were kept says since when (swamp-club#4581)", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    const fresh = ServeUpstreamState.open(join(dir, "fresh.db"));
    try {
      fresh.recordAcknowledged("", "model/a", "t1", 10_000_000_000_000);
      fresh.recordAcknowledged("", "model/b", "t2", 10_000_000_000_000);
      assertEquals([...fresh.acknowledged("", "model/a")], ["t1"]);
      assertEquals(fresh.acknowledgedFrom(), undefined);
    } finally {
      fresh.close();
    }
    const state = ServeUpstreamState.open(path);
    state.advanceFeedCursor(3);
    state.close();
    // the file as the release before acknowledgements were kept left it
    const db = new DatabaseSync(path);
    db.exec(
      `${UNDO_ACKNOWLEDGEMENTS}
       PRAGMA user_version = 6;`,
    );
    db.close();
    const before = Date.now();
    const migrated = ServeUpstreamState.open(path);
    try {
      const from = migrated.acknowledgedFrom();
      assert(from !== undefined && from >= before - 1000, String(from));
      assertEquals(migrated.feedCursor(), 3);
    } finally {
      migrated.close();
    }
  });
});

Deno.test("ServeUpstreamState: a repair note keeps what the dropped commits touched, and a note from before the scope was kept reads back without one (swamp-club#5127)", async () => {
  await withTempDir((dir) => {
    const path = join(dir, "serve_upstream.db");
    const state = ServeUpstreamState.open(path);
    const repair = {
      namespace: "",
      partition: "model/a",
      fromSeq: 5,
      serveHead: 7,
      since: 1000,
      scope: {
        keys: ["data/t/1/a/1/raw", "data/t/1/a/latest"],
        names: ["a"],
        minCursor: 40,
      },
    };
    try {
      state.beginRepair(repair);
      assertEquals(state.pendingRepair(), repair);
      state.resetFeedForRepair();
      assertEquals(state.pendingRepair(), { ...repair, dropped: true });
    } finally {
      state.close();
    }
    // a note file from before the scope columns existed
    const db = new DatabaseSync(path);
    db.exec(
      `ALTER TABLE repair DROP COLUMN min_cursor;
       ALTER TABLE repair DROP COLUMN scope;
       ALTER TABLE copy DROP COLUMN first_read_done;
       PRAGMA user_version = 7;`,
    );
    db.close();
    const migrated = ServeUpstreamState.open(path);
    try {
      const { scope: _scope, ...unscoped } = repair;
      assertEquals(migrated.pendingRepair(), { ...unscoped, dropped: true });
    } finally {
      migrated.close();
    }
  });
});
