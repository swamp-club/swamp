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

import { CalVer } from "../models/calver.ts";

export interface Pin {
  by: string;
  version: string;
}

export interface PinnedReference {
  name: string;
  version: string;
}

export type PinDecision =
  | { kind: "free" }
  | { kind: "move"; version: string; pinnedBy: Pin[] }
  /** atPin: installed is the one pinned version, so there is nothing to report unless something newer exists */
  | { kind: "hold"; atPin: boolean; reason: string; pinnedBy: Pin[] };

function describe(pins: Pin[]): string {
  return pins.map((p) => `${p.by} pins ${p.version}`).join(", ");
}

/** exact-version pins keyed by the declaring extension; a pin moves a dependency up to it, never down */
export class PinIndex {
  readonly #byPinner = new Map<string, PinnedReference[]>();

  /** an extension's new manifest replaces the pins its previous one declared */
  replace(pinner: string, references: readonly PinnedReference[]): void {
    this.#byPinner.set(
      pinner,
      references.filter((r) => r.name !== pinner && CalVer.isValid(r.version)),
    );
  }

  pinsOn(name: string): Pin[] {
    const pins: Pin[] = [];
    for (const [by, references] of this.#byPinner) {
      for (const reference of references) {
        if (reference.name === name) {
          pins.push({ by, version: reference.version });
        }
      }
    }
    return pins.sort((a, b) => a.by < b.by ? -1 : a.by > b.by ? 1 : 0);
  }

  decide(name: string, installedVersion: string): PinDecision {
    const pinnedBy = this.pinsOn(name);
    if (pinnedBy.length === 0) return { kind: "free" };
    const versions = [...new Set(pinnedBy.map((p) => p.version))];
    if (versions.length > 1) {
      return {
        kind: "hold",
        atPin: false,
        pinnedBy,
        reason: `pinned to different versions: ${describe(pinnedBy)}`,
      };
    }
    const version = versions[0];
    if (!CalVer.isValid(installedVersion)) {
      return {
        kind: "hold",
        atPin: false,
        pinnedBy,
        reason:
          `installed version ${installedVersion} cannot be compared with the pin: ${
            describe(pinnedBy)
          }`,
      };
    }
    const order = CalVer.compare(
      CalVer.create(installedVersion),
      CalVer.create(version),
    );
    if (order < 0) return { kind: "move", version, pinnedBy };
    return {
      kind: "hold",
      atPin: order === 0,
      pinnedBy,
      reason: order === 0
        ? `pinned: ${describe(pinnedBy)}`
        : `installed ${installedVersion} is newer than the pin, not downgraded: ${
          describe(pinnedBy)
        }`,
    };
  }
}
