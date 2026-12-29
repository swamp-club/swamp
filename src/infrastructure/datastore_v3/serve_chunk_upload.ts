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

import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import tls from "node:tls";
import { tlsTrustSetBySwamp } from "../runtime/tls_trust.ts";

/** a body of known length, read afresh for each attempt */
export interface StreamedBody {
  readonly size: number;
  chunks(): AsyncIterable<Uint8Array>;
  read(): Promise<Uint8Array>;
}

export interface StreamedRequestInit {
  readonly method: string;
  readonly headers: Headers;
  readonly body: StreamedBody;
  readonly signal: AbortSignal;
  /** added to the default roots, as Deno.createHttpClient's caCerts are */
  readonly caCerts?: readonly string[];
}

/** a body that did not hold the bytes it declared; never a transport failure */
export class StreamedBodyChangedError extends Error {
  constructor(declared: number, read: number) {
    super(
      `A chunk held ${read} bytes while sending it, not the ${declared} it held when it was opened`,
    );
    this.name = "StreamedBodyChangedError";
  }
}

/** the server's certificate refused in the handshake, before any byte was sent */
export class StreamedTlsRefusedError extends TypeError {
  constructor(message: string, options: ErrorOptions) {
    super(message, options);
    this.name = "StreamedTlsRefusedError";
  }
}

// the codes node's TLS client gives a certificate it does not verify
const CERTIFICATE_REFUSALS: ReadonlySet<string> = new Set([
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_DECRYPT_CERT_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_SIGNATURE_FAILURE",
  "CERT_CHAIN_TOO_LONG",
  "INVALID_CA",
  "INVALID_PURPOSE",
  "PATH_LENGTH_EXCEEDED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/** node:http, as fetch sends a streamed body chunked and serve's chunk route refuses that */
export function streamedRequest(
  url: string,
  init: StreamedRequestInit,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const signal = init.signal;
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const target = new URL(url);
    const secure = target.protocol === "https:";
    const headers: Record<string, string> = {};
    for (const [name, value] of init.headers) headers[name] = value;
    headers["content-length"] = String(init.body.size);
    delete headers["transfer-encoding"];
    const options: https.RequestOptions = {
      method: init.method,
      hostname: target.hostname.replace(/^\[(.*)\]$/, "$1"),
      port: target.port === "" ? (secure ? 443 : 80) : Number(target.port),
      path: `${target.pathname}${target.search}`,
      headers,
      // one connection per upload, closed after it: nothing pooled outlives it
      agent: false,
      ...(secure && init.caCerts !== undefined && init.caCerts.length > 0
        ? { ca: [...tls.rootCertificates, ...init.caCerts] }
        : {}),
    };
    const request = (secure ? https : http).request(options);
    let reached = false;
    let connected = false;
    let answered = false;
    let settled = false;
    let reply: http.IncomingMessage | undefined;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const onAbort = () => {
      request.destroy();
      reply?.destroy();
      settle(() => reject(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const forget = () => signal.removeEventListener("abort", onAbort);

    request.on("socket", (socket) => {
      socket.once("connect", () => {
        reached = true;
      });
      socket.once(secure ? "secureConnect" : "connect", () => {
        connected = true;
      });
    });
    request.on("error", (error: Error) => {
      if (answered) return;
      forget();
      const code = (error as { code?: unknown }).code;
      const certificateRefused = secure && reached && !connected &&
        typeof code === "string" && CERTIFICATE_REFUSALS.has(code);
      // worded as fetch words it, so the client classifies it as fetch's
      const message = `error sending request for url (${url}): ${
        connected ? "connection error" : "client error (Connect)"
      }: ${error.message}`;
      settle(() =>
        reject(
          signal.aborted
            ? signal.reason
            : certificateRefused
            ? new StreamedTlsRefusedError(message, { cause: error })
            : new TypeError(message, { cause: error }),
        )
      );
    });
    request.on("response", (incoming) => {
      answered = true;
      reply = incoming;
      incoming.on("error", () => {});
      incoming.on("close", () => {
        forget();
        request.destroy();
      });
      const responseHeaders = new Headers();
      const raw = incoming.rawHeaders;
      for (let i = 0; i + 1 < raw.length; i += 2) {
        responseHeaders.append(raw[i], raw[i + 1]);
      }
      const status = incoming.statusCode ?? 502;
      try {
        const nullBody = NULL_BODY_STATUSES.has(status) ||
          init.method === "HEAD";
        if (nullBody) incoming.resume();
        const response = new Response(
          nullBody
            ? null
            : Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>,
          {
            status,
            statusText: incoming.statusMessage,
            headers: responseHeaders,
          },
        );
        settle(() => resolve(response));
      } catch (error) {
        incoming.destroy();
        settle(() => reject(error));
      }
    });

    const failBody = (error: unknown) => {
      forget();
      request.destroy();
      settle(() => reject(error));
    };
    const send = async () => {
      let sent = 0;
      for await (const piece of init.body.chunks()) {
        if (answered || settled) return;
        sent += piece.byteLength;
        if (!request.write(piece)) {
          await new Promise<void>((drained) => {
            const done = () => {
              request.off("drain", done);
              request.off("close", done);
              drained();
            };
            request.on("drain", done);
            request.on("close", done);
          });
        }
      }
      if (sent !== init.body.size) {
        throw new StreamedBodyChangedError(init.body.size, sent);
      }
      if (!answered && !settled) request.end();
    };
    send().catch(failBody);
  });
}

const PROXY_VARIABLES = {
  "http:": ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"],
  "https:": ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"],
} as const;

/** node:http takes no proxy; a NO_PROXY entry it cannot read keeps fetch */
export function proxiedByEnvironment(
  url: string,
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): boolean {
  const target = new URL(url);
  const names = target.protocol === "https:"
    ? PROXY_VARIABLES["https:"]
    : PROXY_VARIABLES["http:"];
  if (!names.some((name) => (env(name) ?? "").trim() !== "")) return false;
  const host = target.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const noProxy = env("NO_PROXY") ?? env("no_proxy") ?? "";
  for (const raw of noProxy.split(",")) {
    const entry = raw.trim().toLowerCase();
    if (entry === "") continue;
    if (entry === "*") return false;
    const domain = entry.replace(/^\*?\./, "");
    if (host === domain || host.endsWith(`.${domain}`)) return false;
  }
  return true;
}

/**
 * fetch's caCerts add to a store the user chose (DENO_CERT, DENO_TLS_CA_STORE)
 * while node's ca replaces it; the store swamp itself sets at startup is not the
 * user's, and a CA only it holds is reached by the retry through fetch
 */
export function trustDiffersFromFetch(
  caCerts: readonly string[] | undefined,
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
  setBySwamp: Readonly<Record<string, string>> = tlsTrustSetBySwamp(),
): boolean {
  if (caCerts === undefined || caCerts.length === 0) return false;
  const userSet = (name: string) => {
    const value = env(name) ?? "";
    return value !== "" && setBySwamp[name] !== value;
  };
  return userSet("DENO_CERT") || userSet("DENO_TLS_CA_STORE");
}
