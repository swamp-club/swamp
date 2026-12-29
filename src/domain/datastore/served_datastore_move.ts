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

/** a served datastore moves to v3 only where its repository is, with serve stopped */
export const SERVED_DATASTORE_MOVE_CODE = "datastore_migrate_v3_through_serve";
export const SERVED_DATASTORE_MOVE_REFUSAL =
  "Moving a served datastore to v3 isn't done through a server. Stop the " +
  "serve and run `swamp datastore migrate-v3` on the machine that holds its " +
  "repository. Nothing was changed.";
