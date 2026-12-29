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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  type AutoResolveOutputPort,
  ExtensionAutoResolver,
  type ExtensionInstallerPort,
  type ExtensionLookupInfo,
  type ExtensionLookupPort,
  type FailedLocalSource,
  type InstallationInspection,
  type LocalRecordInfo,
  resolveDatastoreType,
  resolveModelType,
  resolveVaultType,
} from "./extension_auto_resolver.ts";
import { LockTimeoutError } from "../datastore/distributed_lock.ts";
import { UserError } from "../errors.ts";
import { RegistryUnavailableError } from "./registry_unavailable_error.ts";
import { modelRegistry } from "../models/model.ts";
import { ModelType } from "../models/model_type.ts";
import { vaultTypeRegistry } from "../vaults/vault_type_registry.ts";
import { datastoreTypeRegistry } from "../datastore/datastore_type_registry.ts";
import { z } from "zod";
import type { ExtensionContentMetadata } from "./extension_content.ts";
import {
  findSpan,
  withCapturedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";

function createMockOutput(): AutoResolveOutputPort & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    searching(type: string) {
      calls.push(`searching:${type}`);
    },
    installing(ext: string, ver: string, _desc: string | undefined) {
      calls.push(`installing:${ext}@${ver}`);
    },
    installed(ext: string, ver: string, count: number) {
      calls.push(`installed:${ext}@${ver}:${count}`);
    },
    notFound(type: string) {
      calls.push(`notFound:${type}`);
    },
    networkError(type: string, _err: string) {
      calls.push(`networkError:${type}`);
    },
    alreadyInstalledButFailed(ext: string, path: string) {
      calls.push(`alreadyInstalledButFailed:${ext}:${path}`);
    },
    installedWithoutType(
      ext: string,
      type: string,
      installed: string | undefined,
      newer: string | undefined,
    ) {
      calls.push(
        `installedWithoutType:${ext}:${type}:${installed ?? "-"}:${
          newer ?? "-"
        }`,
      );
    },
    alreadyInstalledTruncated(ext: string, path: string, missing: string[]) {
      calls.push(
        `alreadyInstalledTruncated:${ext}:${path}:${missing.join(",")}`,
      );
    },
    legacyInstallation(ext: string, paths: string[]) {
      calls.push(`legacyInstallation:${ext}:${paths.join(",")}`);
    },
    recordedLocally(record: LocalRecordInfo) {
      calls.push(
        `recordedLocally:${record.name}@${record.version}:${record.reason}:${record.shareable}`,
      );
    },
    unrecorded(ext: string, ver: string, paths: string[], shares: boolean) {
      calls.push(`unrecorded:${ext}@${ver}:${paths.join(",")}:${shares}`);
    },
    collectiveNotTrusted(collective: string, type: string) {
      calls.push(`collectiveNotTrusted:${collective}:${type}`);
    },
    localSourceFailed(type: string, failure: FailedLocalSource) {
      calls.push(`localSourceFailed:${type}:${failure.file}:${failure.error}`);
    },
    noStableVersion(extension: string) {
      calls.push(`noStableVersion:${extension}`);
    },
    installBusy(type: string, extension: string, holder, waitedMs: number) {
      calls.push(
        `installBusy:${type}:${extension}:${holder?.holder ?? "unknown"}:${
          holder?.pid ?? "?"
        }:${waitedMs}`,
      );
    },
  };
}

function createMockLookup(
  extensions: Record<
    string,
    { description: string; latestVersion: string | null }
  > = {},
  searchResults: string[] = [],
): ExtensionLookupPort {
  return {
    getExtension(name: string) {
      const ext = extensions[name];
      if (!ext) return Promise.resolve(null);
      return Promise.resolve({ name, ...ext });
    },
    searchExtensions(_params: {
      q?: string;
      collective?: string;
      perPage?: number;
    }) {
      return Promise.resolve({
        extensions: searchResults.map((name) => ({ name })),
      });
    },
  };
}

function createMockInstaller(
  shouldSucceed = true,
  version = "2026.03.16.1",
  inspection: InstallationInspection = { state: "missing" },
  failedLocalSourceTypes: string[] = [],
  options: {
    providesType?: boolean;
    lockError?: Error;
    localRecords?: LocalRecordInfo[];
    conflict?: { version: string; paths: string[]; shares: boolean };
  } = {},
): ExtensionInstallerPort & {
  installCalls: string[];
  inspectCalls: string[];
  events: string[];
} {
  const installCalls: string[] = [];
  const inspectCalls: string[] = [];
  const events: string[] = [];
  return {
    installCalls,
    inspectCalls,
    events,
    async withInstallLock<T>(fn: () => Promise<T>): Promise<T> {
      if (options.lockError) throw options.lockError;
      events.push("lock");
      try {
        return await fn();
      } finally {
        events.push("unlock");
      }
    },
    providesType() {
      // By default an install provides the type and nothing else does.
      return Promise.resolve(options.providesType ?? installCalls.length > 0);
    },
    inspectInstallation(extensionName: string) {
      inspectCalls.push(extensionName);
      events.push("inspect");
      return Promise.resolve(inspection);
    },
    install(extensionName: string) {
      installCalls.push(extensionName);
      events.push("install");
      if (options.conflict) {
        return Promise.resolve({
          kind: "conflict" as const,
          ...options.conflict,
        });
      }
      if (!shouldSucceed) return Promise.resolve({ kind: "none" as const });
      return Promise.resolve({
        kind: "installed" as const,
        version,
        localRecords: options.localRecords ?? [],
      });
    },
    hotLoadModels() {
      events.push("hotLoadModels");
      return Promise.resolve(3);
    },
    hotLoadVaults() {
      return Promise.resolve();
    },
    hotLoadDatastores() {
      return Promise.resolve();
    },
    hotLoadWebhooks() {
      return Promise.resolve();
    },
    hotLoadAuditSinks() {
      return Promise.resolve();
    },
    hotLoadEventSources() {
      return Promise.resolve();
    },
    findFailedLocalSource(typeNormalized: string) {
      const match = failedLocalSourceTypes.find((t) =>
        typeNormalized.includes(t) || t.includes(typeNormalized)
      );
      return match === undefined
        ? null
        : { file: `extensions/models/${match}.ts`, error: `broken ${match}` };
    },
  };
}

Deno.test("ExtensionAutoResolver - skips non-allowlisted collectives", async () => {
  const output = createMockOutput();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(),
    extensionInstaller: createMockInstaller(),
    output,
  });

  const result = await resolver.resolve("@foo/bar/baz");
  assertEquals(result, false);
  assertEquals(output.calls, ["collectiveNotTrusted:foo:@foo/bar/baz"]);
});

Deno.test("ExtensionAutoResolver - untrusted collective emits trust hint but does not install", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup({
      "@myorg/tools": { description: "x", latestVersion: "2026.03.16.1" },
    }),
    extensionInstaller: installer,
    output,
  });

  const result = await resolver.resolve("@myorg/tools/widget");
  assertEquals(result, false);
  assertEquals(installer.installCalls, []);
  assertEquals(output.calls, [
    "collectiveNotTrusted:myorg:@myorg/tools/widget",
  ]);
});

Deno.test("ExtensionAutoResolver - resolves via direct lookup", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup({
      "@swamp/aws": {
        description: "AWS models",
        latestVersion: "2026.03.16.1",
      },
    }),
    extensionInstaller: installer,
    output,
  });

  const result = await resolver.resolve("@swamp/aws/ec2/instance");
  assertEquals(result, true);
  assertEquals(installer.installCalls, ["@swamp/aws"]);
  assertEquals(output.calls[0], "searching:@swamp/aws/ec2/instance");
  assertEquals(output.calls[1], "installing:@swamp/aws@2026.03.16.1");
  assertEquals(output.calls[2], "installed:@swamp/aws@2026.03.16.1:3");
});

Deno.test("ExtensionAutoResolver - tries intermediate candidates before shorter ones", async () => {
  const lookupCalls: string[] = [];
  const lookup: ExtensionLookupPort = {
    getExtension(name: string) {
      lookupCalls.push(name);
      if (name === "@swamp/aws/ec2") {
        return Promise.resolve({
          name,
          description: "EC2 models",
          latestVersion: "2026.03.16.1",
        });
      }
      return Promise.resolve(null);
    },
    searchExtensions() {
      return Promise.resolve({ extensions: [] });
    },
  };

  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: lookup,
    extensionInstaller: createMockInstaller(),
    output: createMockOutput(),
  });

  await resolver.resolve("@swamp/aws/ec2/instance");
  assertEquals(lookupCalls[0], "@swamp/aws/ec2/instance");
  assertEquals(lookupCalls[1], "@swamp/aws/ec2");
});

