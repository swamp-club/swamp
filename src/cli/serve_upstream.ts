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

import { processRuntimeSlot } from "../infrastructure/runtime/process_runtime.ts";
import type { ServerCredentialRepository } from "../domain/auth/server_credential.ts";
import {
  credentialVariablesApplyTo,
  extraHeadersFor,
  namedServeAddresses,
  profileTokenFileFor,
  profileTokenFileLabel,
} from "../infrastructure/profile/serve_settings.ts";
import { envServerTokenBinding } from "../domain/auth/server_url.ts";
import { hasWorkspaceSignInGap } from "../infrastructure/auth/workspace_sign_in_notes.ts";
import type { DatastoreEngine } from "../domain/datastore/datastore_format.ts";
import { ServeUpstreamTarget } from "../domain/datastore_v3/serve_upstream.ts";
import { FileServerCredentialRepository } from "../infrastructure/persistence/server_credential_repository.ts";
import {
  caCertsFor,
  readTokenFile,
  signInThroughHost,
  tokenFileBoundTo,
  upstreamServeUrl,
  warnWithheldTokenFile,
} from "./remote_run.ts";

const commandPathState = processRuntimeSlot<{
  currentCommandPath: readonly string[];
}>(() => ({
  currentCommandPath: [],
}));

export function setServeUpstreamCommandPath(path: readonly string[]): void {
  commandPathState().currentCommandPath = [...path];
}

export function serveUpstreamCommandPath(): readonly string[] {
  return commandPathState().currentCommandPath;
}

export function resetServeUpstreamCommandPath(): void {
  commandPathState().currentCommandPath = [];
}

export interface ServeUpstreamDecision {
  readonly applies: boolean;
  readonly reason: string;
  /** the command names its repo, so a serve the environment names is not its upstream */
  readonly markerOnly?: boolean;
}

/**
 * with `subcommands`, the family's own `applies` answers for the bare group and
 * unlisted subcommands; the rules test requires every subcommand listed, so it
 * only covers the group's help output
 */
export interface ServeUpstreamFamilyRule extends ServeUpstreamDecision {
  readonly subcommands?: Readonly<Record<string, ServeUpstreamDecision>>;
}

const APPLIES = "reads or writes the repository like any other command";
const NO_REPO = "opens no repository; the answer is moot";

/**
 * the one table saying which commands use serve as their v3 datastore upstream,
 * keyed by the top-level word as typed so aliases have their own rows; excluded
 * commands bind storage directly
 */
/**
 * data-plane families run locally with serve as upstream despite a --server
 * flag: an address from the environment or .swamp.yaml does not send them to
 * serve, an explicit --server does
 */
export const SERVE_UPSTREAM_LOCAL_FAMILIES: ReadonlySet<string> = new Set([
  "behavior",
  "behaviour",
  "data",
  "extension",
  "model",
  "report",
  "summarise",
  "summarize",
  "vault",
  "workflow",
]);

/**
 * `datastore status` and `run history` run locally: they report the checkout's
 * own copy and runs, which serve cannot see, and add serve's when serve
 * answers; an explicit `--server` still sends them to serve
 */
export const SERVE_UPSTREAM_LOCAL_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "datastore status",
  "run history",
]);

export function serveUpstreamRunsLocally(
  commandPath: readonly string[],
): boolean {
  const [command, subcommand] = commandPath;
  if (command === undefined) return false;
  const local = SERVE_UPSTREAM_LOCAL_FAMILIES.has(command) ||
    (subcommand !== undefined &&
      SERVE_UPSTREAM_LOCAL_SUBCOMMANDS.has(`${command} ${subcommand}`));
  return local && serveUpstreamAppliesTo(commandPath);
}

/**
 * a forwarded run record applies a decision and never makes one, so these reach
 * serve's handlers, as --server does
 */
const DECIDED_ON_SERVE =
  "a decision on a run is serve's to make; the command goes to serve's handler";

