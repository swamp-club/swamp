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

import { UserError } from "../domain/errors.ts";
import type { PromotionItemContent } from "../domain/promotion/promotion_item.ts";
import { hostedWorkspaceAddress } from "../domain/workspace/workspace_address.ts";
import { parseWorkspaceName } from "../domain/workspace/workspace_name.ts";
import {
  type PromotionHost,
  promotionListing,
  type PromotionServer,
  readServerBehavior,
  readServerSchedule,
  readServerWorkflow,
} from "../libswamp/workspace/promotion_server.ts";
import {
  ExtensionListReplySchema,
  ExtensionPullReplySchema,
  ModelCreateReplySchema,
  ModelEditReplySchema,
  ModelSearchReplySchema,
  PromotionModelGetReplySchema,
  PromotionScheduleListReplySchema,
  PromotionSchedulePauseReplySchema,
  PromotionWorkflowGetReplySchema,
  ServeReloadReplySchema,
  VaultCreateReplySchema,
  VaultListKeysReplySchema,
  VaultSearchReplySchema,
  WorkflowCreateReplySchema,
  WorkflowEditReplySchema,
  WorkflowSearchReplySchema,
  WorkspaceChangeReplySchema,
  WorkspaceCreateReplySchema,
  WorkspaceGetReplySchema,
} from "../serve/reply_schemas.ts";
import type {
  ExtensionPullPayload,
  ModelCreatePayload,
  ModelEditPayload,
  ModelGetPayload,
  ModelSearchPayload,
  VaultCreatePayload,
  VaultListKeysPayload,
  WorkflowCreatePayload,
  WorkflowEditPayload,
  WorkflowGetPayload,
  WorkflowSchedulePausePayload,
  WorkspaceNamePayload,
} from "../serve/protocol.ts";
import { requestTimeoutMsFor } from "../infrastructure/profile/serve_settings.ts";
import {
  printableText,
  type PromotionSession,
  sendPromotionRequest,
} from "./promotion_session.ts";

/** a pull downloads, so it is given at least what the pull command gives it */
const PULL_TIMEOUT_MS = 300_000;

export const WRONG_WORKFLOW_PAUSED_CODE = "wrong_workflow_paused";
export const WRONG_WORKSPACE_CODE = "wrong_workspace";

function printableOrNull(text: string | null): string | null {
  return text === null ? null : printableText(text);
}

