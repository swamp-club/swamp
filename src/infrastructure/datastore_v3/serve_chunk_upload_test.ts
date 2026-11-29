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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  proxiedByEnvironment,
  type StreamedBody,
  StreamedBodyChangedError,
  streamedRequest,
  trustDiffersFromFetch,
} from "./serve_chunk_upload.ts";
import { ServeDatastoreClient } from "./serve_datastore_client.ts";
import {
  ServeUnreachableError,
  ServeUpstreamError,
} from "./serve_upstream_errors.ts";
import { ProcessRuntime } from "../runtime/process_runtime.ts";
import { recordTlsTrustSetBySwamp } from "../runtime/tls_trust.ts";
import { FileSystemStorage } from "../persistence/fs_datastore_storage.ts";
import { withMockedEnv } from "../persistence/path_test_helpers.ts";

// test-only: a CA and a certificate it signed for localhost alone, so a request
// to 127.0.0.1 fails name verification; valid for a century
const TEST_CA = `-----BEGIN CERTIFICATE-----
MIIDLTCCAhWgAwIBAgIUViAXVVh/+36i+uKoomLzpUHHTtYwDQYJKoZIhvcNAQEL
BQAwJTEjMCEGA1UEAwwac3dhbXAgY2h1bmsgdXBsb2FkIHRlc3QgQ0EwIBcNMjYx
MTI5MDIwMjE1WhgPMjEyNjExMDUwMjAyMTVaMCUxIzAhBgNVBAMMGnN3YW1wIGNo
dW5rIHVwbG9hZCB0ZXN0IENBMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKC
AQEAp9O6kHd8ob/rwjHPiDWfVdgJsdBEPa5FhaHUD35ke4BqvIk516LRht9eo6ir
D9S/a3I/Dvlx/lk7VA6IAb5A2n2iel8dSkA+p/SJlbSVw5/xsttdVcyzUvC2GFjD
VQ7T9A4onEEKJobehmnaXsjw2q50her5GruaaFfKVlyqr8erorIePxR0lzRuLOPY
jML6Pff/1B3epJNRf6Qbj04KIP4/8zSrNSX4cXR+I2ER5326KzdzpcukA2v6vYle
OyXTC1e7zxFnmWSLsBxTfhUobHhh47B7ZJn40dSzmQDADtOzrJMLCoK56VOlzDFv
yWcqbf0oIPmVSG80E8gcWb8XLwIDAQABo1MwUTAdBgNVHQ4EFgQUQNppYz0rytpo
yo6EfKApdv0+1S4wHwYDVR0jBBgwFoAUQNppYz0rytpoyo6EfKApdv0+1S4wDwYD
VR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEALqZFeDznLlVmkjeQH7Np
CjDvd5Mp85GF5wrqTINo9AnLrRRD2afBTBT314mhj4ujm4ORJAtKF2rxtcTorASm
fxi/iZ/alnFuZ0uG4+1W/JdpkBsRPu3aOCbmNl5P90KjMlYmffS34dERvi5wPJn1
RP0TBl52/i+aVjxEvfAqjmcA+mQnypcqMYGO5RIT74UDCNsFlbRGHan3wRI46ZN6
uoba+iqD3VNKG4vyegFvosVaJmdf9ocDw26cKX+4Gatb9+JV+2qwWOTGWiCiD7h9
10GvPc1O/97+Wx4onjqXr/Z13qy+lC6D5ZCWinsLSTcHXex43oZV5nob8+YfDlIA
Vw==
-----END CERTIFICATE-----
`;
// test-only: a CA that signed nothing here, so it verifies no test server
const UNRELATED_CA = `-----BEGIN CERTIFICATE-----
MIIDNzCCAh+gAwIBAgIUZJZLGxfAG1dTTfl/vypyE3EXMtcwDQYJKoZIhvcNAQEL
BQAwKjEoMCYGA1UEAwwfc3dhbXAgY2h1bmsgdXBsb2FkIHVucmVsYXRlZCBDQTAg
Fw0yNjExMjkwNTEwNThaGA8yMTI2MTEwNTA1MTA1OFowKjEoMCYGA1UEAwwfc3dh
bXAgY2h1bmsgdXBsb2FkIHVucmVsYXRlZCBDQTCCASIwDQYJKoZIhvcNAQEBBQAD
ggEPADCCAQoCggEBAJZ5tAfI2nXZsV4muFobrjtYsDqHtfSACZD9wsFrWTM6CvBX
R9UOHoNTIBsUu7lBUQKHClgeB0DQolpDbPhtotfwcGwn94/U+YVJOteCLDuv8nKn
ZemB8QFCcJvaIWeeCmJd/H0XM7oknPjQlDE42AU+rwQnRZPwFNfXlMy0w0lUu1AJ
4ku19jWo/7rDP7lwGAv4ccGpJ/SvXS+FZfcLtjW9jvjiJIobWBxayOu2wEGvfgJY
BzG8Y/EPn9uOLUypJvIfZEAJagSdLqx8qc+IAfpjAm1MyxgE7drBDjP2yuUwQ6wv
r8HCXmdZNBvZha61nj6M+XjbuAsQAzfg/VO0Sp0CAwEAAaNTMFEwHQYDVR0OBBYE
FK/M/ivuTW6FEAWdfl3EAq8zrBXmMB8GA1UdIwQYMBaAFK/M/ivuTW6FEAWdfl3E
Aq8zrBXmMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAGnEv+mS
BX1jVp+mcyAzCthK7Dd1Kj0tN8EbDRUOoUltMPruAzth6m8fhi5mFXH04kekrSVs
PFy4a8p4L9bVvKL6KlygLJWZzm/7vefaOb7PiN8EVc3QNXkoJLUlNCCs/Kk+i4ep
JTVnWOc+TjeLNZwOjElsA3oay/ql2juUbWmgRP74yIrWmGJTW6qNVZ8rPejDvdrv
p4BP5JMkC2ZWXRZ4K3chkdD8/i+FmqNjAtDTWq++w42TwXsUF/OgfmwKo5UdWnQy
RgQHNDNgqC7dSU6VWA5OE/iMUn/hdKbJlSZ54KTt6FqBx/NGWgrGIbd2FXimervw
S/RCvIpdKHGPLLU=
-----END CERTIFICATE-----
`;
const SERVER_CERT = `-----BEGIN CERTIFICATE-----
MIIDUDCCAjigAwIBAgIUbS8svVXe7Sc39wvX/KasJvOgu90wDQYJKoZIhvcNAQEL
BQAwJTEjMCEGA1UEAwwac3dhbXAgY2h1bmsgdXBsb2FkIHRlc3QgQ0EwIBcNMjYx
MTI5MDIwMjE1WhgPMjEyNjExMDUwMjAyMTVaMBQxEjAQBgNVBAMMCWxvY2FsaG9z
dDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAMQ2RCftHp7bwlgxbaHp
3pG87Ip5WFG7duLD57uANaBUAmzN4N2D97RBLRMjNB+teKJgOf6F/PouaW1B3P7y
FMykAhFrFjUXijClInZmeQFLg196Mi5eW8iUIwndMQ+PY5MP9rlfNinyHSdZdZKH
eq3AB0kTARTcBHmIbKhvqeYOqyZ+Evg4WzYnzNbS79RCFdh+Oo7/94z5G4MaoP3u
IeQSfFwKFhNSJ89v/KQKrEMOAkRVrpGgF3Zo6GPTx8D5hlKshcUJ/3vHvzzcIIVF
KHF2Q13sZeH4b53WcV/YvazxgS/DkK/F2zzn/inRA4SIwacx1w2mg5P30fKgQdmt
aZMCAwEAAaOBhjCBgzAUBgNVHREEDTALgglsb2NhbGhvc3QwCQYDVR0TBAIwADAL
BgNVHQ8EBAMCBaAwEwYDVR0lBAwwCgYIKwYBBQUHAwEwHQYDVR0OBBYEFOX+jcFS
3a0leN+GvVDPsS4s281TMB8GA1UdIwQYMBaAFEDaaWM9K8raaMqOhHygKXb9PtUu
MA0GCSqGSIb3DQEBCwUAA4IBAQBtF4IrPoOAXMLwyJVO3LQU6mFIk0DMS0inY3AC
O6zj52nWLp6rEk4jEUgjtwQrj0k2z75Kz/Gll+YCyVDZxGic8CWU0AU41hywwnvE
MbrYblRsg+5ggCHaBw+kfHJhS0x0x4nwJnznS3WnZh0lNfZlHl4ulbzwqndvp9Jk
NpfeZSjx0XjTJtmbrPzNKOxCTUvic4zQlG2yXCBRTrEbw5IyOo4zAyWTJkhEvk/z
Crg9Ljz3NFX2tRWg7y3emYMWCb2J0VBi+tNBApuQHMK056Cekr6eEyc0Rs04qVHi
Bopju5rxcwhhyYnjq4ByFjT0C9OMM0tzX+ccSGAh0fuVr5g4
-----END CERTIFICATE-----
`;
const SERVER_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQDENkQn7R6e28JY
MW2h6d6RvOyKeVhRu3biw+e7gDWgVAJszeDdg/e0QS0TIzQfrXiiYDn+hfz6Lmlt
Qdz+8hTMpAIRaxY1F4owpSJ2ZnkBS4NfejIuXlvIlCMJ3TEPj2OTD/a5XzYp8h0n
WXWSh3qtwAdJEwEU3AR5iGyob6nmDqsmfhL4OFs2J8zW0u/UQhXYfjqO//eM+RuD
GqD97iHkEnxcChYTUifPb/ykCqxDDgJEVa6RoBd2aOhj08fA+YZSrIXFCf97x788
3CCFRShxdkNd7GXh+G+d1nFf2L2s8YEvw5Cvxds85/4p0QOEiMGnMdcNpoOT99Hy
oEHZrWmTAgMBAAECggEALJacZGpZNAaCoqIQ5OONpZbGNi2fKWutd5jHV2+qQBX3
OxyKBizQJJFPGfM9DBnSuSue4j02oO/dG2wFOZZvrZVzttub/1KrH6TXMQrWYrnz
T8YoEyt0Nh+b2sj+NigCm8/b5IJDf8K6Z0/IDRVmhoeF4FBGRaQ+DBQ5hQljFZlH
vPI7PsHYB5O6m7pqsIW5WC2av5FmLE2zdXmyfjo4J7KwvER+kYD4w9NOidyKzDrd
4K6coBKV25COEUzwdgosSQyC4FVBu3wqJ2O0cBEUasUJEi0+TYMC2/p+c1SHTgy1
WsAWXrqr+Im/sKkGQKoINjOOHdssO+5jf3JLzjrPaQKBgQDs1y+YyOGQvHks+lxd
il9ub5U1fCKUDqj8F2Ff71gn+ypzFiYnnJd0tY/RZarhMG9SYGEhXeuHdWjOVNo/
FXEC3oVGxeIARZt2y7L+B+j4dxov/utRvtHxZYDWXTcN53QBHb2cChiLdjKzkSdU
PcGM0Ne8ZN8cfdDX+LZW9+qTHQKBgQDUFbBH8Nq9UXsE3+9adXhkX49laqpFrNRP
+jzAsE68vAuGTv8pgk47CZQ4bMirwf2fI37iuV2WABl2Wal8yuj0/DFay2E8cbxR
dPZB5f/jzDLbxv51KGemt9sJ3fM0V6rssuPiaZmIK67OnsUaY2S2xGBAn5PihV+X
MTcX0qQgbwKBgCDPYrmgwpbhdUwE1vziaXwMGziQnN2z9jcOKiA3MRhA1E2jON/t
8pFpgaX5lqWhpxpbXblYoINggYdr+9wXZVOHbiEy0q9E9VeMupw0jlK1dTxG7WSi
scTmUeXgffsAIHLzIsxWHbZcRoPXzQH/mCug1vIzazEwQNlajDAaIjYFAoGAFTqW
ipzxSEH/rl07+DIJ+wIVuHEU2iSSm+7QZfk/6GRqQudlYyJH8mDjFULOU2L3oBZN
fSRQ2dLouZAABx3Ic71Ks2voL8SytPSgMbh0BLlL3fPtRIzm0ylUI4iz72lXEppV
dTRcyeSVetkpoZqRWjoN6GoQw3vWNawXd6r+AsECgYBJLLAUSPZwLKmbTZlcKbbE
U8lHKL2h3qy8FsvnK6H3QY8Z78tjifIZMjLv0cVW5ThhN0Y/2Wz+QE5Jhi4yG486
DfoBLnVQPTQEIhiyOnlLxnVXKCrm3OEq2ouWNEeQdYglUm9ldWrsGOl7LWlmx8P6
g3NjZ5mCFUK03Rq7LeEEVQ==
-----END PRIVATE KEY-----
`;

const NO_SYNC = {
  syncFile: () => Promise.resolve(),
  syncDirectory: () => Promise.resolve(),
};

interface Received {
  readonly method: string;
  readonly path: string;
  readonly contentLength: string | null;
  readonly transferEncoding: string | null;
  readonly authorization: string | null;
  readonly extra: string | null;
  readonly contentType: string | null;
  readonly length: number;
  readonly sha256: string;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

function bytesOf(length: number, salt = 0): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 131 + salt) % 251;
  return bytes;
}

/** a body held in memory, offered in pieces, possibly fewer bytes than it declares */
function memoryBody(
  bytes: Uint8Array,
  declared = bytes.byteLength,
): StreamedBody {
  return {
    size: declared,
    async *chunks() {
      for (let at = 0; at < bytes.byteLength; at += 65536) {
        yield bytes.slice(at, at + 65536);
        await Promise.resolve();
      }
    },
    read: () => Promise.resolve(bytes.slice()),
  };
}

/**
 * a serve stub on port 0 that records each request and answers it as serve's
 * chunk route does; `answer` may delay or replace the reply
 */
/** every variable a fallback reads, unset unless a case sets it */
const FALLBACK_ENV_CLEAR: Record<string, undefined> = {
  HTTP_PROXY: undefined,
  http_proxy: undefined,
  HTTPS_PROXY: undefined,
  https_proxy: undefined,
  ALL_PROXY: undefined,
  all_proxy: undefined,
  NO_PROXY: undefined,
  no_proxy: undefined,
  DENO_CERT: undefined,
  DENO_TLS_CA_STORE: undefined,
};

async function withStub(
  fn: (origin: string, received: Received[]) => Promise<void>,
  options: {
    readonly tls?: boolean;
    readonly answer?: (
      request: Request,
      received: Received,
      count: number,
    ) => Promise<Response | undefined>;
  } = {},
): Promise<void> {
  const received: Received[] = [];
  const server = Deno.serve({
    port: 0,
    onListen: () => {},
    ...(options.tls === true ? { cert: SERVER_CERT, key: SERVER_KEY } : {}),
  }, async (request) => {
    const bytes = new Uint8Array(await request.arrayBuffer());
    const entry: Received = {
      method: request.method,
      path: new URL(request.url).pathname + new URL(request.url).search,
      contentLength: request.headers.get("content-length"),
      transferEncoding: request.headers.get("transfer-encoding"),
      authorization: request.headers.get("authorization"),
      extra: request.headers.get("x-extra"),
      contentType: request.headers.get("content-type"),
      length: bytes.byteLength,
      sha256: await sha256Hex(bytes),
    };
    received.push(entry);
    const replaced = await options.answer?.(request, entry, received.length);
    if (replaced !== undefined) return replaced;
    return Response.json({ sha256: entry.sha256, size: entry.length });
  });
  const scheme = options.tls === true ? "https" : "http";
  try {
    // a runtime of its own and an environment with no proxy or trust store
    // set, so another test file's startup leaves no mark on the decision
    await new ProcessRuntime("chunk-upload-test").run(() =>
      withMockedEnv(
        FALLBACK_ENV_CLEAR,
        () => fn(`${scheme}://localhost:${server.addr.port}`, received),
      )
    );
  } finally {
    await server.shutdown();
  }
}

