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

export interface ServiceConfig {
  readonly binaryPath: string;
  readonly repoDir: string;
  readonly port: number;
  readonly host: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly extraArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

/** swamp serve host takes no flags: host.yaml in the config dir holds its settings */
export interface HostServiceConfig {
  readonly binaryPath: string;
  /** the service's working directory */
  readonly configDir: string;
  readonly env: Readonly<Record<string, string>>;
  /** how long the service manager waits for the host's drain before it kills it */
  readonly stopTimeoutSeconds: number;
}
