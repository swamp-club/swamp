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

import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
  unreachable,
} from "@std/assert";
import { UserError } from "../errors.ts";
import { RefreshHook } from "./refresh_hook.ts";
import { RunVaultAccess, runWithVaultAccess } from "./run_vault_access.ts";
import { SecretBagRegistry } from "./secret_bag_registry.ts";
import {
  LOAD_PURPOSE,
  SecretLoader,
  type SecretRead,
  secretReadKey,
} from "./secret_loader.ts";
import {
  SECRET_NOT_FOUND_CODE,
  SecretNotFoundError,
} from "./secret_not_found_error.ts";
import { checkSecretReference } from "./secret_reference_check.ts";
import { VaultSecretBag } from "./vault_secret_bag.ts";
import { SecretRedactor } from "../secrets/secret_redactor.ts";
import { VaultService } from "./vault_service.ts";

function mockVault(secrets: Record<string, string>) {
  const reads: { key: string; caller?: string }[] = [];
  const service = new class extends VaultService {
    override async get(vaultName: string, key: string, caller?: string) {
      const value = await super.get(vaultName, key, caller);
      reads.push({ key, caller });
      return value;
    }
  }();
  service.registerVault({ name: "v", type: "mock", config: secrets });
  return { service, reads };
}

const loaderOver = (service: VaultService, redacted: string[] = []) =>
  new SecretLoader(
    () => Promise.resolve(service),
    {
      addSecret: (value) => redacted.push(value),
      addShownSecret: () => unreachable(),
    },
  );

Deno.test("SecretLoader.load: reads each reference the data carries once, and only those", async () => {
  const { service, reads } = mockVault({ a: "value-a", b: "value-b" });
  const registry = new SecretBagRegistry();
  const bag = new VaultSecretBag(registry);
  const a1 = bag.addSecret({ vaultName: "v", key: "a" }, "globalArguments.a");
  const a2 = bag.addSecret({ vaultName: "v", key: "a" }, "methods.run.x");
  const b = bag.addSecret({ vaultName: "v", key: "b" }, "methods.other.y");
  const data = bag.addDataSecret("from-data", { vaultName: "v", key: "d" });
  const foreign = `__SWAMP_VSEC_${"f".repeat(32)}_0__`;
  const redacted: string[] = [];

  const view = await loaderOver(service, redacted).load(bag, {
    globalArguments: { a: a1 },
    methods: { run: { x: `${a2} ${data} ${foreign}` } },
  });

  assertEquals(reads, [{ key: "a", caller: LOAD_PURPOSE }]);
  assertEquals(redacted, ["value-a"]);
  assertEquals(
    view.resolveRaw(`${a1} ${a2} ${data} ${foreign}`),
    `value-a value-a from-data ${foreign}`,
  );
  // A reference the data does not carry stays unloaded, and the bag itself
  // is never filled.
  assertThrows(() => view.resolveRaw(b), Error, "was not loaded");
  assertThrows(() => bag.resolveRaw(a1), Error, "was not loaded");
});

Deno.test("SecretLoader.load: with no vault reference to load, the bag is returned and no vault is read", async () => {
  let resolved = 0;
  const loader = new SecretLoader(() => {
    resolved++;
    return Promise.resolve(new VaultService());
  });
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const data = bag.addDataSecret("from-data", { vaultName: "v", key: "d" });
  assertStrictEquals(await loader.load(bag, { run: data }), bag);
  assertEquals(resolved, 0);
});

Deno.test("SecretLoader.load: each call is its own attempt and reads again", async () => {
  const { service, reads } = mockVault({ a: "value-a" });
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const sentinel = bag.addSecret({ vaultName: "v", key: "a" }, "loc");
  const loader = loaderOver(service);
  await loader.load(bag, sentinel);
  await loader.load(bag, sentinel);
  assertEquals(reads.length, 2);
});

Deno.test("SecretLoader.load: a failed read names the vault, the key and the location, never a value", async () => {
  const { service } = mockVault({ other: "other-s3cret" });
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const sentinel = bag.addSecret(
    { vaultName: "v", key: "missing" },
    "methods.run.arguments.cmd",
  );
  const error = await assertRejects(
    () => loaderOver(service).load(bag, sentinel),
    Error,
    "Failed to load secret 'missing' from vault 'v' (at methods.run.arguments.cmd): ",
  );
  assertEquals(error.message.includes("other-s3cret"), false);
});

