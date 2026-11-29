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

import { assertEquals } from "@std/assert";
import {
  isAccessDenied,
  isNetworkFailure,
  isTransientStorageFailure,
} from "./network_failure.ts";

function coded(code: string, message = `connect ${code}`): Error {
  return Object.assign(new Error(message), { code });
}

function s3Wrapped(cause: unknown, name = "Error"): Error {
  const error = new Error("S3 headObject failed key=_blobs/x", { cause });
  error.name = name;
  return error;
}

Deno.test("isNetworkFailure: an S3 connection refusal, as the extension wraps it", () => {
  assertEquals(isNetworkFailure(s3Wrapped(coded("ECONNREFUSED"))), true);
});

Deno.test("isNetworkFailure: an S3 refusal on every address of a host, as an AggregateError", () => {
  const aggregate = Object.assign(
    new AggregateError([coded("ECONNREFUSED"), coded("ECONNREFUSED")]),
    { code: "ECONNREFUSED" },
  );
  assertEquals(
    isNetworkFailure(s3Wrapped(aggregate, "AggregateError")),
    true,
  );
});

Deno.test("isNetworkFailure: a lookup failure and a request timeout", () => {
  assertEquals(isNetworkFailure(s3Wrapped(coded("ENOTFOUND"))), true);
  const timeout = coded("ETIMEDOUT", "requestTimeout exceeded");
  timeout.name = "TimeoutError";
  assertEquals(isNetworkFailure(s3Wrapped(timeout, "TimeoutError")), true);
  assertEquals(
    isNetworkFailure(new DOMException("timed out", "TimeoutError")),
    true,
  );
});

Deno.test("isNetworkFailure: GCS's fetch failure, by fetch's TypeError and its cause", () => {
  const fetchFailed = new TypeError("fetch failed", {
    cause: new Error(
      "error sending request for url (http://localhost:9/x): client error (Connect): tcp connect error: Connection refused (os error 61)",
    ),
  });
  const wrapped = new Error(
    "GCS getMetadata transport failure — fetch failed",
    {
      cause: fetchFailed,
    },
  );
  wrapped.name = "TypeError";
  assertEquals(isNetworkFailure(wrapped), true);
});

Deno.test("isNetworkFailure: a connection lost while reading a response body, as GCS's catch-up met it (swamp-club#3802)", () => {
  const lost = new TypeError("error reading a body from connection");
  assertEquals(isNetworkFailure(lost), true);
  assertEquals(
    isNetworkFailure(
      new Error("Cannot apply commit 22 of partition p to the read model", {
        cause: lost,
      }),
    ),
    true,
  );
});

Deno.test("isNetworkFailure: Deno's own connection errors", () => {
  assertEquals(
    isNetworkFailure(new Deno.errors.ConnectionRefused("refused")),
    true,
  );
  assertEquals(isNetworkFailure(new Deno.errors.TimedOut("timed out")), true);
});

Deno.test("isNetworkFailure: an answered request, a cancel and a bug are not network failures", () => {
  const forbidden = Object.assign(new Error("S3 headObject failed HTTP 403"), {
    httpStatusCode: 403,
  });
  assertEquals(isNetworkFailure(forbidden), false);
  assertEquals(
    isNetworkFailure(new DOMException("aborted", "AbortError")),
    false,
  );
  assertEquals(
    isNetworkFailure(
      new TypeError("Cannot read properties of undefined (reading 'x')"),
    ),
    false,
  );
  assertEquals(isNetworkFailure("ECONNREFUSED"), false);
  assertEquals(isNetworkFailure(undefined), false);
});

Deno.test("isNetworkFailure: an AggregateError counts only when every error in it does", () => {
  assertEquals(
    isNetworkFailure(
      new AggregateError([coded("ECONNREFUSED"), new Error("disk full")]),
    ),
    false,
  );
  assertEquals(isNetworkFailure(new AggregateError([])), false);
});

