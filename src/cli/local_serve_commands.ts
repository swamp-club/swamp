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

/** in a repo served locally: sent to its serve, refused as a write beside it, or run here as anywhere */
export type LocalServeCommandRule = "serve" | "refuse" | "here";

/** the longest matching path answers, one with an option of the command first; the rules test requires every command matched */
export const LOCAL_SERVE_COMMANDS: Readonly<
  Record<string, LocalServeCommandRule>
> = {
  access: "serve",
  agent: "here",
  app: "serve",
  "app init": "here",
  "app build": "here",
  "app dev": "here",
  audit: "serve",
  // a hook of the user's agent, which must never fail on a serve's state
  "audit record": "here",
  "audit install": "here",
  "audit uninstall": "here",
  auth: "here",
  behavior: "serve",
  "behavior reconnect": "refuse",
  "behavior cancel": "refuse",
  "behavior lease acquire": "refuse",
  "behavior lease release": "refuse",
  "behavior lease status": "here",
  "behavior lifecycle check": "here",
  completions: "here",
  config: "here",
  "daemon-supervisor": "here",
  dashboard: "here",
  data: "serve",
  "datastore type": "here",
  "datastore status": "serve",
  "datastore log": "here",
  // without the option it vacuums the catalog here, which the serve has open
  "datastore compact": "refuse",
  "datastore compact --history": "serve",
  "datastore lock status": "here",
  "datastore lock release": "refuse",
  "datastore setup": "refuse",
  "datastore sync": "refuse",
  "datastore quarantine": "refuse",
  "datastore gc": "refuse",
  "datastore claim": "refuse",
  "datastore release": "refuse",
  "datastore migrate-index": "refuse",
  "datastore migrate-v3": "refuse",
  "datastore catalog": "refuse",
  "datastore namespace list": "serve",
  "datastore namespace set": "refuse",
  "datastore namespace unset": "refuse",
  "datastore namespace migrate": "refuse",
  "datastore config": "refuse",
  doctor: "serve",
  "doctor install": "here",
  "extension info": "serve",
  "extension install": "serve",
  "extension list": "serve",
  "extension outdated": "serve",
  "extension pull": "serve",
  "extension rm": "serve",
  "extension search": "serve",
  "extension update": "serve",
  // an author's work on files and the registry
  "extension deprecate": "here",
  "extension fmt": "here",
  "extension promote": "here",
  "extension push": "here",
  "extension quality": "here",
  "extension source": "here",
  "extension trust": "here",
  "extension undeprecate": "here",
  "extension unyank": "here",
  "extension version": "here",
  "extension visibility": "here",
  "extension yank": "here",
  "first-rule": "here",
  help: "here",
  inbox: "here",
  init: "here",
  invite: "here",
  issue: "here",
  model: "serve",
  "model reconnect": "refuse",
  "model cancel": "refuse",
  "model lease acquire": "refuse",
  "model lease release": "refuse",
  "model lease status": "here",
  "model lifecycle check": "here",
  profile: "here",
  quest: "here",
  "repo init": "here",
  "repo prune": "refuse",
  "repo schema": "here",
  "repo upgrade": "refuse",
  report: "serve",
  run: "serve",
  serve: "here",
  source: "here",
  start: "here",
  subscription: "here",
  summarise: "serve",
  telemetry: "here",
  update: "here",
  vault: "serve",
  "vault remove": "refuse",
  version: "here",
  worker: "serve",
  "worker connect": "here",
  "worker daemon": "here",
  "worker exec-dispatch": "here",
  workflow: "serve",
  // it goes to a serve only by its own --server
  "workflow recover": "refuse",
  workspace: "here",
};

export function localServeCommandRule(
  commandPath: readonly string[],
  optionKeys: readonly string[] = [],
): LocalServeCommandRule | undefined {
  for (const option of optionKeys) {
    const key = [...commandPath, option].join(" ");
    if (Object.hasOwn(LOCAL_SERVE_COMMANDS, key)) {
      return LOCAL_SERVE_COMMANDS[key];
    }
  }
  for (let length = commandPath.length; length > 0; length--) {
    const key = commandPath.slice(0, length).join(" ");
    if (Object.hasOwn(LOCAL_SERVE_COMMANDS, key)) {
      return LOCAL_SERVE_COMMANDS[key];
    }
  }
  return undefined;
}