Deno.test("SecretLoader.load: a missing key keeps the secret_not_found code, naming the reference, with the store's error as cause", async () => {
  const { service } = mockVault({});
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const sentinel = bag.addSecret({ vaultName: "v", key: "gone" }, "loc");
  const error = await assertRejects(
    () => loaderOver(service).load(bag, sentinel),
    SecretNotFoundError,
    "Failed to load secret 'gone' from vault 'v' (at loc): ",
  );
  assertEquals(error.code, SECRET_NOT_FOUND_CODE);
  assertEquals(error.vaultName, "v");
  assertEquals(error.key, "gone");
  assertEquals(error.cause instanceof SecretNotFoundError, true);
});

Deno.test("SecretLoader.load: a load runs under the run's vault access, and a refusal keeps its code", async () => {
  const { service, reads } = mockVault({ a: "value-a" });
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const sentinel = bag.addSecret({ vaultName: "v", key: "a" }, "loc");
  const narrowed = RunVaultAccess.create({
    allowedVaults: ["elsewhere"],
    allowListSource: "deploy",
  });
  await runWithVaultAccess(narrowed, async () => {
    const error = await assertRejects(
      () => loaderOver(service).load(bag, sentinel),
      UserError,
      "Failed to load secret 'a' from vault 'v' (at loc): Reading vault 'v' is refused",
    );
    assertEquals(error.code, "vault_access_denied");
  });
  assertEquals(reads.length, 0);
});

Deno.test("SecretLoader.load: a stale refresh hook refreshes on load, and the existence check leaves it alone", async () => {
  let refreshed = 0;
  const service = new VaultService({
    runCommand: () => {
      refreshed++;
      return Promise.resolve({ success: true, stdout: "fresh\n", stderr: "" });
    },
  });
  const baseDir = await Deno.makeTempDir({ prefix: "swamp-3562-" });
  service.registerVault({
    name: "v",
    type: "local_encryption",
    config: { auto_generate: true, base_dir: baseDir },
  });
  try {
    const key = "TOKEN";
    await service.put("v", key, "stale");
    await service.putRefreshHook("v", key, RefreshHook.create("refresh", 1));

    const registry = new SecretBagRegistry();
    const bag = new VaultSecretBag(registry);
    const reference = { vaultName: "v", key };
    await checkSecretReference(service, reference, {
      registry,
      call: `vault.get('v', '${key}')`,
      location: "loc",
    });
    assertEquals(refreshed, 0);

    const sentinel = bag.addSecret(reference, "loc");
    const view = await loaderOver(service).load(bag, sentinel);
    assertEquals(view.resolveRaw(sentinel), "fresh");
    assertEquals(refreshed, 1);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(baseDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(baseDir, { recursive: true });
    }
  }
});

Deno.test("SecretLoader.load: a data-origin reference loads like a vault reference, once per distinct reference, and a legacy data entry is not read", async () => {
  const { service, reads } = mockVault({ a: "value-a", p: "value-p" });
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const vault = bag.addSecret({ vaultName: "v", key: "a" }, "loc");
  const location =
    "data.latest of model 'db' record r1 version 1 (data.latest), field 'password'";
  const first = bag.addDataReference({ vaultName: "v", key: "p" }, location);
  const second = bag.addDataReference({ vaultName: "v", key: "p" }, location);
  const legacy = bag.addDataSecret("from-data", { vaultName: "v", key: "d" });
  const redacted: string[] = [];
  const text = `${vault} ${first} ${second} ${legacy}`;
  const view = await loaderOver(service, redacted).load(bag, { run: text });
  assertEquals(reads.map((read) => read.key).sort(), ["a", "p"]);
  assertEquals(redacted.sort(), ["value-a", "value-p"]);
  assertEquals(view.resolveRaw(text), "value-a value-p value-p from-data");
  // The bag itself holds only the legacy entry's value, never a loaded one.
  assertEquals(bag.rawValues, ["from-data"]);
  assertThrows(() => bag.resolveRaw(first), Error, "was not loaded");
});

