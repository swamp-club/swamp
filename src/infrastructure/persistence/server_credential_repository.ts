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

import { join } from "@std/path";
import type {
  ServerCredential,
  ServerCredentialRepository,
} from "../../domain/auth/server_credential.ts";
import {
  envServerTokenBinding,
  normalizeServerUrl,
} from "../../domain/auth/server_url.ts";
import { atomicWriteTextFile } from "./atomic_write.ts";
import { getSwampLogger } from "../logging/logger.ts";
import { getSwampConfigDir } from "./paths.ts";
import { getActiveProfile } from "../profile/active_profile_state.ts";
import { credentialVariablesApplyTo } from "../profile/serve_settings.ts";

const SERVERS_FILE = "servers.json";
const SERVERS_LOCK_FILE = "servers.json.lock";

/**
 * an unparseable value or unsupported scheme matches no server and warns
 * without echoing the value, which can carry a credential
 */
function normalizeEnvServerUrl(
  envUrl: string,
  warn = true,
): string | undefined {
  try {
    return normalizeServerUrl(envUrl);
  } catch {
    if (warn) {
      const logger = getSwampLogger(["auth", "credential"]);
      logger
        .warn`SWAMP_SERVER_TOKEN is set but SWAMP_SERVER_URL is not a valid http(s) or ws(s) URL — token not sent. Fix SWAMP_SERVER_URL or use --token instead.`;
    }
    return undefined;
  }
}

export interface FileServerCredentialRepositoryOptions {
  configDir?: string;
  getServerToken?: () => string | undefined;
  getServerUrl?: () => string | undefined;
  getServeUrl?: () => string | undefined;
  /** answer from servers.json alone, ignoring the SWAMP_SERVER_TOKEN pair */
  fileOnly?: boolean;
  lockFile?: (file: Deno.FsFile) => Promise<void>;
}

/**
 * the SWAMP_SERVER_TOKEN env var takes precedence over servers.json for the
 * server envServerTokenBinding binds it to
 */
export class FileServerCredentialRepository
  implements ServerCredentialRepository {
  private readonly getConfigDir: () => string;
  private readonly getServerToken: () => string | undefined;
  private readonly getServerUrl: () => string | undefined;
  private readonly getServeUrl: () => string | undefined;
  private readonly lockFile: (file: Deno.FsFile) => Promise<void>;

  constructor(options: FileServerCredentialRepositoryOptions = {}) {
    this.getConfigDir = options.configDir !== undefined
      ? () => options.configDir!
      : getSwampConfigDir;
    this.getServerToken = options.fileOnly
      ? () => undefined
      : options.getServerToken ?? (() => Deno.env.get("SWAMP_SERVER_TOKEN"));
    this.getServerUrl = options.getServerUrl ??
      (() => Deno.env.get("SWAMP_SERVER_URL"));
    this.getServeUrl = options.getServeUrl ??
      (() => Deno.env.get("SWAMP_SERVE_URL"));
    this.lockFile = options.lockFile ?? ((file) => file.lock(true));
  }

  /** the same servers.json, answering from the file alone */
  fileOnlyView(): FileServerCredentialRepository {
    return new FileServerCredentialRepository({
      configDir: this.getConfigDir(),
      fileOnly: true,
      lockFile: this.lockFile,
    });
  }

  private getServersPath(): string {
    return join(this.getConfigDir(), SERVERS_FILE);
  }

  private async loadAll(): Promise<Record<string, ServerCredential>> {
    try {
      const content = await Deno.readTextFile(this.getServersPath());
      return JSON.parse(content) as Record<string, ServerCredential>;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return {};
      }
      throw error;
    }
  }

  private async saveAll(
    credentials: Record<string, ServerCredential>,
  ): Promise<void> {
    await Deno.mkdir(this.getConfigDir(), { recursive: true });
    await atomicWriteTextFile(
      this.getServersPath(),
      JSON.stringify(credentials, null, 2) + "\n",
      { mode: 0o600 },
    );
  }

  async get(serverUrl: string): Promise<ServerCredential | null> {
    const key = normalizeServerUrl(serverUrl);

    const envToken = this.getServerToken();
    if (envToken && this.envNames(key, true)) {
      return {
        serverUrl: key,
        tokenName: "",
        token: envToken,
        principalId: "",
        obtainedAt: "",
      };
    }

    const all = await this.loadAll();
    return all[key] ?? null;
  }

  /** whether get(serverUrl) answers with the SWAMP_SERVER_TOKEN pair; never warns */
  envPairNames(serverUrl: string): boolean {
    if (!this.getServerToken()) return false;
    return this.envNames(normalizeServerUrl(serverUrl), false);
  }

  // the caller reports a withheld token, so only a bad URL warns here
  private envNames(key: string, warn: boolean): boolean {
    if (!credentialVariablesApplyTo(key)) return false;
    const serverUrl = this.getServerUrl();
    if (serverUrl && warn) normalizeEnvServerUrl(serverUrl);
    return envServerTokenBinding(key, serverUrl, [
      this.getServeUrl(),
      getActiveProfile()?.profile.settings.server,
    ])
      .kind === "bound";
  }

  async save(credential: ServerCredential): Promise<void> {
    const key = normalizeServerUrl(credential.serverUrl);
    await this.withWriteLock(async () => {
      const all = await this.loadAll();
      all[key] = { ...credential, serverUrl: key };
      await this.saveAll(all);
    });
  }

  async remove(serverUrl: string): Promise<void> {
    const key = normalizeServerUrl(serverUrl);
    await this.withWriteLock(async () => {
      const all = await this.loadAll();
      if (key in all) {
        delete all[key];
        await this.saveAll(all);
      }
    });
  }

  /**
   * readers need no lock: the atomic rename always shows them a whole file. The
   * sidecar is never removed, so every writer locks the same file, and the OS
   * drops the lock if its holder dies
   */
  private async withWriteLock(write: () => Promise<void>): Promise<void> {
    const dir = this.getConfigDir();
    await Deno.mkdir(dir, { recursive: true });
    const lock = await Deno.open(join(dir, SERVERS_LOCK_FILE), {
      read: true,
      write: true,
      create: true,
      mode: 0o600,
    });
    try {
      try {
        await this.lockFile(lock);
      } catch (error) {
        // a filesystem that cannot lock (some NFS and SMB mounts) still saves, unguarded
        getSwampLogger(["auth", "credential"])
          .debug`Could not lock ${SERVERS_LOCK_FILE}, so servers.json is written without it: ${error}`;
      }
      await write();
    } finally {
      lock.close();
    }
  }

  async list(): Promise<ServerCredential[]> {
    const all = await this.loadAll();
    return Object.values(all);
  }
}