async function withStoredChunk(
  bytes: Uint8Array,
  fn: (
    storage: FileSystemStorage,
    sha256: string,
    path: string,
  ) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-chunk-upload-" });
  try {
    const storage = new FileSystemStorage(dir, NO_SYNC);
    const sha256 = await sha256Hex(bytes);
    const signal = new AbortController().signal;
    await storage.put("_default", sha256, bytes, signal);
    const path = join(
      dir,
      "_blobs",
      "_default",
      "sha256",
      sha256.slice(0, 2),
      sha256,
    );
    await fn(storage, sha256, path);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

const NEVER = new AbortController().signal;

Deno.test("streamedRequest: sends a body's bytes with its Content-Length, never chunked", async () => {
  const bytes = bytesOf(3 * 1024 * 1024 + 17);
  await withStub(async (origin, received) => {
    const response = await streamedRequest(`${origin}/upload?x=1`, {
      method: "PUT",
      headers: new Headers({ "content-type": "application/octet-stream" }),
      body: memoryBody(bytes),
      signal: NEVER,
    });
    assertEquals(response.status, 200);
    await response.body?.cancel();
    assertEquals(received.length, 1);
    assertEquals(received[0].path, "/upload?x=1");
    assertEquals(received[0].contentLength, String(bytes.byteLength));
    assertEquals(received[0].transferEncoding, null);
    assertEquals(received[0].length, bytes.byteLength);
    assertEquals(received[0].sha256, await sha256Hex(bytes));
  });
});

Deno.test("ServeDatastoreClient.putChunkFile: a cached chunk reaches serve with the bytes, length and headers putChunk sends", async () => {
  const bytes = bytesOf(5 * 1024 * 1024 + 3);
  await withStoredChunk(bytes, async (storage, sha256) => {
    await withStub(async (origin, received) => {
      const client = new ServeDatastoreClient({
        baseUrl: origin,
        token: "alice-token",
        extraHeaders: { "x-extra": "kept" },
      });
      try {
        await client.putChunk(sha256, bytes, NEVER);
        const file = (await storage.openChunk("_default", sha256, NEVER))!;
        try {
          assertEquals(
            await client.putChunkFile(sha256, file, NEVER),
            { sha256, size: bytes.byteLength },
          );
        } finally {
          file.close();
        }
      } finally {
        client.close();
      }
      assertEquals(received.length, 2);
      const [fetched, streamed] = received;
      assertEquals(streamed, fetched);
      assertEquals(streamed.contentLength, String(bytes.byteLength));
      assertEquals(streamed.sha256, sha256);
      assertEquals(streamed.authorization, "Bearer alice-token");
      assertEquals(streamed.extra, "kept");
    });
  });
});

Deno.test("ServeDatastoreClient.putChunkFile: over https it trusts the client's CA certificates and verifies the server's name", async () => {
  const bytes = bytesOf(64 * 1024);
  const sha256 = await sha256Hex(bytes);
  await withStub(async (origin, received) => {
    const trusting = new ServeDatastoreClient({
      baseUrl: origin,
      caCerts: [TEST_CA],
    });
    const untrusting = new ServeDatastoreClient({ baseUrl: origin });
    const misnamed = new ServeDatastoreClient({
      baseUrl: origin.replace("localhost", "127.0.0.1"),
      caCerts: [TEST_CA],
    });
    try {
      assertEquals(
        await trusting.putChunkFile(sha256, memoryBody(bytes), NEVER),
        { sha256, size: bytes.byteLength },
      );
      assertEquals(received.length, 1);
      for (const client of [untrusting, misnamed]) {
        const error = await assertRejects(
          () => client.putChunkFile(sha256, memoryBody(bytes), NEVER),
          ServeUnreachableError,
        );
        assertEquals(error.sent, "never", "refused before it was sent");
      }
      assertEquals(received.length, 1, "nothing reached serve unverified");
    } finally {
      trusting.close();
      untrusting.close();
      misnamed.close();
    }
  }, { tls: true });
});

Deno.test("ServeDatastoreClient.putChunkFile: a serve that does not answer is given up at the request's deadline", async () => {
  const bytes = bytesOf(64 * 1024);
  let release!: () => void;
  const held = new Promise<void>((resolve) => release = resolve);
  await withStub(async (origin) => {
    const client = new ServeDatastoreClient({
      baseUrl: origin,
      timeoutMs: 300,
      commitResponseBaseMs: 300,
      maxAttempts: 1,
    });
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      const put = client.putChunkFile("a".repeat(64), memoryBody(bytes), NEVER);
      const outcome = await Promise.race([
        put.then(() => "answered", (error) => error),
        new Promise((resolve) => {
          guard = setTimeout(() => resolve("still waiting"), 10_000);
        }),
      ]);
      assert(
        outcome instanceof ServeUnreachableError,
        `expected the deadline to end it, got ${outcome}`,
      );
    } finally {
      clearTimeout(guard);
      release();
      client.close();
    }
  }, { answer: () => held.then(() => undefined) });
});

Deno.test("ServeDatastoreClient.putChunkFile: an abort ends the upload with the caller's reason", async () => {
  const bytes = bytesOf(64 * 1024);
  let release!: () => void;
  const held = new Promise<void>((resolve) => release = resolve);
  await withStub(async (origin) => {
    const client = new ServeDatastoreClient({ baseUrl: origin });
    const controller = new AbortController();
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      const put = client.putChunkFile(
        "a".repeat(64),
        memoryBody(bytes),
        controller.signal,
      );
      setTimeout(() => controller.abort(new Error("caller gave up")), 200);
      const outcome = await Promise.race([
        put.then(() => "answered", (error) => error),
        new Promise((resolve) => {
          guard = setTimeout(() => resolve("still waiting"), 10_000);
        }),
      ]);
      assert(outcome instanceof Error, `got ${outcome}`);
      assertEquals(outcome.message, "caller gave up");
    } finally {
      clearTimeout(guard);
      release();
      client.close();
    }
  }, { answer: () => held.then(() => undefined) });
});

