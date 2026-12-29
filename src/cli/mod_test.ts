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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  assertModelsDirEnvConsistent,
  checkPulledExtensionsOnDisk,
  commandNeedsLoaderSetup,
  type DeferredWarning,
  defersExtensionCatalog,
  emitDeferredWarnings,
  isDispatchRunnerCommand,
  isHookCommand,
  isLocalhostUrl,
  isRepoScopedCommand,
  isTelemetryDisabledByConfig,
  isTelemetryDisabledByEnv,
  isTelemetryExemptCommand,
  isTelemetryOptedOut,
  isTelemetryOptOutInvocation,
  isThinClientCommand,
  isUpdateCheckDisabledByEnv,
  parseLogLevelSetting,
  resolveAutoResolverLockfilePath,
  resolveLogLevel,
  resolveModelsDir,
  resolveTelemetryEndpoint,
  resolveWorkflowsDir,
  runsLocallyWithServeUpstream,
  selectLogLevel,
  shouldSuppressMissingExtensionsWarning,
} from "./mod.ts";
import { extractCommandInfo } from "./telemetry_integration.ts";
import {
  resetServeUpstreamCommandPath,
  setServeUpstreamCommandPath,
} from "./serve_upstream.ts";
import { join, resolve } from "@std/path";
import {
  managedConfigLockfilePath,
  registerManagedConfig,
} from "../infrastructure/persistence/paths.ts";
import {
  assertPathEquals,
  withMockedEnv,
} from "../infrastructure/persistence/path_test_helpers.ts";
import { UserError } from "../domain/errors.ts";
import type { Logger } from "@logtape/logtape";

Deno.test("resolveModelsDir returns default 'extensions/models' when no config", () => {
  withMockedEnv(
    { SWAMP_MODELS_DIR: undefined, SWAMP_BEHAVIORS_DIR: undefined },
    () => {
      const result = resolveModelsDir(null);
      assertEquals(result, "extensions/models");
    },
  );
});

Deno.test("resolveModelsDir returns default when marker has no modelsDir", () => {
  withMockedEnv(
    { SWAMP_MODELS_DIR: undefined, SWAMP_BEHAVIORS_DIR: undefined },
    () => {
      const marker = {
        swampVersion: "0.1.0",
        initializedAt: "2024-01-01T00:00:00Z",
      };
      const result = resolveModelsDir(marker);
      assertEquals(result, "extensions/models");
    },
  );
});

Deno.test("resolveModelsDir uses marker.modelsDir when set", () => {
  withMockedEnv(
    { SWAMP_MODELS_DIR: undefined, SWAMP_BEHAVIORS_DIR: undefined },
    () => {
      const marker = {
        swampVersion: "0.1.0",
        initializedAt: "2024-01-01T00:00:00Z",
        modelsDir: "custom/models/path",
      };
      const result = resolveModelsDir(marker);
      assertEquals(result, "custom/models/path");
    },
  );
});

Deno.test("resolveModelsDir env var takes priority over marker.modelsDir", () => {
  withMockedEnv({
    SWAMP_MODELS_DIR: "/env/var/path",
    SWAMP_BEHAVIORS_DIR: undefined,
  }, () => {
    const marker = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01T00:00:00Z",
      modelsDir: "custom/models/path",
    };
    const result = resolveModelsDir(marker);
    assertEquals(result, "/env/var/path");
  });
});

Deno.test("resolveModelsDir env var takes priority over default", () => {
  withMockedEnv({
    SWAMP_MODELS_DIR: "env/models",
    SWAMP_BEHAVIORS_DIR: undefined,
  }, () => {
    const result = resolveModelsDir(null);
    assertEquals(result, "env/models");
  });
});

Deno.test("resolveLogLevel returns undefined when no env var and no config", () => {
  withMockedEnv({ SWAMP_LOG_LEVEL: undefined }, () => {
    const result = resolveLogLevel(null);
    assertEquals(result, undefined);
  });
});

Deno.test("resolveLogLevel returns undefined when marker has no logLevel", () => {
  withMockedEnv({ SWAMP_LOG_LEVEL: undefined }, () => {
    const marker = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01T00:00:00Z",
    };
    const result = resolveLogLevel(marker);
    assertEquals(result, undefined);
  });
});

Deno.test("resolveLogLevel returns marker.logLevel when only config is set", () => {
  withMockedEnv({ SWAMP_LOG_LEVEL: undefined }, () => {
    const marker = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01T00:00:00Z",
      logLevel: "warning",
    };
    const result = resolveLogLevel(marker);
    assertEquals(result, "warning");
  });
});

Deno.test("resolveLogLevel returns env var when set, even if config also has logLevel", () => {
  withMockedEnv({ SWAMP_LOG_LEVEL: "debug" }, () => {
    const marker = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01T00:00:00Z",
      logLevel: "error",
    };
    const result = resolveLogLevel(marker);
    assertEquals(result, "debug");
  });
});

Deno.test("resolveLogLevel returns env var when set with no marker", () => {
  withMockedEnv({ SWAMP_LOG_LEVEL: "error" }, () => {
    const result = resolveLogLevel(null);
    assertEquals(result, "error");
  });
});

const LEVEL_LIST = "trace, debug, info, warning, error, fatal";

function markerWithLogLevel(logLevel: string) {
  return {
    swampVersion: "0.1.0",
    initializedAt: "2024-01-01T00:00:00Z",
    logLevel,
  };
}

Deno.test("parseLogLevelSetting: accepts every level in any case", () => {
  for (const level of ["trace", "debug", "info", "warning", "error", "fatal"]) {
    assertEquals(parseLogLevelSetting(level, "--log-level"), level);
  }
  assertEquals(parseLogLevelSetting("DEBUG", "--log-level"), "debug");
  assertEquals(parseLogLevelSetting("Warning", "--log-level"), "warning");
});

Deno.test("parseLogLevelSetting: refuses an unknown level naming the source and the accepted levels", () => {
  for (const value of ["bogus", "help", "warn"]) {
    const error = assertThrows(
      () => parseLogLevelSetting(value, "--log-level"),
      UserError,
    );
    assertEquals(
      error.message,
      `Invalid log level "${value}" for --log-level. Expected one of: ${LEVEL_LIST}.`,
    );
  }
});

