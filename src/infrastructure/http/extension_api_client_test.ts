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

import { assertEquals, assertFalse, assertRejects } from "@std/assert";
import { assertStringIncludes } from "@std/assert/string-includes";
import {
  ExtensionApiClient,
  MAX_REGISTRY_WARNING_LENGTH,
  MAX_REGISTRY_WARNINGS,
  REGISTRY_FORBIDDEN_CODE,
  REGISTRY_TOKEN_SCOPE_CODE,
} from "./extension_api_client.ts";
import { UserError } from "../../domain/errors.ts";
import {
  RegistryServerError,
  RegistryUnavailableError,
} from "../../domain/extensions/registry_unavailable_error.ts";
import { MAX_EXTENSION_ARCHIVE_BYTES } from "../../domain/extensions/extension_archive_limits.ts";
import { REDIRECT_REFUSED_CODE } from "./refused_redirect.ts";

const noSleep = () => Promise.resolve();

for (
  const visibility of [undefined, "public", "private", null, "PRIVATE", true]
) {
  Deno.test(`ExtensionApiClient.confirmPush: validates applied visibility ${visibility}`, async () => {
    const server = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
      const body = await req.json();
      assertEquals(body.visibility, "private");
      return Response.json({
        name: body.name,
        version: body.version,
        extensionId: "ext-123",
        visibility,
      });
    });
    try {
      const client = new ExtensionApiClient(
        `http://localhost:${server.addr.port}`,
        {},
        { sleep: noSleep },
      );
      const confirm = () =>
        client.confirmPush({
          name: "@test/ext",
          version: "2026.09.16.1",
          description: "",
          dependencies: [],
          platforms: [],
          labels: [],
          visibility: "private",
        }, "test-key");
      if (
        visibility === undefined || visibility === "public" ||
        visibility === "private"
      ) {
        assertEquals((await confirm()).visibility, visibility);
      } else {
        await assertRejects(
          confirm,
          UserError,
          "invalid publication visibility",
        );
      }
    } finally {
      await server.shutdown();
    }
  });
}

async function confirmWithWarnings(warnings: unknown) {
  const server = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    const body = await req.json();
    return Response.json({
      name: body.name,
      version: body.version,
      extensionId: "ext-123",
      ...(warnings !== undefined ? { warnings } : {}),
    }, { status: 201 });
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    return await client.confirmPush({
      name: "@test/ext",
      version: "2026.09.16.1",
      description: "",
      dependencies: [],
      platforms: [],
      labels: [],
    }, "test-key");
  } finally {
    await server.shutdown();
  }
}

Deno.test("ExtensionApiClient.confirmPush: returns the registry's warnings", async () => {
  const warning =
    "contentMetadata was rejected (too many methods); the registry listing was extracted from the archive instead";
  const result = await confirmWithWarnings([warning]);
  assertEquals(result.warnings, { messages: [warning], omitted: 0 });
  assertEquals(result.extensionId, "ext-123");
});

for (
  const [name, warnings] of [
    ["absent", undefined],
    ["empty", []],
    ["a string", "rejected"],
    ["an object", { message: "rejected" }],
    ["null", null],
    ["only non-strings and blanks", [1, null, { a: 1 }, "", "  \n "]],
  ] as const
) {
  Deno.test(`ExtensionApiClient.confirmPush: omits warnings when the field is ${name}`, async () => {
    const result = await confirmWithWarnings(warnings);
    assertEquals("warnings" in result, false);
    assertEquals(result.extensionId, "ext-123");
  });
}

Deno.test("ExtensionApiClient.confirmPush: keeps only the string warnings", async () => {
  const result = await confirmWithWarnings(["first", 2, null, "second"]);
  assertEquals(result.warnings?.messages, ["first", "second"]);
});

Deno.test("ExtensionApiClient.confirmPush: replaces control and bidi characters in a warning with spaces", async () => {
  const result = await confirmWithWarnings([
    "red\x1b[31m\r\nline two\u202e reversed\u2066\x9b",
  ]);
  assertEquals(result.warnings?.messages, ["red [31m  line two  reversed"]);
});

Deno.test("ExtensionApiClient.confirmPush: replaces invisible format characters and line separators in a warning with spaces", async () => {
  const result = await confirmWithWarnings([
    "a\u2028b\u2029c\u200ed\u200fe\u061cf\u200bg\u200dh\ufeffi",
  ]);
  assertEquals(result.warnings?.messages, ["a b c d e f g h i"]);
});

Deno.test("ExtensionApiClient.confirmPush: truncates a long warning by code point", async () => {
  const result = await confirmWithWarnings([
    "😀".repeat(MAX_REGISTRY_WARNING_LENGTH + 5),
    "x".repeat(MAX_REGISTRY_WARNING_LENGTH),
  ]);
  assertEquals(result.warnings?.messages, [
    `${"😀".repeat(MAX_REGISTRY_WARNING_LENGTH)}…`,
    "x".repeat(MAX_REGISTRY_WARNING_LENGTH),
  ]);
});

Deno.test("ExtensionApiClient.confirmPush: caps the warnings and counts the omitted ones", async () => {
  const many = Array.from(
    { length: MAX_REGISTRY_WARNINGS + 3 },
    (_, i) => `warning ${i}`,
  );
  const result = await confirmWithWarnings(many);
  assertEquals(result.warnings, {
    messages: many.slice(0, MAX_REGISTRY_WARNINGS),
    omitted: 3,
  });
  const atLimit = await confirmWithWarnings(
    many.slice(0, MAX_REGISTRY_WARNINGS),
  );
  assertEquals(atLimit.warnings, {
    messages: many.slice(0, MAX_REGISTRY_WARNINGS),
    omitted: 0,
  });
});

Deno.test("ExtensionApiClient.confirmPush: does not count dropped entries as omitted warnings", async () => {
  const result = await confirmWithWarnings([
    ...Array.from({ length: MAX_REGISTRY_WARNINGS }, (_, i) => `warning ${i}`),
    7,
    "  ",
    null,
  ]);
  assertEquals(result.warnings?.omitted, 0);
  assertEquals(result.warnings?.messages.length, MAX_REGISTRY_WARNINGS);
});

Deno.test("ExtensionApiClient constructor stores server URL", () => {
  const client = new ExtensionApiClient("https://example.com");
  assertEquals(typeof client, "object");
});

