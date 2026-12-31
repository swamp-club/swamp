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

import { dirname, join } from "@std/path";
import {
  Document,
  isMap,
  isScalar,
  parseDocument,
  visit,
  type YAMLMap,
} from "yaml";
import { errorPaths, markErrorPaths, UserError } from "../../domain/errors.ts";
import {
  parseProfileName,
  Profile,
  PROFILE_KEYS,
} from "../../domain/profile/profile.ts";
import type {
  ProfileChanges,
  ProfileEntry,
  ProfileRepository,
} from "../../domain/profile/profile_repository.ts";
import { getSwampLogger } from "../logging/logger.ts";
import { atomicWriteTextFile } from "./atomic_write.ts";
import { getSwampConfigDir } from "./paths.ts";
import { unlockAndClose } from "./unlock_and_close.ts";

export const PROFILES_FILE = "profiles.yaml";
const PROFILES_LOCK_FILE = "profiles.yaml.lock";
const ROOT_KEY = "profiles";

const HEADER = " Named swamp profiles, chosen with SWAMP_PROFILE or --profile.";

/** edits the parsed document, so a person's comments and other profiles survive */
export class ProfileFileRepository implements ProfileRepository {
  readonly #configDir: string;

  constructor(configDir: string = getSwampConfigDir()) {
    this.#configDir = configDir;
  }

  get path(): string {
    return join(this.#configDir, PROFILES_FILE);
  }

  async list(): Promise<ProfileEntry[]> {
    return Object.entries(this.#profilesOf(await this.#load())).map(
      ([name, data]): ProfileEntry => {
        try {
          return { kind: "valid", profile: Profile.create(name, data) };
        } catch (error) {
          if (!(error instanceof UserError)) throw error;
          return { kind: "invalid", name, problem: error.message };
        }
      },
    );
  }

  async find(name: string): Promise<Profile | undefined> {
    const profiles = this.#profilesOf(await this.#load());
    return Object.hasOwn(profiles, name)
      ? Profile.create(name, profiles[name])
      : undefined;
  }

  async names(): Promise<string[]> {
    return Object.keys(this.#profilesOf(await this.#load()));
  }

  async update(name: string, changes: ProfileChanges): Promise<Profile> {
    parseProfileName(name);
    return await this.#edit((document) => {
      const profiles = this.#profilesOf(document);
      const current = Object.hasOwn(profiles, name) ? profiles[name] : null;
      // a value that is no block of settings would be lost; Profile says why
      if (!isSettings(current)) Profile.create(name, current);
      const merged: Record<string, unknown> = { ...(current as object | null) };
      const changed = PROFILE_KEYS.filter((key) => changes[key] !== undefined);
      for (const key of changed) {
        if (changes[key] === null) delete merged[key];
        else merged[key] = changes[key];
      }
      // validated whole before anything is written
      const profile = Profile.create(name, merged);

      if (!isMap(document.get(ROOT_KEY, true))) {
        document.set(ROOT_KEY, document.createNode({}));
      }
      if (!isMap(document.getIn([ROOT_KEY, name], true))) {
        document.setIn([ROOT_KEY, name], document.createNode({}));
      }
      const node = document.getIn([ROOT_KEY, name], true) as YAMLMap;
      for (const key of changed) {
        if (changes[key] === null) node.delete(key);
        else node.set(key, changes[key]);
      }
      return { result: profile, changed: true };
    });
  }

  async remove(name: string): Promise<boolean> {
    return await this.#edit((document) => {
      const found = Object.hasOwn(this.#profilesOf(document), name);
      if (found) document.deleteIn([ROOT_KEY, name]);
      return { result: found, changed: found };
    });
  }

  async #load(): Promise<Document> {
    let text: string;
    try {
      text = await Deno.readTextFile(this.path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return this.#empty();
      throw markErrorPaths(
        new UserError(
          `Could not read ${this.path}: ${
            error instanceof Error ? error.message : String(error)
          }`,
          "profiles_unreadable",
        ),
        [this.path, ...errorPaths(error)],
      );
    }
    const document: Document = parseDocument(text, { merge: true });
    if (document.errors.length > 0) {
      throw this.#malformed(document.errors[0].message.split("\n")[0]);
    }
    // a file of comments alone keeps them
    if (document.contents === null) {
      document.contents = document.createNode({ [ROOT_KEY]: {} });
    }
    return document;
  }

  #empty(): Document {
    const document = new Document({ [ROOT_KEY]: {} });
    document.commentBefore = HEADER;
    return document;
  }

  #profilesOf(document: Document): Record<string, unknown> {
    if (!isMap(document.contents)) {
      throw this.#malformed(`it must start with "${ROOT_KEY}:"`);
    }
    let profiles: unknown;
    try {
      profiles = document.toJS({ maxAliasCount: 100 })[ROOT_KEY];
    } catch (error) {
      throw this.#malformed(
        error instanceof Error ? error.message : String(error),
      );
    }
    if (profiles === undefined || profiles === null) return {};
    if (typeof profiles !== "object" || Array.isArray(profiles)) {
      throw this.#malformed(
        `"${ROOT_KEY}" must hold a block for each profile name`,
      );
    }
    return profiles as Record<string, unknown>;
  }

  /** an edit to shared settings would change every profile that shares them */
  #assertNothingShared(document: Document): void {
    let shared = false;
    visit(document, {
      Alias: () => {
        shared = true;
        return visit.BREAK;
      },
      Pair: (_, pair) => {
        if (!isScalar(pair.key) || !isMergeKey(pair.key.value)) return;
        shared = true;
        return visit.BREAK;
      },
    });
    if (!shared) return;
    throw markErrorPaths(
      new UserError(
        `Profiles in ${this.path} share settings through a YAML alias or merge key, so swamp reads the file but does not edit it. Change it by hand`,
        "profiles_shared",
      ),
      [this.path],
    );
  }

  #malformed(why: string): UserError {
    return markErrorPaths(
      new UserError(`${this.path} is not valid: ${why}`, "bad_profiles_file"),
      [this.path],
    );
  }

  async #edit<T>(
    change: (document: Document) => { result: T; changed: boolean },
  ): Promise<T> {
    await Deno.mkdir(dirname(this.path), { recursive: true });
    const lock = await Deno.open(join(this.#configDir, PROFILES_LOCK_FILE), {
      read: true,
      write: true,
      create: true,
      mode: 0o600,
    });
    try {
      try {
        await lock.lock(true);
      } catch (error) {
        // a filesystem that cannot lock (some NFS and SMB mounts) still saves, unguarded
        getSwampLogger(["profile"])
          .debug`Could not lock ${PROFILES_LOCK_FILE}, so ${PROFILES_FILE} is written without it: ${error}`;
      }
      const document = await this.#load();
      this.#assertNothingShared(document);
      const { result, changed } = change(document);
      if (changed) {
        await atomicWriteTextFile(
          this.path,
          document.toString({ lineWidth: 0 }),
          { mode: 0o600 },
        );
      }
      return result;
    } finally {
      unlockAndClose(lock);
    }
  }
}

function isSettings(value: unknown): boolean {
  return value === null ||
    (typeof value === "object" && !Array.isArray(value));
}

/** the parser holds a merge key as a symbol */
function isMergeKey(key: unknown): boolean {
  return key === "<<" || (typeof key === "symbol" && key.description === "<<");
}