Deno.test("ServeDatastoreClient.putChunkFile: a throttled upload is sent again whole from the first byte", async () => {
  const bytes = bytesOf(2 * 1024 * 1024 + 5);
  await withStoredChunk(bytes, async (storage, sha256) => {
    await withStub(async (origin, received) => {
      const client = new ServeDatastoreClient({ baseUrl: origin });
      const file = (await storage.openChunk("_default", sha256, NEVER))!;
      try {
        await client.putChunkFile(sha256, file, NEVER);
      } finally {
        file.close();
        client.close();
      }
      assertEquals(received.length, 2);
      for (const entry of received) {
        assertEquals(entry.length, bytes.byteLength);
        assertEquals(entry.sha256, sha256);
      }
    }, throttledOnce);
  });
});

const throttledOnce = {
  answer: (_request: Request, _received: Received, count: number) =>
    Promise.resolve(
      count === 1
        ? new Response("slow down", {
          status: 429,
          headers: { "retry-after": "0" },
        })
        : undefined,
    ),
};

Deno.test("ServeDatastoreClient.putChunkFile: a body that holds fewer or more bytes than it declared fails the put as itself, never as serve unreachable", async () => {
  const bytes = bytesOf(256 * 1024);
  await withStub(async (origin, received) => {
    const client = new ServeDatastoreClient({
      baseUrl: origin,
      maxAttempts: 1,
    });
    try {
      for (const declared of [bytes.byteLength + 5, bytes.byteLength - 5]) {
        await assertRejects(
          () =>
            client.putChunkFile(
              "a".repeat(64),
              memoryBody(bytes, declared),
              NEVER,
            ),
          StreamedBodyChangedError,
        );
      }
    } finally {
      client.close();
    }
    assertEquals(
      received.filter((r) =>
        r.length > 0 && r.contentLength === String(r.length)
      ).length,
      0,
      "serve took no whole upload",
    );
  });
});