Deno.test("ExtensionAutoResolver - falls back to search when direct lookup fails", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller();

  const lookup: ExtensionLookupPort = {
    getExtension(name: string) {
      if (name === "@swamp/aws-toolkit") {
        return Promise.resolve({
          name,
          description: "AWS toolkit",
          latestVersion: "2026.03.16.1",
        });
      }
      return Promise.resolve(null);
    },
    searchExtensions() {
      return Promise.resolve({
        extensions: [{ name: "@swamp/aws-toolkit" }],
      });
    },
  };

  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: lookup,
    extensionInstaller: installer,
    output,
  });

  const result = await resolver.resolve("@swamp/aws/ec2/instance");
  assertEquals(result, true);
  assertEquals(installer.installCalls, ["@swamp/aws-toolkit"]);
});

Deno.test("ExtensionAutoResolver - shows notFound when nothing matches", async () => {
  const output = createMockOutput();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(),
    extensionInstaller: createMockInstaller(),
    output,
  });

  const result = await resolver.resolve("@swamp/nonexistent/type");
  assertEquals(result, false);
  assertEquals(output.calls[0], "searching:@swamp/nonexistent/type");
  assertEquals(output.calls[1], "notFound:@swamp/nonexistent/type");
});

Deno.test("ExtensionAutoResolver - shows networkError on fetch failure", async () => {
  const output = createMockOutput();
  const lookup: ExtensionLookupPort = {
    getExtension(_name: string) {
      return Promise.reject(new TypeError("fetch failed"));
    },
    searchExtensions() {
      return Promise.reject(new TypeError("fetch failed"));
    },
  };

  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: lookup,
    extensionInstaller: createMockInstaller(),
    output,
  });

  const result = await resolver.resolve("@swamp/aws/ec2/instance");
  assertEquals(result, false);
  assertEquals(output.calls[0], "searching:@swamp/aws/ec2/instance");
  assertEquals(output.calls[1], "networkError:@swamp/aws/ec2/instance");
});

async function resolveAgainstFailingLookup(
  error: Error,
  failing: "getExtension" | "searchExtensions",
): Promise<{ calls: string[]; messages: string[] }> {
  const messages: string[] = [];
  const output = createMockOutput();
  const recordedNetworkError = output.networkError;
  output.networkError = (type: string, message: string) => {
    messages.push(message);
    recordedNetworkError(type, message);
  };
  const lookup: ExtensionLookupPort = {
    getExtension(_name: string) {
      return failing === "getExtension"
        ? Promise.reject(error)
        : Promise.resolve(null);
    },
    // Search rejects in both cases: with "getExtension" failing, the direct
    // lookup throws first and search is never reached.
    searchExtensions() {
      return Promise.reject(error);
    },
  };
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: lookup,
    extensionInstaller: createMockInstaller(),
    output,
  });
  assertEquals(await resolver.resolve("@swamp/s3-datastore"), false);
  return { calls: output.calls, messages };
}

Deno.test("ExtensionAutoResolver - reports a registry timeout as a network error, not not-found", async () => {
  const message =
    "Request to https://swamp-club.com timed out. Is the server running?";
  const { calls, messages } = await resolveAgainstFailingLookup(
    new RegistryUnavailableError(message),
    "getExtension",
  );
  assertEquals(calls, [
    "searching:@swamp/s3-datastore",
    "networkError:@swamp/s3-datastore",
  ]);
  assertEquals(messages, [message]);
});

Deno.test("ExtensionAutoResolver - reports a registry 5xx during search as a network error", async () => {
  const message = "Extension API error (HTTP 503): upstream unavailable";
  const { calls, messages } = await resolveAgainstFailingLookup(
    new RegistryUnavailableError(message),
    "searchExtensions",
  );
  assertEquals(calls[1], "networkError:@swamp/s3-datastore");
  assertEquals(messages, [message]);
});

Deno.test("ExtensionAutoResolver - reports a registry rate limit as a network error", async () => {
  const message = "Rate limit exceeded. Retry in 30s.";
  const { calls, messages } = await resolveAgainstFailingLookup(
    new RegistryUnavailableError(message),
    "getExtension",
  );
  assertEquals(calls[1], "networkError:@swamp/s3-datastore");
  assertEquals(messages, [message]);
});

Deno.test("ExtensionAutoResolver - a lookup failure that is not an outage still reports not-found", async () => {
  const { calls } = await resolveAgainstFailingLookup(
    new UserError("Extension API error (HTTP 400): bad request"),
    "getExtension",
  );
  assertEquals(calls, [
    "searching:@swamp/s3-datastore",
    "notFound:@swamp/s3-datastore",
  ]);
});

Deno.test("ExtensionAutoResolver - re-entrancy guard prevents infinite loops", async () => {
  let resolveCount = 0;
  const lookup: ExtensionLookupPort = {
    getExtension(_name: string) {
      resolveCount++;
      return Promise.resolve(null);
    },
    searchExtensions() {
      return Promise.resolve({ extensions: [] });
    },
  };

  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: lookup,
    extensionInstaller: createMockInstaller(),
    output: createMockOutput(),
  });

  const result = await resolver.resolve("@swamp/aws/ec2/instance");
  assertEquals(result, false);
  resolveCount = 0;

  await resolver.resolve("@swamp/aws/ec2/instance");
  assertEquals(resolveCount > 0, true);
});

Deno.test("ExtensionAutoResolver - handles non-@ prefixed types", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup({
      "@swamp/echo": {
        description: "Echo model",
        latestVersion: "2026.03.16.1",
      },
    }),
    extensionInstaller: installer,
    output,
  });

  const result = await resolver.resolve("swamp/echo/v2");
  assertEquals(result, true);
  assertEquals(installer.installCalls, ["@swamp/echo"]);
});

Deno.test("ExtensionAutoResolver - refuses to install when extension is intact on disk", async () => {
  // an intact tree whose type failed to register means local edits caused it; a
  // silent reinstall would destroy work in progress, so surface
  // alreadyInstalledButFailed and skip install
  const output = createMockOutput();
  const installer = createMockInstaller(true, "2026.03.16.1", {
    state: "intact",
    path: "/fake/pulled-extensions/@swamp/aws",
    installedVersion: "2026.03.16.1",
    loadFailures: true,
  });
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup({
      "@swamp/aws": {
        description: "AWS models",
        latestVersion: "2026.03.16.1",
      },
    }),
    extensionInstaller: installer,
    output,
  });

  const result = await resolver.resolve("@swamp/aws/ec2/instance");
  assertEquals(result, false);
  assertEquals(installer.installCalls, []);
  assertEquals(installer.inspectCalls, ["@swamp/aws"]);
  const kinds = output.calls.map((c) => c.split(":")[0]);
  assertEquals(kinds.includes("installing"), false);
  assertEquals(kinds.includes("alreadyInstalledButFailed"), true);
  assertEquals(kinds.includes("alreadyInstalledTruncated"), false);
});

async function resolveAgainstIntact(
  inspection: InstallationInspection,
  latestVersion = "2026.09.24.1",
): Promise<{ result: boolean; calls: string[]; installCalls: string[] }> {
  const output = createMockOutput();
  const installer = createMockInstaller(true, latestVersion, inspection);
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["acme"],
    extensionLookup: createMockLookup(
      { "@acme/send": { description: "Send", latestVersion } },
      ["@acme/send"],
    ),
    extensionInstaller: installer,
    output,
  });
  const result = await resolver.resolve("@acme/send-webhook");
  return { result, calls: output.calls, installCalls: installer.installCalls };
}

