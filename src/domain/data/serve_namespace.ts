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
import { restoreNamespace } from "./namespace.ts";

/** the empty string is a serve, or a checkout, without a namespace */
export interface NamespacePair {
  readonly checkout: string;
  /** undefined when the serve does not say, as one from before this field */
  readonly serve: string | undefined;
}

/**
 * "refuse" where the checkout's own configuration names both the server and
 * another namespace; "note" where the user named the server for the command
 */
export function serveNamespaceVerdict(
  { checkout, serve }: NamespacePair,
  serverFrom: "checkout" | "user",
): "same" | "note" | "refuse" {
  if (checkout === "" || serve === undefined || checkout === serve) {
    return "same";
  }
  return serverFrom === "checkout" ? "refuse" : "note";
}

/** a namespace is lower case, and .swamp.yaml is written by hand */
export function normalisedNamespace(value: string): string {
  return value.trim().toLowerCase();
}

/** the reply is the serve's text and is shown, so only a valid name is taken */
export function reportedNamespace(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const namespace = normalisedNamespace(value);
  if (namespace === "") return "";
  try {
    return restoreNamespace(namespace);
  } catch {
    return undefined;
  }
}

const shown = (namespace: string) =>
  namespace === "" ? "no namespace" : `namespace ${namespace}`;

export function namespaceMismatchText(
  server: string,
  { checkout, serve }: NamespacePair,
): string {
  const uses = serve === undefined ? "another namespace" : shown(serve);
  const change = serve === undefined
    ? "Set datastore.namespace in .swamp.yaml to the serve's namespace"
    : serve === ""
    ? "Remove datastore.namespace from .swamp.yaml"
    : `Set datastore.namespace to ${serve} in .swamp.yaml`;
  return `This checkout is set to ${
    shown(checkout)
  }, but the serve at ${server} uses ${uses}. ${change}, or connect to the serve for ${
    shown(checkout)
  }.`;
}

export function namespaceNoteText(
  server: string,
  { checkout, serve = "" }: NamespacePair,
): string {
  return `Runs on ${server} in ${
    shown(serve)
  }; this checkout's namespace is ${checkout}.`;
}
