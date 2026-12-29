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

// one program in two roles: the host, and, started again by swampInvocation
// with "serve" first, that host's child. Modules load per role, since the child
// must start without a download
if (Deno.args[0] === "serve") {
  await runChild();
} else {
  await runHost(Deno.args[0]);
}

async function runChild(): Promise<void> {
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/ready") return new Response("ok");
      if (pathname === "/refused") {
        return new Response("no", { status: 403 });
      }
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (e) => socket.send(`echo ${e.data}`);
        return response;
      }
      return new Response(`child ${pathname}`);
    },
  );
  console.log(JSON.stringify({
    status: "listening",
    host: "127.0.0.1",
    port: server.addr.port,
    authMode: "none",
  }));
  // how a host stops a child on Windows
  for await (const _ of Deno.stdin.readable) { /* until it ends */ }
  Deno.exit(0);
}

async function runHost(dir: string): Promise<void> {
  const { join } = await import("@std/path");
  const { waitFor } = await import("@swamp-club/swamp-testing");
  const { initializeLogging } = await import(
    "../src/infrastructure/logging/logger.ts"
  );
  const { WorkspaceRegistryFileRepository } = await import(
    "../src/infrastructure/persistence/workspace_registry_file_repository.ts"
  );
  const { hostChildEnv } = await import("../src/serve/host/child_env.ts");
  const { DENO_SERVE_PROCESS_PORT } = await import(
    "../src/serve/host/deno_serve_process.ts"
  );
  const { HostConfig } = await import("../src/serve/host/host_config.ts");
  const { hostLayout } = await import("../src/serve/host/host_layout.ts");
  const { startServeHost } = await import("../src/serve/host/serve_host.ts");
  const { hostConfiguredParent, hostWorkspaceStore } = await import(
    "../src/serve/host/workspace_registration.ts"
  );

  await initializeLogging({});
  const configDir = join(dir, "config");
  const dataDir = join(dir, "data");
  const stateDir = join(dataDir, "host");
  const folder = join(dir, "edge");
  for (const path of [configDir, stateDir, folder]) {
    await Deno.mkdir(path, { recursive: true });
  }
  await Deno.writeTextFile(join(folder, ".swamp.yaml"), "repoId: edge\n");
  await Deno.writeTextFile(
    join(stateDir, "edge.wanted.yaml"),
    `wanted: active\nfolder: ${JSON.stringify(folder)}\n`,
  );
  await new WorkspaceRegistryFileRepository(configDir).update((registry) =>
    registry.register({
      name: "edge",
      path: folder,
      createdAt: "2026-12-01T00:00:00.000Z",
    })
  );

  const host = await startServeHost({
    config: HostConfig.parse(
      "listen:\n  host: 127.0.0.1\n  port: 0\naddress: http://127.0.0.1\n",
      hostLayout({ configDir, dataDir }),
    ),
    processPort: DENO_SERVE_PROCESS_PORT,
    childEnv: hostChildEnv(Deno.env.toObject(), {
      swampHome: dataDir,
      configDir,
      cwd: Deno.cwd(),
    }),
    workspaceStore: hostWorkspaceStore({ dataDir, configDir }),
    configuredParent: hostConfiguredParent(configDir),
    supervisor: { readyTimeoutMs: 30_000 },
  });
  try {
    const base = `127.0.0.1:${host.port}`;
    // the caller is not what is under test, so it too goes straight there
    using caller = Deno.createHttpClient({
      proxy: { transport: "tcp", hostname: "127.0.0.1", port: host.port },
    });
    const get = async (path: string) => {
      const response = await fetch(`http://${base}${path}`, { client: caller });
      return { status: response.status, body: await response.text() };
    };
    const socket = (path: string) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://${base}${path}`, { client: caller });
        ws.onopen = () => ws.send("hi");
        ws.onmessage = (e) => {
          resolve(e.data);
          ws.close();
        };
        ws.onerror = (e) => resolve((e as ErrorEvent).message);
      });

    const control = await fetch(`http://${base}/control`).then(
      async (response) => {
        await response.body?.cancel();
        return `answered ${response.status}`;
      },
      () => "failed",
    );
    let forwarded = { status: 0, body: "" };
    await waitFor(
      async () => {
        forwarded = await get("/w/edge/page");
        return forwarded.status === 200;
      },
      "the workspace to answer",
      { timeoutMs: 60_000 },
    );
    console.log(
      "RESULT:" + JSON.stringify({
        control,
        forwarded,
        relayed: await socket("/w/edge/ws"),
        refused: await socket("/w/edge/refused"),
      }),
    );
  } finally {
    await host.shutdown();
    await host.finished;
  }
  Deno.exit(0);
}