Deno.test("ExtensionAutoResolver - reports an older intact install that lacks the type, with the newer version", async () => {
  // the installed version loaded cleanly but predates the type; do not blame
  // local edits or suggest --force
  const { result, calls, installCalls } = await resolveAgainstIntact({
    state: "intact",
    path: "/fake/pulled-extensions/@acme/send",
    installedVersion: "2026.09.19.2",
    loadFailures: false,
  });
  assertEquals(result, false);
  assertEquals(installCalls, []);
  assertEquals(
    calls.filter((c) => c.startsWith("installedWithoutType:")),
    [
      "installedWithoutType:@acme/send:@acme/send-webhook:2026.09.19.2:2026.09.24.1",
    ],
  );
  assertEquals(
    calls.some((c) => c.startsWith("alreadyInstalledButFailed:")),
    false,
  );
});

Deno.test("ExtensionAutoResolver - reports a latest intact install that lacks the type without a newer version", async () => {
  const { calls } = await resolveAgainstIntact({
    state: "intact",
    path: "/fake/pulled-extensions/@acme/send",
    installedVersion: "2026.09.24.1",
    loadFailures: false,
  });
  assertEquals(
    calls.filter((c) => c.startsWith("installedWithoutType:")),
    ["installedWithoutType:@acme/send:@acme/send-webhook:2026.09.24.1:-"],
  );
});

Deno.test("ExtensionAutoResolver - compares versions by CalVer, not as strings", async () => {
  // A string compare would rank .9 above .10 and suggest no upgrade.
  const { calls } = await resolveAgainstIntact(
    {
      state: "intact",
      path: "/fake/pulled-extensions/@acme/send",
      installedVersion: "2026.09.24.9",
      loadFailures: false,
    },
    "2026.09.24.10",
  );
  assertEquals(
    calls.filter((c) => c.startsWith("installedWithoutType:")),
    [
      "installedWithoutType:@acme/send:@acme/send-webhook:2026.09.24.9:2026.09.24.10",
    ],
  );
});

Deno.test("ExtensionAutoResolver - omits the newer version when the installed version is not CalVer", async () => {
  const { calls } = await resolveAgainstIntact({
    state: "intact",
    path: "/fake/pulled-extensions/@acme/send",
    installedVersion: "legacy",
    loadFailures: false,
  });
  assertEquals(
    calls.filter((c) => c.startsWith("installedWithoutType:")),
    ["installedWithoutType:@acme/send:@acme/send-webhook:legacy:-"],
  );
});

Deno.test("ExtensionAutoResolver - keeps the local-edits error when load failures are unknown", async () => {
  // without a catalog the adapter cannot tell, so fall back to the conservative
  // local-edits message rather than claim the install is clean
  const { calls, installCalls } = await resolveAgainstIntact({
    state: "intact",
    path: "/fake/pulled-extensions/@acme/send",
    installedVersion: "2026.09.19.2",
  });
  assertEquals(installCalls, []);
  assertEquals(
    calls.filter((c) => c.startsWith("alreadyInstalledButFailed:")),
    ["alreadyInstalledButFailed:@acme/send:/fake/pulled-extensions/@acme/send"],
  );
  assertEquals(calls.some((c) => c.startsWith("installedWithoutType:")), false);
});

Deno.test("ExtensionAutoResolver - surfaces truncated error when tree is incomplete", async () => {
  // a truncated tree whose type failed to register means lockfile files are
  // missing; surface alreadyInstalledTruncated naming them, not the generic
  // local-edits message, and do not reinstall
  const output = createMockOutput();
  const installer = createMockInstaller(true, "2026.03.16.1", {
    state: "truncated",
    path: "/fake/pulled-extensions/@swamp/aws",
    missing: [
      ".swamp/pulled-extensions/@swamp/aws/manifest.yaml",
      ".swamp/pulled-extensions/@swamp/aws/datastores/s3.ts",
    ],
  });
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup({
      "@swamp/aws": {
        description: "AWS models",
        latestVersion: "2026.03.16.1",
      },
    }),
    extensionInstaller: installer,
    output,
  });

  const result = await resolver.resolve("@swamp/aws/ec2/instance");
  assertEquals(result, false);
  assertEquals(installer.installCalls, []);
  assertEquals(installer.inspectCalls, ["@swamp/aws"]);
  const truncatedCalls = output.calls.filter((c) =>
    c.startsWith("alreadyInstalledTruncated:")
  );
  assertEquals(truncatedCalls.length, 1);
  // The event must carry the full missing list, not a truncated prefix.
  assertEquals(
    truncatedCalls[0],
    "alreadyInstalledTruncated:@swamp/aws:/fake/pulled-extensions/@swamp/aws:" +
      ".swamp/pulled-extensions/@swamp/aws/manifest.yaml," +
      ".swamp/pulled-extensions/@swamp/aws/datastores/s3.ts",
  );
  const kinds = output.calls.map((c) => c.split(":")[0]);
  assertEquals(kinds.includes("installing"), false);
  assertEquals(kinds.includes("alreadyInstalledButFailed"), false);
});

Deno.test("ExtensionAutoResolver - refuses to migrate legacy files automatically", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller(true, "2026.03.16.1", {
    state: "legacy",
    paths: [".claude/skills/legacy-extension"],
  });
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup({
      "@swamp/legacy-extension": {
        description: "Legacy extension",
        latestVersion: "2026.03.16.1",
      },
    }),
    extensionInstaller: installer,
    output,
  });

  const result = await resolver.resolve("@swamp/legacy-extension/model");

  assertEquals(result, false);
  assertEquals(installer.installCalls, []);
  assertEquals(output.calls, [
    "searching:@swamp/legacy-extension/model",
    "legacyInstallation:@swamp/legacy-extension:.claude/skills/legacy-extension",
  ]);
});

Deno.test("ExtensionAutoResolver - inspectInstallation is consulted before install on the happy path", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup({
      "@swamp/aws": {
        description: "AWS models",
        latestVersion: "2026.03.16.1",
      },
    }),
    extensionInstaller: installer,
    output,
  });

  await resolver.resolve("@swamp/aws/ec2/instance");
  assertEquals(installer.inspectCalls, ["@swamp/aws"]);
  assertEquals(installer.installCalls, ["@swamp/aws"]);
});

Deno.test("ExtensionAutoResolver - skips types without a collective", async () => {
  const output = createMockOutput();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(),
    extensionInstaller: createMockInstaller(),
    output,
  });

  const result = await resolver.resolve("singleword");
  assertEquals(result, false);
  assertEquals(output.calls.length, 0);
});

Deno.test("resolveModelType - returns existing definition without resolver", async () => {
  const testType = ModelType.create("@test-resolve/unit-test-model");
  if (!modelRegistry.has(testType)) {
    modelRegistry.register({
      type: testType,
      version: "2026.03.16.1",
      methods: {
        run: {
          description: "test",
          arguments: z.object({}),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      },
    });
  }

  const result = await resolveModelType(testType, null);
  assertEquals(result !== undefined, true);
  assertEquals(result?.type.normalized, "@test-resolve/unit-test-model");
});

Deno.test("resolveModelType - returns undefined for unknown type without resolver", async () => {
  const result = await resolveModelType("@unknown/nonexistent/type", null);
  assertEquals(result, undefined);
});

Deno.test("resolveModelType - finds internal type via @-prefixed lookup without auto-resolver", async () => {
  const testType = ModelType.create("test-internal/grant-repro");
  if (!modelRegistry.has(testType)) {
    modelRegistry.register({
      type: testType,
      version: "2026.08.16.1",
      methods: {
        create: {
          description: "test",
          arguments: z.object({}),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      },
    });
  }
  modelRegistry.markInternal("test-internal/grant-repro");

  const result = await resolveModelType("@test-internal/grant-repro", null);
  assertEquals(result !== undefined, true);
  assertEquals(result?.type.normalized, "test-internal/grant-repro");
});

Deno.test("resolveModelType - does not strip @ for non-internal types", async () => {
  const testType = ModelType.create("test-non-internal/widget");
  if (!modelRegistry.has(testType)) {
    modelRegistry.register({
      type: testType,
      version: "2026.08.16.1",
      methods: {
        run: {
          description: "test",
          arguments: z.object({}),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      },
    });
  }

  const result = await resolveModelType("@test-non-internal/widget", null);
  assertEquals(result, undefined);
});

Deno.test("resolveVaultType - returns true for existing vault type", async () => {
  if (!vaultTypeRegistry.has("test-resolve-vault")) {
    vaultTypeRegistry.register({
      type: "test-resolve-vault",
      name: "Test Vault",
      description: "For testing",
      isBuiltIn: true,
    });
  }

  const result = await resolveVaultType("test-resolve-vault", null);
  assertEquals(result, true);
});

Deno.test("resolveVaultType - returns false for unknown type without resolver", async () => {
  const result = await resolveVaultType("@unknown/vault", null);
  assertEquals(result, false);
});

Deno.test("resolveVaultType - skips non-@ types", async () => {
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(),
    extensionInstaller: createMockInstaller(),
    output: createMockOutput(),
  });

  const result = await resolveVaultType("plain-type", resolver);
  assertEquals(result, false);
});

Deno.test("resolveDatastoreType - returns true for existing datastore type", async () => {
  if (!datastoreTypeRegistry.has("test-resolve-datastore")) {
    datastoreTypeRegistry.register({
      type: "test-resolve-datastore",
      name: "Test Datastore",
      description: "For testing",
      isBuiltIn: true,
    });
  }

  const result = await resolveDatastoreType("test-resolve-datastore", null);
  assertEquals(result, true);
});

Deno.test("resolveDatastoreType - returns false for unknown type without resolver", async () => {
  const result = await resolveDatastoreType("@unknown/datastore", null);
  assertEquals(result, false);
});

Deno.test("resolveDatastoreType - skips non-@ types", async () => {
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(),
    extensionInstaller: createMockInstaller(),
    output: createMockOutput(),
  });

  const result = await resolveDatastoreType("plain-type", resolver);
  assertEquals(result, false);
});

