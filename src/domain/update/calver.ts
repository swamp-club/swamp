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

import { isDevBuild } from "./update_service.ts";

const CALVER = /^(\d{8})\.(\d{6})\.(\d+)-sha\./;

/** by date, time and patch as numbers; a dev build, a version that is not CalVer, or two builds of one patch are never ordered */
export function isNewerCalVer(candidate: string, than: string): boolean {
  const parts = (version: string) => {
    const match = isDevBuild(version) ? null : CALVER.exec(version);
    return match === null ? null : match.slice(1).map(Number);
  };
  const a = parts(candidate);
  const b = parts(than);
  if (a === null || b === null) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}