Deno.test("resolveLogLevel: refuses an invalid SWAMP_LOG_LEVEL naming the env var", () => {
  withMockedEnv({ SWAMP_LOG_LEVEL: "bogus" }, () => {
    const error = assertThrows(
      () => resolveLogLevel(markerWithLogLevel("debug")),
      UserError,
    );
    assertStringIncludes(error.message, "for SWAMP_LOG_LEVEL.");
  });
});

Deno.test("resolveLogLevel: refuses an invalid marker logLevel naming .swamp.yaml", () => {
  withMockedEnv({ SWAMP_LOG_LEVEL: undefined }, () => {
    const error = assertThrows(
      () => resolveLogLevel(markerWithLogLevel("bogus")),
      UserError,
    );
    assertStringIncludes(error.message, "for logLevel in .swamp.yaml.");
  });
});

Deno.test("selectLogLevel: defaults to info, and verbose raises only info to debug", () => {
  withMockedEnv({ SWAMP_LOG_LEVEL: undefined }, () => {
    assertEquals(selectLogLevel({}, null, false), "info");
    assertEquals(selectLogLevel({ verbose: true }, null, false), "debug");
    assertEquals(
      selectLogLevel({ verbose: true, logLevel: "warning" }, null, false),
      "warning",
    );
    assertEquals(
      selectLogLevel({}, markerWithLogLevel("trace"), false),
      "trace",
    );
  });
});

Deno.test("selectLogLevel: quiet and a valid flag win without parsing a bad env or marker value", () => {
  withMockedEnv({ SWAMP_LOG_LEVEL: "bogus" }, () => {
    const marker = markerWithLogLevel("bogus");
    assertEquals(selectLogLevel({ quiet: true }, marker, false), "error");
    assertEquals(selectLogLevel({ logLevel: "DEBUG" }, marker, false), "debug");
  });
});

Deno.test("selectLogLevel: refuses a bad level from any source outside hook mode", () => {
  withMockedEnv({ SWAMP_LOG_LEVEL: undefined }, () => {
    assertThrows(
      () => selectLogLevel({ logLevel: "bogus" }, null, false),
      UserError,
      "for --log-level.",
    );
    assertThrows(
      () => selectLogLevel({}, markerWithLogLevel("bogus"), false),
      UserError,
      "for logLevel in .swamp.yaml.",
    );
  });
  withMockedEnv({ SWAMP_LOG_LEVEL: "bogus" }, () => {
    assertThrows(
      () => selectLogLevel({}, null, false),
      UserError,
      "for SWAMP_LOG_LEVEL.",
    );
  });
});

Deno.test("selectLogLevel: hook mode runs a bad level from any source at the default", () => {
  withMockedEnv({ SWAMP_LOG_LEVEL: undefined }, () => {
    assertEquals(selectLogLevel({ logLevel: "bogus" }, null, true), "info");
    assertEquals(
      selectLogLevel({}, markerWithLogLevel("bogus"), true),
      "info",
    );
  });
  withMockedEnv({ SWAMP_LOG_LEVEL: "bogus" }, () => {
    assertEquals(selectLogLevel({}, null, true), "info");
    assertEquals(selectLogLevel({ verbose: true }, null, true), "debug");
  });
});

Deno.test("isTelemetryDisabledByConfig returns false for null marker", () => {
  assertEquals(isTelemetryDisabledByConfig(null), false);
});

Deno.test("isTelemetryDisabledByConfig returns false when field is absent", () => {
  const marker = {
    swampVersion: "0.1.0",
    initializedAt: "2024-01-01T00:00:00Z",
  };
  assertEquals(isTelemetryDisabledByConfig(marker), false);
});

Deno.test("isTelemetryDisabledByConfig returns false when field is false", () => {
  const marker = {
    swampVersion: "0.1.0",
    initializedAt: "2024-01-01T00:00:00Z",
    telemetryDisabled: false,
  };
  assertEquals(isTelemetryDisabledByConfig(marker), false);
});

Deno.test("isTelemetryDisabledByConfig returns true when field is true", () => {
  const marker = {
    swampVersion: "0.1.0",
    initializedAt: "2024-01-01T00:00:00Z",
    telemetryDisabled: true,
  };
  assertEquals(isTelemetryDisabledByConfig(marker), true);
});

Deno.test("isTelemetryDisabledByEnv returns false when env var is not set", () => {
  withMockedEnv(
    { SWAMP_NO_TELEMETRY: undefined, DO_NOT_TRACK: undefined },
    () => {
      assertEquals(isTelemetryDisabledByEnv(), false);
    },
  );
});

Deno.test("isTelemetryDisabledByEnv returns true when env var is '1'", () => {
  withMockedEnv({ SWAMP_NO_TELEMETRY: "1", DO_NOT_TRACK: undefined }, () => {
    assertEquals(isTelemetryDisabledByEnv(), true);
  });
});

Deno.test("isTelemetryDisabledByEnv returns true when env var is 'true'", () => {
  withMockedEnv({ SWAMP_NO_TELEMETRY: "true", DO_NOT_TRACK: undefined }, () => {
    assertEquals(isTelemetryDisabledByEnv(), true);
  });
});

Deno.test("isTelemetryDisabledByEnv returns false when env var is '0'", () => {
  withMockedEnv({ SWAMP_NO_TELEMETRY: "0", DO_NOT_TRACK: undefined }, () => {
    assertEquals(isTelemetryDisabledByEnv(), false);
  });
});

Deno.test("isTelemetryDisabledByEnv returns false when env var is 'false'", () => {
  withMockedEnv(
    { SWAMP_NO_TELEMETRY: "false", DO_NOT_TRACK: undefined },
    () => {
      assertEquals(isTelemetryDisabledByEnv(), false);
    },
  );
});

Deno.test("isTelemetryDisabledByEnv returns false when env var is ''", () => {
  withMockedEnv({ SWAMP_NO_TELEMETRY: "", DO_NOT_TRACK: undefined }, () => {
    assertEquals(isTelemetryDisabledByEnv(), false);
  });
});

Deno.test("resolveWorkflowsDir returns default 'extensions/workflows' when no config", () => {
  withMockedEnv({ SWAMP_WORKFLOWS_DIR: undefined }, () => {
    const result = resolveWorkflowsDir(null);
    assertEquals(result, "extensions/workflows");
  });
});