export const SERVE_UPSTREAM_COMMANDS: Readonly<
  Record<string, ServeUpstreamFamilyRule>
> = {
  serve: {
    applies: false,
    reason: "serve is the upstream; it owns the storage binding itself",
  },
  worker: {
    applies: false,
    reason:
      "workers run steps for serve and reach it over their own connection",
  },
  init: {
    applies: false,
    reason: "creates the repository and binds its datastore",
  },
  repo: {
    applies: false,
    reason: "init and upgrade create or rewrite the repository's binding",
  },
  datastore: {
    applies: false,
    reason: "datastore commands bind the storage on purpose",
    subcommands: {
      type: {
        applies: true,
        reason: "searches the datastore type registry; opens no storage",
      },
      status: {
        applies: true,
        reason:
          "reports this checkout's datastore: through serve, its copy and the work it saved offline (swamp-club#4195)",
      },
      setup: {
        applies: false,
        reason: "creates or rebinds the datastore itself",
      },
      log: {
        applies: false,
        reason:
          "reads the commit log of the storage .swamp.yaml names, never a copy of serve's",
      },
      sync: {
        applies: true,
        reason:
          "a format 3 datastore never syncs; --hydrate writes the files this checkout's copy of serve owes",
      },
      lock: {
        applies: true,
        reason:
          "lists the leases serve holds and force-releases one through the serve a checkout writes through; a checkout without serve still binds the storage's writer lock (swamp-club#4195)",
      },
      quarantine: {
        applies: true,
        reason:
          "asks the serve this checkout writes through to land a change it keeps (swamp-club#4195)",
      },
      compact: {
        applies: false,
        reason: "checkpoints and vacuums the storage's own databases",
      },
      gc: {
        applies: false,
        reason: "deletes unreferenced chunks from the storage",
      },
      claim: {
        applies: false,
        reason: "writes serve's claim into the storage's commit log",
      },
      release: {
        applies: false,
        reason: "removes serve's claim from the storage's commit log",
      },
      "migrate-index": {
        applies: false,
        reason: "migrates the storage's index format",
      },
      "migrate-v3": {
        applies: false,
        reason: "moves the storage to a new format and rewrites .swamp.yaml",
      },
      catalog: {
        applies: false,
        reason: "pulls catalog metadata from other namespaces in the storage",
      },
      namespace: {
        applies: false,
        reason: "sets, lists and migrates the storage's namespace layout",
      },
      config: {
        applies: false,
        reason: "migrates configuration into the storage's config tier",
      },
    },
  },
  doctor: {
    applies: true,
    reason: APPLIES,
    subcommands: {
      audit: { applies: true, reason: APPLIES },
      datastores: {
        applies: false,
        reason: "diagnoses and repairs the bound storage and checkout",
      },
      extensions: { applies: true, reason: APPLIES },
      install: { applies: true, reason: NO_REPO },
      secrets: { applies: true, reason: APPLIES },
      vaults: { applies: true, reason: APPLIES },
      workflows: { applies: true, reason: APPLIES },
    },
  },
  access: { applies: true, reason: APPLIES },
  agent: { applies: true, reason: APPLIES },
  audit: { applies: true, reason: APPLIES },
  auth: { applies: true, reason: NO_REPO },
  behavior: { applies: true, reason: APPLIES },
  behaviour: { applies: true, reason: APPLIES },
  completions: { applies: true, reason: NO_REPO },
  config: { applies: true, reason: NO_REPO },
  profile: { applies: true, reason: NO_REPO },
  dashboard: { applies: true, reason: APPLIES },
  data: { applies: true, reason: APPLIES },
  app: { applies: true, reason: APPLIES },
  extension: {
    applies: true,
    reason:
      "installs into this checkout, as without serve; only --server installs on serve (swamp-club#4281)",
  },
  "daemon-supervisor": {
    applies: false,
    reason:
      "starts the serve or worker its spec names, which binds its own storage",
  },
  "first-rule": { applies: true, reason: NO_REPO },
  help: { applies: true, reason: NO_REPO },
  inbox: { applies: true, reason: NO_REPO },
  invite: { applies: true, reason: NO_REPO },
  issue: { applies: true, reason: NO_REPO },
  model: { applies: true, reason: APPLIES },
  quest: { applies: true, reason: NO_REPO },
  report: { applies: true, reason: APPLIES },
  run: { applies: true, reason: APPLIES },
  source: { applies: true, reason: NO_REPO },
  start: { applies: true, reason: NO_REPO },
  subscription: { applies: true, reason: NO_REPO },
  summarise: { applies: true, reason: APPLIES },
  summarize: { applies: true, reason: APPLIES },
  telemetry: { applies: true, reason: NO_REPO },
  update: { applies: true, reason: NO_REPO },
  vault: { applies: true, reason: APPLIES },
  version: { applies: true, reason: NO_REPO },
  workflow: {
    applies: true,
    reason: APPLIES,
    subcommands: {
      create: { applies: true, reason: APPLIES },
      delete: { applies: true, reason: APPLIES },
      edit: { applies: true, reason: APPLIES },
      evaluate: { applies: true, reason: APPLIES },
      get: { applies: true, reason: APPLIES },
      history: { applies: true, reason: APPLIES },
      validate: { applies: true, reason: APPLIES },
      search: { applies: true, reason: APPLIES },
      list: { applies: true, reason: APPLIES },
      run: { applies: true, reason: APPLIES },
      cancel: { applies: true, reason: APPLIES },
      recover: { applies: true, reason: APPLIES },
      resume: { applies: true, reason: APPLIES },
      approvals: { applies: true, reason: APPLIES },
      schedule: { applies: true, reason: APPLIES },
      schema: { applies: true, reason: APPLIES },
      trigger: { applies: true, reason: APPLIES },
      // The only waits a checkout can signal are serve's.
      waits: { applies: false, reason: DECIDED_ON_SERVE },
      approve: { applies: false, reason: DECIDED_ON_SERVE },
      reject: { applies: false, reason: DECIDED_ON_SERVE },
      signal: { applies: false, reason: DECIDED_ON_SERVE },
    },
  },
  workspace: {
    applies: true,
    reason: NO_REPO,
    subcommands: {
      create: { applies: true, reason: NO_REPO },
      import: { applies: true, reason: NO_REPO },
      list: { applies: true, reason: NO_REPO },
      get: { applies: true, reason: NO_REPO },
      remove: { applies: true, reason: NO_REPO },
      promote: { applies: true, reason: APPLIES, markerOnly: true },
    },
  },
};