Deno.test("SecretLoader.load: a failed data-origin load names the vault, the key and the record it was read from, never a value", async () => {
  const { service } = mockVault({ other: "other-s3cret" });
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const location =
    "data.latest of model 'db' record r1 version 1 (data.latest), field 'password'";
  const sentinel = bag.addDataReference(
    { vaultName: "v", key: "missing" },
    location,
  );
  const error = await assertRejects(
    () => loaderOver(service).load(bag, sentinel),
    Error,
    `Failed to load secret 'missing' from vault 'v' (at ${location}): `,
  );
  assertEquals(error.message.includes("other-s3cret"), false);
});

Deno.test("SecretLoader.fromSource: hands the source each distinct reference once, in order, and every value it answers joins the redactor", async () => {
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const a1 = bag.addSecret({ vaultName: "v", key: "a" }, "globalArguments.a");
  const b = bag.addDataReference({ vaultName: "w", key: "b" }, "record.field");
  const a2 = bag.addSecret({ vaultName: "v", key: "a" }, "methods.run.x");
  const calls: SecretRead[][] = [];
  const redacted: string[] = [];
  const loader = SecretLoader.fromSource({
    read(reads) {
      calls.push([...reads]);
      return Promise.resolve(
        new Map(reads.map((read) => [
          secretReadKey(read.reference),
          `${read.reference.vaultName}-${read.reference.key}-value`,
        ])),
      );
    },
  }, {
    addSecret: (value) => redacted.push(value),
    addShownSecret: () => unreachable(),
  });

  const view = await loader.load(bag, { x: `${a1} ${b}`, y: [a2] });

  assertEquals(calls, [[
    { reference: { vaultName: "v", key: "a" }, location: "globalArguments.a" },
    { reference: { vaultName: "w", key: "b" }, location: "record.field" },
  ]]);
  assertEquals(redacted, ["v-a-value", "w-b-value"]);
  assertEquals(
    view.resolveRaw(`${a1} ${b} ${a2}`),
    "v-a-value w-b-value v-a-value",
  );
});

Deno.test("SecretLoader.fromSource: a source that answers no value for a reference fails the load naming it, and delivers nothing", async () => {
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const a = bag.addSecret({ vaultName: "v", key: "a" }, "methods.run.x");
  const redacted: string[] = [];
  const loader = SecretLoader.fromSource(
    { read: () => Promise.resolve(new Map()) },
    {
      addSecret: (value) => redacted.push(value),
      addShownSecret: () => unreachable(),
    },
  );
  await assertRejects(
    () => loader.load(bag, { x: a }),
    Error,
    "Failed to load secret 'a' from vault 'v' (at methods.run.x)",
  );
  assertEquals(redacted, []);
});

Deno.test("SecretLoader.load: a value the existence probe kept is delivered once without a read, audited as a load", async () => {
  const deliveries: { key: string; caller: string }[] = [];
  const { service, reads } = mockVault({ a: "value-a" });
  const recording = new class extends VaultService {
    override get(vaultName: string, key: string, caller?: string) {
      return service.get(vaultName, key, caller);
    }
    override async recordDelivery(
      vaultName: string,
      key: string,
      caller: string,
    ) {
      await service.recordDelivery(vaultName, key, caller);
      deliveries.push({ key, caller });
    }
  }();
  const registry = new SecretBagRegistry();
  const bag = new VaultSecretBag(registry);
  const sentinel = bag.addSecret({ vaultName: "v", key: "a" }, "loc");
  registry.holdProbedValue({ vaultName: "v", key: "a" }, "probed-a");
  const redacted: string[] = [];
  const loader = loaderOver(recording, redacted);

  const first = await loader.load(bag, sentinel);
  assertEquals(first.resolveRaw(sentinel), "probed-a");
  assertEquals(reads, []);
  assertEquals(deliveries, [{ key: "a", caller: LOAD_PURPOSE }]);
  assertEquals(redacted, ["probed-a"]);

  // the next attempt reads the vault
  const second = await loader.load(bag, sentinel);
  assertEquals(second.resolveRaw(sentinel), "value-a");
  assertEquals(reads, [{ key: "a", caller: LOAD_PURPOSE }]);
});

