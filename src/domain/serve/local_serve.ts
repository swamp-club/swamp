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

import { escapeControlCharacters } from "../control_characters.ts";
import type { HostRecordView } from "./attached_start.ts";
import type { HostedWorkspace } from "./hosted_workspace.ts";
import type { ObservedServeState } from "./managed_serve.ts";
import { parseWorkspaceName } from "../workspace/workspace_name.ts";

/** what a repo's serve.yaml says of sign-in; a missing file and a missing mode both run as none */
export type ServeAuthFound =
  | { readonly kind: "no-file" }
  | { readonly kind: "no-mode" }
  | { readonly kind: "mode"; readonly mode: "none" | "token" | "oauth" }
  | { readonly kind: "unreadable"; readonly reason: string };

export type ServeAuthVerdict =
  | { readonly kind: "keep"; readonly mode: "token" | "oauth" }
  /** only where no file exists, so nothing the user wrote is changed */
  | { readonly kind: "write-token" }
  | {
    readonly kind: "refuse";
    readonly why: "none" | "unreadable";
    readonly detail: string | null;
  };

/** `ours` is false for a root that exists already: other workspaces depend on its sign-in */
export function serveAuthVerdict(
  found: ServeAuthFound,
  ours: boolean,
): ServeAuthVerdict {
  switch (found.kind) {
    case "no-file":
      return ours
        ? { kind: "write-token" }
        : { kind: "refuse", why: "none", detail: null };
    case "no-mode":
      return { kind: "refuse", why: "none", detail: null };
    case "mode":
      return found.mode === "none"
        ? { kind: "refuse", why: "none", detail: null }
        : { kind: "keep", mode: found.mode };
    case "unreadable":
      return { kind: "refuse", why: "unreadable", detail: found.reason };
  }
}

/** says that swamp serve local up started a workspace; kept in the host's state folder, never in the repo */
export interface LocalServeMark {
  readonly name: string;
  /** the repo's real path */
  readonly folder: string;
  /** up installed the login service, so down may remove it */
  readonly installedService: boolean;
  /** on the host's root only: the sign-in up made and the host renews */
  readonly signIn?: LocalSignInDates & { readonly username: string };
}

export interface LocalSignInDates {
  readonly createdAt: string;
  readonly expiresAt: string;
}

export function localServeMark(mark: LocalServeMark): LocalServeMark {
  return {
    name: parseWorkspaceName(mark.name),
    folder: mark.folder,
    installedService: mark.installedService,
    ...(mark.signIn !== undefined ? { signIn: mark.signIn } : {}),
  };
}

export interface LocalServeLookupInput {
  /** the current repo's real path */
  readonly folder: string;
  /** null when the repo is not a registered workspace */
  readonly registeredName: string | null;
  readonly mark: LocalServeMark | null;
  readonly workspace: HostedWorkspace | null;
  readonly host: HostRecordView;
}

export type LocalServeLookup =
  /** the command runs as it does without a local serve */
  | { readonly kind: "none" }
  | { readonly kind: "route"; readonly address: string }
  /** wanted active, with no live host to send the command to */
  | { readonly kind: "host-down"; readonly name: string };

/** every condition holds or none does: a wrong match would run a command on another repo */
export function localServeLookup(
  input: LocalServeLookupInput,
): LocalServeLookup {
  const { folder, registeredName, mark, workspace, host } = input;
  if (
    mark === null || registeredName === null || workspace === null ||
    mark.name !== registeredName || workspace.name !== registeredName ||
    mark.folder !== folder || workspace.folder !== folder ||
    workspace.wanted !== "active"
  ) {
    return { kind: "none" };
  }
  if (
    host.kind !== "found" || host.liveness !== "live" ||
    host.record.state !== "listening"
  ) {
    return { kind: "host-down", name: registeredName };
  }
  return {
    kind: "route",
    address: workspaceAddress(host.record.address, registeredName),
  };
}

export function workspaceAddress(hostAddress: string, name: string): string {
  return `${hostAddress.replace(/\/+$/, "")}/w/${name}`;
}

