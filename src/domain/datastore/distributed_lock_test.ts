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

import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "@std/assert";
import { errorPaths, markErrorPaths, UserError } from "../errors.ts";
import {
  type DistributedLock,
  explainAncestorLockTimeout,
  LockHeldByParentRunError,
  type LockInfo,
  lockStillNames,
  LockTimeoutError,
  toCoreLockTimeoutError,
  withCoreLockErrors,
} from "./distributed_lock.ts";

Deno.test("LockTimeoutError: includes holder info when available", () => {
  const error = new LockTimeoutError(
    ".datastore.lock",
    {
      holder: "paul@pauls-macbook",
      hostname: "pauls-macbook",
      pid: 12345,
      acquiredAt: "2026-03-10T12:00:00.000Z",
      ttlMs: 30000,
    },
    60000,
  );

  assertEquals(error.name, "LockTimeoutError");
  assertStringIncludes(error.message, "paul@pauls-macbook");
  assertStringIncludes(error.message, "12345");
  assertStringIncludes(error.message, "60000");
  assertEquals(error.lockKey, ".datastore.lock");
  assertEquals(error.waitedMs, 60000);
  assertEquals(error.holder?.pid, 12345);
});

Deno.test("LockTimeoutError: works without holder info", () => {
  const error = new LockTimeoutError(
    ".datastore.lock",
    null,
    5000,
  );

  assertEquals(error.name, "LockTimeoutError");
  assertStringIncludes(error.message, ".datastore.lock");
  assertStringIncludes(error.message, "5000");
  assertEquals(error.holder, null);
});

Deno.test("LockTimeoutError: is an instance of Error and UserError", () => {
  const error = new LockTimeoutError("key", null, 1000);
  assertEquals(error instanceof Error, true);
  assertEquals(error instanceof UserError, true);
  assertEquals(error instanceof LockTimeoutError, true);
});

Deno.test("LockTimeoutError: global lock key includes namespace hint", () => {
  const error = new LockTimeoutError(".datastore.lock", null, 5000);
  assertStringIncludes(error.message, "swamp datastore namespace set");
  assertStringIncludes(error.message, "swamp datastore namespace migrate");
});

Deno.test("LockTimeoutError: filesystem full path omits namespace hint (display keys only)", () => {
  const error = new LockTimeoutError(
    "/home/user/.swamp/.datastore.lock",
    null,
    5000,
  );
  assertEquals(error.message.includes("namespace set"), false);
});

Deno.test("LockTimeoutError: namespaced display key omits namespace hint", () => {
  const error = new LockTimeoutError("infra/.datastore.lock", null, 5000);
  assertEquals(error.message.includes("namespace set"), false);
});

Deno.test("LockTimeoutError: namespaced filesystem path omits namespace hint", () => {
  const error = new LockTimeoutError(
    "/home/user/.swamp/infra/.datastore.lock",
    null,
    5000,
  );
  assertEquals(error.message.includes("namespace set"), false);
});

class ExtensionLockTimeoutError extends Error {
  override readonly name = "LockTimeoutError";
  readonly code = "LOCK_TIMEOUT" as const;
  readonly retryable = true as const;

  constructor(
    public readonly lockKey: string,
    public readonly holder: LockInfo | null,
    public readonly waitedMs: number,
  ) {
    super(`Lock "${lockKey}" [extension] — timed out after ${waitedMs}ms`);
  }
}

const HOLDER: LockInfo = {
  holder: "sam@host",
  hostname: "host",
  pid: 4242,
  acquiredAt: "2026-09-28T12:00:00.000Z",
  ttlMs: 30000,
};

Deno.test("toCoreLockTimeoutError: returns a core LockTimeoutError unchanged", () => {
  const original = new LockTimeoutError("k", null, 10);
  assertStrictEquals(toCoreLockTimeoutError(original), original);
});

Deno.test("toCoreLockTimeoutError: translates an extension LOCK_TIMEOUT error", () => {
  const original = new ExtensionLockTimeoutError("data/m/.lock", HOLDER, 6484);
  const translated = toCoreLockTimeoutError(original);

  assertInstanceOf(translated, LockTimeoutError);
  assertInstanceOf(translated, UserError);
  assertEquals(translated.code, "lock_timeout");
  assertEquals(translated.lockKey, "data/m/.lock");
  assertEquals(translated.holder, HOLDER);
  assertEquals(translated.waitedMs, 6484);
  assertStringIncludes(translated.message, "sam@host");
  assertStringIncludes(translated.message, "6484ms");
  assertStrictEquals(translated.cause, original);
});