Deno.test({
  name:
    "ServeDatastoreClient.putChunkFile: a cached chunk truncated while open fails the put; one removed while open still sends the bytes it was opened with",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const bytes = bytesOf(4 * 1024 * 1024);
    await withStoredChunk(bytes, async (storage, sha256, path) => {
      await withStub(async (origin, received) => {
        const client = new ServeDatastoreClient({
          baseUrl: origin,
          maxAttempts: 1,
        });
        try {
          const truncated =
            (await storage.openChunk("_default", sha256, NEVER))!;
          try {
            await Deno.truncate(path, 1024);
            await assertRejects(
              () => client.putChunkFile(sha256, truncated, NEVER),
              StreamedBodyChangedError,
            );
          } finally {
            truncated.close();
          }
          await Deno.writeFile(path, bytes);
          const removed = (await storage.openChunk("_default", sha256, NEVER))!;
          try {
            await Deno.remove(path);
            await client.putChunkFile(sha256, removed, NEVER);
          } finally {
            removed.close();
          }
        } finally {
          client.close();
        }
        const whole = received.filter((r) => r.sha256 === sha256);
        assertEquals(whole.length, 1);
        assertEquals(whole[0].length, bytes.byteLength);
      });
    });
  },
});

const PROXY = "http://127.0.0.1:9";