Deno.test("resolveWorkflowsDir returns default when marker has no workflowsDir", () => {
  withMockedEnv({ SWAMP_WORKFLOWS_DIR: undefined }, () => {
    const marker = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01T00:00:00Z",
    };
    const result = resolveWorkflowsDir(marker);
    assertEquals(result, "extensions/workflows");
  });
});

Deno.test("resolveWorkflowsDir uses marker.workflowsDir when set", () => {
  withMockedEnv({ SWAMP_WORKFLOWS_DIR: undefined }, () => {
    const marker = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01T00:00:00Z",
      workflowsDir: "custom/workflows/path",
    };
    const result = resolveWorkflowsDir(marker);
    assertEquals(result, "custom/workflows/path");
  });
});

Deno.test("resolveWorkflowsDir env var takes priority over marker.workflowsDir", () => {
  withMockedEnv({ SWAMP_WORKFLOWS_DIR: "/env/var/path" }, () => {
    const marker = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01T00:00:00Z",
      workflowsDir: "custom/workflows/path",
    };
    const result = resolveWorkflowsDir(marker);
    assertEquals(result, "/env/var/path");
  });
});

Deno.test("resolveWorkflowsDir env var takes priority over default", () => {
  withMockedEnv({ SWAMP_WORKFLOWS_DIR: "env/workflows" }, () => {
    const result = resolveWorkflowsDir(null);
    assertEquals(result, "env/workflows");
  });
});

Deno.test("isLocalhostUrl returns true for http://localhost", () => {
  assertEquals(isLocalhostUrl("http://localhost"), true);
});

Deno.test("isLocalhostUrl returns true for http://localhost:3000", () => {
  assertEquals(isLocalhostUrl("http://localhost:3000"), true);
});

Deno.test("isLocalhostUrl returns true for http://127.0.0.1:3000", () => {
  assertEquals(isLocalhostUrl("http://127.0.0.1:3000"), true);
});

Deno.test("isLocalhostUrl returns true for http://[::1]:3000", () => {
  assertEquals(isLocalhostUrl("http://[::1]:3000"), true);
});

Deno.test("isLocalhostUrl returns false for https://swamp-club.com", () => {
  assertEquals(isLocalhostUrl("https://swamp-club.com"), false);
});

Deno.test("isLocalhostUrl returns false for https://example.com", () => {
  assertEquals(isLocalhostUrl("https://example.com"), false);
});

Deno.test("isLocalhostUrl returns false for invalid URL", () => {
  assertEquals(isLocalhostUrl("not-a-url"), false);
});

Deno.test("isLocalhostUrl returns false for empty string", () => {
  assertEquals(isLocalhostUrl(""), false);
});

Deno.test("resolveTelemetryEndpoint returns marker endpoint when set", () => {
  const result = resolveTelemetryEndpoint(
    "https://custom.endpoint",
    "http://localhost:3000",
  );
  assertEquals(result, "https://custom.endpoint");
});

Deno.test("resolveTelemetryEndpoint returns localhost endpoint when auth serverUrl is localhost", () => {
  const result = resolveTelemetryEndpoint(undefined, "http://localhost:3000");
  assertEquals(result, "http://localhost:8080");
});

Deno.test("resolveTelemetryEndpoint returns default when auth serverUrl is remote", () => {
  const result = resolveTelemetryEndpoint(
    undefined,
    "https://swamp-club.com",
  );
  assertEquals(result, "https://telemetry.swamp-club.com");
});

Deno.test("resolveTelemetryEndpoint returns default when auth serverUrl is null", () => {
  const result = resolveTelemetryEndpoint(undefined, null);
  assertEquals(result, "https://telemetry.swamp-club.com");
});

Deno.test("resolveTelemetryEndpoint env override wins over marker and auto-detect", () => {
  const result = resolveTelemetryEndpoint(
    "https://marker.endpoint",
    "http://localhost:3000",
    "http://telemetry:8080",
  );
  assertEquals(result, "http://telemetry:8080");
});

Deno.test("resolveTelemetryEndpoint routes a remote-server (container) run when env is set", () => {
  const result = resolveTelemetryEndpoint(
    undefined,
    "http://app:5173",
    "http://telemetry:8080",
  );
  assertEquals(result, "http://telemetry:8080");
});

Deno.test("resolveTelemetryEndpoint ignores an empty env override", () => {
  const result = resolveTelemetryEndpoint("https://marker.endpoint", null, "");
  assertEquals(result, "https://marker.endpoint");
});

Deno.test("isUpdateCheckDisabledByEnv returns false when env var is not set", () => {
  withMockedEnv({ SWAMP_NO_UPDATE_CHECK: undefined }, () => {
    assertEquals(isUpdateCheckDisabledByEnv(), false);
  });
});

Deno.test("isUpdateCheckDisabledByEnv returns true when env var is '1'", () => {
  withMockedEnv({ SWAMP_NO_UPDATE_CHECK: "1" }, () => {
    assertEquals(isUpdateCheckDisabledByEnv(), true);
  });
});

Deno.test("isUpdateCheckDisabledByEnv returns true when env var is 'true'", () => {
  withMockedEnv({ SWAMP_NO_UPDATE_CHECK: "true" }, () => {
    assertEquals(isUpdateCheckDisabledByEnv(), true);
  });
});

Deno.test("isUpdateCheckDisabledByEnv returns false when env var is '0'", () => {
  withMockedEnv({ SWAMP_NO_UPDATE_CHECK: "0" }, () => {
    assertEquals(isUpdateCheckDisabledByEnv(), false);
  });
});

Deno.test("isUpdateCheckDisabledByEnv returns false when env var is 'false'", () => {
  withMockedEnv({ SWAMP_NO_UPDATE_CHECK: "false" }, () => {
    assertEquals(isUpdateCheckDisabledByEnv(), false);
  });
});

Deno.test("isUpdateCheckDisabledByEnv returns false when env var is ''", () => {
  withMockedEnv({ SWAMP_NO_UPDATE_CHECK: "" }, () => {
    assertEquals(isUpdateCheckDisabledByEnv(), false);
  });
});

Deno.test("commandNeedsLoaderSetup returns false for empty args (bare swamp)", () => {
  assertEquals(commandNeedsLoaderSetup([]), false);
});