Deno.test("ExtensionAutoResolver - buildCandidateNames preserves forward-slash separators", async () => {
  // the type string is a logical key, never a host path, so candidate names
  // must stay forward-slash separated; swapping in path.SEPARATOR would break
  // lookups on Windows
  const lookupCalls: string[] = [];
  const lookup: ExtensionLookupPort = {
    getExtension(name: string) {
      lookupCalls.push(name);
      return Promise.resolve(null);
    },
    searchExtensions() {
      return Promise.resolve({ extensions: [] });
    },
  };

  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["user"],
    extensionLookup: lookup,
    extensionInstaller: createMockInstaller(),
    output: createMockOutput(),
  });

  await resolver.resolve("@user/aws/ec2");

  assertEquals(
    lookupCalls.length > 0,
    true,
    `expected at least one candidate lookup; got: ${
      JSON.stringify(lookupCalls)
    }`,
  );
  for (const candidate of lookupCalls) {
    assertEquals(
      candidate.includes("\\"),
      false,
      `candidate must not contain backslash; got: ${candidate}`,
    );
    assertEquals(
      candidate.startsWith("@"),
      true,
      `candidate must remain @-prefixed; got: ${candidate}`,
    );
  }
  assertEquals(
    lookupCalls.includes("@user/aws/ec2"),
    true,
    `expected @user/aws/ec2 among candidates; got: ${
      JSON.stringify(lookupCalls)
    }`,
  );
  assertEquals(
    lookupCalls.includes("@user/aws"),
    true,
    `expected @user/aws among candidates; got: ${JSON.stringify(lookupCalls)}`,
  );
});

Deno.test("ExtensionAutoResolver - resolves 2-segment datastore type via direct lookup", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["keeb"],
    extensionLookup: createMockLookup({
      "@keeb/mongodb-datastore": {
        description: "MongoDB datastore",
        latestVersion: "2026.05.01.1",
      },
    }),
    extensionInstaller: installer,
    output,
  });

  const result = await resolver.resolve("@keeb/mongodb-datastore");
  assertEquals(result, true);
  assertEquals(installer.installCalls, ["@keeb/mongodb-datastore"]);
});

Deno.test("ExtensionAutoResolver - 2-segment type generates full type as only candidate", async () => {
  const lookupCalls: string[] = [];
  const lookup: ExtensionLookupPort = {
    getExtension(name: string) {
      lookupCalls.push(name);
      return Promise.resolve(null);
    },
    searchExtensions() {
      return Promise.resolve({ extensions: [] });
    },
  };

  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["keeb"],
    extensionLookup: lookup,
    extensionInstaller: createMockInstaller(),
    output: createMockOutput(),
  });

  await resolver.resolve("@keeb/mongodb-datastore");
  assertEquals(
    lookupCalls,
    ["@keeb/mongodb-datastore"],
    "2-segment type should produce exactly one direct-lookup candidate (the full type)",
  );
});

Deno.test("ExtensionAutoResolver - untrusted collective hint is emitted once per collective", async () => {
  const output = createMockOutput();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(),
    extensionInstaller: createMockInstaller(),
    output,
  });

  await resolver.resolve("@myorg/tools/widget");
  await resolver.resolve("@myorg/tools/gizmo");
  await resolver.resolve("@myorg/utils/helper");

  assertEquals(output.calls, [
    "collectiveNotTrusted:myorg:@myorg/tools/widget",
  ]);
});

Deno.test("ExtensionAutoResolver - untrusted collective with matching failed local source emits localSourceFailed", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller(
    true,
    "2026.03.16.1",
    { state: "missing" },
    ["myorg/tools"],
  );
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(),
    extensionInstaller: installer,
    output,
  });

  const result = await resolver.resolve("@myorg/tools/widget");
  assertEquals(result, false);
  assertEquals(output.calls, [
    "localSourceFailed:@myorg/tools/widget:extensions/models/myorg/tools.ts:broken myorg/tools",
  ]);
});

Deno.test("ExtensionAutoResolver - untrusted collective with non-matching failed local source emits collectiveNotTrusted", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller(
    true,
    "2026.03.16.1",
    { state: "missing" },
    ["other/unrelated"],
  );
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(),
    extensionInstaller: installer,
    output,
  });

  const result = await resolver.resolve("@myorg/tools/widget");
  assertEquals(result, false);
  assertEquals(output.calls, [
    "collectiveNotTrusted:myorg:@myorg/tools/widget",
  ]);
});

Deno.test("ExtensionAutoResolver - untrusted collective without any failed local sources emits collectiveNotTrusted", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller(
    true,
    "2026.03.16.1",
    { state: "missing" },
    [],
  );
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(),
    extensionInstaller: installer,
    output,
  });

  const result = await resolver.resolve("@myorg/tools/widget");
  assertEquals(result, false);
  assertEquals(output.calls, [
    "collectiveNotTrusted:myorg:@myorg/tools/widget",
  ]);
});

Deno.test("ExtensionAutoResolver - installing message reports the pinned version, not latest", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller(
    true,
    "2026.01.01.1",
    { state: "missing", lockedVersion: "2026.01.01.1" },
  );
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup({
      "@swamp/aws": { description: "AWS", latestVersion: "2026.09.09.9" },
    }),
    extensionInstaller: installer,
    output,
  });

  const result = await resolver.resolve("@swamp/aws/ec2/instance");
  assertEquals(result, true);
  assertEquals(output.calls[1], "installing:@swamp/aws@2026.01.01.1");
  assertEquals(output.calls[2], "installed:@swamp/aws@2026.01.01.1:3");
});

Deno.test("installAndLoad: emits noStableVersion when latestVersion is null", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["shrug"],
    extensionLookup: createMockLookup(
      { "@shrug/mercury": { description: "Mercury", latestVersion: null } },
      ["@shrug/mercury"],
    ),
    extensionInstaller: installer,
    output,
  });

  const result = await resolver.resolve("@shrug/mercury/bank/txn");
  assertEquals(result, false);
  assertStringIncludes(
    output.calls.join(","),
    "noStableVersion:@shrug/mercury",
  );
  assertEquals(installer.installCalls.length, 0);
});

Deno.test("updateAllowedCollectives: allows previously untrusted collective", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(),
    extensionInstaller: installer,
    output,
  });

  const result1 = await resolver.resolve("@acme/widgets/foo");
  assertEquals(result1, false);
  assertEquals(
    output.calls.filter((c) => c.startsWith("collectiveNotTrusted")).length,
    1,
  );

  resolver.updateAllowedCollectives(["swamp", "acme"]);

  const result2 = await resolver.resolve("@acme/widgets/foo");
  assertEquals(result2, false);
  assertEquals(output.calls.filter((c) => c.startsWith("notFound")).length, 1);
});