interface FallbackCase {
  readonly name: string;
  readonly tls: boolean;
  readonly env: Record<string, string>;
  readonly throughFetch: boolean;
}

const FALLBACK_CASES: readonly FallbackCase[] = [
  {
    name: "HTTP_PROXY for an http serve",
    tls: false,
    env: { HTTP_PROXY: PROXY },
    throughFetch: true,
  },
  {
    name: "http_proxy for an http serve",
    tls: false,
    env: { http_proxy: PROXY },
    throughFetch: true,
  },
  {
    name: "HTTPS_PROXY for an https serve",
    tls: true,
    env: { HTTPS_PROXY: PROXY },
    throughFetch: true,
  },
  {
    name: "https_proxy for an https serve",
    tls: true,
    env: { https_proxy: PROXY },
    throughFetch: true,
  },
  {
    name: "ALL_PROXY for an http serve",
    tls: false,
    env: { ALL_PROXY: PROXY },
    throughFetch: true,
  },
  {
    name: "all_proxy for an https serve",
    tls: true,
    env: { all_proxy: PROXY },
    throughFetch: true,
  },
  {
    name: "HTTPS_PROXY for an http serve",
    tls: false,
    env: { HTTPS_PROXY: PROXY },
    throughFetch: false,
  },
  {
    name: "HTTP_PROXY with NO_PROXY naming serve's host",
    tls: false,
    env: { HTTP_PROXY: PROXY, NO_PROXY: "localhost" },
    throughFetch: false,
  },
  {
    name: "HTTPS_PROXY with no_proxy naming serve's domain",
    tls: true,
    env: { HTTPS_PROXY: PROXY, no_proxy: ".localhost,localhost" },
    throughFetch: false,
  },
  {
    name: "caCerts with DENO_CERT",
    tls: true,
    env: { DENO_CERT: "/etc/ssl/extra.pem" },
    throughFetch: true,
  },
  {
    name: "caCerts with DENO_TLS_CA_STORE",
    tls: true,
    env: { DENO_TLS_CA_STORE: "system" },
    throughFetch: true,
  },
  { name: "caCerts alone", tls: true, env: {}, throughFetch: false },
];