Deno.test("toCoreLockTimeoutError: matches the code in any case", () => {
  const translated = toCoreLockTimeoutError({
    code: "Lock_Timeout",
    lockKey: "k",
    waitedMs: 5,
    holder: null,
  });
  assertInstanceOf(translated, LockTimeoutError);
});

Deno.test("toCoreLockTimeoutError: translated global lock key keeps the namespace hint", () => {
  const translated = toCoreLockTimeoutError(
    new ExtensionLockTimeoutError(".datastore.lock", null, 60000),
  );
  assertInstanceOf(translated, LockTimeoutError);
  assertStringIncludes(translated.message, "swamp datastore namespace set");
});

Deno.test("toCoreLockTimeoutError: keeps the original message when lock fields are missing", () => {
  const original = Object.assign(new Error("backend gave up waiting"), {
    code: "LOCK_TIMEOUT",
  });
  const translated = toCoreLockTimeoutError(original);

  assertInstanceOf(translated, LockTimeoutError);
  assertEquals(translated.message, "backend gave up waiting");
  assertEquals(translated.code, "lock_timeout");
});

Deno.test("toCoreLockTimeoutError: drops a malformed holder", () => {
  const translated = toCoreLockTimeoutError({
    code: "LOCK_TIMEOUT",
    lockKey: "k",
    waitedMs: 5,
    holder: { holder: 7 },
  });
  assertInstanceOf(translated, LockTimeoutError);
  assertEquals(translated.holder, null);
});

Deno.test("toCoreLockTimeoutError: returns null for unrelated errors", () => {
  assertEquals(toCoreLockTimeoutError(new Error("boom")), null);
  assertEquals(
    toCoreLockTimeoutError(new UserError("nope", "timeout")),
    null,
  );
  assertEquals(toCoreLockTimeoutError("LOCK_TIMEOUT"), null);
  assertEquals(toCoreLockTimeoutError(null), null);
});

function fakeLock(overrides: Partial<DistributedLock>): DistributedLock {
  return {
    acquire: () => Promise.resolve(),
    release: () => Promise.resolve(),
    withLock: (fn) => fn(),
    inspect: () => Promise.resolve(null),
    forceRelease: () => Promise.resolve(false),
    ...overrides,
  };
}

Deno.test("withCoreLockErrors: acquire rejects with the core LockTimeoutError", async () => {
  const lock = withCoreLockErrors(fakeLock({
    acquire: () =>
      Promise.reject(new ExtensionLockTimeoutError("k", HOLDER, 3000)),
  }));

  const error = await assertRejects(() => lock.acquire(), LockTimeoutError);
  assertEquals(error.code, "lock_timeout");
});

Deno.test("withCoreLockErrors: withLock rejects with the core LockTimeoutError", async () => {
  const lock = withCoreLockErrors(fakeLock({
    withLock: () =>
      Promise.reject(new ExtensionLockTimeoutError("k", null, 3000)),
  }));

  await assertRejects(
    () => lock.withLock(() => Promise.resolve("never")),
    LockTimeoutError,
  );
});

Deno.test("withCoreLockErrors: passes other errors through unchanged", async () => {
  const original = new Error("network down");
  const lock = withCoreLockErrors(fakeLock({
    acquire: () => Promise.reject(original),
  }));

  const error = await assertRejects(() => lock.acquire());
  assertStrictEquals(error, original);
});

Deno.test("withCoreLockErrors: delegates release, inspect, forceRelease and withLock results", async () => {
  const calls: string[] = [];
  const lock = withCoreLockErrors(fakeLock({
    release: () => {
      calls.push("release");
      return Promise.resolve();
    },
    inspect: () => {
      calls.push("inspect");
      return Promise.resolve(HOLDER);
    },
    forceRelease: (nonce) => {
      calls.push(`forceRelease:${nonce}`);
      return Promise.resolve(true);
    },
  }));

  await lock.release();
  assertEquals(await lock.inspect(), HOLDER);
  assertEquals(await lock.forceRelease("n-1"), true);
  assertEquals(await lock.withLock(() => Promise.resolve(42)), 42);
  assertEquals(calls, ["release", "inspect", "forceRelease:n-1"]);
});