function pathOf(address: string): string | undefined {
  try {
    return new URL(address).pathname.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

function editContent(content: PromotionItemContent): string {
  // every JSON document is the same YAML document
  return JSON.stringify(content);
}

export function createPromotionServer(
  session: PromotionSession,
): PromotionServer {
  return {
    listBehaviors: async () => {
      const payload: ModelSearchPayload = { includeInternal: true };
      const { data } = await sendPromotionRequest(
        session,
        { type: "model.search", payload },
        ModelSearchReplySchema,
      );
      return promotionListing(
        data.results.map(({ id, name, type }) => ({ id, name, type })),
      );
    },
    listWorkflows: async () => {
      const { data } = await sendPromotionRequest(
        session,
        { type: "workflow.search" },
        WorkflowSearchReplySchema,
      );
      return promotionListing(
        data.results.map(({ id, name }) => ({ id, name })),
      );
    },
    listVaults: async () => {
      const { data } = await sendPromotionRequest(
        session,
        { type: "vault.search" },
        VaultSearchReplySchema,
      );
      return promotionListing(
        data.results.map(({ name, type }) => ({ name, type })),
      );
    },
    listExtensions: async () => {
      const { data } = await sendPromotionRequest(
        session,
        { type: "extension.list" },
        ExtensionListReplySchema,
      );
      return promotionListing(
        data.extensions.map(({ name, version }) => ({ name, version })),
      );
    },
    readBehavior: async (ref) => {
      const payload: ModelGetPayload = {
        modelIdOrName: ref.id,
        withDefinition: true,
      };
      const { data } = await sendPromotionRequest(
        session,
        { type: "model.get", payload },
        PromotionModelGetReplySchema,
      );
      return readServerBehavior(data, ref);
    },
    readWorkflow: async (ref, targets) => {
      const payload: WorkflowGetPayload = {
        workflowIdOrName: ref.id,
        withDefinition: true,
      };
      const { data } = await sendPromotionRequest(
        session,
        { type: "workflow.get", payload },
        PromotionWorkflowGetReplySchema,
      );
      return readServerWorkflow(data, ref, targets);
    },
    readSchedule: async (ref) => {
      const payload: WorkflowGetPayload = {
        workflowIdOrName: ref.id,
        withDefinition: true,
      };
      const { data } = await sendPromotionRequest(
        session,
        { type: "workflow.get", payload },
        PromotionWorkflowGetReplySchema,
      );
      return readServerSchedule(data, ref);
    },
    createBehavior: async (type, name) => {
      const payload: ModelCreatePayload = { typeArg: type, name };
      await sendPromotionRequest(
        session,
        { type: "model.create", payload },
        ModelCreateReplySchema,
      );
    },
    editBehavior: async (ref, content) => {
      const payload: ModelEditPayload = {
        modelIdOrName: ref.id,
        content: editContent(content),
      };
      await sendPromotionRequest(
        session,
        { type: "model.edit", payload },
        ModelEditReplySchema,
      );
    },
    createWorkflow: async (name) => {
      const payload: WorkflowCreatePayload = { name };
      await sendPromotionRequest(
        session,
        { type: "workflow.create", payload },
        WorkflowCreateReplySchema,
      );
    },
    editWorkflow: async (ref, content) => {
      const payload: WorkflowEditPayload = {
        workflowIdOrName: ref.id,
        content: editContent(content),
      };
      await sendPromotionRequest(
        session,
        { type: "workflow.edit", payload },
        WorkflowEditReplySchema,
      );
    },
    createVault: async (type, name) => {
      const payload: VaultCreatePayload = { vaultType: type, name };
      await sendPromotionRequest(
        session,
        { type: "vault.create", payload },
        VaultCreateReplySchema,
      );
    },
    listVaultKeys: async (name) => {
      const payload: VaultListKeysPayload = { vaultName: name };
      const { data } = await sendPromotionRequest(
        session,
        { type: "vault.list-keys", payload },
        VaultListKeysReplySchema,
      );
      return data.secretKeys;
    },
    pullExtension: async ({ name, version, channel, force }) => {
      const payload: ExtensionPullPayload = {
        extensionName: `${name}@${version}`,
        ...(channel !== undefined ? { channel } : {}),
        ...(force !== undefined ? { force } : {}),
      };
      const { serveReload } = await sendPromotionRequest(
        session,
        { type: "extension.pull", payload },
        ExtensionPullReplySchema,
        {
          timeoutMs: Math.max(
            PULL_TIMEOUT_MS,
            requestTimeoutMsFor(session.server),
          ),
        },
      );
      return {
        reloaded: serveReload?.status === "ok",
        errors: (serveReload?.errors ?? []).map(printableText),
      };
    },
    reload: async () => {
      const reply = await sendPromotionRequest(
        session,
        { type: "serve.reload" },
        ServeReloadReplySchema,
      );
      return {
        reloaded: reply.success === true,
        errors: reply.errors.map(printableText),
      };
    },
    listSchedules: async () => {
      const { data } = await sendPromotionRequest(
        session,
        { type: "workflow.schedule.list" },
        PromotionScheduleListReplySchema,
      );
      return data.schedules.map((entry) => ({
        workflowId: entry.workflowId,
        workflowName: entry.workflowName,
        schedule: entry.schedule,
        paused: entry.paused,
      }));
    },
    pauseSchedule: async (ref, reason) => {
      const payload: WorkflowSchedulePausePayload = {
        workflowIdOrName: ref.id,
        reason,
      };
      const { data } = await sendPromotionRequest(
        session,
        { type: "workflow.schedule.pause", payload },
        PromotionSchedulePauseReplySchema,
      );
      // the serve looks a name up before an id, and nothing else guards a pause
      if (data.workflowId !== ref.id || data.workflowName !== ref.name) {
        throw new UserError(
          `The server paused the schedule of workflow "${
            printableText(data.workflowName)
          }" in place of "${
            printableText(ref.name)
          }". Resume it, and pause the one meant, on the server.`,
          WRONG_WORKFLOW_PAUSED_CODE,
        );
      }
    },
    close: () => session.close(),
  };
}

export function createPromotionHost(session: PromotionSession): PromotionHost {
  return {
    getWorkspace: async (name) => {
      const payload: WorkspaceNamePayload = { name: parseWorkspaceName(name) };
      const { data } = await sendPromotionRequest(
        session,
        { type: "workspace.get", payload },
        WorkspaceGetReplySchema,
      );
      requireAnswerFor(session, payload.name, data);
      return {
        name: data.name,
        address: data.address,
        wanted: printableOrNull(data.wanted),
        state: printableOrNull(data.state),
        reason: printableOrNull(data.reason),
        owner: data.owner === "host" || data.owner === "operator"
          ? data.owner
          : null,
      };
    },
    createWorkspace: async (name) => {
      const payload: WorkspaceNamePayload = { name: parseWorkspaceName(name) };
      const { data } = await sendPromotionRequest(
        session,
        { type: "workspace.create", payload },
        WorkspaceCreateReplySchema,
      );
      requireAnswerFor(session, payload.name, data);
    },
    resumeWorkspace: async (name) => {
      const payload: WorkspaceNamePayload = { name: parseWorkspaceName(name) };
      const { data } = await sendPromotionRequest(
        session,
        { type: "workspace.resume", payload },
        WorkspaceChangeReplySchema,
      );
      requireAnswerFor(session, payload.name, data);
    },
    close: () => session.close(),
  };
}

function requireAnswerFor(
  session: PromotionSession,
  name: string,
  data: { readonly name: string; readonly address?: string },
): void {
  if (data.name !== name) {
    throw new UserError(
      `The server answered for workspace "${
        printableText(data.name)
      }" in place of "${name}". Check that --server is the host's address.`,
      WRONG_WORKSPACE_CODE,
    );
  }
  // a root answers on any path, and its own serve on every path under it
  if (
    data.address !== undefined &&
    pathOf(data.address) !==
      pathOf(hostedWorkspaceAddress(session.server, name))
  ) {
    throw new UserError(
      `The server has workspace "${name}" at ${
        printableText(data.address)
      }, which is not a path under the address given. Check that --server is the host's address.`,
      WRONG_WORKSPACE_CODE,
    );
  }
}
