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

import { bold, cyan, dim, green, red, yellow } from "@std/fmt/colors";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
// another serve may have supplied these strings, so log mode escapes them
import { escapeControlCharacters as shown } from "../../domain/control_characters.ts";
import type {
  HubLinkInstance,
  HubLinkState,
  HubLinkView,
} from "../../domain/serve/hub_link.ts";
import type { HubForgetData } from "../../libswamp/serve/hub_forget.ts";
import type { HubJoinData } from "../../libswamp/serve/hub_join.ts";
import type { OutputMode } from "./output.ts";

function key(label: string): string {
  return bold(cyan(`${label}:`));
}

function json(data: unknown): void {
  // deno-lint-ignore no-console
  console.log(JSON.stringify(data, null, 2));
}

function colorState(state: HubLinkState): string {
  switch (state) {
    case "joined":
      return green(state);
    case "joining":
    case "unjoined":
      return yellow(state);
    case "refused":
    case "mismatched":
      return red(state);
  }
}

const SET_TOKEN_HINT =
  "Not joined: set federation.join-token-file in serve.yaml to a token minted on the hub, then restart serve.";

const REFUSED_JOIN_HINTS: Record<string, string> = {
  name_taken:
    "The hub refused the join: a live member already has this name. Remove it on the hub, or set a join-token-file minted for another name, then restart serve.",
  join_refused:
    "The hub refused the join token (used, expired, revoked or unknown). Mint a new one, set it as the join-token-file, then restart serve.",
};

// the newest serve decides: an older instance's refusal is stale once a later serve started
function newestResult(instances: readonly HubLinkInstance[]): string | null {
  let newest: HubLinkInstance | undefined;
  for (const instance of instances) {
    if (newest === undefined || instance.startedAt > newest.startedAt) {
      newest = instance;
    }
  }
  return newest?.result ?? null;
}

function unjoinedHint(link: HubLinkView): string {
  if (link.joinTokenFileSet === false) return SET_TOKEN_HINT;
  const result = newestResult(link.instances);
  if (result !== null && Object.hasOwn(REFUSED_JOIN_HINTS, result)) {
    return REFUSED_JOIN_HINTS[result];
  }
  // undefined: a serve from before joinTokenFileSet, which cannot say
  if (link.joinTokenFileSet === undefined) return SET_TOKEN_HINT;
  return "Not joined yet: serve.yaml names a join-token-file. Start (or restart) serve to join, as federation is read only at startup; a running serve's log says why it has not joined.";
}

const STATE_HINTS: Record<HubLinkState, string | undefined> = {
  joined: undefined,
  joining: "A join is in flight; check again shortly.",
  unjoined: undefined,
  refused:
    "The hub removed this serve or revoked its credential; set a new join-token-file and restart serve to join again.",
  mismatched:
    "serve.yaml names another hub; this serve stays joined to the first. Run swamp serve hub forget --yes with serve stopped to leave it.",
};

function instanceLine(instance: HubLinkInstance): string {
  const status = instance.stoppedAt !== null
    ? dim(`stopped ${shown(instance.stoppedAt)}`)
    : instance.result === "ok"
    ? green(`ok, last check-in ${shown(String(instance.lastSuccessAt))}`)
    : instance.result === null && instance.lastAttemptAt === null
    ? dim("no check-in yet")
    : yellow(
      `${shown(instance.result ?? "no reply yet")}${
        instance.consecutiveFailures === 1
          ? " (1 failure)"
          : instance.consecutiveFailures > 1
          ? ` (${instance.consecutiveFailures} failures)`
          : ""
      }${
        instance.lastAttemptAt !== null
          ? `, last attempt ${shown(instance.lastAttemptAt)}`
          : ""
      }${
        instance.nextAttemptAt !== null
          ? `, next attempt ${shown(instance.nextAttemptAt)}`
          : ""
      }`,
    );
  return `  ${shown(instance.instanceId)}  ${status}`;
}

export function renderHubLink(
  data: { link: HubLinkView },
  mode: OutputMode,
): void {
  if (mode === "json") return json(data);
  const link = data.link;
  const lines = [
    `${key("Hub")} ${shown(link.hubUrl ?? link.configuredHubUrl)}${
      link.hubName !== null ? ` (${bold(shown(link.hubName))})` : ""
    }`,
  ];
  if (link.hubUrl !== null && link.hubUrl !== link.configuredHubUrl) {
    lines.push(`${key("serve.yaml names")} ${shown(link.configuredHubUrl)}`);
  }
  lines.push(`${key("State")} ${colorState(link.state)}`);
  if (link.memberName !== null) {
    lines.push(
      `${key("Member")} ${bold(shown(link.memberName))} ${
        dim(shown(link.memberId ?? ""))
      }`,
    );
  }
  if (link.joinedAt !== null) {
    lines.push(`${key("Joined")} ${shown(link.joinedAt)}`);
  }
  lines.push(key("Instances"));
  if (link.instances.length === 0) lines.push(dim("  none"));
  for (const instance of link.instances) lines.push(instanceLine(instance));
  const hint = link.state === "unjoined"
    ? unjoinedHint(link)
    : STATE_HINTS[link.state];
  if (hint !== undefined) lines.push("", dim(hint));
  writeOutput(lines.join("\n"));
}

export function renderHubForget(data: HubForgetData, mode: OutputMode): void {
  if (mode === "json") return json(data);
  if (!data.forgot) {
    writeOutput(dim("This serve had no hub link to forget."));
    return;
  }
  writeOutput([
    `${green("✓")} Forgot the link to ${
      data.hubUrl === null ? "its hub" : shown(data.hubUrl)
    }${
      data.memberName !== null ? ` as ${bold(shown(data.memberName))}` : ""
    }, and its credential.`,
    dim(
      "Run swamp serve hub join <hub-url> --token-file <path>, then start serve, to join a hub again.",
    ),
  ].join("\n"));
}

export function renderHubJoin(data: HubJoinData, mode: OutputMode): void {
  if (mode === "json") return json(data);
  const action = data.fromVersion === "none"
    ? "Wrote"
    : data.fromVersion === 1
    ? "Moved to version 2 and updated"
    : "Updated";
  const lines = [
    `${green("✓")} ${action} ${shown(data.configPath)} to join ${
      bold(shown(data.hubUrl))
    } with the join token in ${shown(data.tokenFile)}.`,
    dim(
      "Start (or restart) serve to join: federation is read only at startup. Then run swamp serve hub to watch the join.",
    ),
  ];
  if (!data.defaultConfig) {
    lines.push(
      yellow(
        `Serve reads this file only when started with --config ${
          shown(data.configPath)
        }.`,
      ),
    );
  }
  writeOutput(lines.join("\n"));
}