const held = (over: Partial<LockInfo> = {}): LockInfo => ({
  holder: "sam@host",
  hostname: "host",
  pid: 100,
  acquiredAt: "2026-10-13T00:00:00.000Z",
  ttlMs: 30_000,
  nonce: "n1",
  ...over,
});

Deno.test("lockStillNames: true while the lock names the holder it named when taken", () => {
  assertEquals(lockStillNames(held(), held()), true);
  // A heartbeat moves acquiredAt; a backend may write pid 0 throughout.
  assertEquals(
    lockStillNames(
      held({ acquiredAt: "2026-10-13T00:01:00.000Z" }),
      held(),
    ),
    true,
  );
  assertEquals(lockStillNames(held({ pid: 0 }), held({ pid: 0 })), true);
});

Deno.test("lockStillNames: false for a lock that is gone, being written, or names another holder", () => {
  assertEquals(lockStillNames(null, held()), false);
  assertEquals(lockStillNames(held({ holderUnknown: true }), held()), false);
  assertEquals(lockStillNames(held({ pid: 101 }), held()), false);
  assertEquals(
    lockStillNames(held({ hostname: "other", holder: "sam@other" }), held()),
    false,
  );
  assertEquals(lockStillNames(held({ holder: "kim@host" }), held()), false);
});

Deno.test("lockStillNames: a new hold by the same process is not the hold that was taken", () => {
  assertEquals(lockStillNames(held({ nonce: "n2" }), held()), false);
  // A backend that writes no nonce is compared on holder, hostname and pid.
  assertEquals(
    lockStillNames(held({ nonce: undefined }), held({ nonce: undefined })),
    true,
  );
  assertEquals(lockStillNames(held({ nonce: undefined }), held()), true);
});

Deno.test("LockHeldByParentRunError: names the behavior, the holder and what to do instead", () => {
  const error = new LockHeldByParentRunError({
    modelType: "@acme/thing",
    modelId: "id-1",
    behaviorName: "my-thing",
    holderPid: 4242,
  });

  assertEquals(error.name, "LockHeldByParentRunError");
  assertEquals(error.code, "lock_held_by_parent_run");
  assertInstanceOf(error, UserError);
  assertEquals(error instanceof LockTimeoutError, false);
  assertStringIncludes(error.message, '"my-thing"');
  assertStringIncludes(error.message, "4242");
  assertStringIncludes(error.message, "context.runModel");
  assertStringIncludes(error.message, "workflow step of its own");
});

Deno.test("LockHeldByParentRunError: falls back to the type and id without a name", () => {
  const error = new LockHeldByParentRunError({
    modelType: "@acme/thing",
    modelId: "id-1",
    holderPid: 4242,
  });
  assertStringIncludes(error.message, "@acme/thing/id-1");
});

Deno.test("explainAncestorLockTimeout: keeps the timeout's fields and marked paths", () => {
  const timeout = markErrorPaths(
    new LockTimeoutError("/data/x/.lock", null, 1000),
    ["/data/x/.lock"],
  );

  const explained = explainAncestorLockTimeout(timeout, 4242);

  assertEquals(explained.code, "lock_timeout");
  assertEquals(explained.lockKey, "/data/x/.lock");
  assertEquals(explained.waitedMs, 1000);
  assertEquals(errorPaths(explained), ["/data/x/.lock"]);
  assertStringIncludes(explained.message, timeout.message);
  assertStringIncludes(explained.message, "4242");
});

Deno.test("withCoreLockErrors: retain reaches the extension's lock, and stays absent when the extension offers none (swamp-club#5567)", async () => {
  const kept: number[] = [];
  const lock = withCoreLockErrors(fakeLock({
    retain: (ttlMs) => {
      kept.push(ttlMs);
      return Promise.resolve();
    },
  }));
  assertEquals(typeof lock.retain, "function");
  await lock.retain!(60_000);
  assertEquals(kept, [60_000]);
  assertEquals(withCoreLockErrors(fakeLock({})).retain, undefined);
});