Deno.test("updateAllowedCollectives: clears warned-untrusted set", async () => {
  const output = createMockOutput();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(),
    extensionInstaller: createMockInstaller(),
    output,
  });

  await resolver.resolve("@acme/widgets/foo");
  assertEquals(
    output.calls.filter((c) => c.startsWith("collectiveNotTrusted")).length,
    1,
  );

  await resolver.resolve("@acme/widgets/bar");
  assertEquals(
    output.calls.filter((c) => c.startsWith("collectiveNotTrusted")).length,
    1,
    "second resolve should not re-warn for same collective",
  );

  resolver.updateAllowedCollectives(["swamp"]);

  await resolver.resolve("@acme/widgets/baz");
  assertEquals(
    output.calls.filter((c) => c.startsWith("collectiveNotTrusted")).length,
    2,
    "after updateAllowedCollectives, warn hint should fire again",
  );
});

const AWS_LOOKUP = {
  "@swamp/aws": {
    description: "AWS models",
    latestVersion: "2026.03.16.1",
  },
};

Deno.test("ExtensionAutoResolver - inspects, installs and hot-loads inside the install lock", async () => {
  const installer = createMockInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output: createMockOutput(),
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(installer.events, [
    "lock",
    "inspect",
    "install",
    "hotLoadModels",
    "unlock",
  ]);
});

Deno.test("ExtensionAutoResolver - loads an intact install that another process just installed", async () => {
  // a concurrent process installed the extension after this one loaded its
  // registries; load it instead of reporting the type missing
  const output = createMockOutput();
  const installer = createMockInstaller(
    true,
    "2026.03.16.1",
    {
      state: "intact",
      path: "/fake/pulled-extensions/@swamp/aws",
      installedVersion: "2026.03.16.1",
      loadFailures: false,
    },
    [],
    { providesType: true },
  );
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output,
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(installer.installCalls, []);
  assertEquals(installer.events, [
    "lock",
    "inspect",
    "hotLoadModels",
    "unlock",
  ]);
  assertEquals(output.calls, [
    "searching:@swamp/aws/ec2/instance",
    "installed:@swamp/aws@2026.03.16.1:3",
  ]);
});

Deno.test("ExtensionAutoResolver - returns false when the install lock times out", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller(
    true,
    "2026.03.16.1",
    { state: "missing" },
    [],
    { lockError: new LockTimeoutError(".extension-install.lock", null, 1) },
  );
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output,
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), false);
  assertEquals(installer.inspectCalls, []);
  assertEquals(installer.installCalls, []);
  assertEquals(output.calls, [
    "searching:@swamp/aws/ec2/instance",
    "installBusy:@swamp/aws/ec2/instance:@swamp/aws:unknown:?:1",
  ]);
});

Deno.test("ExtensionAutoResolver - a lock timeout inside the install is not reported as a busy install", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller(true, "2026.03.16.1", {
    state: "intact",
    path: "/repo/.swamp/pulled-extensions/@swamp/aws",
    installedVersion: "2026.03.16.1",
  });
  installer.hotLoadModels = () =>
    Promise.reject(new LockTimeoutError("datastore.lock", null, 5));
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output,
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), false);
  assertEquals(
    output.calls.some((call) => call.startsWith("installBusy")),
    false,
  );
});

Deno.test("ExtensionAutoResolver - names the process holding the install lock when it times out", async () => {
  const output = createMockOutput();
  const holder = {
    holder: "ci@runner-3",
    hostname: "runner-3",
    pid: 4242,
    acquiredAt: "2026-10-20T12:00:00.000Z",
    ttlMs: 30_000,
  };
  const installer = createMockInstaller(
    true,
    "2026.03.16.1",
    { state: "missing" },
    [],
    {
      lockError: new LockTimeoutError(
        ".extension-install.lock",
        holder,
        180_000,
      ),
    },
  );
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output,
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), false);
  assertEquals(output.calls, [
    "searching:@swamp/aws/ec2/instance",
    "installBusy:@swamp/aws/ec2/instance:@swamp/aws:ci@runner-3:4242:180000",
  ]);
});

Deno.test("ExtensionAutoResolver - installs once when two types from one extension resolve concurrently", async () => {
  // the per-type re-entrancy guard does not cover two types from one extension;
  // the install lock serializes them and the second loads what the first
  // installed
  let installed = false;
  let lockChain = Promise.resolve();
  const installCalls: string[] = [];
  const installer: ExtensionInstallerPort = {
    async withInstallLock<T>(fn: () => Promise<T>): Promise<T> {
      const previous = lockChain;
      let release = () => {};
      lockChain = new Promise((resolve) => release = resolve);
      await previous;
      try {
        return await fn();
      } finally {
        release();
      }
    },
    providesType: () => Promise.resolve(installed),
    inspectInstallation: () =>
      Promise.resolve(
        installed
          ? {
            state: "intact",
            path: "/fake/pulled-extensions/@swamp/aws",
            installedVersion: "2026.03.16.1",
            loadFailures: false,
          }
          : { state: "missing" },
      ),
    install: async (name: string) => {
      installCalls.push(name);
      await Promise.resolve();
      installed = true;
      return {
        kind: "installed" as const,
        version: "2026.03.16.1",
        localRecords: [],
      };
    },
    hotLoadModels: () => Promise.resolve(installed ? 1 : 0),
    hotLoadVaults: () => Promise.resolve(),
    hotLoadDatastores: () => Promise.resolve(),
    hotLoadWebhooks: () => Promise.resolve(),
    hotLoadAuditSinks: () => Promise.resolve(),
    hotLoadEventSources: () => Promise.resolve(),
    findFailedLocalSource: () => null,
  };
  const output = createMockOutput();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output,
  });

  const results = await Promise.all([
    resolver.resolve("@swamp/aws/ec2/instance"),
    resolver.resolve("@swamp/aws/s3/bucket"),
  ]);
  assertEquals(results, [true, true]);
  assertEquals(installCalls, ["@swamp/aws"]);
  assertEquals(
    output.calls.filter((c) => c.startsWith("installed:")).length,
    2,
  );
  assertEquals(
    output.calls.filter((c) => c.startsWith("installing:")).length,
    1,
  );
});

const ONE_PASSWORD_METADATA = {
  models: [],
  extensions: [],
  workflows: [],
  vaults: [{
    fileName: "onepassword.ts",
    type: "@swamp/1password",
    name: "1Password",
    description: "1Password vault provider.",
    hasConfigSchema: true,
    configFields: [{
      name: "op_vault",
      type: "string",
      description: "The 1Password vault to use",
      required: true,
    }],
  }],
  datastores: [],
  reports: [],
  webhooks: [],
  auditSinks: [],
  eventSources: [],
  skills: [],
};

function createDescribeLookup(
  options: {
    detail?: Record<string, { contentMetadata: typeof ONE_PASSWORD_METADATA }>;
    failWith?: Error;
    withDetail?: boolean;
  } = {},
): ExtensionLookupPort & { detailCalls: string[] } {
  const detailCalls: string[] = [];
  const base = createMockLookup({
    "@swamp/1password": { description: "1Password", latestVersion: "1.0.0" },
  });
  if (options.withDetail === false) return { ...base, detailCalls };
  return {
    ...base,
    detailCalls,
    getLatestVersionDetail(name: string) {
      detailCalls.push(name);
      if (options.failWith) return Promise.reject(options.failWith);
      return Promise.resolve(options.detail?.[name] ?? null);
    },
  };
}

function createDescribeResolver(
  lookup: ExtensionLookupPort,
  allowedCollectives = ["swamp"],
) {
  const installer = createMockInstaller();
  const output = createMockOutput();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives,
    extensionLookup: lookup,
    extensionInstaller: installer,
    output,
  });
  return { resolver, installer, output };
}

Deno.test("ExtensionAutoResolver.describeTypeInRegistry - returns the published metadata without installing", async () => {
  const lookup = createDescribeLookup({
    detail: { "@swamp/1password": { contentMetadata: ONE_PASSWORD_METADATA } },
  });
  const { resolver, installer, output } = createDescribeResolver(lookup);

  const metadata = await resolver.describeTypeInRegistry("@swamp/1password");

  assertEquals(metadata?.vaults[0].configFields[0].name, "op_vault");
  assertEquals(lookup.detailCalls, ["@swamp/1password"]);
  assertEquals(installer.installCalls, []);
  assertEquals(output.calls, []);
});