/**
 * an empty path or a word the table does not know answers false, which keeps
 * the direct storage binding; words past the second are ignored
 */
export function serveUpstreamAppliesTo(
  commandPath: readonly string[],
): boolean {
  const [command, subcommand] = commandPath;
  if (
    command === undefined || !Object.hasOwn(SERVE_UPSTREAM_COMMANDS, command)
  ) {
    return false;
  }
  const family = SERVE_UPSTREAM_COMMANDS[command];
  if (
    subcommand !== undefined && family.subcommands !== undefined &&
    Object.hasOwn(family.subcommands, subcommand)
  ) {
    return family.subcommands[subcommand].applies;
  }
  return family.applies;
}

function serveUpstreamIsMarkerOnly(commandPath: readonly string[]): boolean {
  const [command, subcommand] = commandPath;
  if (
    command === undefined || subcommand === undefined ||
    !Object.hasOwn(SERVE_UPSTREAM_COMMANDS, command)
  ) return false;
  const { subcommands } = SERVE_UPSTREAM_COMMANDS[command];
  return subcommands !== undefined && Object.hasOwn(subcommands, subcommand) &&
    subcommands[subcommand].markerOnly === true;
}

export interface ResolveServeUpstreamOptions {
  engine: DatastoreEngine;
  commandPath: readonly string[];
  markerServerAddress?: string;
  credentialRepository?: ServerCredentialRepository;
  getCaCerts?: () => readonly string[] | undefined;
}

