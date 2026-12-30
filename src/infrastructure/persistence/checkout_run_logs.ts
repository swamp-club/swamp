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

import { resolve } from "@std/path";
import {
  type DatastoreConfig,
  isCustomDatastoreConfig,
  isRunLogFile,
} from "../../domain/datastore/datastore_config.ts";
import { swampPath } from "./paths.ts";

/** whether the datastore is the checkout's own .swamp, where run logs stay */
export function isCheckoutLocalDatastore(
  config: DatastoreConfig,
  repoDir: string,
): boolean {
  return !isCustomDatastoreConfig(config) &&
    realPathOf(config.path) === realPathOf(swampPath(repoDir));
}

/** the files namespace migrate leaves where they are, by directory and name */
export function staysInCheckout(
  config: DatastoreConfig,
  repoDir: string,
): (subdir: string, name: string) => boolean {
  return isCheckoutLocalDatastore(config, repoDir) ? isRunLogFile : () => false;
}

function realPathOf(path: string): string {
  try {
    return Deno.realPathSync(path);
  } catch {
    return resolve(path);
  }
}