Deno.test("commandNeedsLoaderSetup returns false for a cross-workspace behavior or workflow search", () => {
  for (
    const args of [
      ["behavior", "search", "--all-workspaces"],
      ["behavior", "search", "aws", "--workspace", "infra"],
      ["behavior", "search", "--workspace=infra"],
      ["behavior", "list", "--all-workspaces"],
      ["behaviour", "search", "--all-workspaces"],
      ["behaviour", "list", "--workspace=infra"],
      ["model", "search", "--workspace", "infra", "--json"],
      ["model", "list", "--workspace=infra"],
      ["workflow", "search", "--all-workspaces"],
      ["workflow", "search", "deploy", "--workspace", "infra"],
      ["workflow", "search", "--workspace=infra"],
      ["workflow", "search", "--workspace", "infra", "--json"],
      ["workflow", "list", "--all-workspaces"],
      ["workflow", "list", "--workspace=infra"],
    ]
  ) {
    assertEquals(commandNeedsLoaderSetup(args), false, args.join(" "));
  }
});

Deno.test("commandNeedsLoaderSetup still sets up loaders for a current-repo search", () => {
  assertEquals(commandNeedsLoaderSetup(["behavior", "search", "aws"]), true);
  assertEquals(commandNeedsLoaderSetup(["model", "search", "--all"]), true);
  assertEquals(
    commandNeedsLoaderSetup(["behavior", "get", "x", "--workspace", "infra"]),
    true,
  );
  assertEquals(commandNeedsLoaderSetup(["workflow", "search", "deploy"]), true);
  assertEquals(commandNeedsLoaderSetup(["workflow", "list"]), true);
  assertEquals(
    commandNeedsLoaderSetup(["workflow", "get", "x", "--workspace", "infra"]),
    true,
  );
  assertEquals(
    commandNeedsLoaderSetup(["workflow", "run", "x", "--workspace", "infra"]),
    true,
  );
});

Deno.test("commandNeedsLoaderSetup returns false for help", () => {
  assertEquals(commandNeedsLoaderSetup(["help"]), false);
});

Deno.test("commandNeedsLoaderSetup returns false for version", () => {
  assertEquals(commandNeedsLoaderSetup(["version"]), false);
});

Deno.test("commandNeedsLoaderSetup returns false for completions subcommand", () => {
  assertEquals(commandNeedsLoaderSetup(["completions", "bash"]), false);
});

Deno.test("commandNeedsLoaderSetup returns false for init", () => {
  assertEquals(commandNeedsLoaderSetup(["init"]), false);
});

Deno.test("commandNeedsLoaderSetup returns false for update", () => {
  assertEquals(commandNeedsLoaderSetup(["update"]), false);
});

Deno.test("commandNeedsLoaderSetup returns false for auth", () => {
  assertEquals(commandNeedsLoaderSetup(["auth"]), false);
});

Deno.test("commandNeedsLoaderSetup returns false for telemetry", () => {
  assertEquals(commandNeedsLoaderSetup(["telemetry"]), false);
});

Deno.test("commandNeedsLoaderSetup returns false for issue", () => {
  assertEquals(commandNeedsLoaderSetup(["issue"]), false);
});

Deno.test("commandNeedsLoaderSetup returns true for model command", () => {
  assertEquals(commandNeedsLoaderSetup(["model", "create"]), true);
});

Deno.test("commandNeedsLoaderSetup returns true for workflow command", () => {
  assertEquals(commandNeedsLoaderSetup(["workflow", "run"]), true);
});

Deno.test("commandNeedsLoaderSetup returns true for data command", () => {
  assertEquals(commandNeedsLoaderSetup(["data", "list"]), true);
});

Deno.test("commandNeedsLoaderSetup returns false for version with global flags", () => {
  assertEquals(commandNeedsLoaderSetup(["--json", "version"]), false);
});

Deno.test("commandNeedsLoaderSetup returns false for audit record (hook command)", () => {
  assertEquals(
    commandNeedsLoaderSetup(["audit", "record", "--from-hook"]),
    false,
  );
});

Deno.test("commandNeedsLoaderSetup returns true for audit (timeline viewer)", () => {
  assertEquals(commandNeedsLoaderSetup(["audit"]), true);
});

Deno.test("commandNeedsLoaderSetup returns true for model type search with global flags", () => {
  assertEquals(
    commandNeedsLoaderSetup(["--json", "model", "type", "search", "aws"]),
    true,
  );
});

Deno.test("isDispatchRunnerCommand: true only for worker exec-dispatch", () => {
  assertEquals(
    isDispatchRunnerCommand(extractCommandInfo(["worker", "exec-dispatch"])),
    true,
  );
  assertEquals(
    isDispatchRunnerCommand(extractCommandInfo(["worker", "connect"])),
    false,
  );
  assertEquals(
    isDispatchRunnerCommand(extractCommandInfo(["audit", "record"])),
    false,
  );
});

Deno.test("isHookCommand: returns true for audit record --from-hook", () => {
  assertEquals(
    isHookCommand(extractCommandInfo(["audit", "record", "--from-hook"])),
    true,
  );
});

Deno.test("isHookCommand: returns true for audit record with --tool and --repo-dir", () => {
  assertEquals(
    isHookCommand(
      extractCommandInfo([
        "audit",
        "record",
        "--from-hook",
        "--tool",
        "cursor",
        "--repo-dir",
        "/tmp/repo",
      ]),
    ),
    true,
  );
});

Deno.test("isHookCommand: returns false for audit timeline viewer", () => {
  assertEquals(
    isHookCommand(extractCommandInfo(["audit"])),
    false,
  );
});

Deno.test("isHookCommand: returns false for model command", () => {
  assertEquals(
    isHookCommand(extractCommandInfo(["model", "create"])),
    false,
  );
});

Deno.test("isHookCommand: returns false for empty args", () => {
  assertEquals(
    isHookCommand(extractCommandInfo([])),
    false,
  );
});

const missingPulledWarning: DeferredWarning = {
  kind: "extensions",
  file: "models/upstream_extensions.json",
  error:
    "3 pulled extension(s) have missing source files: @foo/bar, @baz/qux, @a/b (e.g. .swamp/pulled-extensions/models/@foo/bar/mod.ts). Run 'swamp extension install' to restore them.",
};

const missingHomeWarning: DeferredWarning = {
  kind: "extensions",
  file: "",
  error: "Extension loading is unavailable: no swamp data directory found",
};

const modelWarning: DeferredWarning = {
  kind: "model",
  file: "models/foo.ts",
  error: "Failed to load user model",
};

