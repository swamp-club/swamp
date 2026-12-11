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

import { isAbsolute, relative, resolve, SEPARATOR } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import { z } from "zod";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { DEFAULT_TRUSTED_PROXY_HOPS } from "../client_address.ts";
import type { ListenerProtocol } from "./forwarding_headers.ts";
import { HOST_CONFIG_FILE, type HostLayout } from "./host_layout.ts";
import { hostedWorkspaceAddress } from "./workspace_path.ts";

// the same set serve's own off-loopback check uses
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
]);

const HOST_YAML_VERSION = 1;

const HostYamlSchema = z.object({
  version: z.literal(HOST_YAML_VERSION).optional(),
  listen: z.object({
    host: z.string().min(1).optional(),
    port: z.number().int().min(0).max(65_535).optional(),
    "cert-file": z.string().min(1).optional(),
    "key-file": z.string().min(1).optional(),
  }).strict().optional(),
  address: z.string().min(1),
  root: z.string().min(1).optional(),
  "trust-proxy": z.boolean().optional(),
  "trusted-proxy-hops": z.number().int().min(1).optional(),
  "allow-unauthenticated-behind-proxy": z.boolean().optional(),
  "oauth-client": z.object({
    id: z.string().min(1),
    "secret-file": z.string().min(1),
  }).strict().optional(),
}).strict();

export interface HostListen {
  readonly host: string;
  readonly port: number;
  readonly certFile: string | null;
  readonly keyFile: string | null;
}

/** the client every child is started with; the host holds the path, never the secret */
export interface HostOAuthClient {
  readonly id: string;
  readonly secretFile: string;
}

/** what host.yaml may hold, as a value; a value is held to the same rules as the file */
export type HostConfigInput = z.input<typeof HostYamlSchema>;

/** where a config built from a value came from */
export interface HostConfigValueOrigin {
  /** named in its errors, as in "Invalid <source>" and "set root: in <source>" */
  readonly source: string;
  readonly stateDir: string;
  /** what relative paths are taken from; absent, a relative path is refused */
  readonly baseDir?: string;
  /** as HostConfigReading.hostRootOnly */
  readonly hostRootOnly?: boolean;
}

/** how the process reads a host config, beside what the file holds */
export interface HostConfigReading {
  /** host-root is the only root: root: is kept only to be refused, and no message offers it */
  readonly hostRootOnly?: boolean;
}

interface BuildOrigin {
  readonly source: string;
  readonly baseDir: string | null;
  readonly stateDir: string;
  readonly hostRootOnly: boolean;
}

export class HostConfig {
  private constructor(
    /** the wanted, status and lock files */
    readonly stateDir: string,
    /** where the config came from, named in its errors */
    readonly source: string,
    readonly listen: HostListen,
    readonly address: string,
    readonly root: string | null,
    readonly trustProxy: boolean,
    readonly trustedProxyHops: number,
    readonly allowUnauthenticatedBehindProxy: boolean,
    readonly oauthClient: HostOAuthClient | null,
    readonly hostRootOnly: boolean,
  ) {}

  static parse(
    text: string,
    layout: HostLayout,
    reading: HostConfigReading = {},
  ): HostConfig {
    let raw: unknown;
    try {
      raw = parseYaml(text);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw invalid(HOST_CONFIG_FILE, `it is not valid YAML: ${reason}`);
    }
    return HostConfig.build(raw ?? {}, {
      source: HOST_CONFIG_FILE,
      baseDir: resolve(layout.baseDir),
      stateDir: resolve(layout.stateDir),
      hostRootOnly: reading.hostRootOnly ?? false,
    });
  }

  static fromValue(
    value: HostConfigInput,
    origin: HostConfigValueOrigin,
  ): HostConfig {
    return HostConfig.build(value, {
      source: origin.source,
      baseDir: origin.baseDir === undefined ? null : resolve(origin.baseDir),
      stateDir: resolve(origin.stateDir),
      hostRootOnly: origin.hostRootOnly ?? false,
    });
  }