/** early enough that a host off for a third of the lifetime still renews in time */
export function tokenNeedsRenewal(
  token: LocalSignInDates,
  now: Date,
): boolean {
  const created = Date.parse(token.createdAt);
  const expires = Date.parse(token.expiresAt);
  // a time that cannot be read gives no proof that the token is still good
  if (Number.isNaN(created) || Number.isNaN(expires)) return true;
  return expires - now.getTime() < (expires - created) / 3;
}

/** the datastore the repo is configured with, which its serve uses as it is */
export interface LocalDatastore {
  readonly type: string;
  /** null for a type that is not a folder: its settings may hold a secret */
  readonly path: string | null;
  /** other checkouts can reach it, so another serve may too */
  readonly shared: boolean;
  /** only format 3 has a writer lease, which keeps a second serve out */
  readonly format: 2 | 3;
}

/** the serve that leads a datastore, by its writer lease */
export interface DatastoreServe {
  readonly holder: string;
  readonly pid: number;
  readonly onThisComputer: boolean;
  /** known only for a workspace of this user's own host: an address read from a shared datastore could be anyone's */
  readonly address: string | null;
}

/** what a user is told when another serve leads the datastore */
export function datastoreServedRefusal(
  other: DatastoreServe,
  command: string,
): string {
  return [
    `Another swamp serve already runs on this datastore: ${
      escapeControlCharacters(other.holder)
    }, pid ${other.pid}. A datastore has one serve at a time, for all its namespaces.`,
    other.address !== null
      ? `To work with it: send this repo's commands to it with --server ${other.address}.`
      : "To work with it: send this repo's commands to that serve with --server <address>, if this computer can reach it.",
    "To run a serve of your own: give this repo its own datastore, such as another prefix in the same bucket.",
    ...(other.onThisComputer ? [] : [
      `If that serve is gone: run ${command} again in half a minute, when its lease has run out.`,
    ]),
  ].join("\n");
}

/** null for a datastore that is a folder, which needs no sign-in */
export function datastoreSignInHint(
  datastore: Pick<LocalDatastore, "path"> | null,
  folder: string,
): string | null {
  if (datastore === null || datastore.path !== null) return null;
  return `The serve does not get your shell's variables. Put the ones this datastore needs in ${folder}/.swamp/serve.env, one NAME=value a line, for example AWS_PROFILE or GOOGLE_APPLICATION_CREDENTIALS, then run swamp serve local up again.`;
}

/** why up does not serve a repo on this datastore, or null when it does */
export function localDatastoreRefusal(
  datastore: LocalDatastore,
): string | null {
  if (!datastore.shared || datastore.format === 3) return null;
  const setting = datastore.path === null
    ? `datastore: type: ${datastore.type}`
    : `datastore: path: ${datastore.path}`;
  return `This repo's .swamp.yaml sets ${setting}, a datastore other checkouts can share, in format 2. That format cannot keep a second serve out, so a local serve does not run on it. Move it to format 3 with swamp datastore migrate-v3, or run swamp serve here yourself.`;
}

/** what becomes of a run that was cut off */
export type LocalRunNext =
  /** a serve goes on with it by itself */
  | "continues"
  /** a workflow run serve leaves to a person */
  | "recover"
  /** its behavior's transition was cut off, so a person says which state it is in */
  | "set-state"
  /** a method that moves nothing */
  | "run-again";

export interface LocalInterruptedRun {
  readonly id: string;
  /** a workflow's name, or a behavior's and its method */
  readonly what: string;
  /** the workflow, or the behavior */
  readonly name: string;
  readonly next: LocalRunNext;
  /** steps that were cut off and have no guard */
  readonly unguarded: readonly string[];
}

export interface LocalServeFacts {
  /** null when the repo is not served by up */
  readonly name: string | null;
  readonly wantedActive: boolean;
  readonly hostLive: boolean;
  readonly state: ObservedServeState | null;
  readonly stateReason: string | null;
  /** null when the serve could not be asked, with the reason beside it */
  readonly listening:
    | {
      readonly enabled: boolean;
      readonly looked: boolean;
      readonly types: readonly string[];
    }
    | null;
  readonly unreachable: string | null;
  /** types whose lifecycle has triggers, with or without a behavior yet */
  readonly declaredTypes: readonly string[];
  /** a trigger the serve would fire and see refused */
  readonly triggerProblems: readonly string[];
  /** null for a sign-in up did not make */
  readonly signIn: LocalSignInDates | null;
  /** the serve that leads a shared datastore; this repo's own once it is ready */
  readonly datastoreServe: DatastoreServe | null;
  /** why this process could not read a shared datastore */
  readonly datastoreUnreadable: string | null;
  /** how the serve is given the datastore's sign-in, where it needs one */
  readonly signInHint: string | null;
}

