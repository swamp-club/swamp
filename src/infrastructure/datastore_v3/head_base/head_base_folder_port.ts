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

import type { CommitJSON } from "../../../domain/datastore_v3/commit.ts";
import type { CommitChange } from "../../../domain/datastore_v3/commit_store.ts";
import {
  type ObservedBaseEntry,
  observedBaseEntryToJSON,
} from "../../../domain/datastore_v3/observed_base.ts";
import type { ObservedBaseFileRows } from "../sqlite_commit_store.ts";
import type { FolderPort } from "./head_base_driver.ts";
import { type FoldGeneration, HeadBaseFolder } from "./head_base_fold.ts";

export class InProcessFolder implements FolderPort {
  readonly #folder: HeadBaseFolder;

  constructor(dir: string, namespace: string) {
    this.#folder = new HeadBaseFolder(dir, namespace);
  }

  beginSeed(): Promise<void> {
    this.#folder.beginSeed();
    return Promise.resolve();
  }
  addSeed(entries: readonly ObservedBaseEntry[]): Promise<void> {
    this.#folder.addSeed(entries);
    return Promise.resolve();
  }
  finishSeed(point: number, rows: ObservedBaseFileRows): Promise<void> {
    return this.#folder.finishSeed(point, rows);
  }
  append(changes: readonly CommitChange[]): Promise<void> {
    return this.#folder.append(changes);
  }
  fold(signal: AbortSignal): Promise<FoldGeneration> {
    return this.#folder.fold(signal);
  }
  close(): Promise<void> {
    return this.#folder.close();
  }
}