for (const fallback of FALLBACK_CASES) {
  Deno.test(
    `ServeDatastoreClient.putChunkFile: ${fallback.name} ${
      fallback.throughFetch
        ? "sends the chunk through fetch, read whole"
        : "streams the chunk from its body"
    }, and serve receives its bytes`,
    async () => {
      const bytes = bytesOf(192 * 1024 + 7);
      const sha256 = await sha256Hex(bytes);
      await withStub(async (origin, received) => {
        const fetched: string[] = [];
        let streamedReads = 0;
        const body = memoryBody(bytes);
        const counted: StreamedBody = {
          size: body.size,
          chunks: () => {
            streamedReads++;
            return body.chunks();
          },
          read: body.read,
        };
        const client = new ServeDatastoreClient({
          baseUrl: origin,
          caCerts: [TEST_CA],
          httpClient: () => Deno.createHttpClient({ caCerts: [TEST_CA] }),
          streamChunkUploads: true,
          fetch: (input, init) => {
            fetched.push(String(input));
            return fetch(input, init);
          },
        });
        try {
          assertEquals(
            await withMockedEnv(
              { ...FALLBACK_ENV_CLEAR, ...fallback.env },
              () => client.putChunkFile(sha256, counted, NEVER),
            ),
            { sha256, size: bytes.byteLength },
          );
        } finally {
          client.close();
        }
        assertEquals(fetched.length, fallback.throughFetch ? 1 : 0, "fetch");
        assertEquals(streamedReads, fallback.throughFetch ? 0 : 1, "streamed");
        assertEquals(received.length, 1);
        assertEquals(received[0].length, bytes.byteLength);
        assertEquals(received[0].sha256, sha256);
        assertEquals(received[0].contentLength, String(bytes.byteLength));
      }, { tls: fallback.tls });
    },
  );
}

