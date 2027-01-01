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

import { assert, assertEquals, assertGreater } from "@std/assert";
import { join } from "@std/path";
import { z } from "zod";
import {
  assertPinnedSet,
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  ROOT,
  SRC_DIR,
  TOP_LEVEL_DECLARATION,
  topLevelOwners,
} from "./arch_fitness_helpers.ts";

const InventorySchema = z.object({
  description: z.string(),
  entries: z.array(
    z.object({
      id: z.string().regex(/^[a-z0-9-]+$/),
      family: z.enum([
        "persisted-records",
        "datastore-v3",
        "events-and-logs",
        "remote",
        "serve",
        "telemetry-and-trace",
        "cli-audit",
        "process-and-temp",
        "boundaries",
      ]),
      kind: z.enum(["prohibited", "boundary", "protected"]),
      covers: z.array(z.string()),
      anchors: z.array(z.string().regex(/^src\/\S+\.tsx?: \S+$/)).min(1),
      observe: z.string().min(1),
      gate: z.object({ section: z.string(), phase: z.string() }),
      test: z.object({ file: z.string(), name: z.string() }).optional(),
    }).strict(),
  ),
}).strict();

const INVENTORY = InventorySchema.parse(
  JSON.parse(
    await Deno.readTextFile(
      join(ROOT, "integration", "secret_sink_inventory.json"),
    ),
  ),
);

const DESIGN_DOC = await Deno.readTextFile(
  join(ROOT, "design", "enablers", "typed-secrets.md"),
);

const ANCHORS = new Set(INVENTORY.entries.flatMap((e) => e.anchors));

const POLICY =
  "Add the site to an entry's anchors in integration/secret_sink_inventory.json " +
  "if it can write or emit a value derived from an expression, or pin it in " +
  "NOT_A_SINK in this test with the reason it cannot.";

