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

import { assert } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { ActiveRunRegistry } from "../src/serve/active_run_registry.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import type { AuditEmitter } from "../src/domain/serve_audit/audit_emitter.ts";
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { GrantBasedAccessDecisionService } from "../src/domain/access/grant_based_access_decision_service.ts";
import { PolicySnapshot } from "../src/domain/access/policy_snapshot.ts";
import type { PolicySnapshotLoader } from "../src/domain/access/policy_snapshot_loader.ts";
import { createConditionEvaluator } from "../src/domain/access/policy_snapshot_loader.ts";
import {
  createServeCtx,
  grant,
  type ServeRepo,
} from "./serve_request_harness.ts";

export function workflowGrant(
  actions: Grant["actions"],
  pattern = "*",
  effect: Grant["effect"] = "allow",
): Grant {
  return grant({ actions, effect, resource: { kind: "workflow", pattern } });
}

export function ctxWith(
  repo: ServeRepo,
  grants: Grant[],
  options: { runImpliesSignal?: boolean; audit?: AuditEvent[] } = {},
): ConnectionContext {
  const ctx = createServeCtx(repo, grants);
  return {
    ...ctx,
    policySnapshotLoader: {
      decisionService: new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], createConditionEvaluator()),
        { runImpliesSignal: options.runImpliesSignal ?? true },
      ),
    } as unknown as PolicySnapshotLoader,
    ...(options.audit
      ? {
        auditEmitter: {
          emit: (event: AuditEvent) => options.audit!.push(event),
        } as unknown as AuditEmitter,
        instanceId: "test-instance",
      }
      : {}),
  };
}

export interface Settling {
  activeRunRegistry: ActiveRunRegistry;
  /** calls into the ctx's repositories still under way */
  calls: { readonly pending: number };
}

export type TrackedCtx = ConnectionContext & Settling;

function tracked<T extends object>(target: T, calls: { pending: number }): T {
  return new Proxy(target, {
    get(of, name) {
      const member = Reflect.get(of, name, of);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => {
        const result = member.apply(of, args);
        if (!(result instanceof Promise)) return result;
        calls.pending++;
        return result.finally(() => calls.pending--);
      };
    },
  });
}

/** counts the calls a run makes into these repositories, for `settled` */
export function trackedRepoContext<T extends ServeRepo["repoContext"]>(
  repoContext: T,
  calls: { pending: number },
): T {
  const waits = repoContext.signalWaits;
  assert(waits?.supported);
  return {
    ...repoContext,
    workflowRepo: tracked(repoContext.workflowRepo, calls),
    workflowRunRepo: tracked(repoContext.workflowRunRepo, calls),
    signalWaits: { ...waits, store: tracked(waits.store, calls) },
  };
}

export function serveCtx(
  repo: ServeRepo,
  grants: Grant[],
  audit?: AuditEvent[],
): TrackedCtx {
  const calls = { pending: 0 };
  return {
    ...ctxWith(
      { ...repo, repoContext: trackedRepoContext(repo.repoContext, calls) },
      grants,
      audit ? { audit } : {},
    ),
    activeRunRegistry: new ActiveRunRegistry(),
    calls,
  };
}

/** a run leaves the registry before its launch has released its item */
export async function settled(ctx: Settling) {
  await waitFor(
    () => ctx.activeRunRegistry.list().length === 0 && ctx.calls.pending === 0,
    "every run a signal started has left the registry and released its item",
  );
}
