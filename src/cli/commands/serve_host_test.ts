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
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import { UserError } from "../../domain/errors.ts";
import type { HostStopReason } from "../../domain/serve/host_record.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import {
  assertPathEquals,
  withMockedEnv,
} from "../../infrastructure/persistence/path_test_helpers.ts";
import { DEFAULT_HOST_YAML } from "../../serve/host/default_host_yaml.ts";
import type { HostShutdownReason } from "../../serve/host/serve_host.ts";
import {
  listeningUrl,
  locateHostConfig,
  serveUntilStopped,
  type StopSignals,
} from "./serve_host.ts";

await initializeLogging({});

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

class FakeSignals implements StopSignals {
  readonly events: string[] = [];
  #listener: (() => void) | null = null;
  #reloadListener: (() => void) | null = null;

  onStop(listener: () => void): () => void {
    this.#listener = listener;
    this.events.push("registered");
    return () => {
      this.#listener = null;
      this.events.push("unregistered");
    };
  }

  onReload(listener: () => void): () => void {
    this.#reloadListener = listener;
    return () => {
      this.#reloadListener = null;
    };
  }

  /** true when a reload listener was still registered to hear it */
  hangUp(): boolean {
    if (this.#reloadListener === null) return false;
    this.#reloadListener();
    return true;
  }

  /** true when a listener was still registered to hear it */
  send(): boolean {
    if (this.#listener === null) return false;
    this.#listener();
    return true;
  }
}

class FakeHost {
  readonly events: string[];
  readonly #finished = Promise.withResolvers<void>();
  readonly #drained = Promise.withResolvers<void>();
  readonly finished = this.#finished.promise;
  readonly #stopRequested = Promise.withResolvers<HostStopReason>();
  readonly stopRequested = this.#stopRequested.promise;
  shutdowns = 0;
  reloads = 0;
  readonly reasons: (HostShutdownReason | undefined)[] = [];

  constructor(events: string[]) {
    this.events = events;
  }

  reload(): void {
    this.reloads++;
  }

  shutdown(reason?: HostShutdownReason): Promise<void> {
    this.shutdowns++;
    this.reasons.push(reason);
    this.events.push("shutdown started");
    return this.#drained.promise.then(() => {
      this.events.push("shutdown finished");
    });
  }

  drain(): void {
    this.#drained.resolve();
  }

  finish(): void {
    this.#finished.resolve();
  }

  requestStop(reason: HostStopReason): void {
    this.#stopRequested.resolve(reason);
  }
}

Deno.test("listeningUrl: brackets an IPv6 listener and leaves the rest as they are", () => {
  assertEquals(listeningUrl("http", "::1", 8080), "http://[::1]:8080");
  assertEquals(listeningUrl("https", "0.0.0.0", 443), "https://0.0.0.0:443");
  assertEquals(listeningUrl("http", "localhost", 80), "http://localhost:80");
  assertEquals(
    new URL(listeningUrl("https", "fe80::1", 8443)).port,
    "8443",
  );
});

Deno.test("locateHostConfig: reads the config dir's host.yaml and keeps state under the data dir", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    await Deno.mkdir(configDir);
    await Deno.writeTextFile(
      join(configDir, "host.yaml"),
      "address: http://a\n",
    );
    const { layout, text } = await withMockedEnv(
      { SWAMP_CONFIG_DIR: configDir, SWAMP_HOME: dataDir },
      () => locateHostConfig(),
    );
    assertEquals(text, "address: http://a\n");
    assertPathEquals(layout.configFile, join(configDir, "host.yaml"));
    assertPathEquals(layout.stateDir, join(dataDir, "host"));
  });
});

Deno.test("locateHostConfig: with no host.yaml in the config dir, creates it with the defaults", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const { layout, text, created } = await withMockedEnv(
      { SWAMP_CONFIG_DIR: configDir, SWAMP_HOME: join(dir, "data") },
      () => locateHostConfig(),
    );
    assertEquals(created, true);
    assertPathEquals(layout.configFile, join(configDir, "host.yaml"));
    assertEquals(text, DEFAULT_HOST_YAML);
    assertEquals(
      await Deno.readTextFile(join(configDir, "host.yaml")),
      DEFAULT_HOST_YAML,
    );
  });
});