Deno.test("proxiedByEnvironment: a proxy for the URL's scheme applies unless NO_PROXY names the host", () => {
  const env = (vars: Record<string, string>) => (name: string) => vars[name];
  const url = "https://serve.example.com:8443";
  assertEquals(proxiedByEnvironment(url, env({})), false);
  assertEquals(
    proxiedByEnvironment(url, env({ HTTP_PROXY: "http://p" })),
    false,
  );
  assertEquals(
    proxiedByEnvironment(url, env({ HTTPS_PROXY: "http://p" })),
    true,
  );
  assertEquals(
    proxiedByEnvironment(url, env({ https_proxy: "http://p" })),
    true,
  );
  assertEquals(proxiedByEnvironment(url, env({ ALL_PROXY: "http://p" })), true);
  for (
    const noProxy of [
      "*",
      "serve.example.com",
      ".example.com",
      "example.com",
      "other, example.com",
    ]
  ) {
    assertEquals(
      proxiedByEnvironment(
        url,
        env({ HTTPS_PROXY: "http://p", NO_PROXY: noProxy }),
      ),
      false,
      noProxy,
    );
  }
  for (const noProxy of ["other.com", "10.0.0.0/8", "ample.com"]) {
    assertEquals(
      proxiedByEnvironment(
        url,
        env({ HTTPS_PROXY: "http://p", no_proxy: noProxy }),
      ),
      true,
      noProxy,
    );
  }
});

Deno.test("trustDiffersFromFetch: only CA certificates beside a DENO_CERT or store the user set differ; the store swamp set at startup does not", () => {
  const env = (vars: Record<string, string>) => (name: string) => vars[name];
  const swampStore = { DENO_TLS_CA_STORE: "system,mozilla" };
  assertEquals(
    trustDiffersFromFetch(undefined, env({ DENO_CERT: "x" }), {}),
    false,
  );
  assertEquals(trustDiffersFromFetch(["ca"], env({}), {}), false);
  assertEquals(
    trustDiffersFromFetch(["ca"], env({ DENO_CERT: "x" }), {}),
    true,
  );
  assertEquals(
    trustDiffersFromFetch(["ca"], env({ DENO_TLS_CA_STORE: "system" }), {}),
    true,
  );
  assertEquals(
    trustDiffersFromFetch(
      ["ca"],
      env({ DENO_TLS_CA_STORE: "system,mozilla" }),
      swampStore,
    ),
    false,
    "the store swamp set",
  );
  assertEquals(
    trustDiffersFromFetch(
      ["ca"],
      env({ DENO_TLS_CA_STORE: "system" }),
      swampStore,
    ),
    true,
    "a store the user changed after",
  );
  assertEquals(
    trustDiffersFromFetch(
      ["ca"],
      env({ DENO_TLS_CA_STORE: "system,mozilla", DENO_CERT: "x" }),
      swampStore,
    ),
    true,
    "the user's DENO_CERT beside swamp's store",
  );
});

Deno.test("ServeDatastoreClient.putChunkFile: the trust store swamp set at startup keeps streaming; the same variable with the user's value goes through fetch", async () => {
  const bytes = bytesOf(64 * 1024);
  const sha256 = await sha256Hex(bytes);
  await withStub(async (origin, received) => {
    recordTlsTrustSetBySwamp({ DENO_TLS_CA_STORE: "system,mozilla" });
    for (
      const [store, throughFetch] of [
        ["system,mozilla", false],
        ["system", true],
      ] as const
    ) {
      const fetched: string[] = [];
      const client = new ServeDatastoreClient({
        baseUrl: origin,
        caCerts: [TEST_CA],
        httpClient: () => Deno.createHttpClient({ caCerts: [TEST_CA] }),
        streamChunkUploads: true,
        fetch: (input, init) => {
          fetched.push(String(input));
          return fetch(input, init);
        },
      });
      try {
        await withMockedEnv(
          { DENO_TLS_CA_STORE: store },
          () => client.putChunkFile(sha256, memoryBody(bytes), NEVER),
        );
      } finally {
        client.close();
      }
      assertEquals(fetched.length, throughFetch ? 1 : 0, store);
    }
    assertEquals(received.length, 2);
    for (const entry of received) assertEquals(entry.sha256, sha256);
  }, { tls: true });
});