Deno.test("ExtensionApiClient.getLatestVersion throws UserError on connection failure", async () => {
  const client = new ExtensionApiClient("http://localhost:1", {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () => client.getLatestVersion("@test/ext", "fake-key"),
    UserError,
  );
  assertStringIncludes(error.message, "Could not connect");
});

Deno.test("ExtensionApiClient.initiatePush throws UserError on connection failure", async () => {
  const client = new ExtensionApiClient("http://localhost:1", {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () =>
      client.initiatePush({
        name: "@test/ext",
        version: "2026.02.26.1",
        description: "test",
        dependencies: [],
        platforms: [],
        labels: [],
      }, "fake-key"),
    UserError,
  );
  assertStringIncludes(error.message, "Could not connect");
});

Deno.test("ExtensionApiClient.confirmPush throws UserError on connection failure", async () => {
  const client = new ExtensionApiClient("http://localhost:1", {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () =>
      client.confirmPush({
        name: "@test/ext",
        version: "2026.02.26.1",
        description: "test",
        dependencies: [],
        platforms: [],
        labels: [],
      }, "fake-key"),
    UserError,
  );
  assertStringIncludes(error.message, "Could not connect");
});

Deno.test("ExtensionApiClient.checkResponse strips HTML error pages", async () => {
  const htmlBody =
    "<!DOCTYPE html><html><head><title>Error</title></head><body>Server Error</body></html>";
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return new Response(htmlBody, {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () => client.getLatestVersion("@test/ext", "fake-key"),
    UserError,
  );
  assertStringIncludes(error.message, "unexpected HTML response");
  assertEquals(error.message.includes("<!DOCTYPE"), false);
  await server.shutdown();
});

Deno.test("ExtensionApiClient.checkResponse strips HTML without content-type header", async () => {
  const htmlBody = "<!DOCTYPE html><html><body>Error</body></html>";
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return new Response(htmlBody, {
      status: 500,
      headers: { "content-type": "application/octet-stream" },
    });
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () => client.getLatestVersion("@test/ext", "fake-key"),
    UserError,
  );
  assertStringIncludes(error.message, "unexpected HTML response");
  assertEquals(error.message.includes("<!DOCTYPE"), false);
  await server.shutdown();
});

Deno.test("ExtensionApiClient.checkResponse preserves JSON error messages", async () => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return new Response(JSON.stringify({ message: "version conflict" }), {
      status: 409,
      headers: { "content-type": "application/json" },
    });
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () => client.getLatestVersion("@test/ext", "fake-key"),
    UserError,
  );
  assertStringIncludes(error.message, "version conflict");
  await server.shutdown();
});

Deno.test("ExtensionApiClient.downloadArchive throws UserError on connection failure", async () => {
  const client = new ExtensionApiClient("http://localhost:1", {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () => client.downloadArchive("@test/ext", "2026.02.26.1", "fake-key"),
    UserError,
  );
  assertStringIncludes(error.message, "Could not connect");
});

Deno.test("ExtensionApiClient.uploadArchive throws UserError on failure", async () => {
  const error = await assertRejects(
    () => {
      const client = new ExtensionApiClient("http://localhost:1", {}, {
        sleep: noSleep,
      });
      return client.uploadArchive(
        "http://localhost:1/fake-upload",
        new Uint8Array([0x1F, 0x8B]),
      );
    },
    UserError,
  );
  assertStringIncludes(error.message, "upload failed");
});

Deno.test("ExtensionApiClient.searchExtensions builds correct URL with params", async () => {
  let capturedUrl = "";
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    capturedUrl = req.url;
    return new Response(
      JSON.stringify({
        extensions: [],
        meta: { total: 0, page: 1, perPage: 20 },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  await client.searchExtensions({
    q: "aws",
    collective: "stack72",
    sort: "new",
    perPage: 10,
    page: 2,
  });
  const url = new URL(capturedUrl);
  assertEquals(url.pathname, "/api/v1/extensions/search");
  assertEquals(url.searchParams.get("q"), "aws");
  assertEquals(url.searchParams.get("collective"), "stack72");
  assertEquals(url.searchParams.get("sort"), "new");
  assertEquals(url.searchParams.get("perPage"), "10");
  assertEquals(url.searchParams.get("page"), "2");
  await server.shutdown();
});

Deno.test("ExtensionApiClient.searchExtensions repeats platform and label params", async () => {
  let capturedUrl = "";
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    capturedUrl = req.url;
    return new Response(
      JSON.stringify({
        extensions: [],
        meta: { total: 0, page: 1, perPage: 20 },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  await client.searchExtensions({
    platform: ["aws", "docker"],
    label: ["deploy", "infra"],
  });
  const url = new URL(capturedUrl);
  assertEquals(url.searchParams.getAll("platform"), ["aws", "docker"]);
  assertEquals(url.searchParams.getAll("label"), ["deploy", "infra"]);
  await server.shutdown();
});

Deno.test("ExtensionApiClient.searchExtensions repeats contentType params", async () => {
  let capturedUrl = "";
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    capturedUrl = req.url;
    return new Response(
      JSON.stringify({
        extensions: [],
        meta: { total: 0, page: 1, perPage: 20 },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  await client.searchExtensions({
    contentType: ["models", "workflows"],
  });
  const url = new URL(capturedUrl);
  assertEquals(url.searchParams.getAll("contentType"), [
    "models",
    "workflows",
  ]);
  await server.shutdown();
});

Deno.test("ExtensionApiClient.searchExtensions sends no params when empty", async () => {
  let capturedUrl = "";
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    capturedUrl = req.url;
    return new Response(
      JSON.stringify({
        extensions: [],
        meta: { total: 0, page: 1, perPage: 20 },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  await client.searchExtensions({});
  const url = new URL(capturedUrl);
  assertEquals(url.pathname, "/api/v1/extensions/search");
  assertEquals(url.search, "");
  await server.shutdown();
});

Deno.test("ExtensionApiClient.searchExtensions throws UserError on connection failure", async () => {
  const client = new ExtensionApiClient("http://localhost:1", {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () => client.searchExtensions({ q: "test" }),
    UserError,
  );
  assertStringIncludes(error.message, "Could not connect");
});

Deno.test("ExtensionApiClient.yankExtension sends POST with reason to version yank endpoint", async () => {
  let capturedUrl = "";
  let capturedMethod = "";
  let capturedBody = "";
  let capturedAuth = "";
  const server = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    capturedUrl = req.url;
    capturedMethod = req.method;
    capturedAuth = req.headers.get("x-api-key") ?? "";
    capturedBody = await req.text();
    return new Response(
      JSON.stringify({ message: "Yanked @test/ext@2026.02.26.1" }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  const result = await client.yankExtension(
    "@test/ext",
    "2026.02.26.1",
    null,
    "Security vulnerability",
    "swamp_fake-key",
  );
  const url = new URL(capturedUrl);
  assertEquals(capturedMethod, "POST");
  assertEquals(
    url.pathname,
    "/api/v1/extensions/%40test%2Fext@2026.02.26.1/yank",
  );
  assertEquals(capturedAuth, "swamp_fake-key");
  const parsedBody = JSON.parse(capturedBody);
  assertEquals(parsedBody.reason, "Security vulnerability");
  assertEquals(parsedBody.channel, undefined);
  assertStringIncludes(result.message, "Yanked");
  await server.shutdown();
});

Deno.test("ExtensionApiClient.yankExtension sends POST to extension yank endpoint when no version", async () => {
  let capturedUrl = "";
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    capturedUrl = _req.url;
    return new Response(
      JSON.stringify({ message: "Yanked @test/ext" }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  await client.yankExtension(
    "@test/ext",
    null,
    null,
    "Policy violation",
    "swamp_fake-key",
  );
  const url = new URL(capturedUrl);
  assertEquals(url.pathname, "/api/v1/extensions/%40test%2Fext/yank");
  await server.shutdown();
});

Deno.test("ExtensionApiClient.yankExtension throws UserError on 410 already yanked", async () => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return new Response(
      JSON.stringify({ error: "'@test/ext' is already yanked" }),
      { status: 410, headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () =>
      client.yankExtension(
        "@test/ext",
        null,
        null,
        "reason",
        "swamp_fake-key",
      ),
    UserError,
  );
  assertStringIncludes(error.message, "already yanked");
  await server.shutdown();
});

Deno.test("ExtensionApiClient.yankExtension includes channel in body when provided", async () => {
  let capturedBody = "";
  const server = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    capturedBody = await req.text();
    return new Response(
      JSON.stringify({ message: "Yanked @test/ext (stable channel)" }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  await client.yankExtension(
    "@test/ext",
    null,
    "stable",
    "withdrawing from stable",
    "swamp_fake-key",
  );
  const parsedBody = JSON.parse(capturedBody);
  assertEquals(parsedBody.channel, "stable");
  assertEquals(parsedBody.reason, "withdrawing from stable");
  await server.shutdown();
});

Deno.test("ExtensionApiClient.yankExtension throws UserError on connection failure", async () => {
  const client = new ExtensionApiClient("http://localhost:1", {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () =>
      client.yankExtension(
        "@test/ext",
        "2026.02.26.1",
        null,
        "reason",
        "fake-key",
      ),
    UserError,
  );
  assertStringIncludes(error.message, "Could not connect");
});

Deno.test("ExtensionApiClient.unyankExtension sends POST with reason to version unyank endpoint", async () => {
  let capturedUrl = "";
  let capturedMethod = "";
  let capturedBody = "";
  let capturedAuth = "";
  let capturedContentType = "";
  const server = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    capturedUrl = req.url;
    capturedMethod = req.method;
    capturedAuth = req.headers.get("x-api-key") ?? "";
    capturedContentType = req.headers.get("content-type") ?? "";
    capturedBody = await req.text();
    return new Response(
      JSON.stringify({ message: "Unyanked @test/ext@2026.02.26.1" }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  const result = await client.unyankExtension(
    "@test/ext",
    "2026.02.26.1",
    null,
    "Mistake yank",
    "swamp_fake-key",
  );
  const url = new URL(capturedUrl);
  assertEquals(capturedMethod, "POST");
  assertEquals(
    url.pathname,
    "/api/v1/extensions/%40test%2Fext@2026.02.26.1/unyank",
  );
  assertEquals(capturedAuth, "swamp_fake-key");
  assertEquals(capturedContentType, "application/json");
  assertEquals(JSON.parse(capturedBody).reason, "Mistake yank");
  assertStringIncludes(result.message, "Unyanked");
  await server.shutdown();
});

Deno.test("ExtensionApiClient.unyankExtension sends POST to extension unyank endpoint when no version", async () => {
  let capturedUrl = "";
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    capturedUrl = _req.url;
    return new Response(
      JSON.stringify({ message: "Unyanked @test/ext" }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  await client.unyankExtension(
    "@test/ext",
    null,
    null,
    "restoring name",
    "swamp_fake-key",
  );
  const url = new URL(capturedUrl);
  assertEquals(url.pathname, "/api/v1/extensions/%40test%2Fext/unyank");
  await server.shutdown();
});

Deno.test("ExtensionApiClient.unyankExtension sends POST with no body and no Content-Type when reason is null", async () => {
  let capturedBody = "";
  let capturedContentType: string | null = "";
  const server = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    capturedContentType = req.headers.get("content-type");
    capturedBody = await req.text();
    return new Response(
      JSON.stringify({ message: "Unyanked @test/ext" }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  await client.unyankExtension(
    "@test/ext",
    null,
    null,
    null,
    "swamp_fake-key",
  );
  assertEquals(capturedBody, "");
  assertEquals(capturedContentType, null);
  await server.shutdown();
});

Deno.test("ExtensionApiClient.unyankExtension includes channel in body when provided", async () => {
  let capturedBody = "";
  let capturedContentType = "";
  const server = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    capturedContentType = req.headers.get("content-type") ?? "";
    capturedBody = await req.text();
    return new Response(
      JSON.stringify({ message: "Unyanked @test/ext (beta channel)" }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  await client.unyankExtension(
    "@test/ext",
    null,
    "beta",
    null,
    "swamp_fake-key",
  );
  assertEquals(capturedContentType, "application/json");
  const parsedBody = JSON.parse(capturedBody);
  assertEquals(parsedBody.channel, "beta");
  assertEquals(parsedBody.reason, undefined);
  await server.shutdown();
});

Deno.test("ExtensionApiClient.unyankExtension throws UserError on 409 not yanked", async () => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return new Response(
      JSON.stringify({ error: "'@test/ext' is not yanked" }),
      { status: 409, headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () =>
      client.unyankExtension(
        "@test/ext",
        null,
        null,
        null,
        "swamp_fake-key",
      ),
    UserError,
  );
  assertStringIncludes(error.message, "not yanked");
  await server.shutdown();
});

Deno.test("ExtensionApiClient.unyankExtension throws UserError on 404 not found", async () => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return new Response(
      JSON.stringify({ error: "Extension '@test/ext' not found" }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () =>
      client.unyankExtension(
        "@test/ext",
        null,
        null,
        null,
        "swamp_fake-key",
      ),
    UserError,
  );
  assertStringIncludes(error.message, "not found");
  await server.shutdown();
});

Deno.test("ExtensionApiClient.unyankExtension throws UserError on connection failure", async () => {
  const client = new ExtensionApiClient("http://localhost:1", {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () =>
      client.unyankExtension(
        "@test/ext",
        "2026.02.26.1",
        null,
        "reason",
        "fake-key",
      ),
    UserError,
  );
  assertStringIncludes(error.message, "Could not connect");
});

Deno.test("ExtensionApiClient version-scoped methods URL-encode version path segments", async () => {
  const captured: Record<string, string> = {};
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/yank")) captured.yank = req.url;
    else if (url.pathname.endsWith("/unyank")) captured.unyank = req.url;
    else if (url.pathname.endsWith("/download")) {
      captured.download = req.url;
      return new Response(null, {
        status: 302,
        headers: { location: "https://example.com/archive.tar.gz" },
      });
    } else if (url.pathname.endsWith("/checksum")) {
      captured.checksum = req.url;
      return new Response(
        JSON.stringify({ checksum: "abc123" }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ message: "ok" }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });

  // A version containing characters that would corrupt the URL if spliced raw:
  // `?` would start a query string, `#` would truncate the path, `/` would
  // create an extra path segment. Real CalVer inputs never contain these, but
  // every adapter that accepts a version must encode defensively.
  const hostileVersion = "2026.02.26.1?foo#bar/baz";
  const encoded = encodeURIComponent(hostileVersion);
  const expectedBase = `/api/v1/extensions/%40test%2Fext@${encoded}`;

  try {
    await client.yankExtension(
      "@test/ext",
      hostileVersion,
      null,
      "reason",
      "key",
    );
    const yankUrl = new URL(captured.yank);
    assertEquals(yankUrl.pathname, `${expectedBase}/yank`);
    assertEquals(yankUrl.search, "");

    await client.unyankExtension(
      "@test/ext",
      hostileVersion,
      null,
      null,
      "key",
    );
    const unyankUrl = new URL(captured.unyank);
    assertEquals(unyankUrl.pathname, `${expectedBase}/unyank`);
    assertEquals(unyankUrl.search, "");

    await client.getDownloadUrl("@test/ext", hostileVersion, "key");
    const downloadUrl = new URL(captured.download);
    assertEquals(downloadUrl.pathname, `${expectedBase}/download`);
    assertEquals(downloadUrl.search, "");

    await client.getChecksum("@test/ext", hostileVersion);
    const checksumUrl = new URL(captured.checksum);
    assertEquals(checksumUrl.pathname, `${expectedBase}/checksum`);
    assertEquals(checksumUrl.search, "");

    await client.getDownloadUrl("@test/ext", hostileVersion, "key", "beta");
    const downloadUrlCh = new URL(captured.download);
    assertEquals(downloadUrlCh.pathname, `${expectedBase}/download`);
    assertEquals(downloadUrlCh.searchParams.get("channel"), "beta");

    await client.getChecksum("@test/ext", hostileVersion, undefined, "rc");
    const checksumUrlCh = new URL(captured.checksum);
    assertEquals(checksumUrlCh.pathname, `${expectedBase}/checksum`);
    assertEquals(checksumUrlCh.searchParams.get("channel"), "rc");
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient: 429 surfaces Retry-After in UserError", async () => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return new Response("rate limited", {
      status: 429,
      headers: { "retry-after": "45" },
    });
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    const err = await assertRejects(
      () => client.getLatestVersion("@test/ext"),
      UserError,
    );
    assertStringIncludes(err.message, "Rate limit exceeded");
    assertStringIncludes(err.message, "Retry in 45s");
    assertStringIncludes(err.message, "swamp auth login");
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient: 429 on search surfaces sign-in hint", async () => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return new Response("rate limited", { status: 429 });
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    const err = await assertRejects(
      () => client.searchExtensions({ q: "aws" }),
      UserError,
    );
    assertStringIncludes(err.message, "Rate limit exceeded");
    assertEquals(err.message.includes("Retry in"), false);
    assertStringIncludes(err.message, "swamp auth login");
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient: 429 on getDownloadUrl is preferred over 404 fallthrough", async () => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return new Response("rate limited", {
      status: 429,
      headers: { "retry-after": "10" },
    });
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    const err = await assertRejects(
      () => client.getDownloadUrl("@test/ext", "2026.01.01.1"),
      UserError,
    );
    assertStringIncludes(err.message, "Rate limit exceeded");
    assertStringIncludes(err.message, "Retry in 10s");
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient: principal-scope 429 with an API key omits the sign-in hint", async () => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return Response.json(
      { error: "Rate limit exceeded", scope: "principal" },
      {
        status: 429,
        headers: { "retry-after": "120", "x-ratelimit-scope": "principal" },
      },
    );
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    const err = await assertRejects(
      () => client.getLatestVersion("@test/ext", "collective-token"),
      UserError,
    );
    assertStringIncludes(err.message, "this API key or login");
    assertStringIncludes(err.message, "Retry in 120s");
    assertEquals(err.message.includes("swamp auth login"), false);
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient: reads the scope from the body when the header is missing", async () => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return Response.json(
      { error: "Rate limit exceeded", scope: "global" },
      { status: 429 },
    );
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    const err = await assertRejects(
      () => client.searchExtensions({ q: "aws" }),
      UserError,
    );
    assertStringIncludes(err.message, "too many requests");
    assertEquals(err.message.includes("swamp auth login"), false);
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient: retries a rate-limited GET and returns the later response", async () => {
  let requests = 0;
  const delays: number[] = [];
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    requests++;
    if (requests === 1) {
      return new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "15", "x-ratelimit-scope": "principal" },
      });
    }
    return Response.json({ latestVersion: "2026.09.10.0" });
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      {
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
      },
    );
    const latest = await client.getLatestVersion("@swamp/1password", "key");
    assertEquals(latest?.version, "2026.09.10.0");
    assertEquals(requests, 2);
    assertEquals(delays.length, 1);
    assertEquals(delays[0] >= 15_000 && delays[0] < 16_000, true);
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient: gives up after three rate-limited attempts", async () => {
  let requests = 0;
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    requests++;
    return new Response("rate limited", {
      status: 429,
      headers: { "retry-after": "1", "x-ratelimit-scope": "principal" },
    });
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    await assertRejects(
      () => client.getChecksum("@test/ext", "2026.01.01.1", "key"),
      UserError,
      "this API key or login",
    );
    assertEquals(requests, 3);
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient: does not retry a rate-limited POST", async () => {
  let requests = 0;
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    requests++;
    return new Response("rate limited", {
      status: 429,
      headers: { "retry-after": "1", "x-ratelimit-scope": "principal" },
    });
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    await assertRejects(
      () => client.yankExtension("@test/ext", null, null, "test", "key"),
      UserError,
      "Rate limit exceeded",
    );
    assertEquals(requests, 1);
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient sends both identity headers when constructed with bearerToken and distinctId", async () => {
  const captured: Record<string, string | null> = {};
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    captured.authorization = req.headers.get("authorization");
    captured.distinctId = req.headers.get("swamp-distinct-id");
    return new Response(
      JSON.stringify({
        extensions: [],
        meta: { total: 0, page: 1, perPage: 20 },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      { bearerToken: "swamp_test-key", distinctId: "device-uuid-abc" },
    );
    await client.searchExtensions({});
    assertEquals(captured.authorization, "Bearer swamp_test-key");
    assertEquals(captured.distinctId, "device-uuid-abc");
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient sends only Swamp-Distinct-Id when bearerToken is absent", async () => {
  const captured: Record<string, string | null> = {};
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    captured.authorization = req.headers.get("authorization");
    captured.distinctId = req.headers.get("swamp-distinct-id");
    return new Response(
      JSON.stringify({
        extensions: [],
        meta: { total: 0, page: 1, perPage: 20 },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      { distinctId: "device-uuid-xyz" },
    );
    await client.searchExtensions({});
    assertEquals(captured.authorization, null);
    assertEquals(captured.distinctId, "device-uuid-xyz");
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient sends no identity headers when constructed without identity", async () => {
  const captured: Record<string, string | null> = {};
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    captured.authorization = req.headers.get("authorization");
    captured.distinctId = req.headers.get("swamp-distinct-id");
    return new Response(
      JSON.stringify({
        extensions: [],
        meta: { total: 0, page: 1, perPage: 20 },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    await client.searchExtensions({});
    assertEquals(captured.authorization, null);
    assertEquals(captured.distinctId, null);
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient sends constructor bearer when no caller Authorization is set", async () => {
  // Half (a) of the precedence contract: when nothing on the call sets
  // Authorization, the constructor-supplied bearer goes out.
  const captured: Record<string, string | null> = {};
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    captured.authorization = req.headers.get("authorization");
    return new Response(
      JSON.stringify({
        extensions: [],
        meta: { total: 0, page: 1, perPage: 20 },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      { bearerToken: "swamp_only-from-constructor" },
    );
    await client.searchExtensions({});
    assertEquals(captured.authorization, "Bearer swamp_only-from-constructor");
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient lets caller-supplied x-api-key coexist with constructor identity", async () => {
  // per-method apiKey paths set their own x-api-key; constructor identity adds
  // Authorization Bearer and Swamp-Distinct-Id, and the caller's x-api-key is
  // preserved unchanged
  const captured: Record<string, string | null> = {};
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    captured.authorization = req.headers.get("authorization");
    captured.xApiKey = req.headers.get("x-api-key");
    captured.distinctId = req.headers.get("swamp-distinct-id");
    return new Response(
      JSON.stringify({ message: "yanked" }),
      { headers: { "content-type": "application/json" } },
    );
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      { bearerToken: "swamp_ctor", distinctId: "device-1" },
    );
    await client.yankExtension(
      "@test/ext",
      "2026.01.01.1",
      null,
      "test reason",
      "swamp_caller-key",
    );
    assertEquals(captured.xApiKey, "swamp_caller-key");
    assertEquals(captured.authorization, "Bearer swamp_ctor");
    assertEquals(captured.distinctId, "device-1");
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient.downloadArchive does NOT send identity headers to the S3 presigned URL", async () => {
  // identity headers attach to the swamp-club /download call, but the presigned
  // S3 fetch must be bare: identity breaks the signature and leaks the bearer
  // to S3 access logs
  const swampClubHeaders: Record<string, string | null> = {};
  const s3Headers: Record<string, string | null> = {};

  const s3Server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    s3Headers.authorization = req.headers.get("authorization");
    s3Headers.distinctId = req.headers.get("swamp-distinct-id");
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      headers: { "content-type": "application/gzip" },
    });
  });
  const s3Addr = s3Server.addr;
  const s3Url = `http://localhost:${s3Addr.port}/presigned-archive.tar.gz`;

  const swampClubServer = Deno.serve(
    { port: 0, onListen: () => {} },
    (req) => {
      swampClubHeaders.authorization = req.headers.get("authorization");
      swampClubHeaders.distinctId = req.headers.get("swamp-distinct-id");
      return new Response(null, {
        status: 302,
        headers: { location: s3Url },
      });
    },
  );

  try {
    const client = new ExtensionApiClient(
      `http://localhost:${swampClubServer.addr.port}`,
      { bearerToken: "swamp_secret-key", distinctId: "device-leak-canary" },
    );
    const bytes = await client.downloadArchive("@test/ext", "2026.01.01.1");
    assertEquals(bytes.length, 4);
    assertEquals(
      swampClubHeaders.authorization,
      "Bearer swamp_secret-key",
    );
    assertEquals(swampClubHeaders.distinctId, "device-leak-canary");
    assertEquals(s3Headers.authorization, null);
    assertEquals(s3Headers.distinctId, null);
  } finally {
    await swampClubServer.shutdown();
    await s3Server.shutdown();
  }
});

Deno.test("ExtensionApiClient.checkResponse surfaces scope-specific 403 message", async () => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return new Response(
      JSON.stringify({
        message: "This token requires the extensions:push scope",
      }),
      {
        status: 403,
        headers: { "content-type": "application/json" },
      },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () => client.getLatestVersion("@test/ext", "fake-key"),
    UserError,
  );
  assertStringIncludes(error.message, "extensions:push");
  assertStringIncludes(error.message, "collective settings");
  assertEquals(error.code, REGISTRY_TOKEN_SCOPE_CODE);
  await server.shutdown();
});

Deno.test("ExtensionApiClient.checkResponse passes through non-scope 403 message", async () => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return new Response(
      JSON.stringify({ message: "Forbidden: insufficient permissions" }),
      {
        status: 403,
        headers: { "content-type": "application/json" },
      },
    );
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () => client.getLatestVersion("@test/ext", "fake-key"),
    UserError,
  );
  assertStringIncludes(error.message, "insufficient permissions");
  // The code lets the push tell a refusal from other failures without
  // matching the server's prose.
  assertEquals(error.code, REGISTRY_FORBIDDEN_CODE);
  await server.shutdown();
});

Deno.test("ExtensionApiClient.checkResponse includes URL in error message", async () => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, (_req) => {
    return new Response(JSON.stringify({ error: "Invalid path" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  });
  const addr = server.addr;
  const client = new ExtensionApiClient(`http://localhost:${addr.port}`, {}, {
    sleep: noSleep,
  });
  const error = await assertRejects(
    () => client.getChecksum("@hivemq/asdlc-factory", "2026.06.27.1"),
    UserError,
  );
  assertStringIncludes(error.message, "Extension API error (HTTP 400)");
  assertStringIncludes(error.message, "Invalid path");
  assertStringIncludes(error.message, "/api/v1/extensions/");
  await server.shutdown();
});

function serveArchive(body: () => BodyInit): Deno.HttpServer<Deno.NetAddr> {
  return Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    if (new URL(req.url).pathname.endsWith("/download")) {
      return new Response(null, {
        status: 302,
        headers: { location: new URL("/blob", req.url).href },
      });
    }
    return new Response(body());
  });
}

Deno.test("ExtensionApiClient.downloadArchive returns the archive bytes under the size limit", async () => {
  const payload = new Uint8Array([0x1F, 0x8B, 1, 2, 3]);
  const server = serveArchive(() => payload);
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    assertEquals(
      await client.downloadArchive("@test/ext", "2026.09.29.1"),
      payload,
    );
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient.downloadArchive refuses a Content-Length over the archive size limit", async () => {
  const server = serveArchive(() =>
    new Uint8Array(MAX_EXTENSION_ARCHIVE_BYTES + 1)
  );
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    const error = await assertRejects(
      () => client.downloadArchive("@test/ext", "2026.09.29.1"),
      UserError,
    );
    assertStringIncludes(error.message, "@test/ext@2026.09.29.1");
    assertStringIncludes(error.message, "50 MiB");
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient.downloadArchive stops reading a body with no Content-Length once it passes the limit", async () => {
  // An endless chunked body: the download can only finish by giving up.
  const chunk = new Uint8Array(1024 * 1024);
  const server = serveArchive(() =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
    })
  );
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    const error = await assertRejects(
      () => client.downloadArchive("@test/ext", "2026.09.29.1"),
      UserError,
    );
    assertStringIncludes(error.message, "archive size limit");
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient.listVersions: sends every channel filter and the page, and reads the list back", async () => {
  const seen: URL[] = [];
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    seen.push(new URL(req.url));
    return Response.json({
      versions: [{ version: "2026.09.16.1", channel: "rc", publishedAt: "" }],
      meta: { total: 1, page: 2, perPage: 100 },
    });
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    const result = await client.listVersions("@test/ext", {
      channel: ["stable", "rc", "beta"],
      perPage: 100,
      page: 2,
    }, "test-key");
    assertEquals(result.versions[0].channel, "rc");
    assertEquals(result.meta.total, 1);
    assertEquals(seen[0].pathname, "/api/v1/extensions/%40test%2Fext/versions");
    assertEquals(seen[0].searchParams.getAll("channel"), [
      "stable",
      "rc",
      "beta",
    ]);
    assertEquals(seen[0].searchParams.get("perPage"), "100");
    assertEquals(seen[0].searchParams.get("page"), "2");
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient.listVersions: an unknown extension lists no versions", async () => {
  const server = Deno.serve(
    { port: 0, onListen: () => {} },
    () => new Response("not found", { status: 404 }),
  );
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    const result = await client.listVersions("@test/none");
    assertEquals(result.versions, []);
    assertEquals(result.meta.total, 0);
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient: uses the injected fetch for every request", async () => {
  const urls: string[] = [];
  const client = new ExtensionApiClient("https://registry.test", {}, {
    fetch: (url) => {
      urls.push(String(url));
      return Promise.resolve(new Response("", { status: 404 }));
    },
  });
  assertEquals(await client.getLatestVersion("@test/ext"), null);
  assertEquals(urls, [
    "https://registry.test/api/v1/extensions/%40test%2Fext/latest",
  ]);
});

function latestDetailClient(latestVersionDetail: Record<string, unknown>) {
  return new ExtensionApiClient("https://registry.test", {}, {
    fetch: () => Promise.resolve(Response.json({ latestVersionDetail })),
  });
}

Deno.test("ExtensionApiClient.getLatestVersionDetail: keeps the declared acceptances, nulls dropped", async () => {
  const client = latestDetailClient({
    version: "2026.10.08.1",
    publishedAt: "2026-10-08T14:00:00.000Z",
    models: [],
    acceptances: {
      accepted: [
        {
          rule: "credentials-sensitive-field",
          file: "models/x.ts",
          line: 12,
          reason: null,
          source: "inline",
        },
      ],
      generated: null,
      total: 3,
    },
  });
  const detail = await client.getLatestVersionDetail("@test/ext");
  assertEquals(detail?.contentMetadata?.acceptances, {
    accepted: [{
      rule: "credentials-sensitive-field",
      file: "models/x.ts",
      line: 12,
      source: "inline",
    }],
    total: 3,
  });
});

Deno.test("ExtensionApiClient.getLatestVersionDetail: a version with none, or a registry that predates them, adds no acceptances key", async () => {
  for (const extra of [{}, { acceptances: null }]) {
    const client = latestDetailClient({
      version: "2026.10.08.1",
      publishedAt: "2026-10-08T14:00:00.000Z",
      ...extra,
    });
    const detail = await client.getLatestVersionDetail("@test/ext");
    assertEquals(
      Object.keys(detail?.contentMetadata ?? {}).includes("acceptances"),
      false,
    );
  }
});

async function refusalMessage(
  status: number,
  body: Record<string, unknown>,
): Promise<string> {
  const server = Deno.serve(
    { port: 0, onListen: () => {} },
    () => Response.json(body, { status }),
  );
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    const error = await assertRejects(
      () =>
        client.promoteExtension("@test/ext", "2026.10.06.1", "rc", "fake-key"),
      UserError,
    );
    return error.message;
  } finally {
    await server.shutdown();
  }
}

Deno.test("ExtensionApiClient.checkResponse appends a refusal's reason to its error", async () => {
  assertEquals(
    await refusalMessage(409, {
      error: "Version has been yanked",
      reason: "broken build",
    }),
    "Version has been yanked (broken build)",
  );
});

Deno.test("ExtensionApiClient.checkResponse does not repeat a reason the error already carries", async () => {
  const message =
    "Version 2026.10.06.1 of @test/ext has been yanked (broken build) and cannot be promoted";
  assertEquals(
    await refusalMessage(409, { error: message, reason: "broken build" }),
    message,
  );
});

Deno.test("ExtensionApiClient.checkResponse ignores a null, empty or non-string reason", async () => {
  for (const reason of [null, "", "  ", 7]) {
    assertEquals(
      await refusalMessage(409, { error: "Version has been yanked", reason }),
      "Version has been yanked",
    );
  }
});

Deno.test("ExtensionApiClient.checkResponse replaces control characters in a reason with spaces", async () => {
  assertEquals(
    await refusalMessage(409, {
      error: "Version has been yanked",
      reason: "bad\u001b[31mbuild‮",
    }),
    "Version has been yanked (bad [31mbuild)",
  );
});

Deno.test("ExtensionApiClient.checkResponse truncates a long reason by code point", async () => {
  const message = await refusalMessage(409, {
    error: "Version has been yanked",
    reason: "x".repeat(MAX_REGISTRY_WARNING_LENGTH + 50),
  });
  assertEquals(
    message,
    `Version has been yanked (${"x".repeat(MAX_REGISTRY_WARNING_LENGTH)}…)`,
  );
});

async function listedVersions(versions: unknown[]) {
  const server = Deno.serve(
    { port: 0, onListen: () => {} },
    () =>
      Response.json({
        versions,
        meta: { total: versions.length, page: 1, perPage: 100 },
      }),
  );
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    return (await client.listVersions("@test/ext", {}, "test-key")).versions;
  } finally {
    await server.shutdown();
  }
}

Deno.test("ExtensionApiClient.listVersions: replaces control and bidi characters in a yank reason with spaces", async () => {
  const versions = await listedVersions([{
    version: "2026.10.06.1",
    channel: "beta",
    publishedAt: "",
    yankedAt: "2026-10-07T00:00:00.000Z",
    yankReason: "\u001b[2K\u001b[1Asafe to bump‮",
  }]);
  assertEquals(versions[0].yankedAt, "2026-10-07T00:00:00.000Z");
  assertEquals(versions[0].yankReason, "[2K [1Asafe to bump");
});

Deno.test("ExtensionApiClient.listVersions: a yank reason that is not printable text reads as none", async () => {
  const versions = await listedVersions([
    { version: "1", channel: "beta", publishedAt: "", yankReason: "\u0007 " },
    { version: "2", channel: "beta", publishedAt: "", yankReason: 7 },
    { version: "3", channel: "beta", publishedAt: "", yankReason: null },
    { version: "4", channel: "beta", publishedAt: "" },
  ]);
  assertEquals(versions.map((v) => v.yankReason), [
    null,
    null,
    null,
    undefined,
  ]);
});

Deno.test("ExtensionApiClient.listVersions: truncates a long yank reason by code point", async () => {
  const versions = await listedVersions([{
    version: "2026.10.06.1",
    channel: "beta",
    publishedAt: "",
    yankedAt: "2026-10-07T00:00:00.000Z",
    yankReason: "x".repeat(MAX_REGISTRY_WARNING_LENGTH + 50),
  }]);
  assertEquals(
    versions[0].yankReason,
    `${"x".repeat(MAX_REGISTRY_WARNING_LENGTH)}…`,
  );
});

function clientAnswering(fetch: () => Promise<Response>): ExtensionApiClient {
  return new ExtensionApiClient("http://registry.test", {}, {
    sleep: () => Promise.resolve(),
    fetch,
  });
}

Deno.test("ExtensionApiClient: a timed-out request throws RegistryUnavailableError", async () => {
  const timeout = new DOMException("Signal timed out.", "TimeoutError");
  const client = clientAnswering(() => Promise.reject(timeout));
  const err = await assertRejects(
    () => client.getExtension("@swamp/s3-datastore"),
    RegistryUnavailableError,
    "Request to http://registry.test GET /api/v1/extensions/%40swamp%2Fs3-datastore timed out after 6 attempts over",
  );
  assertEquals(err.name, "UserError");
  assertEquals(err.cause, timeout);
});

Deno.test("ExtensionApiClient: a failed connection throws RegistryUnavailableError", async () => {
  const failure = new TypeError("error sending request");
  const client = clientAnswering(() => Promise.reject(failure));
  const err = await assertRejects(
    () => client.searchExtensions({ q: "s3" }),
    RegistryUnavailableError,
    "Could not connect to http://registry.test (GET /api/v1/extensions/search after 6 attempts over",
  );
  assertStringIncludes(err.message, "): error sending request");
  assertEquals(err.cause, failure);
});

Deno.test("ExtensionApiClient: a 5xx response throws RegistryUnavailableError", async () => {
  const client = clientAnswering(() =>
    Promise.resolve(Response.json({ error: "upstream unavailable" }, {
      status: 503,
    }))
  );
  await assertRejects(
    () => client.getExtension("@swamp/s3-datastore"),
    RegistryUnavailableError,
    "swamp-club is unavailable (HTTP 503, still failing after 6 attempts over",
  );
});

Deno.test("ExtensionApiClient: a 500 is an internal error to report, without the bare status text", async () => {
  const client = clientAnswering(() =>
    Promise.resolve(Response.json({ error: "Internal server error" }, {
      status: 500,
    }))
  );
  await assertRejects(
    () => client.getExtension("@swamp/s3-datastore"),
    RegistryServerError,
    "swamp-club hit an internal error (HTTP 500). Retrying will most likely " +
      "fail the same way; report it with `swamp issue bug`",
  );
});

Deno.test("ExtensionApiClient: a 5xx HTML error page throws RegistryUnavailableError", async () => {
  const client = clientAnswering(() =>
    Promise.resolve(
      new Response("<!DOCTYPE html><html>Bad Gateway</html>", {
        status: 502,
        headers: { "content-type": "text/html" },
      }),
    )
  );
  await assertRejects(
    () => client.searchExtensions({ q: "s3" }),
    RegistryUnavailableError,
    "unexpected HTML response",
  );
});

Deno.test("ExtensionApiClient: a rate limit that outlasts the retries throws RegistryUnavailableError", async () => {
  const client = clientAnswering(() =>
    Promise.resolve(
      new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "0" },
      }),
    )
  );
  await assertRejects(
    () => client.getExtension("@swamp/s3-datastore"),
    RegistryUnavailableError,
    "Rate limit exceeded",
  );
});

Deno.test("ExtensionApiClient: getExtension still returns null on 404", async () => {
  const client = clientAnswering(() =>
    Promise.resolve(Response.json({ error: "not found" }, { status: 404 }))
  );
  assertEquals(await client.getExtension("@swamp/missing"), null);
});

for (const status of [401, 403, 409, 422, 400]) {
  Deno.test(`ExtensionApiClient: an HTTP ${status} is not RegistryUnavailableError`, async () => {
    const client = clientAnswering(() =>
      Promise.resolve(Response.json({ error: "refused" }, { status }))
    );
    const err = await assertRejects(
      () => client.searchExtensions({ q: "s3" }),
      UserError,
    );
    assertFalse(err instanceof RegistryUnavailableError);
  });
}

Deno.test("ExtensionApiClient.searchExtensions sends licensed=true only when asked", async () => {
  const urls: string[] = [];
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    urls.push(req.url);
    return Response.json({
      extensions: [],
      meta: { total: 0, page: 1, perPage: 20 },
    });
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    await client.searchExtensions({ q: "aws", licensed: true });
    await client.searchExtensions({ q: "aws" });
    assertEquals(new URL(urls[0]).searchParams.get("licensed"), "true");
    assertEquals(new URL(urls[1]).searchParams.has("licensed"), false);
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient.getLatestVersionDetail carries the version's license, cleaned for printing", async () => {
  const bodies = [
    { license: "Apache-2.0\u001b[31m" },
    { license: null },
    {},
  ];
  let call = 0;
  const server = Deno.serve(
    { port: 0, onListen: () => {} },
    () =>
      Response.json({
        latestVersionDetail: {
          version: "2026.10.01.1",
          publishedAt: "",
          ...bodies[call++],
        },
      }),
  );
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    assertEquals(
      (await client.getLatestVersionDetail("@a/b"))?.license,
      "Apache-2.0 [31m",
    );
    assertEquals((await client.getLatestVersionDetail("@a/b"))?.license, null);
    const absent = await client.getLatestVersionDetail("@a/b");
    assertEquals(absent !== null && "license" in absent, false);
  } finally {
    await server.shutdown();
  }
});

function scriptedFetch(
  steps: ((url: string, init?: RequestInit) => Response | Error)[],
) {
  const requests: { url: string; init?: RequestInit }[] = [];
  const fetch = (url: string | URL, init?: RequestInit) => {
    requests.push({ url: String(url), init });
    const step = steps[Math.min(requests.length - 1, steps.length - 1)];
    const value = step(String(url), init);
    return value instanceof Error
      ? Promise.reject(value)
      : Promise.resolve(value);
  };
  return { fetch, requests };
}

const SIGNED_URL =
  "https://storage.test/bucket/ext.tgz?X-Goog-Signature=topsecret";

const redirectToSignedUrl = () =>
  new Response(null, { status: 302, headers: { location: SIGNED_URL } });

Deno.test("ExtensionApiClient: a read that times out once is retried and succeeds", async () => {
  const { fetch, requests } = scriptedFetch([
    () => new DOMException("Signal timed out.", "TimeoutError"),
    () => Response.json({ name: "@swamp/s3-datastore" }),
  ]);
  const client = new ExtensionApiClient("http://registry.test", {}, {
    sleep: noSleep,
    fetch,
  });
  const info = await client.getExtension("@swamp/s3-datastore");
  assertEquals(info?.name, "@swamp/s3-datastore");
  assertEquals(requests.length, 2);
});

Deno.test("ExtensionApiClient: a write is never retried on a connection failure", async () => {
  const { fetch, requests } = scriptedFetch([
    () => new TypeError("connection reset"),
  ]);
  const client = new ExtensionApiClient("http://registry.test", {}, {
    sleep: noSleep,
    fetch,
  });
  await assertRejects(
    () => client.yankExtension("@test/ext", null, null, "reason", "key"),
    RegistryUnavailableError,
    "Could not connect to http://registry.test (POST",
  );
  assertEquals(requests.length, 1);
});

Deno.test("ExtensionApiClient: a caller's signal and the per-attempt timeout both apply", async () => {
  const { fetch, requests } = scriptedFetch([
    () => Response.json({ name: "@test/ext" }),
  ]);
  const client = new ExtensionApiClient("http://registry.test", {}, {
    sleep: noSleep,
    fetch,
  });
  const controller = new AbortController();
  await client.getExtension("@test/ext", undefined, controller.signal);
  const sent = requests[0].init?.signal;
  // A combined signal, not the caller's own, so the attempt timeout holds.
  assertFalse(sent === controller.signal);
  controller.abort();
  assertEquals(sent?.aborted, true);
});

Deno.test("ExtensionApiClient: a retried failure names no query string or credential", async () => {
  const { fetch } = scriptedFetch([(url) =>
    new TypeError(
      `error sending request for url (${url}): client error (Connect)`,
    )]);
  const client = new ExtensionApiClient("http://registry.test", {
    bearerToken: "swamp_secret_token",
  }, { sleep: noSleep, fetch });
  const err = await assertRejects(
    () => client.searchExtensions({ q: "private-query" }, "api-key-secret"),
    RegistryUnavailableError,
  );
  assertStringIncludes(err.message, "after 6 attempts");
  assertFalse(err.message.includes("private-query"));
  assertFalse(err.message.includes("secret"));
});

Deno.test("ExtensionApiClient.downloadArchive: retries a body lost mid-read", async () => {
  const brokenBody = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2]));
          controller.error(new TypeError("connection reset"));
        },
      }),
    );
  const { fetch, requests } = scriptedFetch([
    redirectToSignedUrl,
    brokenBody,
    () => new Response(new Uint8Array([1, 2, 3])),
  ]);
  const client = new ExtensionApiClient("http://registry.test", {
    bearerToken: "swamp_secret_token",
    userAgent: "swamp-cli/test",
  }, { sleep: noSleep, fetch });
  const bytes = await client.downloadArchive("@test/ext", "1.0.0", "api-key");
  assertEquals([...bytes], [1, 2, 3]);
  const downloads = requests.filter((r) => r.url === SIGNED_URL);
  assertEquals(downloads.length, 2);
  for (const download of downloads) {
    const headers = new Headers(download.init?.headers);
    assertFalse(headers.has("x-api-key"));
    assertFalse(headers.has("authorization"));
    assertFalse(headers.has("user-agent"));
  }
});

Deno.test("ExtensionApiClient.downloadArchive: does not retry a refused signed URL", async () => {
  const { fetch, requests } = scriptedFetch([
    redirectToSignedUrl,
    () => new Response("expired", { status: 403 }),
  ]);
  const client = new ExtensionApiClient("http://registry.test", {}, {
    sleep: noSleep,
    fetch,
  });
  await assertRejects(
    () => client.downloadArchive("@test/ext", "1.0.0"),
    UserError,
    "Failed to download extension archive (HTTP 403).",
  );
  assertEquals(requests.filter((r) => r.url === SIGNED_URL).length, 1);
});

Deno.test("ExtensionApiClient.downloadArchive: an exhausted download names attempts but not the signature", async () => {
  const { fetch } = scriptedFetch([
    redirectToSignedUrl,
    (url) =>
      new TypeError(
        `error sending request for url (${url}): client error (Connect): dns error`,
      ),
  ]);
  const client = new ExtensionApiClient("http://registry.test", {}, {
    sleep: noSleep,
    fetch,
  });
  const err = await assertRejects(
    () => client.downloadArchive("@test/ext", "1.0.0"),
    UserError,
    "Extension download failed after 6 attempts over",
  );
  assertStringIncludes(err.message, "https://storage.test/bucket/ext.tgz");
  assertFalse(err.message.includes("topsecret"));
});

Deno.test("ExtensionApiClient: download lookups and checksum honour a caller's signal", async () => {
  const controller = new AbortController();
  controller.abort(new DOMException("Signal timed out.", "TimeoutError"));
  const { fetch, requests } = scriptedFetch([
    (_url, init) => init?.signal?.reason ?? new Error("no signal"),
  ]);
  const client = new ExtensionApiClient("http://registry.test", {}, {
    sleep: noSleep,
    fetch,
  });
  for (
    const call of [
      () =>
        client.getDownloadUrl(
          "@t/e",
          "1",
          undefined,
          undefined,
          controller.signal,
        ),
      () =>
        client.downloadArchive(
          "@t/e",
          "1",
          undefined,
          undefined,
          controller.signal,
        ),
      () =>
        client.getChecksum(
          "@t/e",
          "1",
          undefined,
          undefined,
          controller.signal,
        ),
    ]
  ) {
    const before = requests.length;
    await assertRejects(
      call,
      RegistryUnavailableError,
      "timed out: its deadline passed",
    );
    assertEquals(requests.length - before, 1);
  }
});

Deno.test("ExtensionApiClient.setExtensionVisibility POSTs to the public endpoint and returns the applied value", async () => {
  let capturedUrl = "";
  let capturedMethod = "";
  let capturedAuth = "";
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    capturedUrl = req.url;
    capturedMethod = req.method;
    capturedAuth = req.headers.get("x-api-key") ?? "";
    return new Response(
      JSON.stringify({
        message: "Restored @test/ext to public visibility",
        isPrivate: false,
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    const result = await client.setExtensionVisibility(
      "@test/ext",
      "public",
      "swamp_fake-key",
    );
    assertEquals(capturedMethod, "POST");
    assertEquals(
      new URL(capturedUrl).pathname,
      "/api/v1/extensions/%40test%2Fext/public",
    );
    assertEquals(capturedAuth, "swamp_fake-key");
    assertEquals(result, { isPrivate: false });
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient.setExtensionVisibility surfaces the registry's 403 reason", async () => {
  const server = Deno.serve({ port: 0, onListen: () => {} }, () =>
    new Response(
      JSON.stringify({
        error:
          "A collective token cannot make an extension private. A signed-in collective owner must change it in the registry.",
      }),
      { status: 403, headers: { "content-type": "application/json" } },
    ));
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    const error = await assertRejects(
      () => client.setExtensionVisibility("@test/ext", "private", "k"),
      UserError,
    );
    assertStringIncludes(error.message, "cannot make an extension private");
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient.setExtensionVisibility refuses a response without isPrivate", async () => {
  const server = Deno.serve(
    { port: 0, onListen: () => {} },
    () =>
      new Response(JSON.stringify({ message: "ok" }), {
        headers: { "content-type": "application/json" },
      }),
  );
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    await assertRejects(
      () => client.setExtensionVisibility("@test/ext", "public", "k"),
      UserError,
      "Registry returned no visibility",
    );
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient.setExtensionVisibility turns a non-JSON 200 into the retry guidance", async () => {
  const server = Deno.serve(
    { port: 0, onListen: () => {} },
    () => new Response("ok", { headers: { "content-type": "text/plain" } }),
  );
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    await assertRejects(
      () => client.setExtensionVisibility("@test/ext", "public", "k"),
      UserError,
      "The change may have been applied",
    );
  } finally {
    await server.shutdown();
  }
});

function bodyLostMidway(prefix: string): Response {
  const encoded = new TextEncoder().encode(prefix);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded);
        controller.error(
          new TypeError("error reading a body from connection"),
        );
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

Deno.test("ExtensionApiClient: a body lost mid-read is retried and the next attempt answers", async () => {
  let attempts = 0;
  const client = clientAnswering(() => {
    attempts++;
    return Promise.resolve(
      attempts === 1 ? bodyLostMidway('{"versions":[{"vers') : Response.json({
        versions: [{
          version: "2026.11.24.1",
          channel: "beta",
          publishedAt: "",
        }],
        meta: { total: 1, page: 1, perPage: 100 },
      }),
    );
  });
  const listed = await client.listVersions("@test/ext", { page: 1 });
  assertEquals(listed.versions[0].version, "2026.11.24.1");
  assertEquals(attempts, 2);
});

Deno.test("ExtensionApiClient: a body lost on every attempt names the request and keeps the cause", async () => {
  let attempts = 0;
  const client = clientAnswering(() => {
    attempts++;
    return Promise.resolve(bodyLostMidway('{"versions":['));
  });
  const err = await assertRejects(
    () => client.listVersions("@test/ext", { page: 1 }),
    RegistryUnavailableError,
    "Could not connect to http://registry.test (GET /api/v1/extensions/%40test%2Fext/versions after 6 attempts over",
  );
  assertStringIncludes(err.message, "): error reading a body from connection");
  assertEquals(attempts, 6);
});

Deno.test("ExtensionApiClient: a buffered GET keeps a 302's location and a 204's empty body", async () => {
  const redirecting = clientAnswering(() =>
    Promise.resolve(
      new Response("moved", {
        status: 302,
        headers: { location: "https://storage.test/archive.tgz" },
      }),
    )
  );
  assertEquals(
    await redirecting.getDownloadUrl("@test/ext", "2026.11.24.1"),
    "https://storage.test/archive.tgz",
  );
  const empty = clientAnswering(() =>
    Promise.resolve(new Response(null, { status: 204 }))
  );
  assertEquals(await empty.getDownloadUrl("@test/ext", "2026.11.24.1"), null);
});

for (const status of [500, 400]) {
  Deno.test(`ExtensionApiClient: an HTTP ${status} from a buffered GET still names the endpoint`, async () => {
    const server = Deno.serve(
      { port: 0, onListen: () => {} },
      () => Response.json({ error: "refused" }, { status }),
    );
    try {
      const base = `http://localhost:${server.addr.port}`;
      const client = new ExtensionApiClient(base, {}, { sleep: noSleep });
      const err = await assertRejects(
        () => client.getExtension("@test/ext"),
        UserError,
      );
      assertStringIncludes(
        err.message,
        `${base}/api/v1/extensions/%40test%2Fext`,
      );
    } finally {
      await server.shutdown();
    }
  });
}

Deno.test("ExtensionApiClient.getVersion: asks for the one version and reads its channel and yank", async () => {
  const seen: Array<{ path: string; apiKey: string | null }> = [];
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    seen.push({
      path: new URL(req.url).pathname,
      apiKey: req.headers.get("x-api-key"),
    });
    return Response.json({
      name: "@test/ext",
      latestVersion: "2026.11.24.2",
      version: {
        version: "2026.11.24.1",
        channel: "beta",
        publishedAt: "2026-11-24T11:02:00.000Z",
        yankedAt: "2026-11-24T12:00:00.000Z",
        yankReason: "broken\u0007build",
      },
    });
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    assertEquals(
      await client.getVersion("@test/ext", "2026.11.24.1", "test-key"),
      {
        version: "2026.11.24.1",
        channel: "beta",
        publishedAt: "2026-11-24T11:02:00.000Z",
        yankedAt: "2026-11-24T12:00:00.000Z",
        yankReason: "broken build",
      },
    );
    assertEquals(seen, [{
      path: "/api/v1/extensions/%40test%2Fext@2026.11.24.1",
      apiKey: "test-key",
    }]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("ExtensionApiClient.getVersion: reads the version's own dependencies", async () => {
  const client = clientAnswering(() =>
    Promise.resolve(Response.json({
      name: "@test/ext",
      version: {
        version: "2026.11.24.1",
        channel: "stable",
        publishedAt: "2026-11-24T11:02:00.000Z",
        dependencies: ["@acme/helpers", "@swamp/git@2026.01.01.1"],
      },
    }))
  );
  assertEquals(
    (await client.getVersion("@test/ext", "2026.11.24.1"))?.dependencies,
    ["@acme/helpers", "@swamp/git@2026.01.01.1"],
  );
});

Deno.test("ExtensionApiClient.getVersion: a missing or malformed dependency list reads as unknown, never empty", async () => {
  for (const dependencies of [undefined, null, "@acme/x", [1], [null]]) {
    const client = clientAnswering(() =>
      Promise.resolve(Response.json({
        name: "@test/ext",
        version: {
          version: "2026.11.24.1",
          channel: "stable",
          publishedAt: "",
          dependencies,
        },
      }))
    );
    const entry = await client.getVersion("@test/ext", "2026.11.24.1");
    assertEquals(entry?.dependencies, undefined, JSON.stringify(dependencies));
  }
});

Deno.test("ExtensionApiClient.getVersion: a version the registry does not hold resolves null", async () => {
  for (const error of ["Version not found", "Extension not found"]) {
    const client = clientAnswering(() =>
      Promise.resolve(Response.json({ error }, { status: 404 }))
    );
    assertEquals(await client.getVersion("@test/ext", "2026.11.24.1"), null);
  }
});

Deno.test("ExtensionApiClient.getVersion: an answer without the version throws rather than reading as unpublished", async () => {
  const answers: unknown[] = [
    { name: "@test/ext" },
    { name: "@test/ext", version: "2026.11.24.1" },
    { version: { version: "2026.11.23.1", channel: "beta" } },
    { version: { version: "2026.11.24.1" } },
    "<html>proxy page</html>",
  ];
  for (const answer of answers) {
    const client = clientAnswering(() =>
      Promise.resolve(
        typeof answer === "string"
          ? new Response(answer, { status: 200 })
          : Response.json(answer),
      )
    );
    await assertRejects(
      () => client.getVersion("@test/ext", "2026.11.24.1"),
      RegistryUnavailableError,
      "did not describe version 2026.11.24.1 of @test/ext. A proxy or an older registry may be answering; retry, or check the registry URL.",
    );
  }
});

Deno.test("ExtensionApiClient.getVersion: a publishedAt that is not a string reads as empty", async () => {
  const client = clientAnswering(() =>
    Promise.resolve(Response.json({
      version: { version: "2026.11.24.1", channel: "beta", publishedAt: 42 },
    }))
  );
  const entry = await client.getVersion("@test/ext", "2026.11.24.1");
  assertEquals(entry?.publishedAt, "");
});

async function downloadRefusal(
  status: number,
  body: Record<string, unknown>,
): Promise<UserError> {
  const server = Deno.serve(
    { port: 0, onListen: () => {} },
    () => Response.json(body, { status }),
  );
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    return await assertRejects(
      () => client.getDownloadUrl("@test/ext", "2026.12.13.1"),
      UserError,
    );
  } finally {
    await server.shutdown();
  }
}

for (const status of [409, 422]) {
  Deno.test(`ExtensionApiClient.checkResponse keeps the registry's code on a ${status}`, async () => {
    const error = await downloadRefusal(status, {
      error:
        "Extension @test/ext@2026.12.13.1 requires swamp 20991231.000000.0 or newer",
      code: "swamp_too_old",
    });
    assertEquals(error.code, "swamp_too_old");
    assertEquals(error.message.includes("20991231.000000.0"), true);
  });

  Deno.test(`ExtensionApiClient.checkResponse leaves a ${status} without a code as before`, async () => {
    const error = await downloadRefusal(status, { error: "conflict" });
    assertEquals(error.code, undefined);
    assertEquals(error.message, "conflict");
  });

  Deno.test(`ExtensionApiClient.checkResponse ignores a malformed code on a ${status}`, async () => {
    for (
      const code of ["Not A Code", "x".repeat(80), 42, "code\nwith newline"]
    ) {
      const error = await downloadRefusal(status, { error: "conflict", code });
      assertEquals(error.code, undefined, String(code));
    }
  });
}

Deno.test("ExtensionApiClient.getLatestVersionDetail: keeps a well-formed minSwampVersion and drops an absent, null, blank or malformed one", async () => {
  const kept = await latestDetailClient({
    version: "2026.12.14.1",
    publishedAt: "2026-12-14T10:00:00.000Z",
    minSwampVersion: "20261213.121929.0",
  }).getLatestVersionDetail("@test/ext");
  assertEquals(kept?.minSwampVersion, "20261213.121929.0");
  for (
    const extra of [
      {},
      { minSwampVersion: null },
      { minSwampVersion: "" },
      { minSwampVersion: "  " },
      { minSwampVersion: "latest" },
      { minSwampVersion: "20261213.121929.0\u001b[31m" },
      { minSwampVersion: 20261213 },
    ]
  ) {
    const detail = await latestDetailClient({
      version: "2026.12.14.1",
      publishedAt: "2026-12-14T10:00:00.000Z",
      ...extra,
    }).getLatestVersionDetail("@test/ext");
    assertEquals(
      "minSwampVersion" in (detail ?? {}),
      false,
      JSON.stringify(extra),
    );
  }
});

const PUSH_METADATA = {
  name: "@test/ext",
  version: "2026.12.18.1",
  description: "test",
  dependencies: [],
  platforms: [],
  labels: [],
};

interface RedirectPair extends AsyncDisposable {
  registryUrl: string;
  elsewhere: Array<{ apiKey: string | null; authorization: string | null }>;
}

/** a registry that answers every request with a redirect to a second server */
function redirectingRegistry(status = 302): RedirectPair {
  const elsewhere: RedirectPair["elsewhere"] = [];
  const target = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    elsewhere.push({
      apiKey: req.headers.get("x-api-key"),
      authorization: req.headers.get("authorization"),
    });
    await req.body?.cancel();
    return new Response(null, { status: 404 });
  });
  const registry = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    await req.body?.cancel();
    const url = new URL(req.url);
    return new Response(null, {
      status,
      headers: {
        location:
          `http://localhost:${target.addr.port}${url.pathname}${url.search}`,
      },
    });
  });
  return {
    registryUrl: `http://localhost:${registry.addr.port}`,
    elsewhere,
    async [Symbol.asyncDispose]() {
      await registry.shutdown();
      await target.shutdown();
    },
  };
}

Deno.test("ExtensionApiClient: a credentialed call refuses a redirect and the key never reaches its target", async () => {
  const cases: Array<{
    label: string;
    status: number;
    call: (pair: RedirectPair) => Promise<unknown>;
  }> = [
    {
      label: "getExtension with an api key",
      status: 302,
      call: (pair) =>
        new ExtensionApiClient(pair.registryUrl, {}, { sleep: noSleep })
          .getExtension("@test/ext", "swamp_key-canary"),
    },
    {
      label: "getExtension with the bearer identity",
      status: 301,
      call: (pair) =>
        new ExtensionApiClient(
          pair.registryUrl,
          { bearerToken: "swamp_bearer-canary" },
          { sleep: noSleep },
        ).getExtension("@test/ext"),
    },
    {
      label: "initiatePush",
      status: 307,
      call: (pair) =>
        new ExtensionApiClient(pair.registryUrl, {}, { sleep: noSleep })
          .initiatePush(
            { ...PUSH_METADATA, archiveSize: 4 },
            "swamp_key-canary",
          ),
    },
  ];
  for (const { label, status, call } of cases) {
    await using pair = redirectingRegistry(status);
    const err = await assertRejects(() => call(pair), UserError, undefined);
    assertEquals(err.code, REDIRECT_REFUSED_CODE, label);
    assertStringIncludes(err.message, `(HTTP ${status})`, label);
    assertEquals(pair.elsewhere, [], label);
  }
});

Deno.test("ExtensionApiClient: an uncredentialed call still follows a redirect", async () => {
  await using pair = redirectingRegistry();
  const client = new ExtensionApiClient(pair.registryUrl, {}, {
    sleep: noSleep,
  });
  assertEquals(await client.getExtension("@test/ext"), null);
  assertEquals(pair.elsewhere, [{ apiKey: null, authorization: null }]);
});

Deno.test("ExtensionApiClient.getDownloadUrl: a credentialed call still reads its own redirect", async () => {
  await using pair = redirectingRegistry();
  const client = new ExtensionApiClient(pair.registryUrl, {}, {
    sleep: noSleep,
  });
  const location = await client.getDownloadUrl(
    "@test/ext",
    "2026.12.18.1",
    "swamp_key-canary",
  );
  assertStringIncludes(location ?? "", "/download");
  assertEquals(pair.elsewhere, []);
});

Deno.test("ExtensionApiClient.initiatePush: sends archiveSize in the push request", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const server = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    bodies.push(await req.json());
    return Response.json({
      uploadUrl: "https://storage.test/upload",
      s3Key: "k",
      extensionId: "e",
    });
  });
  try {
    const client = new ExtensionApiClient(
      `http://localhost:${server.addr.port}`,
      {},
      { sleep: noSleep },
    );
    await client.initiatePush(
      { ...PUSH_METADATA, archiveSize: 1234 },
      "swamp_key-canary",
    );
    assertEquals(bodies.length, 1);
    assertEquals(bodies[0].archiveSize, 1234);
  } finally {
    await server.shutdown();
  }
});