/**
 * whether serve is the upstream, decided without reading any credential, so a
 * path that must not sign in still agrees with resolveServeUpstream
 */
export function serveUpstreamAddress(
  opts: Pick<
    ResolveServeUpstreamOptions,
    "engine" | "commandPath" | "markerServerAddress"
  >,
): ServeUpstreamTarget | undefined {
  if (opts.engine !== "v3") return undefined;
  if (!serveUpstreamAppliesTo(opts.commandPath)) return undefined;

  const address = serveUpstreamIsMarkerOnly(opts.commandPath)
    ? opts.markerServerAddress
    : upstreamServeUrl(opts.markerServerAddress);
  if (address === undefined || address === "") return undefined;

  // Validates and normalizes the address before any credential lookup, so
  // an invalid one fails without its value echoed.
  return ServeUpstreamTarget.create({ serverUrl: address });
}

/**
 * the token comes only from sources bound to the address, so a token meant for
 * one server is never sent to another; no token is not an error: serve with
 * `--auth-mode none` needs none and others answer 401 with the login hint
 */
export async function resolveServeUpstream(
  opts: ResolveServeUpstreamOptions,
): Promise<ServeUpstreamTarget | undefined> {
  const addressOnly = serveUpstreamAddress(opts);
  if (addressOnly === undefined) return undefined;
  const key = addressOnly.serverUrl;

  let token = await boundTokenFileToken(key);
  if (token === undefined) {
    const repo = opts.credentialRepository ??
      new FileServerCredentialRepository();
    const profileTokenFile = profileTokenFileFor(key);
    const variablePair = repo instanceof FileServerCredentialRepository &&
      repo.envPairNames(key);
    token = profileTokenFile !== undefined && !variablePair
      ? await readTokenFile(profileTokenFile, profileTokenFileLabel())
      : await signInThroughHost(
        key,
        await repo.get(key),
        opts.credentialRepository,
      ) || undefined;
  }
  // A set token file or token that left no token was not bound to the address.
  const remedy = credentialVariablesApplyTo(key) ? "env" : "profile-flag";
  if (token === undefined && Deno.env.get("SWAMP_SERVER_TOKEN_FILE")) {
    warnWithheldTokenFile(key, remedy);
  } else if (
    token === undefined && Deno.env.get("SWAMP_SERVER_TOKEN") &&
    !hasWorkspaceSignInGap(key)
  ) {
    const binding = envServerTokenBinding(
      key,
      Deno.env.get("SWAMP_SERVER_URL"),
      namedServeAddresses(),
    );
    warnWithheldTokenFile(
      key,
      remedy === "env" && binding.kind === "paired" ? binding : remedy,
      "SWAMP_SERVER_TOKEN",
    );
  }

  const caCerts = opts.getCaCerts ? opts.getCaCerts() : caCertsFor(key);

  return ServeUpstreamTarget.create({
    serverUrl: key,
    token,
    caCerts,
    extraHeaders: extraHeadersFor(key),
  });
}

async function boundTokenFileToken(key: string): Promise<string | undefined> {
  const tokenFile = Deno.env.get("SWAMP_SERVER_TOKEN_FILE");
  if (!tokenFile || !credentialVariablesApplyTo(key)) return undefined;
  const bound = tokenFileBoundTo(key, [
    ...namedServeAddresses(),
    Deno.env.get("SWAMP_SERVER_URL"),
  ]);
  if (!bound) return undefined;
  return await readTokenFile(tokenFile, "SWAMP_SERVER_TOKEN_FILE");
}