Deno.test("SecretLoader.load: a kept value is authorized again at delivery, and a refusal delivers nothing", async () => {
  const { service, reads } = mockVault({ a: "value-a" });
  const registry = new SecretBagRegistry();
  const bag = new VaultSecretBag(registry);
  const sentinel = bag.addSecret({ vaultName: "v", key: "a" }, "loc");
  registry.holdProbedValue({ vaultName: "v", key: "a" }, "probed-a");
  const narrowed = RunVaultAccess.create({
    allowedVaults: ["elsewhere"],
    allowListSource: "deploy",
  });
  await runWithVaultAccess(narrowed, async () => {
    const error = await assertRejects(
      () => loaderOver(service).load(bag, sentinel),
      UserError,
      "Failed to load secret 'a' from vault 'v' (at loc): Reading vault 'v' is refused",
    );
    assertEquals(error.code, "vault_access_denied");
    assertEquals(error.message.includes("probed-a"), false);
  });
  assertEquals(reads.length, 0);
  assertEquals(
    registry.takeProbedValue({ vaultName: "v", key: "a" }),
    undefined,
  );
});

Deno.test("SecretLoader.fromSource: a loader over another source leaves a kept value alone and reads through its source", async () => {
  const registry = new SecretBagRegistry();
  const bag = new VaultSecretBag(registry);
  const reference = { vaultName: "v", key: "a" };
  const sentinel = bag.addSecret(reference, "loc");
  registry.holdProbedValue(reference, "probed-a");
  const asked: SecretRead[] = [];
  const loader = SecretLoader.fromSource({
    read: (reads) => {
      asked.push(...reads);
      return Promise.resolve(
        new Map(reads.map((r) => [secretReadKey(r.reference), "sourced-a"])),
      );
    },
  });
  const view = await loader.load(bag, sentinel);
  assertEquals(view.resolveRaw(sentinel), "sourced-a");
  assertEquals(asked.length, 1);
  assertEquals(registry.takeProbedValue(reference), "probed-a");
});

Deno.test("SecretLoader.scopedTo: a secret is read in the scope only when every place it goes to is held", async () => {
  const { service } = mockVault({ a: "value-a", b: "value-b" });
  let within = false;
  const readWithin: Record<string, boolean> = {};
  const get = service.get.bind(service);
  service.get = (vaultName, key, caller) => {
    readWithin[key] = within;
    return get(vaultName, key, caller);
  };
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const issue = (key: string) => bag.addSecret({ vaultName: "v", key }, "test");
  const view = await loaderOver(service).scopedTo({
    within: (fn) => {
      within = true;
      const result = fn();
      if (result instanceof Promise) {
        result.finally(() => within = false).catch(() => {});
      }
      return result;
    },
    holdsExpression: () => false,
    holdsKeys: (keys) =>
      ["globalArguments/a", "globalArguments/list/0/b"].includes(
        keys.join("/"),
      ),
  }).load(bag, {
    globalArguments: { a: issue("a"), list: [{ b: issue("b") }] },
    methodArguments: { prompt: `say ${issue("a")}` },
  });
  assertEquals(readWithin, { a: false, b: true });
  assertEquals(view.resolvesAny, true);
});

Deno.test("SecretLoader.load: with the marked references named, only their values are masked in stored data, and every value in output", async () => {
  const { service } = mockVault({ a: "value-a", b: "value-b" });
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const a = bag.addSecret({ vaultName: "v", key: "a" }, "methods.run.a");
  const b = bag.addSecret({ vaultName: "v", key: "b" }, "methods.run.b");
  const data = { a, b };
  const text = "value-a value-b";

  const some = new SecretRedactor();
  await new SecretLoader(() => Promise.resolve(service), some).load(
    bag,
    data,
    new Set([secretReadKey({ vaultName: "v", key: "a" })]),
  );
  assertEquals(some.redactStored(text), "*** value-b");
  assertEquals(some.redact(text), "*** ***");

  const unstated = new SecretRedactor();
  await new SecretLoader(() => Promise.resolve(service), unstated).load(
    bag,
    data,
  );
  assertEquals(unstated.redactStored(text), "*** ***");
});