Deno.test("ExtensionAutoResolver.describeTypeInRegistry - null for an untrusted collective, without a lookup", async () => {
  const lookup = createDescribeLookup({
    detail: { "@swamp/1password": { contentMetadata: ONE_PASSWORD_METADATA } },
  });
  const { resolver, output } = createDescribeResolver(lookup, ["other"]);

  assertEquals(await resolver.describeTypeInRegistry("@swamp/1password"), null);
  assertEquals(lookup.detailCalls, []);
  assertEquals(output.calls, []);
});

Deno.test("ExtensionAutoResolver.describeTypeInRegistry - null when no extension provides the type", async () => {
  const lookup = createDescribeLookup();
  const { resolver } = createDescribeResolver(lookup);

  assertEquals(await resolver.describeTypeInRegistry("@swamp/nothing"), null);
  assertEquals(lookup.detailCalls, []);
});

Deno.test("ExtensionAutoResolver.describeTypeInRegistry - null when the lookup cannot fetch version detail", async () => {
  const { resolver } = createDescribeResolver(
    createDescribeLookup({ withDetail: false }),
  );

  assertEquals(await resolver.describeTypeInRegistry("@swamp/1password"), null);
});

Deno.test("ExtensionAutoResolver.describeTypeInRegistry - null when the registry request fails", async () => {
  const lookup = createDescribeLookup({ failWith: new Error("boom") });
  const { resolver, output } = createDescribeResolver(lookup);

  assertEquals(await resolver.describeTypeInRegistry("@swamp/1password"), null);
  assertEquals(lookup.detailCalls, ["@swamp/1password"]);
  assertEquals(output.calls, []);
});

Deno.test("ExtensionAutoResolver.describeTypeInRegistry - null when the version has no metadata", async () => {
  const lookup = createDescribeLookup({ detail: {} });
  const { resolver } = createDescribeResolver(lookup);

  assertEquals(await resolver.describeTypeInRegistry("@swamp/1password"), null);
});

type ProvidedKind = "models" | "vaults" | "datastores" | "webhooks";

function metadataProviding(
  kind: ProvidedKind,
  ...types: string[]
): ExtensionContentMetadata {
  const metadata: ExtensionContentMetadata = {
    models: [],
    extensions: [],
    workflows: [],
    vaults: [],
    datastores: [],
    reports: [],
    webhooks: [],
    auditSinks: [],
    eventSources: [],
    skills: [],
  };
  for (const type of types) {
    const common = { fileName: "x.ts", type, name: type, description: "" };
    if (kind === "models") {
      metadata.models.push({
        fileName: "x.ts",
        type,
        version: "1",
        globalArguments: [],
        methods: [],
        resources: [],
        files: [],
      });
    } else if (kind === "webhooks") {
      metadata.webhooks.push(common);
    } else {
      metadata[kind].push({
        ...common,
        hasConfigSchema: false,
        configFields: [],
      });
    }
  }
  return metadata;
}

function createSearchLookup(
  hits: string[],
  detail: Record<string, ExtensionContentMetadata | null>,
  options: { detailError?: Error } = {},
): ExtensionLookupPort & {
  detailCalls: string[];
  searchParams: { perPage?: number }[];
} {
  const detailCalls: string[] = [];
  const searchParams: { perPage?: number }[] = [];
  return {
    detailCalls,
    searchParams,
    getExtension(name: string) {
      if (!hits.includes(name)) return Promise.resolve(null);
      return Promise.resolve({
        name,
        description: name,
        latestVersion: "2026.03.16.1",
      });
    },
    searchExtensions(params) {
      searchParams.push({ perPage: params.perPage });
      return Promise.resolve({ extensions: hits.map((name) => ({ name })) });
    },
    getLatestVersionDetail(name: string) {
      detailCalls.push(name);
      if (options.detailError) return Promise.reject(options.detailError);
      if (!(name in detail)) return Promise.resolve(null);
      return Promise.resolve({ contentMetadata: detail[name] });
    },
  };
}

function createSearchResolver(lookup: ExtensionLookupPort) {
  const installer = createMockInstaller();
  const output = createMockOutput();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: lookup,
    extensionInstaller: installer,
    output,
  });
  return { resolver, installer, output };
}

Deno.test("ExtensionAutoResolver - skips a search hit that does not provide the type", async () => {
  const lookup = createSearchLookup(
    ["@swamp/gcp/realtimebidding", "@swamp/aws/ec2"],
    {
      "@swamp/gcp/realtimebidding": metadataProviding(
        "models",
        "@swamp/gcp/realtimebidding/bidders",
      ),
      "@swamp/aws/ec2": metadataProviding("models", "@swamp/ec2-instance"),
    },
  );
  const { resolver, installer } = createSearchResolver(lookup);

  assertEquals(await resolver.resolve("@swamp/ec2-instance"), true);
  assertEquals(installer.installCalls, ["@swamp/aws/ec2"]);
  assertEquals(lookup.detailCalls, [
    "@swamp/gcp/realtimebidding",
    "@swamp/aws/ec2",
  ]);
  assertEquals(lookup.searchParams, [{ perPage: 5 }]);
});

Deno.test("ExtensionAutoResolver - reports notFound and installs nothing when no search hit provides the type", async () => {
  const lookup = createSearchLookup(["@swamp/gcp/realtimebidding"], {
    "@swamp/gcp/realtimebidding": metadataProviding(
      "models",
      "@swamp/gcp/realtimebidding/bidders",
    ),
  });
  const { resolver, installer, output } = createSearchResolver(lookup);

  assertEquals(await resolver.resolve("@swamp/definitely-not-real"), false);
  assertEquals(installer.installCalls, []);
  assertEquals(installer.inspectCalls, []);
  assertEquals(output.calls, [
    "searching:@swamp/definitely-not-real",
    "notFound:@swamp/definitely-not-real",
  ]);
});

for (const kind of ["vaults", "datastores", "webhooks"] as const) {
  Deno.test(`ExtensionAutoResolver - a search hit providing the type among its ${kind} is installed`, async () => {
    const lookup = createSearchLookup(["@swamp/provider"], {
      "@swamp/provider": metadataProviding(kind, "@swamp/the-type"),
    });
    const { resolver, installer } = createSearchResolver(lookup);

    assertEquals(await resolver.resolve("@swamp/the-type"), true);
    assertEquals(installer.installCalls, ["@swamp/provider"]);
  });
}

Deno.test("ExtensionAutoResolver - matches a search hit's published type ignoring case", async () => {
  const lookup = createSearchLookup(["@swamp/provider"], {
    "@swamp/provider": metadataProviding("models", "@swamp/My-Type"),
  });
  const { resolver, installer } = createSearchResolver(lookup);

  assertEquals(await resolver.resolve("@swamp/my-type"), true);
  assertEquals(installer.installCalls, ["@swamp/provider"]);
});

Deno.test("ExtensionAutoResolver - matches a search hit's published type in normalized form", async () => {
  const lookup = createSearchLookup(["@swamp/provider"], {
    "@swamp/provider": metadataProviding(
      "models",
      "   ",
      "@swamp/Azure.Firewall",
    ),
  });
  const { resolver, installer } = createSearchResolver(lookup);

  assertEquals(await resolver.resolve("@swamp/azure/firewall"), true);
  assertEquals(installer.installCalls, ["@swamp/provider"]);
});

Deno.test("ExtensionAutoResolver - skips a search hit without published detail or metadata", async () => {
  const lookup = createSearchLookup(
    ["@swamp/no-detail", "@swamp/no-metadata", "@swamp/provider"],
    {
      "@swamp/no-metadata": null,
      "@swamp/provider": metadataProviding("models", "@swamp/the-type"),
    },
  );
  const { resolver, installer } = createSearchResolver(lookup);

  assertEquals(await resolver.resolve("@swamp/the-type"), true);
  assertEquals(installer.installCalls, ["@swamp/provider"]);
});

Deno.test("ExtensionAutoResolver - a registry outage while checking search hits is a network error", async () => {
  const lookup = createSearchLookup(["@swamp/provider"], {}, {
    detailError: new RegistryUnavailableError("upstream unavailable"),
  });
  const { resolver, installer, output } = createSearchResolver(lookup);

  assertEquals(await resolver.resolve("@swamp/the-type"), false);
  assertEquals(installer.installCalls, []);
  assertEquals(output.calls, [
    "searching:@swamp/the-type",
    "networkError:@swamp/the-type",
  ]);
});

