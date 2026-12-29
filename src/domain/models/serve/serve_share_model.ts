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

import { z } from "zod";
import {
  defineModel,
  type MethodContext,
  type MethodResult,
  type ModelDefinition,
} from "../model.ts";
import { InstanceId, normalizedUuid } from "../../serve/instance_id.ts";
import {
  type ServeShareRecord,
  ServeShareRecordSchema,
} from "../../serve/serve_share.ts";
import { ShareDigest, ShareName } from "../../serve/share_name.ts";
import {
  SERVE_SHARE_MODEL_TYPE,
  SERVE_SHARE_SPEC,
  SHARE_TAGS,
  shareDataName,
} from "./serve_share_names.ts";

export { SERVE_SHARE_MODEL_TYPE };

const uuid = z.string().refine((value) => normalizedUuid(value) === value, {
  message: "expected a lower-case UUID",
});
const shareName = z.string().refine(
  (value) => ShareName.problem(value) === undefined,
  { message: "expected a share name, <extension>/<share>" },
);

async function readShare(
  context: MethodContext,
  dataName: string,
): Promise<ServeShareRecord | null> {
  const raw = await context.readResource!(dataName);
  if (raw === null) return null;
  const parsed = ServeShareRecordSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function writeShare(
  context: MethodContext,
  dataName: string,
  record: ServeShareRecord,
): Promise<MethodResult> {
  const handle = await context.writeResource!(
    SERVE_SHARE_SPEC,
    dataName,
    record as unknown as Record<string, unknown>,
    {
      tags: {
        [SHARE_TAGS.share]: record.share,
        [SHARE_TAGS.instanceId]: record.instanceId,
        [SHARE_TAGS.memberId]: record.memberId,
        [SHARE_TAGS.digest]: record.digest,
        [SHARE_TAGS.withdrawn]: String(record.withdrawn),
      },
    },
  );
  return { dataHandles: [handle] };
}

const StoreArgsSchema = z.object({
  memberId: uuid,
  instanceId: uuid,
  share: shareName,
  digest: z.string().refine((value) => ShareDigest.isValid(value), {
    message: "expected 64 lower-case hex characters",
  }),
  receivedAt: z.string().datetime(),
  document: z.unknown(),
});

/** a document whose digest the latest version already holds writes nothing */
async function store(
  args: z.infer<typeof StoreArgsSchema>,
  context: MethodContext,
): Promise<MethodResult> {
  const share = ShareName.parse(args.share);
  const dataName = await shareDataName(
    share,
    InstanceId.create(args.instanceId),
  );
  const existing = await readShare(context, dataName);
  if (
    existing !== null && existing.memberId === args.memberId &&
    existing.digest === args.digest && !existing.withdrawn
  ) {
    return { dataHandles: [] };
  }
  return await writeShare(context, dataName, {
    memberName: context.definition.name,
    memberId: args.memberId,
    instanceId: args.instanceId,
    share: share.value,
    digest: args.digest,
    receivedAt: args.receivedAt,
    withdrawn: false,
    document: args.document,
  });
}

const WithdrawArgsSchema = z.object({
  instanceId: uuid,
  share: shareName,
});

async function withdraw(
  args: z.infer<typeof WithdrawArgsSchema>,
  context: MethodContext,
): Promise<MethodResult> {
  const dataName = await shareDataName(
    ShareName.parse(args.share),
    InstanceId.create(args.instanceId),
  );
  const existing = await readShare(context, dataName);
  if (existing === null || existing.withdrawn) return { dataHandles: [] };
  return await writeShare(context, dataName, { ...existing, withdrawn: true });
}

export const serveShareModel: ModelDefinition = defineModel({
  type: SERVE_SHARE_MODEL_TYPE,
  version: "2026.12.18.1",
  resources: {
    [SERVE_SHARE_SPEC]: {
      description:
        "A federation member instance's latest document for one share, as its hub received it",
      schema: ServeShareRecordSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    store: {
      description:
        "Store a member instance's share document when its digest changed",
      kind: "action",
      arguments: StoreArgsSchema,
      execute: store,
    },
    withdraw: {
      description:
        "Mark a share the member no longer sends as withdrawn, keeping its last document",
      kind: "action",
      arguments: WithdrawArgsSchema,
      execute: withdraw,
    },
  },
});