Deno.test("isAccessDenied: Deno's PermissionDenied and the EACCES, EPERM and EROFS codes (swamp-club#5107)", () => {
  assertEquals(
    isAccessDenied(new Deno.errors.PermissionDenied("Permission denied")),
    true,
  );
  for (const code of ["EACCES", "EPERM", "EROFS"]) {
    assertEquals(isAccessDenied(coded(code)), true, code);
  }
});

Deno.test("isAccessDenied: a denial wrapped in causes, within the depth bound", () => {
  let error: Error = new Deno.errors.PermissionDenied("Permission denied");
  for (let i = 0; i < 3; i++) error = new Error("wrapped", { cause: error });
  assertEquals(isAccessDenied(error), true);
  let deep: Error = coded("EACCES");
  for (let i = 0; i < 64; i++) deep = new Error("wrapped", { cause: deep });
  assertEquals(isAccessDenied(deep), false);
});

Deno.test("isAccessDenied: network failures, other codes and non-errors are not denials", () => {
  assertEquals(isAccessDenied(coded("ECONNRESET")), false);
  assertEquals(isAccessDenied(coded("ENOENT")), false);
  assertEquals(isAccessDenied(new Deno.errors.NotFound("gone")), false);
  assertEquals(isAccessDenied(new Error("plain")), false);
  assertEquals(isAccessDenied("EACCES"), false);
  assertEquals(isAccessDenied(undefined), false);
});

function gcsError(status: number, code = "backendError"): Error {
  const error = Object.assign(
    new Error(`GCS listObjects failed HTTP ${status} ${code}`),
    { httpStatusCode: status, code },
  );
  error.name = "GcsOperationError";
  return error;
}

Deno.test("isTransientStorageFailure: a GCS 503 backendError, as the extension throws it", () => {
  assertEquals(isTransientStorageFailure(gcsError(503)), true);
});

Deno.test("isTransientStorageFailure: every 5xx and a 429, under httpStatusCode or status, on the error or its cause", () => {
  for (const status of [500, 502, 503, 504, 599, 429]) {
    assertEquals(
      isTransientStorageFailure(gcsError(status)),
      true,
      `${status}`,
    );
    assertEquals(
      isTransientStorageFailure(
        Object.assign(new Error(`HTTP ${status}`), { status }),
      ),
      true,
      `status ${status}`,
    );
    assertEquals(
      isTransientStorageFailure(
        new Error("reading the chunk failed", { cause: gcsError(status) }),
      ),
      true,
      `cause ${status}`,
    );
  }
});

Deno.test("isTransientStorageFailure: a network failure or a timeout", () => {
  assertEquals(isTransientStorageFailure(s3Wrapped(coded("ECONNRESET"))), true);
  assertEquals(
    isTransientStorageFailure(new DOMException("timed out", "TimeoutError")),
    true,
  );
});

Deno.test("isTransientStorageFailure: a 4xx, an abort, a bare error and a non-error are not transient", () => {
  for (const status of [400, 401, 403, 404, 409, 412]) {
    assertEquals(
      isTransientStorageFailure(gcsError(status)),
      false,
      `${status}`,
    );
    assertEquals(
      isTransientStorageFailure(
        Object.assign(new Error(`HTTP ${status}`), { status }),
      ),
      false,
      `status ${status}`,
    );
  }
  assertEquals(
    isTransientStorageFailure(new DOMException("aborted", "AbortError")),
    false,
  );
  assertEquals(isTransientStorageFailure(new Error("boom")), false);
  assertEquals(
    isTransientStorageFailure(new TypeError("x is undefined")),
    false,
  );
  assertEquals(isTransientStorageFailure({ httpStatusCode: 503 }), false);
  assertEquals(
    isTransientStorageFailure(
      Object.assign(new Error("odd"), { httpStatusCode: "503" }),
    ),
    false,
  );
});