/** a client whose node:https and fetch each trust what they are given */
function retryingClient(
  origin: string,
  trust: { readonly node: string; readonly fetch: string },
): {
  readonly client: ServeDatastoreClient;
  readonly fetched: (Deno.HttpClient | undefined)[];
  readonly made: Deno.HttpClient[];
} {
  const fetched: (Deno.HttpClient | undefined)[] = [];
  const made: Deno.HttpClient[] = [];
  const client = new ServeDatastoreClient({
    baseUrl: origin,
    caCerts: [trust.node],
    httpClient: () => {
      const http = Deno.createHttpClient({ caCerts: [trust.fetch] });
      made.push(http);
      return http;
    },
    maxAttempts: 1,
    streamChunkUploads: true,
    fetch: (input, init) => {
      fetched.push((init as { client?: Deno.HttpClient } | undefined)?.client);
      return fetch(input, init);
    },
  });
  return { client, fetched, made };
}

Deno.test("ServeDatastoreClient.putChunkFile: a certificate no configured CA signed is refused streamed, then through fetch under the same CA certificates, and serve receives nothing", async () => {
  const bytes = bytesOf(64 * 1024);
  const sha256 = await sha256Hex(bytes);
  await withStub(async (origin, received) => {
    const { client, fetched, made } = retryingClient(origin, {
      node: UNRELATED_CA,
      fetch: UNRELATED_CA,
    });
    try {
      const error = await assertRejects(
        () => client.putChunkFile(sha256, memoryBody(bytes), NEVER),
        ServeUnreachableError,
      );
      assertEquals(error.sent, "never");
    } finally {
      client.close();
    }
    assertEquals(fetched.length, 1, "tried through fetch once");
    assertEquals(made.length, 1);
    assert(fetched[0] === made[0], "fetch used the client's own CA client");
    assertEquals(received.length, 0);
  }, { tls: true });
});

Deno.test("ServeDatastoreClient.putChunkFile: a CA only fetch's trust holds is reached by sending once more through fetch", async () => {
  const bytes = bytesOf(256 * 1024 + 3);
  const sha256 = await sha256Hex(bytes);
  await withStub(async (origin, received) => {
    const { client, fetched } = retryingClient(origin, {
      node: UNRELATED_CA,
      fetch: TEST_CA,
    });
    try {
      assertEquals(
        await client.putChunkFile(sha256, memoryBody(bytes), NEVER),
        { sha256, size: bytes.byteLength },
      );
    } finally {
      client.close();
    }
    assertEquals(fetched.length, 1);
    assertEquals(received.length, 1);
    assertEquals(received[0].sha256, sha256);
    assertEquals(received[0].length, bytes.byteLength);
  }, { tls: true });
});

Deno.test("ServeDatastoreClient.putChunkFile: a failure other than a refused certificate, or one after the upload began, is never sent again through fetch", async () => {
  const bytes = bytesOf(64 * 1024);
  const sha256 = await sha256Hex(bytes);
  // a port nothing listens on: refused before any TLS
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const closedPort = (listener.addr as Deno.NetAddr).port;
  listener.close();
  const refused = retryingClient(`https://localhost:${closedPort}`, {
    node: TEST_CA,
    fetch: TEST_CA,
  });
  try {
    const error = await assertRejects(
      () =>
        withMockedEnv(
          FALLBACK_ENV_CLEAR,
          () => refused.client.putChunkFile(sha256, memoryBody(bytes), NEVER),
        ),
      ServeUnreachableError,
    );
    assertEquals(error.sent, "never");
  } finally {
    refused.client.close();
  }
  assertEquals(refused.fetched.length, 0, "a refused connection");

  await withStub(async (origin) => {
    const failing = retryingClient(origin, { node: TEST_CA, fetch: TEST_CA });
    try {
      await assertRejects(
        () => failing.client.putChunkFile(sha256, memoryBody(bytes), NEVER),
        ServeUpstreamError,
      );
      await assertRejects(
        () =>
          failing.client.putChunkFile(
            sha256,
            memoryBody(bytes, bytes.byteLength + 9),
            NEVER,
          ),
        StreamedBodyChangedError,
      );
    } finally {
      failing.client.close();
    }
    assertEquals(failing.fetched.length, 0, "an answer or a changed body");
  }, {
    tls: true,
    answer: () =>
      Promise.resolve(
        Response.json(
          { error: { code: "internal_error", message: "store failed" } },
          { status: 500 },
        ),
      ),
  });
});
