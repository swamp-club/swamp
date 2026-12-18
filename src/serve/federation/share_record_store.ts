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

import type { Data } from "../../domain/data/data.ts";
import { DataDeleteService } from "../../domain/data/data_delete_service.ts";
import {
  SERVE_SHARE_MODEL_TYPE,
  SHARE_TAGS,
} from "../../domain/models/serve/serve_share_names.ts";
import { normalizedUuid } from "../../domain/serve/instance_id.ts";
import { ShareDigest, ShareName } from "../../domain/serve/share_name.ts";
import { runInRootUnitOfWork } from "../../infrastructure/persistence/repo_unit_of_work.ts";
import type { ShareRecords, StoredShare } from "./federation_hub.ts";
import {
  type RepoMemberMethodRunnerOptions,
  runServeMethod,
} from "./member_record_store.ts";

function isUuid(value: string | undefined): value is string {
  return value !== undefined && normalizedUuid(value) === value;
}

/** undefined for data that is not a share record this hub wrote */
function storedShareOf(modelId: string, data: Data): StoredShare | undefined {
  if (data.isDeleted || data.isRenamed) return undefined;
  const tags = data.tags;
  const share = tags[SHARE_TAGS.share];
  const instanceId = tags[SHARE_TAGS.instanceId];
  const memberId = tags[SHARE_TAGS.memberId];
  const digest = tags[SHARE_TAGS.digest];
  if (
    share === undefined || ShareName.problem(share) !== undefined ||
    !isUuid(instanceId) || !isUuid(memberId) || !ShareDigest.isValid(digest)
  ) {
    return undefined;
  }
  return {
    modelId,
    dataName: data.name,
    share,
    instanceId,
    memberId,
    digest,
    withdrawn: tags[SHARE_TAGS.withdrawn] === "true",
  };
}

/** swamp/serve-share records as swamp data, written through the type's methods */
export function repoShareRecords(
  options: RepoMemberMethodRunnerOptions,
): ShareRecords {
  const { repoContext, flush } = options;
  return {
    async list(memberName) {
      if (memberName === undefined) {
        const items = await repoContext.unifiedDataRepo.findAllForType(
          SERVE_SHARE_MODEL_TYPE,
        );
        return items.flatMap(({ data, modelId }) => {
          const stored = storedShareOf(modelId, data);
          return stored === undefined ? [] : [stored];
        });
      }
      const definition = await repoContext.definitionRepo.findByName(
        SERVE_SHARE_MODEL_TYPE,
        memberName,
      );
      if (definition === null) return [];
      const items = await repoContext.unifiedDataRepo.findAllForModel(
        SERVE_SHARE_MODEL_TYPE,
        definition.id,
      );
      return items.flatMap((data) => {
        const stored = storedShareOf(definition.id, data);
        return stored === undefined ? [] : [stored];
      });
    },
    async run(memberName, call) {
      await runServeMethod(
        options,
        SERVE_SHARE_MODEL_TYPE,
        memberName,
        call.method,
        call.inputs as unknown as Record<string, unknown>,
      );
    },
    async delete(shares) {
      if (shares.length === 0) return;
      const service = new DataDeleteService(
        repoContext.unifiedDataRepo,
        repoContext.definitionRepo,
      );
      await runInRootUnitOfWork(repoContext, { flush }, async () => {
        for (const share of shares) {
          // a share's lifetime is its instance's, so a log that still shows it does not keep it
          await service.delete(share.modelId, share.dataName, undefined, {
            byId: true,
            force: true,
          });
        }
      });
    },
  };
}
