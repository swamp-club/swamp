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

import { quoteShellWord } from "../shell_word.ts";

interface Owner {
  modelType: string;
  modelId: string;
  /** the behavior's name when the marker was written; empty when it has none */
  modelName: string;
}

/** a rename marker whose metadata names another name than it is stored under */
export interface MisnamedRenameMarker extends Owner {
  storedUnder: string;
  version: number;
  metadataName: string;
  renamedTo: string;
}

/** a rename marker a commit log counts as live for a name it holds none under */
export interface StrayRenameMarker extends Owner {
  name: string;
  version: number;
  renamedTo: string;
  /** the name still holds data, which queries leave out */
  hides: boolean;
}

/** what renaming one already renamed name a second time left behind */
export interface RenameDamage extends Owner {
  version: number;
  /** the name renamed twice; absent once its marker is gone */
  oldName?: string;
  /** the name the first rename gave the data */
  currentName: string;
  /** the name the second rename gave a copy that may be an old version */
  copyName: string;
  stray: boolean;
  hidden: boolean;
}

const keyOf = (owner: Owner, name: string, version: number) =>
  JSON.stringify([owner.modelType, owner.modelId.toLowerCase(), name, version]);

export function renameDamageOf(
  markers: readonly MisnamedRenameMarker[],
  strays: readonly StrayRenameMarker[],
): RenameDamage[] {
  const unmatched = new Map(
    strays.map((stray) => [keyOf(stray, stray.name, stray.version), stray]),
  );
  const damage: RenameDamage[] = [];
  for (const marker of markers) {
    const { modelType, modelId, modelName, version } = marker;
    const key = keyOf(marker, marker.metadataName, version);
    const stray = unmatched.get(key);
    unmatched.delete(key);
    damage.push({
      modelType,
      modelId,
      modelName,
      version,
      oldName: marker.storedUnder,
      currentName: marker.metadataName,
      copyName: marker.renamedTo,
      stray: stray !== undefined,
      hidden: stray?.hides === true,
    });
  }
  for (const stray of unmatched.values()) {
    const { modelType, modelId, modelName, version } = stray;
    damage.push({
      modelType,
      modelId,
      modelName,
      version,
      currentName: stray.name,
      copyName: stray.renamedTo,
      stray: true,
      hidden: stray.hides,
    });
  }
  return damage;
}

/** by id: the name is the one the data was written under, and may be another's now */
export function renameRepairCommands(damage: RenameDamage): string[] {
  const owner = quoteShellWord(damage.modelId);
  const names = [
    ...(damage.oldName === undefined ? [] : [damage.oldName]),
    ...(damage.stray ? [damage.currentName] : []),
  ];
  return names.map((name) =>
    `swamp data delete ${owner} ${
      quoteShellWord(name)
    } --version ${damage.version}`
  );
}