Deno.test("shouldSuppressMissingExtensionsWarning: suppresses for extension install", () => {
  assertEquals(
    shouldSuppressMissingExtensionsWarning(
      extractCommandInfo(["extension", "install"]),
      missingPulledWarning,
    ),
    true,
  );
});

Deno.test("shouldSuppressMissingExtensionsWarning: suppresses for extension install with flags", () => {
  assertEquals(
    shouldSuppressMissingExtensionsWarning(
      extractCommandInfo(["--json", "extension", "install", "--quiet"]),
      missingPulledWarning,
    ),
    true,
  );
});

Deno.test("shouldSuppressMissingExtensionsWarning: does not suppress for extension pull", () => {
  assertEquals(
    shouldSuppressMissingExtensionsWarning(
      extractCommandInfo(["extension", "pull"]),
      missingPulledWarning,
    ),
    false,
  );
});

Deno.test("shouldSuppressMissingExtensionsWarning: suppresses the stale-version warning for extension install only", () => {
  const stale: DeferredWarning = {
    kind: "extensions",
    file: "/repo/upstream_extensions.json",
    error:
      "1 pulled extension(s) on disk do not match the lockfile version: @a/b (on disk 1, lockfile pins 2). Run 'swamp extension install' to install the pinned versions.",
  };
  assertEquals(
    shouldSuppressMissingExtensionsWarning(
      extractCommandInfo(["extension", "install"]),
      stale,
    ),
    true,
  );
  assertEquals(
    shouldSuppressMissingExtensionsWarning(
      extractCommandInfo(["extension", "pull"]),
      stale,
    ),
    false,
  );
});

Deno.test("shouldSuppressMissingExtensionsWarning: hides the unresolved datastore extension warning during pull and a named update only", () => {
  const datastore: DeferredWarning = {
    kind: "extensions",
    file: "/repo/.swamp/config/upstream_extensions.json",
    error:
      "The pulled extension for the @a/store datastore, @a/store, is 2025.12.01.1 on disk but the lockfile pins 2026.01.01.1, and the datastore cannot be resolved. Run 'swamp extension pull @a/store@2026.01.01.1 --force' to reinstall it; 'swamp extension install' cannot run until the datastore resolves.",
  };
  const hidden = (args: string[]) =>
    shouldSuppressMissingExtensionsWarning(extractCommandInfo(args), datastore);
  assertEquals(hidden(["extension", "pull", "@a/store@2026.01.01.1"]), true);
  assertEquals(hidden(["extension", "update", "@a/store"]), true);
  // a bare update refuses while the base is unresolved, and install cannot run
  assertEquals(hidden(["extension", "update"]), false);
  assertEquals(hidden(["extension", "install"]), false);
  assertEquals(hidden(["model", "method", "run"]), false);
});

Deno.test("shouldSuppressMissingExtensionsWarning: a named update leaves the missing-files warning visible", () => {
  assertEquals(
    shouldSuppressMissingExtensionsWarning(
      extractCommandInfo(["extension", "update", "@a/b"]),
      missingPulledWarning,
    ),
    false,
  );
});

Deno.test("shouldSuppressMissingExtensionsWarning: does not suppress for model run", () => {
  assertEquals(
    shouldSuppressMissingExtensionsWarning(
      extractCommandInfo(["model", "method", "run"]),
      missingPulledWarning,
    ),
    false,
  );
});

Deno.test("shouldSuppressMissingExtensionsWarning: does not suppress missing-home warning during extension install", () => {
  assertEquals(
    shouldSuppressMissingExtensionsWarning(
      extractCommandInfo(["extension", "install"]),
      missingHomeWarning,
    ),
    false,
  );
});

Deno.test("shouldSuppressMissingExtensionsWarning: does not suppress non-extensions warnings", () => {
  assertEquals(
    shouldSuppressMissingExtensionsWarning(
      extractCommandInfo(["extension", "install"]),
      modelWarning,
    ),
    false,
  );
});

Deno.test("resolveAutoResolverLockfilePath: records in the in-repo lockfile on an extension-backed datastore", () => {
  // Registration is keyed by repo path, so a unique path keeps repeats and
  // other tests independent.
  const repoDir = resolve(`repo-${crypto.randomUUID()}`);
  const base = resolve(`cache-${crypto.randomUUID()}`, "config");
  registerManagedConfig(repoDir, true, base, true);
  const marker = (type: string) => ({
    swampVersion: "0.1.0",
    initializedAt: "2024-01-01",
    datastore: { type, managedConfig: true },
  });

  assertPathEquals(
    resolveAutoResolverLockfilePath(
      repoDir,
      marker("@swamp/s3-datastore"),
      () => undefined,
    ),
    managedConfigLockfilePath(repoDir),
  );
  assertPathEquals(
    resolveAutoResolverLockfilePath(
      repoDir,
      marker("filesystem"),
      () => undefined,
    ),
    join(base, "upstream_extensions.json"),
  );
});

Deno.test("defersExtensionCatalog: serve check-config defers the catalog", () => {
  assertEquals(
    defersExtensionCatalog(extractCommandInfo(["serve", "check-config"])),
    true,
  );
  assertEquals(
    defersExtensionCatalog(
      extractCommandInfo(["serve", "check-config", "--auth-mode", "none"]),
    ),
    true,
  );
});

Deno.test("defersExtensionCatalog: serve and other commands open the catalog at startup", () => {
  for (
    const args of [
      ["serve"],
      ["serve", "daemon", "enable"],
      ["model", "type", "search"],
      ["data", "query", "true"],
      ["doctor", "check-config"],
    ]
  ) {
    assertEquals(
      defersExtensionCatalog(extractCommandInfo(args)),
      false,
      args.join(" "),
    );
  }
});

const noEnv = () => undefined;

Deno.test("isThinClientCommand: the --server flag marks a thin client", () => {
  assertEquals(
    isThinClientCommand(
      extractCommandInfo(["model", "get", "x", "--server", "https://s"]),
      noEnv,
    ),
    true,
  );
  assertEquals(
    isThinClientCommand(
      extractCommandInfo(["model", "get", "x", "--server=https://s"]),
      noEnv,
    ),
    true,
  );
});

