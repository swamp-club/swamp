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

import { isExperimentalFlowEnabled } from "../../domain/start/experimental_flow_gate.ts";
import { showNextStepOnce } from "../next_step_hints.ts";
import { VaultPutReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createVaultPutDeps,
  vaultPut,
  type VaultPutData,
  vaultPutPreview,
} from "../../libswamp/vaults/put.ts";
import {
  createVaultPutRenderer,
  renderVaultPutCancelled,
} from "../../presentation/renderers/vault_put.ts";
import {
  createContext,
  type GlobalOptions,
  isStdinTty,
  resolveRepoDir,
} from "../context.ts";
import {
  acquireVaultSync,
  requireInitializedRepoUnlocked,
} from "../repo_context.ts";
import { UserError } from "../../domain/errors.ts";
import { vaultPreviewError } from "./vault_preview_error.ts";
import {
  MultilineSecretError,
  readSecretFromTty,
  readStdin,
} from "../../infrastructure/io/stdin_reader.ts";
import { parseTimeout } from "../duration_parser.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  toWebSocketUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { VaultPutResponse } from "../../serve/protocol.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { parseLabels } from "./vault_annotate.ts";

const vaultLogger = getSwampLogger(["vault", "put"]);

export function skipsOverwriteConfirmation(
  options: { yes?: boolean; force?: boolean },
): boolean {
  return options.yes === true || options.force === true;
}

export function parseKeyValue(
  input: string,
): { key: string; value: string } | null {
  const equalsIndex = input.indexOf("=");
  if (equalsIndex === -1) {
    return null;
  }

  const key = input.substring(0, equalsIndex);
  const value = input.substring(equalsIndex + 1);

  if (key.length === 0) {
    return null;
  }

  return { key, value };
}

export function resolveKeyValue(
  argument: string,
  stdinContent: string | null,
): { key: string; value: string } | { error: string } {
  const parsed = parseKeyValue(argument);
  if (parsed) {
    return parsed;
  }

  const key = argument;
  if (key.length === 0) {
    return { error: "Key cannot be empty" };
  }

  if (stdinContent !== null) {
    const hasInternalNewlines = stdinContent.indexOf("\n") <
      stdinContent.length - 1;
    const value = hasInternalNewlines
      ? stdinContent
      : stdinContent.replace(/\n$/, "");
    // An unset variable piped with echo arrives as a lone newline; storing "" would fail far from here.
    if (value.length === 0) {
      return {
        error:
          `The value read from stdin for ${key} is empty, so nothing was stored.\n` +
          `Check that the command or variable you piped from produced the secret, ` +
          `or pass ${key}= to store an empty value on purpose.\n\n` +
          usageLines(argument),
      };
    }
    return { key, value };
  }

  return {
    error: `Invalid argument format: ${argument}\n\n` + usageLines(argument),
  };
}

function usageLines(argument: string): string {
  return `Provide the value as a separate argument, inline, or via stdin:\n` +
    `  swamp vault put <vault> ${argument} <value>\n` +
    `  swamp vault put <vault> ${argument}=<value>\n` +
    `  echo "<value>" | swamp vault put <vault> ${argument}`;
}

import { promptConfirmation } from "../prompt_helpers.ts";
import { writeHeldOutput } from "../committed_output.ts";

export interface SecretPromptIO {
  readHidden: (
    prompt: string,
    options: { indicator: boolean },
  ) => Promise<string>;
}

const terminalSecretPrompt: SecretPromptIO = {
  readHidden: (prompt, options) => {
    writeHeldOutput();
    return readSecretFromTty(prompt, options);
  },
};

function overwriteQuestion(vaultName: string, key: string): string {
  return `Secret '${key}' already exists in vault '${vaultName}'. Overwrite?`;
}

/** Returns null when the user declines to overwrite or cancels. */
export async function promptForSecretValue(
  request: { vaultName: string; key: string; confirmOverwrite: boolean },
  io: SecretPromptIO = terminalSecretPrompt,
): Promise<string | null> {
  try {
    // Asked before the value, or the rest of a multi-line paste would answer it.
    if (request.confirmOverwrite && !(await confirmOverwrite(request, io))) {
      return null;
    }
    return await readValue(request, io);
  } catch (err) {
    if (err instanceof Error && err.message === "Cancelled.") return null;
    throw err;
  }
}

