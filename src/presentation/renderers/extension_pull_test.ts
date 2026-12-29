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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { createExtensionPullRenderer } from "./extension_pull.ts";
import { ExtensionReplacement } from "../../domain/extensions/extension_replacement.ts";
import type {
  InstallResult,
  PullResult,
} from "../../libswamp/extensions/pull.ts";

await initializeLogging({});

function captureConsole(fn: () => void): string {
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
  };
  const lines: string[] = [];
  const capture = (...args: unknown[]) => {
    lines.push(
      args.map((a) => typeof a === "string" ? a : String(a)).join(" "),
    );
  };
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  try {
    fn();
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
  }
  return lines.join("\n");
}

const FILE = ".swamp/pulled-extensions/@test/ext/models/a.ts";
const SKILL = ".claude/skills/foo";

Deno.test("createExtensionPullRenderer: log mode lists skill dirs apart from overwritten files", () => {
  const renderer = createExtensionPullRenderer("log");
  const out = captureConsole(() => {
    renderer.renderConflicts([FILE, SKILL], [SKILL]);
  });
  assertStringIncludes(out, "already exist and will be overwritten");
  assertStringIncludes(out, "skill directories already exist");
  assertStringIncludes(out, "other files are kept");
  const overwriteSection = out.split("skill directories")[0];
  assertStringIncludes(overwriteSection, FILE);
  assert(!overwriteSection.includes(SKILL));
});

Deno.test("createExtensionPullRenderer: log mode without skill dirs prints only the file list", () => {
  const renderer = createExtensionPullRenderer("log");
  const out = captureConsole(() => {
    renderer.renderConflicts([FILE]);
  });
  assertStringIncludes(out, FILE);
  assert(!out.includes("skill directories"));
});

Deno.test("createExtensionPullRenderer: json mode adds skillDirs only when present", () => {
  const renderer = createExtensionPullRenderer("json");
  const withSkills = JSON.parse(captureConsole(() => {
    renderer.renderConflicts([FILE, SKILL], [SKILL]);
  }));
  assertEquals(withSkills, { conflicts: [FILE, SKILL], skillDirs: [SKILL] });
  const withoutSkills = JSON.parse(captureConsole(() => {
    renderer.renderConflicts([FILE]);
  }));
  assertEquals(withoutSkills, { conflicts: [FILE] });
});

const REPLACEMENT = ExtensionReplacement.create({
  name: "@test/ext",
  current: {
    version: "2026.09.23.1",
    channel: "stable",
    publishedChannel: "stable",
  },
  incoming: {
    version: "2026.10.01.1",
    channel: "stable",
    publishedChannel: "beta",
  },
});

Deno.test("createExtensionPullRenderer: log mode names the extension and the change before the file list", () => {
  const renderer = createExtensionPullRenderer("log");
  const out = captureConsole(() => {
    renderer.renderConflicts([FILE], [], REPLACEMENT);
  });
  const headline =
    "@test/ext: installed 2026.09.23.1 (stable) -> incoming 2026.10.01.1 (beta, following stable)";
  assertStringIncludes(out, headline);
  assertStringIncludes(
    out,
    "Upgrade: 2026.10.01.1 is newer than the installed 2026.09.23.1. Channel change: stable to beta.",
  );
  assert(out.indexOf(headline) < out.indexOf(FILE));
});

Deno.test("createExtensionPullRenderer: log mode states a replacement and an unopted pre-release", () => {
  const renderer = createExtensionPullRenderer("log");
  const out = captureConsole(() => {
    renderer.renderReplacement(REPLACEMENT);
    renderer.renderUnoptedPrerelease({
      name: "@test/ext",
      version: "2026.10.01.1",
      publishedChannel: "beta",
      parent: null,
    });
  });
  assertStringIncludes(
    out,
    "-> incoming 2026.10.01.1 (beta, following stable)",
  );
  assertStringIncludes(
    out,
    "@test/ext@2026.10.01.1 is a beta release, and --channel was not passed",
  );
});