  private static build(raw: unknown, origin: BuildOrigin): HostConfig {
    const { source, stateDir, hostRootOnly } = origin;
    const refuse = (reason: string) => invalid(source, reason);
    // before the schema, so a newer config's new keys are not refused as unknown
    const newer = newerVersion(raw);
    if (newer !== null) {
      throw refuse(`version ${newer} needs a newer swamp; upgrade swamp`);
    }
    const parsed = HostYamlSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue.path.join(".");
      throw refuse(
        field === "" ? issue.message : `${field}: ${issue.message}`,
      );
    }
    const yaml = parsed.data;
    const stateName = `the host's state folder ${stateDir}`;
    const path = (field: string, given: string): string => {
      if (origin.baseDir !== null) return resolve(origin.baseDir, given);
      if (isAbsolute(given)) return resolve(given);
      throw markErrorPaths(
        refuse(
          `${field} ${given} is relative, and a config from ${source} takes absolute paths`,
        ),
        [given],
      );
    };

    const certFile = yaml.listen?.["cert-file"];
    const keyFile = yaml.listen?.["key-file"];
    if ((certFile === undefined) !== (keyFile === undefined)) {
      throw refuse(
        "listen.cert-file and listen.key-file must be given together",
      );
    }
    const tls = certFile !== undefined;
    const listenHost = yaml.listen?.host ?? "127.0.0.1";
    const offLoopback = !LOOPBACK_HOSTS.has(listenHost);
    if (offLoopback && !tls) {
      throw refuse(
        `listen.host ${listenHost} is off loopback, which requires TLS: set listen.cert-file and listen.key-file, or listen on 127.0.0.1`,
      );
    }
    const listen: HostListen = {
      host: listenHost,
      port: yaml.listen?.port ?? (tls ? 443 : 8080),
      certFile: certFile === undefined
        ? null
        : path("listen.cert-file", certFile),
      keyFile: keyFile === undefined ? null : path("listen.key-file", keyFile),
    };

    const address = parseAddress(source, yaml.address);

    let root: string | null = null;
    if (yaml.root !== undefined) {
      root = path("root", yaml.root);
      // a gated root: is refused by refuseRootKey, which says where the repo goes instead
      const refusal = hostRootOnly ? null : rootPlacementRefusal(
        `root ${yaml.root}`,
        root,
        stateDir,
      );
      if (refusal !== null) {
        throw markErrorPaths(refuse(refusal), [yaml.root]);
      }
    }

    const trustProxy = yaml["trust-proxy"] ?? false;
    const trustedProxyHops = yaml["trusted-proxy-hops"] ??
      DEFAULT_TRUSTED_PROXY_HOPS;
    if (trustedProxyHops > 1 && !trustProxy) {
      throw refuse(
        "trusted-proxy-hops counts the proxies trust-proxy trusts; set trust-proxy: true as well, or remove trusted-proxy-hops",
      );
    }
    const allowBehindProxy = yaml["allow-unauthenticated-behind-proxy"] ??
      false;
    if (
      allowBehindProxy &&
      (offLoopback || (!trustProxy && isLoopbackName(address)))
    ) {
      throw refuse(
        "allow-unauthenticated-behind-proxy applies only to a host on loopback behind a proxy: one with trust-proxy: true, or whose address is not a loopback name",
      );
    }

    const oauthClient = parseOAuthClient(yaml["oauth-client"], {
      path,
      refuse,
      stateDir,
      stateName,
      root: hostRootOnly ? null : root,
    });

