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
import { join } from "@std/path";
import { parseExtensionManifest } from "../src/domain/extensions/extension_manifest.ts";
import { extractTarGz } from "../src/infrastructure/archive/tar_archive.ts";
import { ExtensionApiClient } from "../src/infrastructure/http/extension_api_client.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  extensionPush,
  extensionPushPrepare,
  type ExtensionPushPrepareDeps,
  type ExtensionPushPrepareInput,
} from "../src/libswamp/extensions/push.ts";
import { kindDirectorySourcePlan } from "../src/libswamp/extensions/push_test_helpers.ts";
import { emptyArchiveIndex } from "../src/libswamp/extensions/extension_tree_index_test_helpers.ts";

const MINIMUM = "20261211.120000.0";

// a lifecycle using limit and requires, whose fields push never reads
const LIFECYCLE_MODEL =
  `export const model = { type: "@public-collective/limited", ` +
  `version: "2026.12.17.1", methods: { go: { description: "Go", arguments: ` +
  `{ _def: {}, parse: () => ({}), safeParse: () => ({ success: true, ` +
  `data: {} }) }, execute: () => Promise.resolve({}) } }, lifecycle: { ` +
  `states: ["a", "b", "c"], transitions: { go: { from: ["a"], to: "b", ` +
  `limit: { times: 3, then: "c" }, requires: { when: "\${{ true }}" } }, ` +
  `back: { from: ["b", "c"], to: "a" } } } };\n`;

for (
  const [declared, bundle] of [
    [MINIMUM, "export const model = {};\n"],
    [undefined, "export const model = {};\n"],
    [MINIMUM, LIFECYCLE_MODEL],
    [undefined, LIFECYCLE_MODEL],
  ] as const
) {
  const lifecycle = bundle === LIFECYCLE_MODEL
    ? ", for a lifecycle using limit and requires,"
    : "";
  const what = declared
    ? `a declared minSwampVersion travels as written${lifecycle} in the archive manifest and the push metadata`
    : `without minSwampVersion${lifecycle} the archive manifest and the push metadata carry none`;
  Deno.test(`extension push: ${what}`, async () => {
    const root = await Deno.makeTempDir();
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/upload") {
        await req.arrayBuffer();
        return new Response(null, { status: 200 });
      }
      const body = await req.json() as Record<string, unknown>;
      requests.push({ path: url.pathname, body });
      if (url.pathname === "/api/v1/extensions/push") {
        return Response.json({
          uploadUrl: new URL("/upload", url).href,
          s3Key: "test-key",
          extensionId: "test-extension",
        });
      }
      if (url.pathname === "/api/v1/extensions/confirm") {
        return Response.json({
          name: body.name,
          version: body.version,
          extensionId: "test-extension",
          visibility: "public",
        }, { status: 201 });
      }
      return new Response(null, { status: 404 });
    });
    try {
      const source = join(root, "model.ts");
      await Deno.writeTextFile(source, "export const model = {};\n");
      const manifest = parseExtensionManifest(JSON.stringify({
        manifestVersion: 1,
        name: "@public-collective/internal",
        version: "2026.12.11.1",
        repository: "https://example.com/repo",
        models: ["model.ts"],
        ...(declared ? { minSwampVersion: declared } : {}),
      }));
      const base: Omit<ExtensionPushPrepareInput, "sourcePlan"> = {
        manifest,
        bareImports: [],
        graphDependencies: { packageVersions: {}, unaudited: [] },
        repoDir: root,
        manifestDir: root,
        modelsDir: root,
        allModelFiles: [source],
        modelEntryPoints: [source],
        vaultsDir: root,
        allVaultFiles: [],
        vaultEntryPoints: [],
        datastoresDir: root,
        allDatastoreFiles: [],
        datastoreEntryPoints: [],
        reportsDir: root,
        allReportFiles: [],
        reportEntryPoints: [],
        webhooksDir: root,
        auditSinksDir: root,
        eventSourcesDir: root,
        appsDir: root,
        allWebhookFiles: [],
        allAuditSinkFiles: [],
        allEventSourceFiles: [],
        webhookEntryPoints: [],
        auditSinkEntryPoints: [],
        eventSourceEntryPoints: [],
        workflowFiles: [],
        skillDirs: [],
        allSkillFiles: [],
        includeFilePaths: [],
        additionalFilePaths: [],
        binaryFilePaths: [],
        dryRun: true,
        registryChecks: "skip",
      };
      const input: ExtensionPushPrepareInput = {
        ...base,
        sourcePlan: kindDirectorySourcePlan(base),
      };
      const prepareDeps: ExtensionPushPrepareDeps = {
        loadCredentials: () => Promise.resolve(null),
        fetchCollectives: () =>
          Promise.resolve({
            collectives: ["public-collective"],
            entitlements: undefined,
          }),
        extractContentMetadata: () =>
          Promise.resolve({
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
          }),
        analyzeExtensionSafety: () =>
          Promise.resolve({ errors: [], warnings: [] }),
        checkExtensionQuality: () =>
          Promise.resolve({ passed: true, issues: [] }),
        extractDependencySpecifiers: () => Promise.resolve([]),
        checkDependencyTrust: () =>
          Promise.resolve({
            errors: [],
            warnings: [],
            audited: [],
            passed: true,
          }),
        checkReviewRules: () =>
          Promise.resolve({ errors: [], warnings: [], passed: true }),
        indexArchive: emptyArchiveIndex,
        bundleEntryPoint: () => Promise.resolve(bundle),
        ensureDenoPath: () => Promise.resolve("unused-deno"),
        getDenoEnv: () => ({}),
        findPublishedVersion: () => Promise.resolve(null),
        getLatestVersionDetail: () => Promise.resolve(null),
      };
      const ctx = createLibSwampContext();
      const prepared = await extensionPushPrepare(ctx, prepareDeps, input);
      const extracted = join(root, "extracted");
      await extractTarGz(
        new Blob([new Uint8Array(prepared.archiveBytes)]).stream(),
        extracted,
      );
      const archived = parseExtensionManifest(
        await Deno.readTextFile(join(extracted, "extension", "manifest.yaml")),
      );
      assertEquals(archived.minSwampVersion, declared);

      const serverUrl = `http://localhost:${server.addr.port}`;
      const client = new ExtensionApiClient(serverUrl);
      for await (
        const _event of extensionPush(ctx, {
          loadCredentials: () =>
            Promise.resolve({ serverUrl, apiKey: "test-key" }),
          initiatePush: (_server, metadata, key) =>
            client.initiatePush(metadata, key),
          uploadArchive: (url, archive) => client.uploadArchive(url, archive),
          confirmPush: (_server, metadata, key) =>
            client.confirmPush(metadata, key),
          getExtensionVisibility: () => {
            throw new Error("Confirmation is authoritative");
          },
        }, prepared)
      ) {
        // drained so the push runs to completion
      }
      assertEquals(requests.map((request) => request.path), [
        "/api/v1/extensions/push",
        "/api/v1/extensions/confirm",
      ]);
      for (const request of requests) {
        assertEquals(request.body.minSwampVersion, declared);
        assertEquals("minSwampVersion" in request.body, declared !== undefined);
      }
    } finally {
      await server.shutdown();
      if (Deno.build.os === "windows") {
        await Deno.remove(root, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(root, { recursive: true });
      }
    }
  });
}