Deno.test("createExtensionPullRenderer: json mode puts the replacement on the conflict document", () => {
  const renderer = createExtensionPullRenderer("json");
  const doc = JSON.parse(captureConsole(() => {
    renderer.renderConflicts([FILE], [], REPLACEMENT);
  }));
  assertEquals(doc, {
    name: "@test/ext",
    current: {
      version: "2026.09.23.1",
      channel: "stable",
      publishedChannel: "stable",
    },
    incoming: {
      version: "2026.10.01.1",
      channel: "stable",
      publishedChannel: "beta",
    },
    change: "upgrade",
    channelChanged: true,
    conflicts: [FILE],
  });
});

Deno.test("createExtensionPullRenderer: json mode prints nothing for a replacement or a pre-release notice", () => {
  const renderer = createExtensionPullRenderer("json");
  const out = captureConsole(() => {
    renderer.renderReplacement(REPLACEMENT);
    renderer.renderUnoptedPrerelease({
      name: "@test/ext",
      version: "2026.10.01.1",
      publishedChannel: "beta",
      parent: null,
    });
  });
  assertEquals(out, "");
});

function installResult(overrides: Partial<InstallResult>): InstallResult {
  return {
    name: "@test/ext",
    version: "2026.10.01.1",
    description: undefined,
    extractedFiles: [],
    integrityStatus: "verified",
    repository: undefined,
    platforms: [],
    safetyWarnings: [],
    binaries: [],
    conflicts: [],
    missingSourceFiles: [],
    hasSkills: false,
    hasSkillScripts: false,
    skillFiles: [],
    dependencies: [],
    dependencyResults: [],
    extendsTypes: [],
    pruned: [],
    createdPaths: [],
    ...overrides,
  };
}

async function firstJsonDocument(result: InstallResult): Promise<unknown> {
  const renderer = createExtensionPullRenderer("json");
  const docs: string[] = [];
  const original = console.log;
  console.log = (msg: string) => docs.push(msg);
  try {
    await renderer.handlers().installed({ kind: "installed", data: result });
  } finally {
    console.log = original;
  }
  return JSON.parse(docs[0]);
}

Deno.test("createExtensionPullRenderer: json mode reports what an install replaced", async () => {
  assertEquals(
    await firstJsonDocument(installResult({
      channel: "stable",
      publishedChannel: "beta",
      previous: REPLACEMENT.current,
      change: "upgrade",
      channelChanged: true,
    })),
    {
      name: "@test/ext",
      version: "2026.10.01.1",
      channel: "stable",
      publishedChannel: "beta",
      previous: {
        version: "2026.09.23.1",
        channel: "stable",
        publishedChannel: "stable",
      },
      change: "upgrade",
      channelChanged: true,
    },
  );
});

Deno.test("createExtensionPullRenderer: json mode reports a first install with previous null and no change", async () => {
  assertEquals(
    await firstJsonDocument(installResult({
      channel: "stable",
      publishedChannel: "stable",
      previous: null,
    })),
    {
      name: "@test/ext",
      version: "2026.10.01.1",
      channel: "stable",
      publishedChannel: "stable",
      previous: null,
    },
  );
});

const PULLED: InstallResult = {
  name: "@test/ext",
  version: "2026.10.01.1",
  description: undefined,
  extractedFiles: [],
  integrityStatus: "verified",
  repository: undefined,
  platforms: [],
  safetyWarnings: [],
  binaries: [],
  conflicts: [],
  missingSourceFiles: [],
  hasSkills: false,
  hasSkillScripts: false,
  skillFiles: [],
  dependencies: ["@test/a", "@test/b"],
  dependencyResults: [],
  extendsTypes: [],
  pruned: [],
  createdPaths: [],
};
const MISSING = [
  {
    name: "@test/a",
    version: "2026.01.01.1",
    state: "absent" as const,
    remedy: "install" as const,
  },
  {
    name: "@test/b",
    version: "2026.01.02.1",
    state: "truncated" as const,
    remedy: "install" as const,
  },
];

function completed(mode: "log" | "json", missing?: typeof MISSING): string {
  return captureConsole(() => {
    createExtensionPullRenderer(mode).handlers().completed({
      kind: "completed",
      data: PULLED,
      ...(missing && { missingDependencies: missing }),
    });
  });
}