export type LocalServeHealth =
  | { readonly kind: "stopped" }
  | { readonly kind: "starting"; readonly reason: string }
  | { readonly kind: "unhealthy"; readonly reasons: readonly string[] }
  | { readonly kind: "healthy" };

/** the host is judged first: a killed one leaves files that still say ready */
export function localServeHealth(
  facts: LocalServeFacts,
  now: Date,
): LocalServeHealth {
  if (facts.name === null || !facts.wantedActive) return { kind: "stopped" };
  if (!facts.hostLive) {
    return { kind: "unhealthy", reasons: ["the serve host is not running"] };
  }
  const other = facts.datastoreServe;
  // one on this computer is not ours while ours is down, and may be ours otherwise
  const down = facts.state === "backoff" || facts.state === "failed";
  if (other !== null && (down || !other.onThisComputer)) {
    return {
      kind: "unhealthy",
      reasons: [
        `waiting: ${
          escapeControlCharacters(other.holder)
        } (pid ${other.pid}) serves this datastore. ${
          facts.state === "failed"
            ? "Once that serve has stopped, run swamp serve local up again"
            : "This repo's serve goes on once that one has stopped"
        }`,
      ],
    };
  }
  if (facts.state === null || facts.state === "starting") {
    return { kind: "starting", reason: "its serve has not finished starting" };
  }
  if (facts.state !== "ready") {
    return {
      kind: "unhealthy",
      reasons: [
        `its serve is ${facts.state}${
          facts.stateReason === null ? "" : `: ${facts.stateReason}`
        }`,
        ...(down && facts.signInHint !== null ? [facts.signInHint] : []),
      ],
    };
  }
  const reasons: string[] = [];
  let looking = false;
  if (
    facts.signIn !== null && Date.parse(facts.signIn.expiresAt) <= now.getTime()
  ) {
    reasons.push(
      `your sign-in ended on ${facts.signIn.expiresAt}; swamp serve local up makes a new one`,
    );
  }
  if (facts.listening === null) {
    reasons.push(
      `its serve did not answer: ${facts.unreachable ?? "no reason given"}`,
    );
  } else if (!facts.listening.enabled) {
    reasons.push("lifecycle triggers are turned off in its serve.yaml");
  } else if (!facts.listening.looked) {
    looking = true;
  } else {
    const types = new Set(facts.listening.types);
    const missing = facts.declaredTypes.filter((type) => !types.has(type));
    if (missing.length > 0) {
      reasons.push(
        `its serve does not react to the lifecycle of ${missing.join(", ")}`,
      );
    }
  }
  for (const problem of facts.triggerProblems) reasons.push(problem);
  if (facts.datastoreUnreadable !== null) {
    reasons.push(
      `this command could not read the datastore itself: ${facts.datastoreUnreadable}`,
    );
  }
  if (reasons.length > 0) return { kind: "unhealthy", reasons };
  return looking
    ? {
      kind: "starting",
      reason:
        "its serve has not looked at the lifecycles yet, which it does within 30 seconds; nothing that happens before then is missed",
    }
    : { kind: "healthy" };
}

/** how long the host keeps running; scripts read these values in up's JSON output */
export type LocalHostLasts =
  | "survives-restart"
  | "while-signed-in"
  | "until-restart";

/** null where nothing certain can be said, as for a service the user installed */
export function localHostLasts(input: {
  readonly record: HostRecordView;
  readonly installedService: boolean;
  /** null off Linux, or where it could not be learned */
  readonly lingering: boolean | null;
}): LocalHostLasts | null {
  if (input.record.kind !== "found" || input.record.liveness !== "live") {
    return null;
  }
  const { startedBy } = input.record.record;
  if (input.installedService) {
    // another host may run while the service is down, and the service starts again later
    if (startedBy !== "daemon") return null;
    return input.lingering === false ? "while-signed-in" : "survives-restart";
  }
  return startedBy === "detached" ? "until-restart" : null;
}
