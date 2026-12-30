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

import { join } from "@std/path";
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
import { HostConfig } from "./host_config.ts";
import { type HostLayout, readHostYamlFile } from "./host_layout.ts";
import { ROOT_WORKSPACE_NAME, SERVE_CONFIG_PATH } from "./root_workspace.ts";

export const ROOT_KEY_SET = "root_key_set";

/** a host.yaml that is missing or invalid refuses nothing: the host creates it, or reports it */
export async function refuseRootKeyIn(
  layout: HostLayout,
  store: Pick<HostedRegistryDeps, "registry">,
): Promise<void> {
  let config: HostConfig;
  try {
    const text = await readHostYamlFile(layout.configFile);
    if (text === null) return;
    config = HostConfig.parse(text, layout);
  } catch {
    return;
  }
  await refuseRootKey(config, store);
}

/** refuses an attach to a host that sets root:, saying how to serve that repo as a workspace instead */
export async function refuseRootKey(
  config: Pick<
    HostConfig,
    | "root"
    | "source"
    | "address"
    | "childAddress"
    | "noAuthRefusal"
  >,
  store: Pick<HostedRegistryDeps, "registry">,
): Promise<void> {
  const { root, source } = config;
  if (root === null) return;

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

  const { address } = config;
  const opening =
    `${source} sets root: ${root}. root: is supported, but a host that sets it can't take attached repos.`;
  if (registered?.name === ROOT_WORKSPACE_NAME) {
    throw refusal(
      root,
      `${opening} ${root} is host-root's own folder, which the host serves at ${address} without root: too: remove root: from ${source}, restart the host, then run swamp serve --via-host again.`,
    );
  }

  const name = registered?.name ?? importedWorkspaceName(registry, real);
  const notes: string[] = [];
  if (registered === undefined && !exists) {
    notes.push(
      `${root} does not exist: put the repo back there, or import it from where it is now instead.`,
    );
  }
  if (registered === undefined && read.kind === "unreadable") {
    notes.push(
      `The workspace registry could not be read (${read.reason}), so check swamp workspace list for it before importing.`,
    );
  }
  const refusedUntilSet = config.noAuthRefusal() === null
    ? ""
    : " Until then this host refuses to run host-root, and every request through it answers 503.";
  // host-root takes over /, so the repo's auth must move to it before clients do
  const steps = [
    registered === undefined
      ? `Register it: swamp workspace import "${root}" --name ${name}`
      : `It is already registered as the workspace ${name}.`,
    `Remove root: from ${source}.`,
    "Start the host, or restart it if it is running. It prints the path of host-root's .swamp/serve.yaml.",
    `Set auth.mode in that file to what ${
      join(root, SERVE_CONFIG_PATH)
    } sets, then restart the host. host-root starts in auth mode none, and it decides who can create, resume and delete workspaces and run code as the host's user.${refusedUntilSet}`,
    // resume is a request to the running host, which starts only once root: is gone
    `Resume the workspace: swamp serve workspace resume ${name} --server ${address}`,
    `Point its clients at ${
      config.childAddress(name)
    }. A client still set to ${address} reaches host-root, not this repo.`,
    "Run swamp serve --via-host again.",
  ];
  throw refusal(
    root,
    [
      `${opening} To serve ${root} at ${
        config.childAddress(name)
      } and attach other repos:`,
      ...notes,
      ...steps.map((step, i) => `  ${i + 1}. ${step}`),
    ].join("\n"),
  );
}

function refusal(root: string, message: string): UserError {
  return markErrorPaths(new UserError(message, ROOT_KEY_SET), [root]);
}