Deno.test("createExtensionPullRenderer: log mode ends by naming missing dependencies and the command that restores them", () => {
  const plain = completed("log");
  for (
    const [missing, words] of [
      [MISSING, "2 dependencies of"],
      [MISSING.slice(0, 1), "1 dependency of"],
    ] as const
  ) {
    const out = completed("log", [...missing]);
    const last = out.trimEnd().split("\n").at(-1)!;
    assertStringIncludes(last, words);
    assertStringIncludes(last, "swamp extension install");
    for (const { name } of missing) assertStringIncludes(last, name);
    assert(!plain.includes("swamp extension install"));
  }
});

Deno.test("createExtensionPullRenderer: json mode adds one document for missing dependencies, and nothing without them", () => {
  const plain = completed("json");
  const out = completed("json", MISSING);
  assert(out.startsWith(plain));
  assertEquals(JSON.parse(out.slice(plain.length)), {
    status: "missing_dependencies",
    missingDependencies: MISSING,
  });
});

const DEPENDENCY_UPDATES: PullResult["dependencyUpdates"] = [
  {
    status: "updated",
    name: "@test/dep",
    previousVersion: "2026.09.01.1",
    newVersion: "2026.10.01.1",
  },
  {
    status: "failed",
    name: "@test/other",
    installedVersion: "2026.09.01.1",
    error: "Update failed: integrity check failed",
  },
];

Deno.test("createExtensionPullRenderer: log mode states each dependency upgrade and failure", async () => {
  const renderer = createExtensionPullRenderer("log");
  let completed: Promise<void> | void = undefined;
  const out = captureConsole(() => {
    completed = renderer.handlers().completed({
      kind: "completed",
      data: { ...installResult({}), dependencyUpdates: DEPENDENCY_UPDATES },
    });
  });
  await completed;
  assertStringIncludes(out, "Updated dependency");
  assertStringIncludes(out, "@test/dep");
  assertStringIncludes(out, "2026.10.01.1");
  assertStringIncludes(out, "@test/other");
  assertStringIncludes(out, "integrity check failed");
});

Deno.test("createExtensionPullRenderer: log mode says why an available dependency upgrade was not applied", async () => {
  const renderer = createExtensionPullRenderer("log");
  let completed: Promise<void> | void = undefined;
  const out = captureConsole(() => {
    completed = renderer.handlers().completed({
      kind: "completed",
      data: {
        ...installResult({}),
        dependencyUpdates: [{
          status: "update_available",
          name: "@test/dep",
          installedVersion: "2026.09.01.1",
          latestVersion: "2026.10.01.1",
          reason: "its upgrade would overwrite existing files",
        }],
      },
    });
  });
  await completed;
  assertStringIncludes(out, "@test/dep");
  assertStringIncludes(out, "2026.10.01.1");
  assertStringIncludes(out, "not applied");
  assertStringIncludes(out, "its upgrade would overwrite existing files");
});

Deno.test("createExtensionPullRenderer: log mode states a held dependency and each pin the pull broke", async () => {
  const renderer = createExtensionPullRenderer("log");
  let completed: Promise<void> | void = undefined;
  const out = captureConsole(() => {
    completed = renderer.handlers().completed({
      kind: "completed",
      data: {
        ...installResult({}),
        dependencyUpdates: [{
          status: "held",
          name: "@test/shared",
          installedVersion: "2026.09.01.1",
          latestVersion: "2026.10.01.1",
          pinnedBy: [{ by: "@test/u2", version: "2026.09.01.1" }],
          reason: "pinned: @test/u2 pins 2026.09.01.1",
        }],
        pinOverrides: [{ by: "@test/u3", version: "2026.09.01.1" }],
      },
    });
  });
  await completed;
  assertStringIncludes(out, "held at");
  assertStringIncludes(out, "pinned: @test/u2 pins 2026.09.01.1");
  assertStringIncludes(out, "is pinned to");
  assertStringIncludes(out, "@test/u3");
});