    return new HostConfig(
      stateDir,
      source,
      listen,
      address,
      root,
      trustProxy,
      trustedProxyHops,
      allowBehindProxy,
      oauthClient,
      hostRootOnly,
    );
  }

  get protocol(): ListenerProtocol {
    return this.listen.certFile === null ? "http" : "https";
  }

  get offLoopback(): boolean {
    return !LOOPBACK_HOSTS.has(this.listen.host);
  }

  /** the name a child trusts in Host and Origin: host, or host:port off the default port */
  get trustedHost(): string {
    return new URL(this.address).host;
  }

  childAddress(name: string): string {
    return hostedWorkspaceAddress(this.address, name);
  }

  /** why `folder`, a root not named in the config, cannot be the root, or null */
  rootRefusal(folder: string): string | null {
    const placement = rootPlacementRefusal(folder, folder, this.stateDir);
    if (placement !== null) return placement;
    const secretFile = this.oauthClient?.secretFile;
    if (secretFile !== undefined && isWithin(folder, secretFile)) {
      return `${folder} holds oauth-client.secret-file ${secretFile}; keep the secret outside every repo the host runs`;
    }
    return null;
  }

  /** why a child in auth mode none may not run behind this host, or null */
  noAuthRefusal(): string | null {
    if (this.offLoopback) {
      return `the host listens off loopback on ${this.listen.host}, so a workspace must use auth mode token or oauth`;
    }
    if (this.allowUnauthenticatedBehindProxy) return null;
    const override =
      `for a proxy that authenticates every caller, set allow-unauthenticated-behind-proxy: true in ${this.source}`;
    if (this.trustProxy) {
      return `the host is behind a proxy (trust-proxy: true), so a workspace must use auth mode token or oauth; ${override}`;
    }
    // a loopback listener serving a public name has something forwarding to
    // it, and each child trusts that name, so its Host check no longer hides it
    if (!isLoopbackName(this.address)) {
      return `the host's address names ${
        new URL(this.address).hostname
      }, which is not loopback, so something forwards to this host and a workspace must use auth mode token or oauth; ${override}`;
    }
    return null;
  }
}

// a file in a repo can be copied or committed by that repo's own git, sync or team
function parseOAuthClient(
  raw: { id: string; "secret-file": string } | undefined,
  at: {
    readonly path: (field: string, given: string) => string;
    readonly refuse: (reason: string) => UserError;
    readonly stateDir: string;
    readonly stateName: string;
    readonly root: string | null;
  },
): HostOAuthClient | null {
  if (raw === undefined) return null;
  const { root } = at;
  const given = raw["secret-file"];
  const secretFile = at.path("oauth-client.secret-file", given);
  const holder = isWithin(at.stateDir, secretFile)
    ? at.stateName
    : root !== null && isWithin(root, secretFile)
    ? "the root repo"
    : null;
  if (holder !== null) {
    throw markErrorPaths(
      at.refuse(
        `oauth-client.secret-file ${given} is inside ${holder}; keep the secret outside every repo the host runs`,
      ),
      [given],
    );
  }
  return { id: raw.id, secretFile };
}

// one rule for an explicit root and the root workspace; `named` is how the message names it
function rootPlacementRefusal(
  named: string,
  root: string,
  stateDir: string,
): string | null {
  const stateName = `the host's state folder ${stateDir}`;
  if (isWithin(stateDir, root)) {
    return `${named} is inside ${stateName}, which holds no repo`;
  }
  if (isWithin(root, stateDir)) {
    return `${named} contains ${stateName}, so its repo would hold the host's wanted and status files`;
  }
  return null;
}

function newerVersion(raw: unknown): number | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const version = (raw as Record<string, unknown>).version;
  return typeof version === "number" && Number.isInteger(version) &&
      version > HOST_YAML_VERSION
    ? version
    : null;
}

function parseAddress(source: string, raw: string): string {
  const invalidAddress = (reason: string) => invalid(source, reason);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalidAddress(`address ${raw} is not a URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw invalidAddress(`address ${raw} must be an http or https URL`);
  }
  if (url.username !== "" || url.password !== "") {
    throw invalidAddress("address must not carry credentials");
  }
  if (url.search !== "" || url.hash !== "") {
    throw invalidAddress(`address ${raw} must not carry a query or fragment`);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function isLoopbackName(address: string): boolean {
  const hostname = new URL(address).hostname.replace(/^\[|\]$/g, "");
  return hostname === "localhost" || hostname === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

export function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${SEPARATOR}`));
}

function invalid(source: string, reason: string): UserError {
  return new UserError(`Invalid ${source}: ${reason}.`);
}
