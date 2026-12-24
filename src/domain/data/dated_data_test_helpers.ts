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

import type { Data } from "./data.ts";

let lastDatedAt = Date.parse("2026-01-01T00:00:00.000Z");

/**
 * dates each version saved from data a second after the last one dated here; a
 * save takes the wall clock's time otherwise, which can step back between two
 */
export function datedInOrder(data: Data): Data {
  const withNewVersion = data.withNewVersion.bind(data);
  data.withNewVersion = (props) =>
    withNewVersion({ createdAt: new Date(lastDatedAt += 1_000), ...props });
  return data;
}

/** after newest, and before any version dated later */
export function cutoffAfter(newest: Data): Date {
  return new Date(newest.createdAt.getTime() + 1);
}