Deno.test("ExtensionAutoResolver - a direct candidate is installed without fetching its metadata", async () => {
  const lookup = createSearchLookup(["@swamp/aws"], {});
  const { resolver, installer } = createSearchResolver(lookup);

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(installer.installCalls, ["@swamp/aws"]);
  assertEquals(lookup.detailCalls, []);
  assertEquals(lookup.searchParams, []);
});

Deno.test("ExtensionAutoResolver - reports a fresh install that does not provide the type", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller(
    true,
    "2026.03.16.1",
    { state: "missing" },
    [],
    { providesType: false },
  );
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup({
      "@swamp/aws": { description: "AWS", latestVersion: "2026.03.16.1" },
    }),
    extensionInstaller: installer,
    output,
  });

  assertEquals(await resolver.resolve("@swamp/aws/ecc2"), false);
  assertEquals(installer.installCalls, ["@swamp/aws"]);
  assertEquals(output.calls, [
    "searching:@swamp/aws/ecc2",
    "installing:@swamp/aws@2026.03.16.1",
    "installedWithoutType:@swamp/aws:@swamp/aws/ecc2:2026.03.16.1:-",
  ]);
});

Deno.test("ExtensionAutoResolver.describeTypeInRegistry - describes a search-found type from the hit that provides it", async () => {
  const provider = metadataProviding("vaults", "@swamp/the-vault");
  const lookup = createSearchLookup(["@swamp/unrelated", "@swamp/provider"], {
    "@swamp/unrelated": metadataProviding("models", "@swamp/other"),
    "@swamp/provider": provider,
  });
  const { resolver, installer } = createSearchResolver(lookup);

  assertEquals(
    await resolver.describeTypeInRegistry("@swamp/the-vault"),
    provider,
  );
  assertEquals(installer.installCalls, []);
});

function createGatedInstaller(): ReturnType<typeof createMockInstaller> & {
  release: () => void;
  installStarted: Promise<void>;
} {
  const installer = createMockInstaller();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const install = installer.install;
  installer.install = async (name: string, info: ExtensionLookupInfo) => {
    started.resolve();
    await gate.promise;
    return await install(name, info);
  };
  return Object.assign(installer, {
    release: () => gate.resolve(),
    installStarted: started.promise,
  });
}

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

Deno.test("ExtensionAutoResolver - a concurrent caller for the same type waits for the running resolution", async () => {
  const output = createMockOutput();
  const installer = createGatedInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output,
  });

  const first = resolver.resolve("@swamp/aws/ec2/instance");
  await installer.installStarted;
  const second = resolver.resolve("@swamp/aws/ec2/instance");
  installer.release();

  assertEquals(await Promise.all([first, second]), [true, true]);
  assertEquals(installer.installCalls, ["@swamp/aws"]);
  assertEquals(output.calls, [
    "searching:@swamp/aws/ec2/instance",
    "installing:@swamp/aws@2026.03.16.1",
    "installed:@swamp/aws@2026.03.16.1:3",
  ]);
});

Deno.test("ExtensionAutoResolver - the @-prefixed and bare spellings of a type share one resolution", async () => {
  const installer = createGatedInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output: createMockOutput(),
  });

  const first = resolver.resolve("@swamp/aws/ec2/instance");
  await installer.installStarted;
  const second = resolver.resolve("swamp/aws/ec2/instance");
  installer.release();

  assertEquals(await Promise.all([first, second]), [true, true]);
  assertEquals(installer.installCalls, ["@swamp/aws"]);
});

Deno.test("ExtensionAutoResolver - a failed resolution fails its waiting callers and is not remembered", async () => {
  const installer = createGatedInstaller();
  let installSucceeds = false;
  const install = installer.install;
  installer.install = async (name: string, info: ExtensionLookupInfo) => {
    const result = await install(name, info);
    return installSucceeds ? result : { kind: "none" as const };
  };
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output: createMockOutput(),
  });

  const first = resolver.resolve("@swamp/aws/ec2/instance");
  await installer.installStarted;
  const second = resolver.resolve("@swamp/aws/ec2/instance");
  installer.release();
  assertEquals(await Promise.all([first, second]), [false, false]);
  assertEquals(installer.installCalls.length, 1);

  installSucceeds = true;
  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(installer.installCalls.length, 2);
});

Deno.test("ExtensionAutoResolver - a recursive call for the type being resolved is refused at once", async () => {
  const installer = createMockInstaller();
  let nested: boolean | undefined;
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output: createMockOutput(),
  });
  const install = installer.install;
  installer.install = async (name: string, info: ExtensionLookupInfo) => {
    nested = await resolver.resolve("@swamp/aws/ec2/instance");
    return await install(name, info);
  };

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(nested, false);
  assertEquals(installer.installCalls, ["@swamp/aws"]);
});

Deno.test("ExtensionAutoResolver - a call from inside a resolution does not wait for another chain's resolution", async () => {
  // Chain B holds the install lock and, inside it, asks for the type chain A
  // is resolving; A waits for that lock. Waiting for A would never end.
  let lockChain = Promise.resolve();
  const lockTaken = Promise.withResolvers<void>();
  const installer = createMockInstaller(
    true,
    "2026.03.16.1",
    {
      state: "missing",
    },
    [],
    { providesType: true },
  );
  installer.withInstallLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const previous = lockChain;
    let release = () => {};
    lockChain = new Promise((resolve) => release = resolve);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  };
  const lookup = createMockLookup({
    ...AWS_LOOKUP,
    "@swamp/gcp": { description: "GCP models", latestVersion: "2026.03.16.1" },
  });
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: lookup,
    extensionInstaller: installer,
    output: createMockOutput(),
  });
  let nested: Promise<boolean> | undefined;
  const aStarted = Promise.withResolvers<void>();
  const install = installer.install;
  installer.install = async (name: string, info: ExtensionLookupInfo) => {
    if (name === "@swamp/gcp") {
      lockTaken.resolve();
      await aStarted.promise;
      nested = resolver.resolve("@swamp/aws/ec2/instance");
      await drainMicrotasks();
    }
    return await install(name, info);
  };

  const b = resolver.resolve("@swamp/gcp/compute/instance");
  await lockTaken.promise;
  const a = resolver.resolve("@swamp/aws/ec2/instance");
  await drainMicrotasks();
  aStarted.resolve();

  assertEquals(await b, true);
  assertEquals(await nested, false);
  assertEquals(await a, true);
});

Deno.test("ExtensionAutoResolver - reports the extension's registered behavior count, not only what its hot-load loaded", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller(
    true,
    "2026.03.16.1",
    {
      state: "intact",
      path: "/fake/pulled-extensions/@swamp/aws",
      installedVersion: "2026.03.16.1",
      loadFailures: false,
    },
    [],
    { providesType: true },
  );
  installer.hotLoadModels = () => Promise.resolve(0);
  installer.registeredModelCount = (name) => name === "@swamp/aws" ? 10 : 0;
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output,
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(output.calls.at(-1), "installed:@swamp/aws@2026.03.16.1:10");
});

Deno.test("ExtensionAutoResolver - a fresh install reports the extension's registered behavior count", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller();
  installer.hotLoadModels = () => Promise.resolve(0);
  installer.registeredModelCount = () => 10;
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output,
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(output.calls.at(-1), "installed:@swamp/aws@2026.03.16.1:10");
});

Deno.test("ExtensionAutoResolver - runs the install through the install scheduler, inside the install lock", async () => {
  const installer = createMockInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output: createMockOutput(),
  });
  resolver.setInstallScheduler(async <T>(fn: () => Promise<T>) => {
    installer.events.push("turn");
    try {
      return await fn();
    } finally {
      installer.events.push("end turn");
    }
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(installer.events, [
    "lock",
    "turn",
    "inspect",
    "install",
    "hotLoadModels",
    "end turn",
    "unlock",
  ]);
});

Deno.test("ExtensionAutoResolver - never reports fewer behaviors than its own hot-load registered", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller();
  installer.registeredModelCount = () => 0;
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output,
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(output.calls.at(-1), "installed:@swamp/aws@2026.03.16.1:3");
});

