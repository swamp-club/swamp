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
import { UserError } from "../../domain/errors.ts";
import { Profile } from "../../domain/profile/profile.ts";
import type {
  ProfileEntry,
  ProfileRepository,
} from "../../domain/profile/profile_repository.ts";
import {
  listProfiles,
  removeProfile,
  setProfile,
  showProfile,
} from "./profiles.ts";

const SERVER = "wss://prod.example";

function repository(): ProfileRepository & { updates: number } {
  const entries: ProfileEntry[] = [
    {
      kind: "valid",
      profile: Profile.create("prod", { server: SERVER, x: 1 }),
    },
    { kind: "invalid", name: "bad", problem: "why" },
  ];
  return {
    updates: 0,
    list: () => Promise.resolve(entries),
    find: (name) =>
      Promise.resolve(
        name === "prod"
          ? Profile.create("prod", { server: SERVER })
          : undefined,
      ),
    update(name, changes) {
      this.updates++;
      return Promise.resolve(Profile.create(name, changes));
    },
    remove: (name) => Promise.resolve(name === "prod"),
  };
}

async function refusedWith(
  code: string,
  run: () => Promise<unknown>,
): Promise<void> {
  assertEquals((await assertRejects(run, UserError)).code, code);
}

Deno.test("listProfiles: marks the active profile and keeps an invalid one's problem", async () => {
  assertEquals(await listProfiles(repository(), "prod"), [
    {
      name: "prod",
      active: true,
      settings: { server: SERVER },
      unknownKeys: ["x"],
    },
    {
      name: "bad",
      active: false,
      settings: {},
      unknownKeys: [],
      problem: "why",
    },
  ]);
});

Deno.test("showProfile: answers for one profile and refuses an unknown name", async () => {
  assertEquals((await showProfile(repository(), "bad", "bad")).active, true);
  await refusedWith(
    "unknown_profile",
    () => showProfile(repository(), "none", undefined),
  );
});

Deno.test("setProfile: saves a change, a removal included, and refuses having none", async () => {
  const profiles = repository();
  assertEquals(
    (await setProfile(profiles, "new", { server: SERVER }, undefined)).settings,
    { server: SERVER },
  );
  await setProfile(profiles, "prod", { server: null }, undefined);
  assertEquals(profiles.updates, 2);
  for (const changes of [{}, { server: undefined }]) {
    await refusedWith(
      "nothing_to_set",
      () => setProfile(profiles, "new", changes, undefined),
    );
  }
  assertEquals(profiles.updates, 2);
});

Deno.test("removeProfile: refuses an unknown name", async () => {
  await removeProfile(repository(), "prod");
  await refusedWith("unknown_profile", () => removeProfile(repository(), "no"));
});

Deno.test("setProfile: a removal alone never creates a profile from a mistyped name", async () => {
  const profiles = repository();
  await refusedWith(
    "unknown_profile",
    () => setProfile(profiles, "prdo", { caCert: null }, undefined),
  );
  assertEquals(profiles.updates, 0);
});
