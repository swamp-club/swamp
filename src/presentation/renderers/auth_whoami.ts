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

import {
  type AuthWhoamiEvent,
  rollUpPlanName,
} from "../../libswamp/auth/whoami.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { redactServerUrl } from "../../domain/auth/server_url.ts";
import { bold, cyan } from "@std/fmt/colors";
import { collectiveLines } from "./collective_standing.ts";
import { escapeControlCharacters as esc } from "../../domain/control_characters.ts";

export interface AuthWhoamiRendererOptions {
  effectiveServeUrl?: string;
  profile?: string;
}

class LogAuthWhoamiRenderer implements Renderer<AuthWhoamiEvent> {
  constructor(private readonly options: AuthWhoamiRendererOptions) {}

  handlers(): EventHandlers<AuthWhoamiEvent> {
    return {
      loading_credentials: () => {},
      contacting_server: () => {},
      completed: (e) => {
        // identity fields come from swamp-club's whoami
        const serverUrl = esc(e.identity.serverUrl);
        if (e.identity.collectiveToken) {
          writeOutput(
            `Collective token: ${
              esc(e.identity.collectiveSlug ?? "")
            } on ${serverUrl}`,
          );
          if (e.identity.scopes && e.identity.scopes.length > 0) {
            writeOutput(`Scopes: ${e.identity.scopes.map(esc).join(", ")}`);
          }
        } else {
          writeOutput(
            `${esc(e.identity.username)} (${
              esc(e.identity.email)
            }) on ${serverUrl}`,
          );
        }

        if (e.identity.fingerprint) {
          writeOutput(`Fingerprint: ${esc(e.identity.fingerprint)}`);
        }

        if (e.identity.postQuantumSignature) {
          writeOutput(
            `Post-quantum signature: ${e.identity.postQuantumSignature}`,
          );
        }

        if (this.options.profile) {
          writeOutput(`Profile: ${esc(this.options.profile)}`);
        }
        if (this.options.effectiveServeUrl) {
          writeOutput(`Serve: ${this.options.effectiveServeUrl}`);
        }

        const entitlements = e.identity.collectiveEntitlements;
        if (entitlements && entitlements.length > 0) {
          const planName = rollUpPlanName(e.identity);
          if (planName) {
            writeOutput(`${bold(cyan("Plan:"))} ${bold(esc(planName))}`);
          }
          writeOutput(cyan("Collectives:"));
          writeOutput(collectiveLines(entitlements).join("\n"));
          return;
        }

        // no entitlement from this server (older or self-hosted): print exactly
        // what shipped before, so upgrading the CLI alone changes nothing
        if (e.identity.collectives && e.identity.collectives.length > 0) {
          writeOutput(
            `Collectives: ${e.identity.collectives.map(esc).join(", ")}`,
          );
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class JsonAuthWhoamiRenderer implements Renderer<AuthWhoamiEvent> {
  constructor(private readonly options: AuthWhoamiRendererOptions) {}

  handlers(): EventHandlers<AuthWhoamiEvent> {
    return {
      loading_credentials: () => {},
      contacting_server: () => {},
      completed: (e) => {
        console.log(JSON.stringify(
          {
            authenticated: true,
            serverUrl: e.identity.serverUrl,
            ...(this.options.effectiveServeUrl
              ? { effectiveServeUrl: this.options.effectiveServeUrl }
              : {}),
            ...(this.options.profile ? { profile: this.options.profile } : {}),
            ...(e.identity.collectiveToken
              ? {
                collectiveToken: true,
                collectiveSlug: e.identity.collectiveSlug,
                scopes: e.identity.scopes,
              }
              : {
                id: e.identity.id,
                username: e.identity.username,
                email: e.identity.email,
                name: e.identity.name,
              }),
            ...(e.identity.fingerprint
              ? { fingerprint: e.identity.fingerprint }
              : {}),
            ...(e.identity.postQuantumSignature
              ? { postQuantumSignature: e.identity.postQuantumSignature }
              : {}),
            ...(e.identity.collectives
              ? { collectives: e.identity.collectives }
              : {}),
            // Passed through verbatim, trial included regardless of plan —
            // log mode hides a paid collective's trial, but --json is what
            // gets pasted into a billing-triage report and must stay complete.
            ...(e.identity.plan ? { plan: e.identity.plan } : {}),
            ...(e.identity.collectiveEntitlements
              ? { collectiveEntitlements: e.identity.collectiveEntitlements }
              : {}),
          },
          null,
          2,
        ));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

export function createAuthWhoamiRenderer(
  mode: OutputMode,
  rawOptions: AuthWhoamiRendererOptions = {},
): Renderer<AuthWhoamiEvent> {
  // The serve URL can come from SWAMP_SERVE_URL or .swamp.yaml and may carry
  // a credential; both modes show only its redacted form, or nothing.
  const options: AuthWhoamiRendererOptions = {
    ...rawOptions,
    effectiveServeUrl: rawOptions.effectiveServeUrl === undefined
      ? undefined
      : redactServerUrl(rawOptions.effectiveServeUrl),
  };
  switch (mode) {
    case "json":
      return new JsonAuthWhoamiRenderer(options);
    case "log":
      return new LogAuthWhoamiRenderer(options);
  }
}
