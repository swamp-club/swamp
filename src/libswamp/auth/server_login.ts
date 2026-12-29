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

import type { ServerCredential } from "../../domain/auth/server_credential.ts";
import {
  describeRefusedRedirect,
  isRedirectStatus,
  normalizeServerUrl,
} from "../../domain/auth/server_url.ts";
import { openBrowser } from "../../infrastructure/process/browser.ts";
import { FileServerCredentialRepository } from "../../infrastructure/persistence/server_credential_repository.ts";
import { describeCauses, UserError } from "../../domain/errors.ts";
import { SERVE_NOT_LEADER_CODE } from "../../domain/datastore_v3/serve_leader.ts";
import { resolveExtraHeaders } from "../../domain/auth/extra_headers.ts";

export interface ServerLoginData {
  readonly token: string;
  readonly principalId: string;
  readonly principalEmail: string;
  readonly displayName: string;
  readonly collectives: string[];
}

export type ServerLoginEvent =
  | { kind: "discovering" }
  | {
    kind: "device_verification";
    userCode: string;
    verificationUri: string;
    verificationUriComplete?: string;
  }
  | { kind: "opening_browser" }
  | { kind: "browser_open_failed"; message: string }
  | { kind: "polling" }
  | { kind: "completed"; data: ServerLoginData }
  | { kind: "error"; error: Error };

export interface ServerLoginInput {
  readonly serverUrl: string;
  readonly signal?: AbortSignal;
}

export interface AuthDiscovery {
  readonly mode: string;
  readonly verificationBaseUri?: string;
}

export interface DeviceAuthResponse {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string;
  readonly expiresIn: number;
  readonly interval: number;
}

export interface DeviceTokenResponse {
  readonly token: string;
  readonly principal: {
    readonly id: string;
    readonly email: string;
    readonly name: string;
    readonly collectives: string[];
  };
}

export class DeviceAuthPendingError extends Error {
  constructor() {
    super("authorization_pending");
    this.name = "DeviceAuthPendingError";
  }
}

export interface ServerLoginDeps {
  readonly discoverAuthMode: (
    serverUrl: string,
    signal: AbortSignal,
  ) => Promise<AuthDiscovery>;
  readonly startDeviceAuth: (
    serverUrl: string,
    signal: AbortSignal,
  ) => Promise<DeviceAuthResponse>;
  readonly pollDeviceToken: (
    serverUrl: string,
    deviceCode: string,
    signal: AbortSignal,
  ) => Promise<DeviceTokenResponse>;
  readonly openBrowser: (url: string) => Promise<boolean>;
  readonly saveCredential: (credential: ServerCredential) => Promise<void>;
  readonly normalizeServerUrl: (url: string) => string;
}

function wsToHttp(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol === "ws:") parsed.protocol = "http:";
  else if (parsed.protocol === "wss:") parsed.protocol = "https:";
  return parsed.href.replace(/\/+$/, "");
}

/**
 * the underlying reason stays in the message so TLS hints still match; aborts
 * pass through unchanged so the login flow can tell a timeout from a failed
 * request
 */
async function fetchFromServer(
  serverUrl: string,
  method: string,
  path: string,
  extraHeaders: Record<string, string>,
  init: RequestInit & { signal: AbortSignal },
): Promise<Response> {
  // set() so a pass-through header of any casing cannot join a protocol header
  const headers = new Headers(extraHeaders);
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  let response: Response;
  try {
    response = await fetch(`${serverUrl}${path}`, {
      ...init,
      method,
      headers,
      // a redirect would carry the pass-through headers and device code elsewhere
      redirect: "manual",
    });
  } catch (err) {
    if (init.signal.aborted) throw err;
    throw new UserError(
      `Could not reach ${serverUrl} (${method} ${path}): ${
        describeCauses(err)
      }`,
    );
  }
  if (isRedirectStatus(response.status)) {
    await response.body?.cancel();
    throw new UserError(
      describeRefusedRedirect(
        `${serverUrl}${path}`,
        path,
        response.status,
        response.headers.get("location"),
      ),
    );
  }
  return response;
}