Deno.test("locateHostConfig: a host.yaml that cannot be read says so", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    await Deno.mkdir(join(configDir, "host.yaml"), { recursive: true });
    const error = await assertRejects(
      () =>
        withMockedEnv(
          { SWAMP_CONFIG_DIR: configDir, SWAMP_HOME: join(dir, "data") },
          () => locateHostConfig(),
        ),
      UserError,
    );
    assertStringIncludes(error.message, "Cannot read");
  });
});

Deno.test("serveHostCommand: takes no --host-dir", async () => {
  const { serveHostCommand } = await import("./serve_host.ts");
  assertEquals(
    serveHostCommand.getOptions(true).some((o) => o.name === "host-dir"),
    false,
  );
});

Deno.test("serveUntilStopped: a stop request drains the host before the signals are let go", async () => {
  const signals = new FakeSignals();
  const host = new FakeHost(signals.events);
  const serving = serveUntilStopped(host, signals);
  assertEquals(signals.send(), true);
  await waitFor(
    () => signals.events.includes("shutdown started"),
    "the drain to start",
  );
  assertEquals(
    signals.send(),
    true,
    "a second stop during the drain still reaches a listener",
  );
  host.drain();
  await serving;
  assertEquals(host.shutdowns, 1);
  assertEquals(signals.events, [
    "registered",
    "shutdown started",
    "shutdown finished",
    "unregistered",
  ]);
});

Deno.test("serveUntilStopped: a stop request file drains the host with its reason", async () => {
  const signals = new FakeSignals();
  const host = new FakeHost(signals.events);
  host.drain();
  const serving = serveUntilStopped(host, signals);
  host.requestStop("restart");
  await serving;
  assertEquals(host.shutdowns, 1);
  assertEquals(host.reasons, ["restart"]);
  assertEquals(signals.events.at(-1), "unregistered");
});

Deno.test("serveUntilStopped: a detached host whose relay is gone drains as lost, which records no stop", async () => {
  const signals = new FakeSignals();
  const host = new FakeHost(signals.events);
  host.drain();
  const serving = serveUntilStopped(host, signals, Promise.resolve());
  assertEquals(await serving, "lost");
  assertEquals(host.reasons, ["lost"]);
  assertEquals(signals.events.at(-1), "unregistered");
});

Deno.test("serveUntilStopped: a stop signal drains the host as a stop", async () => {
  const signals = new FakeSignals();
  const host = new FakeHost(signals.events);
  host.drain();
  const serving = serveUntilStopped(host, signals);
  assertEquals(signals.send(), true);
  await serving;
  assertEquals(host.reasons, ["stop"]);
});

Deno.test("serveUntilStopped: a host whose listener ends on its own is still shut down", async () => {
  const signals = new FakeSignals();
  const host = new FakeHost(signals.events);
  host.drain();
  const serving = serveUntilStopped(host, signals);
  host.finish();
  await serving;
  assertEquals(host.shutdowns, 1);
  assertEquals(signals.events.at(-1), "unregistered");
});

Deno.test("serveUntilStopped: a reload signal reloads the host without stopping it, and is ignored once the drain starts", async () => {
  const signals = new FakeSignals();
  const host = new FakeHost(signals.events);
  const serving = serveUntilStopped(host, signals);
  assertEquals(signals.hangUp(), true);
  assertEquals(host.reloads, 1);
  assertEquals(host.shutdowns, 0);

  assertEquals(signals.send(), true);
  await waitFor(
    () => signals.events.includes("shutdown started"),
    "the drain to start",
  );
  assertEquals(
    signals.hangUp(),
    true,
    "a reload signal during the drain still reaches a listener",
  );
  assertEquals(host.reloads, 1);
  host.drain();
  await serving;
  assertEquals(signals.hangUp(), false);
});
