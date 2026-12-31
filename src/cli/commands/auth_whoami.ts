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

import { profileNameRoutedTo } from "../../infrastructure/profile/serve_settings.ts";
import { getActiveProfile } from "../../infrastructure/profile/active_profile_state.ts";
import { Command } from "@cliffy/command";
import { createContext, type GlobalOptions } from "../context.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createAuthDeps, whoami } from "../../libswamp/auth/whoami.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { createAuthWhoamiRenderer } from "../../presentation/renderers/auth_whoami.ts";
import { loadIdentity } from "../load_identity.ts";
import { resolveServeUrl } from "../remote_run.ts";
import { pinnedTrustedKeys } from "../auth_gate.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

/** none when a variable outranks the profile's server, which would name another server than it does */
function profileInEffect(serveUrl: string | undefined): string | undefined {
  const profile = getActiveProfile()?.profile;
  return profile?.settings.server === undefined || serveUrl === undefined
    ? profile?.name
    : profileNameRoutedTo(serveUrl);
}

export const authWhoamiCommand = new Command()
  .name("whoami")
  .alias("status")
  .description(
    "Show current authenticated identity.\n\n" +
      "serverUrl: the swamp-club site you are signed in to (SWAMP_CLUB_URL, " +
      "set with 'swamp auth login --club').\n" +
      "effectiveServeUrl (Serve: in log output): the 'swamp serve' orchestrator " +
      "a profile, SWAMP_SERVE_URL or SWAMP_SERVER_URL routes commands to, when set.\n" +
      "profile (Profile: in log output): the selected profile, unless a " +
      "variable names another server than it does.\n" +
      "postQuantumSignature (Post-quantum signature: in log output): whether " +
      "the proof's ML-DSA-65 signature verified (verified, absent, " +
      "unknown-kid, invalid or unsupported); reported only, it never " +
      "decides access.",
  )
  .example("Show current identity", "swamp auth whoami")
  .example("Show current identity (alias)", "swamp auth status")
  .action(async function (options: AnyOptions) {
    const cliCtx = createContext(options as GlobalOptions, ["auth", "whoami"]);
    cliCtx.logger.debug("Executing auth whoami command");

    const ctx = createLibSwampContext({ logger: cliCtx.logger });
    const identity = await loadIdentity();
    const deps = createAuthDeps({
      serverUrlOverride: Deno.env.get("SWAMP_CLUB_URL"),
      identity,
      trustedKeys: pinnedTrustedKeys(),
    });

    const effectiveServeUrl = resolveServeUrl(undefined);
    const renderer = createAuthWhoamiRenderer(cliCtx.outputMode, {
      effectiveServeUrl,
      profile: profileInEffect(effectiveServeUrl),
    });
    await consumeStream(whoami(ctx, deps), renderer.handlers());

    cliCtx.logger.debug("Auth whoami command completed");
  });