function countingLookup(
  records: Record<string, ExtensionLookupInfo>,
  searchHits: string[] = [],
): ExtensionLookupPort & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    getExtension(name: string) {
      calls.push(name);
      return Promise.resolve(records[name] ?? null);
    },
    searchExtensions() {
      return Promise.resolve({
        extensions: searchHits.map((name) => ({ name })),
      });
    },
  };
}

function recordingInstaller(): ExtensionInstallerPort & {
  installCalls: string[];
  received: ExtensionLookupInfo[];
} {
  const installer = createMockInstaller();
  const received: ExtensionLookupInfo[] = [];
  const install = installer.install;
  installer.install = (name: string, info: ExtensionLookupInfo) => {
    received.push(info);
    return install(name, info);
  };
  return Object.assign(installer, { received });
}

Deno.test("ExtensionAutoResolver - a direct hit looks the extension up once and hands the record to the install", async () => {
  const record: ExtensionLookupInfo = {
    name: "@swamp/aws",
    description: "AWS models",
    latestVersion: "2026.03.16.1",
    latestRc: "2026.04.01.1",
  };
  const lookup = countingLookup({ "@swamp/aws": record });
  const installer = recordingInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: lookup,
    extensionInstaller: installer,
    output: createMockOutput(),
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(lookup.calls.filter((n) => n === "@swamp/aws"), ["@swamp/aws"]);
  assertEquals(installer.received, [record]);
});

Deno.test("ExtensionAutoResolver - a search hit is looked up once before the install", async () => {
  const record: ExtensionLookupInfo = {
    name: "@swamp/aws-toolkit",
    description: "AWS toolkit",
    latestVersion: "2026.03.16.1",
  };
  const lookup = countingLookup({ "@swamp/aws-toolkit": record }, [
    "@swamp/aws-toolkit",
  ]);
  const installer = recordingInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: lookup,
    extensionInstaller: installer,
    output: createMockOutput(),
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(
    lookup.calls.filter((n) => n === "@swamp/aws-toolkit"),
    ["@swamp/aws-toolkit"],
  );
  assertEquals(installer.received, [record]);
});

Deno.test("ExtensionAutoResolver - registry lookup and hot-load run in their own spans", async () => {
  await withCapturedSpans(async (spans) => {
    const resolver = new ExtensionAutoResolver({
      allowedCollectives: ["swamp"],
      extensionLookup: createMockLookup(AWS_LOOKUP),
      extensionInstaller: createMockInstaller(),
      output: createMockOutput(),
    });
    assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
    const lookupSpan = findSpan(spans, "swamp.extension.registry_lookup");
    assertEquals(
      lookupSpan.attributes["swamp.extension.type"],
      "@swamp/aws/ec2/instance",
    );
    findSpan(spans, "swamp.extension.hot_load");
  });
});

Deno.test("ExtensionAutoResolver.resolve: reports each entry an install recorded only in this checkout", async () => {
  const output = createMockOutput();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: createMockInstaller(
      true,
      "2026.03.16.1",
      {
        state: "missing",
      },
      [],
      {
        localRecords: [
          {
            name: "@swamp/aws",
            version: "2026.03.16.1",
            reason: "repo_trusted",
            shareable: true,
          },
          {
            name: "@swamp/aws-lib",
            version: "2026.03.01.1",
            reason: "dependency",
            shareable: true,
          },
        ],
      },
    ),
    output,
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(
    output.calls.filter((c) => c.startsWith("recordedLocally:")),
    [
      "recordedLocally:@swamp/aws@2026.03.16.1:repo_trusted:true",
      "recordedLocally:@swamp/aws-lib@2026.03.01.1:dependency:true",
    ],
  );
});

Deno.test("ExtensionAutoResolver.resolve: files already on disk report unrecorded and do not resolve", async () => {
  const output = createMockOutput();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: createMockInstaller(
      true,
      "2026.03.16.1",
      {
        state: "missing",
      },
      [],
      {
        conflict: {
          version: "2026.03.16.1",
          paths: [".swamp/pulled-extensions/@swamp/aws/models/ec2.ts"],
          shares: false,
        },
      },
    ),
    output,
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), false);
  assertEquals(
    output.calls.filter((c) => c.startsWith("unrecorded:")),
    [
      "unrecorded:@swamp/aws@2026.03.16.1:.swamp/pulled-extensions/@swamp/aws/models/ec2.ts:false",
    ],
  );
  assertEquals(
    output.calls.some((c) => c.startsWith("installed:")),
    false,
  );
});

Deno.test("ExtensionAutoResolver.resolve: an install that records nothing locally reports no local record", async () => {
  const output = createMockOutput();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: createMockInstaller(),
    output,
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(
    output.calls.some((c) => c.startsWith("recordedLocally:")),
    false,
  );
});

Deno.test("ExtensionAutoResolver.setAfterInstall: runs the hook after a successful install, outside the lock and the scheduler", async () => {
  const installer = createMockInstaller();
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output: createMockOutput(),
  });
  resolver.setInstallScheduler(async <T>(fn: () => Promise<T>) => {
    installer.events.push("turn");
    try {
      return await fn();
    } finally {
      installer.events.push("end turn");
    }
  });
  resolver.setAfterInstall(() => {
    installer.events.push("after install");
    return Promise.resolve();
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
  assertEquals(installer.events.slice(-3), [
    "end turn",
    "unlock",
    "after install",
  ]);
});

Deno.test("ExtensionAutoResolver.setAfterInstall: a failed install never runs the hook", async () => {
  const installer = createMockInstaller(false);
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: installer,
    output: createMockOutput(),
  });
  let hookRuns = 0;
  resolver.setAfterInstall(() => {
    hookRuns++;
    return Promise.resolve();
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), false);
  assertEquals(hookRuns, 0);
});

Deno.test("ExtensionAutoResolver.setAfterInstall: a hook that throws leaves the type resolved", async () => {
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: createMockLookup(AWS_LOOKUP),
    extensionInstaller: createMockInstaller(),
    output: createMockOutput(),
  });
  resolver.setAfterInstall(() => Promise.reject(new Error("rescan failed")));

  assertEquals(await resolver.resolve("@swamp/aws/ec2/instance"), true);
});

Deno.test("ExtensionAutoResolver - a failed local source of a trusted collective is reported and nothing is looked up or installed (swamp-club#6316)", async () => {
  const output = createMockOutput();
  const installer = createMockInstaller(true, "2026.03.16.1", undefined, [
    "@swamp/aws/ec2",
  ]);
  const asked: unknown[] = [];
  const find = installer.findFailedLocalSource;
  installer.findFailedLocalSource = (type, options) => {
    asked.push(options);
    return find(type, options);
  };
  const resolver = new ExtensionAutoResolver({
    allowedCollectives: ["swamp"],
    extensionLookup: {
      getExtension: () => Promise.reject(new Error("must not be asked")),
      searchExtensions: () => Promise.reject(new Error("must not be asked")),
    },
    extensionInstaller: installer,
    output,
  });

  assertEquals(await resolver.resolve("@swamp/aws/ec2"), false);
  assertEquals(output.calls, [
    "localSourceFailed:@swamp/aws/ec2:extensions/models/@swamp/aws/ec2.ts:broken @swamp/aws/ec2",
  ]);
  assertEquals(installer.installCalls, []);
  assertEquals(asked, [{ definesType: true }]);
});

for (const state of ["missing", "intact"] as const) {
  Deno.test(`resolveModelType: a type that fails to load after the hot load rejects with that error (${state}, swamp-club#6316)`, async () => {
    const type = `@swamp/load-error-${crypto.randomUUID()}`;
    const output = createMockOutput();
    const installer = createMockInstaller(
      true,
      "2026.03.16.1",
      state === "missing" ? { state } : { state, path: "/ext" },
    );
    installer.providesType = () =>
      Promise.reject(new TypeError("broken bundle"));
    const resolver = new ExtensionAutoResolver({
      allowedCollectives: ["swamp"],
      extensionLookup: createMockLookup({
        [type]: { description: "", latestVersion: "2026.03.16.1" },
      }),
      extensionInstaller: installer,
      output,
    });

    await assertRejects(
      () => resolveModelType(type, resolver),
      TypeError,
      "broken bundle",
    );
    assertEquals(
      output.calls.filter((c) => /^(notFound|networkError|installed:)/.test(c)),
      [],
    );
  });
}
