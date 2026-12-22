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

/**
 * a run refused only at its first commit would already have run its steps' side
 * effects; the commit-time refusal stays the backstop for any write this list
 * misses
 */

import {
  type ServeLeader,
  ServeNotLeaderError,
} from "../domain/datastore_v3/serve_leader.ts";
import { CONFIRMED_WRITE_REQUESTS } from "./write_confirmation.ts";
import {
  type ForwardOptions,
  type LeaderLink,
  notLeaderResponse,
} from "./leader_link.ts";

export const FOLLOWER_FORWARDED_REQUESTS: ReadonlySet<string> = new Set([
  ...CONFIRMED_WRITE_REQUESTS,
  // Writes outside the commit log, or whose reply confirms them itself.
  "vault.put",
  "workflow.signal",
  "workflow.trigger.set",
  "workflow.trigger.remove",
  "workflow.schedule.pause",
  "workflow.schedule.resume",
  "datastore.claim",
  "datastore.release",
  "datastore.history.compact",
  // a read, sent on because the leader's log is whole; a follower's omits what it folded
  "datastore.log",
  "datastore.setup.extension",
  "worker.verify",
  "model.evaluate",
  "workflow.evaluate",
  "doctor.datastores",
  "doctor.vaults",
  "doctor.secrets",
  "doctor.workflows",
  "doctor.extensions",
  "serve.reload",
  "app.approve",
  "app.revoke",
  "audit.rotate-key",
  "run.attach",
  // a follower can lag a mint or rotate it just forwarded
  "access.token.reveal",
  "worker.token.reveal",
  // so an operator never reads a copy behind a revoke they just made
  "access.integration.list",
  "access.delegation.list",
  // only the leader holds the delegation store, which confirms its own writes
  "access.delegation.end",
  // control-plane writes, ordered by the leader's federation transitions
  "federation.token.create",
  "federation.token.revoke",
  // so every viewer reads the leader's checkout, whichever node they reached
  "file.read",
  "file.list",
]);

/**
 * answered by the node holding the host's state folder, so a follower takes them
 * as it does reads; four of them change it, so none is ever a cookie's to send
 */
export const HOST_FOLDER_REQUESTS: ReadonlySet<string> = new Set([
  "workspace.create",
  "workspace.list",
  "workspace.get",
  "workspace.suspend",
  "workspace.resume",
  "workspace.delete",
  // the codes it issues are held by this node, where the redeem route also lands
  "workspace.sign-in",
  "workspace.log",
  "host.get",
]);

export const FOLLOWER_READ_REQUESTS: ReadonlySet<string> = new Set([
  "server.version",
  "access.grant.list",
  "access.group.list",
  "access.group.list-idp",
  "access.check",
  "access.can-i",
  "data.get",
  "data.query",
  "data.list",
  "data.search",
  "data.versions",
  "model.lifecycle.history",
  "model.search",
  "model.method.describe",
  "workflow.search",
  "workflow.approvals",
  "vault.get",
  "audit.timeline",
  "audit.query",
  "audit.verify",
  "audit.export",
  "audit.subscribe",
  "audit.unsubscribe",
  "commits.subscribe",
  "commits.head",
  "data.subscribe",
  "audit.alerts",
  "audit.report",
  "summarise",
  "report.get",
  "report.search",
  "report.describe",
  "report.type.search",
  "model.get",
  "model.output.get",
  "model.output.data",
  "model.output.logs",
  "model.output.search",
  "execution.search",
  "model.usage.summary",
  "model.method.history.get",
  "model.method.history.logs",
  "model.method.history.search",
  "model.validate",
  "workflow.get",
  "workflow.history.get",
  "workflow.history.logs",
  "workflow.history.search",
  "workflow.run.search",
  "workflow.run.summary",
  "workflow.schema",
  "workflow.waits",
  "vault.describe",
  "vault.inspect",
  "vault.search",
  "vault.list-keys",
  "vault.audit-trail",
  "vault.read-secret",
  "worker.list",
  "worker.queue.list",
  "worker.lease.list",
  "datastore.status",
  "extension.list",
  "app.list",
  // writes only its launch record, which any instance may, as with sessions
  "app.launch",
  "extension.search",
  "extension.info",
  "extension.outdated",
  "run.history",
  "access.token.list",
  "model.type.describe",
  "model.type.search",
  "workflow.validate",
  "workflow.trigger.get",
  "workflow.schedule.list",
  "vault.type.search",
  "worker.token.list",
  "datastore.namespace.list",
  "cluster.instances",
  "serve.config",
  "federation.member.list",
  "federation.member.get",
  "federation.share.list",
  "federation.share.get",
  "federation.token.list",
  "federation.link.get",
  ...HOST_FOLDER_REQUESTS,
]);

/**
 * called once the caller is authenticated, so only a caller learns which node
 * leads
 */
export function followerHttpRefusal(
  type: string,
  gate: FollowerGate | undefined,
): Response | undefined {
  const refusal = followerRefusal(type, gate);
  if (refusal === undefined) return undefined;
  return notLeaderResponse(refusal);
}

/**
 * called once the caller is authenticated, so only a caller reaches the leader
 * through this node
 */
export function followerHttpForward(
  type: string,
  req: Request,
  ctx: { followerGate?: FollowerGate; leaderLink?: LeaderLink },
  options: ForwardOptions = {},
): Promise<Response> | undefined {
  const refusal = followerRefusal(type, ctx.followerGate);
  if (refusal === undefined) return undefined;
  if (!refusal.reads && ctx.leaderLink !== undefined) {
    return ctx.leaderLink.forward(req, options);
  }
  return Promise.resolve(notLeaderResponse(refusal));
}

export interface FollowerGate {
  readonly role: "leader" | "follower";
  leader(): ServeLeader | undefined;
  isStale(): boolean;
  leadUnconfirmed?(): boolean;
}

const FEED_REQUESTS: ReadonlySet<string> = new Set([
  "commits.head",
  "commits.subscribe",
  "data.subscribe",
]);

export function followerRefusal(
  type: string,
  gate: FollowerGate | undefined,
  // the leader decides, so what it supports is only its own to answer
  forLeader = false,
): ServeNotLeaderError | undefined {
  if (gate === undefined) return undefined;
  if (gate.role === "leader") {
    // as the datastore API does: a leader that may have been taken over
    // feeds no commit
    return FEED_REQUESTS.has(type) && gate.leadUnconfirmed?.() === true
      ? new ServeNotLeaderError(undefined)
      : undefined;
  }
  if (forLeader || !FOLLOWER_READ_REQUESTS.has(type)) {
    return new ServeNotLeaderError(gate.leader());
  }
  // the version handshake answers whatever the copy's age
  if (type !== "server.version" && gate.isStale()) {
    return new ServeNotLeaderError(gate.leader(), true);
  }
  return undefined;
}
