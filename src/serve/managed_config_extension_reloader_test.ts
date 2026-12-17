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
import { createManagedConfigExtensionReloader } from "./managed_config_extension_reloader.ts";
import {
  type ExtensionReloadResult,
  withExtensionMutation,
} from "./extension_reload.ts";

const OK: ExtensionReloadResult = { status: "ok", errors: [] };

Deno.test("createManagedConfigExtensionReloader: restores before it reloads, and hands the restore the poller's signal", async () => {
  const order: string[] = [];
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  const reloader = createManagedConfigExtensionReloader({
    restore: (signal) => {
      received = signal;
      order.push("restore");
      return Promise.resolve({ failures: [] });
    },
    reload: () => {
      order.push("reload");
      return Promise.resolve(OK);
    },
  });

  assertEquals(await reloader(controller.signal), OK);
  assertEquals(order, ["restore", "reload"]);
  assertEquals(received, controller.signal);
});

Deno.test("createManagedConfigExtensionReloader: the restore takes its own turn on the extension mutation chain", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => release = resolve);
  const holding = withExtensionMutation(() => held);
  let restored = false;
  const reloader = createManagedConfigExtensionReloader({
    restore: () => {
      restored = true;
      return Promise.resolve({ failures: [] });
    },
    reload: () => Promise.resolve(OK),
  });

  const running = reloader(new AbortController().signal);
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(restored, false);
  release();
  await holding;

  assertEquals(await running, OK);
  assertEquals(restored, true);
});

Deno.test("createManagedConfigExtensionReloader: a failed restore still reloads, and fails with the restore's messages first", async () => {
  let reloads = 0;
  const reloader = createManagedConfigExtensionReloader({
    restore: () =>
      Promise.resolve({ failures: ["Could not restore @t/a@1: offline"] }),
    reload: () => {
      reloads++;
      return Promise.resolve({ status: "failed", errors: ["bundle broke"] });
    },
  });

  assertEquals(await reloader(new AbortController().signal), {
    status: "failed",
    errors: ["Could not restore @t/a@1: offline", "bundle broke"],
  });
  assertEquals(reloads, 1);
});

Deno.test("createManagedConfigExtensionReloader: a failed restore with a good reload is still a failure, so the poller retries it", async () => {
  const reloader = createManagedConfigExtensionReloader({
    restore: () => Promise.reject(new Error("disk full")),
    reload: () => Promise.resolve(OK),
  });

  assertEquals(await reloader(new AbortController().signal), {
    status: "failed",
    errors: ["Could not restore pinned extensions: disk full"],
  });
});

Deno.test("createManagedConfigExtensionReloader: a busy reload stays busy whatever the restore did", async () => {
  const reloader = createManagedConfigExtensionReloader({
    restore: () => Promise.resolve({ failures: ["Could not restore @t/a"] }),
    reload: () =>
      Promise.resolve({
        status: "busy",
        errors: ["Reload already in progress"],
      }),
  });

  assertEquals((await reloader(new AbortController().signal)).status, "busy");
});

Deno.test("createManagedConfigExtensionReloader: a stop during the restore skips the reload and reports busy", async () => {
  const controller = new AbortController();
  let reloads = 0;
  const reloader = createManagedConfigExtensionReloader({
    restore: () => {
      controller.abort();
      return Promise.resolve({ failures: ["Could not restore @t/a: aborted"] });
    },
    reload: () => {
      reloads++;
      return Promise.resolve(OK);
    },
  });

  assertEquals(await reloader(controller.signal), {
    status: "busy",
    errors: [],
  });
  assertEquals(reloads, 0);
});
