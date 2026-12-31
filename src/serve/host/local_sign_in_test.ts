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
import type { ServerCredential } from "../../domain/auth/server_credential.ts";
import {
  ensureLocalSignIn,
  type LocalSignInDeps,
  type RootToken,
} from "./local_sign_in.ts";

const DAY = 86_400_000;
const ADDRESS = "http://127.0.0.1:8080";

class World {
  now = 0;
  ids = 0;
  tokens = new Map<string, RootToken>();
  stored: ServerCredential | null = null;
  notRevoked: string[] = [];
  /** throws once this step starts */
  crashAt: "mint" | "reveal" | "store" | "revoke" | null = null;

  #step(step: NonNullable<World["crashAt"]>): void {
    if (this.crashAt === step) throw new Error(`crash at ${step}`);
  }

  /** the user's own commands work: the stored token is one the root accepts */
  signedIn(): boolean {
    const token = this.tokens.get(this.stored?.tokenName ?? "");
    return token?.state === "active" && Date.parse(token.expiresAt) > this.now;
  }

  active(): string[] {
    return [...this.tokens.values()].filter((t) => t.state === "active").map((
      t,
    ) => t.name);
  }

  deps(): LocalSignInDeps {
    return {
      tokens: {
        list: () => Promise.resolve([...this.tokens.values()]),
        mint: (name, principalId) => {
          this.#step("mint");
          this.tokens.set(name, {
            name,
            principalId,
            state: "active",
            createdAt: new Date(this.now).toISOString(),
            expiresAt: new Date(this.now + 30 * DAY).toISOString(),
          });
          return Promise.resolve();
        },
        reveal: (name) => {
          this.#step("reveal");
          return Promise.resolve(`${name}.secret`);
        },
        revoke: (name) => {
          this.#step("revoke");
          this.tokens.set(name, {
            ...this.tokens.get(name)!,
            state: "revoked",
          });
          return Promise.resolve();
        },
      },
      stored: () => Promise.resolve(this.stored),
      store: (credential) => {
        this.#step("store");
        this.stored = credential;
        return Promise.resolve();
      },
      now: () => new Date(this.now),
      newId: () => `${++this.ids}`,
      warnNotRevoked: (name) => this.notRevoked.push(name),
    };
  }

  ensure() {
    return ensureLocalSignIn(ADDRESS, "ann", this.deps());
  }
}

Deno.test("ensureLocalSignIn: makes the first sign-in under the by-hand name and keeps it while it is fresh", async () => {
  const world = new World();
  assertEquals((await world.ensure()).kind, "renewed");
  assertEquals(world.stored?.principalId, "user:ann");
  assertEquals(world.stored?.token, "local-1.secret");
  world.now = 19 * DAY;
  assertEquals((await world.ensure()).kind, "current");
  assertEquals(world.active(), ["local-1"]);
});

Deno.test("ensureLocalSignIn: renews before the end, and after it", async () => {
  for (const later of [21 * DAY, 90 * DAY]) {
    const world = new World();
    await world.ensure();
    world.now = later;
    assertEquals((await world.ensure()).kind, "renewed");
    assert(world.signedIn());
    assertEquals(world.active(), ["local-2"]);
  }
});

for (const step of ["mint", "reveal", "store", "revoke"] as const) {
  Deno.test(`ensureLocalSignIn: a crash at ${step} never signs the user out, and the next run cleans up`, async () => {
    const world = new World();
    await world.ensure();
    world.now = 21 * DAY;
    world.crashAt = step;
    if (step === "revoke") await world.ensure();
    else await assertRejects(() => world.ensure(), Error, `crash at ${step}`);
    assert(world.signedIn());
    world.crashAt = null;
    await world.ensure();
    assert(world.signedIn());
    assertEquals(world.active(), [world.stored!.tokenName]);
  });
}

Deno.test("ensureLocalSignIn: leaves a sign-in the user stored, and tokens of others, alone", async () => {
  const world = new World();
  const theirs = {
    serverUrl: ADDRESS,
    tokenName: "adam-token",
    token: "adam-token.x",
    principalId: "",
    obtainedAt: "",
  };
  world.stored = theirs;
  assertEquals(await world.ensure(), { kind: "not-ours" });
  assertEquals(world.stored, theirs);

  world.stored = null;
  for (
    const [name, principalId] of [["ci", "user:ann"], ["local-x", "user:bob"]]
  ) {
    world.tokens.set(name, {
      name,
      principalId,
      state: "active",
      createdAt: new Date(0).toISOString(),
      expiresAt: new Date(DAY).toISOString(),
    });
  }
  await world.ensure();
  assertEquals(world.active(), ["ci", "local-x", "local-1"]);
});