/** Reads the answer without echo, because a secret may be pasted too early. */
async function confirmOverwrite(
  { vaultName, key }: { vaultName: string; key: string },
  io: SecretPromptIO,
): Promise<boolean> {
  let answer: string | undefined;
  try {
    answer = await io.readHidden(
      `${overwriteQuestion(vaultName, key)} [y/N] (answer is hidden) `,
      { indicator: false },
    );
  } catch (err) {
    if (!(err instanceof MultilineSecretError)) throw err;
  }
  switch (answer?.trim().toLowerCase()) {
    case "y":
    case "yes":
      return true;
    case "":
    case "n":
    case "no":
      return false;
    default:
      throw new UserError(
        `The answer was neither yes nor no, so ${key} was not changed.\n` +
          `Run the command again, answer y, then enter the value when asked for it.`,
      );
  }
}

async function readValue(
  { vaultName, key, confirmOverwrite }: {
    vaultName: string;
    key: string;
    confirmOverwrite: boolean;
  },
  io: SecretPromptIO,
): Promise<string> {
  let value: string;
  try {
    value = await io.readHidden(`Enter value for ${key}: `, {
      indicator: true,
    });
  } catch (err) {
    if (!(err instanceof MultilineSecretError)) throw err;
    throw new UserError(
      `The value for ${key} has more than one line, so nothing was stored.\n` +
        `Pipe a multi-line value from a file instead:\n` +
        `  cat <file> | swamp vault put ${vaultName} ${key}` +
        (confirmOverwrite ? " --yes" : ""),
    );
  }
  if (value.length === 0) {
    throw new UserError(
      `No value was entered for ${key}, so nothing was stored.\n` +
        `Run the command again, or pass ${key}= to store an empty value on purpose.`,
    );
  }
  return value;
}