Deno.test("isThinClientCommand: SWAMP_SERVE_URL and SWAMP_SERVER_URL mark a thin client", () => {
  const info = extractCommandInfo(["model", "get", "x"]);
  assertEquals(
    isThinClientCommand(
      info,
      (n) => n === "SWAMP_SERVE_URL" ? "https://s" : undefined,
    ),
    true,
  );
  assertEquals(
    isThinClientCommand(
      info,
      (n) => n === "SWAMP_SERVER_URL" ? "https://s" : undefined,
    ),
    true,
  );
});

Deno.test("isThinClientCommand: local commands and serve are not thin clients", () => {
  assertEquals(
    isThinClientCommand(extractCommandInfo(["model", "get", "x"]), noEnv),
    false,
  );
  assertEquals(
    isThinClientCommand(
      extractCommandInfo(["serve"]),
      (n) => n === "SWAMP_SERVE_URL" ? "https://s" : undefined,
    ),
    false,
  );
});

Deno.test("isTelemetryDisabledByEnv honours DO_NOT_TRACK like SWAMP_NO_TELEMETRY", () => {
  for (
    const [value, expected] of [
      ["1", true],
      ["true", true],
      ["0", false],
      ["false", false],
      ["", false],
      [undefined, false],
    ] as const
  ) {
    withMockedEnv(
      { SWAMP_NO_TELEMETRY: undefined, DO_NOT_TRACK: value },
      () => {
        assertEquals(
          isTelemetryDisabledByEnv(),
          expected,
          `DO_NOT_TRACK=${value}`,
        );
      },
    );
  }
});

Deno.test("isTelemetryOptedOut: any source opts out and none turns it back on", () => {
  const marker = {
    swampVersion: "0.1.0",
    initializedAt: "2024-01-01T00:00:00Z",
  };
  const optedOutMarker = { ...marker, telemetryDisabled: true };

  const cases = [
    { marker, userDisabled: false, explicit: false, scoped: true, out: false },
    {
      marker: null,
      userDisabled: false,
      explicit: false,
      scoped: true,
      out: false,
    },
    { marker, userDisabled: true, explicit: false, scoped: true, out: true },
    {
      marker: null,
      userDisabled: true,
      explicit: false,
      scoped: false,
      out: true,
    },
    {
      marker: optedOutMarker,
      userDisabled: false,
      explicit: false,
      scoped: true,
      out: true,
    },
    {
      marker: optedOutMarker,
      userDisabled: true,
      explicit: true,
      scoped: true,
      out: true,
    },
    {
      marker: null,
      userDisabled: false,
      explicit: true,
      scoped: true,
      out: true,
    },
    {
      marker: null,
      userDisabled: false,
      explicit: true,
      scoped: false,
      out: false,
    },
    { marker, userDisabled: false, explicit: true, scoped: true, out: false },
  ];
  for (const c of cases) {
    assertEquals(
      isTelemetryOptedOut({
        marker: c.marker,
        userDisabled: c.userDisabled,
        explicitRepoDir: c.explicit,
        repoScoped: c.scoped,
      }),
      c.out,
      JSON.stringify(c),
    );
  }
});

Deno.test("isRepoScopedCommand: repo-less commands and repo init are not repo-scoped", () => {
  assertEquals(
    isRepoScopedCommand({ command: "model", subcommand: "run" }),
    true,
  );
  assertEquals(
    isRepoScopedCommand({ command: "repo", subcommand: "upgrade" }),
    true,
  );
  assertEquals(
    isRepoScopedCommand({ command: "repo", subcommand: "init" }),
    false,
  );
  assertEquals(isRepoScopedCommand({ command: "init" }), false);
  for (
    const command of [
      "auth",
      "config",
      "issue",
      "subscription",
      "inbox",
      "telemetry",
      "update",
      "start",
    ]
  ) {
    assertEquals(isRepoScopedCommand({ command }), false, command);
  }
});

Deno.test("isTelemetryOptOutInvocation: only config set telemetry.collection disabled", () => {
  const configSet = { command: "config", subcommand: "set" };
  assertEquals(
    isTelemetryOptOutInvocation(configSet, [
      "config",
      "set",
      "telemetry.collection",
      "disabled",
    ]),
    true,
  );
  assertEquals(
    isTelemetryOptOutInvocation(configSet, [
      "config",
      "set",
      "telemetry.collection",
      "enabled",
    ]),
    false,
  );
  assertEquals(
    isTelemetryOptOutInvocation(configSet, [
      "config",
      "set",
      "update.auto",
      "disabled",
    ]),
    false,
  );
  assertEquals(
    isTelemetryOptOutInvocation({ command: "config", subcommand: "get" }, [
      "config",
      "get",
      "telemetry.collection",
    ]),
    false,
  );
});

Deno.test("isTelemetryExemptCommand: true for every completions invocation", () => {
  for (
    const args of [
      ["completions", "zsh"],
      ["completions", "bash"],
      ["completions", "fish"],
      ["completions", "powershell"],
      ["completions", "complete", "model"],
      ["--no-color", "completions", "zsh"],
    ]
  ) {
    assertEquals(
      isTelemetryExemptCommand(extractCommandInfo(args)),
      true,
      args.join(" "),
    );
  }
});

Deno.test("isTelemetryExemptCommand: false for other commands", () => {
  for (
    const args of [
      [],
      ["config", "set", "telemetry.collection", "enabled"],
      ["version"],
      ["behavior", "run", "my-model", "start"],
    ]
  ) {
    assertEquals(
      isTelemetryExemptCommand(extractCommandInfo(args)),
      false,
      args.join(" "),
    );
  }
});

Deno.test("assertModelsDirEnvConsistent: refuses SWAMP_MODELS_DIR and SWAMP_BEHAVIORS_DIR naming different directories", () => {
  withMockedEnv(
    { SWAMP_MODELS_DIR: "env/models", SWAMP_BEHAVIORS_DIR: "env/behaviors" },
    () => {
      const error = assertThrows(
        () => assertModelsDirEnvConsistent(),
        UserError,
      );
      assertEquals(
        error.message.includes("SWAMP_MODELS_DIR") &&
          error.message.includes("SWAMP_BEHAVIORS_DIR"),
        true,
      );
    },
  );
});