async function readServerJson<T>(
  resp: Response,
  serverUrl: string,
  method: string,
  path: string,
  signal: AbortSignal,
): Promise<T> {
  try {
    return await resp.json() as T;
  } catch (err) {
    if (signal.aborted) throw err;
    throw new UserError(
      `${serverUrl} returned a response that is not JSON to ${method} ${path} ` +
        `(HTTP ${resp.status}). Check that --server points at a swamp serve instance.`,
    );
  }
}

export function createServerLoginDeps(
  options?: {
    httpClient?: Deno.HttpClient;
    extraHeaders?: Record<string, string>;
  },
): ServerLoginDeps {
  const repo = new FileServerCredentialRepository();
  const extraHeaders = options?.extraHeaders ?? resolveExtraHeaders();
  const clientOpts: Record<string, unknown> = {};
  if (options?.httpClient) clientOpts.client = options.httpClient;
  return {
    discoverAuthMode: async (
      serverUrl: string,
      signal: AbortSignal,
    ): Promise<AuthDiscovery> => {
      const httpUrl = wsToHttp(serverUrl);
      const resp = await fetchFromServer(
        httpUrl,
        "GET",
        "/auth/info",
        extraHeaders,
        {
          signal,
          ...clientOpts,
        },
      );
      if (!resp.ok) {
        throw new UserError(
          `Failed to discover auth mode: ${resp.status} ${resp.statusText}`,
        );
      }
      return await readServerJson<AuthDiscovery>(
        resp,
        httpUrl,
        "GET",
        "/auth/info",
        signal,
      );
    },

    startDeviceAuth: async (
      serverUrl: string,
      signal: AbortSignal,
    ): Promise<DeviceAuthResponse> => {
      const httpUrl = wsToHttp(serverUrl);
      const resp = await fetchFromServer(
        httpUrl,
        "POST",
        "/auth/device",
        extraHeaders,
        {
          signal,
          ...clientOpts,
        },
      );
      if (!resp.ok) {
        throw new UserError(
          `Failed to start device authorization: ${resp.status} ${resp.statusText}`,
        );
      }
      return await readServerJson<DeviceAuthResponse>(
        resp,
        httpUrl,
        "POST",
        "/auth/device",
        signal,
      );
    },

    pollDeviceToken: async (
      serverUrl: string,
      deviceCode: string,
      signal: AbortSignal,
    ): Promise<DeviceTokenResponse> => {
      const httpUrl = wsToHttp(serverUrl);
      const resp = await fetchFromServer(
        httpUrl,
        "POST",
        "/auth/device/token",
        extraHeaders,
        {
          // a fresh connection lets a load balancer pick another serve node
          headers: {
            "content-type": "application/json",
            "connection": "close",
          },
          body: JSON.stringify({ deviceCode }),
          signal,
          ...clientOpts,
        },
      );
      if (resp.status === 202) {
        throw new DeviceAuthPendingError();
      }
      // a team node with no leader to reach asks for the poll again
      if (resp.status === 503 && await isServeNotLeader(resp)) {
        throw new DeviceAuthPendingError();
      }
      if (resp.status === 403 || resp.status === 410) {
        const body = await resp.text();
        throw new UserError(
          `Device authorization failed: ${body || resp.statusText}`,
        );
      }
      if (!resp.ok) {
        throw new UserError(
          `Failed to poll device token: ${resp.status} ${resp.statusText}`,
        );
      }
      return await readServerJson<DeviceTokenResponse>(
        resp,
        httpUrl,
        "POST",
        "/auth/device/token",
        signal,
      );
    },

    openBrowser: async (url: string): Promise<boolean> => {
      try {
        await openBrowser(url);
        return true;
      } catch {
        return false;
      }
    },

    saveCredential: (credential: ServerCredential) => repo.save(credential),
    normalizeServerUrl,
  };
}