Deno.test("createExtensionPullRenderer: json mode emits a pin_overridden document for pins the pull broke", async () => {
  const renderer = createExtensionPullRenderer("json");
  const docs: string[] = [];
  const original = console.log;
  console.log = (msg: string) => docs.push(msg);
  try {
    await renderer.handlers().completed({
      kind: "completed",
      data: {
        ...installResult({}),
        pinOverrides: [{ by: "@test/u3", version: "2026.09.01.1" }],
      },
    });
  } finally {
    console.log = original;
  }
  assertEquals(docs.map((d) => JSON.parse(d)), [{
    status: "pin_overridden",
    name: "@test/ext",
    version: "2026.10.01.1",
    pinnedBy: [{ by: "@test/u3", version: "2026.09.01.1" }],
  }]);
});

Deno.test("createExtensionPullRenderer: unread pins are a warning in log mode and a document in JSON mode", async () => {
  const data: PullResult = {
    ...installResult({}),
    pinsUnknown: ["@test/legacy"],
  };
  let completed: Promise<void> | void = undefined;
  const log = captureConsole(() => {
    completed = createExtensionPullRenderer("log").handlers().completed({
      kind: "completed",
      data,
    });
  });
  await completed;
  assertStringIncludes(log, "pins not read for @test/legacy");
  const docs: string[] = [];
  const original = console.log;
  console.log = (msg: string) => docs.push(msg);
  try {
    await createExtensionPullRenderer("json").handlers().completed({
      kind: "completed",
      data,
    });
  } finally {
    console.log = original;
  }
  assertEquals(docs.map((d) => JSON.parse(d)), [{
    status: "pins_unknown",
    names: ["@test/legacy"],
  }]);
});

Deno.test("createExtensionPullRenderer: json mode emits dependencyUpdates only when the pull upgraded dependencies", async () => {
  const render = async (data: PullResult) => {
    const renderer = createExtensionPullRenderer("json");
    const docs: string[] = [];
    const original = console.log;
    console.log = (msg: string) => docs.push(msg);
    try {
      await renderer.handlers().completed({ kind: "completed", data });
    } finally {
      console.log = original;
    }
    return docs.map((d) => JSON.parse(d));
  };

  const withUpdates = await render({
    ...installResult({}),
    dependencyUpdates: DEPENDENCY_UPDATES,
  });
  assertEquals(withUpdates.at(-1), { dependencyUpdates: DEPENDENCY_UPDATES });

  const without = await render(installResult({}));
  assert(without.every((d) => !("dependencyUpdates" in d)));

  const empty = await render({ ...installResult({}), dependencyUpdates: [] });
  assert(empty.every((d) => !("dependencyUpdates" in d)));
});

Deno.test("createExtensionPullRenderer: log mode shows an upgraded dependency's skill warning", async () => {
  const renderer = createExtensionPullRenderer("log");
  let completed: Promise<void> | void = undefined;
  const out = captureConsole(() => {
    completed = renderer.handlers().completed({
      kind: "completed",
      data: {
        ...installResult({}),
        dependencyUpdates: [DEPENDENCY_UPDATES![0]],
        dependencyUpgrades: [installResult({
          name: "@test/dep",
          hasSkills: true,
          skillFiles: [".claude/skills/dep/SKILL.md"],
        })],
      },
    });
  });
  await completed;
  assertStringIncludes(out, "Updated dependency");
  assertStringIncludes(out, "includes AI agent skills");
  assertStringIncludes(out, ".claude/skills/dep/SKILL.md");
});

Deno.test("createExtensionPullRenderer: json mode emits an upgraded dependency's result with its skill warning", async () => {
  const renderer = createExtensionPullRenderer("json");
  const docs: string[] = [];
  const original = console.log;
  console.log = (msg: string) => docs.push(msg);
  try {
    await renderer.handlers().completed({
      kind: "completed",
      data: {
        ...installResult({}),
        dependencyUpdates: [DEPENDENCY_UPDATES![0]],
        dependencyUpgrades: [installResult({
          name: "@test/dep",
          hasSkills: true,
          skillFiles: [".claude/skills/dep/SKILL.md"],
        })],
      },
    });
  } finally {
    console.log = original;
  }
  const parsed = docs.map((d) => JSON.parse(d));
  assert(
    parsed.some((d) =>
      d.status === "updated_dependency" && d.name === "@test/dep"
    ),
  );
  assert(
    parsed.some((d) =>
      d.skillWarning?.skillFiles?.includes(".claude/skills/dep/SKILL.md")
    ),
  );
});