Deno.test("assertModelsDirEnvConsistent: accepts one variable, equal values, or empty ones", () => {
  const cases: Array<Record<string, string | undefined>> = [
    { SWAMP_MODELS_DIR: undefined, SWAMP_BEHAVIORS_DIR: undefined },
    { SWAMP_MODELS_DIR: "env/models", SWAMP_BEHAVIORS_DIR: undefined },
    { SWAMP_MODELS_DIR: undefined, SWAMP_BEHAVIORS_DIR: "env/behaviors" },
    { SWAMP_MODELS_DIR: "same", SWAMP_BEHAVIORS_DIR: "same" },
    { SWAMP_MODELS_DIR: "", SWAMP_BEHAVIORS_DIR: "env/behaviors" },
  ];
  for (const env of cases) {
    withMockedEnv(env, () => assertModelsDirEnvConsistent());
  }
});

Deno.test("isThinClientCommand: a command that runs locally with serve as its datastore upstream is a thin client only with --server (swamp-club#3985)", () => {
  const env = (name: string) =>
    name === "SWAMP_SERVE_URL" ? "http://serve.example.com" : undefined;
  assertEquals(
    isThinClientCommand(extractCommandInfo(["model", "get", "x"]), env, true),
    false,
  );
  assertEquals(
    isThinClientCommand(
      extractCommandInfo(["model", "get", "x", "--server", "https://s"]),
      env,
      true,
    ),
    true,
  );
  assertEquals(
    isThinClientCommand(extractCommandInfo(["model", "get", "x"]), env),
    true,
  );
});

Deno.test("runsLocallyWithServeUpstream: a data-plane command in a format-3 checkout runs locally unless it asks serve to keep a run going with --detach (swamp-club#3985)", () => {
  const marker = {
    swampVersion: "0.1.0",
    initializedAt: "2024-01-01",
    datastore: { type: "filesystem", path: "/ds", format: 3 },
  } as const;
  try {
    withMockedEnv({ SWAMP_DATASTORE: undefined }, () => {
      setServeUpstreamCommandPath(["workflow", "run"]);
      assertEquals(
        runsLocallyWithServeUpstream(
          marker,
          extractCommandInfo(["workflow", "run", "wf"]),
        ),
        true,
      );
      assertEquals(
        runsLocallyWithServeUpstream(
          marker,
          extractCommandInfo(["workflow", "run", "wf", "--detach"]),
        ),
        false,
      );
      assertEquals(
        runsLocallyWithServeUpstream(
          { ...marker, datastore: { type: "filesystem", path: "/ds" } },
          extractCommandInfo(["workflow", "run", "wf"]),
        ),
        false,
      );
    });
  } finally {
    resetServeUpstreamCommandPath();
  }
});

Deno.test("runsLocallyWithServeUpstream: extension install and pull run in a format-3 checkout; only an explicit --server sends them to serve (swamp-club#4281)", () => {
  const marker = {
    swampVersion: "0.1.0",
    initializedAt: "2024-01-01",
    datastore: { type: "filesystem", path: "/ds", format: 3 },
    serverAddress: "https://serve.example:9090",
  } as const;
  const env = (name: string) =>
    name === "SWAMP_SERVER_URL" ? "https://serve.example:9090" : undefined;
  try {
    withMockedEnv({ SWAMP_DATASTORE: undefined }, () => {
      for (const sub of ["pull", "install"]) {
        setServeUpstreamCommandPath(["extension", sub]);
        const local = extractCommandInfo(["extension", sub, "@a/b"]);
        const runsLocally = runsLocallyWithServeUpstream(marker, local);
        assertEquals(runsLocally, true, sub);
        assertEquals(isThinClientCommand(local, env, runsLocally), false, sub);
        const explicit = extractCommandInfo([
          "extension",
          sub,
          "@a/b",
          "--server",
          "https://serve.example:9090",
        ]);
        assertEquals(
          isThinClientCommand(
            explicit,
            env,
            runsLocallyWithServeUpstream(marker, explicit),
          ),
          true,
          sub,
        );
      }
    });
  } finally {
    resetServeUpstreamCommandPath();
  }
});

async function withRepoDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_test_" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

const pulledFile = (name: string) =>
  `.swamp/pulled-extensions/${name}/manifest.yaml`;

Deno.test("checkPulledExtensionsOnDisk: warns for a shared entry gone from disk, naming install", async () => {
  await withRepoDir(async (dir) => {
    const lockfile = join(dir, "upstream_extensions.json");
    await Deno.writeTextFile(
      lockfile,
      JSON.stringify({
        "@a/gone": {
          version: "1",
          pulledAt: "x",
          files: [pulledFile("@a/gone")],
        },
        "@a/outside": {
          version: "1",
          pulledAt: "x",
          files: ["../outside-the-repo/x.ts"],
        },
      }),
    );
    const warnings: DeferredWarning[] = [];

    await checkPulledExtensionsOnDisk(
      dir,
      lockfile,
      undefined,
      (w) => warnings.push(w),
    );

    assertEquals(warnings, [{
      kind: "extensions",
      file: lockfile,
      error:
        "1 pulled extension(s) have missing source files: @a/gone (e.g. .swamp/pulled-extensions/@a/gone/manifest.yaml). Run 'swamp extension install' to restore them.",
    }]);
  });
});

Deno.test("checkPulledExtensionsOnDisk: a shared entry gone from disk awaits the auto-resolver when a transitional lockfile exists", async () => {
  await withRepoDir(async (dir) => {
    const lockfile = join(dir, "cache", "upstream_extensions.json");
    const local = join(dir, ".swamp", "config", "upstream_extensions.json");
    await Deno.mkdir(join(dir, "cache"), { recursive: true });
    await Deno.writeTextFile(
      lockfile,
      JSON.stringify({
        "@a/gone": {
          version: "1",
          pulledAt: "x",
          files: [pulledFile("@a/gone")],
        },
      }),
    );
    const warnings: DeferredWarning[] = [];

    await checkPulledExtensionsOnDisk(
      dir,
      lockfile,
      local,
      (w) => warnings.push(w),
    );

    assertEquals(warnings, []);
  });
});

async function writePulledManifest(
  dir: string,
  name: string,
  version: string,
): Promise<void> {
  const path = join(dir, pulledFile(name));
  await Deno.mkdir(join(path, ".."), { recursive: true });
  await Deno.writeTextFile(path, `name: '${name}'\nversion: ${version}\n`);
}

