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

import { workflowAccessResource } from "../../domain/access/access_resources.ts";
import { GrantBasedAccessDecisionService } from "../../domain/access/grant_based_access_decision_service.ts";
import {
  serveGrantFileEntries,
  type ServeGrantFiles,
} from "../../domain/access/grant_file_loader.ts";
import { buildFileGrant } from "../../domain/access/grant_file_reconciler.ts";
import { PolicySnapshot } from "../../domain/access/policy_snapshot.ts";
import { createConditionEvaluator } from "../../domain/access/policy_snapshot_loader.ts";
import { EVENT_SOURCE_PRINCIPAL } from "../../domain/access/service_principal.ts";
import { eventSourceTypeRegistry } from "../../domain/event_sources/event_source_type_registry.ts";
import { parseExtensionConfig } from "../../domain/extensions/extension_config.ts";
import { evaluateExtensionTypeTrust } from "../../domain/extensions/extension_type_trust.ts";
import { describePlacement } from "../../domain/remote/scheduler.ts";
import { isPlaced } from "../../domain/remote/source_placement.ts";
import { SecretRedactor } from "../../domain/secrets/secret_redactor.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import { findWorkflowByIdOrName } from "../../domain/workflows/workflow_lookup.ts";
import {
  messageOf,
  readConfigReferences,
  readsVault,
} from "../extension_config.ts";
import type { VaultSecretResolver } from "../webhook.ts";
import { untrustedMessage } from "./event_source_builder.ts";
import type { EventSourceConfigEntry } from "./event_source_config.ts";

export interface EventSourceFinding {
  readonly source: string;
  readonly message: string;
}

export interface EventSourceCheck {
  /** serve starts, with this source stopped */
  readonly errors: readonly EventSourceFinding[];
  readonly warnings: readonly EventSourceFinding[];
}

export interface EventSourceCheckDeps {
  /** loads a type that is installed; installs nothing */
  readonly loadType: (type: string) => Promise<void>;
  readonly trustedCollectives: () => Promise<readonly string[]>;
  readonly openVault: () => Promise<VaultSecretResolver>;
  readonly workflowRepo: Pick<WorkflowRepository, "findByName" | "findById">;
  /** whether the grant files let a source signal it; absent where no grant is needed */
  readonly grantFilesAllow?: (workflow: Workflow) => boolean;
  /** workflows may arrive through a datastore this check does not read */
  readonly workflowsMayBeElsewhere: boolean;
  /** the label keys a worker carries only when its token supplies them */
  readonly reservedLabelKeys: readonly string[];
}

/** what serve would find out only once it ran the sources; their form is checked with the file */
export async function checkEventSources(
  entries: readonly EventSourceConfigEntry[],
  deps: EventSourceCheckDeps,
): Promise<EventSourceCheck> {
  const errors: EventSourceFinding[] = [];
  const warnings: EventSourceFinding[] = [];
  for (const entry of entries) {
    const error = (message: string) =>
      errors.push({ source: entry.name, message });
    const warn = (message: string) =>
      warnings.push({ source: entry.name, message });
    await checkType(entry, deps, error, warn);
    await checkWorkflow(entry, deps, error, warn);
    checkPlacement(entry, deps, warn);
  }
  return { errors, warnings };
}

type Report = (message: string) => void;

async function checkType(
  entry: EventSourceConfigEntry,
  deps: EventSourceCheckDeps,
  error: Report,
  warn: Report,
): Promise<void> {
  const { type } = entry;
  try {
    await deps.loadType(type);
  } catch (cause) {
    return error(
      `event source '${type}' could not be loaded: ${messageOf(cause)}`,
    );
  }
  const info = eventSourceTypeRegistry.get(type);
  if (info === undefined) {
    return error(
      `event source '${type}' is not provided by any installed extension; pull the one that ships it`,
    );
  }
  const trust = evaluateExtensionTypeTrust(
    type,
    info.origin,
    await deps.trustedCollectives(),
  );
  // its schema is its own code, which must not see what the config refers to
  if (!trust.trusted) return error(untrustedMessage(type, trust.collective));

  const subject = `event source '${type}'`;
  const redactor = new SecretRedactor();
  let config: Record<string, unknown>;
  try {
    const given = entry.config ?? {};
    config = await readConfigReferences({
      subject,
      config: given,
      vault: readsVault(given) ? await deps.openVault() : undefined,
      redactor,
    });
  } catch (cause) {
    return warn(
      `its config was not checked, since a value it refers to cannot be read here: ${
        redactor.redact(messageOf(cause))
      }`,
    );
  }
  try {
    parseExtensionConfig(subject, info.configSchema, config, redactor);
  } catch (cause) {
    error(messageOf(cause));
  }
}

function checkPlacement(
  entry: EventSourceConfigEntry,
  { reservedLabelKeys }: EventSourceCheckDeps,
  warn: Report,
): void {
  if (!isPlaced(entry) || entry.target !== undefined) return;
  const keys = Object.keys(entry.labels ?? {});
  if (keys.some((key) => reservedLabelKeys.includes(key))) return;
  warn(
    `any worker with a valid enrollment token can say that it has ${
      describePlacement(entry)
    }, and would then get this source's config and could send events for it: place it by target, or by a label key that reserved-worker-labels lists and the worker's token binds`,
  );
}

async function checkWorkflow(
  { signal }: EventSourceConfigEntry,
  deps: EventSourceCheckDeps,
  error: Report,
  warn: Report,
): Promise<void> {
  let workflow: Awaited<ReturnType<typeof findWorkflowByIdOrName>>;
  try {
    workflow = await findWorkflowByIdOrName(deps.workflowRepo, signal.workflow);
  } catch (cause) {
    return error(
      `workflow "${signal.workflow}" could not be read: ${messageOf(cause)}`,
    );
  }
  if (workflow === null) {
    return deps.workflowsMayBeElsewhere
      ? warn(
        `no workflow here has the name or id "${signal.workflow}"; it may be in the datastore, which this check does not read`,
      )
      : error(
        `no workflow that loads has the name or id "${signal.workflow}"`,
      );
  }
  if (!workflow.declaresSignalKey(signal.key)) {
    error(
      `workflow "${workflow.name}" declares the key "${signal.key}" neither on a wait_for_signal step nor as trigger.signal`,
    );
  }
  if (deps.grantFilesAllow?.(workflow) === false) {
    warn(
      `no grant file lets service:event-source signal workflow "${workflow.name}", and without a grant the first event stops the source: allow service:event-source the action signal on workflow:${workflow.name}; a grant made with 'swamp access grant create' is not read here`,
    );
  }
}

/** decided on the grant files alone, as serve would if it held no other grant */
export function grantFilesAllowSignal(
  files: ServeGrantFiles,
  options: { readonly signalRequiresExplicitGrant: boolean },
): (workflow: Workflow) => boolean {
  const grants = serveGrantFileEntries(files).flatMap(
    ({ subject, ...entry }) =>
      subject.kind === "username"
        ? []
        : [buildFileGrant({ ...entry, subject }, "checked")],
  );
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(grants, [], createConditionEvaluator()),
    { runImpliesSignal: !options.signalRequiresExplicitGrant },
  );
  const principal = {
    principal: EVENT_SOURCE_PRINCIPAL,
    collectives: [],
    groups: [],
    client: undefined,
    delegation: undefined,
    agent: undefined,
  };
  return (workflow) =>
    (service.decide(principal, "signal", workflowAccessResource(workflow)) ??
      service.decide(principal, "admin", {
        kind: "access",
        name: "*",
        fields: {},
      }))?.effect === "allow";
}