// Reads stdin only when neither argument form supplied a value, and never prompts.
export async function resolveRemoteKeyValue(
  argument: string,
  valueArg: string | undefined,
  stdinTty: boolean,
  read: () => Promise<string | null>,
): Promise<{ key: string; value: string }> {
  if (valueArg !== undefined) return { key: argument, value: valueArg };
  const inline = parseKeyValue(argument);
  if (inline) return inline;
  if (argument.length === 0) throw new UserError("Key cannot be empty");
  const result = resolveKeyValue(argument, stdinTty ? null : await read());
  if ("error" in result) {
    throw new UserError(
      `No value given for ${argument}.\n\n` +
        `Pipe the value on stdin, or pass it as an argument:\n` +
        `  echo "<value>" | swamp vault put <vault> ${argument} --server <url>\n` +
        `  swamp vault put <vault> ${argument} <value> --server <url>\n` +
        `  swamp vault put <vault> ${argument}=<value> --server <url>` +
        (stdinTty
          ? `\n\nInteractive prompts are not available with --server.`
          : ""),
    );
  }
  return result;
}

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const vaultPutCommand = withRemoteOptions(
  new Command()
    .name("put")
    .alias("write-secret")
    .description(
      `Store a secret in a vault.

The value can be provided in several ways:
  - As a third argument:   swamp vault put <vault> <key> <value>
  - Inline with KEY=VALUE: swamp vault put <vault> KEY=VALUE
  - Piped via stdin:       echo "val" | swamp vault put <vault> <key>
  - Interactive prompt:    swamp vault put <vault> <key>  (prompts with hidden input)

Piping via stdin is recommended for scripts and CI to avoid exposing secrets in the process argument list.

With --server, pipe the value on stdin to keep it out of the process argument list. Interactive prompts are not available remotely.`,
    )
    .arguments("<vault_name:string> <key:string> [value:string]")
    .example(
      "Inline KEY=VALUE",
      "swamp vault put my-vault API_KEY=sk-1234567890",
    )
    .example(
      "Pipe from stdin (recommended for scripts)",
      'echo "$SECRET" | swamp vault put my-vault API_KEY',
    )
    .example(
      "Pipe to a remote server",
      "printf '%s' \"$SECRET\" | swamp vault put my-vault API_KEY --server wss://swamp.example.com --force",
    )
    .example(
      "Interactive prompt (value is hidden)",
      "swamp vault put my-vault API_KEY",
    )
    .example(
      "Overwrite existing secret",
      "swamp vault put my-vault API_KEY=new-value --force",
    )
    .example(
      "Auto-refresh GCP token every 50 minutes",
      'swamp vault put my-vault GCP_TOKEN --refresh-from "gcloud auth print-access-token" --refresh-ttl 50m',
    )
    .example(
      "Write a secret (alias)",
      "swamp vault write-secret my-vault API_KEY=sk-1234567890",
    )
    .example(
      "Remove refresh hook from a secret",
      "swamp vault put my-vault GCP_TOKEN --clear-refresh",
    )
    .example(
      "Store with labels",
      "swamp vault put my-vault API_KEY=sk-123 --label owner=platform-team --label env=prod",
    )
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option("-y, --yes", "Skip confirmation prompt when overwriting")
    .option(
      "-f, --force",
      "Skip confirmation prompt when overwriting (alias for --yes)",
    )
    .option(
      "--refresh-from <command:string>",
      "Command to run to refresh the secret value when the TTL expires",
    )
    .option(
      "--refresh-ttl <duration:string>",
      "How long before the secret is considered stale (e.g. 50m, 1h, 30s)",
    )
    .option(
      "--clear-refresh",
      "Remove the refresh hook from this secret",
    )
    .option(
      "--label <label:string>",
      "Attach a metadata label to the secret (key=value, repeatable)",
      { collect: true },
    ),
).action(async function (
  options: AnyOptions,
  vaultName: string,
  keyOrKeyValue: string,
  valueArg: string | undefined,
) {
  const cliCtx = createContext(options as GlobalOptions, ["vault", "put"]);
  cliCtx.logger.debug`Storing secret in vault: ${vaultName}`;

  if (options.clearRefresh && options.refreshFrom) {
    throw new UserError(
      "--clear-refresh cannot be used with --refresh-from",
    );
  }
  if (options.refreshTtl && !options.refreshFrom) {
    throw new UserError(
      "--refresh-ttl requires --refresh-from",
    );
  }
  if (options.refreshFrom && !options.refreshTtl) {
    throw new UserError(
      "--refresh-from requires --refresh-ttl",
    );
  }
  if (options.clearRefresh && options.refreshTtl) {
    throw new UserError(
      "--clear-refresh cannot be used with --refresh-ttl",
    );
  }

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const { key, value } = await resolveRemoteKeyValue(
      keyOrKeyValue,
      valueArg,
      isStdinTty(),
      readStdin,
    );

    let refreshTtlMs: number | undefined;
    if (options.refreshTtl) {
      refreshTtlMs = parseTimeout(options.refreshTtl);
    }

    const wsUrl = toWebSocketUrl(server);
    const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
    try {
      const parsed = new URL(wsUrl);
      if (parsed.protocol === "ws:" && !LOOPBACK_HOSTS.has(parsed.hostname)) {
        vaultLogger.warn(
          "Sending secrets over unencrypted connection — use wss:// for security",
        );
      }
    } catch { /* invalid URL handled by toWebSocketUrl */ }

    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<VaultPutResponse>(
      { server, token },
      {
        type: "vault.put",
        payload: {
          vaultName,
          key,
          value,
          force: skipsOverwriteConfirmation(options),
          refreshFrom: options.refreshFrom as string | undefined,
          refreshTtlMs,
          clearRefresh: options.clearRefresh as boolean | undefined,
          labels: parseLabels(options.label as string[] | undefined),
        },
      },
      VaultPutReplySchema,
    );
    const renderer = createVaultPutRenderer(cliCtx.outputMode);
    const handlers = renderer.handlers();
    if (response.warnings) {
      for (const message of response.warnings) {
        handlers.warning({ kind: "warning", message });
      }
    }
    handlers.completed({
      kind: "completed",
      data: response.data as unknown as VaultPutData,
    });
    return;
  }

  let refreshTtlMs: number | undefined;
  if (options.refreshTtl) {
    refreshTtlMs = parseTimeout(options.refreshTtl);
  }

  const { repoDir, repoContext, datastoreConfig, syncService, vaultsDir } =
    await requireInitializedRepoUnlocked({
      repoDir: resolveRepoDir(options.repoDir),
      outputMode: cliCtx.outputMode,
    });
  const { flush } = await acquireVaultSync(
    datastoreConfig,
    syncService,
    repoDir,
  );

  try {
    // Extract the key from arguments before vault validation so that a
    // mistyped vault name is caught before the user is prompted for a secret.
    const key = parseKeyValue(keyOrKeyValue)?.key ?? keyOrKeyValue;
    if (key.length === 0) {
      throw new UserError("Key cannot be empty");
    }
    cliCtx.logger.debug`Parsed key: ${key}`;

    const ctx = createLibSwampContext({ logger: cliCtx.logger });
    const deps = createVaultPutDeps(repoDir, repoContext.eventBus, {
      vaultsDir,
    });

    // Phase 1: Preview — check vault existence and whether secret exists.
    // This runs before value resolution so the user never types a credential
    // for a vault that does not exist.
    let preview;
    try {
      preview = await vaultPutPreview(ctx, deps, vaultName, key);
    } catch (error) {
      throw vaultPreviewError(error);
    }

    // Phase 2: Resolve the secret value.
    // Priority: explicit value arg > KEY=VALUE format > stdin > interactive prompt.
    let value: string;
    let stdinContent: string | null = null;
    let mustConfirmOverwrite = preview.secretExists &&
      cliCtx.outputMode === "log" && !skipsOverwriteConfirmation(options);

    if (valueArg !== undefined) {
      value = valueArg;
    } else {
      const parsed = parseKeyValue(keyOrKeyValue);
      if (parsed) {
        value = parsed.value;
      } else if (!isStdinTty()) {
        stdinContent = await readStdin();
        // Stdin is not a TTY here, so null means the pipe gave no bytes.
        const resolved = resolveKeyValue(keyOrKeyValue, stdinContent ?? "");
        if ("error" in resolved) {
          throw new UserError(resolved.error);
        }
        value = resolved.value;
      } else if (cliCtx.outputMode === "log") {
        const prompted = await promptForSecretValue({
          vaultName,
          key,
          confirmOverwrite: mustConfirmOverwrite,
        });
        if (prompted === null) {
          renderVaultPutCancelled(cliCtx.outputMode);
          return;
        }
        value = prompted;
        mustConfirmOverwrite = false;
      } else {
        const resolved = resolveKeyValue(keyOrKeyValue, null);
        if ("error" in resolved) {
          throw new UserError(resolved.error);
        }
        value = resolved.value;
      }
    }

    if (mustConfirmOverwrite) {
      if (stdinContent !== null) {
        throw new UserError(
          `Secret '${key}' already exists in vault '${vaultName}'.\n` +
            `Use --yes (-y) to overwrite when piping from stdin.`,
        );
      }
      const confirmed = await promptConfirmation(
        overwriteQuestion(vaultName, key),
      );
      if (!confirmed) {
        renderVaultPutCancelled(cliCtx.outputMode);
        return;
      }
    }

    const renderer = createVaultPutRenderer(cliCtx.outputMode);
    await consumeStream(
      vaultPut(ctx, deps, {
        vaultName,
        key,
        value,
        overwritten: preview.secretExists,
        refreshFrom: options.refreshFrom,
        refreshTtlMs,
        clearRefresh: options.clearRefresh,
        tags: parseLabels(options.label as string[] | undefined),
      }),
      renderer.handlers(),
    );
    if (
      !Deno.exitCode && isExperimentalFlowEnabled((name) => Deno.env.get(name))
    ) {
      await showNextStepOnce("vault_put", {
        interactive: Deno.stdout.isTerminal(),
        logMode: cliCtx.outputMode === "log",
        quiet: cliCtx.verbosity === "quiet",
      });
    }

    cliCtx.logger.debug("Vault put command completed");
  } finally {
    await flush();
  }
});
