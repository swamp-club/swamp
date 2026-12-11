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

import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { WorkspaceRegistry } from "../../domain/workspace/workspace_registry.ts";
import type { HostedRegistryDeps } from "../../libswamp/workspace/hosted_registration.ts";
import {
  readHostedRegistry,
  registryOfRead,
} from "../../libswamp/workspace/hosted_roster.ts";
import {
  importedWorkspaceName,
  realPathOrSelf,
} from "../../libswamp/workspace/workspace_store.ts";
import type { HostConfig } from "./host_config.ts";
import { ROOT_WORKSPACE_NAME } from "./root_workspace.ts";

export const ROOT_KEY_REMOVED = "root_key_removed";

/** refuses a root: that host-root replaces, saying where that repo is served instead */
export async function refuseRootKey(
  config: Pick<
    HostConfig,
    "hostRootOnly" | "root" | "source" | "address" | "childAddress"
  >,
  store: Pick<HostedRegistryDeps, "registry">,
): Promise<void> {
  const { root, source } = config;
  if (!config.hostRootOnly || root === null) return;

  const read = await readHostedRegistry(store);
  const registry = registryOfRead(read) ?? WorkspaceRegistry.empty();
  const real = await realPathOrSelf(root);
  const resolved = await Promise.all(
    registry.list().map(async (entry) => ({
      entry,
      real: await realPathOrSelf(entry.path),
    })),
  );
  const registered = resolved.find((r) => r.real === real)?.entry;
  const exists = await Deno.stat(root).then(() => true, () => false);

  const opening =
    `${source} sets root: ${root}, but host-root is now the host's only root, at ${config.address}.`;
  // resume is a request to the running host, which starts only once root: is gone
  const thenServe = (name: string) =>
    `remove root: from ${source}, start the host, then run swamp serve workspace resume ${name} --server ${config.address} and point its clients at ${
      config.childAddress(name)
    }.`;
  let advice: string;
  if (registered?.name === ROOT_WORKSPACE_NAME) {
    advice =
      `${root} is host-root's own folder, which already answers there: remove root: from ${source}.`;
  } else if (registered !== undefined) {
    advice = `${root} is already the workspace ${registered.name}: ${
      thenServe(registered.name)
    }`;
  } else {
    const name = importedWorkspaceName(registry, real);
    advice = exists
      ? ""
      : `${root} does not exist: put the repo back there, or import it from where it is now instead. `;
    advice +=
      `Register it with swamp workspace import "${root}" --name ${name}, ${
        thenServe(name)
      }`;
    if (read.kind === "unreadable") {
      advice +=
        ` The workspace registry could not be read (${read.reason}), so check swamp workspace list for it first.`;
    }
  }
  throw markErrorPaths(
    new UserError(`${opening} ${advice}`, ROOT_KEY_REMOVED),
    [root],
  );
}