async function isServeNotLeader(resp: Response): Promise<boolean> {
  try {
    const body = await resp.json() as { code?: unknown };
    return body.code === SERVE_NOT_LEADER_CODE;
  } catch {
    return false;
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function timedOut(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason instanceof DOMException &&
    signal.reason.name === "TimeoutError";
}

function authorizationTimedOut(): UserError {
  return new UserError(
    "Device authorization timed out before it was approved. " +
      "Run 'swamp auth server-login' again to get a new code.",
  );
}

export async function* serverLogin(
  deps: ServerLoginDeps,
  input: ServerLoginInput,
): AsyncGenerator<ServerLoginEvent> {
  const signal = input.signal ?? AbortSignal.timeout(300_000);
  const serverUrl = deps.normalizeServerUrl(
    wsToHttp(input.serverUrl),
  );
  const progress = { codeIssued: false };

  try {
    yield* deviceFlow(deps, serverUrl, signal, progress);
  } catch (err) {
    if (!timedOut(signal)) throw err;
    yield {
      kind: "error",
      error: progress.codeIssued
        ? authorizationTimedOut()
        : new UserError(`Timed out waiting for ${serverUrl} to respond.`),
    };
  }
}

async function* deviceFlow(
  deps: ServerLoginDeps,
  serverUrl: string,
  signal: AbortSignal,
  progress: { codeIssued: boolean },
): AsyncGenerator<ServerLoginEvent> {
  yield { kind: "discovering" };
  const discovery = await deps.discoverAuthMode(serverUrl, signal);

  if (discovery.mode !== "oauth") {
    throw new UserError(
      `Server does not support OAuth login (mode: ${discovery.mode}). ` +
        `Use 'swamp auth server-login --server <url> --token <token>' for token-based auth.`,
    );
  }

  const deviceAuth = await deps.startDeviceAuth(serverUrl, signal);
  progress.codeIssued = true;
  // The code expires relative to when the server issued it, so start the
  // clock now rather than after the browser opens.
  const deadline = Date.now() + deviceAuth.expiresIn * 1000;

  yield {
    kind: "device_verification",
    userCode: deviceAuth.userCode,
    verificationUri: deviceAuth.verificationUri,
    verificationUriComplete: deviceAuth.verificationUriComplete,
  };

  const urlToOpen = deviceAuth.verificationUriComplete ??
    deviceAuth.verificationUri;
  yield { kind: "opening_browser" };
  const opened = await deps.openBrowser(urlToOpen);
  if (!opened) {
    yield {
      kind: "browser_open_failed",
      message:
        `Could not open browser automatically. Please visit: ${urlToOpen}`,
    };
  }

  const intervalMs = (deviceAuth.interval > 0 ? deviceAuth.interval : 5) * 1000;

  while (Date.now() < deadline) {
    yield { kind: "polling" };
    try {
      const tokenResult = await deps.pollDeviceToken(
        serverUrl,
        deviceAuth.deviceCode,
        signal,
      );

      await deps.saveCredential({
        serverUrl,
        tokenName: tokenResult.principal.email,
        token: tokenResult.token,
        principalId: tokenResult.principal.id,
        displayName: tokenResult.principal.name,
        obtainedAt: new Date().toISOString(),
      });

      yield {
        kind: "completed",
        data: {
          token: tokenResult.token,
          principalId: tokenResult.principal.id,
          principalEmail: tokenResult.principal.email,
          displayName: tokenResult.principal.name,
          collectives: tokenResult.principal.collectives,
        },
      };
      return;
    } catch (err) {
      if (err instanceof DeviceAuthPendingError) {
        await delay(intervalMs, signal);
        continue;
      }
      if (timedOut(signal)) throw err;
      yield {
        kind: "error",
        error: err instanceof Error ? err : new Error(String(err)),
      };
      return;
    }
  }

  yield {
    kind: "error",
    error: authorizationTimedOut(),
  };
}