Deno.test("checkPulledExtensionsOnDisk: warns for a shared entry whose on-disk version differs from the pin, naming install and both versions", async () => {
  await withRepoDir(async (dir) => {
    const lockfile = join(dir, "upstream_extensions.json");
    await writePulledManifest(dir, "@a/stale", "2026.05.26.1");
    await writePulledManifest(dir, "@a/current", "2026.10.23.1");
    await Deno.writeTextFile(
      lockfile,
      JSON.stringify({
        "@a/stale": {
          version: "2026.10.23.1",
          pulledAt: "x",
          files: [pulledFile("@a/stale")],
        },
        "@a/current": {
          version: "2026.10.23.1",
          pulledAt: "x",
          files: [pulledFile("@a/current")],
        },
      }),
    );
    const warnings: DeferredWarning[] = [];

    await checkPulledExtensionsOnDisk(
      dir,
      lockfile,
      undefined,
      (w) => warnings.push(w),
    );

    assertEquals(warnings, [{
      kind: "extensions",
      file: lockfile,
      error:
        "1 pulled extension(s) on disk do not match the lockfile version: @a/stale (on disk 2026.05.26.1, lockfile pins 2026.10.23.1). Run 'swamp extension install' to install the pinned versions.",
    }]);
  });
});

Deno.test("checkPulledExtensionsOnDisk: an auto-resolved entry with a stale version names the paths to remove, not install", async () => {
  await withRepoDir(async (dir) => {
    const lockfile = join(dir, "cache", "upstream_extensions.json");
    const local = join(dir, ".swamp", "config", "upstream_extensions.json");
    await Deno.mkdir(join(dir, "cache"), { recursive: true });
    await Deno.mkdir(join(dir, ".swamp", "config"), { recursive: true });
    await writePulledManifest(dir, "@a/auto", "2026.05.26.1");
    await Deno.writeTextFile(lockfile, JSON.stringify({}));
    await Deno.writeTextFile(
      local,
      JSON.stringify({
        "@a/auto": {
          version: "2026.10.23.1",
          pulledAt: "x",
          files: [pulledFile("@a/auto")],
        },
      }),
    );
    const warnings: DeferredWarning[] = [];

    await checkPulledExtensionsOnDisk(
      dir,
      lockfile,
      local,
      (w) => warnings.push(w),
    );

    assertEquals(warnings.length, 1);
    assertEquals(warnings[0].file, local);
    assertStringIncludes(
      warnings[0].error,
      "1 auto-resolved extension(s) on disk do not match the lockfile version: @a/auto (on disk 2026.05.26.1, lockfile pins 2026.10.23.1).",
    );
    assertStringIncludes(warnings[0].error, "the auto-resolver reinstalls it");
    assertEquals(warnings[0].error.includes("swamp extension install"), false);
  });
});

Deno.test("checkPulledExtensionsOnDisk: one call reports both missing files and a stale version", async () => {
  await withRepoDir(async (dir) => {
    const lockfile = join(dir, "upstream_extensions.json");
    await writePulledManifest(dir, "@a/stale", "2026.05.26.1");
    await Deno.writeTextFile(
      lockfile,
      JSON.stringify({
        "@a/stale": {
          version: "2026.10.23.1",
          pulledAt: "x",
          files: [
            pulledFile("@a/stale"),
            ".swamp/pulled-extensions/@a/stale/models/m.ts",
          ],
        },
      }),
    );
    const warnings: DeferredWarning[] = [];

    await checkPulledExtensionsOnDisk(
      dir,
      lockfile,
      undefined,
      (w) => warnings.push(w),
    );

    assertEquals(warnings.map((w) => w.error.split(":")[0]), [
      "1 pulled extension(s) have missing source files",
      "1 pulled extension(s) on disk do not match the lockfile version",
    ]);
  });
});

Deno.test("checkPulledExtensionsOnDisk: an unreadable lockfile reports nothing and does not throw", async () => {
  await withRepoDir(async (dir) => {
    const lockfile = join(dir, "upstream_extensions.json");
    await Deno.writeTextFile(lockfile, "{ not json");
    const warnings: DeferredWarning[] = [];

    await checkPulledExtensionsOnDisk(
      dir,
      lockfile,
      undefined,
      (w) => warnings.push(w),
    );

    assertEquals(warnings, []);
  });
});

Deno.test("commandNeedsLoaderSetup: of the workspace commands only promote loads extensions", () => {
  assertEquals(
    commandNeedsLoaderSetup(["workspace", "promote", "edge"]),
    true,
  );
  assertEquals(
    commandNeedsLoaderSetup(["--json", "workspace", "promote", "edge"]),
    true,
  );
  for (const sub of ["create", "import", "list", "get", "remove"]) {
    assertEquals(commandNeedsLoaderSetup(["workspace", sub, "edge"]), false);
  }
  assertEquals(commandNeedsLoaderSetup(["workspace"]), false);
});

Deno.test("isThinClientCommand: workspace promote is never one, whatever names a server", () => {
  const info = extractCommandInfo([
    "workspace",
    "promote",
    "edge",
    "--server",
    "https://host",
  ]);
  assertEquals(isThinClientCommand(info, () => undefined), false);
  assertEquals(isThinClientCommand(info, () => "https://host"), false);
  assertEquals(
    isThinClientCommand(
      extractCommandInfo(["extension", "promote", "--server", "https://host"]),
      () => undefined,
    ),
    true,
  );
});

function recordingLogger(lines: string[]): Logger {
  const warn = (strings: TemplateStringsArray, ...values: unknown[]) => {
    lines.push(String.raw({ raw: strings }, ...values));
  };
  return { warn } as unknown as Logger;
}

const DEFERRED: DeferredWarning[] = [
  {
    kind: "extensions",
    file: "",
    error: "1 pulled extension(s) have missing source files",
  },
  { kind: "model", file: "models/a.ts", error: "boom" },
];

Deno.test("emitDeferredWarnings: emits every warning unless hidden", () => {
  const lines: string[] = [];
  emitDeferredWarnings(DEFERRED, false, recordingLogger(lines));
  assertEquals(lines, [
    "1 pulled extension(s) have missing source files",
    "Failed to load user behavior models/a.ts: boom",
  ]);
});

Deno.test("emitDeferredWarnings: hidden emits nothing", () => {
  const lines: string[] = [];
  emitDeferredWarnings(DEFERRED, true, recordingLogger(lines));
  assertEquals(lines, []);
});