function section71Destinations(doc: string): string[] {
  const start = doc.indexOf("### 7.1 Destination contract");
  assert(start >= 0, "design doc has no Section 7.1 heading");
  const next = doc.indexOf("\n### ", start + 1);
  const end = next < 0 ? doc.length : next;
  const lines = doc.slice(start, end).split("\n");
  const names = new Set<string>();
  for (const line of lines) {
    if (line.startsWith("|")) {
      const cell = line.split("|")[1].trim();
      if (cell === "Destination" || /^-+$/.test(cell)) continue;
      names.add(cell.replaceAll("`", ""));
      continue;
    }
    for (const match of line.matchAll(/`([^`]+)`/g)) names.add(match[1]);
  }
  return [...names].sort();
}

Deno.test("secret sink inventory: every Section 7.1 destination is covered", () => {
  const destinations = section71Destinations(DESIGN_DOC);
  assertGreater(destinations.length, 20);
  const covered = new Set(INVENTORY.entries.flatMap((e) => e.covers));
  const missing = destinations.filter((d) => !covered.has(d));
  assertEquals(
    missing,
    [],
    "Section 7.1 names destinations no inventory entry covers. Add them to " +
      "an entry's covers in integration/secret_sink_inventory.json.",
  );
  const unknown = [...covered].filter((c) => !destinations.includes(c));
  assertEquals(
    unknown,
    [],
    "Inventory covers names Section 7.1 no longer has. Remove them.",
  );
});

Deno.test("secret sink inventory: entry ids are unique", () => {
  const ids = INVENTORY.entries.map((e) => e.id);
  assertEquals(ids.length, new Set(ids).size);
});

const EVENTS_FILE = "src/domain/workflows/execution_events.ts";
const PROTOCOL_FILE = "src/domain/remote/protocol.ts";

function statementAt(code: string, start: string): string {
  const from = code.indexOf(start);
  assert(from >= 0, `missing ${start}`);
  let depth = 0;
  let out = "";
  for (let i = from; i < code.length; i++) {
    const ch = code[i];
    if (ch === "/" && code[i + 1] === "*") {
      i = code.indexOf("*/", i + 2) + 1;
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      i = code.indexOf("\n", i) - 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < code.length && code[j] !== ch) j += code[j] === "\\" ? 2 : 1;
      out += code.slice(i, j + 1);
      i = j;
      continue;
    }
    if ("{[(".includes(ch)) depth++;
    if ("}])".includes(ch)) depth--;
    if (ch === ";" && depth === 0) return out + ch;
    out += ch;
  }
  throw new Error(`no end to the statement at ${start}`);
}

const EVENTS_CODE = await Deno.readTextFile(join(ROOT, EVENTS_FILE));
const PROTOCOL_CODE = await Deno.readTextFile(join(ROOT, PROTOCOL_FILE));

const EVENT_KINDS = new Set(
  [
    ...statementAt(EVENTS_CODE, "export type WorkflowExecutionEvent =")
      .matchAll(/\bkind: "([a-z_]+)"/g),
  ].map((m) => `${EVENTS_FILE}: ${m[1]}`),
);

const PROTOCOL_VERBS = new Set(
  ["export const RemoteMethod =", "export const WorkerMethod ="].flatMap((
    start,
  ) =>
    [
      ...statementAt(PROTOCOL_CODE, start).matchAll(
        /:\s*"((?:worker|capability)\.[\w.]+)"/g,
      ),
    ].map((m) => `${PROTOCOL_FILE}: ${m[1]}`)
  ),
);

function declares(code: string, name: string): boolean {
  return code.split("\n").some((line) =>
    line.match(TOP_LEVEL_DECLARATION)?.[1] === name
  );
}

Deno.test("secret sink inventory: every anchor exists", async () => {
  const gone: string[] = [];
  for (const anchor of ANCHORS) {
    if (EVENT_KINDS.has(anchor) || PROTOCOL_VERBS.has(anchor)) continue;
    const [file, name] = anchor.split(": ");
    let code: string;
    try {
      code = await Deno.readTextFile(join(ROOT, file));
    } catch {
      gone.push(anchor);
      continue;
    }
    if (!declares(code, name)) gone.push(anchor);
  }
  assertEquals(
    gone.sort(),
    [],
    "Inventory anchors no longer found. Point the entry at the seam's new " +
      "home rather than deleting the anchor.",
  );
});

function isTestSupport(rel: string): boolean {
  return rel.includes("/test_helpers/") ||
    rel.startsWith("src/infrastructure/testing/") ||
    rel.endsWith("_test_helpers.ts") ||
    rel.endsWith("_bench.ts");
}

const WRITE_SCAN_DIRS = [
  "src/infrastructure/persistence/",
  "src/infrastructure/datastore_v3/",
  "src/domain/serve_audit/",
  "src/serve/",
  "src/worker/",
];

interface PrimitiveScan {
  family: string;
  pattern: RegExp;
  dirs?: readonly string[];
  floor: number;
}

const PRIMITIVE_SCANS: readonly PrimitiveScan[] = [
  { family: "sqlite", pattern: /\bnew DatabaseSync\s*\(/, floor: 5 },
  { family: "spawn", pattern: /\bnew Deno\.Command\s*\(/, floor: 20 },
  {
    family: "temp",
    pattern: /\bDeno\.makeTemp(?:Dir|File)(?:Sync)?\s*\(/,
    floor: 5,
  },
  {
    family: "span-status",
    pattern: /\.setStatus\s*\(|\b(?:recordSpanError|setSpanError)\s*\(/,
    floor: 3,
  },
  {
    family: "file-write",
    pattern:
      /\bDeno\.(?:writeTextFile|writeFile|create)(?:Sync)?\s*\(|\batomicWrite\w*\s*\(/,
    dirs: WRITE_SCAN_DIRS,
    floor: 20,
  },
];

const TOOLING = "Runs a fixed tool (system service manager, git, deno, " +
  "litestream, an editor or browser); its argv comes from code or " +
  "configuration, never from an expression.";
const CLI_REINVOCATION = "Re-runs swamp with operator-supplied CLI " +
  "arguments; no expression is evaluated into its argv.";
const READ_ONLY_DB = "Opens a database to read or verify it; writes nothing " +
  "derived from an expression.";
const UNEVALUATED_TEMP = "Temporary files for editing issues, building or " +
  "publishing extensions, updates or diagnostics; no expression is " +
  "evaluated into them.";
const VALUE_FREE_STATUS = "Span status is fixed text, an HTTP status, or a " +
  "datastore lock or sync failure; no expression value reaches it.";
const CONFIG_WRITE = "Writes configuration, credentials, identity, locks, " +
  "markers or replication state; no expression is evaluated into it.";
const AUTHORED_SOURCE = "Persists authored source, where secrets appear only " +
  "as references.";

const NOT_A_SINK: Record<string, Record<string, string>> = {
  "sqlite": {
    "src/infrastructure/datastore_v3/touched_scope_journal.ts: TouchedScopeJournal":
      "Holds only unit ids and the record keys of checkout paths a writer is about to write, never a value derived from an expression.",
    "src/infrastructure/datastore_v3/serve_upstream_state.ts: openStateDatabase":
      "Holds only serve's feed cursor and partition heads: integers and partition keys, never a value derived from an expression.",
    "src/infrastructure/datastore_v3/litestream/litestream_restorer.ts: checkDatabase":
      READ_ONLY_DB,
    "src/infrastructure/datastore_v3/sqlite_commit_outbox.ts: countPendingOutboxEntries":
      READ_ONLY_DB,
    "src/infrastructure/datastore_v3/v3_datastore.ts: v3CheckoutFilterRefusal":
      READ_ONLY_DB,
    "src/infrastructure/datastore_v3/base_files_owner_index.ts: WORKER_SOURCE":
      "Builds an index over rows already stored; it writes no value of its own.",
    "src/infrastructure/datastore_v3/migration/v2_filesystem_source.ts: pendingVersions":
      READ_ONLY_DB,
    "src/infrastructure/datastore_v3/migration/v2_repository_enumerator.ts: v2PendingVersions":
      READ_ONLY_DB,
    "src/infrastructure/persistence/extension_catalog_store.ts: ExtensionCatalogStore":
      "Indexes installed extension metadata; no expression is evaluated into it.",
    "src/infrastructure/persistence/behavior_index.ts: BehaviorIndex":
      "Caches summaries of authored definitions (id, name, type, description, tags, method names) and file stats; never an argument value or a value derived from an expression.",
  },
  "spawn": {
    "src/infrastructure/datastore_v3/migration/v2_filesystem_source.ts: filesystemTypeOf":
      "Runs /sbin/mount with no arguments on macOS, or /bin/cat on Linux's fixed /proc/self/mountinfo, to read the mount table's filesystem types; nothing else is passed in.",
    "src/infrastructure/datastore_v3/migration/disk_space.ts: defaultRun":
      "Runs df with fixed arguments on a directory path to read free space; nothing else is passed in.",
    "src/infrastructure/datastore_v3/migration/v2_freeze.ts: defaultRun":
      "Runs ps with fixed arguments to list processes; nothing is passed in.",
    "src/infrastructure/datastore_v3/migration/v2_freeze.ts: defaultProcessProbe":
      "Runs lsof with fixed arguments and a process id to read that process's working directory; nothing else is passed in.",
    "src/cli/commands/app.ts: runVite":
      "Runs the app's own Vite through node with fixed arguments; only NO_COLOR is passed in, never a value derived from an expression.",
    "src/cli/commands/datastore_setup.ts: datastoreSetupCommand":
      CLI_REINVOCATION,
    "src/cli/commands/doctor_audit.ts: makeSwampSpawnFn": CLI_REINVOCATION,
    "src/cli/commands/vault_migrate.ts: vaultMigrateCommand": CLI_REINVOCATION,
    "src/cli/commands/workflow_search.ts: workflowSearchAction":
      CLI_REINVOCATION,
    "src/serve/local/workspace_hub.ts: SWAMP_CLI_ACTIONS": CLI_REINVOCATION,
    "src/serve/host/deno_serve_process.ts: DENO_SERVE_PROCESS_PORT":
      CLI_REINVOCATION,
    "src/serve/local/workspace_hub.ts: spawnDashboardChild": CLI_REINVOCATION,
    "src/serve/workspace_provision_process.ts: childHostedWorkspaceProvisioner":
      CLI_REINVOCATION,
    "src/serve/root_token_commands.ts: rootTokenCommands":
      "Re-runs swamp access token with a generated token name, a user id and " +
      "an address or folder on argv; no expression reaches it. A revealed " +
      "token comes back on stdout and is stored only as the user's sign-in.",
    "src/serve/root_workspace_process.ts: childRootWorkspaceCreator":
      CLI_REINVOCATION,
    "src/serve/detached_host_process.ts: launchDetachedHost":
      "Re-runs swamp as a detached serve host's log relay with a fixed marker on argv and an allowlisted environment; no expression is evaluated into either.",
    "src/serve/detached_host_process.ts: runHostLogRelayMain":
      "Runs swamp serve host with fixed arguments in the relay's own environment, which its launcher allowlisted; no expression is evaluated into either.",
    "src/cli/context.ts: getGitRootSync": TOOLING,
    "src/domain/extensions/dependency_resolution/deno_info.ts: runDenoInfo":
      TOOLING,
    "src/domain/extensions/extension_quality_checker.ts: checkExtensionQuality":
      TOOLING,
    "src/domain/models/bundle.ts: bundleExtension": TOOLING,
    "src/infrastructure/daemon/has_systemctl.ts: hasSystemctl": TOOLING,
    "src/infrastructure/daemon/user_lingering.ts: readUserLingering": TOOLING,
    "src/infrastructure/daemon/launchd_job.ts: launchctl": TOOLING,
    "src/infrastructure/daemon/schtasks.ts: runCommand": TOOLING,
    "src/infrastructure/daemon/windows_daemon_supervisor.ts: fileSupervisorDeps":
      "Starts the swamp binary named in a daemon spec that enable wrote from operator-supplied CLI arguments; no expression is evaluated into its argv.",
    "src/infrastructure/daemon/launchd_service_scheduler.ts: LaunchdServiceScheduler":
      TOOLING,
    "src/infrastructure/daemon/launchd_service_scheduler.ts: getUid": TOOLING,
    "src/infrastructure/daemon/launchd_worker_scheduler.ts: LaunchdWorkerScheduler":
      TOOLING,
    "src/infrastructure/daemon/launchd_worker_scheduler.ts: getUid": TOOLING,
    "src/infrastructure/daemon/systemd_service_scheduler.ts: systemctl":
      TOOLING,
    "src/infrastructure/daemon/systemd_worker_scheduler.ts: systemctl": TOOLING,
    "src/infrastructure/datastore_v3/boot_identity.ts: catBootId": TOOLING,
    "src/infrastructure/datastore_v3/boot_identity.ts: readBootIdentity":
      TOOLING,
    "src/infrastructure/datastore_v3/litestream/litestream_binary_provider.ts: clearMacOSQuarantine":
      TOOLING,
    "src/infrastructure/datastore_v3/litestream/litestream_binary_provider.ts: defaultLitestreamExtractor":
      TOOLING,
    "src/infrastructure/datastore_v3/litestream/litestream_processes.ts: hostLitestreamProcesses":
      TOOLING,
    "src/infrastructure/telemetry/telemetry_sender_process.ts: launchDetached":
      "Re-runs swamp as its telemetry sender with a lock token, endpoint and " +
      "user agent on argv; the repo id, which may be evaluated, goes in its env.",
    "src/infrastructure/datastore_v3/litestream/litestream_restorer.ts: runRestore":
      TOOLING,
    "src/infrastructure/datastore_v3/litestream/replica_snapshot.ts: listLtx":
      TOOLING,
    "src/infrastructure/datastore_v3/litestream/replication_supervisor_entry.ts: hostSupervisorDeps":
      TOOLING,
    "src/infrastructure/editor/editor_service.ts: EditorService": TOOLING,
    "src/infrastructure/github/github_issue_service.ts: GitHubIssueService":
      TOOLING,
    "src/infrastructure/persistence/git_worktree.ts: probeSourceBaseDirs":
      TOOLING,
    "src/infrastructure/process/browser.ts: defaultDeps": TOOLING,
    "src/infrastructure/process/folder_picker.ts: createSystemFolderPicker":
      TOOLING,
    "src/infrastructure/process/gh_cli.ts: defaultGhRunner": TOOLING,
    "src/infrastructure/process/process_executor.ts: terminateWindowsTree":
      TOOLING,
    "src/infrastructure/process/process_kill.ts: findChildPids": TOOLING,
    "src/infrastructure/process/process_kill.ts: isSwampProcess": TOOLING,
    "src/infrastructure/process/process_kill.ts: processStartTimes": TOOLING,
    "src/infrastructure/process/process_kill.ts: runPs": TOOLING,
    "src/infrastructure/process/resolve_command.ts: defaultLookupRunner":
      TOOLING,
    // the agent terminal of swamp start, as the system terminal launcher: no
    // expression value reaches it, and its environment is SWAMP_*-stripped
    "src/infrastructure/process/terminal/embedded_terminal.ts: EmbeddedTerminalSession":
      TOOLING,
    // swamp start reads a workspace's swampify items and run summaries with
    // this binary's own data query; no expression value or secret reaches it
    "src/infrastructure/process/swampify_progress_query.ts: createWorkspaceActivityQuery":
      TOOLING,
    // swamp start names what runs in a workspace with this binary's own run
    // history; no expression value or secret reaches it
    "src/infrastructure/process/active_runs_query.ts: createActiveRunsQuery":
      TOOLING,
    // swamp start makes the swampify extension available with this binary's
    // own describe and pull; no expression value or secret reaches it
    "src/infrastructure/process/extension_preparer.ts: succeeds": TOOLING,
    "src/infrastructure/process/terminal/process_list.ts: readMacProcesses":
      TOOLING,
    "src/infrastructure/process/terminal/terminal_launcher.ts: createSystemTerminalLauncher":
      TOOLING,
    "src/infrastructure/process/terminal/terminal_launcher.ts: lookupExecutable":
      TOOLING,
    "src/infrastructure/runtime/embedded_deno_runtime.ts: EmbeddedDenoRuntime":
      TOOLING,
    "src/infrastructure/runtime/process.ts: getOpenFileSoftLimitPosix": TOOLING,
    "src/infrastructure/runtime/process.ts: isProcessDeadWindows": TOOLING,
    "src/infrastructure/runtime/process_bundle_prober.ts: startProbeHost":
      TOOLING,
    "src/infrastructure/security/file_security_check.ts: checkWindowsAcl":
      TOOLING,
    "src/infrastructure/update/cron_scheduler.ts: readCrontab": TOOLING,
    "src/infrastructure/update/cron_scheduler.ts: readCrontabForUser": TOOLING,
    "src/infrastructure/update/cron_scheduler.ts: writeCrontab": TOOLING,
    "src/infrastructure/update/cron_scheduler.ts: writeCrontabForUser": TOOLING,
    "src/infrastructure/update/http_update_checker.ts: removeQuarantine":
      TOOLING,
    "src/infrastructure/update/launchd_scheduler.ts: LaunchdScheduler": TOOLING,
    "src/infrastructure/update/launchd_scheduler.ts: getUid": TOOLING,
    "src/infrastructure/update/launchd_scheduler.ts: launchctl": TOOLING,
    "src/infrastructure/update/launchd_scheduler.ts: sudoUserHome": TOOLING,
    "src/infrastructure/update/scheduler_factory.ts: hasSystemctl": TOOLING,
    "src/infrastructure/update/systemd_scheduler.ts: SystemdScheduler": TOOLING,
    "src/infrastructure/update/systemd_scheduler.ts: linuxSudoUserHome":
      TOOLING,
    "src/infrastructure/update/systemd_scheduler.ts: systemctl": TOOLING,
    "src/libswamp/extensions/fmt.ts: createExtensionFmtDeps": TOOLING,
  },
  "temp": {
    "src/infrastructure/process/terminal/embedded_terminal.ts: EmbeddedTerminalSession":
      "A private folder holding only the in-page terminal's device path, written by tty and removed when the session ends; no expression value reaches it.",
    "src/cli/commands/datastore_migrate_v3.ts: refuseRootData":
      "An empty cache directory for two bucket index reads, which write nothing to it; removed after.",
    "src/infrastructure/datastore_v3/migration/migration_runner.ts: defaultMigrationVerify":
      "A copy of the datastore's own records, made beside it to compare them and removed after; it holds nothing the datastore does not already store.",
    "src/infrastructure/datastore_v3/migration/migration_verify.ts: verifyMigration":
      "A scratch catalog the migration verifier reads v2 through, removed after; it indexes record names and versions, never a value.",
    "src/infrastructure/datastore_v3/migration/v2_store_fixture.ts: v2StoreFixture":
      "A test fixture's repository of generated records, removed when the test ends.",
    "src/infrastructure/datastore_v3/v3_bucket_setup.ts: holdsV2RootData":
      "A scratch sync-service cache for v3 setup's v2 probe (swamp-club#3534): fetchContent writes nothing locally, and the directory is removed after.",
    "src/cli/commands/issue_bug.ts: issueBugCommand": UNEVALUATED_TEMP,
    "src/cli/commands/issue_edit.ts: issueEditCommand": UNEVALUATED_TEMP,
    "src/cli/commands/issue_feature.ts: issueFeatureCommand": UNEVALUATED_TEMP,
    "src/cli/commands/issue_ripple.ts: issueRippleCommand": UNEVALUATED_TEMP,
    "src/cli/commands/issue_security.ts: issueSecurityCommand":
      UNEVALUATED_TEMP,
    "src/domain/audit/doctor/checks/recording_smoke.ts: recordingSmokeTestCheck":
      UNEVALUATED_TEMP,
    "src/domain/extensions/extension_rubric_scorer.ts: scoreExtensionTarball":
      UNEVALUATED_TEMP,
    "src/domain/models/bundle.ts: bundleExtension": UNEVALUATED_TEMP,
    "src/libswamp/editor_session.ts: editInEditor":
      "A private copy of a stored definition for the editor (swamp-club#4107): the raw YAML as stored, expressions and vault references unevaluated, so no expression value reaches it.",
    "src/infrastructure/datastore_v3/litestream/litestream_binary_provider.ts: denoLitestreamFs":
      UNEVALUATED_TEMP,
    "src/infrastructure/account_notices/account_notice_cache_file_repository.ts: AccountNoticeCacheFileRepository":
      "An empty probe file that canWrite creates and removes at once to learn whether the account-notice cache can be written (swamp-club#4276); nothing is ever written to it.",
    "src/infrastructure/inbox/inbox_cache_file_repository.ts: InboxCacheFileRepository":
      "An empty probe file that canWrite creates and removes at once to learn whether the inbox cache can be written (swamp-club#4079); nothing is ever written to it.",
    "src/infrastructure/source/http_source_downloader.ts: HttpSourceDownloader":
      UNEVALUATED_TEMP,
    "src/infrastructure/update/http_update_checker.ts: HttpUpdateChecker":
      UNEVALUATED_TEMP,
    "src/libswamp/extensions/pull.ts: extractArchive": UNEVALUATED_TEMP,
    "src/libswamp/extensions/push.ts: createArchive": UNEVALUATED_TEMP,
    "src/libswamp/extensions/push.ts: indexArchiveTree": UNEVALUATED_TEMP,
  },
  "span-status": {
    "src/infrastructure/tracing/execution_observer.ts: installExecutionObserver":
      VALUE_FREE_STATUS,
    "src/infrastructure/persistence/datastore_sync_coordinator.ts: flushDatastoreSyncNamed":
      VALUE_FREE_STATUS,
    "src/infrastructure/persistence/datastore_sync_coordinator.ts: registerDatastoreSyncNamed":
      VALUE_FREE_STATUS,
    "src/serve/http_request_span.ts: withHttpServerSpan": VALUE_FREE_STATUS,
    "src/serve/sync_gate.ts: runGated": VALUE_FREE_STATUS,
  },
  "file-write": {
    "src/infrastructure/datastore_v3/litestream/litestream_replicator.ts: SharedHandle":
      "writes the bridged replica check's timestamps and a scratch Litestream restore config of local paths; no expression value reaches them",
    "src/infrastructure/datastore_v3/litestream/replication_files.ts: writeBridgeVerification":
      "writes a replica check verdict: a lineage fence, a TXID, a time and swamp's own error text; never a value derived from an expression",
    "src/infrastructure/datastore_v3/litestream/replica_bridge.ts: ReplicaBridge":
      "writes Litestream replica files fetched from the extension's storage, byte for byte as Litestream wrote them from commits.db; no expression value reaches them",
    "src/infrastructure/persistence/control_plane_copy.ts: writeControlPlaneToFilesystem":
      "Writes the datastore's own control-plane records byte for byte; nothing is evaluated from an expression.",
    "src/infrastructure/persistence/control_plane_copy.ts: markControlPlaneMoved":
      "Writes only the current time as the moved mark; never a value derived from an expression.",
    "src/infrastructure/datastore_v3/v3_config_adoption.ts: heldNamesChanged":
      "Writes the paths, names and holder ids of behavior files left out for a held name; never an argument value or a value derived from an expression.",
    "src/infrastructure/datastore_v3/migration/v3_bucket_seed.ts: writeProgress":
      "Writes the seed's id, step, counts and timings and the target's type, namespace and config digest; never the config or a value derived from an expression.",
    "src/infrastructure/datastore_v3/migration/v2_bucket_reader.ts: probeFolding":
      "Writes two empty probe files to learn how the scratch filesystem folds names; no content at all.",
    "src/infrastructure/datastore_v3/migration/v2_bucket_reader.ts: writeAtomic":
      "Writes an object's bytes exactly as the bucket already stores them, into a migration scratch tree; never a value derived from an expression.",
    "src/infrastructure/datastore_v3/base_files_owner_index.ts: ensureIndexes":
      "Writes an empty marker file whose mtime records a failed index build; no content at all.",
    "src/infrastructure/datastore_v3/migration/empty_set_aside.ts: applyEmptySetAside":
      "Writes a latest marker's version number, never a value derived from an expression.",
    "src/infrastructure/datastore_v3/migration/empty_set_aside.ts: restoreEmptySetAside":
      "Puts back a latest marker's own earlier bytes, a version number, never a value derived from an expression.",
    "src/infrastructure/datastore_v3/migration/migration_runner.ts: copyControlPlane":
      "Copies serve's control plane key by key, unchanged, from the v2 datastore into the v3 datastore that replaces it; token secrets stay in a swamp datastore's _control, where serve reads them.",
    "src/infrastructure/persistence/filesystem_app_catalog.ts: writeDevRegistration":
      "Writes an app's name, folder and loopback URL, never a value derived from an expression.",
    "src/infrastructure/persistence/pending_publish_store.ts: recordPendingPublish":
      "Writes behavior types and ids, data names, version numbers and data ids, never a data value or a value derived from an expression.",
    "src/infrastructure/persistence/cache_directory.ts: recordOwner":
      "Writes a truncated SHA-256 of which datastore a cache belongs to, never the config itself; fields the type's schema marks sensitive are masked before hashing.",
    "src/infrastructure/persistence/cache_directory.ts: handOverCacheDirectory":
      "Writes the same short hash as recordOwner, or a fixed word while a move is under way.",
    "src/infrastructure/persistence/run_marker_store.ts: writeRunMarker":
      "Writes a behavior's type and id, a pid, a host identity and the behavior lock's nonce, never a data value or a value derived from an expression.",
    "src/infrastructure/persistence/run_marker_store.ts: abandonRunMarker":
      "Rewrites a run marker's behavior type and id, pid, host identity and lock nonce with an abandoned flag, never a data value or a value derived from an expression.",
    "src/infrastructure/datastore_v3/explicit_model_leases.ts: writeExplicitLeases":
      "Holds only lease ids, lock keys, fences, holds, expiry times and data names' version numbers: never a value derived from an expression.",
    "src/infrastructure/datastore_v3/serve_command_leases.ts: commandLeaseRecordsAt":
      "Holds only lease ids, lock keys, serve's URL, a SHA-256 fingerprint of the token, a pid and its host, boot and start-time identity: never a value derived from an expression.",
    "src/infrastructure/datastore_v3/litestream/litestream_binary_provider.ts: defaultLitestreamExtractor":
      CONFIG_WRITE,
    "src/infrastructure/datastore_v3/litestream/litestream_replicator.ts: LitestreamReplicator":
      CONFIG_WRITE,
    "src/infrastructure/datastore_v3/litestream/litestream_restorer.ts: restoreV3Copy":
      CONFIG_WRITE,
    "src/infrastructure/datastore_v3/litestream/replication_files.ts: markForReplacement":
      CONFIG_WRITE,
    "src/infrastructure/datastore_v3/litestream/replication_files.ts: writeCopyState":
      CONFIG_WRITE,
    "src/infrastructure/datastore_v3/litestream/replication_files.ts: writeLineage":
      CONFIG_WRITE,
    "src/infrastructure/datastore_v3/litestream/replication_files.ts: writePresence":
      CONFIG_WRITE,
    "src/infrastructure/datastore_v3/litestream/replication_files.ts: writeReplicaVerification":
      CONFIG_WRITE,
    "src/infrastructure/datastore_v3/litestream/replication_files.ts: writeLitestreamStateOwner":
      CONFIG_WRITE,
    "src/infrastructure/datastore_v3/v3_config_adoption.ts: commitConfigAdoption":
      CONFIG_WRITE,
    "src/infrastructure/datastore_v3/v3_repo_context.ts: recordWriterCheckout":
      CONFIG_WRITE,
    "src/infrastructure/datastore_v3/v3_datastore.ts: removeBlankMarker":
      CONFIG_WRITE,
    "src/infrastructure/datastore_v3/spelling_folding.ts: probeSpellingFolding":
      "Writes an empty probe file of a fixed name; no value reaches it.",
    "src/infrastructure/persistence/auth_repository.ts: AuthRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/auth_verification_repository.ts: AuthVerificationRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/builtin_tool_skill_dirs_repository.ts: BuiltInToolSkillDirsRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/custom_tool_skill_dirs_repository.ts: CustomToolSkillDirsRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/custom_tools_repository.ts: writeCustomTools":
      CONFIG_WRITE,
    "src/infrastructure/persistence/drain_wait_store.ts: DrainWaitStore":
      CONFIG_WRITE,
    "src/infrastructure/persistence/output_summary_index.ts: writeClearedMarker":
      "Writes a random marker that says the summaries were cleared.",
    "src/infrastructure/persistence/output_summary_index.ts: OutputSummaryIndex":
      "Writes run identifiers, method and step names, status and timing, and the stat of a run's record, never an error message or argument. A forEach step name can carry an item value, with secrets already scrubbed by nameWithoutSecrets in for_each_expansion_service.ts.",
    "src/infrastructure/persistence/extension_archive_cache.ts: FileExtensionArchiveCache":
      "Stores registry archives under their verified checksum; no expression is evaluated into them.",
    "src/infrastructure/persistence/extension_install_transaction.ts: defaultInstallFsOps":
      CONFIG_WRITE,
    "src/infrastructure/persistence/extension_update_check_repository.ts: FileExtensionUpdateCheckRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/file_lock.ts: FileLock": CONFIG_WRITE,
    "src/infrastructure/persistence/file_lock.ts: fsLockFileOps":
      "Creates and removes an empty probe file whose mtime reads the filesystem's clock; no content at all.",
    "src/infrastructure/persistence/filesystem_datastore_verifier.ts: FilesystemDatastoreVerifier":
      CONFIG_WRITE,
    "src/infrastructure/persistence/lockfile_repository.ts: LockfileRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/namespace_manifest.ts: writeNamespaceManifest":
      CONFIG_WRITE,
    "src/infrastructure/persistence/pending_lockfile_publish.ts: markLockfilePublishPending":
      CONFIG_WRITE,
    "src/infrastructure/persistence/promotion_record_file_repository.ts: PromotionRecordFileRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/repo_marker_repository.ts: RepoMarkerRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/hosted_workspace_file_repository.ts: HostedWorkspaceFileRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/local_serve_mark_file.ts: LocalServeMarkFileRepository":
      "Writes a workspace's name and folder, whether its login service was " +
      "installed, and the username and dates of a sign-in, never its token; " +
      "no expression reaches it.",
    "src/serve/host/root_workspace.ts: writeRecord":
      "Writes the host's root workspace record: a fixed workspace name, the " +
      "folder swamp workspace create made and that repo's repoId; no " +
      "expression or secret reaches it.",
    "src/infrastructure/persistence/host_record_file.ts: writeHostRecord":
      "Writes the serve host's own pid, process start time, swamp version, " +
      "capabilities, public address from host.yaml, how it was started and " +
      "its state; no expression or secret reaches it.",
    "src/serve/host/attached_env_file.ts: writeAttachedEnvFile":
      "Writes the invoking shell's environment, without serve settings, the " +
      "gate or the OAuth client secret, user-only in the host's state folder " +
      "for the host to start the owner's workspace with; its values come " +
      "from the shell, never from an expression.",
    "src/serve/host/host_launch_env_file.ts: writeHostLaunchEnv":
      "Writes the environment a detached serve host was started with, the " +
      "launcher's allowlist of the shell's, user-only in the host's state " +
      "folder for an update to restart the host with; its values come from " +
      "the shell, never from an expression.",
    "src/infrastructure/persistence/host_stop_request_file.ts: writeHostStopRequest":
      "Writes the serve host stop request: the reason stop or restart, a " +
      "fixed word; no expression or secret reaches it.",
    "src/serve/host/workspace_logs.ts: createWorkspaceLogs":
      "The write found here is a workspace log's owner file, which holds " +
      "only the folder the workspace serves from, already in its wanted " +
      "file; no expression or secret reaches it.",
    "src/infrastructure/persistence/hosted_workspace_status_file.ts: writeHostedWorkspaceStatus":
      "Writes a hosted workspace's observed state, restart count and a " +
      "reason: a wanted-file or admission message, or the last lines of the " +
      "child serve's own stderr, which the host already logs; no expression " +
      "is evaluated into it.",
    "src/infrastructure/persistence/hosted_workspace_status_file.ts: writeHostedWorkspaceRetry":
      "Writes when the host next starts a workspace in backoff and the time " +
      "of the status write it pairs with: two times the host computes; no " +
      "expression or secret reaches it.",
    "src/infrastructure/persistence/hosted_workspace_status_file.ts: writeHostedWorkspaceFacts":
      "Writes a hosted serve's auth mode, the cause of a refusal from a fixed " +
      "list, its last exit code and times the host computes, never the " +
      "refusal's or the exit's own text; no expression or secret reaches it.",
    "src/infrastructure/persistence/hosted_workspace_status_file.ts: writeHostedWorkspaceRepo":
      "Writes how a hosted workspace's repo is set up, limited to fields of " +
      "the fingerprint's allowlist (datastore, deployment mode, vault types, " +
      "extension versions), with its folder and a time; no vault value, " +
      "expression or secret reaches it.",
    "src/infrastructure/persistence/hosted_workspace_status_file.ts: writeHostedWorkspaceApproval":
      "Writes the approval URL, short-lived code and expiry an OAuth provider " +
      "gave a hosted serve's device grant, user-only in the host's state " +
      "folder; they come from the provider, never from an expression.",
    "src/infrastructure/persistence/server_credential_repository.ts: FileServerCredentialRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/shared_datastore_write_tracker.ts: SharedDatastoreWriteTracker":
      CONFIG_WRITE,
    "src/infrastructure/persistence/start_server_record.ts: writeStartServerRecord":
      CONFIG_WRITE,
    "src/infrastructure/persistence/start_session_file_repository.ts: StartSessionFileRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/swamp_sources_repository.ts: writeSwampSources":
      CONFIG_WRITE,
    "src/infrastructure/persistence/json_telemetry_flush_record_repository.ts: JsonTelemetryFlushRecordRepository":
      "Writes timestamps, a count and the telemetry sender's fixed failure " +
      "reason; no expression value reaches it.",
    "src/infrastructure/persistence/profile_file_repository.ts: ProfileFileRepository":
      "The user's own profile settings from swamp profile set: addresses and paths, never a value derived from an expression.",
    "src/infrastructure/persistence/telemetry_preferences_file_repository.ts: TelemetryPreferencesFileRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/user_identity_repository.ts: UserIdentityRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/workspace_preferences_file_repository.ts: WorkspacePreferencesFileRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/workspace_registry_file_repository.ts: WorkspaceRegistryFileRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/yaml_vault_config_repository.ts: YamlVaultConfigRepository":
      CONFIG_WRITE,
    "src/infrastructure/persistence/yaml_workflow_repository.ts: YamlWorkflowRepository":
      AUTHORED_SOURCE,
    "src/serve/serve_config.ts: writeServeConfigText": CONFIG_WRITE,
    "src/serve/serve_pid_file.ts: writeServePidFiles": CONFIG_WRITE,
    "src/serve/token_record_refresh.ts: serverTokenRecordRefreshOver":
      "Copies the datastore's own bytes of a server-token record (name, " +
      "principal, times, vault reference and secret fingerprint, never the " +
      "secret) into the cache; nothing is evaluated into it.",
    "src/serve/unpushed_interrupts.ts: recordUnpushedInterrupts": CONFIG_WRITE,
    "src/worker/bundle_cache.ts: writeAtomically": CONFIG_WRITE,
    "src/worker/connect.ts: loadOrCreateMachineId": CONFIG_WRITE,
    "src/worker/token_rotation_handler.ts: writeTokenFileAtomically":
      CONFIG_WRITE,
  },
};

async function scanPrimitives(): Promise<Map<string, Set<string>>> {
  const sites = new Map<string, Set<string>>(
    PRIMITIVE_SCANS.map((s) => [s.family, new Set<string>()]),
  );
  for await (const path of productionSourceFiles(SRC_DIR)) {
    const rel = repoRelative(path);
    if (isTestSupport(rel)) continue;
    const lines = (await Deno.readTextFile(path)).split("\n");
    const owners = topLevelOwners(lines);
    lines.forEach((line, i) => {
      if (isCommentLine(line)) return;
      for (const scan of PRIMITIVE_SCANS) {
        if (scan.dirs && !scan.dirs.some((d) => rel.startsWith(d))) continue;
        if (scan.pattern.test(line)) {
          sites.get(scan.family)!.add(`${rel}: ${owners[i]}`);
        }
      }
    });
  }
  return sites;
}

const SCANNED = await scanPrimitives();

for (const scan of PRIMITIVE_SCANS) {
  Deno.test(`secret sink inventory: every ${scan.family} site is inventoried or excluded`, () => {
    const sites = [...SCANNED.get(scan.family)!].sort();
    assertGreater(sites.length, scan.floor);
    assertPinnedSet(
      sites.filter((s) => !ANCHORS.has(s)),
      Object.keys(NOT_A_SINK[scan.family] ?? {}).sort(),
      `Unclassified ${scan.family} sites`,
      POLICY,
    );
  });
}

Deno.test("secret sink inventory: every workflow event kind is inventoried", () => {
  assertGreater(EVENT_KINDS.size, 15);
  assertPinnedSet(
    [...EVENT_KINDS].filter((k) => !ANCHORS.has(k)).sort(),
    [],
    "Workflow event kinds not in the inventory",
    "Anchor the new kind to the entry whose fields it carries " +
      "(workflow-run-events for values, identifier-destinations for names).",
  );
});

Deno.test("secret sink inventory: every remote protocol verb is inventoried", () => {
  assertGreater(PROTOCOL_VERBS.size, 10);
  assertPinnedSet(
    [...PROTOCOL_VERBS].filter((v) => !ANCHORS.has(v)).sort(),
    [],
    "Remote protocol verbs not in the inventory",
    "Anchor the new verb to dispatch-control-frames, or to " +
      "remote-secret-traffic when it carries secret values by design.",
  );
});

Deno.test("secret sink inventory: every gate names a design section and phase", () => {
  const headings = DESIGN_DOC.split("\n").filter((l) => /^#{2,3} /.test(l));
  const missing: string[] = [];
  for (const { id, gate } of INVENTORY.entries) {
    const section = headings.some((h) =>
      h.startsWith(`## ${gate.section}. `) ||
      h.startsWith(`### ${gate.section} `)
    );
    const phase = headings.some((h) => h.startsWith(`### ${gate.phase}: `));
    if (!section || !phase) {
      missing.push(`${id}: ${gate.section} / ${gate.phase}`);
    }
  }
  assertEquals(missing, []);
});

Deno.test("secret sink inventory: every boundary and protected entry names a live test", async () => {
  const problems: string[] = [];
  for (const entry of INVENTORY.entries) {
    if (entry.kind === "prohibited") {
      if (entry.test) {
        problems.push(`${entry.id}: prohibited entry names a test`);
      }
      continue;
    }
    if (!entry.test) {
      problems.push(`${entry.id}: no test`);
      continue;
    }
    const code = await Deno.readTextFile(join(ROOT, entry.test.file));
    if (!code.includes(`"${entry.test.name}"`)) {
      problems.push(`${entry.id}: ${entry.test.name} not found`);
    }
  }
  assertEquals(problems, []);
});
