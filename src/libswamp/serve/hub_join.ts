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

import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import {
  validateHubUrl,
  type Version2Readiness,
} from "../../serve/serve_config.ts";
import {
  addFederationMember,
  newFederationMemberFile,
  ServeConfigEditRefused,
  stampVersion2,
} from "../../serve/serve_config_upgrade.ts";

export interface HubJoinDeps {
  /** the serve.yaml text, or null when there is none */
  readonly readConfig: () => Promise<string | null>;
  readonly readiness: (text: string) => Version2Readiness | null;
  /** an atomic write, creating the parent directory */
  readonly writeConfig: (text: string) => Promise<void>;
  readonly tokenFileExists: () => Promise<boolean>;
}

export interface HubJoinInput {
  readonly configPath: string;
  /** false when --config named another file, which serve reads only when given it too */
  readonly defaultConfig: boolean;
  /** the hub URL as given; never echoed in an error */
  readonly hubUrl: string;
  /** the join token file as serve.yaml will name it */
  readonly tokenFile: string;
}

export interface HubJoinData {
  readonly configPath: string;
  readonly defaultConfig: boolean;
  /** none: a new file was written; 1: stamped version 2 first; 2: already version 2 */
  readonly fromVersion: "none" | 1 | 2;
  readonly hubUrl: string;
  readonly tokenFile: string;
}

export type HubJoinEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: HubJoinData }
  | { kind: "error"; error: SwampError };

export const ALREADY_FEDERATED_CODE = "already_federated";

/** serve does the joining at its next start */
export async function* hubJoin(
  _ctx: LibSwampContext,
  deps: HubJoinDeps,
  input: HubJoinInput,
): AsyncGenerator<HubJoinEvent> {
  yield* withGeneratorSpan(
    "swamp.serve.hub.join",
    {},
    (async function* (): AsyncGenerator<HubJoinEvent> {
      yield { kind: "resolving" };
      let hubUrl: string;
      try {
        hubUrl = validateHubUrl(input.hubUrl, input.configPath, "hub URL");
      } catch (error) {
        yield { kind: "error", error: failure("invalid_hub_url", error) };
        return;
      }
      try {
        if (!await deps.tokenFileExists()) {
          yield {
            kind: "error",
            error: {
              code: "token_file_missing",
              message:
                `The join token file ${input.tokenFile} does not exist; save the token from swamp serve member token create there first`,
            },
          };
          return;
        }
        const text = await deps.readConfig();
        let fromVersion: HubJoinData["fromVersion"] = "none";
        let next: string;
        if (text === null) {
          next = newFederationMemberFile(hubUrl, input.tokenFile);
        } else {
          const readiness = deps.readiness(text);
          fromVersion = readiness?.version ?? 1;
          if (readiness !== null && !readiness.ready) {
            yield { kind: "error", error: notReady(readiness) };
            return;
          }
          next = addFederationMember(
            stampVersion2(text),
            hubUrl,
            input.tokenFile,
          );
        }
        await deps.writeConfig(next);
        yield {
          kind: "completed",
          data: {
            configPath: input.configPath,
            defaultConfig: input.defaultConfig,
            fromVersion,
            hubUrl,
            tokenFile: input.tokenFile,
          },
        };
      } catch (error) {
        if (
          error instanceof ServeConfigEditRefused &&
          error.reason === "already_federated"
        ) {
          yield { kind: "error", error: alreadyFederated() };
          return;
        }
        yield { kind: "error", error: failure("hub_join_failed", error) };
      }
    })(),
  );
}

function notReady(readiness: Version2Readiness): SwampError {
  const keys = readiness.refusals.map((refusal) =>
    refusal.suggestion === undefined
      ? refusal.key
      : `${refusal.key} (did you mean ${refusal.suggestion}?)`
  );
  return {
    code: "not_ready_for_version_2",
    message: `Joining a hub needs serve.yaml version 2, which would refuse ${
      keys.join(", ")
    }. Fix or remove them (swamp serve check-config lists them), then run join again.`,
  };
}

function alreadyFederated(): SwampError {
  return {
    code: ALREADY_FEDERATED_CODE,
    message:
      "serve.yaml already has a federation block: this serve is a hub, or belongs to one. " +
      "To move it to another hub, remove the member on its current hub (swamp serve member remove), " +
      "stop serve, run swamp serve hub forget --yes, and delete the federation block, then join again.",
  };
}

function failure(code: string, error: unknown): SwampError {
  return {
    code,
    message: error instanceof Error ? error.message : String(error),
  };
}
